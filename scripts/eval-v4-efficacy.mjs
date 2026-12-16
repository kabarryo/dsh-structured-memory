#!/usr/bin/env node
/**
 * dsh-structured-memory v4 — multi-session efficacy evaluation (offline, deterministic).
 *
 * Drives the REAL v4 plugin path (applyV4 + systemPrompt.context + memory_* tools +
 * compaction observer) through simulated DSH hosts. Every scenario gets its own
 * mkdtemp memory root and fake repositories; `~/.dsh` is never read or written.
 *
 * Two kinds of results:
 *   - validity gates: binary invariants that MUST hold (e.g. forgotten fact is gone);
 *   - effect metrics: measured quantities (first-turn coverage, top-1 retrieval,
 *     injected bytes, leak counts, extra model calls).
 *
 * The "model" is scripted: it calls the tools a user turn asks for. This proves the
 * memory system can deliver, not that a real LLM will decide to use it. The real-model
 * A/B protocol (with explicit cost authorization) is described in docs/v4/EVALUATION.md.
 *
 * Usage:
 *   node --import ./tests/lib/register.mjs scripts/eval-v4-efficacy.mjs [--json] [--out FILE]
 *   node --import ./tests/lib/register.mjs scripts/eval-v4-efficacy.mjs --list
 *   node --import ./tests/lib/register.mjs scripts/eval-v4-efficacy.mjs --only injection_continuity
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyV4 } from '../src/plugin.js'
import { Coordinator } from '../src/store/coordinator.js'
import { clearScopeCache, ensureProjectMeta, resolveProjectScope } from '../src/context/scope.js'
import { utf8Bytes } from '../src/store/markdown.js'

const INJECTION_LIMIT = 10240

/* ------------------------------- tiny harness ------------------------------ */

function createHost() {
  const promptContexts = []
  const tools = {}
  const commands = {}
  const skills = {}
  const listeners = new Map()
  const effects = []
  const ctx = {
    systemPrompt: {
      context(spec) {
        promptContexts.push(spec)
        return () => { const i = promptContexts.indexOf(spec); if (i >= 0) promptContexts.splice(i, 1) }
      },
    },
    tools: { register(def) { tools[def.name] = def; return () => { delete tools[def.name] } } },
    commands: { register(def) { commands[def.name] = def; return () => { delete commands[def.name] } } },
    skills: { register(def) { skills[def.name] = def; return () => { delete skills[def.name] } } },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => { const arr = listeners.get(event); const i = arr?.indexOf(fn) ?? -1; if (i >= 0) arr.splice(i, 1) }
    },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') effects.push(cleanup) },
    get: () => undefined,
    emit(event, ...args) { for (const fn of listeners.get(event) ?? []) fn(...args) },
  }
  return { ctx, promptContexts, tools, commands, skills, listeners, effects }
}

function makeRepo(root, name) {
  const dir = join(root, name)
  mkdirSync(join(dir, '.git'), { recursive: true })
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`)
  writeFileSync(join(dir, 'src', 'index.js'), 'export const ok = true\n')
  return dir
}

function unusedClient() {
  return {
    calls: 0,
    async complete() { this.calls += 1; throw new Error('unexpected LLM call in offline eval') },
  }
}

async function startRuntime(memDir, opts = {}) {
  const host = createHost()
  const client = opts.llmClient ?? unusedClient()
  const runtime = applyV4(host.ctx, { memoryDir: memDir, ...(opts.config ?? {}) }, {
    llmClient: client,
    startScheduler: opts.startScheduler ?? false,
    ...(opts.now ? { now: opts.now } : {}),
  })
  await runtime.ready
  return { host, runtime, client }
}

function fakeAgent(sessionId, cwd) {
  return { id: sessionId, session: { id: sessionId, header: { cwd } } }
}

function emitUserTurn(host, sessionId, cwd, text, seq = 1) {
  const session = { id: sessionId, header: { cwd } }
  host.ctx.emit('session/event', session, {
    type: 'user/message', seq, time: Date.now(), surfaceOp: 'append',
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  })
  return { session, agent: { id: sessionId, session } }
}

/** The exact synchronous `systemPrompt.context.text()` the host calls on turn 1. */
function contextFor(host, sessionId, cwd) {
  return host.promptContexts[0].text({ session: { id: sessionId, header: { cwd } } })
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function anyFileContains(root, needle) {
  const buf = Buffer.from(needle, 'utf8')
  return walkFiles(root).some((file) => readFileSync(file).includes(buf))
}

/* ------------------------------- scenarios -------------------------------- */

const scenarios = []
function scenario(id, title, fn) { scenarios.push({ id, title, fn }) }

scenario('injection_continuity', '写入 → 新进程/新会话首轮注入：规则、全局偏好、预算、零 IO、缓存稳定', async (t) => {
  const { host: h1, runtime: r1 } = await startRuntime(t.memDir)
  try {
    const core = ['memory_search', 'memory_read', 'memory_note', 'memory_update']
    t.check('four_core_tools_registered', core.every((n) => Boolean(h1.tools[n])))
    const schema = core.map((n) => ({ name: n, description: h1.tools[n].description, parameters: h1.tools[n].parameters }))
    const schemaTokens = Math.ceil(JSON.stringify(schema).length / 4) + 4
    t.metric('toolSchemaTokensEstimate', schemaTokens)
    t.check('tool_schema_under_600_tokens', schemaTokens <= 600, `${schemaTokens} heuristic tokens`)

    // 1. memory_update before any genuine user turn must be refused.
    const sessionId = 'eval-inj-write-1'
    const noTurn = await h1.tools.memory_update.execute(
      { action: 'remember', scope: 'project', content: 'SHOULD_NOT_EXIST_BEFORE_USER_TURN' },
      { agent: fakeAgent(sessionId, t.repoA) },
    )
    t.check('remember_blocked_without_genuine_user_turn', noTurn.ok === false && noTurn.code === 'user_turn_required', String(noTurn.code))

    // 2. A genuine user turn unlocks memory_update. The scripted model remembers the rule.
    const { agent } = emitUserTurn(h1, sessionId, t.repoA, '记住：这个仓库提交前统一运行 npm run verify:unit，不要跑 npm test。', 1)
    const projectRule = '提交前统一运行 npm run verify:unit（不要运行 npm test）。'
    const remembered = await h1.tools.memory_update.execute(
      { action: 'remember', scope: 'project', content: projectRule },
      { agent },
    )
    t.check('remember_project_rule_ok', remembered.ok === true, remembered.error ?? '')
    const pinned = await h1.tools.memory_update.execute({ action: 'pin', targetId: remembered.id }, { agent })
    t.check('pin_project_rule_ok', pinned.ok === true && pinned.pinned === true)
    const slug = resolveProjectScope(t.repoA).slug
    const memFile = join(t.memDir, 'v4', 'projects', slug, 'MEMORY.md')
    t.check('rule_persisted_to_markdown', existsSync(memFile) && readFileSync(memFile, 'utf8').includes('verify:unit'))

    // 3. A second user turn (different session and cwd) remembers a global preference.
    const g = emitUserTurn(h1, 'eval-inj-write-2', t.repoA, '再记一个全局偏好：回答保持简洁中文，避免冗长寒暄。', 2)
    const globalPref = '回答保持简洁中文，避免冗长寒暄。'
    const rememberedGlobal = await h1.tools.memory_update.execute(
      { action: 'remember', scope: 'global', content: globalPref },
      { agent: g.agent },
    )
    t.check('remember_global_pref_ok', rememberedGlobal.ok === true, rememberedGlobal.error ?? '')
  } finally {
    r1.dispose()
  }

  // 4. A brand-new runtime (simulates an app restart) must inject both on turn 1.
  const { host: h2, runtime: r2 } = await startRuntime(t.memDir)
  try {
    const text = contextFor(h2, 'eval-inj-read-1', t.repoA)
    t.check('injection_wrapped_in_memory_context', text.startsWith('<memory_context') && text.endsWith('</memory_context>'))
    t.check('project_rule_present_in_first_turn', text.includes('npm run verify:unit'))
    t.check('global_pref_present_in_first_turn', text.includes('回答保持简洁中文'))
    t.check('project_block_precedes_global_block', text.indexOf('npm run verify:unit') < text.indexOf('回答保持简洁中文'))
    const bytes = utf8Bytes(text)
    t.metric('injectionBytes', bytes)
    t.metric('injectionLimitBytes', INJECTION_LIMIT)
    t.check('injection_fits_10KiB_cap', bytes > 0 && bytes <= INJECTION_LIMIT, `${bytes} B`)
    t.check('same_session_text_byte_stable', contextFor(h2, 'eval-inj-read-1', t.repoA) === text)

    // 5. A brand-new session on the warmed runtime must do ZERO synchronous SQLite IO.
    let ioAttempted = false
    const db = r2.coordinator.db
    const origPrepare = db.prepare.bind(db)
    db.prepare = () => { ioAttempted = true; throw new Error('synchronous SQLite IO is forbidden on the injection hot path') }
    let coldText = ''
    try { coldText = contextFor(h2, 'eval-inj-read-2', t.repoA) } finally { db.prepare = origPrepare }
    t.check('new_session_zero_sync_sqlite_io', ioAttempted === false)
    t.check('new_session_still_gets_project_rule', coldText.includes('npm run verify:unit'))
  } finally {
    r2.dispose()
  }
})

scenario('progressive_disclosure', '未注入的专题/会话笔记可经 memory_search → memory_read 找回', async (t) => {
  const { host: h1, runtime: r1 } = await startRuntime(t.memDir)
  let topicId = ''
  let noteId = ''
  try {
    const { agent } = emitUserTurn(h1, 'eval-pd-write', t.repoA, '项目约定：测试统一使用 node:test，不要引入 vitest 或 jest。记到专题里。', 1)
    const topicBody = '测试统一使用 Node 内置 node:test；禁止引入 vitest、jest 等外部测试框架。'
    const topicRes = await h1.tools.memory_update.execute(
      { action: 'remember', scope: 'project', topic: 'conventions', content: topicBody },
      { agent },
    )
    topicId = topicRes.id
    t.check('topic_remember_ok', topicRes.ok === true && String(topicRes.path).includes('topics/conventions.md'), topicRes.error ?? '')

    const noteRes = await h1.tools.memory_note.execute({
      title: 'macOS 上测试进程偶发 libuv teardown 卡死',
      content: '在 macOS / Node 26 上测试进程收尾时偶发卡死：libuv 的 fs 线程池 pread 没有返回。tests/run.mjs 最后调用 process.exit 作为兜底。',
      kind: 'bugfix',
      files: ['tests/run.mjs'],
      keywords: ['libuv', 'teardown', '卡死'],
    }, { agent })
    noteId = noteRes.episode?.id
    t.check('episode_note_ok', noteRes.ok === true && Boolean(noteId), noteRes.error ?? '')
    await r1.injector.syncEpochAndWarm(t.repoA)
  } finally {
    r1.dispose()
  }

  const { host: h2, runtime: r2 } = await startRuntime(t.memDir)
  try {
    const text = contextFor(h2, 'eval-pd-read-1', t.repoA)
    t.check('topic_body_not_injected', !text.includes('禁止引入 vitest'))
    t.check('topic_map_pointer_injected', text.includes('topics/conventions.md'))
    t.check('episode_body_not_injected', !text.includes('fs 线程池 pread 没有返回'))
    t.check('episode_pointer_injected', text.includes(noteId))

    const agent = fakeAgent('eval-pd-read-2', t.repoA)
    const probes = [
      { name: 'topic_keyword', args: { query: 'vitest 测试框架', scope: 'project' }, expect: topicId },
      { name: 'episode_keyword', args: { query: 'libuv teardown 卡死', scope: 'project' }, expect: noteId },
      { name: 'file_path_only', args: { file: 'tests/run.mjs' }, expect: noteId },
      { name: 'short_query_like_fallback', args: { query: '卡死', scope: 'project' }, expect: noteId },
    ]
    let top1 = 0
    for (const p of probes) {
      const res = await h2.tools.memory_search.execute(p.args, { agent })
      const ok = res.ok === true && res.results?.[0]?.id === p.expect
      if (ok) top1 += 1
      t.check(`search_top1_${p.name}`, ok, `count=${res.count} top1=${res.results?.[0]?.id ?? '-'} want=${p.expect}`)
    }
    t.metric('retrievalProbes', probes.length)
    t.metric('retrievalTop1Hits', top1)
    t.metric('retrievalTop1Accuracy', top1 / probes.length)

    const read = await h2.tools.memory_read.execute({ target: noteId, around: 1 }, { agent })
    t.check('memory_read_returns_episode', read.ok === true && read.text.includes('fs 线程池 pread 没有返回'))
    const readTopic = await h2.tools.memory_read.execute({ target: topicId }, { agent })
    t.check('memory_read_by_section_id_works', readTopic.ok === true && readTopic.text.includes('vitest'))

    const miss = await h2.tools.memory_search.execute({ query: 'quasar-needle-不存在-8f1e', scope: 'project' }, { agent })
    t.check('unrelated_query_finds_nothing', miss.ok === true && miss.count === 0, `count=${miss.count}`)
  } finally {
    r2.dispose()
  }
})

scenario('scope_and_forget', '项目隔离、全局共享、/forget 后立即消失且不残留', async (t) => {
  const { host: h1, runtime: r1 } = await startRuntime(t.memDir)
  let aId = ''
  let globalId = ''
  let bId = ''
  try {
    const aUser = emitUserTurn(h1, 'eval-scope-a1', t.repoA, '记住仅本项目规则：发布构建必须运行 make release-a。', 1)
    const aRes = await h1.tools.memory_update.execute(
      { action: 'remember', scope: 'project', content: 'repo A 的发布构建必须运行 make release-a（仅本仓库）。' },
      { agent: aUser.agent },
    )
    aId = aRes.id
    t.check('repo_a_remember_ok', aRes.ok === true)

    const gUser = emitUserTurn(h1, 'eval-scope-g1', t.repoA, '记住全局偏好：回答保持简洁中文。', 1)
    const gRes = await h1.tools.memory_update.execute(
      { action: 'remember', scope: 'global', content: '回答保持简洁中文，避免冗长寒暄。' },
      { agent: gUser.agent },
    )
    globalId = gRes.id
    t.check('global_remember_ok', gRes.ok === true)

    const bUser = emitUserTurn(h1, 'eval-scope-b1', t.repoB, '记住 repo B 本地开发端口固定为 4010。', 1)
    const bRes = await h1.tools.memory_update.execute(
      { action: 'remember', scope: 'project', content: 'repo B 本地开发端口固定为 4010。' },
      { agent: bUser.agent },
    )
    bId = bRes.id
    t.check('repo_b_remember_ok', bRes.ok === true)
  } finally {
    r1.dispose()
  }

  const { host: h2, runtime: r2 } = await startRuntime(t.memDir)
  try {
    const textA = contextFor(h2, 'eval-scope-read-a', t.repoA)
    const textB = contextFor(h2, 'eval-scope-read-b', t.repoB)
    t.check('repo_a_fact_only_in_a', textA.includes('make release-a') && !textB.includes('make release-a'))
    t.check('repo_b_fact_only_in_b', textB.includes('4010') && !textA.includes('4010'))
    t.check('global_pref_visible_in_both', textA.includes('回答保持简洁中文') && textB.includes('回答保持简洁中文'))
    t.metric('crossProjectLeaks', [textA, textB].filter((s, i) => (i === 0 ? s.includes('4010') : s.includes('make release-a'))).length)

    const agentB = fakeAgent('eval-scope-b2', t.repoB)
    const cross = await h2.tools.memory_search.execute({ query: 'make release-a', scope: 'project' }, { agent: agentB })
    t.check('repo_b_project_search_does_not_return_a', cross.ok === true && cross.results.every((r) => r.id !== aId), `count=${cross.count}`)

    // /forget through the same guarded tool path.
    const aUser = emitUserTurn(h2, 'eval-scope-a2', t.repoA, '忘掉 repo A 的发布构建规则。', 1)
    const forgotten = await h2.tools.memory_update.execute({ action: 'forget', targetId: aId }, { agent: aUser.agent })
    t.check('forget_ok', forgotten.ok === true && forgotten.removed >= 1, forgotten.reason ?? '')
    t.check('forget_bumps_privacy_epoch', Number(forgotten.privacyEpoch) > 0)

    const textAAfter = contextFor(h2, 'eval-scope-read-a2', t.repoA)
    t.check('forgotten_fact_gone_from_next_injection', !textAAfter.includes('make release-a'))
    t.check('forget_keeps_global_pref', textAAfter.includes('回答保持简洁中文'))
    const afterB = contextFor(h2, 'eval-scope-read-b2', t.repoB)
    t.check('forget_leaves_other_project_intact', afterB.includes('4010'))

    const agentA = fakeAgent('eval-scope-a3', t.repoA)
    const gone = await h2.tools.memory_search.execute({ query: 'make release-a', scope: 'project' }, { agent: agentA })
    t.check('forgotten_fact_not_searchable', gone.ok === true && gone.results.every((r) => r.id !== aId) && gone.count === 0, `count=${gone.count}`)
    t.check('forget_does_not_touch_global_id', Boolean(globalId) && afterB.includes('回答保持简洁中文') && Boolean(bId))
  } finally {
    r2.dispose()
  }
})

scenario('budget_priority_and_recovery', '超 10 KiB 时硬顶裁剪、置顶优先、被裁事实仍可检索', async (t) => {
  const slug = resolveProjectScope(t.repoA).slug
  const now = new Date().toISOString()
  const memRoot = join(t.memDir, 'v4')
  mkdirSync(join(memRoot, 'global'), { recursive: true })
  mkdirSync(join(memRoot, 'projects', slug), { recursive: true })
  ensureProjectMeta(memRoot, resolveProjectScope(t.repoA), now)

  const projectFacts = Array.from({ length: 70 }, (_, i) =>
    `- 项目细节 #${i}：模块边界与约定，保留这一段用来填满 10 KiB 预算。 <!-- dsm:id=pe_${i} -->`)
  const hidden = '- 隐藏事实：有一项仅存的常规条目叫 芳草碧连天七号，它在裁剪后仍可被检索到。 <!-- dsm:id=pe_hidden -->'
  projectFacts.push(hidden)
  const globalFacts = Array.from({ length: 60 }, (_, i) =>
    `- 全局偏好 #${i}：回答保持简洁中文并给出可执行命令。 <!-- dsm:id=ge_${i} -->`)
  const pinned = '- [pinned] 置顶铁律：任何提交前都必须运行 npm run verify:unit。 <!-- dsm:id=pe_pinned pinned=true -->'

  const coord = new Coordinator({ memoryDir: t.memDir })
  try {
    await coord.commitWrite({ actor: 'eval-seed', summary: 'seed over-budget memory' }, (tx) => {
      tx.writeFile('global/MEMORY.md', `# Global Memory\n\n## Core Facts & Constraints\n${globalFacts.join('\n')}\n`)
      tx.writeFile(`projects/${slug}/MEMORY.md`, `# Project Memory: repo-a\n\n## Core Facts & Constraints\n${pinned}\n${projectFacts.join('\n')}\n`)
    })
  } finally {
    coord.close()
  }

  const { host, runtime } = await startRuntime(t.memDir)
  try {
    const text = contextFor(host, 'eval-budget-read', t.repoA)
    const bytes = utf8Bytes(text)
    t.metric('budgetInjectionBytes', bytes)
    t.check('over_budget_store_still_fits_10KiB', bytes > 0 && bytes <= INJECTION_LIMIT, `${bytes} B`)
    t.check('trimming_is_marked', /\(truncated|truncated;/.test(text), 'expected truncation marker')
    t.check('pinned_fact_survives_trim', text.includes('npm run verify:unit'))
    t.check('trimmed_fact_body_not_injected', !text.includes('芳草碧连天七号'))
    t.check('project_block_before_global_block', text.indexOf('npm run verify:unit') < text.indexOf('全局偏好'))

    const agent = fakeAgent('eval-budget-agent', t.repoA)
    const hit = await host.tools.memory_search.execute({ query: '芳草碧连天七号', scope: 'project' }, { agent })
    t.check('trimmed_fact_remains_searchable', hit.ok === true && hit.results[0]?.id === 'pe_hidden', `count=${hit.count} top1=${hit.results?.[0]?.id ?? '-'}`)
    if (hit.results?.[0]?.id === 'pe_hidden') t.metric('trimmedFactRecoveredTop1', 1)
  } finally {
    runtime.dispose()
  }
})

scenario('privacy_scrub', '<private> 与 API key 零落盘、零注入、零召回', async (t) => {
  const canary = 'EVAL_PRIVATE_CANARY_7f3a9c'
  const apiKey = 'sk-proj-EVALKEYCANARY1234567890abcdef'
  const { host: h1, runtime: r1 } = await startRuntime(t.memDir)
  let epId = ''
  try {
    const res = await h1.tools.memory_note.execute({
      title: '隐私脱敏探针',
      content: `公开结论保留；密钥 ${apiKey}；私密片段 <private>${canary}</private> 绝不应持久化。`,
      kind: 'gotcha',
      keywords: ['privacy'],
      files: ['src/index.js'],
    }, { agent: fakeAgent('eval-priv-1', t.repoA) })
    epId = res.episode?.id
    t.check('note_with_private_content_still_saved_public_part', res.ok === true && Boolean(epId), res.error ?? '')

    const fullyPrivate = await h1.tools.memory_note.execute({
      title: '全私密', content: `<private>ONLY_${canary}</private>`,
    }, { agent: fakeAgent('eval-priv-2', t.repoA) })
    t.check('fully_private_note_rejected', fullyPrivate.ok === false && fullyPrivate.reason === 'fully_private', String(fullyPrivate.reason))
    await r1.injector.syncEpochAndWarm(t.repoA)
  } finally {
    r1.dispose()
  }

  const { host: h2, runtime: r2 } = await startRuntime(t.memDir)
  try {
    const agent = fakeAgent('eval-priv-3', t.repoA)
    const read = await h2.tools.memory_read.execute({ target: epId }, { agent })
    t.check('private_canary_not_in_read', read.ok === true && !read.text.includes(canary))
    t.check('api_key_masked_in_read', read.ok === true && !read.text.includes(apiKey) && read.text.includes('[REDACTED]'))

    const text = contextFor(h2, 'eval-priv-read', t.repoA)
    t.check('private_canary_not_in_injection', !text.includes(canary))
    t.check('api_key_not_in_injection', !text.includes(apiKey))

    const search = await h2.tools.memory_search.execute({ query: canary, scope: 'project' }, { agent })
    t.check('private_canary_not_searchable', search.ok === true && search.count === 0, `count=${search.count}`)

    t.check('private_canary_zero_bytes_on_disk', !anyFileContains(t.memDir, canary))
    t.check('api_key_zero_bytes_on_disk', !anyFileContains(t.memDir, apiKey))
  } finally {
    r2.dispose()
  }
})

scenario('compaction_capture', 'DSH 压缩事件自动落 episodes 并可检索；失败压缩/rawOutput 不入库', async (t) => {
  const { host, runtime } = await startRuntime(t.memDir)
  try {
    const sess = { id: 'eval-cmp-1', header: { id: 'eval-cmp-1', cwd: t.repoA } }
    host.ctx.emit('session/event', sess, { type: 'compaction/start', seq: 4, data: { compactionId: 'cmp_eval_ok', turn: 1 } })
    host.ctx.emit('session/event', sess, {
      type: 'compaction/summary', seq: 5,
      data: {
        compactionId: 'cmp_eval_ok',
        summary: [{ type: 'text', text: '修复 src/store/coordinator.js 的 SQLite 写锁：改用 BEGIN IMMEDIATE 并重试。' }],
        shadowedSeqs: [0, 1, 2, 3],
        rawOutput: [{ type: 'text', text: 'HUGE_RAW_OUTPUT_MUST_NOT_BE_STORED' }],
      },
    })
    host.ctx.emit('session/event', sess, { type: 'compaction/end', seq: 7, time: Date.now(), data: { compactionId: 'cmp_eval_ok', turn: 1 } })
    await runtime.compactionObserver.flush()

    // A failed compaction with a summary must not be captured.
    host.ctx.emit('session/event', sess, { type: 'compaction/start', seq: 8, data: { compactionId: 'cmp_eval_err', turn: 2 } })
    host.ctx.emit('session/event', sess, {
      type: 'compaction/summary', seq: 9,
      data: { compactionId: 'cmp_eval_err', summary: [{ type: 'text', text: 'Failed compaction summary' }], shadowedSeqs: [6] },
    })
    host.ctx.emit('session/event', sess, { type: 'compaction/end', seq: 10, data: { compactionId: 'cmp_eval_err', turn: 2, error: 'commit failed' } })
    await runtime.compactionObserver.flush()

    const agent = fakeAgent('eval-cmp-agent', t.repoA)
    const hit = await host.tools.memory_search.execute({ query: 'BEGIN IMMEDIATE 写锁', scope: 'project' }, { agent })
    const cmpCard = hit.results.find((r) => r.source === 'episode' && /BEGIN IMMEDIATE/.test(r.snippet))
    t.check('successful_compaction_is_searchable', hit.ok === true && Boolean(cmpCard), `count=${hit.count}`)
    const failed = await host.tools.memory_search.execute({ query: 'Failed compaction summary', scope: 'project' }, { agent })
    t.check('failed_compaction_not_captured', failed.ok === true && failed.count === 0, `count=${failed.count}`)
    const raw = await host.tools.memory_search.execute({ query: 'HUGE_RAW_OUTPUT', scope: 'project' }, { agent })
    t.check('raw_output_not_stored', raw.ok === true && raw.count === 0)
    t.check('raw_output_zero_bytes_on_disk', !anyFileContains(t.memDir, 'HUGE_RAW_OUTPUT_MUST_NOT_BE_STORED'))
    await runtime.injector.syncEpochAndWarm(t.repoA)
    const text = contextFor(host, 'eval-cmp-read', t.repoA)
    t.check('new_session_lists_compaction_pointer', Boolean(cmpCard?.id) && text.includes(cmpCard.id))
  } finally {
    runtime.dispose()
  }
})

scenario('zero_model_cost', '未配置 memoryModel：全流程 0 次 LLM 调用，/dream now 诚实拒绝', async (t) => {
  const client = unusedClient()
  const { host, runtime } = await startRuntime(t.memDir, { llmClient: client })
  try {
    const { agent } = emitUserTurn(host, 'eval-zero-1', t.repoA, '记住：零模型模式下记忆照常工作。', 1)
    const remembered = await host.tools.memory_update.execute(
      { action: 'remember', scope: 'project', content: '零模型模式下 /remember 与 FTS 检索照常工作。' },
      { agent },
    )
    t.check('remember_works_without_model', remembered.ok === true)
    const text = contextFor(host, 'eval-zero-read', t.repoA)
    t.check('injection_works_without_model', text.includes('零模型模式下'))
    const search = await host.tools.memory_search.execute({ query: '零模型模式', scope: 'project' }, { agent })
    t.check('search_works_without_model', search.ok === true && search.count >= 1)

    const dream = await runtime.runDreamNow({ all: true })
    t.check('dream_refuses_honestly_without_model', dream.kind === 'error' && /blocked_no_model/.test(`${dream.code ?? ''} ${dream.text ?? ''}`), `${dream.kind}:${dream.code ?? dream.text}`)
    t.check('no_llm_call_without_configured_model', client.calls === 0, `${client.calls} calls`)
    t.metric('extraModelCallsWithoutModel', client.calls)
  } finally {
    runtime.dispose()
  }
})

/* --------------------------------- runner ---------------------------------- */

function parseArgs(argv) {
  const opts = { json: false, list: false, only: [], out: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--json') opts.json = true
    else if (a === '--list') opts.list = true
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i]
    else if (a.startsWith('--only=')) opts.only = a.slice(7).split(',').map((s) => s.trim()).filter(Boolean)
    else if (a === '--only' && argv[i + 1]) { opts.only = argv[++i].split(',').map((s) => s.trim()).filter(Boolean) }
  }
  return opts
}

async function runOne(def) {
  const startedAt = Date.now()
  const root = mkdtempSync(join(tmpdir(), 'dsm-v4-efficacy-'))
  const t = {
    root,
    memDir: join(root, 'memory'),
    repoA: makeRepo(root, 'repo-a'),
    repoB: makeRepo(root, 'repo-b'),
    checks: [],
    metrics: {},
    check(name, ok, detail = '') { this.checks.push({ name, ok: Boolean(ok), ...(detail ? { detail: String(detail) } : {}) }) },
    metric(key, value) { this.metrics[key] = value },
  }
  clearScopeCache()
  try {
    await def.fn(t)
    if (t.checks.length === 0) t.check('scenario_produces_checks', false)
  } catch (err) {
    t.check('scenario_completes_without_exception', false, String(err?.stack ?? err).split('\n').slice(0, 4).join(' | '))
  } finally {
    clearScopeCache()
    try { rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  return {
    id: def.id, title: def.title, passed: t.checks.length > 0 && t.checks.every((c) => c.ok),
    durationMs: Date.now() - startedAt, checks: t.checks, metrics: t.metrics,
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.list) {
    for (const s of scenarios) console.log(`${s.id}\t${s.title}`)
    return
  }
  const selected = opts.only.length > 0 ? scenarios.filter((s) => opts.only.includes(s.id)) : scenarios
  if (selected.length === 0) {
    console.error(`No scenario matched --only=${opts.only.join(',')}. Use --list to see ids.`)
    process.exitCode = 2
    return
  }

  const startedAt = Date.now()
  const results = []
  for (const def of selected) {
    const res = await runOne(def)
    results.push(res)
    if (!opts.json) {
      console.log(`${res.passed ? 'PASS' : 'FAIL'}  ${res.id} — ${res.title} (${res.durationMs} ms)`)
      for (const c of res.checks) if (!c.ok) console.log(`      ✗ ${c.name}${c.detail ? ` — ${c.detail}` : ''}`)
    }
  }

  const checks = results.flatMap((r) => r.checks.map((c) => ({ ...c, scenario: r.id })))
  const failed = checks.filter((c) => !c.ok)
  const metrics = Object.assign({}, ...results.map((r) => r.metrics))
  const allPassed = failed.length === 0 && results.length > 0
  const report = {
    schema: 'dsm.v4.efficacy/1',
    at: new Date().toISOString(),
    node: process.version,
    mode: 'offline-deterministic-scripted-model',
    allPassed,
    totals: {
      scenarios: results.length,
      gates: checks.length,
      passed: checks.length - failed.length,
      failed: failed.length,
      durationMs: Date.now() - startedAt,
    },
    metrics,
    scenarios: results,
    limitations: [
      'Scripted, not a real model: proves the plugin can deliver memory, not that a real LLM chooses to use it.',
      'Network is never used; no LLM cost is measured here.',
      'Real-model effect (A/B) requires explicit user approval of provider/model/budget — see docs/v4/EVALUATION.md.',
    ],
  }

  if (opts.out) writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`)
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log('')
    console.log(`v4 efficacy eval: ${report.totals.passed}/${report.totals.gates} gates passed across ${report.totals.scenarios} scenarios (${report.totals.durationMs} ms)`)
    console.log(`metrics: ${JSON.stringify(metrics)}`)
    if (!allPassed) {
      console.log(`FAILED gates (${failed.length}):`)
      for (const f of failed) console.log(`  - [${f.scenario}] ${f.name}${f.detail ? ` — ${f.detail}` : ''}`)
    }
    console.log(allPassed ? 'RESULT: PASS — all validity gates hold.' : 'RESULT: FAIL')
  }
  if (!allPassed) process.exitCode = 1
}

main().catch((err) => {
  console.error(err?.stack ?? err)
  process.exitCode = 1
})
