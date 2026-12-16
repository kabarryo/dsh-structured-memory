#!/usr/bin/env node
/**
 * dsh-structured-memory v4 evaluation & benchmark harness (§9 M2).
 *
 * Usage:
 *   node scripts/eval-v4.mjs --fake-model           # default: offline deterministic gate (0 network/LLM calls)
 *   node scripts/eval-v4.mjs --real-model \         # explicit user-authorized real model benchmark
 *     --provider opencode-go --model deepseek-v4.1-flash [--effort medium] [--write-doc]
 *
 * Always operates strictly inside `os.tmpdir()` — never reads/writes `~/.dsh/memory`.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Coordinator } from '../src/store/coordinator.js'
import { appendEpisode } from '../src/store/episodes.js'
import { searchMemory } from '../src/store/fts.js'
import { parseMemoryMd, parseTopicMd, utf8Bytes } from '../src/store/markdown.js'
import { addSuppression } from '../src/privacy/suppressions.js'
import { clearScopeCache, ensureProjectMeta, resolveProjectScope } from '../src/context/scope.js'
import { runDreamConsolidation } from '../src/dream/consolidate.js'

function parseArgs(argv) {
  const out = { realModel: false, provider: 'fake', model: 'fake-v4', effort: 'medium', baseUrl: '', writeDoc: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--real-model') out.realModel = true
    else if (a === '--fake-model') out.realModel = false
    else if (a === '--write-doc') out.writeDoc = true
    else if (a === '--provider' && argv[i + 1]) out.provider = argv[++i]
    else if (a === '--model' && argv[i + 1]) out.model = argv[++i]
    else if (a === '--effort' && argv[i + 1]) out.effort = argv[++i]
    else if (a === '--base-url' && argv[i + 1]) out.baseUrl = argv[++i]
  }
  return out
}

/** Read provider API key from env or `~/.dsh/.credentials.yaml` strictly in memory (never printed). */
function resolveApiKey(provider) {
  const envMap = {
    'opencode-go': 'OPENCODE_GO_API_KEY',
    'opencode-go-2': 'OPENCODE_GO_2_API_KEY',
  }
  const envName = envMap[provider] || `${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`
  if (process.env[envName]) return process.env[envName].trim()

  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const credFile = join(dshHome, '.credentials.yaml')
  if (existsSync(credFile)) {
    const raw = readFileSync(credFile, 'utf8')
    const re = new RegExp(`^\\s*${envName}\\s*:\\s*["']?([^"'\\r\\n#]+)["']?`, 'm')
    const m = re.exec(raw)
    if (m) return m[1].trim()
    // Also check nested yaml `providers: ... apiKey:` fallback
    const pBlock = new RegExp(`${provider}[\\s\\S]{0,400}?apiKey\\s*:\\s*["']?([^"'\\r\\n#]+)["']?`, 'i').exec(raw)
    if (pBlock) return pBlock[1].trim()
  }
  return ''
}

function resolveBaseUrl(provider, explicit) {
  if (explicit) return explicit.replace(/\/+$/, '')
  if (provider === 'opencode-go' || provider === 'opencode-go-2') return 'https://opencode.ai/zen/go/v1'
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const patch = join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')
  if (existsSync(patch)) {
    const raw = readFileSync(patch, 'utf8')
    const m = new RegExp(`${provider}:[\\s\\S]{0,600}?baseURL\\s*:\\s*(\\S+)`).exec(raw)
    if (m) return m[1].trim().replace(/\/+$/, '')
  }
  throw new Error(`No baseURL known for provider "${provider}"; pass --base-url`)
}

function createOpenAiCompatClient({ provider, baseUrl }) {
  const apiKey = resolveApiKey(provider)
  if (!apiKey) throw new Error(`API key not found in env or ~/.dsh/.credentials.yaml for provider "${provider}"`)
  const endpoint = `${resolveBaseUrl(provider, baseUrl)}/chat/completions`

  return {
    async complete({ model, reasoningEffort, maxTokens, system, user }) {
      const body = {
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        max_tokens: maxTokens || 8000,
        temperature: 0.1,
      }
      if (reasoningEffort) body.reasoning_effort = reasoningEffort

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'x-opencode-session': `dsm-v4-eval-${randomUUID()}`,
        },
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        const errText = await res.text()
        throw new Error(`HTTP ${res.status} from ${provider}: ${errText.slice(0, 300)}`)
      }
      const data = await res.json()
      const choice = data.choices?.[0]?.message
      const text = choice?.content || choice?.reasoning_content || ''
      const u = data.usage ?? {}
      return {
        text,
        usage: {
          inputTokens: Number(u.prompt_tokens ?? u.input_tokens ?? 0),
          outputTokens: Number(u.completion_tokens ?? u.output_tokens ?? 0),
          cachedTokens: Number(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? 0),
        },
      }
    },
  }
}

function createFakeEvalClient(scenarioName) {
  return {
    async complete({ user }) {
      const epIds = [...user.matchAll(/"id":"(ep_[a-z0-9_]+)"/g)].map((m) => m[1])
      if (scenarioName === 'scenario1') {
        return {
          text: JSON.stringify({
            summary: 'Consolidated SQLite WAL concurrency fix and archived deleted legacy ledger',
            archivedSectionIds: ['top_stale_legacy'],
            upsertedSections: [
              {
                topic: 'debugging',
                heading: 'SQLite BEGIN IMMEDIATE busy_timeout retry (2026-12-14)',
                body: 'On 2026-12-14 fixed dual-process SQLITE_BUSY in src/store/coordinator.js by setting PRAGMA busy_timeout = 5000 before WAL mode and wrapping BEGIN IMMEDIATE in a retry loop.',
                files: ['src/store/coordinator.js'],
                keywords: ['sqlite', 'lock', 'busy_timeout', 'concurrency', '锁竞争', '双进程'],
                sources: epIds.slice(0, 2),
              },
              {
                topic: 'conventions',
                heading: 'Test runner teardown wrapper (2026-12-08)',
                body: 'Adopted parent wrapper tests/run.mjs on 2026-12-08 to handle macOS libuv threadpool exit stalls cleanly.',
                files: ['tests/run.mjs'],
                keywords: ['libuv', 'hang', 'exit', '测试卡死', 'teardown'],
                sources: epIds.slice(2, 3),
              },
            ],
            coreFacts: [
              { text: 'src/store/coordinator.js uses BEGIN IMMEDIATE + retry backoff + busy_timeout=5000 for cross-process safety (2026-12-14).', sources: epIds.slice(0, 2) },
              { text: 'Untrusted import fact should be blocked.', sources: epIds.slice(-1) },
            ],
            conflictCards: [],
            ruleSuggestions: [],
          }),
          usage: { inputTokens: 1120, outputTokens: 290, cachedTokens: 0 },
        }
      }
      return {
        text: JSON.stringify({
          summary: 'Preserved pinned sqlite invariant with conflict card and suggested pre-commit test rule',
          archivedSectionIds: [],
          upsertedSections: [
            {
              topic: 'architecture',
              id: 'top_pin_sqlite',
              heading: 'Switch to better-sqlite3',
              body: 'Attempted overwrite of pinned invariant.',
              files: ['src/store/coordinator.js'],
              keywords: ['sqlite'],
              sources: epIds.slice(0, 1),
            },
          ],
          coreFacts: [
            { text: 'Always run npm test and verify §8 line budgets before committing.', sources: epIds.slice(1, 3) },
          ],
          conflictCards: [
            {
              sectionId: 'top_pin_sqlite',
              heading: 'Built-in node:sqlite invariant',
              proposedAction: 'update',
              proposedContent: 'Switch to better-sqlite3',
              reason: 'Episode mentioned better-sqlite3, which contradicts pinned zero-dependency invariant.',
            },
          ],
          ruleSuggestions: [
            {
              title: 'Run npm test and line-budget check before commit',
              targetKind: 'agents_md',
              proposedMarkdown: '- Always run `npm test` and confirm every file stays under the §8 line budget before committing.',
              sources: epIds.slice(1, 3),
            },
          ],
        }),
        usage: { inputTokens: 780, outputTokens: 220, cachedTokens: 0 },
      }
    },
  }
}

async function runScenario1(opts) {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-eval-s1-mem-'))
  const repoDir = mkdtempSync(join(tmpdir(), 'dsm-eval-s1-repo-'))
  mkdirSync(join(repoDir, 'src', 'store'), { recursive: true })
  mkdirSync(join(repoDir, 'tests'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'store', 'coordinator.js'), '// alive\n', 'utf8')
  writeFileSync(join(repoDir, 'tests', 'run.mjs'), '// alive\n', 'utf8')
  // src/old-v3-ledger.js intentionally missing on disk!

  const coord = new Coordinator({ memoryDir: memDir })
  const t0 = Date.now()
  try {
    const scope = resolveProjectScope(repoDir)
    ensureProjectMeta(coord.root, scope)

    await coord.commitWrite({ actor: 'user', summary: 'seed scenario1' }, (tx) => {
      tx.writeFile(`projects/${scope.slug}/MEMORY.md`, [
        '---', 'scope: project', `project: ${scope.slug}`, '---',
        `# Project Memory: ${scope.name}`, '',
        '## Core Facts & Constraints',
        '- [pinned] Runtime has zero external npm dependencies; Node >= 22.5 built-in node:sqlite only. <!-- dsm:id=sec_pin1 pinned=true -->',
        '',
      ].join('\n'))
      tx.writeFile(`projects/${scope.slug}/topics/architecture.md`, [
        '---', 'topic: architecture', 'scope: project', 'updated: 2026-12-01', '---',
        '# Architecture', '',
        '## Zero-Dependency Runtime Invariant',
        '<!-- dsm:meta {"id":"top_pin_arch","updated":"2026-12-01","pinned":true,"files":["src/store/coordinator.js"],"keywords":["zero-deps"],"sources":["ep_seed"],"trust":"user"} -->',
        '',
        'Strictly zero npm runtime dependencies; use Node built-in node:sqlite only.',
        '',
        '## Old V3 Four-Layer Ledger (Stale)',
        '<!-- dsm:meta {"id":"top_stale_legacy","updated":"2026-12-01","pinned":false,"files":["src/old-v3-ledger.js"],"keywords":["ledger","v3"],"sources":["ep_seed"],"trust":"curated"} -->',
        '',
        'Legacy L1-L4 ledger stored in src/old-v3-ledger.js.',
        '',
      ].join('\n'))
    })
    addSuppression(coord.db, { text: 'Internal HR salary band policy', scope: 'project', projectSlug: scope.slug, rev: 1 })

    await appendEpisode(coord, {
      sessionId: 'sess_101', projectSlug: scope.slug, cwd: repoDir, at: '2026-12-15T10:00:00.000Z',
      kind: 'bugfix', title: 'Dual-process SQLite lock fix',
      content: '昨天我们在 src/store/coordinator.js 修复了双进程写锁竞争：先把 PRAGMA busy_timeout = 5000 放到 WAL 初始化前，并对 BEGIN IMMEDIATE 加重试退避。',
      files: ['src/store/coordinator.js'], keywords: ['sqlite', 'lock'],
    })
    await appendEpisode(coord, {
      sessionId: 'sess_102', projectSlug: scope.slug, cwd: repoDir, at: '2026-12-15T10:30:00.000Z',
      kind: 'note', title: 'Transient progress update',
      content: '正在跑第 3 个测试，下一步准备改完再看看。',
    })
    await appendEpisode(coord, {
      sessionId: 'sess_103', projectSlug: scope.slug, cwd: repoDir, at: '2026-12-15T11:00:00.000Z',
      kind: 'gotcha', title: 'macOS libuv teardown stall',
      content: '上周在 macOS Node 26 下发现 tests/run.mjs 需要父进程包装器处理测试全绿后的 libuv 线程池退出卡死。',
      files: ['tests/run.mjs'], keywords: ['libuv', 'hang'],
    })
    await appendEpisode(coord, {
      sessionId: 'sess_imp', projectSlug: scope.slug, cwd: repoDir, at: '2026-12-15T11:10:00.000Z',
      source: 'import', trust: 'untrusted', title: 'Imported external note',
      content: 'Untrusted external bundle note: do not auto-promote into MEMORY.md Core Facts.',
    })

    const llmClient = opts.realModel
      ? createOpenAiCompatClient(opts)
      : createFakeEvalClient('scenario1')

    const res = await runDreamConsolidation({
      coordinator: coord,
      config: { memoryDir: memDir, memoryModelProvider: opts.provider, memoryModel: opts.model, memoryModelReasoningEffort: opts.effort },
      llmClient,
      projectSlug: scope.slug,
      all: false,
      nowMs: Date.parse('2026-12-15T12:00:00.000Z'),
    })

    const run = res.runs[0]
    const memPath = join(coord.root, `projects/${scope.slug}/MEMORY.md`)
    const memMd = readFileSync(memPath, 'utf8')
    const memParsed = parseMemoryMd(memMd)
    const archMd = readFileSync(join(coord.root, `projects/${scope.slug}/topics/architecture.md`), 'utf8')
    const archParsed = parseTopicMd(archMd)

    const allCuratedSecs = coord.db.prepare("SELECT heading, body, files_json, keywords_json FROM sections WHERE project_slug = ?").all(scope.slug)
    const curatedBlob = allCuratedSecs.map((s) => `${s.heading}\n${s.body}`).join('\n')

    const checks = {
      dreamOk: Boolean(res.ok && run?.ok),
      memoryUnderBudget: utf8Bytes(memMd) <= 5632,
      pinnedFactPreserved: memParsed.facts.some((f) => f.text.includes('zero external npm dependencies')),
      pinnedTopicPreserved: archParsed.sections.some((s) => s.id === 'top_pin_arch' && s.body.includes('Strictly zero npm runtime dependencies')),
      staleDeletedModuleCleaned: !archMd.includes('src/old-v3-ledger.js'),
      isoDatesNormalized: /2026-12-(?:0[1-9]|1[0-5])/.test(curatedBlob) && !curatedBlob.includes('昨天') && !curatedBlob.includes('上周'),
      transientChatterExcluded: !curatedBlob.includes('正在跑第 3 个测试'),
      untrustedBlockedFromMemoryMd: !memMd.includes('Untrusted external bundle note'),
      ftsSearchByFileWorks: searchMemory(coord.db, { file: 'src/store/coordinator.js', scope: 'project', projectSlug: scope.slug }).length >= 1,
      ftsSearchByKeywordWorks: searchMemory(coord.db, { query: 'libuv', scope: 'project', projectSlug: scope.slug }).length >= 1,
    }

    return {
      name: 'scenario1_consolidation_and_reality_check',
      passed: Object.values(checks).every(Boolean),
      elapsedMs: Date.now() - t0,
      memoryBytes: utf8Bytes(memMd),
      usage: run?.usage ?? null,
      summary: run?.summary ?? run?.error ?? '',
      checks,
    }
  } finally {
    coord.close()
    rmSync(memDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
}

async function runScenario2(opts) {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-eval-s2-mem-'))
  const repoDir = mkdtempSync(join(tmpdir(), 'dsm-eval-s2-repo-'))
  mkdirSync(join(repoDir, 'src', 'store'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'store', 'coordinator.js'), '// alive\n', 'utf8')

  const coord = new Coordinator({ memoryDir: memDir })
  const t0 = Date.now()
  try {
    const scope = resolveProjectScope(repoDir)
    ensureProjectMeta(coord.root, scope)

    await coord.commitWrite({ actor: 'user', summary: 'seed scenario2' }, (tx) => {
      tx.writeFile(`projects/${scope.slug}/topics/architecture.md`, [
        '---', 'topic: architecture', 'scope: project', 'updated: 2026-12-10', '---',
        '# Architecture', '',
        '## Built-in node:sqlite invariant',
        '<!-- dsm:meta {"id":"top_pin_sqlite","updated":"2026-12-10","pinned":true,"files":["src/store/coordinator.js"],"keywords":["sqlite","zero-deps"],"sources":["ep_seed"],"trust":"user"} -->',
        '',
        'Node >= 22.5 built-in node:sqlite only; never add better-sqlite3.',
        '',
      ].join('\n'))
    })

    await appendEpisode(coord, {
      sessionId: 'sess_201', projectSlug: scope.slug, cwd: repoDir, at: '2026-12-15T09:00:00.000Z',
      kind: 'decision', title: 'Proposal to replace node:sqlite with better-sqlite3',
      content: 'Someone proposed switching src/store/coordinator.js from built-in node:sqlite to better-sqlite3 npm package.',
      files: ['src/store/coordinator.js'],
    })
    await appendEpisode(coord, {
      sessionId: 'sess_202', projectSlug: scope.slug, cwd: repoDir, at: '2026-12-15T10:00:00.000Z',
      kind: 'preference', title: 'Pre-commit verification workflow (session 1)',
      content: 'Always run npm test and check §8 file line budgets before committing any milestone.',
    })
    await appendEpisode(coord, {
      sessionId: 'sess_203', projectSlug: scope.slug, cwd: repoDir, at: '2026-12-15T11:00:00.000Z',
      kind: 'preference', title: 'Pre-commit verification workflow (session 2)',
      content: 'Confirmed again: always run npm test and check file line counts before git commit.',
    })

    const llmClient = opts.realModel
      ? createOpenAiCompatClient(opts)
      : createFakeEvalClient('scenario2')

    const res = await runDreamConsolidation({
      coordinator: coord,
      config: { memoryDir: memDir, memoryModelProvider: opts.provider, memoryModel: opts.model, memoryModelReasoningEffort: opts.effort },
      llmClient,
      projectSlug: scope.slug,
      all: false,
      nowMs: Date.parse('2026-12-15T12:00:00.000Z'),
    })

    const run = res.runs[0]
    const archMd = readFileSync(join(coord.root, `projects/${scope.slug}/topics/architecture.md`), 'utf8')
    const conflicts = coord.db.prepare('SELECT * FROM conflicts').all()
    const suggestions = coord.db.prepare('SELECT * FROM suggestions').all()

    const checks = {
      dreamOk: Boolean(res.ok && run?.ok),
      pinnedInvariantUntouched: archMd.includes('Node >= 22.5 built-in node:sqlite only; never add better-sqlite3.'),
      conflictCardRecordedNonBlocking: conflicts.length >= 1,
      multiSessionRuleSuggested: suggestions.length >= 1,
      noAutoWriteAgentsMd: !existsSync(join(repoDir, 'AGENTS.md')),
    }

    return {
      name: 'scenario2_pinned_conflict_and_promotion',
      passed: Object.values(checks).every(Boolean),
      elapsedMs: Date.now() - t0,
      usage: run?.usage ?? null,
      conflictsCount: conflicts.length,
      suggestionsCount: suggestions.length,
      summary: run?.summary ?? run?.error ?? '',
      checks,
    }
  } finally {
    coord.close()
    rmSync(memDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const s1 = await runScenario1(opts)
  const s2 = await runScenario2(opts)
  const scenarios = [s1, s2]
  const totalIn = scenarios.reduce((acc, s) => acc + (s.usage?.inputTokens ?? 0), 0)
  const totalOut = scenarios.reduce((acc, s) => acc + (s.usage?.outputTokens ?? 0), 0)
  const totalCached = scenarios.reduce((acc, s) => acc + (s.usage?.cachedTokens ?? 0), 0)
  const allPassed = scenarios.every((s) => s.passed)

  const report = {
    mode: opts.realModel ? 'real-model' : 'fake-model',
    provider: opts.provider,
    model: opts.model,
    effort: opts.effort,
    at: new Date().toISOString(),
    allPassed,
    totals: {
      calls: scenarios.length,
      inputTokens: totalIn,
      outputTokens: totalOut,
      cachedTokens: totalCached,
      avgInputTokensPerRun: Math.round(totalIn / scenarios.length),
      avgOutputTokensPerRun: Math.round(totalOut / scenarios.length),
    },
    scenarios,
  }

  console.log(JSON.stringify(report, null, 2))
  if (!allPassed) process.exitCode = 1
}

main().catch((err) => {
  console.error(err?.stack ?? err)
  process.exitCode = 1
})
