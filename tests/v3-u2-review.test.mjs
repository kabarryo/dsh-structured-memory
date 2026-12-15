/**
 * B5 U2 regression: real runner artifact → bridge review view → `/dream
 * review` command, plus injection-card pin honesty against the real runtime.
 *
 * Covers:
 *   - usage/model come from artifact.job / artifact.validation (never from the
 *     5-field dream patch); bridge, command and UI fixture share that shape;
 *     missing usage is `—`, not a fake 0;
 *   - pending update ops show real old→new values derived from the store at
 *     review.baseRevision (create ops: old = ∅);
 *   - the injection card's "pinned" fields match the actual cached session
 *     snapshot returned by runtime.getSnapshot(sessionId) and never rename a
 *     live preview/latest snapshot as pinned.
 *
 * Temp stores only; fake LLM boundary only for the runner.
 */
import { test, assert, assertEqual, fakeRequest, fakeResponse } from './lib/harness.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply as applyV3 } from '../src/plugin.js'
import { runDreamCycle } from '../src/dream/runner.js'
import { readDreamArtifacts, writeDreamArtifacts } from '../src/dream/queue.js'
import { PATCH_SCHEMA } from '../src/dream/patch.js'
import { makeDetail, makeKey } from '../src/schema/layers.js'
import {
  STORE_BRIDGE_PATH, BRIDGE_CSRF_HEADER, bootstrapToken,
} from '../src/adapters/bridge.js'
import { reviewMetaOf, buildReviewDiff } from '../src/review-view.js'
import { formatReviewArtifact } from '../src/commands.js'

const T = Date.UTC(2026, 11, 15, 10, 0, 0)
const WS = '/tmp/dsm-u2-ws'
const iso = (ms = T) => new Date(ms).toISOString()
const INJECT_TOKEN = 'U2-INJECT-TOKEN-111'
const LATER_TOKEN = 'U2-LATER-TOKEN-222'

function fakePluginCtx() {
  const tools = {}
  const routes = []
  const contexts = []
  const commands = {}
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
    on: () => () => {},
    inject: (_deps, callback) => { callback(webCtx) },
    get: () => undefined,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
  }
  return { ctx, tools, routes, contexts, commands, disposers }
}

async function makeEnv() {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-u2-'))
  const fake = fakePluginCtx()
  const runtime = applyV3(fake.ctx, {
    memoryDir: dir,
    v3Enabled: true,
    autoDream: false,
    captureEnabled: false,
    autoMode: 'conservative',
    memoryModelProvider: 'test-provider',
    memoryModelName: 'test-model',
  })
  await runtime.initialized
  const injection = fake.contexts.find((entry) => entry.name === 'dsh-structured-memory')
  assert(injection !== undefined, 'plugin must register the memory systemPrompt.context entry')
  const contextOf = (sessionId, cwd = null) => ({ session: { id: sessionId, header: cwd === null ? {} : { cwd } } })
  return {
    dir,
    root: runtime.repo.root,
    runtime,
    repo: runtime.repo,
    config: runtime.config,
    fake,
    contextOf,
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

async function bridgeGet(env, view, params = {}) {
  const route = env.fake.routes.find((item) => item.path === STORE_BRIDGE_PATH)
  assert(route !== undefined, 'bridge route must be registered by the real plugin')
  const url = new URL(`http://127.0.0.1${STORE_BRIDGE_PATH}`)
  url.searchParams.set('view', view)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value))
  }
  const token = bootstrapToken(env.root, { now: Date.now() })
  const req = fakeRequest({ method: 'GET', url: `${url.pathname}${url.search}`, address: '127.0.0.1' })
  req.headers = { host: '127.0.0.1:3080', [BRIDGE_CSRF_HEADER]: token }
  const { res, out } = fakeResponse()
  await route.handler(req, res)
  let json = null
  try { json = JSON.parse(out.body) } catch { /* not json */ }
  return { status: out.status, json, raw: out.body }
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

function primaryDetail(id, content, { sessionId = 'seed', seq = 1 } = {}) {
  return makeDetail({
    title: id,
    content,
    quote: content,
    kind: 'decision',
    evidenceGrade: 'primary',
    trust: 'standard',
    source: { actor: 'user', sessionId, at: iso(T), seq },
    scope: { level: 'global' },
    tags: [],
  }, { id, revision: 1, now: T })
}

function activeKey(id, statement, derivedFrom, extra = {}) {
  return makeKey({
    title: id,
    statement,
    kind: 'fact',
    status: 'active',
    derivedFrom,
    scope: { level: 'global' },
    tags: [],
    importance: 3,
    ...extra,
  }, { id, revision: 1, now: T })
}

function fakeClient(handlers = {}) {
  return {
    async complete(options) {
      const handler = handlers[options.stage]
      if (typeof handler !== 'function') throw new Error(`no handler for stage ${String(options.stage)}`)
      const text = await handler(options)
      return {
        text,
        usage: { inputTokens: 10, outputTokens: 5, cacheTokens: 0 },
        provider: options.provider,
        model: options.model,
      }
    },
  }
}

async function seedReviewStore(env) {
  await env.repo.commit((draft) => {
    draft.details.push(primaryDetail('d_u2', 'Office deployment uses port 4100.', { sessionId: 'sess-a' }))
    draft.keys.push(activeKey('k_u2', 'Office deployment uses port 4100.', ['d_u2'], { pin: true }))
  }, { baseRevision: 0, reason: 'test:seed', createdBy: 'operator', now: T })
}

async function runPendingUpdateReview(env) {
  const client = fakeClient({
    async integrate() {
      const { revision } = await env.repo.readCurrent()
      return JSON.stringify({
        schema: PATCH_SCHEMA,
        stage: 'integrate',
        baseRevision: revision,
        summary: 'U2 protected update review',
        ops: [{ op: 'update_key', id: 'k_u2', statement: 'Office deployment uses port 4200.' }],
      })
    },
  })
  const run = await runDreamCycle({ repo: env.repo, config: env.config, client, stages: ['integrate'], now: () => T + 1000 })
  assertEqual(run.ok, true, JSON.stringify(run.stages))
  assertEqual(run.stages[0].status, 'awaiting_review', JSON.stringify(run.stages))
  return run.stages[0].dreamId
}

// ===========================================================================
// U2-a: production artifact shape → bridge review + /dream review
// ===========================================================================

test('B5-U2: real runner artifact → bridge review and /dream review show real usage/model and pending update old→new diff', async () => {
  const env = await makeEnv()
  try {
    await seedReviewStore(env)
    const dreamId = await runPendingUpdateReview(env)
    const artifact = await readDreamArtifacts(env.root, dreamId)

    // Producer shape: the 5-field dream patch never carries usage/model.
    assert(!Object.prototype.hasOwnProperty.call(artifact.patch, 'usage'), 'patch must not contain usage')
    assert(!Object.prototype.hasOwnProperty.call(artifact.patch, 'model'), 'patch must not contain model')
    assertEqual(artifact.job.model, 'test-model')
    assertEqual(artifact.job.provider, 'test-provider')
    assertEqual(artifact.job.usage.inputTokens, 10)
    assertEqual(artifact.job.usage.outputTokens, 5)
    assertEqual(artifact.validation.usage.inputTokens, 10)
    assertEqual(artifact.validation.usage.outputTokens, 5)
    assertEqual(artifact.validation.model, 'test-model')

    const review = await bridgeGet(env, 'review', { id: dreamId })
    assertEqual(review.status, 200, review.raw)
    assertEqual(review.json.ok, true)
    assertEqual(review.json.model, 'test-model')
    assertEqual(review.json.provider, 'test-provider')
    // The bridge exposes the production usage object verbatim (job → validation).
    assertEqual(review.json.usage, { inputTokens: 10, outputTokens: 5, cacheTokens: 0 })
    assertEqual(review.json.usage, artifact.job.usage)
    assertEqual(review.json.artifact.job.usage.inputTokens, 10, 'artifact still carries the production usage')
    assertEqual(review.json.diff.beforeSource, 'baseRevision')
    const diffOp = review.json.diff.ops[0]
    assertEqual(diffOp.op, 'update_key')
    assertEqual(diffOp.isCreate, false)
    assertEqual(diffOp.targetFound, true)
    assertEqual(diffOp.beforeSource, 'baseRevision')
    const statementChange = diffOp.changes.find((change) => change.field === 'statement')
    assert(statementChange !== undefined, `statement diff expected: ${JSON.stringify(diffOp.changes)}`)
    assertEqual(statementChange.before, 'Office deployment uses port 4100.')
    assertEqual(statementChange.after, 'Office deployment uses port 4200.')
    assertEqual(statementChange.beforeAvailable, true)

    // Public command entry (real registered /dream handler, real repo read).
    const res = await env.command('dream', `review ${dreamId}`)
    assertEqual(res.kind, 'success', res.text)
    assert(res.text.includes('模型：test-provider/test-model'), res.text)
    assert(res.text.includes('模型用量：input 10 · output 5 · 合计 15 tokens'), res.text)
    assert(res.text.includes('命题：「Office deployment uses port 4100.」 → 「Office deployment uses port 4200.」'), res.text)
    assert(res.text.includes('受保护记录'), res.text)
    assert(res.text.includes('protected-update'), res.text)
    assert(res.text.includes('可接受 1 项'), res.text)
    assert(!res.text.includes('patch.usage'), res.text)
  } finally {
    await env.dispose()
  }
})

test('B5-U2: missing usage is rendered honestly as — (never a fake 0), with validation fallback for model/usage', async () => {
  const env = await makeEnv()
  try {
    await seedReviewStore(env)
    const dreamId = await runPendingUpdateReview(env)
    const artifact = await readDreamArtifacts(env.root, dreamId)

    // Fallback path: job has model/provider but no usage; validation carries usage.
    const fallback = reviewMetaOf({
      job: { model: 'm1', provider: 'p1' },
      validation: { usage: { inputTokens: 7, outputTokens: 3, cacheTokens: 1 } },
    })
    assertEqual(fallback.model, 'm1')
    assertEqual(fallback.provider, 'p1')
    assertEqual(fallback.usage, { inputTokens: 7, outputTokens: 3, cacheTokens: 1 })

    // Write a legacy-shaped artifact that has no usage anywhere.
    const legacyId = 'dream_u2_legacy'
    const legacyJob = { ...artifact.job, id: legacyId }
    delete legacyJob.usage
    const legacyValidation = { ...artifact.validation }
    delete legacyValidation.usage
    await writeDreamArtifacts({
      root: env.root,
      id: legacyId,
      job: legacyJob,
      base: artifact.base,
      patch: artifact.patch,
      validation: legacyValidation,
      review: artifact.review,
    })

    const review = await bridgeGet(env, 'review', { id: legacyId })
    assertEqual(review.status, 200, review.raw)
    assertEqual(review.json.usage, null, 'missing usage must stay null, not synthesized as zeros')
    assertEqual(review.json.model, 'test-model')

    const res = await env.command('dream', `review ${legacyId}`)
    assertEqual(res.kind, 'success', res.text)
    assert(res.text.includes('模型用量：—'), res.text)
    assert(!res.text.includes('模型用量：input 0'), res.text)
    assert(!res.text.includes('模型用量：input '), `no fabricated token counts: ${res.text}`)
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// U2-b: injection pin honesty against the real cache-only getSnapshot
// ===========================================================================

test('B5-U2: diff builder covers update_experience insight, update_capability principle and ignored validations, and create ∅ old values', () => {
  const store = {
    keys: [],
    details: [],
    experiences: [{
      id: 'e_u2', situation: '旧情境', insight: '旧洞见', action: '旧做法', outcome: '旧结果',
      limits: '旧边界', title: '旧经验', derivedFrom: ['k_old'],
    }],
    capabilities: [{
      id: 'c_u2', principle: '旧原则', trigger: '旧触发', guardrails: ['旧护栏'], limits: '旧边界',
      procedure: ['旧步骤'], title: '旧能力', validations: [{ l3Id: 'e_old', outcome: 'success', context: 'ctx' }],
      derivedFrom: ['e_old'],
    }],
  }
  const artifact = {
    patch: {
      ops: [
        { op: 'update_experience', id: 'e_u2', situation: '新情境', insight: '新洞见' },
        { op: 'update_capability', id: 'c_u2', principle: '新原则', validations: [] },
        { op: 'create_key', tmpId: 'k_new', statement: '新命题', kind: 'fact', derivedFrom: ['d_1'] },
      ],
    },
    validation: {
      ops: [
        { index: 0, decision: 'review' },
        { index: 1, decision: 'review' },
        { index: 2, decision: 'review' },
      ],
    },
    review: {
      status: 'pending',
      baseRevision: 7,
      pendingOpIndexes: [0, 1, 2],
      ops: [
        { index: 0, decision: 'review' },
        { index: 1, decision: 'review' },
        { index: 2, decision: 'review' },
      ],
    },
  }
  const diff = buildReviewDiff(artifact, { baseStore: store, baseSource: 'baseRevision' })
  assertEqual(diff.beforeRevision, 7)
  assertEqual(diff.beforeSource, 'baseRevision')
  const exp = diff.ops[0]
  assertEqual(exp.beforeSource, 'baseRevision')
  assertEqual(exp.targetFound, true)
  const expChanges = Object.fromEntries(exp.changes.map((change) => [change.field, change]))
  assertEqual(expChanges.situation.before, '旧情境')
  assertEqual(expChanges.situation.after, '新情境')
  assertEqual(expChanges.insight.before, '旧洞见')
  assertEqual(expChanges.insight.after, '新洞见')
  assert(!('action' in expChanges), 'unchanged fields are not listed')

  const cap = diff.ops[1]
  const capChanges = Object.fromEntries(cap.changes.map((change) => [change.field, change]))
  assertEqual(capChanges.principle.before, '旧原则')
  assertEqual(capChanges.principle.after, '新原则')
  assertEqual(capChanges.validations.before.length, 1)
  assertEqual(capChanges.validations.after.length, 1, 'validations are preserved, never removed by a model op')
  assertEqual(capChanges.validations.proposed, [])
  assert(String(capChanges.validations.note).includes('模型不能修改验证记录'), capChanges.validations.note)

  const create = diff.ops[2]
  assertEqual(create.isCreate, true)
  assertEqual(create.beforeSource, 'none')
  const createChanges = Object.fromEntries(create.changes.map((change) => [change.field, change]))
  assertEqual(createChanges.statement.before, null, 'create ops have no old value (∅)')
  assertEqual(createChanges.statement.after, '新命题')
  assertEqual(createChanges.statement.beforeAvailable, true)

  // The `/dream review` text renderer consumes the same diff structure.
  const text = formatReviewArtifact({
    patch: artifact.patch,
    validation: artifact.validation,
    review: artifact.review,
  }, 'dream_u2_diff', { diff })
  assert(text.includes('洞见：「旧洞见」 → 「新洞见」'), text)
  assert(text.includes('原则：「旧原则」 → 「新原则」'), text)
  assert(text.includes('验证记录：'), text)
  assert(text.includes('（新建，旧值 ∅）'), text)
  assert(text.includes('命题：∅ → 「新命题」'), text)
})

test('B5-U2: overview injection card matches runtime.getSnapshot(sessionId), distinguishes unpinned previews, and /memory status agrees', async () => {
  const env = await makeEnv()
  try {
    await env.repo.commit((draft) => {
      draft.details.push(primaryDetail('d_inject', `Injected rule: ${INJECT_TOKEN} applies.`, { sessionId: 'sess-seed' }))
      draft.keys.push(activeKey('k_inject', `Injected rule: ${INJECT_TOKEN} applies.`, ['d_inject']))
    }, { baseRevision: 0, reason: 'test:inject-seed', createdBy: 'operator', now: T })

    // Real apply() injection path: first text call is '' and schedules the
    // pinned snapshot for the current revision + cwd scope.
    const first = env.text('s-pin', WS)
    assertEqual(first, '', 'cold first text call returns empty while the snapshot is assembled')
    const pinnedText = await waitFor(() => {
      const value = env.text('s-pin', WS)
      return value.includes(INJECT_TOKEN) ? value : ''
    })
    const cached = env.runtime.getSnapshot('s-pin')
    assert(cached !== null && cached !== undefined, 'runtime.getSnapshot(sessionId) must return the cached snapshot')
    assertEqual(cached.revision, 1)
    assertEqual(cached.scopeSig, JSON.stringify({ workspace: WS, project: { root: WS } }))

    const overview = await bridgeGet(env, 'overview', { sessionId: 's-pin' })
    assertEqual(overview.status, 200, overview.raw)
    const inj = overview.json.injection
    assertEqual(inj.sessionId, 's-pin')
    assertEqual(inj.pinned, true)
    assertEqual(inj.mode, 'session-snapshot')
    assertEqual(inj.pinnedRevision, cached.revision, 'card pinned revision must equal runtime.getSnapshot revision')
    assertEqual(inj.revision, cached.revision)
    assertEqual(inj.currentRevision, 1)
    assertEqual(inj.newerThanPin, false)
    assertEqual(inj.text, cached.text)
    assertEqual(inj.text, pinnedText)
    assertEqual(inj.sessionSnapshot.available, true)
    assertEqual(inj.sessionSnapshot.revision, cached.revision)
    assertEqual(inj.sessionSnapshot.sessionId, 's-pin')
    assertEqual(inj.scope, { levels: ['global', 'workspace', 'project'], summary: 'global + workspace + project' })

    // /memory status for the same session reports the pinned snapshot too.
    const statusPinned = await env.command('memory', 'status', { id: 's-pin', session: { header: { cwd: WS } } })
    assertEqual(statusPinned.kind, 'success', statusPinned.text)
    assert(statusPinned.text.includes('注入快照：已 pin 会话 s-pin 的 rev 1'), statusPinned.text)
    assert(statusPinned.text.includes('scope global + workspace + project'), statusPinned.text)

    // External commit: the cached pinned snapshot must stay at rev 1; the
    // overview must not relabel the live current revision as pinned.
    await env.repo.commit((draft) => {
      draft.details.push(primaryDetail('d_later', `Later rule: ${LATER_TOKEN}.`, { sessionId: 'sess-later', seq: 2 }))
      draft.keys.push(activeKey('k_later', `Later rule: ${LATER_TOKEN}.`, ['d_later']))
    }, { reason: 'external:u2', createdBy: 'operator', now: T + 2000 })
    const after = await bridgeGet(env, 'overview', { sessionId: 's-pin' })
    assertEqual(after.json.revision, 2)
    assertEqual(after.json.injection.pinned, true)
    assertEqual(after.json.injection.pinnedRevision, 1, 'pinned revision stays at the cached snapshot revision')
    assertEqual(after.json.injection.revision, 1)
    assertEqual(after.json.injection.currentRevision, 2)
    assertEqual(after.json.injection.newerThanPin, true)
    assertEqual(after.json.injection.text, cached.text, 'pinned text is stable across external commits')

    // A session with no cached snapshot is NOT pinned: the payload is a live
    // preview of the current revision, labelled as such.
    const unpinned = await bridgeGet(env, 'overview', { sessionId: 's-unpinned' })
    assertEqual(unpinned.json.injection.sessionId, 's-unpinned')
    assertEqual(unpinned.json.injection.pinned, false)
    assertEqual(unpinned.json.injection.mode, 'live-preview')
    assertEqual(unpinned.json.injection.pinnedRevision, null)
    assertEqual(unpinned.json.injection.pinRevision, null)
    assertEqual(unpinned.json.injection.sessionSnapshot.available, false)
    assertEqual(unpinned.json.injection.revision, 2)
    assertEqual(unpinned.json.injection.currentRevision, 2)
    assertEqual(env.runtime.getSnapshot('s-unpinned'), null, 'cache-only getSnapshot still returns null for an unpinned session')
    assert(unpinned.json.injection.text.includes(LATER_TOKEN), 'the preview is the live current store text')

    const statusUnpinned = await env.command('memory', 'status', { id: 's-unpinned', session: { header: { cwd: WS } } })
    assertEqual(statusUnpinned.kind, 'success', statusUnpinned.text)
    assert(statusUnpinned.text.includes('注入快照：未 pin · 以当前修订 rev 2 为准'), statusUnpinned.text)
    assert(!statusUnpinned.text.includes('已 pin 会话'), 'unpinned status must not claim a pinned snapshot')
  } finally {
    await env.dispose()
  }
})
