/**
 * v3 real runtime injection path (R1 / R2 / P4):
 *   - the REAL `applyV3()` registration is used: the `systemPrompt.context`
 *     entry registered by the plugin is called with a DSH assembly context
 *     (`{ session: { id, header: { cwd } } }`) exactly as the host does —
 *     `plugin.getSnapshot -> adapter.text()`, not a fake getSnapshot and not a
 *     direct call to composeSessionInjection;
 *   - cold start: cache miss never falls back to runtime.latest; the first
 *     text call returns '' and kicks an async refresh that receives the full
 *     adapter options (context cwd / pinRevision), pins the CURRENT revision
 *     and includes global + workspace + project scopes;
 *   - normal external commits keep an already-pinned session's text stable;
 *     new sessions and explicit refresh see the new revision;
 *   - late setSessionScope invalidates the cached snapshot and recomputes a
 *     scoped snapshot at the pinned revision without /memory refresh;
 *   - /memory refresh and bridge `refresh` pass the computed scope through;
 *   - forget (suppress/archive), "don't remember" suppression and purge bump
 *     the atomic privacy epoch, invalidate same-runtime and second-runtime
 *     pinned caches, and the next injections drop the forgotten content
 *     without a manual refresh.
 *
 * Temp dirs only; ~/.dsh is never touched.
 */

import { test, assert, assertEqual, fakeRequest, fakeResponse } from './lib/harness.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { apply as applyV3 } from '../src/plugin.js'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import { makeDetail, makeKey } from '../src/schema/layers.js'
import { PRIVACY_EPOCH_META_KEY } from '../src/lifecycle.js'
import {
  STORE_BRIDGE_PATH, BRIDGE_CSRF_HEADER, bootstrapToken,
} from '../src/adapters/bridge.js'

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0)
const WS = '/tmp/ws-a'
const OTHER = '/tmp/ws-b'
const GLOBAL_TOKEN = 'GLOBAL-TOKEN-111'
const WS_TOKEN = 'WS-TOKEN-222'
const PROJECT_TOKEN = 'PROJECT-TOKEN-333'
const OTHER_TOKEN = 'OTHER-TOKEN-444'
const INJECT_TOKEN = 'INJECT-PURGE-TOKEN-999'
const KEEP_TOKEN = 'KEEP-TOKEN-777'
const REV2_TOKEN = 'REV2-TOKEN-555'

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function iso(ms = NOW) {
  return new Date(ms).toISOString()
}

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

async function makePlugin(extra = {}, existingDir = null) {
  const dir = existingDir ?? await mkdtemp(join(tmpdir(), 'dsm-v3-inject-'))
  const fake = fakePluginCtx()
  const runtime = applyV3(fake.ctx, {
    memoryDir: dir,
    v3Enabled: true,
    autoDream: false,
    captureEnabled: false,
    ...extra,
  })
  await runtime.initialized
  const injection = fake.contexts.find((entry) => entry.name === 'dsh-structured-memory')
  assert(injection !== undefined, 'plugin must register the memory systemPrompt.context entry')
  const contextOf = (sessionId, cwd = null) => ({
    session: { id: sessionId, header: cwd === null ? {} : { cwd } },
  })
  return {
    dir,
    root: runtime.repo.root,
    runtime,
    repo: runtime.repo,
    fake,
    injection,
    contextOf,
    // Call the host-registered provider exactly like DSH prompt assembly does.
    text: (sessionId, cwd = null) => injection.text(contextOf(sessionId, cwd)),
    command: (name, rawInput, agent) => fake.commands[name].handler({ rawInput, agent }),
    dispose: async () => {
      try { for (const task of runtime.scopeRefresh?.values?.() ?? []) await Promise.resolve(task).catch(() => {}) } catch { /* ignore */ }
      try { for (const dispose of fake.disposers) { try { dispose() } catch { /* ignore */ } } } catch { /* ignore */ }
      try { runtime.repo?.close() } catch { /* ignore */ }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

async function withRepo(dir, fn) {
  const config = normalizeConfig({ memoryDir: dir })
  const repo = await openRepository({ config })
  try {
    return await fn(repo)
  } finally {
    try { repo.close() } catch { /* ignore */ }
  }
}

async function waitFor(fn, { timeout = 4000, interval = 15 } = {}) {
  const started = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error(`waitFor timed out after ${timeout}ms`)
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

function primaryDetail(content, { title = null, scope = { level: 'global' }, sessionId = 'seed', seq = 1, at = NOW } = {}) {
  return makeDetail({
    title: title ?? content.slice(0, 60),
    content,
    kind: 'observation',
    quote: content,
    evidenceGrade: 'primary',
    source: { actor: 'user', sessionId, seq, at: iso(at) },
    scope,
    tags: [],
  }, { revision: 1, now: at })
}

function activeKey(statement, detailIds, { title = null, scope = { level: 'global' } } = {}) {
  return makeKey({
    title: title ?? statement.slice(0, 60),
    statement,
    kind: 'fact',
    importance: 4,
    status: 'active',
    derivedFrom: detailIds,
    scope,
    tags: [],
  }, { revision: 1, now: NOW })
}

/**
 * Seed rev1 with active L2 keys at global / workspace WS / project WS / other
 * workspace OTHER. Each statement carries a unique token so injection text can
 * be asserted directly.
 */
async function seedScopedStore(dir) {
  const seed = {
    dGlobal: primaryDetail(`Global rule: ${GLOBAL_TOKEN} applies everywhere.`, { title: 'Global detail' }),
    dWs: primaryDetail(`Workspace rule: ${WS_TOKEN} lives in ws-a.`, { title: 'Workspace detail', scope: { level: 'workspace', path: WS } }),
    dProject: primaryDetail(`Project rule: ${PROJECT_TOKEN} lives in ws-a.`, { title: 'Project detail', scope: { level: 'project', path: WS } }),
    dOther: primaryDetail(`Other workspace: ${OTHER_TOKEN} lives in ws-b.`, { title: 'Other detail', scope: { level: 'workspace', path: OTHER } }),
  }
  seed.kGlobal = activeKey(`${GLOBAL_TOKEN} applies everywhere`, [seed.dGlobal.id], { title: 'Global key', scope: { level: 'global' } })
  seed.kWs = activeKey(`${WS_TOKEN} workspace rule`, [seed.dWs.id], { title: 'Workspace key', scope: { level: 'workspace', path: WS } })
  seed.kProject = activeKey(`${PROJECT_TOKEN} project rule`, [seed.dProject.id], { title: 'Project key', scope: { level: 'project', path: WS } })
  seed.kOther = activeKey(`${OTHER_TOKEN} other workspace rule`, [seed.dOther.id], { title: 'Other key', scope: { level: 'workspace', path: OTHER } })
  await withRepo(dir, async (repo) => {
    await repo.commit((draft) => {
      draft.details.push(seed.dGlobal, seed.dWs, seed.dProject, seed.dOther)
      draft.keys.push(seed.kGlobal, seed.kWs, seed.kProject, seed.kOther)
    }, { baseRevision: 0, reason: 'seed:scoped', now: NOW })
  })
  return seed
}

/** Add one more global active L2 key (a normal, non-privacy revision). */
async function commitExtraGlobalKey(dir, token, { reason = 'external:commit', now = NOW + 1000 } = {}) {
  const detail = primaryDetail(`Later rule: ${token} arrives in a newer revision.`, { title: `Later detail ${token}`, at: now })
  const key = activeKey(`${token} later global rule`, [detail.id], { title: `Later key ${token}` })
  await withRepo(dir, async (repo) => {
    await repo.commit((draft) => {
      draft.details.push(detail)
      draft.keys.push(key)
    }, { reason, now })
  })
  return { detail, key }
}

/**
 * Seed rev1 with an active L2 key containing INJECT_PURGE_TOKEN plus an
 * unrelated KEEP_TOKEN key, so tests can observe the cleaned snapshot after a
 * privacy write.
 */
async function seedPrivacyStore(dir, token = INJECT_TOKEN) {
  // The two primary details use distinct source refs: a suppression records
  // the forgotten detail's sourceRef ({sessionId, seq}), which legitimately
  // hides other L1 from the same source message.
  const seed = {
    dTarget: primaryDetail(`Private plan: ${token} must never be injected after forget.`, { title: `Private detail ${token}`, sessionId: 'seed-target', seq: 1 }),
    dKeep: primaryDetail(`Public note: ${KEEP_TOKEN} should remain injected.`, { title: `Keep detail ${KEEP_TOKEN}`, sessionId: 'seed-keep', seq: 1 }),
  }
  // Statements are the captured L1 wording verbatim (grounded support); the
  // titles still carry the token for injection assertions.
  seed.kTarget = activeKey(seed.dTarget.content, [seed.dTarget.id], { title: `Target key ${token}` })
  seed.kKeep = activeKey(seed.dKeep.content, [seed.dKeep.id], { title: `Keep key ${KEEP_TOKEN}` })
  await withRepo(dir, async (repo) => {
    await repo.commit((draft) => {
      draft.details.push(seed.dTarget, seed.dKeep)
      draft.keys.push(seed.kTarget, seed.kKeep)
    }, { baseRevision: 0, reason: 'seed:privacy', now: NOW })
  })
  return seed
}

async function pinSession(env, sessionId, cwd = null, expectToken = GLOBAL_TOKEN) {
  const first = env.text(sessionId, cwd)
  assertEqual(first, '', `${sessionId}: cold text call returns '' before the async refresh`)
  const text = await waitFor(() => {
    const value = env.text(sessionId, cwd)
    return value.includes(expectToken) ? value : ''
  })
  return text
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

function epochOf(repo) {
  return repo.coordination.getMeta(PRIVACY_EPOCH_META_KEY, null)
}

// ===========================================================================
// R1 — current revision + scope + pin through the real apply() path
// ===========================================================================

test('v3 runtime injection: cold start after an external commit pins the CURRENT revision and injects scoped items', async () => {
  // Seed rev1 BEFORE applying the plugin, so runtime.latest is the rev1
  // snapshot; then commit rev2 from a separate Repository while the plugin is
  // running (an external commit).
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-inject-'))
  await seedScopedStore(dir)
  const env = await makePlugin({}, dir)
  try {
    assertEqual(await env.repo.currentRevision(), 1)
    const latestBefore = env.runtime.getSnapshot(null)
    assert(latestBefore.text.includes(GLOBAL_TOKEN), 'latest fallback snapshot exists (rev1)')

    await commitExtraGlobalKey(env.dir, REV2_TOKEN)

    // getSnapshot(sessionId) must NEVER fall back to runtime.latest.
    const miss = env.runtime.getSnapshot('s-cold')
    assert(miss === null || miss === undefined, `session cache miss must return null/undefined, got ${JSON.stringify(miss && { revision: miss.revision })}`)
    assertEqual(env.runtime.getSnapshot(null).revision, 1, 'latest fallback is still the stale rev1 snapshot')
    assertEqual(await env.repo.currentRevision(), 2)

    // Capture the exact options the adapter passes to refreshSnapshot.
    const refreshCalls = []
    const originalRefresh = env.runtime.refreshSnapshot
    env.runtime.refreshSnapshot = async (sessionId, options) => {
      refreshCalls.push({ sessionId, options })
      return originalRefresh(sessionId, options)
    }

    const first = env.injection.text(env.contextOf('s-cold', WS))
    assertEqual(first, '', 'cold path first text call returns empty (async refresh contract)')
    const text = await waitFor(() => {
      const value = env.injection.text(env.contextOf('s-cold', WS))
      return value.includes(REV2_TOKEN) ? value : ''
    })
    assert(text.includes(GLOBAL_TOKEN), 'global key is injected')
    assert(text.includes(WS_TOKEN), 'workspace key for the session cwd is injected')
    assert(text.includes(PROJECT_TOKEN), 'project key for the session cwd is injected')
    assert(!text.includes(OTHER_TOKEN), 'workspace key for another cwd must not be injected')

    // The full options object from the adapter reached runtime.refreshSnapshot,
    // including the DSH context with the cwd that seeded the scope.
    assert(refreshCalls.length >= 1, 'adapter must call refreshSnapshot')
    const call = refreshCalls[0]
    assertEqual(call.sessionId, 's-cold')
    assert(call.options !== null && typeof call.options === 'object', 'refreshSnapshot receives the options object')
    assertEqual(call.options.context?.session?.header?.cwd, WS, 'options.context carries the session cwd')
    assertEqual(call.options.forceRefresh, false)
    assert('pinRevision' in call.options, 'options.pinRevision is passed through')

    // Pinned at the CURRENT revision (rev2), not stale latest (rev1).
    assertEqual(env.runtime.pins.get('s-cold')?.revision, 2, 'new session pins rev2')
    const snapshot = env.runtime.getSnapshot('s-cold')
    assert(snapshot !== null && snapshot.revision === 2, 'cached session snapshot is rev2')
    assertEqual(snapshot.scopeSig, JSON.stringify({ workspace: WS, project: { root: WS } }), 'snapshot records the effective scope signature')
    assertEqual(env.runtime.sessionContexts.get('s-cold'), { workspace: WS, project: { root: WS } }, 'cwd seeded sessionContexts')

    // The snapshot is stable across repeated assembly calls (prefix stability).
    assertEqual(env.injection.text(env.contextOf('s-cold', WS)), text)
    assertEqual(env.runtime.pins.get('s-cold')?.revision, 2)
  } finally {
    await env.dispose()
  }
})

test('v3 runtime injection: normal external commit keeps a pinned session stable; new session and refresh see the new revision', async () => {
  const env = await makePlugin()
  try {
    await seedScopedStore(env.dir)
    const pinnedText = await pinSession(env, 's-pin', WS, GLOBAL_TOKEN)
    assertEqual(env.runtime.pins.get('s-pin')?.revision, 1)
    assert(pinnedText.includes(WS_TOKEN) && pinnedText.includes(PROJECT_TOKEN))

    // Normal (non-privacy) external commit = dream-like revision bump.
    await commitExtraGlobalKey(env.dir, REV2_TOKEN)
    assertEqual(await env.repo.currentRevision(), 2)
    assertEqual(epochOf(env.repo), null, 'a normal commit writes no privacy epoch')

    // Already-pinned session keeps its exact text and rev1 pin.
    for (let i = 0; i < 3; i += 1) {
      const text = env.injection.text(env.contextOf('s-pin', WS))
      assertEqual(text, pinnedText, 'pinned session text must not change on a normal commit')
      assert(!text.includes(REV2_TOKEN), 'pinned session must not see rev2 content')
    }
    assertEqual(env.runtime.pins.get('s-pin')?.revision, 1, 'normal commit does not move the pin')
    assertEqual(env.runtime.getSnapshot('s-pin')?.revision, 1)

    // A new session cold-starts on the current revision.
    const newText = await waitFor(() => {
      const value = env.injection.text(env.contextOf('s-new', WS))
      return value.includes(REV2_TOKEN) ? value : ''
    })
    assert(newText.includes(GLOBAL_TOKEN) && newText.includes(WS_TOKEN), 'new session gets scoped content too')
    assertEqual(env.runtime.pins.get('s-new')?.revision, 2, 'new session pins current rev2')

    // Explicit /memory refresh re-pins the old session to the current revision
    // and applies the current scope. The next assembly serves the new snapshot.
    const agent = { id: 's-pin', session: { header: { cwd: WS } } }
    const refreshed = await env.command('memory', 'refresh', agent)
    assertEqual(refreshed.kind, 'success', String(refreshed.text))
    assert(String(refreshed.text).includes('2'), 'refresh message mentions the new revision')
    assertEqual(env.runtime.pins.get('s-pin')?.revision, 2, '/memory refresh moves the pin to current')
    const afterRefresh = env.injection.text(env.contextOf('s-pin', WS))
    assert(afterRefresh.includes(REV2_TOKEN), 'refreshed session sees rev2 content')
    assert(afterRefresh.includes(WS_TOKEN), 'refreshed session keeps its scoped content')
    assertEqual(afterRefresh, newText, 'scoped snapshot text matches the new session at the same revision')
  } finally {
    await env.dispose()
  }
})

test('v3 runtime injection: late setSessionScope invalidates the cached text and recomputes a scoped snapshot without /memory refresh', async () => {
  const env = await makePlugin()
  try {
    await seedScopedStore(env.dir)
    // Cold session whose context has no cwd: only global content is injected.
    const first = env.text('s-late')
    assertEqual(first, '')
    const globalOnly = await waitFor(() => {
      const value = env.text('s-late')
      return value.includes(GLOBAL_TOKEN) ? value : ''
    })
    assert(!globalOnly.includes(WS_TOKEN), 'unknown scope injects no workspace item')
    assert(!globalOnly.includes(PROJECT_TOKEN), 'unknown scope injects no project item')
    assertEqual(env.runtime.pins.get('s-late')?.revision, 1)
    assertEqual(env.runtime.getSnapshot('s-late')?.scopeSig, '{}', 'snapshot scope signature is empty before scope is known')

    // Scope becomes known after the session already has a cached snapshot.
    const changed = env.runtime.setSessionScope('s-late', { workspace: WS, project: { root: WS } })
    assertEqual(changed, true, 'setSessionScope reports the scope change')
    assertEqual(env.runtime.snapshotCache.has('s-late'), false, 'old-scope snapshot is invalidated synchronously')

    // Adapter must not serve the stale global-only text on the very next call.
    const immediate = env.text('s-late')
    assert(immediate === '' || immediate.includes(WS_TOKEN), `old-scope text must not be served after scope change; got ${JSON.stringify(immediate.slice(0, 80))}`)

    const scopedText = await waitFor(() => {
      const value = env.text('s-late')
      return value.includes(WS_TOKEN) ? value : ''
    })
    assert(scopedText.includes(GLOBAL_TOKEN), 'global content is still present')
    assert(scopedText.includes(PROJECT_TOKEN), 'project content appears after scoped refresh')
    assert(!scopedText.includes(OTHER_TOKEN), 'other-workspace content is still excluded')
    assertEqual(env.runtime.pins.get('s-late')?.revision, 1, 'scope rebuild stays on the pinned revision')
    assertEqual(env.runtime.getSnapshot('s-late')?.scopeSig, JSON.stringify({ workspace: WS, project: { root: WS } }))
  } finally {
    await env.dispose()
  }
})

test('v3 runtime injection: /memory refresh and bridge refresh pass the computed scope through', async () => {
  const env = await makePlugin()
  try {
    await seedScopedStore(env.dir)
    const agentOf = (sessionId) => ({ id: sessionId, session: { header: { cwd: WS } } })

    // /memory refresh with an agent cwd: session starts without scope, then
    // the command's computed scopeCtx must reach refreshSession.
    const coldGlobal = env.text('s-cmd')
    assertEqual(coldGlobal, '')
    await waitFor(() => (env.text('s-cmd').includes(GLOBAL_TOKEN) ? true : false))
    assert(!env.text('s-cmd').includes(WS_TOKEN))
    const cmd = await env.command('memory', 'refresh', agentOf('s-cmd'))
    assertEqual(cmd.kind, 'success', String(cmd.text))
    assert(String(cmd.text).includes('修订'), 'refresh message mentions the revision')
    assertEqual(env.runtime.sessionContexts.get('s-cmd'), { workspace: WS, project: { root: WS } }, '/memory refresh stores the computed scope')
    assert(env.runtime.getSnapshot('s-cmd')?.text.includes(WS_TOKEN), 'refreshSession recomputed the scoped snapshot')
    assert(env.text('s-cmd').includes(WS_TOKEN), 'next text call serves the scoped snapshot')

    // Bridge action refresh with body cwd: compute scope before refreshing and
    // pass it through refreshSession (previously dropped by actionRefresh).
    const coldBridge = env.text('s-bridge')
    assertEqual(coldBridge, '')
    await waitFor(() => (env.text('s-bridge').includes(GLOBAL_TOKEN) ? true : false))
    assert(!env.text('s-bridge').includes(WS_TOKEN))
    const refreshCalls = []
    const originalRefreshSession = env.runtime.refreshSession
    env.runtime.refreshSession = async (sessionId, scopeCtx) => {
      refreshCalls.push({ sessionId, scopeCtx })
      return originalRefreshSession(sessionId, scopeCtx)
    }
    const response = await bridgePost(env, { action: 'refresh', sessionId: 's-bridge', cwd: WS })
    assertEqual(response.status, 200, response.raw)
    assertEqual(response.json?.ok, true)
    assertEqual(refreshCalls.length, 1, 'bridge refresh calls runtime.refreshSession once')
    assertEqual(refreshCalls[0].sessionId, 's-bridge')
    assertEqual(refreshCalls[0].scopeCtx, { workspace: WS, project: { root: WS } }, 'bridge passes the computed scopeCtx')
    assertEqual(env.runtime.sessionContexts.get('s-bridge'), { workspace: WS, project: { root: WS } })
    assert(env.runtime.getSnapshot('s-bridge')?.text.includes(WS_TOKEN), 'bridge refresh recomputed the scoped snapshot')
    const textAfter = env.text('s-bridge')
    assert(textAfter.includes(WS_TOKEN), 'next assembly serves the bridge-refreshed scoped snapshot')
    assert(!textAfter.includes(OTHER_TOKEN))
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// P4 — privacy epoch invalidation (same runtime, second runtime, cross path)
// ===========================================================================

test('v3 runtime injection: /memory forget (suppress) bumps the epoch and drops a pinned session\'s forgotten text without manual refresh', async () => {
  const env = await makePlugin()
  try {
    const seed = await seedPrivacyStore(env.dir)
    const pinned = await pinSession(env, 's-forget', WS, INJECT_TOKEN)
    assert(pinned.includes(INJECT_TOKEN) && pinned.includes(KEEP_TOKEN), 'pre-forget injection contains both tokens')
    assertEqual(env.runtime.pins.get('s-forget')?.revision, 1)
    assertEqual(epochOf(env.repo), null, 'no privacy epoch before any privacy write')

    const agent = { id: 's-forget', session: { header: { cwd: WS } } }
    const result = await env.command('memory', `forget ${seed.kTarget.id}`, agent)
    assertEqual(result.kind, 'success', String(result.text))

    const epoch = epochOf(env.repo)
    assert(typeof epoch === 'string' && epoch.length > 0, 'forget commit stored a privacy_epoch token')
    assertEqual(env.runtime.privacyEpoch, epoch, 'in-process runtime adopts the new epoch immediately')
    assertEqual(env.runtime.snapshotCache.size, 0, 'runtime snapshot cache is cleared in-process')
    assertEqual(env.runtime.pins.get('s-forget'), null, 'pins are dropped so the next injection repins to current')

    // The very next assembly must not contain the forgotten token.
    const immediate = env.injection.text(env.contextOf('s-forget', WS))
    assert(!immediate.includes(INJECT_TOKEN), 'next injection after forget never contains the forgotten content')
    const clean = await waitFor(() => {
      const value = env.injection.text(env.contextOf('s-forget', WS))
      return value.includes(KEEP_TOKEN) && !value.includes(INJECT_TOKEN) ? value : ''
    })
    assert(!clean.includes(INJECT_TOKEN), 'refreshed snapshot after forget is clean')
    assertEqual(env.runtime.pins.get('s-forget')?.revision, 2, 'session is repinned to the post-forget current revision')
    assertEqual(env.runtime.getSnapshot('s-forget')?.revision, 2)
    assertEqual(env.runtime.getSnapshot('s-forget')?.text.includes(INJECT_TOKEN), false)

    // A failed forget (unknown object) must NOT bump the epoch.
    const failed = await env.runtime.forget({ objectId: 'k_does_not_exist', mode: 'suppress' })
    assertEqual(failed.ok, false)
    assertEqual(epochOf(env.repo), epoch, 'failed forget leaves the privacy epoch untouched')
  } finally {
    await env.dispose()
  }
})

test('v3 runtime injection: explicit archive forget also bumps the epoch and invalidates a pinned snapshot', async () => {
  const env = await makePlugin()
  try {
    const seed = await seedPrivacyStore(env.dir)
    await pinSession(env, 's-archive', WS, INJECT_TOKEN)
    const before = epochOf(env.repo)
    const agent = { id: 's-archive', session: { header: { cwd: WS } } }
    const result = await env.command('memory', `forget ${seed.kTarget.id} archive`, agent)
    assertEqual(result.kind, 'success', String(result.text))
    const epoch = epochOf(env.repo)
    assert(typeof epoch === 'string' && epoch.length > 0 && epoch !== before, 'archive forget bumps the epoch')
    assertEqual(env.runtime.privacyEpoch, epoch)
    const immediate = env.injection.text(env.contextOf('s-archive', WS))
    assert(!immediate.includes(INJECT_TOKEN), 'archive-forgotten content is not served from the old pin')
    const clean = await waitFor(() => {
      const value = env.injection.text(env.contextOf('s-archive', WS))
      return value.includes(KEEP_TOKEN) && !value.includes(INJECT_TOKEN) ? value : ''
    })
    assert(!clean.includes(INJECT_TOKEN))
    assertEqual(env.runtime.pins.get('s-archive')?.revision, 2)
  } finally {
    await env.dispose()
  }
})

test('v3 runtime injection: /memory purge bumps the epoch and the next injection drops the purged token', async () => {
  const env = await makePlugin()
  try {
    await seedPrivacyStore(env.dir)
    await pinSession(env, 's-purge', WS, INJECT_TOKEN)
    const agent = { id: 's-purge', session: { header: { cwd: WS } } }
    const result = await env.command('memory', `purge ${INJECT_TOKEN} --confirm`, agent)
    assertEqual(result.kind, 'success', String(result.text))
    const epoch = epochOf(env.repo)
    assert(typeof epoch === 'string' && epoch.length > 0, 'purge commit stored a privacy_epoch token')
    assertEqual(env.runtime.privacyEpoch, epoch)
    assertEqual(env.runtime.snapshotCache.size, 0)
    assertEqual(env.runtime.pins.get('s-purge'), null)

    const immediate = env.injection.text(env.contextOf('s-purge', WS))
    assert(!immediate.includes(INJECT_TOKEN), 'next injection after purge never contains the purged content')
    const clean = await waitFor(() => {
      const value = env.injection.text(env.contextOf('s-purge', WS))
      return value.includes(KEEP_TOKEN) && !value.includes(INJECT_TOKEN) ? value : ''
    })
    assert(!clean.includes(INJECT_TOKEN))
    assertEqual(env.runtime.pins.get('s-purge')?.revision, 2, 'purge leaves the store valid and repins current')
    assertEqual(env.runtime.getSnapshot('s-purge')?.text.includes(INJECT_TOKEN), false)
  } finally {
    await env.dispose()
  }
})

test('v3 runtime injection: natural-language "不要记这个" suppression bumps the epoch (no token minted)', async () => {
  const env = await makePlugin()
  try {
    await seedPrivacyStore(env.dir)
    const before = epochOf(env.repo)
    const tokenCountBefore = env.repo.coordination.listTokens().length
    const result = await env.runtime.handleUserMessage({
      sessionId: 's-dont', text: '不要记这个，太私人了', seq: 21, turn: 1,
    })
    assert(result?.ok === true && result.mode === 'suppress', `expected suppression result, got ${JSON.stringify(result)}`)
    const epoch = epochOf(env.repo)
    assert(typeof epoch === 'string' && epoch.length > 0 && epoch !== before, 'standalone suppression commits a privacy epoch')
    assertEqual(env.runtime.privacyEpoch, epoch, 'runtime adopts the new epoch')
    assertEqual(env.repo.coordination.listTokens().length, tokenCountBefore, 'no capture token minted for "不要记这个"')
    // The next injection on a pinned session (if any) would repin; here assert
    // the runtime cache is cleared and the epoch is observable.
    assertEqual(env.runtime.snapshotCache.size, 0)
  } finally {
    await env.dispose()
  }
})

test('v3 runtime injection: a second runtime instance notices the privacy epoch, drops its cached pinned text, and serves the clean current revision', async () => {
  const env1 = await makePlugin()
  const env2 = await makePlugin({ memoryDir: env1.dir })
  try {
    // Both runtimes must point at the same store root (they opened the same
    // temp memoryDir independently, like two DSH processes on one ~/.dsh).
    assertEqual(env1.root, env2.root)
    const seed = await seedPrivacyStore(env1.dir)

    const text1 = await pinSession(env1, 's-one', WS, INJECT_TOKEN)
    const text2 = await pinSession(env2, 's-two', WS, INJECT_TOKEN)
    assert(text1.includes(INJECT_TOKEN) && text2.includes(INJECT_TOKEN))
    assertEqual(env1.runtime.pins.get('s-one')?.revision, 1)
    assertEqual(env2.runtime.pins.get('s-two')?.revision, 1)
    assertEqual(epochOf(env1.repo), null)

    // Forget through runtime 1 only.
    const forgotten = await env1.runtime.forget({ objectId: seed.kTarget.id, mode: 'suppress' })
    assertEqual(forgotten.ok, true, JSON.stringify(forgotten))
    const epoch = epochOf(env1.repo)
    assert(typeof epoch === 'string' && epoch.length > 0)
    // Runtime 2 has not read the epoch yet: its cached pin is stale.
    assertEqual(env2.runtime.privacyEpoch, null)
    assertEqual(env2.runtime.getPrivacyEpoch(), epoch, 'second runtime reads the new epoch from shared coordination meta')
    assertEqual(env2.runtime.snapshotCache.get('s-two')?.revision, 1, 'before syncing, runtime2 still holds its old cached snapshot')
    assertEqual(env2.runtime.getSnapshot('s-two'), null, 'getSnapshot detects the epoch change and drops the stale cache')
    assertEqual(env2.runtime.privacyEpoch, epoch, 'getSnapshot syncs and adopts the new epoch')
    assertEqual(env2.runtime.snapshotCache.size, 0, 'runtime2 snapshot cache cleared on epoch change')
    assertEqual(env2.runtime.pins.get('s-two'), null, 'runtime2 pins cleared on epoch change')

    // Next assembly on runtime2 must not contain the forgotten content and
    // must rebuild on the current revision.
    const immediate2 = env2.injection.text(env2.contextOf('s-two', WS))
    assert(!immediate2.includes(INJECT_TOKEN), 'second runtime next injection never serves the old pinned forgotten text')
    const clean2 = await waitFor(() => {
      const value = env2.injection.text(env2.contextOf('s-two', WS))
      return value.includes(KEEP_TOKEN) && !value.includes(INJECT_TOKEN) ? value : ''
    })
    assert(!clean2.includes(INJECT_TOKEN))
    assertEqual(env2.runtime.pins.get('s-two')?.revision, 2, 'second runtime repins to the current revision')
    assertEqual(env2.runtime.getSnapshot('s-two')?.revision, 2)
  } finally {
    await env2.dispose()
    await env1.dispose()
  }
})

test('v3 runtime injection: a forget in a separate child process invalidates this runtime\'s pinned text (cross-process epoch)', async () => {
  const env = await makePlugin()
  try {
    const seed = await seedPrivacyStore(env.dir)
    await pinSession(env, 's-xproc', WS, INJECT_TOKEN)
    const epochBefore = epochOf(env.repo)
    assertEqual(env.runtime.privacyEpoch, epochBefore)

    // A truly separate process (own Repository / SQLite connection) forgets
    // the target while this runtime still has the token pinned in memory.
    const configUrl = new URL('../src/config.js', import.meta.url).href
    const repositoryUrl = new URL('../src/store/repository.js', import.meta.url).href
    const lifecycleUrl = new URL('../src/lifecycle.js', import.meta.url).href
    const script = [
      `const { normalizeConfig } = await import(${JSON.stringify(configUrl)})`,
      `const { openRepository } = await import(${JSON.stringify(repositoryUrl)})`,
      `const { forgetObject } = await import(${JSON.stringify(lifecycleUrl)})`,
      `const config = normalizeConfig({ memoryDir: ${JSON.stringify(env.dir)} })`,
      'const repo = await openRepository({ config })',
      'try {',
      `  const result = await forgetObject(repo, { objectId: ${JSON.stringify(seed.kTarget.id)}, mode: 'suppress', reason: 'cross-process test', now: Date.now() })`,
      '  process.stdout.write(JSON.stringify({ ok: result.ok, revision: result.revision }))',
      '} finally { repo.close() }',
    ].join('\n')
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 8000 })
    assertEqual(child.status, 0, `child forget failed: ${child.stderr}`)
    const childOut = String(child.stdout).split('\n').map((line) => line.trim()).filter((line) => line.startsWith('{')).at(-1)
    const parsed = JSON.parse(childOut)
    assertEqual(parsed.ok, true, 'child process forget succeeded')

    const epoch = epochOf(env.repo)
    assert(typeof epoch === 'string' && epoch.length > 0 && epoch !== epochBefore, 'child process wrote a new privacy epoch')
    assertEqual(env.runtime.privacyEpoch, epochBefore, 'this runtime has not seen the child epoch yet')

    const immediate = env.injection.text(env.contextOf('s-xproc', WS))
    assert(!immediate.includes(INJECT_TOKEN), 'child-process forget invalidates the old pinned text before any manual refresh')
    const clean = await waitFor(() => {
      const value = env.injection.text(env.contextOf('s-xproc', WS))
      return value.includes(KEEP_TOKEN) && !value.includes(INJECT_TOKEN) ? value : ''
    })
    assert(!clean.includes(INJECT_TOKEN))
    assertEqual(env.runtime.pins.get('s-xproc')?.revision, 2, 'runtime repins to the current revision after the child commit')
    assertEqual(env.runtime.privacyEpoch, epoch, 'runtime adopts the epoch written by the child process')
  } finally {
    await env.dispose()
  }
})
