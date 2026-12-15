/**
 * v3 loopback HTTP bridge: auth matrix (loopback/Host/Origin/Sec-Fetch-Site/
 * CSRF/content-type), bootstrap token file, views (overview/list/get/dreams/
 * review/settings/doctor), and POST actions (remember, purge confirm, review
 * accept/reject, dream.run, settings.save, rollback, migration.run, ...).
 */

import { test, assert, assertEqual, fakeRequest, fakeResponse } from './lib/harness.mjs'
import { mkdtemp, rm, stat, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import { makeDetail, makeKey, computeContextKey } from '../src/schema/layers.js'
import { selectStageInputs } from '../src/dream/queue.js'
import {
  STORE_BRIDGE_PATH, BRIDGE_CSRF_HEADER, bootstrapToken, checkBridgeAuth, createBridgeHandler,
  installBridge, isLoopbackRequest, parseLoopbackHost, readBridgeBody, resetBridgeTokenCache,
  sendBridgeJson, buildEvidenceDiagnostics,
} from '../src/adapters/bridge.js'

const PATH = STORE_BRIDGE_PATH
const HOST = '127.0.0.1:3080'

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

async function call(handler, options = {}) {
  const { res, out } = fakeResponse()
  await handler(makeReq(options), res)
  let json = null
  try { json = JSON.parse(out.body) } catch { /* not json */ }
  return { status: out.status, json, raw: out.body, headers: out.headers }
}

function makeReq({ method = 'GET', view = null, action = null, params = null, body, token, headers = {}, address = '127.0.0.1' } = {}) {
  const url = new URL(`http://127.0.0.1${PATH}`)
  if (view !== null) url.searchParams.set('view', view)
  if (action !== null) url.searchParams.set('action', action)
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value))
  }
  const finalHeaders = { host: HOST }
  if (method === 'POST' && body !== undefined) finalHeaders['content-type'] = 'application/json'
  if (token !== undefined && token !== null) finalHeaders[BRIDGE_CSRF_HEADER] = token
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (value === null || value === undefined) delete finalHeaders[lower]
    else finalHeaders[lower] = value
  }
  const req = fakeRequest({ method, url: `${url.pathname}${url.search}`, body, address })
  req.headers = finalHeaders
  return req
}

async function bootstrap(handler) {
  const result = await call(handler, { view: 'bootstrap' })
  assertEqual(result.status, 200, 'bootstrap must succeed for a same-origin loopback request')
  assert(result.json?.ok === true, 'bootstrap ok')
  return result.json.token
}

function makeDetailRecord(text, { sessionId = 's1', seq = 1, kind = 'decision', tags = ['deploy'], scope = { level: 'global' } } = {}) {
  return makeDetail({
    title: text.slice(0, 30),
    content: text,
    kind,
    evidenceGrade: 'primary',
    source: { actor: 'user', sessionId, seq, at: new Date().toISOString() },
    quote: text,
    scope,
    tags,
  }, { generatedBy: { kind: 'agent', sessionId, dreamId: null } })
}

async function seedBasic(repo) {
  await repo.commit((draft, ctx) => {
    const revision = ctx.revision + 1
    const d1 = makeDetailRecord('部署端口是 8080', { sessionId: 's1', seq: 1 })
    d1.createdAt = new Date(ctx.now).toISOString()
    d1.createdRevision = revision
    const d2 = makeDetailRecord('测试环境端口是 9090', { sessionId: 's2', seq: 2, tags: ['testing'] })
    d2.createdAt = new Date(ctx.now).toISOString()
    d2.createdRevision = revision
    draft.details.push(d1, d2)
    draft.keys.push(makeKey({
      title: '部署端口', statement: '部署端口是 8080', kind: 'fact', importance: 4, status: 'active',
      scope: { level: 'global' }, tags: ['deploy'], derivedFrom: [d1.id],
    }, { revision, now: ctx.now, generatedBy: { kind: 'agent', sessionId: 's1', dreamId: null } }))
    draft.keys.push(makeKey({
      title: '测试环境端口（候选）', statement: '测试环境端口是 9090', kind: 'fact', importance: 2, status: 'candidate',
      scope: { level: 'global' }, tags: ['testing'], derivedFrom: [d2.id],
    }, { revision, now: ctx.now, generatedBy: { kind: 'agent', sessionId: 's2', dreamId: null } }))
    return draft
  }, { reason: 'test-seed' })
}

async function setup({ v2Data = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-bridge-'))
  const config = normalizeConfig({ memoryDir: dir })
  const repo = await openRepository({ config })
  const pinMap = new Map()
  const pins = {
    get: (sessionId) => pinMap.get(sessionId) ?? null,
    pin: (sessionId, revision) => { pinMap.set(sessionId, { revision, pinnedAt: Date.now() }) },
    refresh: (sessionId, revision) => { pinMap.set(sessionId, { revision, pinnedAt: Date.now() }) },
    clear: (sessionId) => { pinMap.delete(sessionId) },
    clearAll: () => pinMap.clear(),
  }
  let currentSession = null
  const calls = {
    feedback: [], forget: [], purge: [], runCycle: [], acceptProposal: [], rejectProposal: [],
    rollbackDream: [], refreshSession: [], maintenance: 0, migrateV2: 0, migrateV2Args: [], doctor: 0, applyConfigField: [],
  }
  const settingsCalls = []
  const services = {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'other' }],
      listModels: async (provider) => provider === 'deepseek'
        ? [{ id: 'deepseek-reasoner', name: 'Reasoner' }, { id: 'deepseek-chat', name: 'Chat' }]
        : [],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'low' }], defaultEffort: 'high' } }),
    },
    settings: {
      mutate: async (name, ops) => { settingsCalls.push({ name, ops }); return { ok: true } },
    },
  }
  const webCtx = { get: (key) => services[key] }
  const runtime = {
    repo, config, pins, notes: null,
    scopeContextOf: (agent) => {
      const cwd = agent?.cwd ?? agent?.session?.header?.cwd
      return typeof cwd === 'string' && cwd.length > 0 ? { workspace: cwd, project: { root: cwd } } : {}
    },
    sessionIdOf: (agent) => (typeof agent === 'string' ? agent : agent?.id ?? null),
    currentSessionId: () => currentSession,
    applyConfigField: (field, value) => {
      calls.applyConfigField.push({ field, value })
      // Mirror the real runtime: mutate the shared normalised config in place.
      if (field === 'autoMode') config.autoMode = value
      if (field === 'autoDream') config.autoDream = value
      if (field === 'batchSize') config.batchSize = value
    },
    inspectStatus: async () => ({
      revision: await repo.currentRevision(),
      counts: {}, active: {}, lastCycle: null,
      usageToday: { inputTokens: 0, outputTokens: 0, cacheTokens: 0, calls: 0 },
      lock: null,
      dirtyV2: { dirty: false },
      model: config.memoryModel ?? null,
      injection: { metrics: null, text: '' },
    }),
    computeInjectionFor: async (sessionId, scopeCtx = {}) => {
      const current = await repo.readCurrent()
      const pin = sessionId ? pins.get(sessionId) : null
      let composed = { text: '', metrics: null }
      try {
        const inject = await import('../src/retrieval/inject.js')
        if (inject !== null && typeof inject.composeInjectionFromStore === 'function') {
          composed = inject.composeInjectionFromStore(current.store, { revision: current.revision, config, scopeCtx })
        }
      } catch { /* injection fallback */ }
      return {
        sessionId: sessionId ?? null,
        revision: current.revision,
        pinnedRevision: pin?.revision ?? null,
        newerThanPin: pin !== null && current.revision > pin.revision,
        metrics: composed.metrics,
        text: composed.text,
      }
    },
    modelInfo: () => (config.memoryModel === null
      ? null
      : {
          provider: config.memoryModel.provider, model: config.memoryModel.model, reasoningEffort: config.memoryModel.reasoningEffort,
          captureProvider: (config.captureModel ?? config.memoryModel).provider,
          captureModel: (config.captureModel ?? config.memoryModel).model,
          captureReasoningEffort: (config.captureModel ?? config.memoryModel).reasoningEffort,
          captureSelected: config.captureModel !== null,
        }),
    runCycle: async (args) => {
      calls.runCycle.push(args)
      return { ok: true, status: 'completed', trigger: args.trigger, stages: [{ stage: 'integrate', status: 'applied', revision: 2 }], appliedRevisions: [2], pending: [], usage: { inputTokens: 10, outputTokens: 5 } }
    },
    acceptProposal: async (args) => { calls.acceptProposal.push(args); return { ok: true, status: 'accepted', revision: 3 } },
    rejectProposal: async (args) => { calls.rejectProposal.push(args); return { ok: true, status: 'rejected' } },
    rollbackDream: async (args) => { calls.rollbackDream.push(args); return { ok: true, status: 'rolled-back', revision: 4 } },
    refreshSession: async (sessionId) => {
      calls.refreshSession.push(sessionId)
      const revision = await repo.currentRevision()
      pins.refresh(sessionId, revision)
      return { sessionId, revision, metrics: null }
    },
    migrateV2: async (options = {}) => {
      calls.migrateV2 += 1
      calls.migrateV2Args.push(options)
      return {
        ok: true, migrated: options.reimport === true ? false : true, reimported: options.reimport === true,
        revision: 1, backupDir: '/tmp/dsm-v2-backup', counts: { details: 1 },
      }
    },
    maintenance: async () => { calls.maintenance += 1; return { ok: true, expiredCandidateIds: [], orphanIds: [] } },
    doctor: async () => { calls.doctor += 1; return { ok: true, revision: await repo.currentRevision(), stub: true } },
    feedback: async (args) => { calls.feedback.push(args); return { ok: true, revision: 2, detailId: 'd_feedback', target: args.objectId } },
    forget: async (args) => { calls.forget.push(args); return { ok: true, revision: 2, suppressed: args.mode === 'suppress' } },
    purge: async (args) => { calls.purge.push(args); return { ok: true, revision: 2, removed: { details: 1 }, backupsRemoved: 0 } },
  }
  if (v2Data) await writeFile(join(dir, 'profile.json'), JSON.stringify({ sections: { identity: ['x'] } }))
  const handler = createBridgeHandler({
    getRepo: async () => repo,
    getConfig: () => config,
    getRuntime: () => runtime,
    webCtx,
    name: 'dsh-structured-memory',
  })
  const token = await bootstrap(handler)
  return {
    dir, config, repo, runtime, pins, calls, services, settingsCalls, webCtx, handler, token,
    setCurrentSession: (sessionId) => { currentSession = sessionId },
    call: (opts = {}) => call(handler, { token, ...opts }),
    dispose: async () => { try { repo.close() } catch { /* */ } await rm(dir, { recursive: true, force: true }) },
  }
}

function authReq({ view = 'overview', token, headers = {}, address = '127.0.0.1' } = {}) {
  return {
    method: 'GET',
    url: `${PATH}?view=${view}`,
    headers: { host: HOST, ...(token !== undefined ? { [BRIDGE_CSRF_HEADER]: token } : {}), ...headers },
    socket: { remoteAddress: address },
  }
}

// ---------------------------------------------------------------------------
// install / helpers
// ---------------------------------------------------------------------------

test('v3 bridge: installBridge registers an exact route on webServer and dispose removes it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-install-'))
  const config = normalizeConfig({ memoryDir: dir })
  const routes = new Map()
  let routeDisposed = false
  const services = { llm: undefined, settings: undefined }
  const webCtx = {
    webServer: {
      register: (route) => {
        routes.set(route.path, route)
        return () => { routeDisposed = true }
      },
    },
    effect: (fn) => fn(),
    get: (key) => services[key],
  }
  const ctx = {
    inject: (deps, callback) => {
      assert(Array.isArray(deps) && deps.includes('webServer'), 'injects webServer')
      callback(webCtx)
    },
  }
  const handle = installBridge({
    ctx,
    getRepo: async () => null,
    getConfig: () => config,
    getRuntime: () => ({}),
  })
  try {
    assert(routes.has(PATH), 'bridge route registered at the canonical path')
    const route = routes.get(PATH)
    assertEqual(route.kind, 'exact')
    assertEqual(typeof route.handler, 'function')
    // the installed route handler is wired: bootstrap works through it
    const boot = await call(route.handler, { view: 'bootstrap' })
    assertEqual(boot.status, 200)
    assert(/^[0-9a-f]{32}$/.test(boot.json.token))
    const authFailed = await call(route.handler, { view: 'overview', token: undefined })
    assertEqual(authFailed.status, 403)
  } finally {
    handle.dispose()
    await rm(dir, { recursive: true, force: true })
  }
  assertEqual(routeDisposed, true, 'dispose calls the registered disposer')
})

test('v3 bridge: bootstrapToken writes a 0600 32-hex token cached per root; checkBridgeAuth unit guards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-token-'))
  resetBridgeTokenCache()
  try {
    const token = bootstrapToken(dir)
    assert(/^[0-9a-f]{32}$/.test(token), `token is 32 hex chars (got ${token})`)
    const file = join(dir, 'bridge-token')
    const statInfo = await stat(file)
    assertEqual(statInfo.mode & 0o777, 0o600, 'bridge-token is mode 0600')
    assertEqual((await readFile(file, 'utf8')).trim(), token)
    assertEqual(bootstrapToken(dir), token, 'cached/stable token per root')
    const other = await mkdtemp(join(tmpdir(), 'dsm-v3-token2-'))
    try {
      const second = bootstrapToken(other)
      assert(second !== token, 'tokens are per root')
    } finally { await rm(other, { recursive: true, force: true }) }
    resetBridgeTokenCache()
    assertEqual(bootstrapToken(dir), token, 'token persists in the file across cache resets')

    // isLoopbackRequest / parseLoopbackHost / readBridgeBody helpers
    assert(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' } }))
    assert(isLoopbackRequest({ socket: { remoteAddress: '::1' } }))
    assert(isLoopbackRequest({ socket: { remoteAddress: '::ffff:127.0.0.1' } }))
    assert(!isLoopbackRequest({ socket: { remoteAddress: '10.0.0.7' } }))
    assertEqual(parseLoopbackHost('127.0.0.1:3080'), { hostname: '127.0.0.1', port: 3080 })
    assertEqual(parseLoopbackHost('localhost'), { hostname: 'localhost', port: null })
    assertEqual(parseLoopbackHost('[::1]:8080'), { hostname: '[::1]', port: 8080 })
    assertEqual(parseLoopbackHost('evil.example:3080'), null)
    assertEqual(parseLoopbackHost('127.0.0.1.evil.com'), null)
    assertEqual(parseLoopbackHost('localhost:99999'), null)

    // checkBridgeAuth directly
    assertEqual(checkBridgeAuth(authReq({ headers: { host: 'evil.example' } }), { token }).code, 'invalid-host')
    assertEqual(checkBridgeAuth(authReq({ token }), { token }).ok, true)
    assertEqual(checkBridgeAuth(authReq({ token: 'wrong' }), { token }).code, 'csrf-invalid')
    assertEqual(checkBridgeAuth(authReq({}), { token }).code, 'csrf-missing')
    const noHost = authReq({ token })
    delete noHost.headers.host
    assertEqual(checkBridgeAuth(noHost, { token }).code, 'invalid-host')

    // readBridgeBody: valid JSON, malformed and oversized
    const good = fakeRequest({ method: 'POST', body: { a: 1 } })
    assertEqual(await readBridgeBody(good), { a: 1 })
    const bad = fakeRequest({ method: 'POST', body: '{not json' })
    assertEqual(await readBridgeBody(bad), undefined)
    const huge = fakeRequest({ method: 'POST', body: JSON.stringify({ a: 'x'.repeat(4096) }) })
    assertEqual(await readBridgeBody(huge, { maxBytes: 100 }), undefined)

    // sendBridgeJson shape
    const { res, out } = fakeResponse()
    sendBridgeJson(res, 418, { ok: false, code: 'teapot' })
    assertEqual(out.status, 418)
    assert(out.headers['content-type'].startsWith('application/json'))
    assertEqual(out.headers['cache-control'], 'no-store')
    assertEqual(JSON.parse(out.body).code, 'teapot')
  } finally {
    resetBridgeTokenCache()
    await rm(dir, { recursive: true, force: true })
  }
})

test('v3 bridge: auth matrix rejects non-loopback, bad Host, cross-origin, bad Sec-Fetch-Site, missing/wrong CSRF and wrong content-type', async () => {
  const env = await setup()
  try {
    // ---- loopback / Host ----
    let r = await call(env.handler, { view: 'bootstrap', address: '10.0.0.7' })
    assertEqual(r.status, 403); assertEqual(r.json.code, 'loopback-only')
    for (const badHost of ['evil.example', '127.0.0.1.evil.com', 'localhost.evil.com:3080', '0.0.0.0:3080', '127.0.0.1:99999', '127.0.0.1:3080@evil.example']) {
      r = await env.call({ view: 'bootstrap', headers: { host: badHost } })
      assertEqual(r.status, 403, `bad Host ${badHost} rejected`)
      assertEqual(r.json.code, 'invalid-host')
      assertEqual(r.json.token, undefined, 'no token leaked on rejected host')
    }
    r = await env.call({ view: 'bootstrap', headers: { host: null } })
    assertEqual(r.status, 403); assertEqual(r.json.code, 'invalid-host')
    for (const goodHost of ['127.0.0.1', '127.0.0.1:3080', 'localhost', 'localhost:3080', '[::1]:3080', 'LOCALHOST:80']) {
      r = await env.call({ view: 'bootstrap', headers: { host: goodHost } })
      assertEqual(r.status, 200, `good Host ${goodHost} accepted`)
      assert(/^[0-9a-f]{32}$/.test(r.json.token))
    }

    // ---- Origin ----
    for (const badOrigin of ['http://evil.example', 'null', 'https://127.0.0.1:3080', 'http://localhost:3080', 'http://127.0.0.1:9']) {
      r = await env.call({ view: 'bootstrap', headers: { origin: badOrigin } })
      assertEqual(r.status, 403, `bad Origin ${badOrigin} rejected`)
      assertEqual(r.json.code, 'cross-origin')
      assertEqual(r.json.token, undefined)
      r = await env.call({ view: 'overview', headers: { origin: badOrigin } })
      assertEqual(r.status, 403)
    }
    r = await env.call({ view: 'bootstrap', headers: { origin: 'http://127.0.0.1:3080' } })
    assertEqual(r.status, 200, 'same-origin Origin accepted')
    r = await env.call({ view: 'overview', headers: { origin: 'http://127.0.0.1:3080' } })
    assertEqual(r.status, 200)

    // ---- Sec-Fetch-Site ----
    for (const badSite of ['cross-site', 'same-site']) {
      r = await env.call({ view: 'overview', headers: { 'sec-fetch-site': badSite } })
      assertEqual(r.status, 403, `Sec-Fetch-Site ${badSite} rejected`)
      assertEqual(r.json.code, 'cross-origin')
    }
    for (const goodSite of ['same-origin', 'none']) {
      r = await env.call({ view: 'overview', headers: { 'sec-fetch-site': goodSite } })
      assertEqual(r.status, 200, `Sec-Fetch-Site ${goodSite} accepted`)
    }

    // ---- CSRF ----
    r = await env.call({ view: 'overview', token: undefined })
    assertEqual(r.status, 403); assertEqual(r.json.code, 'csrf-missing')
    r = await env.call({ view: 'overview', headers: { [BRIDGE_CSRF_HEADER]: null } })
    assertEqual(r.status, 403); assertEqual(r.json.code, 'csrf-missing')
    r = await env.call({ view: 'overview', token: 'deadbeef' })
    assertEqual(r.status, 403); assertEqual(r.json.code, 'csrf-invalid')
    // bootstrap needs no CSRF header, but other GETs do
    r = await call(env.handler, { view: 'bootstrap', headers: { host: HOST } })
    assertEqual(r.status, 200)

    // ---- POST content-type / CSRF ordering ----
    r = await env.call({ method: 'POST', action: 'remember', body: { content: 'x' }, headers: { 'content-type': null } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'content-type-required')
    r = await env.call({ method: 'POST', action: 'remember', body: { content: 'x' }, headers: { 'content-type': 'text/plain' } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'content-type-required')
    r = await env.call({ method: 'POST', action: 'remember', body: { content: 'x' }, headers: { 'content-type': 'application/json; charset=utf-8' }, token: undefined })
    assertEqual(r.status, 403); assertEqual(r.json.code, 'csrf-missing')
    r = await env.call({ method: 'POST', action: 'remember', body: { content: 'x' }, address: '192.168.1.2' })
    assertEqual(r.status, 403); assertEqual(r.json.code, 'loopback-only')
    // valid content-type + CSRF but malformed JSON / unknown action / wrong method
    r = await env.call({ method: 'POST', action: 'remember', body: '{bad json' })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'malformed-body')
    r = await env.call({ method: 'POST', action: 'nope', body: {} })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'unknown-action')
    r = await env.call({ method: 'PUT', body: undefined })
    assertEqual(r.status, 405); assertEqual(r.json.code, 'method-not-allowed')
    r = await env.call({ view: 'nope' })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'unknown-view')

    // ---- bootstrap token never appears outside bootstrap ----
    for (const view of ['overview', 'settings', 'doctor']) {
      const out = await env.call({ view, params: view === 'overview' ? { sessionId: 's1' } : undefined })
      assert(!out.raw.includes(env.token), `${view} response must not contain the bridge token`)
    }
    const boot = await call(env.handler, { view: 'bootstrap' })
    assertEqual(boot.json.token, env.token)
  } finally { await env.dispose() }
})

// ---------------------------------------------------------------------------
// views
// ---------------------------------------------------------------------------

test('v3 bridge: overview reports counts, active counts, injection metrics, model/auto state and reviews', async () => {
  const env = await setup()
  try {
    await seedBasic(env.repo)
    const r = await env.call({ view: 'overview', params: { sessionId: 's1' } })
    assertEqual(r.status, 200)
    const j = r.json
    assertEqual(j.ok, true)
    assertEqual(j.revision, 1)
    assertEqual(j.counts, { details: 2, keys: 2, experiences: 0, capabilities: 0, suppressions: 0 })
    assertEqual(j.statusCounts.detail, { recorded: 2, corrected: 0 })
    assertEqual(j.statusCounts.key.active, 1)
    assertEqual(j.statusCounts.key.candidate, 1)
    assertEqual(j.activeCounts, { keys: 1, experiences: 0, capabilities: 0 })
    assertEqual(j.injection.sessionId, 's1')
    assertEqual(j.injection.revision, 1)
    assertEqual(j.injection.pinnedRevision, null)
    assertEqual(j.injection.pinned, false, 'no cached session snapshot yet → not pinned')
    assertEqual(j.injection.mode, 'live-preview')
    assertEqual(j.injection.currentRevision, 1)
    assertEqual(j.injection.newerThanPin, false)
    assert(j.injection.metrics !== null && typeof j.injection.metrics === 'object', 'injection metrics present')
    assertEqual(typeof j.injection.text, 'string')
    assert(j.health.ok === true, `health ok: ${JSON.stringify(j.health)}`)
    assertEqual(j.lastCompaction, null)
    assertEqual(j.catchup, null)
    assertEqual(j.model.selected, false)
    assertEqual(j.model.provider, '')
    assertEqual(j.model.model, '')
    assertEqual(j.model.captureSelected, false)
    assertEqual(j.autoMode, 'balanced')
    assertEqual(j.autoDream, true)
    assertEqual(j.cyclesToday, { count: 0, max: 4 })
    assertEqual(j.pendingReviewCount, 0)
    assertEqual(j.pendingReviews, [])

    // pin at rev 1, then commit rev 2 -> newerThanPin. This fake runtime has
    // no cached session snapshot (`getSnapshot`), so the bridge must expose the
    // registered pin revision but keep the live preview labelled unpinned.
    env.pins.pin('s1', 1)
    await env.repo.commit((draft) => { draft.details.push(makeDetailRecord('新增内容：端口是 8081', { sessionId: 's1', seq: 3 })) }, { reason: 'pin-test' })
    const pinned = await env.call({ view: 'overview', params: { sessionId: 's1' } })
    assertEqual(pinned.json.revision, 2)
    assertEqual(pinned.json.counts.details, 3)
    assertEqual(pinned.json.injection.pinnedRevision, null, 'no cached snapshot, so nothing is pinned content')
    assertEqual(pinned.json.injection.pinned, false)
    assertEqual(pinned.json.injection.mode, 'live-preview')
    assertEqual(pinned.json.injection.pinRevision, 1, 'the pin registry revision is still surfaced honestly')
    assertEqual(pinned.json.injection.newerThanPin, true)
    assertEqual(pinned.json.injection.revision, 2)

    // model selection reflected from config (explicit provider/model only)
    env.config.memoryModel = { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }
    const modeled = await env.call({ view: 'overview', params: { sessionId: 's1' } })
    assertEqual(modeled.json.model.selected, true)
    assertEqual(modeled.json.model.provider, 'deepseek')
    assertEqual(modeled.json.model.model, 'deepseek-chat')
    assertEqual(modeled.json.model.reasoningEffort, 'high')
    assertEqual(modeled.json.model.captureSelected, false, 'captureModel not selected even if it falls back to memory model')
    assertEqual(modeled.json.model.captureProvider, 'deepseek', 'capture falls back to memory model at runtime')
  } finally { await env.dispose() }
})

test('v3 bridge: list view uses retrieval search (all statuses by default, session/layer/status/tag/query/pagination); get expands lineage', async () => {
  const env = await setup()
  try {
    await seedBasic(env.repo)
    // list: all statuses incl candidates
    let r = await env.call({ view: 'list' })
    assertEqual(r.status, 200)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.revision, 1)
    assert(r.json.items.length === 4, `expected 4 items (2 details + active key + candidate key), got ${r.json.items.length}`)
    assertEqual(r.json.total, 4)
    assertEqual(r.json.indexRebuilt, true)
    assert(r.json.filter !== null && typeof r.json.filter === 'object')
    for (const key of ['id', 'layer', 'title', 'status', 'kind', 'scope', 'tags', 'snippet', 'summary']) {
      assert(key in r.json.items[0], `list item has ${key}`)
    }
    // layer filter
    r = await env.call({ view: 'list', params: { layer: 'key' } })
    assertEqual(r.json.items.length, 2)
    assert(r.json.items.every((item) => item.layer === 'key'))
    // explicit status
    r = await env.call({ view: 'list', params: { layer: 'key', status: 'candidate' } })
    assertEqual(r.json.items.length, 1)
    assertEqual(r.json.items[0].status, 'candidate')
    // sessionId filter
    r = await env.call({ view: 'list', params: { sessionId: 's1', layer: 'detail' } })
    assertEqual(r.json.items.length, 1)
    assert(r.json.items.every((item) => item.layer === 'detail'))
    assert(r.json.items.every((item) => !item.title.includes('测试环境')))
    // query
    r = await env.call({ view: 'list', params: { q: '8080' } })
    assert(r.json.items.some((item) => item.layer === 'detail'))
    assert(!r.json.items.some((item) => item.title.includes('测试环境')))
    // tag
    r = await env.call({ view: 'list', params: { tag: 'testing' } })
    assert(r.json.items.length >= 1 && r.json.items.every((item) => item.tags.includes('testing')))
    // pagination
    const p1 = await env.call({ view: 'list', params: { limit: 1, cursor: 0 } })
    assertEqual(p1.json.items.length, 1)
    assertEqual(p1.json.nextCursor, 1)
    const p2 = await env.call({ view: 'list', params: { limit: 1, cursor: 1 } })
    assertEqual(p2.json.items.length, 1)
    assert(p1.json.items[0].id !== p2.json.items[0].id)
    // invalid cursor
    r = await env.call({ view: 'list', params: { cursor: 'abc' } })
    assertEqual(r.status, 400)

    // get: expanded object with evidence + children + pin annotation
    const current = await env.repo.readCurrent()
    const d1 = current.store.details.find((detail) => detail.source.sessionId === 's1')
    const k1 = current.store.keys.find((key) => key.status === 'active')
    env.pins.pin('s1', 1)
    r = await env.call({ view: 'get', params: { id: k1.id, sessionId: 's1' } })
    assertEqual(r.status, 200)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.found, true)
    assertEqual(r.json.layer, 'key')
    assertEqual(r.json.revision, 1)
    assertEqual(r.json.object.id, k1.id)
    assertEqual(r.json.evidence.rootDetailIds, [d1.id])
    assertEqual(r.json.pinnedRevision, 1)
    assertEqual(r.json.newerThanPin, false)
    r = await env.call({ view: 'get', params: { id: d1.id, sessionId: 's1' } })
    assert(r.json.children.some((child) => child.id === k1.id), 'children include the derived key')
    // newly committed object is newer than the pin
    await env.repo.commit((draft) => { draft.details.push(makeDetailRecord('回滚测试：端口是 8082', { sessionId: 's1', seq: 4 })) }, { reason: 'pin-test' })
    const fresh = (await env.repo.readCurrent()).store.details.at(-1)
    r = await env.call({ view: 'get', params: { id: fresh.id, sessionId: 's1' } })
    assertEqual(r.json.revision, 2)
    assertEqual(r.json.newerThanPin, true)
    assertEqual(r.json.pinnedRevision, 1)
    // errors
    r = await env.call({ view: 'get', params: { id: 'k_missing' } })
    assertEqual(r.status, 404); assertEqual(r.json.ok, false); assertEqual(r.json.code, 'not-found')
    r = await env.call({ view: 'get' })
    assertEqual(r.status, 400); assertEqual(r.json.ok, false); assertEqual(r.json.code, 'missing-id')
  } finally { await env.dispose() }
})

test('v3 bridge: remember writes an L1 primary detail as the user (private scrubbed, no token needed, no L2)', async () => {
  const env = await setup()
  try {
    let r = await env.call({
      method: 'POST', action: 'remember',
      body: {
        content: '部署端口是 8080 <private>密码 hunter2</private>',
        kind: 'decision', tags: ['deploy', 'ops'], sessionId: 's1',
        files: [{ path: 'deploy/config.yml', action: 'modified' }], scope: { level: 'global' },
      },
    })
    assertEqual(r.status, 200, r.raw)
    assertEqual(r.json.ok, true)
    assert(r.json.id.startsWith('d_'))
    assertEqual(r.json.revision, 1)
    assertEqual(r.json.layer, 'detail')
    const current = await env.repo.readCurrent()
    assertEqual(current.store.details.length, 1)
    assertEqual(current.store.keys.length, 0, 'bridge remember never writes L2')
    assertEqual(current.store.experiences.length, 0)
    assertEqual(current.store.capabilities.length, 0)
    const detail = current.store.details[0]
    assertEqual(detail.evidenceGrade, 'primary')
    assertEqual(detail.source.actor, 'user')
    assertEqual(detail.source.sessionId, 's1')
    assertEqual(detail.kind, 'decision')
    assertEqual(detail.tags, ['deploy', 'ops'])
    assertEqual(detail.files, [{ path: 'deploy/config.yml', action: 'modified' }])
    assert(detail.content.includes('部署端口是 8080'))
    assert(!detail.content.includes('hunter2'), 'private span stripped')
    assert(!JSON.stringify(detail).includes('<private>'))
    assertEqual(detail.quote, detail.content, 'user-typed content is its own primary quote')
    // quote argument is stored scrubbed
    r = await env.call({ method: 'POST', action: 'remember', body: { content: '第二条：目录是 /srv/app', quote: '原话：<private>secret</private>目录是 /srv/app', sessionId: 's1' } })
    assertEqual(r.json.ok, true)
    const d2 = (await env.repo.readCurrent()).store.details.at(-1)
    assertEqual(d2.quote, '原话：目录是 /srv/app')
    // empty / private-only rejected; no write
    const before = await env.repo.currentRevision()
    r = await env.call({ method: 'POST', action: 'remember', body: { content: '   ' } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'content-empty')
    r = await env.call({ method: 'POST', action: 'remember', body: { content: '<private>只有秘密</private>' } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'content-empty')
    assertEqual(await env.repo.currentRevision(), before)
    // invalid scope rejected
    r = await env.call({ method: 'POST', action: 'remember', body: { content: 'x', scope: { level: 'bogus' } } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-scope')
    // visible via list + get
    r = await env.call({ view: 'list', params: { q: '8080', layer: 'detail' } })
    assert(r.json.items.length === 1)
    r = await env.call({ view: 'get', params: { id: r.json.items[0].id } })
    assertEqual(r.json.found, true)
  } finally { await env.dispose() }
})

// ---------------------------------------------------------------------------
// POST actions
// ---------------------------------------------------------------------------

test('v3 bridge: purge requires confirm:true and forwards; forget/feedback validate and forward', async () => {
  const env = await setup()
  try {
    const current = await env.repo.readCurrent()
    void current
    // purge without confirm -> rejected, no call
    let r = await env.call({ method: 'POST', action: 'purge', body: { objectId: 'k_x' } })
    assertEqual(r.status, 400); assertEqual(r.json.ok, false); assertEqual(r.json.code, 'confirm-required')
    r = await env.call({ method: 'POST', action: 'purge', body: { objectId: 'k_x', confirm: 'true' } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'confirm-required')
    assertEqual(env.calls.purge.length, 0, 'unconfirmed purge never calls the lifecycle')
    r = await env.call({ method: 'POST', action: 'purge', body: { confirm: true } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-input')
    // confirmed purge (objectId and text)
    r = await env.call({ method: 'POST', action: 'purge', body: { objectId: 'k_x', confirm: true } })
    assertEqual(r.status, 200); assertEqual(r.json.ok, true)
    assertEqual(env.calls.purge.length, 1)
    assertEqual(env.calls.purge[0], { confirm: true, objectId: 'k_x' })
    r = await env.call({ method: 'POST', action: 'purge', body: { text: '敏感文本', confirm: true } })
    assertEqual(r.json.ok, true)
    assertEqual(env.calls.purge[1], { confirm: true, text: '敏感文本' })

    // forget
    r = await env.call({ method: 'POST', action: 'forget', body: { objectId: 'k_x' } })
    assertEqual(r.status, 200); assertEqual(r.json.ok, true)
    assertEqual(env.calls.forget[0], { objectId: 'k_x', mode: 'suppress', reason: '' }, 'default forget is suppression')
    r = await env.call({ method: 'POST', action: 'forget', body: { objectId: 'k_x', mode: 'archive', reason: 'explicit preserve' } })
    assertEqual(r.json.ok, true)
    assertEqual(env.calls.forget[1], { objectId: 'k_x', mode: 'archive', reason: 'explicit preserve' })
    r = await env.call({ method: 'POST', action: 'forget', body: { objectId: 'k_x', mode: 'suppress', reason: '不要记' } })
    assertEqual(r.json.ok, true)
    assertEqual(env.calls.forget[2], { objectId: 'k_x', mode: 'suppress', reason: '不要记' })
    r = await env.call({ method: 'POST', action: 'forget', body: { objectId: 'k_x', mode: 'purge' } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-mode')
    r = await env.call({ method: 'POST', action: 'forget', body: {} })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-input')

    // feedback
    r = await env.call({ method: 'POST', action: 'feedback', body: { objectId: 'k_x', result: 'bogus' } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-result')
    r = await env.call({ method: 'POST', action: 'feedback', body: { objectId: 'k_x', result: 'useful', note: '有用', sessionId: 's1' } })
    assertEqual(r.status, 200); assertEqual(r.json.ok, true)
    assertEqual(env.calls.feedback[0], { objectId: 'k_x', result: 'useful', note: '有用', sessionId: 's1' })
    r = await env.call({ method: 'POST', action: 'feedback', body: { objectId: 'k_x', result: 'expired' } })
    assertEqual(r.json.ok, true)
    assertEqual(env.calls.feedback[1].sessionId, null)
    assertEqual(env.calls.feedback[1].note, '')
  } finally { await env.dispose() }
})

test('v3 bridge: dream.run and review.accept/reject forward to the runtime runner', async () => {
  const env = await setup()
  try {
    let r = await env.call({ method: 'POST', action: 'dream.run', body: { stages: ['integrate'] } })
    assertEqual(r.status, 200)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.status, 'completed')
    assertEqual(env.calls.runCycle[0], { trigger: 'manual', stages: ['integrate'] })
    r = await env.call({ method: 'POST', action: 'dream.run', body: {} })
    assertEqual(r.json.ok, true)
    assertEqual(env.calls.runCycle[1], { trigger: 'manual', stages: null })
    r = await env.call({ method: 'POST', action: 'dream.run', body: { stages: ['bogus'] } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-stage')
    assertEqual(env.calls.runCycle.length, 2)

    // failed cycle: keep the result fields and explain which stage/errors failed
    const originalRunCycle = env.runtime.runCycle
    env.runtime.runCycle = async (args) => {
      env.calls.runCycle.push(args)
      return {
        ok: false, status: 'error', trigger: 'manual', appliedRevisions: [], pending: [],
        usage: { inputTokens: 100, outputTokens: 8000, cacheTokens: 0 },
        error: 'parse-failed',
        stages: [{
          stage: 'integrate', status: 'failed', error: 'parse-failed',
          errors: [
            { code: 'invalid-json', message: 'model output did not contain a valid JSON object' },
            { code: 'output-truncated', message: 'model output hit maxOutputTokensPerCall before a valid JSON patch' },
          ],
        }],
      }
    }
    r = await env.call({ method: 'POST', action: 'dream.run', body: {} })
    assertEqual(r.status, 200)
    assertEqual(r.json.ok, false)
    assertEqual(r.json.error, 'parse-failed')
    assertEqual(r.json.code, 'parse-failed')
    assert(r.json.message.includes('integrate') && r.json.message.includes('parse-failed') && r.json.message.includes('output-truncated'), `unexpected message: ${r.json.message}`)
    assertEqual(r.json.errors.map((item) => item.code), ['invalid-json', 'output-truncated'])
    env.runtime.runCycle = originalRunCycle

    // accept with opIndexes subset
    r = await env.call({ method: 'POST', action: 'review.accept', body: { id: 'dr_abc', opIndexes: [0, 2] } })
    assertEqual(r.status, 200)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.status, 'accepted')
    assertEqual(r.json.revision, 3)
    assertEqual(env.calls.acceptProposal[0], { dreamId: 'dr_abc', opIndexes: [0, 2] })
    r = await env.call({ method: 'POST', action: 'review.accept', body: { id: 'dr_abc' } })
    assertEqual(r.json.ok, true)
    assertEqual(env.calls.acceptProposal[1], { dreamId: 'dr_abc', opIndexes: null })
    r = await env.call({ method: 'POST', action: 'review.accept', body: { id: 'dr_abc', opIndexes: ['x'] } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-input')
    r = await env.call({ method: 'POST', action: 'review.accept', body: {} })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-input')

    // reject
    r = await env.call({ method: 'POST', action: 'review.reject', body: { id: 'dr_abc', reason: '证据不足' } })
    assertEqual(r.status, 200)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.status, 'rejected')
    assertEqual(env.calls.rejectProposal[0], { dreamId: 'dr_abc', reason: '证据不足' })
    r = await env.call({ method: 'POST', action: 'review.reject', body: { id: 'dr_abc' } })
    assertEqual(env.calls.rejectProposal[1].reason, '')
  } finally { await env.dispose() }
})

test('v3 bridge: refresh re-pins the session and returns a snapshot; settings view exposes catalog without secrets and settings.save validates allowed fields', async () => {
  const env = await setup()
  try {
    await seedBasic(env.repo)
    let r = await env.call({ method: 'POST', action: 'refresh', body: { sessionId: 's1' } })
    assertEqual(r.status, 200); assertEqual(r.json.ok, true)
    assertEqual(env.calls.refreshSession, ['s1'])
    assertEqual(env.pins.get('s1').revision, 1)
    assertEqual(r.json.sessionId, 's1')
    assertEqual(r.json.revision, 1)
    assertEqual(r.json.pinnedRevision, 1)
    assert(r.json.snapshot !== null && typeof r.json.snapshot === 'object')
    assertEqual(typeof r.json.snapshot.text, 'string')
    r = await env.call({ method: 'POST', action: 'refresh', body: {} })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'session-required')

    // ---- settings view ----
    r = await env.call({ view: 'settings' })
    assertEqual(r.status, 200); assertEqual(r.json.ok, true)
    assertEqual(r.json.config.autoMode, 'balanced')
    assertEqual(r.json.config.autoDream, true)
    assertEqual(r.json.config.budgets.totalBytes, 12288)
    // flat settings-form keys
    assertEqual(r.json.config.injectTotalBytes, 12288)
    assertEqual(r.json.config.injectReserveBytes, 1024)
    assertEqual(r.json.config.injectCapabilityBytes, 2048)
    assertEqual(r.json.config.injectExperienceBytes, 2048)
    assertEqual(r.json.config.injectKeyBytes, 7168)
    assertEqual(r.json.config.injectCapabilityFloorBytes, 1024)
    assertEqual(r.json.config.injectExperienceFloorBytes, 1024)
    assertEqual(r.json.config.injectKeyFloorBytes, 2048)
    assertEqual(r.json.config.memoryModelProvider, '')
    assertEqual(r.json.config.memoryModel, '')
    assertEqual(r.json.config.memoryModelReasoningEffort, '')
    assertEqual(r.json.config.captureModelProvider, '')
    assertEqual(r.json.config.captureModel, '')
    assertEqual(r.json.config.captureModelReasoningEffort, '')
    assertEqual(r.json.config.captureEnabled, true)
    assertEqual(r.json.config.maxShadowedMessages, 80)
    assertEqual(r.json.config.maxInputChars, 160000)
    assertEqual(r.json.config.maxInputTokensPerCall, 80000)
    assertEqual(r.json.config.maxOutputTokensPerCall, 24000)
    assertEqual(r.json.config.maxDailyInputTokens, 400000)
    assertEqual(r.json.config.maxDailyOutputTokens, 160000)
    assertEqual(r.json.config.minL2Sources, 2)
    assertEqual(r.json.config.maxActiveTotal, 500)
    assertEqual(r.json.config.maxActivePerLayer, 300)
    assertEqual(r.json.config.maxRecordChars, 8000)
    assertEqual(r.json.config.memoryModelConfig, null)
    assertEqual(r.json.config.captureModelConfig, null)
    assertEqual(r.json.catalog.ok, true)
    assertEqual(r.json.catalog.providers.map((p) => p.id), ['deepseek', 'other'])
    assertEqual(r.json.catalog.models, [], 'no provider selected -> no model list (never pick a default)')
    assert(!r.raw.includes(env.token))
    assertEqual(JSON.stringify(r.json).includes('bridge-token'), false)
    r = await env.call({ view: 'settings', params: { provider: 'deepseek' } })
    assertEqual(r.json.catalog.ok, true)
    assertEqual(r.json.catalog.models.map((m) => m.id), ['deepseek-chat', 'deepseek-reasoner'])
    assertEqual(r.json.catalog.models[0].efforts.length, 2)
    r = await env.call({ view: 'settings', params: { provider: 'unknown' } })
    assertEqual(r.json.catalog.models, [])
    const savedLlm = env.services.llm
    env.services.llm = undefined
    r = await env.call({ view: 'settings' })
    assertEqual(r.json.ok, true)
    assertEqual(r.json.catalog.ok, false)
    assertEqual(r.json.catalog.code, 'llm-unavailable')
    assert(Array.isArray(r.json.errors) && r.json.errors.length >= 1)
    env.services.llm = savedLlm

    // ---- settings.save validation ----
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'memoryDir', value: '/etc' } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'unknown-field')
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'autoMode', value: 'yolo' } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-value')
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'idleMinutes', value: 'abc' } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-value')
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'injectTotalBytes', value: 1024 } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-value')
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'autoDream', value: 'yes' } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-value')
    assertEqual(env.settingsCalls.length, 0, 'invalid settings never reach settings.mutate')

    // valid: enum, number, explicit model provider/model values
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'autoMode', value: 'conservative' } })
    assertEqual(r.status, 200); assertEqual(r.json.ok, true)
    assertEqual(env.settingsCalls[0], { name: 'dsh-structured-memory', ops: [{ op: 'set', path: ['autoMode'], value: 'conservative' }] })
    assertEqual(r.json.field, 'autoMode'); assertEqual(r.json.value, 'conservative')
    assertEqual(env.calls.applyConfigField[0], { field: 'autoMode', value: 'conservative' })
    assertEqual(r.json.config.autoMode, 'conservative', 'applyConfigField keeps runtime.config fresh for the response')
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'memoryModelProvider', value: 'deepseek' } })
    assertEqual(r.json.ok, true)
    assertEqual(env.settingsCalls[1].ops[0], { op: 'set', path: ['memoryModelProvider'], value: 'deepseek' })
    assertEqual(r.json.config.memoryModel, '', 'saving provider alone never picks/defaults a model')
    assertEqual(r.json.config.memoryModelConfig, null, 'no model pair is invented')
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'memoryModel', value: 'deepseek-chat' } })
    assertEqual(r.json.ok, true)
    assertEqual(env.settingsCalls[2].ops[0], { op: 'set', path: ['memoryModel'], value: 'deepseek-chat' })
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'batchSize', value: 25 } })
    assertEqual(r.json.ok, true)
    assertEqual(env.settingsCalls[3].ops[0], { op: 'set', path: ['batchSize'], value: 25 })
    assertEqual(r.json.config.batchSize, 25)
    // capture / budget / threshold flat fields are writable
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'maxShadowedMessages', value: 120 } })
    assertEqual(r.json.ok, true)
    assertEqual(env.settingsCalls[4].ops[0], { op: 'set', path: ['maxShadowedMessages'], value: 120 })
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'maxInputTokensPerCall', value: 50000 } })
    assertEqual(r.json.ok, true)
    assertEqual(env.settingsCalls[5].ops[0].path, ['maxInputTokensPerCall'])
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'maxRecordChars', value: 12000 } })
    assertEqual(r.json.ok, true)
    assertEqual(env.settingsCalls[6].ops[0], { op: 'set', path: ['maxRecordChars'], value: 12000 })
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'maxRecordChars', value: 50 } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-value')
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'maxShadowedMessages', value: 0 } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-value')
    // clearing an explicit model is allowed (empty strings)
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'memoryModel', value: '' } })
    assertEqual(r.json.ok, true)
    assertEqual(env.settingsCalls[7].ops[0].value, '')

    // missing settings service
    env.services.settings = undefined
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'autoDream', value: false } })
    assertEqual(r.status, 503); assertEqual(r.json.code, 'settings-unavailable')
  } finally { await env.dispose() }
})

test('v3 bridge: rollback by revision creates a new revision; rollback by dreamId forwards; maintenance.scan and migration.run guards', async () => {
  const env = await setup()
  try {
    // two revisions
    await env.repo.commit((draft) => { draft.details.push(makeDetailRecord('第一版内容：端口是 8080', { sessionId: 's1', seq: 1 })) }, { reason: 'r1' })
    await env.repo.commit((draft) => { draft.details.push(makeDetailRecord('第二版内容：端口是 9090', { sessionId: 's1', seq: 2 })) }, { reason: 'r2' })
    let r = await env.call({ method: 'POST', action: 'rollback', body: { revision: 1 } })
    assertEqual(r.status, 200); assertEqual(r.json.ok, true)
    assertEqual(r.json.revision, 3, 'rollback creates a new revision, never reuses numbers')
    assertEqual(r.json.revertedTo, 1)
    const current = await env.repo.readCurrent()
    assertEqual(current.revision, 3)
    assertEqual(current.store.details.length, 1, 'store content matches revision 1')
    assert(current.store.details[0].content.includes('8080'))
    r = await env.call({ method: 'POST', action: 'rollback', body: { revision: 'abc' } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-input')
    r = await env.call({ method: 'POST', action: 'rollback', body: {} })
    assertEqual(r.status, 400)

    // rollback by dreamId forwards to runtime.rollbackDream
    r = await env.call({ method: 'POST', action: 'rollback', body: { dreamId: 'dr_1' } })
    assertEqual(r.status, 200); assertEqual(r.json.ok, true)
    assertEqual(env.calls.rollbackDream[0], { dreamId: 'dr_1' })
    assertEqual(r.json.revision, 4)

    // maintenance.scan
    r = await env.call({ method: 'POST', action: 'maintenance.scan', body: {} })
    assertEqual(r.status, 200); assertEqual(r.json.ok, true)
    assertEqual(env.calls.maintenance, 1)
    assert(Array.isArray(r.json.expiredCandidateIds))

    // migration.run guards: confirm required; non-empty v3 refused; v2 data required
    r = await env.call({ method: 'POST', action: 'migration.run', body: {} })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'confirm-required')
    r = await env.call({ method: 'POST', action: 'migration.run', body: { confirm: true } })
    assertEqual(r.status, 409); assertEqual(r.json.code, 'v3-not-empty')
    assertEqual(env.calls.migrateV2, 0)
  } finally { await env.dispose() }

  // empty v3 + v2 data -> confirmed migration invokes runtime.migrateV2 once
  const fresh = await setup({ v2Data: true })
  try {
    let r = await fresh.call({ method: 'POST', action: 'migration.run', body: { confirm: true } })
    assertEqual(r.status, 200, r.raw)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.migrated, true)
    assertEqual(fresh.calls.migrateV2, 1)
    assertEqual(r.json.backupDir, '/tmp/dsm-v2-backup')
  } finally { await fresh.dispose() }

  // empty v3 + no v2 data -> v2-not-found, runtime not called
  const noV2 = await setup()
  try {
    const r = await noV2.call({ method: 'POST', action: 'migration.run', body: { confirm: true } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'v2-not-found')
    assertEqual(noV2.calls.migrateV2, 0)
  } finally { await noV2.dispose() }
})

test('v3 bridge: dreams/review/doctor views expose queue data and runtime report; doctor falls back to local checks', async () => {
  const env = await setup()
  try {
    // dreams view
    let r = await env.call({ view: 'dreams' })
    assertEqual(r.status, 200); assertEqual(r.json.ok, true)
    assert(Array.isArray(r.json.jobs) && r.json.jobs.length === 0)
    assertEqual(r.json.pendingReviews, [])
    assertEqual(r.json.cycles.today, 0)
    assertEqual(r.json.cycles.last, null)
    assert(r.json.cycles.usageToday !== null)
    assert(r.json.lock === null || typeof r.json.lock === 'object')

    // review view: missing id / unknown id
    r = await env.call({ view: 'review' })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'missing-id')
    r = await env.call({ view: 'review', params: { id: 'dream_missing' } })
    assertEqual(r.status, 404); assertEqual(r.json.code, 'not-found')

    // doctor with runtime.doctor
    r = await env.call({ view: 'doctor' })
    assertEqual(r.status, 200)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.report.stub, true)
    assertEqual(env.calls.doctor, 1)

    // doctor fallback when runtime.doctor is absent (build the index first)
    await env.call({ view: 'list' })
    delete env.runtime.doctor
    r = await env.call({ view: 'doctor' })
    assertEqual(r.status, 200)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.report.checks.invariants.ok, true)
    assertEqual(r.json.report.checks.index.ok, true, JSON.stringify(r.json.report.checks.index))
    assertEqual(r.json.report.checks.v2Dirty.dirty, false)
    assertEqual(r.json.report.checks.coordinator.ok, true)
  } finally { await env.dispose() }
})

test('v3 bridge: views derive the session from runtime.currentSessionId() when no sessionId param is given', async () => {
  const env = await setup()
  try {
    await seedBasic(env.repo)
    env.setCurrentSession('s1')
    env.pins.pin('s1', 1)
    let r = await env.call({ view: 'overview' })
    assertEqual(r.status, 200)
    assertEqual(r.json.injection.sessionId, 's1')
    assertEqual(r.json.injection.pinned, false)
    assertEqual(r.json.injection.mode, 'live-preview')
    assertEqual(r.json.injection.pinnedRevision, null)
    assertEqual(r.json.injection.pinRevision, 1)
    const current = await env.repo.readCurrent()
    const d1 = current.store.details.find((detail) => detail.source.sessionId === 's1')
    r = await env.call({ view: 'get', params: { id: d1.id } })
    assertEqual(r.json.found, true)
    assertEqual(r.json.pinnedRevision, 1)
    assertEqual(r.json.newerThanPin, false)
    r = await env.call({ view: 'list', params: { layer: 'detail' } })
    assertEqual(r.status, 200)
    assertEqual(r.json.items.length, 2, 'list is not hard-filtered to the current session by default')
    r = await env.call({ view: 'doctor' })
    assertEqual(r.json.report.sessionId, 's1', 'doctor carries the derived session id')
    // explicit query param wins
    r = await env.call({ view: 'overview', params: { sessionId: 's2' } })
    assertEqual(r.json.injection.sessionId, 's2')
    assertEqual(r.json.injection.pinnedRevision, null)
    assertEqual(r.json.injection.pinRevision, null)
    // refresh without body.sessionId falls back to currentSessionId
    r = await env.call({ method: 'POST', action: 'refresh', body: {} })
    assertEqual(r.status, 200, r.raw)
    assertEqual(r.json.sessionId, 's1')
    assertEqual(env.calls.refreshSession, ['s1'])
    // with no current session and no param, overview injection.sessionId stays null
    env.setCurrentSession(null)
    r = await env.call({ view: 'overview' })
    assertEqual(r.json.injection.sessionId, null)
  } finally { await env.dispose() }
})

test('v3 bridge: unknown POST view/action and malformed body produce structured JSON errors; <private> scrubbed from error text', async () => {
  const env = await setup()
  try {
    let r = await env.call({ method: 'POST', action: 'remember', body: { content: '<private>secret</private>', kind: 'decision' } })
    assertEqual(r.status, 400)
    assertEqual(r.json.ok, false)
    assertEqual(r.json.code, 'content-empty')
    assert(!r.raw.includes('secret'), 'private span must not leak in the error message')
    r = await env.call({ view: 'overview', params: { bogus: '<private>x</private>' } })
    assertEqual(r.status, 200)
    r = await env.call({ method: 'POST', action: 'settings.save', body: { field: 'autoMode', value: '<private>yolo</private>' } })
    assertEqual(r.status, 400)
    assert(!r.raw.includes('yolo') || r.json.code === 'invalid-value', 'scrubbed error output')
    assert(!r.raw.includes('<private>'))
  } finally { await env.dispose() }
})

test('v3 bridge: fallback paths call the lifecycle module when runtime helpers are absent (forget/purge/maintenance)', async () => {
  const env = await setup()
  try {
    await seedBasic(env.repo)
    delete env.runtime.forget
    delete env.runtime.purge
    delete env.runtime.maintenance
    const before = await env.repo.readCurrent()
    const activeKey = before.store.keys.find((key) => key.status === 'active')
    const s2Detail = before.store.details.find((detail) => detail.source.sessionId === 's2')
    const candidateKey = before.store.keys.find((key) => key.status === 'candidate')
    const s1Detail = before.store.details.find((detail) => detail.source.sessionId === 's1')

    // forget falls back to lifecycle.forgetObject
    let r = await env.call({ method: 'POST', action: 'forget', body: { objectId: activeKey.id, reason: 'fallback archive' } })
    assertEqual(r.status, 200, r.raw)
    assertEqual(r.json.ok, true)
    let current = await env.repo.readCurrent()
    assertEqual(current.store.keys.find((key) => key.id === activeKey.id).status, 'archived')
    assert(current.store.suppressions.length > 0, 'default bridge forget writes durable suppressions')

    // purge falls back to lifecycle.purgeObject and removes the target + its derived objects
    r = await env.call({ method: 'POST', action: 'purge', body: { objectId: s2Detail.id, confirm: true } })
    assertEqual(r.status, 200, r.raw)
    assertEqual(r.json.ok, true)
    current = await env.repo.readCurrent()
    assert(!current.store.details.some((detail) => detail.id === s2Detail.id), 'purged detail removed')
    assert(!current.store.keys.some((key) => key.id === candidateKey.id), 'object derived from the purged detail removed')
    assert(current.store.details.some((detail) => detail.id === s1Detail.id), 'unrelated detail preserved')

    // maintenance falls back to lifecycle.maintenanceScan
    r = await env.call({ method: 'POST', action: 'maintenance.scan', body: {} })
    assertEqual(r.status, 200, r.raw)
    assertEqual(r.json.ok, true)
    assert(Array.isArray(r.json.expiredCandidateIds))
  } finally { await env.dispose() }
})

test('v3 bridge: empty POST body is accepted when the action is in the query string', async () => {
  const env = await setup()
  try {
    const { res, out } = fakeResponse()
    const req = fakeRequest({ method: 'POST', url: `${PATH}?action=maintenance.scan` })
    req.headers = { host: HOST, 'content-type': 'application/json', [BRIDGE_CSRF_HEADER]: env.token }
    await env.handler(req, res)
    assertEqual(out.status, 200, out.body)
    const json = JSON.parse(out.body)
    assertEqual(json.ok, true)
    assertEqual(env.calls.maintenance, 1)
  } finally { await env.dispose() }
})

test('v3 bridge: overview/dreams/review surface real queue artifacts, pending reviews and cycles', async () => {
  const env = await setup()
  try {
    await seedBasic(env.repo)
    const { writeDreamArtifacts } = await import('../src/dream/queue.js')
    const dreamId = 'dream_integrate_test_abc123'
    const createdAt = Date.now()
    const d1 = (await env.repo.readCurrent()).store.details.find((detail) => detail.source.sessionId === 's1')
    await writeDreamArtifacts({
      root: env.config.root,
      id: dreamId,
      job: { id: dreamId, kind: 'dream', stage: 'integrate', status: 'awaiting_review', baseRevision: 1, createdAt },
      base: { baseRevision: 1 },
      patch: { stage: 'integrate', baseRevision: 1, summary: '合并端口事实', ops: [{ op: 'create_key', tmpId: 't1', statement: '部署端口是 8080', kind: 'fact', derivedFrom: [d1.id] }] },
      validation: { ok: true, ops: [{ index: 0, op: 'create_key', decision: 'review', reasons: ['low-confidence'] }] },
      review: {
        status: 'pending', stage: 'integrate', baseRevision: 1, createdAt, summary: '合并端口事实',
        pendingOpIndexes: [0], ops: [{ index: 0, op: 'create_key', decision: 'review' }],
      },
    })
    env.repo.coordination.insertJob({ id: dreamId, kind: 'dream', stage: 'integrate', status: 'awaiting_review', baseRevision: 1, now: createdAt })
    env.repo.coordination.recordCycle({ trigger: 'manual', startedAt: createdAt, finishedAt: createdAt + 5, stages: [{ stage: 'integrate', status: 'awaiting_review' }], outcome: 'awaiting_review', revision: 1 })

    const overview = await env.call({ view: 'overview', params: { sessionId: 's1' } })
    assertEqual(overview.status, 200)
    assertEqual(overview.json.pendingReviewCount, 1)
    assertEqual(overview.json.pendingReviews, [dreamId])
    assertEqual(overview.json.cyclesToday.count, 1)

    const dreams = await env.call({ view: 'dreams' })
    assertEqual(dreams.status, 200, dreams.raw)
    assertEqual(dreams.json.ok, true)
    assert(dreams.json.jobs.some((job) => job.id === dreamId), 'jobs from coordination.listJobs')
    assertEqual(dreams.json.pendingReviews.length, 1)
    const pending = dreams.json.pendingReviews[0]
    assertEqual(pending.id, dreamId)
    assertEqual(pending.stage, 'integrate')
    assertEqual(pending.baseRevision, 1)
    assertEqual(pending.opCount, 1)
    assertEqual(pending.status, 'pending')
    assertEqual(pending.summary, '合并端口事实')
    assertEqual(pending.stale, false, 'a pending review at the current revision is actionable')
    assertEqual(dreams.json.currentRevision, 1)
    assertEqual(dreams.json.cycles.today, 1)
    assertEqual(dreams.json.cycles.last.trigger, 'manual')
    assertEqual(dreams.json.cycles.usageToday.calls, 0)

    const review = await env.call({ view: 'review', params: { id: dreamId } })
    assertEqual(review.status, 200, review.raw)
    assertEqual(review.json.ok, true)
    assertEqual(review.json.id, dreamId)
    assertEqual(review.json.artifact.patch.summary, '合并端口事实')
    assertEqual(review.json.artifact.review.status, 'pending')
    assertEqual(review.json.artifact.validation.ops[0].decision, 'review')
    assertEqual(review.json.artifact.job.id, dreamId)
    assertEqual(review.json.currentRevision, 1)
    assertEqual(review.json.stale, false)
    assertEqual(review.json.pendingOpIndexes, [0])

    // A newer revision makes the pending proposal stale (CAS): both views must say so.
    await seedBasic(env.repo)
    const dreams2 = await env.call({ view: 'dreams' })
    assertEqual(dreams2.json.currentRevision, 2)
    assertEqual(dreams2.json.pendingReviews[0].stale, true)
    assertEqual(dreams2.json.pendingReviews[0].baseRevision, 1)
    const review2 = await env.call({ view: 'review', params: { id: dreamId } })
    assertEqual(review2.json.currentRevision, 2)
    assertEqual(review2.json.stale, true)
    assertEqual(review2.json.pendingOpIndexes, [0])

    // Proposal lifecycle failures carry a useful code + message (not just generic review.accept failed).
    const originalAccept = env.runtime.acceptProposal
    env.runtime.acceptProposal = async () => ({ ok: false, status: 'error', errors: ['op-index-not-pending:0,1'] })
    let bad = await env.call({ method: 'POST', action: 'review.accept', body: { id: dreamId } })
    assertEqual(bad.status, 200)
    assertEqual(bad.json.ok, false)
    assertEqual(bad.json.code, 'op-index-not-pending:0,1')
    assert(bad.json.message.includes('待人工确认'), `unexpected message: ${bad.json.message}`)
    env.runtime.acceptProposal = async () => ({ ok: false, status: 'stale', expectedBaseRevision: 1, currentRevision: 2, errors: ['base-revision-mismatch'] })
    bad = await env.call({ method: 'POST', action: 'review.accept', body: { id: dreamId } })
    assertEqual(bad.status, 200)
    assertEqual(bad.json.ok, false)
    assertEqual(bad.json.code, 'base-revision-mismatch')
    assert(bad.json.message.includes('复核已过期') && bad.json.message.includes('修订 1') && bad.json.message.includes('修订 2'), `unexpected message: ${bad.json.message}`)
    env.runtime.acceptProposal = originalAccept

    // E4: an un-acceptable review is surfaced with per-op acceptability and a
    // clear, non-generic error message (no `nothing-acceptable` dead end).
    const { writeReview } = await import('../src/dream/queue.js')
    const currentReview = review2.json.artifact.review
    await writeReview(env.config.root, dreamId, {
      ...currentReview,
      acceptableOpIndexes: [],
      notAcceptableOpIndexes: [0],
    })
    const unacceptableView = await env.call({ view: 'review', params: { id: dreamId } })
    assertEqual(unacceptableView.json.acceptableOpIndexes, [])
    assertEqual(unacceptableView.json.notAcceptableOpIndexes, [0])
    const unacceptabledreams = await env.call({ view: 'dreams' })
    assertEqual(unacceptabledreams.json.pendingReviews[0].acceptableOpCount, 0)
    assertEqual(unacceptabledreams.json.pendingReviews[0].notAcceptableOpIndexes, [0])
    env.runtime.acceptProposal = async () => ({
      ok: false,
      status: 'error',
      unacceptableOpIndexes: [0],
      errors: [{ code: 'insufficient-evidence', message: '证据不足，不可激活', unacceptableOpIndexes: [0] }],
    })
    bad = await env.call({ method: 'POST', action: 'review.accept', body: { id: dreamId } })
    assertEqual(bad.status, 200)
    assertEqual(bad.json.ok, false)
    assertEqual(bad.json.code, 'insufficient-evidence')
    assert(bad.json.message.includes('证据不足，不可激活'), `unexpected message: ${bad.json.message}`)
    assertEqual(bad.json.unacceptableOpIndexes, [0], 'the error keeps the per-op indexes')
    env.runtime.acceptProposal = async () => ({
      ok: false, status: 'error', errors: [{ code: 'unacceptable-op-indexes', message: 'ops not acceptable' }],
    })
    bad = await env.call({ method: 'POST', action: 'review.accept', body: { id: dreamId } })
    assertEqual(bad.json.code, 'unacceptable-op-indexes')
    assert(bad.json.message.includes('不可接受'), `unexpected message: ${bad.json.message}`)
    env.runtime.acceptProposal = originalAccept
    // Restore the pending review shape for the remaining assertions.
    await writeReview(env.config.root, dreamId, { ...currentReview, acceptableOpIndexes: [0], notAcceptableOpIndexes: [] })

    // invalid / traversal dream ids are never read from disk
    let r = await env.call({ view: 'review', params: { id: '../coordination.db' } })
    assertEqual(r.status, 404)
    assertEqual(r.json.ok, false)
    r = await env.call({ view: 'review', params: { id: 'a/b' } })
    assertEqual(r.status, 404)
  } finally { await env.dispose() }
})

test('v3 bridge: export → preview → import yields candidates only; tampered checksum and missing confirm rejected; v2 export accepted', async () => {
  const envA = await setup()
  const envB = await setup()
  const envC = await setup()
  try {
    await seedBasic(envA.repo)
    // ---- export (full) ----
    let r = await envA.call({ method: 'POST', action: 'export', body: {} })
    assertEqual(r.status, 200, r.raw)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.format, 2)
    assert(/^dsh-structured-memory-v3-export-[0-9T-]+Z?\.json$/.test(r.json.filename), `filename: ${r.json.filename}`)
    assert(r.json.size > 0)
    assertEqual(r.json.revision, 1)
    assertEqual(r.json.bundle.kind, 'dsh-structured-memory-export')
    assertEqual(r.json.bundle.format, 2)
    assertEqual(r.json.checksum, r.json.bundle.checksum)
    assert(typeof r.json.checksum === 'string' && r.json.checksum.length > 0)
    const bundle = r.json.bundle
    assertEqual(bundle.payload.details.length, 2)
    assertEqual(bundle.payload.keys.length, 2)
    // ---- export active-only ----
    r = await envA.call({ method: 'POST', action: 'export', body: { includeInactive: false } })
    assertEqual(r.json.ok, true)
    assertEqual(r.json.bundle.payload.keys.length, 1, 'active-only export drops the candidate key')
    assertEqual(r.json.bundle.payload.details.length, 1, 'active-only export keeps only the active key roots')
    // ---- preview in the same env: dry-run, no write ----
    const revBefore = await envA.repo.currentRevision()
    r = await envA.call({ method: 'POST', action: 'import.preview', body: { text: JSON.stringify(bundle) } })
    assertEqual(r.status, 200, r.raw)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.format, 2)
    assertEqual(r.json.preview.ok, true)
    assertEqual(r.json.preview.dryRun, true)
    assertEqual(r.json.preview.imported.details, 2)
    assertEqual(r.json.preview.imported.keys, 2)
    assertEqual(await envA.repo.currentRevision(), revBefore, 'preview never writes')
    // preview also accepts an already-parsed bundle object
    r = await envA.call({ method: 'POST', action: 'import.preview', body: { text: bundle } })
    assertEqual(r.json.ok, true)
    // ---- confirm required ----
    r = await envA.call({ method: 'POST', action: 'import', body: { text: JSON.stringify(bundle) } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'confirm-required')
    assertEqual(await envA.repo.currentRevision(), revBefore)
    // ---- tampered checksum rejected at preview and import ----
    const tampered = JSON.parse(JSON.stringify(bundle))
    tampered.payload.details[0].content += ' TAMPERED'
    r = await envA.call({ method: 'POST', action: 'import.preview', body: { text: JSON.stringify(tampered) } })
    assertEqual(r.status, 400)
    assertEqual(r.json.ok, false)
    assertEqual(r.json.code, 'invalid-export')
    assert(Array.isArray(r.json.errors) && r.json.errors.length > 0)
    r = await envA.call({ method: 'POST', action: 'import', body: { text: JSON.stringify(tampered), confirm: true } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-export')
    assertEqual(await envA.repo.currentRevision(), revBefore)
    // ---- malformed / missing text ----
    r = await envA.call({ method: 'POST', action: 'import.preview', body: { text: '{not json' } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-export')
    r = await envA.call({ method: 'POST', action: 'import.preview', body: {} })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'invalid-input')
    r = await envA.call({ method: 'POST', action: 'export', body: {} })
    assertEqual(r.json.ok, true)

    // ---- import into a fresh repo: candidates only, never active; trust clamped ----
    r = await envB.call({ method: 'POST', action: 'import', body: { text: JSON.stringify(bundle), confirm: true, trust: 'trusted' } })
    assertEqual(r.status, 200, r.raw)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.format, 2)
    assertEqual(r.json.trust, 'standard', 'trusted request is clamped to standard')
    assertEqual(r.json.imported.details, 2)
    assertEqual(r.json.imported.keys, 2)
    assertEqual(r.json.revision, 1)
    const cur = await envB.repo.readCurrent()
    assertEqual(cur.revision, 1)
    assertEqual(cur.store.details.length, 2)
    assertEqual(cur.store.keys.length, 2)
    assertEqual(cur.store.experiences.length, 0)
    assertEqual(cur.store.capabilities.length, 0)
    for (const key of cur.store.keys) {
      assertEqual(key.status, 'candidate', 'imported upper objects are candidates only')
      assertEqual(key.trust, 'standard')
      assert(key.userAccepted === undefined && key.pin === undefined && key.migrationAccepted === undefined)
    }
    assertEqual(cur.store.keys.filter((key) => key.status === 'active').length, 0, 'no imported active L2')
    assertEqual(cur.store.capabilities.filter((cap) => cap.status === 'active').length, 0, 'no imported active L4')
    for (const detail of cur.store.details) {
      assertEqual(detail.evidenceGrade, 'checkpoint', 'imported L1 is checkpoint, never primary')
      assertEqual(detail.source.actor, 'import')
      assertEqual(detail.trust, 'standard')
    }
    const sourceIds = new Set([...bundle.payload.details.map((d) => d.id), ...bundle.payload.keys.map((k) => k.id)])
    for (const record of [...cur.store.details, ...cur.store.keys]) {
      assert(!sourceIds.has(record.id), 'all imported IDs are remapped fresh')
      assert(typeof record.legacyId === 'string' && record.legacyId.length > 0, 'legacyId preserves the original id')
    }
    // default trust is untrusted
    const envD = await setup()
    try {
      r = await envD.call({ method: 'POST', action: 'import', body: { text: JSON.stringify(bundle), confirm: true } })
      assertEqual(r.json.ok, true)
      assertEqual(r.json.trust, 'untrusted')
      const dcur = await envD.repo.readCurrent()
      assertEqual(dcur.store.keys.every((key) => key.trust === 'untrusted' && key.status === 'candidate'), true)
    } finally { await envD.dispose() }

    // ---- v2 export bundle (format 1) accepted ----
    const { buildExportBundle: buildV2ExportBundle } = await import('../legacy/v2.js')
    const at = Date.now()
    const v2bundle = buildV2ExportBundle({
      version: '2.22.0',
      profile: { version: 1, updatedAt: at, sections: { identity: ['用户偏好简洁的中文回复'] } },
      entries: [],
      sessions: [{ sessionId: 'legacy-s1', title: '旧会话', memories: [{ id: 'legacy-memory-01', content: '旧会话的结论', category: 'decision', createdAt: at, updatedAt: at, mergedCount: 1 }], updatedAt: at }],
      options: {},
      at,
    })
    assertEqual(v2bundle.format, 1)
    r = await envC.call({ method: 'POST', action: 'import.preview', body: { text: JSON.stringify(v2bundle) } })
    assertEqual(r.status, 200, r.raw)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.format, 1)
    assertEqual(r.json.preview.dryRun, true)
    assertEqual(r.json.preview.source, 'v2-export')
    assertEqual(await envC.repo.currentRevision(), 0, 'v2 preview never writes')
    r = await envC.call({ method: 'POST', action: 'import', body: { text: JSON.stringify(v2bundle), confirm: true } })
    assertEqual(r.status, 200, r.raw)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.format, 1)
    const v2cur = await envC.repo.readCurrent()
    assert(v2cur.store.details.length >= 2, 'v2 session memory + profile point become L1 details')
    assert(v2cur.store.keys.length >= 1, 'v2 profile point maps to an L2 key')
    assert(v2cur.store.keys.every((key) => key.status === 'candidate'), 'v2-imported keys are candidates only')
    assert(v2cur.store.capabilities.every((cap) => cap.status !== 'active'), 'no active L4 from a v2 export')
    assert(v2cur.store.details.every((detail) => detail.evidenceGrade === 'checkpoint' && detail.source.actor === 'import'))
  } finally {
    await envA.dispose(); await envB.dispose(); await envC.dispose()
  }
})

test('v3 bridge: migration reimport flag only runs when v2 is dirty; normal migration still refuses non-empty v3', async () => {
  const env = await setup()
  try {
    const migration = await import('../src/store/migration-v2.js')
    await writeFile(join(env.dir, 'profile.json'), JSON.stringify({ version: 1, updatedAt: Date.now(), sections: { identity: ['v2 point'] } }))
    // Record the current v2 fingerprint as if a migration had happened.
    const v2 = await migration.readV2Store(env.dir)
    env.repo.coordination.setMeta(migration.V2_META_KEY, { fingerprint: migration.v2Fingerprint(v2), fileHashes: {} })

    // reimport requires confirm too
    let r = await env.call({ method: 'POST', action: 'migration.run', body: { reimport: true } })
    assertEqual(r.status, 400); assertEqual(r.json.code, 'confirm-required')
    // clean v2 store -> not dirty -> rejected, runtime not called
    r = await env.call({ method: 'POST', action: 'migration.run', body: { confirm: true, reimport: true } })
    assertEqual(r.status, 409, r.raw); assertEqual(r.json.code, 'v2-not-dirty')
    assertEqual(env.calls.migrateV2, 0)

    // v2 written after cutover -> dirty
    await writeFile(join(env.dir, 'profile.json'), JSON.stringify({ version: 1, updatedAt: Date.now(), sections: { identity: ['v2 point', 'a point added later'] } }))
    const dirty = await migration.checkV2Dirty({ memoryDir: env.config.memoryDir, root: env.config.root, config: env.config, now: Date.now() })
    assertEqual(dirty.dirty, true)

    // Even though v3 is non-empty, a dirty reimport is allowed and asks the runtime to reimport.
    await env.repo.commit((draft) => { draft.details.push(makeDetailRecord('已有 v3 内容', { sessionId: 's1', seq: 1 })) }, { reason: 'existing' })
    r = await env.call({ method: 'POST', action: 'migration.run', body: { confirm: true, reimport: true } })
    assertEqual(r.status, 200, r.raw)
    assertEqual(r.json.ok, true)
    assertEqual(r.json.reimport, true)
    assertEqual(r.json.reimported, true)
    assertEqual(env.calls.migrateV2, 1)
    assertEqual(env.calls.migrateV2Args[0], { reimport: true })
    assertEqual(r.json.dirty.dirty, true)

    // A normal migration (no reimport flag) on the non-empty v3 store is still refused.
    r = await env.call({ method: 'POST', action: 'migration.run', body: { confirm: true } })
    assertEqual(r.status, 409); assertEqual(r.json.code, 'v3-not-empty')
    assertEqual(env.calls.migrateV2, 1)
  } finally { await env.dispose() }
})

test('v3 bridge: evidence diagnostics use the real activation gate (derived contexts, operator validations)', async () => {
  const cfg = { validation: { minL2Sources: 2 } }
  const detail = (id, sessionId, { grade = 'primary', trust = 'standard', actor = 'user', content = 'q' } = {}) => ({
    id, evidenceGrade: grade, trust, quote: content, content, source: { actor, sessionId, seq: 1 },
  })
  // Key statements must be lexically supported by their cited details: the
  // diagnostics call the real activation predicate, not a grade counter.
  const key = (id, derivedFrom, statement) => ({ id, status: 'active', derivedFrom, statement, trust: 'standard', createdRevision: 1 })
  const experience = (id, derivedFrom, contextKey = null) => ({
    id, status: 'active', derivedFrom, trust: 'standard', createdRevision: 1,
    ...(contextKey === null ? {} : { context: { scopeKey: 'global', family: 'claimed', contextKey } }),
  })
  const baseDetails = [
    detail('d1', 's1', { content: 'The deployment port is 4100 at the office.' }),
    detail('d2', 's2', { content: 'The backup policy keeps daily snapshots.' }),
    detail('d3', 's3', { content: 'The lint command runs before every commit.' }),
    detail('d4', 's4', { content: 'The release checklist requires a rollback plan.' }),
  ]
  const baseKeys = [
    key('k1', ['d1'], baseDetails[0].content),
    key('k2', ['d2'], baseDetails[1].content),
    key('k3', ['d3'], baseDetails[2].content),
    key('k4', ['d4'], baseDetails[3].content),
  ]
  const baseStore = () => ({
    details: baseDetails.map((item) => ({ ...item })),
    keys: baseKeys.map((item) => ({ ...item })),
    experiences: [], capabilities: [], suppressions: [],
  })
  const emptyCursor = { processedDetailIds: [], processedKeyIds: [], processedExperienceIds: [] }

  // Two active L3s that CLAIM different stored contexts but derive from the same
  // source families: the plugin-derived context is one, so the gate is closed.
  const sameContext = baseStore()
  sameContext.experiences = [
    experience('e1', ['k1', 'k2'], 'ctx-claimed-a'),
    experience('e2', ['k2', 'k1'], 'ctx-claimed-b'),
  ]
  let ev = buildEvidenceDiagnostics(sameContext, cfg)
  assertEqual(ev.details, { primary: 4, checkpoint: 0 })
  assertEqual(ev.activeKeys, {
    total: 4, primaryRooted: 4, checkpointOnly: 0,
    primaryFamilies: ['session:s1', 'session:s2', 'session:s3', 'session:s4'],
  })
  assertEqual(ev.activeExperiences, 2)
  assertEqual(ev.eligibleExperiences, 2)
  assertEqual(ev.experienceContexts, 1, 'stored context.contextKey claims are NOT contexts')
  assertEqual(ev.derivedContextKeys.length, 1)
  assertEqual(ev.gate.distill, { willRun: true, canActivate: true, reason: 'ready' })
  assertEqual(ev.gate.generalize.willRun, false)
  assertEqual(ev.gate.generalize.canActivate, false)
  assertEqual(ev.gate.generalize.reason, 'no-cross-context')
  assertEqual(ev.gate.generalize.basis, { contexts: 1, operatorValidation: false, eligibleExperiences: 2 })
  assertEqual(ev.hint, 'single-context')
  // ... and the real stage selector agrees with the reported gate.
  const sameSelection = selectStageInputs({ stage: 'generalize', store: sameContext, cursor: emptyCursor, config: cfg })
  assertEqual(ev.gate.generalize.willRun, sameSelection.none !== true)
  assertEqual(sameSelection.reason, 'no-cross-context')
  assertEqual(selectStageInputs({ stage: 'distill', store: sameContext, cursor: emptyCursor, config: cfg }).none, false)

  // Truly distinct derived contexts (different source families) -> gate ready.
  const distinct = baseStore()
  distinct.experiences = [experience('e1', ['k1', 'k2']), experience('e2', ['k3', 'k4'])]
  ev = buildEvidenceDiagnostics(distinct, cfg)
  assertEqual(ev.experienceContexts, 2)
  assertEqual(ev.gate.generalize.willRun, true)
  assertEqual(ev.gate.generalize.canActivate, true)
  assertEqual(ev.gate.generalize.reason, 'ready')
  assertEqual(ev.hint, 'ready-for-capability')
  const distinctSelection = selectStageInputs({ stage: 'generalize', store: distinct, cursor: emptyCursor, config: cfg })
  assertEqual(distinctSelection.none, false)
  assertEqual(distinctSelection.newExperiences.length, 2)

  // An active L3 without >=2 live derived keys is not eligible evidence.
  const unrooted = baseStore()
  unrooted.experiences = [{ id: 'e1', status: 'active', derivedFrom: ['k1'], trust: 'standard', createdRevision: 1 }]
  ev = buildEvidenceDiagnostics(unrooted, cfg)
  assertEqual(ev.activeExperiences, 1)
  assertEqual(ev.eligibleExperiences, 0)
  assertEqual(ev.gate.generalize.willRun, false)
  assertEqual(ev.hint, 'experiences-not-rooted')

  // A model-supplied "validation" is never an L4 basis and never opens the gate.
  const modelValidated = baseStore()
  modelValidated.experiences = [experience('e1', ['k1', 'k2'], 'ctx-claimed-a')]
  modelValidated.capabilities = [{
    id: 'c1', status: 'candidate', derivedFrom: ['e1'], trust: 'standard', createdRevision: 1,
    validations: [{ l3Id: 'e1', contextKey: 'ctx-claimed-a', outcome: 'success', createdBy: 'dream', evidenceDetailId: 'd1' }],
  }]
  ev = buildEvidenceDiagnostics(modelValidated, cfg)
  assertEqual(ev.operatorValidations, 0)
  assertEqual(ev.operatorSuccessBasis, false)
  assertEqual(ev.gate.generalize.willRun, false)
  assertEqual(ev.gate.generalize.reason, 'no-cross-context')
  assertEqual(ev.hint, 'single-context')

  // A real operator-signed success validation opens the generalize stage gate,
  // but a NEW capability still needs two derived contexts to activate.
  const operatorValidated = baseStore()
  operatorValidated.experiences = [experience('e1', ['k1', 'k2'], 'ctx-claimed-a')]
  const dOp = detail('d_op', 's-op', { actor: 'operator', content: 'The deployment port was re-verified in a rehearsal.' })
  operatorValidated.details.push(dOp)
  operatorValidated.capabilities = [{
    id: 'c1', status: 'candidate', derivedFrom: ['e1'], trust: 'standard', createdRevision: 1,
    validations: [{
      l3Id: 'e1', outcome: 'success', createdBy: 'operator', evidenceDetailId: dOp.id,
      contextKey: computeContextKey('global', 'session:s-op'),
    }],
  }]
  ev = buildEvidenceDiagnostics(operatorValidated, cfg)
  assertEqual(ev.operatorValidations, 1)
  assertEqual(ev.operatorSuccessBasis, true)
  assertEqual(ev.experienceContexts, 1)
  assertEqual(ev.gate.generalize.willRun, true, 'the operator validation is a real cross-context basis')
  assertEqual(ev.gate.generalize.canActivate, false, 'a new capability still needs two derived contexts')
  assertEqual(ev.gate.generalize.reason, 'operator-validation-basis')
  assertEqual(ev.hint, 'operator-validation-basis')

  // Checkpoint-only L1: nothing for distill, generalization has no input.
  ev = buildEvidenceDiagnostics({
    details: [detail('d_ckpt', 's1', { grade: 'checkpoint', actor: 'agent', content: 'The old password was 123456.' })],
    keys: [key('k_ck', ['d_ckpt'], 'The old password was 123456.')],
    experiences: [], capabilities: [],
  }, cfg)
  assertEqual(ev.details, { primary: 0, checkpoint: 1 })
  assertEqual(ev.activeKeys.primaryRooted, 0)
  assertEqual(ev.activeKeys.checkpointOnly, 1)
  assertEqual(ev.gate.distill, { willRun: false, canActivate: false, reason: 'no-primary-evidence' })
  assertEqual(ev.gate.generalize.reason, 'no-new-experiences')
  assertEqual(ev.hint, 'primary-missing')

  // One primary session family: distill runs, but an active L3 still needs >=2.
  ev = buildEvidenceDiagnostics({
    details: [
      detail('d1', 's1', { content: 'The deployment port is 4100 at the office.' }),
      detail('d2', 's1', { grade: 'checkpoint', actor: 'agent', content: 'Migrated summary about deployment.' }),
    ],
    keys: [
      key('k1', ['d1'], 'The deployment port is 4100 at the office.'),
      key('k2', ['d2'], 'Migrated summary about deployment.'),
    ],
    experiences: [], capabilities: [],
  }, cfg)
  assertEqual(ev.activeKeys.primaryRooted, 1)
  assertEqual(ev.activeKeys.primaryFamilies, ['session:s1'])
  assertEqual(ev.gate.distill.willRun, true)
  assertEqual(ev.gate.distill.canActivate, false)
  assertEqual(ev.gate.distill.reason, 'single-family')
  assertEqual(ev.hint, 'single-family')

  // overview exposes the diagnostics computed from the real store snapshot
  const env = await setup()
  try {
    await seedBasic(env.repo)
    const r = await env.call({ view: 'overview' })
    assertEqual(r.status, 200)
    assert(r.json.evidence !== null && typeof r.json.evidence === 'object', 'overview.evidence expected')
    assertEqual(r.json.evidence.details, { primary: 2, checkpoint: 0 })
    assertEqual(r.json.evidence.activeKeys.total, 1, 'only the active key counts (the candidate key does not)')
    assertEqual(r.json.evidence.activeKeys.primaryRooted, 1)
    assertEqual(r.json.evidence.activeKeys.primaryFamilies, ['session:s1'])
    assertEqual(r.json.evidence.activeExperiences, 0)
    assertEqual(r.json.evidence.eligibleExperiences, 0)
    assertEqual(r.json.evidence.operatorValidations, 0)
    assertEqual(r.json.evidence.gate.distill.willRun, true)
    assertEqual(r.json.evidence.gate.distill.canActivate, false)
    assertEqual(r.json.evidence.gate.generalize.willRun, false)
    assertEqual(r.json.evidence.gate.generalize.reason, 'no-new-experiences')
    assertEqual(r.json.evidence.hint, 'single-family')
  } finally {
    await env.dispose()
  }
})
