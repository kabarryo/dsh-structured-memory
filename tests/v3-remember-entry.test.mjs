/**
 * v3 remember entry points (U1 / R2):
 *   - `/remember` command registration + real handler: primary L1 as user,
 *     `<private>` stripped, session workspace/project or global scope, clear
 *     empty / overlong / unresolved-scope errors, no capture token required;
 *   - bridge `remember` action through the REAL runtime writes a scrubbed
 *     primary operator/user L1 and fills workspace/project scope from the
 *     session context (or rejects an unresolvable scope);
 *   - `remember` tool fills workspace/project scope from the agent cwd and
 *     rejects an unresolvable scope without consuming the token;
 *   - captured-intent false positives ("I can't remember this", "帮我确认一下
 *     他记住这个没有") mint no token via the real handleUserMessage; an
 *     explicit "请记住…" still mints; "不要记这个" writes a suppression (B2-A);
 * The VM render/click test for the panel "记住此条" entry lives in
 * tests/v3-ui.test.mjs (its shared fixture harness stays in that file so the
 * wiring audit still sees the known U2 patch-fixture violation).
 *
 * Temp dirs only; ~/.dsh is never touched.
 */

import { test, assert, assertEqual, fakeRequest, fakeResponse } from './lib/harness.mjs'
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply as applyV3 } from '../src/plugin.js'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import { makeKey, scopeMatches } from '../src/schema/layers.js'
import { composeInjectionFromStore } from '../src/retrieval/inject.js'
import { recallMemory, getMemory } from '../src/retrieval/expand.js'
import { STORE_BRIDGE_PATH, BRIDGE_CSRF_HEADER, bootstrapToken } from '../src/adapters/bridge.js'
import { PRIVACY_EPOCH_META_KEY } from '../src/lifecycle.js'

const WS = '/tmp/ws-a'
const WS2 = '/tmp/ws-b'

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function fakePluginCtx() {
  const tools = {}
  const routes = []
  const contexts = []
  const commands = {}
  const listeners = {}
  const disposers = []
  const webCtx = {
    webServer: { register(route) { routes.push(route); return () => {} } },
    commands: { register(definition) { commands[definition.name] = definition; return () => {} } },
    get: () => undefined,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
  }
  const ctx = {
    tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } },
    systemPrompt: { context: (entry) => { contexts.push(entry); return () => {} } },
    on: (name, handler) => { listeners[name] = handler; return () => {} },
    inject: (_deps, callback) => { callback(webCtx) },
    get: () => undefined,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
  }
  return { ctx, tools, routes, contexts, commands, listeners, disposers }
}

async function makePlugin() {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-remember-'))
  const fake = fakePluginCtx()
  const runtime = applyV3(fake.ctx, {
    memoryDir: dir,
    v3Enabled: true,
    autoDream: false,
    captureEnabled: false,
  })
  await runtime.initialized
  return {
    dir,
    root: runtime.repo.root,
    runtime,
    repo: runtime.repo,
    fake,
    command: (name, rawInput, agent) => fake.commands[name].handler({ rawInput, agent }),
    dispose: async () => {
      try { for (const dispose of fake.disposers) { try { dispose() } catch { /* ignore */ } } } catch { /* ignore */ }
      try { runtime.repo?.close() } catch { /* ignore */ }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

function agentOf(id, cwd = null) {
  return { id, session: { header: cwd === null ? {} : { cwd } } }
}

async function bridgePost(env, body) {
  const route = env.fake.routes.find((item) => item.path === STORE_BRIDGE_PATH)
  assert(route !== undefined, 'bridge route must be registered')
  const token = bootstrapToken(env.root, { now: Date.now() })
  const req = fakeRequest({ method: 'POST', url: STORE_BRIDGE_PATH, body, address: '127.0.0.1' })
  req.headers = {
    host: '127.0.0.1:3080',
    'content-type': 'application/json',
    [BRIDGE_CSRF_HEADER]: token,
  }
  const { res, out } = fakeResponse()
  await route.handler(req, res)
  let json = null
  try { json = JSON.parse(out.body) } catch { /* not json */ }
  return { status: out.status, json, raw: out.body }
}

async function currentStore(env) {
  return (await env.repo.readCurrent()).store
}

async function walkFiles(dir, out = []) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await walkFiles(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

async function rawHits(dir, needle) {
  const hits = []
  for (const file of await walkFiles(dir)) {
    let buffer
    try { buffer = await readFile(file) } catch { continue }
    if (buffer.includes(Buffer.from(needle, 'utf8'))) hits.push(file)
  }
  return hits
}

async function expectToolError(fn, pattern, label = '') {
  let caught = null
  try { await fn() } catch (error) { caught = error }
  assert(caught !== null, `${label || 'expected the call to be rejected'}`)
  assert(pattern.test(String(caught?.message ?? caught)), `${label}: ${String(caught?.message ?? caught)}`)
  return caught
}

// ===========================================================================
// U1 — /remember command
// ===========================================================================

test('v3 remember: /remember is registered and writes a primary user L1 in the session workspace scope without a token', async () => {
  const env = await makePlugin()
  try {
    const definition = env.fake.commands.remember
    assert(definition !== undefined, '/remember must be registered')
    assertEqual(definition.definitionId, 'dsh-structured-memory-remember')
    assertEqual(definition.name, 'remember')
    assert(typeof definition.description === 'string' && definition.description.includes('/remember'), 'description documents usage')
    assertEqual(typeof definition.handler, 'function')

    const content = '发布端口固定为 3080 REMEMBER-TOKEN-123'
    const agent = agentOf('s-rem', WS)
    const result = await env.command('remember', content, agent)
    assertEqual(result.kind, 'success', String(result.text))
    assert(result.text.includes('已记住'), 'success text says remembered')
    assert(result.text.includes('primary'), 'success text names the L1 evidence grade')

    const store = await currentStore(env)
    assertEqual(store.details.length, 1, 'one L1 detail written')
    const detail = store.details[0]
    assert(result.text.includes(detail.id), 'success text returns the id')
    assert(result.text.includes('修订 1'), 'success text returns the revision')
    assertEqual(detail.content, content)
    assertEqual(detail.quote, content)
    assertEqual(detail.evidenceGrade, 'primary')
    assertEqual(detail.source.actor, 'user')
    assertEqual(detail.source.sessionId, 's-rem')
    assertEqual(detail.generatedBy.kind, 'operator')
    assertEqual(detail.scope, { level: 'workspace', path: WS }, 'default scope is the session workspace')
    assertEqual(store.keys.length + store.experiences.length + store.capabilities.length, 0, '/remember writes only L1')
    assertEqual(env.repo.coordination.listTokens().length, 0, 'user command needs no capture token and mints none')

    // Visible through get + scoped recall (same scope hit, other scope miss).
    const expanded = await getMemory(env.repo, detail.id)
    assertEqual(expanded.found, true)
    const hit = await recallMemory(env.repo, { query: 'REMEMBER-TOKEN-123' }, { workspace: WS, project: { root: WS } })
    assert(hit.items.some((item) => item.id === detail.id), 'same-scope recall finds the remembered L1')
    const miss = await recallMemory(env.repo, { query: 'REMEMBER-TOKEN-123' }, { workspace: WS2, project: { root: WS2 } })
    assert(!miss.items.some((item) => item.id === detail.id), 'another workspace scope does not match')
    const scopedRecall = await env.command('memory', 'recall REMEMBER-TOKEN-123', agent)
    assert(String(scopedRecall.text).includes('REMEMBER-TOKEN-123'), '/memory recall with the same agent cwd finds it')
    const otherRecall = await env.command('memory', 'recall REMEMBER-TOKEN-123', agentOf('s-other', WS2))
    assert(String(otherRecall.text).includes('无命中'), '/memory recall from another workspace sees no hit')
  } finally {
    await env.dispose()
  }
})

test('v3 remember: /remember rejects empty/overlong text with clear errors and supports --global/--workspace/--project scopes', async () => {
  const env = await makePlugin()
  try {
    // Empty / whitespace.
    let result = await env.command('remember', '   ', agentOf('s1', WS))
    assertEqual(result.kind, 'error')
    assert(String(result.text).includes('用法') && String(result.text).includes('空内容'), `empty error should be clear: ${result.text}`)
    assertEqual(await env.repo.currentRevision(), 0, 'empty input writes nothing')

    // Overlong (max 20000 chars).
    result = await env.command('remember', 'x'.repeat(20001), agentOf('s1', WS))
    assertEqual(result.kind, 'error')
    assert(String(result.text).includes('20000') && /too long/i.test(String(result.text)), `overlong error should be clear: ${result.text}`)
    assertEqual(await env.repo.currentRevision(), 0, 'overlong input writes nothing')

    // Explicit scopes.
    const emptyAgent = agentOf('s-nocwd')
    result = await env.command('remember', 'global note REMEMBER-GLOBAL-1', emptyAgent)
    assertEqual(result.kind, 'success', String(result.text))
    let store = await currentStore(env)
    let last = store.details.at(-1)
    assertEqual(last.scope, { level: 'global' }, 'no cwd defaults to global scope')
    assertEqual(last.source.sessionId, 's-nocwd')

    result = await env.command('remember', 'global override REMEMBER-GLOBAL-2 --global', agentOf('s-global', WS))
    assertEqual(result.kind, 'success', String(result.text))
    store = await currentStore(env)
    last = store.details.at(-1)
    assertEqual(last.scope, { level: 'global' }, '--global overrides the session cwd')
    assert(!last.content.includes('--global'), 'the scope flag is not stored as content')

    result = await env.command('remember', 'project note REMEMBER-PROJECT-1 --project', agentOf('s-proj', WS))
    assertEqual(result.kind, 'success', String(result.text))
    store = await currentStore(env)
    last = store.details.at(-1)
    assertEqual(last.scope, { level: 'project', path: WS }, '--project fills the project root from cwd')
    assert(!last.content.includes('--project'))

    result = await env.command('remember', 'workspace flag REMEMBER-WS-1 --workspace', agentOf('s-ws', WS))
    assertEqual(result.kind, 'success', String(result.text))
    store = await currentStore(env)
    last = store.details.at(-1)
    assertEqual(last.scope, { level: 'workspace', path: WS }, '--workspace fills the workspace path from cwd')

    // Unresolvable workspace/project scope is rejected clearly, not stored unmatchable.
    const revBefore = await env.repo.currentRevision()
    result = await env.command('remember', 'no context REMEMBER-NOCWD-1 --workspace', emptyAgent)
    assertEqual(result.kind, 'error')
    assert(String(result.text).includes('workspace') && String(result.text).includes('invalid-scope'), `unresolved workspace error: ${result.text}`)
    result = await env.command('remember', 'no context REMEMBER-NOCWD-2 --project', emptyAgent)
    assertEqual(result.kind, 'error')
    assert(String(result.text).includes('project') && String(result.text).includes('invalid-scope'), `unresolved project error: ${result.text}`)
    assertEqual(await env.repo.currentRevision(), revBefore, 'rejected scopes write nothing')

    // Every stored workspace/project detail has a concrete path/remote.
    store = await currentStore(env)
    for (const detail of store.details) {
      if (detail.scope.level === 'workspace') assertEqual(typeof detail.scope.path, 'string', 'workspace details always carry a path')
      if (detail.scope.level === 'project') assert(detail.scope.path !== undefined || detail.scope.remote !== undefined, 'project details always carry a path/remote')
    }
  } finally {
    await env.dispose()
  }
})

test('v3 remember: /remember strips <private> spans before storing and rejects all-private content', async () => {
  const env = await makePlugin()
  try {
    const SECRET = 'SECRET-REMEMBER-9f'
    const result = await env.command('remember', `公开内容 REMEMBER-PUBLIC-1 <private>${SECRET}</private>`, agentOf('s-priv', WS))
    assertEqual(result.kind, 'success', String(result.text))
    assert(String(result.text).includes('已移除'), 'success text mentions the removed private span')
    const store = await currentStore(env)
    const detail = store.details[0]
    assert(detail.content.includes('公开内容 REMEMBER-PUBLIC-1'), 'public content stored')
    assert(!detail.content.includes(SECRET) && !detail.content.includes('<private>'), 'private content stripped from content')
    assert(!JsonOf(detail).includes(SECRET), 'private content stripped from quote/source too')
    assertEqual(await rawHits(env.root, SECRET), [], 'no raw private bytes in the v3 store files')

    const revBefore = await env.repo.currentRevision()
    const rejected = await env.command('remember', `<private>只有秘密 ${SECRET}2</private>`, agentOf('s-priv', WS))
    assertEqual(rejected.kind, 'error')
    assert(String(rejected.text).includes('content-empty'), `all-private error should mention content-empty: ${rejected.text}`)
    assertEqual(await env.repo.currentRevision(), revBefore, 'all-private remember writes nothing')
    assertEqual(await rawHits(env.root, `${SECRET}2`), [], 'rejected private text is not persisted')
  } finally {
    await env.dispose()
  }
})

function JsonOf(value) {
  return JSON.stringify(value)
}

// ===========================================================================
// U1 — bridge remember direct write (real runtime, shared helper)
// ===========================================================================

test('v3 remember: bridge remember writes a scrubbed primary operator/user L1 and validates empty/overlong input', async () => {
  const env = await makePlugin()
  try {
    const SECRET = 'SECRET-BRIDGE-9a'
    const content = `桥接记住 BRIDGE-TOKEN-1 <private>${SECRET}</private>`
    let response = await bridgePost(env, {
      action: 'remember', content, kind: 'decision', tags: ['bridge'], sessionId: 's-bridge',
    })
    assertEqual(response.status, 200, response.raw)
    assertEqual(response.json?.ok, true)
    assert(response.json.id.startsWith('d_'), 'returns the new L1 id')
    assertEqual(response.json.revision, 1)
    assertEqual(response.json.layer, 'detail')
    assertEqual(response.json.item.scope, { level: 'global' }, 'no scope argument defaults to global')
    assert(response.json.redacted > 0, 'redacted count reported')

    const store = await currentStore(env)
    assertEqual(store.details.length, 1)
    const detail = store.details[0]
    assertEqual(detail.evidenceGrade, 'primary')
    assertEqual(detail.source.actor, 'user')
    assertEqual(detail.generatedBy.kind, 'operator')
    assert(detail.content.includes('桥接记住 BRIDGE-TOKEN-1'))
    assert(!detail.content.includes(SECRET) && !detail.content.includes('<private>'), 'bridge remember strips <private>')
    assert(!JSON.stringify(detail).includes(SECRET))
    assertEqual(await rawHits(env.root, SECRET), [], 'no raw private bytes in the v3 store files')
    assertEqual(store.keys.length, 0, 'bridge remember writes no L2')
    assertEqual(env.repo.coordination.listTokens().length, 0, 'bridge remember needs no token')

    const revBefore = await env.repo.currentRevision()
    response = await bridgePost(env, { action: 'remember', content: '   ' })
    assertEqual(response.status, 400); assertEqual(response.json.code, 'content-empty')
    response = await bridgePost(env, { action: 'remember', content: '<private>只有秘密</private>' })
    assertEqual(response.status, 400); assertEqual(response.json.code, 'content-empty')
    response = await bridgePost(env, { action: 'remember', content: 'y'.repeat(20001) })
    assertEqual(response.status, 400); assertEqual(response.json.code, 'content-too-long')
    assertEqual(await env.repo.currentRevision(), revBefore, 'rejected bridge writes do not create a revision')

    // Visible via get + recall.
    const expanded = await getMemory(env.repo, detail.id)
    assertEqual(expanded.found, true, 'bridge-remembered L1 is retrievable')
    const recalled = await recallMemory(env.repo, { query: 'BRIDGE-TOKEN-1' }, {})
    assert(recalled.items.some((item) => item.id === detail.id))
  } finally {
    await env.dispose()
  }
})

test('v3 remember: bridge remember fills workspace/project scope from scopeCtx or sessionContexts and rejects unresolvable scopes', async () => {
  const env = await makePlugin()
  try {
    // Scope context stored for the session (e.g. by the event adapter/activity).
    env.runtime.setSessionScope('s-ws', { workspace: WS, project: { root: WS } })
    let response = await bridgePost(env, {
      action: 'remember', content: '工作区偏好 WORKSPACE-REM-1：WORKSPACE-INJECT-REM-1 is a workspace rule', scope: 'workspace', sessionId: 's-ws',
    })
    assertEqual(response.status, 200, response.raw)
    assertEqual(response.json.item.scope, { level: 'workspace', path: WS }, 'workspace path filled from sessionContexts')
    const workspaceDetail = (await currentStore(env)).details.at(-1)

    response = await bridgePost(env, {
      action: 'remember', content: '项目偏好 PROJECT-REM-1', scope: 'project', sessionId: 's-ws',
    })
    assertEqual(response.status, 200, response.raw)
    assertEqual(response.json.item.scope, { level: 'project', path: WS }, 'project root filled from sessionContexts')
    const projectDetail = (await currentStore(env)).details.at(-1)

    // Explicit body.scopeCtx works without a session id.
    response = await bridgePost(env, {
      action: 'remember', content: '显式上下文 WS2-REM-1', scope: 'workspace', scopeCtx: { workspace: WS2, project: { root: WS2 } },
    })
    assertEqual(response.status, 200, response.raw)
    assertEqual(response.json.item.scope, { level: 'workspace', path: WS2 })

    // Explicit scope.path is preserved, not overwritten by the session cwd.
    response = await bridgePost(env, {
      action: 'remember', content: '显式路径 EXPLICIT-REM-1', scope: { level: 'workspace', path: '/tmp/ws-explicit' }, sessionId: 's-ws',
    })
    assertEqual(response.status, 200, response.raw)
    assertEqual(response.json.item.scope, { level: 'workspace', path: '/tmp/ws-explicit' })

    // No path and no context → rejected clearly, nothing stored.
    const revBefore = await env.repo.currentRevision()
    response = await bridgePost(env, { action: 'remember', content: '无上下文 NOCTX-REM-1', scope: 'workspace' })
    assertEqual(response.status, 400, response.raw)
    assertEqual(response.json.code, 'invalid-scope')
    assert(String(response.json.message).includes('workspace'), `error explains the unresolved scope: ${response.json.message}`)
    response = await bridgePost(env, { action: 'remember', content: '无上下文 NOCTX-REM-2', scope: 'project', sessionId: 's-unknown' })
    assertEqual(response.status, 400, response.raw)
    assertEqual(response.json.code, 'invalid-scope')
    assertEqual(await env.repo.currentRevision(), revBefore, 'rejected scope writes nothing')

    // Same-scope recall matches the stored workspace/project records.
    assert(scopeMatches(workspaceDetail.scope, { workspace: WS, project: { root: WS } }))
    assert(!scopeMatches(workspaceDetail.scope, { workspace: WS2, project: { root: WS2 } }))
    const wsRecall = await recallMemory(env.repo, { query: 'WORKSPACE-REM-1' }, { workspace: WS, project: { root: WS } })
    assert(wsRecall.items.some((item) => item.id === workspaceDetail.id), 'workspace-scoped L1 is recalled in the same workspace')
    const otherRecall = await recallMemory(env.repo, { query: 'WORKSPACE-REM-1' }, { workspace: WS2, project: { root: WS2 } })
    assert(!otherRecall.items.some((item) => item.id === workspaceDetail.id), 'workspace-scoped L1 is invisible in another workspace')
    const projRecall = await recallMemory(env.repo, { query: 'PROJECT-REM-1' }, { workspace: WS, project: { root: WS } })
    assert(projRecall.items.some((item) => item.id === projectDetail.id), 'project-scoped L1 is recalled in the same project')

    // A same-scope active L2 (derived from the remembered L1) is injected only
    // under the same scope: proof the stored scope is matchable by injection.
    const key = makeKey({
      title: 'Workspace remembered rule',
      statement: 'WORKSPACE-INJECT-REM-1 is a workspace rule',
      kind: 'fact', importance: 4, status: 'active',
      derivedFrom: [workspaceDetail.id],
      scope: { level: 'workspace', path: WS },
      tags: [],
    }, { revision: 1, now: Date.now() })
    await env.repo.commit((draft) => { draft.keys.push(key) }, { reason: 'test:derive-workspace-key' })
    const store = await currentStore(env)
    const injected = composeInjectionFromStore(store, { config: env.config, scopeCtx: { workspace: WS, project: { root: WS } } })
    assert(injected.text.includes('WORKSPACE-INJECT-REM-1'), 'workspace-scoped L2 derived from remembered L1 is injected in the same scope')
    const notInjected = composeInjectionFromStore(store, { config: env.config, scopeCtx: {} })
    assert(!notInjected.text.includes('WORKSPACE-INJECT-REM-1'), 'workspace-scoped L2 is not injected without the workspace context')
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// R2 — remember tool scope filling
// ===========================================================================

test('v3 remember: remember tool fills workspace/project scope from the agent cwd and rejects an unresolvable scope without consuming the token', async () => {
  const env = await makePlugin()
  try {
    const tool = env.fake.tools.remember
    const cwdAgent = agentOf('s-tool', WS)
    const WS_TEXT = '工具工作区偏好 TOOL-WS-1'
    const token = await env.runtime.handleUserMessage({ sessionId: 's-tool', text: `请记住：${WS_TEXT}`, seq: 5, turn: 1 })
    assert(token !== null && token.id.startsWith('cr_'))
    let result = await tool.execute({
      content: WS_TEXT, quote: WS_TEXT, captureRequestId: token.id, scope: 'workspace',
    }, { agent: cwdAgent })
    assertEqual(result.ok, true)
    assertEqual(result.scope, { level: 'workspace', path: WS }, 'remember tool fills the workspace path from the agent cwd')
    let store = await currentStore(env)
    let detail = store.details.find((item) => item.id === result.id)
    assert(detail !== undefined && detail.scope.path === WS, 'stored L1 carries the concrete workspace path')

    const PROJ_TEXT = '工具项目偏好 TOOL-PROJ-1'
    const projToken = await env.runtime.handleUserMessage({ sessionId: 's-tool', text: `请记住：${PROJ_TEXT}`, seq: 6, turn: 2 })
    result = await tool.execute({
      content: PROJ_TEXT, quote: PROJ_TEXT, captureRequestId: projToken.id, scope: 'project',
    }, { agent: cwdAgent })
    assertEqual(result.ok, true)
    assertEqual(result.scope, { level: 'project', path: WS }, 'remember tool fills the project root from the agent cwd')

    // No scope context: workspace/project must be rejected clearly, not stored unmatchable.
    const NONE_TEXT = '无上下文偏好 TOOL-NONE-1'
    const noneAgent = agentOf('s-tool-nocwd')
    const noneToken = await env.runtime.handleUserMessage({ sessionId: 's-tool-nocwd', text: `请记住：${NONE_TEXT}`, seq: 7, turn: 1 })
    await expectToolError(
      () => tool.execute({ content: NONE_TEXT, quote: NONE_TEXT, captureRequestId: noneToken.id, scope: 'workspace' }, { agent: noneAgent }),
      /invalid-scope.*workspace|workspace.*invalid-scope/i,
      'workspace scope without a cwd must be rejected',
    )
    assertEqual(env.repo.getCaptureRequest(noneToken.id).usedAt, null, 'a rejected scope does not consume the one-time token')
    store = await currentStore(env)
    assert(!store.details.some((item) => item.content === NONE_TEXT), 'rejected remember writes no L1')
    assert(store.details.every((item) => item.scope.level !== 'workspace' || (typeof item.scope.path === 'string' && item.scope.path.length > 0)), 'no unmatchable workspace scope exists')

    const noProjToken = await env.runtime.handleUserMessage({ sessionId: 's-tool-nocwd', text: '请记住：无项目上下文 TOOL-NONE-2', seq: 8, turn: 2 })
    await expectToolError(
      () => tool.execute({ content: '无项目上下文 TOOL-NONE-2', quote: '无项目上下文 TOOL-NONE-2', captureRequestId: noProjToken.id, scope: 'project' }, { agent: noneAgent }),
      /invalid-scope.*project|project.*invalid-scope/i,
      'project scope without a cwd must be rejected',
    )

    // Explicit scope objects keep their values; the still-unused token then succeeds.
    result = await tool.execute({
      content: NONE_TEXT, quote: NONE_TEXT, captureRequestId: noneToken.id,
      scope: { level: 'workspace', path: '/tmp/ws-explicit' },
    }, { agent: noneAgent })
    assertEqual(result.ok, true)
    assertEqual(result.scope, { level: 'workspace', path: '/tmp/ws-explicit' }, 'explicit scope path preserved')
    assertEqual(env.repo.getCaptureRequest(noneToken.id).usedAt === null, false, 'the token is consumed by the successful retry')

    // save_memory uses the same rememberCore scope filling.
    const SAVE_TEXT = '保存工作区偏好 TOOL-SAVE-1'
    const saveToken = await env.runtime.handleUserMessage({ sessionId: 's-save', text: `请记住：${SAVE_TEXT}`, seq: 9, turn: 1 })
    result = await env.fake.tools.save_memory.execute({
      content: SAVE_TEXT, quote: SAVE_TEXT, captureRequestId: saveToken.id, scope: 'workspace',
    }, { agent: agentOf('s-save', WS) })
    assertEqual(result.ok, true)
    assertEqual(result.scope, { level: 'workspace', path: WS }, 'save_memory uses the same scope filling')
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// U1 — capture-intent false positives through the real runtime path
// ===========================================================================

test('v3 remember: capture-intent false positives mint no token via handleUserMessage; explicit requests still mint; "不要记这个" writes suppression', async () => {
  const env = await makePlugin()
  try {
    // False positives (audit F12): no token, no suppression, no L1, no forget result.
    for (const [seq, text] of [
      [1, "I can't remember this"],
      [2, '帮我确认一下他记住这个没有'],
      [3, 'I cannot remember that'],
      [4, '你还记得我上次说的配置吗'],
    ]) {
      const result = await env.runtime.handleUserMessage({ sessionId: 's-neg', text, seq, turn: seq })
      assertEqual(result, null, `false positive must not mint a token or forget: ${text}`)
    }
    assertEqual(env.repo.coordination.listTokens().length, 0, 'false positives mint no capture token')
    assertEqual((await currentStore(env)).suppressions.length, 0, 'false positives write no suppression')
    assertEqual((await currentStore(env)).details.length, 0, 'false positives write no L1')
    assertEqual(env.repo.coordination.getMeta(PRIVACY_EPOCH_META_KEY, null), null, 'false positives bump no privacy epoch')

    // Real explicit request still mints exactly one token.
    const token = await env.runtime.handleUserMessage({
      sessionId: 's-pos', text: '请记住：我的公开偏好是简洁', seq: 10, turn: 1,
    })
    assert(token !== null && token.id.startsWith('cr_'), 'explicit "请记住…" still mints a token')
    assertEqual(env.repo.coordination.listTokens().length, 1, 'exactly one token minted')

    // "不要记这个" writes a suppression, never a token (B2-A semantics kept).
    const forget = await env.runtime.handleUserMessage({
      sessionId: 's-neg', text: '不要记这个，太私人了', seq: 11, turn: 2,
    })
    assert(forget?.ok === true && forget.mode === 'suppress', `do-not-remember writes suppression: ${JSON.stringify(forget)}`)
    assertEqual(forget.targetId, null, 'nothing locatable, sourceRef/hash suppression only')
    assertEqual(env.repo.coordination.listTokens().length, 1, '"不要记这个" mints no token')
    const store = await currentStore(env)
    assert(store.suppressions.length > 0, 'suppression committed')
    assertEqual(store.details.length, 0, 'do-not-remember writes no L1')
    assertEqual(typeof env.repo.coordination.getMeta(PRIVACY_EPOCH_META_KEY, null), 'string', 'do-not-remember bumps the privacy epoch')
  } finally {
    await env.dispose()
  }
})
