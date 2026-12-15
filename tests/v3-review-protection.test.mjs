/**
 * B3-B regression: E4 protected records & unified acceptance rules, E5 pending
 * review barrier + cursor input retention, E6 feedback cascade.
 *
 * Every scenario drives production entry points: the deterministic dream
 * validator (with production-shaped patches), the real dream runner
 * (`runDreamCycle` → artifacts → `acceptProposal`/`rejectProposal`), the real
 * `feedback()` lifecycle write, the real scheduler gate and the real injection
 * composer. Fake LLM client only (external boundary); temp roots only.
 */
import { test, assert, assertEqual } from './lib/harness.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import {
  makeDetail, makeKey, makeExperience, makeCapability, computeContextKey,
} from '../src/schema/layers.js'
import { validateStore } from '../src/schema/invariants.js'
import { validateDreamPatch, applyValidatedPatch } from '../src/dream/validators.js'
import { PATCH_SCHEMA } from '../src/dream/patch.js'
import { runDreamCycle, acceptProposal, rejectProposal } from '../src/dream/runner.js'
import {
  DreamScheduler, readDreamArtifacts, listPendingReviews, pendingDreamMaterial,
} from '../src/dream/queue.js'
import { feedback } from '../src/lifecycle.js'
import { composeInjectionFromStore } from '../src/retrieval/inject.js'
import { formatReviewArtifact } from '../src/commands.js'

const T = Date.UTC(2026, 11, 14, 4, 0, 0)
const iso = (ms) => new Date(ms).toISOString()

async function tempRepo(overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-b3b-'))
  const config = normalizeConfig({
    memoryDir: dir,
    v3Root: join(dir, 'v3'),
    memoryModelProvider: 'test-provider',
    memoryModelName: 'test-model',
    captureModelProvider: 'test-provider',
    captureModel: 'test-model',
    ...overrides,
  })
  const repo = await openRepository({ config })
  return {
    dir,
    root: config.root,
    config,
    repo,
    dispose: async () => {
      try { repo.close() } catch { /* already closed */ }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

async function seedStore(repo, store, now = T) {
  const current = await repo.currentRevision()
  return repo.commit((draft) => {
    for (const collection of ['details', 'keys', 'experiences', 'capabilities', 'suppressions']) {
      if (Array.isArray(store[collection])) draft[collection].push(...store[collection])
    }
  }, { baseRevision: current, reason: 'test:seed', createdBy: 'operator', now })
}

function patchOf(stage, ops, baseRevision, summary = 'test patch') {
  return { schema: PATCH_SCHEMA, stage, baseRevision, summary, ops }
}

function validate(ctx, { store, revision, patch, userAccept = false }) {
  return validateDreamPatch({
    store, revision, patch, stage: patch.stage, config: ctx.config, now: T + 5000, userAccept,
  })
}

function primaryDetail(id, { content, sessionId, seq = 1, trust = 'standard', kind = 'decision' } = {}) {
  return makeDetail({
    title: id,
    content,
    quote: content,
    kind,
    evidenceGrade: 'primary',
    trust,
    source: { actor: 'user', sessionId, at: iso(T), seq },
  }, { id, revision: 1, now: T })
}

function checkpointDetail(id, { content, sessionId, seq = 1 } = {}) {
  return makeDetail({
    title: id,
    content,
    kind: 'checkpoint',
    evidenceGrade: 'checkpoint',
    source: { actor: 'operator', sessionId, at: iso(T), seq },
  }, { id, revision: 1, now: T })
}

function activeKey(id, statement, derivedFrom, extra = {}) {
  return makeKey({
    title: id, statement, kind: 'fact', status: 'active', derivedFrom,
    scope: { level: 'global' }, tags: [], importance: 3, ...extra,
  }, { id, revision: 1, now: T })
}

function activeExperience(id, derivedFrom, insight, extra = {}) {
  return makeExperience({
    title: id, status: 'active',
    situation: 'When working on the service',
    insight,
    outcome: 'It worked',
    limits: 'This repository only',
    action: 'Follow the documented steps',
    context: { scopeKey: 'global', family: `family-${id}` },
    derivedFrom,
    scope: { level: 'global' },
    tags: [],
    ...extra,
  }, { id, revision: 1, now: T })
}

function activeCapability(id, derivedFrom, principle, extra = {}) {
  return makeCapability({
    title: id, status: 'active', principle, trigger: 'When deploying', guardrails: ['Never skip checks'],
    limits: 'Local only', procedure: ['Check'], validations: [], derivedFrom,
    scope: { level: 'global' }, tags: [], ...extra,
  }, { id, revision: 1, now: T })
}

/** Fake model client: one handler per stage; records calls. */
function fakeClient(handlers = {}) {
  const calls = []
  const client = {
    async complete(options) {
      calls.push({ stage: options.stage })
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
  return { client, calls }
}

function fakeScheduler(repo, config, clock, runCycleImpl = null) {
  const calls = []
  const runCycle = async (args) => {
    calls.push(args)
    if (runCycleImpl !== null) return runCycleImpl(args)
    return { ok: true, status: 'completed', trigger: args.trigger, stages: [], appliedRevisions: [], pending: [] }
  }
  const scheduler = new DreamScheduler({ repo, config, runCycle, now: () => clock.t, timers: false })
  return { scheduler, calls }
}

// ===========================================================================
// E4 — protected records and unified acceptance rules
// ===========================================================================

test('B3-B E4: create_key cannot set pin — model op rejected per-op, operator pin semantics kept', async () => {
  const ctx = await tempRepo()
  try {
    const dA = primaryDetail('d_pa', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    await seedStore(ctx.repo, { details: [dA] })
    const current = await ctx.repo.readCurrent()

    const res = validate(ctx, {
      store: current.store,
      revision: current.revision,
      patch: patchOf('integrate', [{
        op: 'create_key', tmpId: 'n1', statement: 'Office deployment uses port 4100.', kind: 'fact',
        derivedFrom: ['d_pa'], pin: true,
      }], current.revision),
    })
    assert(res.ok, `the offending op must not fail the whole patch: ${JSON.stringify(res.errors)}`)
    assertEqual(res.ops[0].decision, 'reject')
    assert(res.ops[0].reasons.includes('pin-not-writable'), JSON.stringify(res.ops[0].reasons))
    assertEqual(res.created.keys.length, 0, 'no pinned key is created')
    assertEqual(res.appliedStore.keys.length, 0)
    assertEqual(res.acceptOnlyStore.keys.length, 0)
    assert(res.warnings.some((warning) => warning.code === 'pin-not-writable'), 'the rejection is audited as a warning')

    // The real runner treats it as a normal (rejected-op) stage, not a failure.
    const { client } = fakeClient({
      async integrate() {
        const { revision } = await ctx.repo.readCurrent()
        return JSON.stringify(patchOf('integrate', [{
          op: 'create_key', tmpId: 'n1', statement: 'Office deployment uses port 4100.', kind: 'fact',
          derivedFrom: ['d_pa'], pin: true,
        }], revision))
      },
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => T + 1000 })
    assertEqual(run.ok, true, JSON.stringify(run.stages))
    assertEqual(run.stages[0].status, 'applied')
    const after = await ctx.repo.readCurrent()
    assertEqual(after.store.keys.length, 0, 'a model patch can never create a pinned key')
    const artifacts = await readDreamArtifacts(ctx.root, run.stages[0].dreamId)
    assertEqual(artifacts.review.rejectedOpIndexes, [0])

    // pin remains available to the operator/fixture path and still protects.
    const pinned = makeKey({
      title: 'pinned', statement: 'Office deployment uses port 4100.', kind: 'fact', status: 'active',
      derivedFrom: ['d_pa'], scope: { level: 'global' }, tags: [], importance: 5, pin: true,
    }, { id: 'k_pinned', revision: 2, now: T + 2000 })
    await seedStore(ctx.repo, { keys: [pinned] }, T + 2000)
    const withPin = await ctx.repo.readCurrent()
    const upd = validate(ctx, {
      store: withPin.store,
      revision: withPin.revision,
      patch: patchOf('integrate', [{ op: 'update_key', id: 'k_pinned', statement: 'Office deployment uses port 4200.' }], withPin.revision),
    })
    assertEqual(upd.ops[0].decision, 'review')
    assert(upd.ops[0].reasons.includes('protected-update'), JSON.stringify(upd.ops[0].reasons))
  } finally {
    await ctx.dispose()
  }
})

test('B3-B E4: protected (pin/userAccepted/trusted) records only change content through an explicit review', async () => {
  const ctx = await tempRepo()
  try {
    const dA = primaryDetail('d_pa', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    const dB = primaryDetail('d_pb', { content: 'Build runs pnpm install before testing.', sessionId: 'sess-b' })
    const pinKey = activeKey('k_pin', 'Office deployment uses port 4100.', ['d_pa'], { pin: true })
    const acceptedKey = activeKey('k_acc', 'Build runs pnpm install before testing.', ['d_pb'], { userAccepted: true })
    const trustedKey = activeKey('k_trusted', 'Office deployment uses port 4100.', ['d_pa'], { trust: 'trusted' })
    await seedStore(ctx.repo, { details: [dA, dB], keys: [pinKey, acceptedKey, trustedKey] })
    let current = await ctx.repo.readCurrent()
    assertEqual(validateStore(current.store, { config: ctx.config }).ok, true)

    const newStatements = {
      k_pin: 'Office deployment uses port 4200.',
      k_acc: 'Build runs pnpm install after testing.',
      k_trusted: 'Office deployment uses port 4200.',
    }
    const contentUpdate = (id) => patchOf('integrate', [
      { op: 'update_key', id, statement: newStatements[id] },
    ], current.revision)

    // Semantic content changes on every protected kind -> review, never auto.
    for (const id of ['k_pin', 'k_acc', 'k_trusted']) {
      const res = validate(ctx, { store: current.store, revision: current.revision, patch: contentUpdate(id) })
      assertEqual(res.ops[0].decision, 'review', `${id}: protected content update must be review`)
      assert(res.ops[0].reasons.includes('protected-update'), `${id}: ${JSON.stringify(res.ops[0].reasons)}`)
      assertEqual(res.ops[0].protectedTarget, true)
      assertEqual(res.acceptOnlyStore.keys.find((key) => key.id === id).statement, current.store.keys.find((key) => key.id === id).statement, `${id}: nothing changes without acceptance`)
    }

    // Non-semantic metadata and no-op writes are not forced through review.
    const tags = validate(ctx, { store: current.store, revision: current.revision, patch: patchOf('integrate', [
      { op: 'update_key', id: 'k_pin', tags: ['deploy'], importance: 5 },
    ], current.revision) })
    assertEqual(tags.ops[0].decision, 'accept')
    assertEqual(tags.appliedStore.keys.find((key) => key.id === 'k_pin').importance, 5)

    const noop = validate(ctx, { store: current.store, revision: current.revision, patch: patchOf('integrate', [
      { op: 'update_key', id: 'k_pin', statement: 'Office deployment uses port 4100.' },
    ], current.revision) })
    assertEqual(noop.ops[0].decision, 'accept')

    // Explicit user acceptance accepts the review and persists the acceptance.
    const accepted = validate(ctx, { store: current.store, revision: current.revision, patch: contentUpdate('k_pin'), userAccept: true })
    assertEqual(accepted.ops[0].decision, 'accept')
    const acceptedKeyAfter = accepted.appliedStore.keys.find((key) => key.id === 'k_pin')
    assertEqual(acceptedKeyAfter.statement, 'Office deployment uses port 4200.')
    assertEqual(acceptedKeyAfter.userAccepted, true)
    assertEqual(acceptedKeyAfter.acceptedBy, 'operator')
    assert(typeof acceptedKeyAfter.acceptedAt === 'string' && acceptedKeyAfter.acceptedAt.length > 0)
    assertEqual(validateStore(accepted.appliedStore, { config: ctx.config }).ok, true)
    assertEqual(applyValidatedPatch(current.store, accepted).store.keys.find((key) => key.id === 'k_pin').statement, 'Office deployment uses port 4200.')

    // The same rule protects L3/L4 content.
    const dB2 = primaryDetail('d_pb2', { content: 'Build runs pnpm install before testing, always.', sessionId: 'sess-b2' })
    const key2 = activeKey('k_b2', 'Build runs pnpm install before testing, always.', ['d_pb2'])
    const exp = activeExperience('e_prot', ['k_acc', 'k_b2'], 'pnpm keeps builds reproducible', { pin: true })
    const cap = activeCapability('c_prot', ['e_prot'], 'Always install with pnpm before testing.', { userAccepted: true })
    await seedStore(ctx.repo, { details: [dB2], keys: [key2], experiences: [exp], capabilities: [cap] }, T + 3000)
    current = await ctx.repo.readCurrent()
    assertEqual(validateStore(current.store, { config: ctx.config }).ok, true, JSON.stringify(validateStore(current.store, { config: ctx.config }).errors))

    const expUpdate = validate(ctx, { store: current.store, revision: current.revision, patch: patchOf('distill', [
      { op: 'update_experience', id: 'e_prot', insight: 'pnpm keeps the builds reproducible and fast' },
    ], current.revision) })
    assertEqual(expUpdate.ops[0].decision, 'review')
    assert(expUpdate.ops[0].reasons.includes('protected-update'), JSON.stringify(expUpdate.ops[0].reasons))
    assertEqual(expUpdate.ops[0].protectedTarget, true)
    const expAccepted = validate(ctx, { store: current.store, revision: current.revision, patch: patchOf('distill', [
      { op: 'update_experience', id: 'e_prot', insight: 'pnpm keeps the builds reproducible and fast' },
    ], current.revision), userAccept: true })
    assertEqual(expAccepted.ops[0].decision, 'accept')
    const expAfter = expAccepted.appliedStore.experiences.find((record) => record.id === 'e_prot')
    assertEqual(expAfter.userAccepted, true)
    assertEqual(expAfter.acceptedBy, 'operator')

    const capUpdate = validate(ctx, { store: current.store, revision: current.revision, patch: patchOf('generalize', [
      { op: 'update_capability', id: 'c_prot', principle: 'Always install with pnpm before every test run.' },
    ], current.revision) })
    assertEqual(capUpdate.ops[0].decision, 'review')
    assert(capUpdate.ops[0].reasons.includes('protected-update'), JSON.stringify(capUpdate.ops[0].reasons))
    const capAccepted = validate(ctx, { store: current.store, revision: current.revision, patch: patchOf('generalize', [
      { op: 'update_capability', id: 'c_prot', principle: 'Always install with pnpm before every test run.' },
    ], current.revision), userAccept: true })
    assertEqual(capAccepted.ops[0].decision, 'accept')
    assertEqual(capAccepted.appliedStore.capabilities.find((record) => record.id === 'c_prot').userAccepted, true)
  } finally {
    await ctx.dispose()
  }
})

test('B3-B E4: accepting an L3 in review persists userAccepted and later protects it from auto updates', async () => {
  const ctx = await tempRepo({ autoMode: 'conservative' })
  try {
    const dA = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    const dB = primaryDetail('d_b', { content: 'Build runs pnpm install before testing.', sessionId: 'sess-b' })
    const kA = activeKey('k_a', 'Office deployment uses port 4100.', ['d_a'])
    const kB = activeKey('k_b', 'Build runs pnpm install before testing.', ['d_b'])
    await seedStore(ctx.repo, { details: [dA, dB], keys: [kA, kB] })

    const { client } = fakeClient({
      async distill() {
        const { revision } = await ctx.repo.readCurrent()
        return JSON.stringify(patchOf('distill', [{
          op: 'create_experience', tmpId: 'ce1', title: 'deployment and build choices',
          situation: 'When deploying the local service', insight: 'Use the documented deployment port and install with pnpm.',
          outcome: 'Both choices were adopted.', action: 'Document the port, install with pnpm.',
          limits: 'This repository only.', derivedFrom: ['k_a', 'k_b'],
        }], revision))
      },
    })
    // conservative: every validator-accepted op becomes a pending review.
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['distill'], now: () => T + 1000 })
    assertEqual(run.stages[0].status, 'awaiting_review')
    const dreamId = run.stages[0].dreamId
    const accepted = await acceptProposal({ repo: ctx.repo, dreamId, now: () => T + 2000 })
    assertEqual(accepted.ok, true, JSON.stringify(accepted))
    assertEqual(accepted.status, 'accepted')

    let current = await ctx.repo.readCurrent()
    const created = current.store.experiences[0]
    assertEqual(created.status, 'active')
    assertEqual(created.userAccepted, true, 'an accepted L3 carries userAccepted')
    assertEqual(created.acceptedBy, 'operator')
    assert(typeof created.acceptedAt === 'string' && created.acceptedAt.length > 0)
    assertEqual(validateStore(current.store, { config: ctx.config }).ok, true)

    // A later dream pass that rewrites the accepted L3 must go to review.
    const upd = validate(ctx, {
      store: current.store,
      revision: current.revision,
      patch: patchOf('distill', [{ op: 'update_experience', id: created.id, insight: 'Use the documented deployment port and install with pnpm, always.' }], current.revision),
    })
    assertEqual(upd.ops[0].decision, 'review')
    assert(upd.ops[0].reasons.includes('protected-update'), JSON.stringify(upd.ops[0].reasons))

    // The accepted L3 is also protected from automatic demotion (transition).
    const demote = validate(ctx, {
      store: current.store,
      revision: current.revision,
      patch: patchOf('maintain', [{ op: 'transition_experience', id: created.id, to: 'expired', reason: 'looks stale' }], current.revision),
    })
    assertEqual(demote.ops[0].decision, 'review')
    assert(demote.ops[0].reasons.includes('protected-demotion'), JSON.stringify(demote.ops[0].reasons))
    assertEqual(demote.acceptOnlyStore.experiences[0].status, 'active', 'nothing is committed without explicit acceptance')
  } finally {
    await ctx.dispose()
  }
})

test('B3-B E4: low-confidence L3 never becomes a dead-end review (real flow, no nothing-acceptable)', async () => {
  const ctx = await tempRepo()
  try {
    // Two facts from ONE session: enough keys but only one primary source family.
    const d1 = primaryDetail('d_s1', { content: 'Office deployment uses port 4100.', sessionId: 'sess-same' })
    const d2 = primaryDetail('d_s2', { content: 'Build runs pnpm install before testing.', sessionId: 'sess-same' })
    await seedStore(ctx.repo, { details: [d1, d2] })

    const { client, calls } = fakeClient({
      async integrate() {
        const { store, revision } = await ctx.repo.readCurrent()
        const ops = store.details
          .filter((detail) => !store.keys.some((key) => key.derivedFrom?.includes(detail.id)))
          .map((detail, index) => ({
            op: 'create_key', tmpId: `k${index}`, statement: detail.content, kind: 'fact', derivedFrom: [detail.id],
          }))
        return JSON.stringify(patchOf('integrate', ops, revision))
      },
      async distill() {
        const { store, revision } = await ctx.repo.readCurrent()
        const keys = store.keys.filter((key) => key.status === 'active')
        return JSON.stringify(patchOf('distill', [{
          op: 'create_experience', tmpId: 'ce1', title: 'single-session candidate',
          situation: 'When deploying the service', insight: 'Use the documented port and install with pnpm.',
          outcome: 'Both choices were adopted.', action: 'Document the port.', limits: 'This repository only.',
          derivedFrom: keys.map((key) => key.id),
        }], revision))
      },
    })

    const integrate = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => T + 1000 })
    assertEqual(integrate.stages[0].status, 'applied')
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['distill'], now: () => T + 2000 })
    assertEqual(run.ok, true)
    assertEqual(run.stages[0].status, 'applied', 'a low-confidence L3 is stored as a candidate, not queued')
    assertEqual(run.pending.length, 0)
    assertEqual(listPendingReviews(ctx.root).length, 0, 'no dead-end pending review is created')

    const current = await ctx.repo.readCurrent()
    const candidate = current.store.experiences[0]
    assertEqual(candidate.status, 'candidate')
    assertEqual(candidate.candidateReason, 'insufficient-evidence')
    assertEqual(validateStore(current.store, { config: ctx.config }).ok, true)

    // The low-confidence candidate is nil for injection (inert), as before.
    const injection = composeInjectionFromStore(current.store, { revision: current.revision, config: ctx.config, scopeCtx: {} })
    assert(!injection.text.includes('single-session candidate'), 'a candidate L3 is never injected')

    // acceptProposal has an explicit, non-generic answer: there is nothing to accept.
    const artifacts = await readDreamArtifacts(ctx.root, run.stages[0].dreamId)
    assertEqual(artifacts.review.status, 'applied')
    const accept = await acceptProposal({ repo: ctx.repo, dreamId: run.stages[0].dreamId, now: () => T + 3000 })
    assertEqual(accept.ok, false)
    assertEqual(accept.status, 'error')
    assert(!JSON.stringify(accept.errors).includes('nothing-acceptable'), `dead-end error came back: ${JSON.stringify(accept.errors)}`)
    assert(JSON.stringify(accept.errors).includes('review-not-pending'), JSON.stringify(accept.errors))
    assertEqual(calls.filter((call) => call.stage === 'distill').length, 1)

    // Breakdown/deeper evidence can still promote an equivalent experience later;
    // this candidate itself stays a candidate (never user-activated).
    const userAccept = await acceptProposal({ repo: ctx.repo, dreamId: run.stages[0].dreamId, opIndexes: [0], now: () => T + 4000 })
    assertEqual(userAccept.ok, false)
  } finally {
    await ctx.dispose()
  }
})

test('B3-B E4: an un-acceptable review reports per-op reasons, does not block auto dreams forever, and can be rejected', async () => {
  const ctx = await tempRepo({ autoDream: true, idleMinutes: 10, cooldownMinutes: 0, maxCyclesPerDay: 4 })
  const clock = { t: T }
  try {
    const dA = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    const kA = activeKey('k_a', 'Office deployment uses port 4100.', ['d_a'])
    await seedStore(ctx.repo, { details: [dA], keys: [kA] })

    const { client } = fakeClient({
      async maintain() {
        const { revision } = await ctx.repo.readCurrent()
        return JSON.stringify(patchOf('maintain', [{
          op: 'flag_review', id: 'k_a', layer: 'key', reason: 'The port may have changed; a human should look.',
        }], revision))
      },
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['maintain'], now: () => clock.t })
    assertEqual(run.stages[0].status, 'awaiting_review')
    const dreamId = run.stages[0].dreamId
    const pending = listPendingReviews(ctx.root)
    assertEqual(pending.length, 1)
    assertEqual(pending[0].acceptableOpIndexes, [], 'flag_review can never be accepted')
    assertEqual(pending[0].notAcceptableOpIndexes, [0])

    const accept = await acceptProposal({ repo: ctx.repo, dreamId, now: () => clock.t + 10 })
    assertEqual(accept.ok, false)
    assertEqual(accept.status, 'error')
    const error = accept.errors[0]
    assertEqual(typeof error, 'object')
    assertEqual(error.code, 'unacceptable-op-indexes')
    assert(error.message.includes('不可接受') || error.message.includes('unacceptable'), error.message)
    assertEqual(accept.unacceptableOpIndexes, [0])
    assert(!JSON.stringify(accept.errors).includes('nothing-acceptable'))

    // The review artifact now says "nothing acceptable" and the auto gate does
    // not treat this review as actionable (no permanent auto-dream block).
    const refreshed = await readDreamArtifacts(ctx.root, dreamId)
    assertEqual(refreshed.review.acceptableOpIndexes, [])
    const { scheduler, calls } = fakeScheduler(ctx.repo, ctx.config, clock)
    const status = await scheduler.status(clock.t + 1000)
    assertEqual(status.actionablePending, 0)
    assert(status.reason !== 'pending-review', `an un-acceptable review must not gate auto dreams: ${status.reason}`)
    const tick = await scheduler.tick(clock.t + 600_000)
    assertEqual(tick.reason !== 'pending-review', true)
    assertEqual(calls.length, 1, 'the idle cycle is not blocked by an un-acceptable review')

    // The legal next action exists: reject/close it.
    const rejected = await rejectProposal({ repo: ctx.repo, dreamId, reason: 'flag only', now: () => clock.t + 20 })
    assertEqual(rejected.ok, true)
    assertEqual(rejected.status, 'rejected')
    assertEqual(listPendingReviews(ctx.root).length, 0)
  } finally {
    await ctx.dispose()
  }
})

// ===========================================================================
// E5 — pending review barrier + cursor input retention
// ===========================================================================

/** Integrate handler: one auto key (primary) + one pending key (checkpoint). */
function mixedIntegrateHandler(repo) {
  return async function integrate() {
    const { store, revision } = await repo.readCurrent()
    const dPrimary = store.details.find((detail) => detail.id === 'd_primary')
    const dCheckpoint = store.details.find((detail) => detail.id === 'd_checkpoint')
    const ops = []
    if (dPrimary && !store.keys.some((key) => key.derivedFrom?.includes(dPrimary.id))) {
      ops.push({
        op: 'create_key', tmpId: 'ck1', statement: 'The v3 coordination plane uses SQLite.', kind: 'fact',
        title: 'coordination uses SQLite', subjectKey: 'coordination-store', derivedFrom: [dPrimary.id],
      })
    }
    if (dCheckpoint && !store.keys.some((key) => key.derivedFrom?.includes(dCheckpoint.id))) {
      ops.push({
        op: 'create_key', tmpId: 'ck2', statement: 'Plugin dependencies use pnpm.', kind: 'preference',
        title: 'prefer pnpm', subjectKey: 'package-manager', derivedFrom: [dCheckpoint.id],
      })
    }
    return JSON.stringify(patchOf('integrate', ops, revision, 'one auto key + one checkpoint-only key'))
  }
}

const mixedDistillHandler = (repo) => async function distill() {
  const { store, revision } = await repo.readCurrent()
  const keys = store.keys.filter((key) => key.status === 'active')
  if (keys.length < 2) return JSON.stringify(patchOf('distill', [], revision, 'not enough keys'))
  return JSON.stringify(patchOf('distill', [{
    op: 'create_experience', tmpId: 'ce1', title: 'v3 storage and package choices',
    situation: 'Designing the v3 memory store', insight: 'SQLite gives transactional writes; pnpm keeps dependencies reproducible.',
    outcome: 'Both choices were adopted.', action: 'Use SQLite and pnpm.', limits: 'This repository only.',
    derivedFrom: keys.map((key) => key.id),
  }], revision))
}

async function seedMixed(ctx) {
  const primary = primaryDetail('d_primary', { content: 'The v3 coordination plane uses SQLite.', sessionId: 'sess-a' })
  const other = primaryDetail('d_other', { content: 'Unrelated later detail about logging.', sessionId: 'sess-b' })
  const checkpoint = checkpointDetail('d_checkpoint', { content: 'Plugin dependencies use pnpm for reproducible installs.', sessionId: 'sess-cp' })
  await seedStore(ctx.repo, { details: [primary, other, checkpoint] })
  return { primary, other, checkpoint }
}

test('B3-B E5: a pending stage is a cycle barrier in balanced mode (no stale review, input retained)', async () => {
  const ctx = await tempRepo({ autoMode: 'balanced' })
  try {
    const { primary, other, checkpoint } = await seedMixed(ctx)
    const { client, calls } = fakeClient({
      integrate: mixedIntegrateHandler(ctx.repo),
      distill: mixedDistillHandler(ctx.repo),
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, now: () => T + 1000 })
    assertEqual(run.ok, true)
    assertEqual(run.stages.map((stage) => `${stage.stage}:${stage.status}`), ['integrate:awaiting_review'], 'balanced stops at the pending stage')
    assertEqual(calls.map((call) => call.stage), ['integrate'], 'no downstream model call / commit in the same cycle')
    const current = await ctx.repo.readCurrent()
    assertEqual(run.revision, current.revision, 'cycle revision is the post-stage commit')

    const dreamId = run.stages[0].dreamId
    const artifacts = await readDreamArtifacts(ctx.root, dreamId)
    assertEqual(artifacts.review.baseRevision, current.revision, 'pending review is based on the CURRENT revision')
    assertEqual(artifacts.review.inputIds, [checkpoint.id], 'the pending op input is recorded')
    assertEqual(artifacts.review.opInputs['1'], [checkpoint.id])
    assertEqual(artifacts.review.acceptableOpIndexes, [1], 'a checkpoint-only key can be user-accepted')
    assertEqual(artifacts.review.notAcceptableOpIndexes, [])

    const cursor = ctx.repo.coordination.getDreamCursor()
    assert(cursor.processedDetailIds.includes(primary.id), 'auto-applied op input advances')
    assert(cursor.processedDetailIds.includes(other.id), 'unreferenced input advances')
    assert(!cursor.processedDetailIds.includes(checkpoint.id), 'pending op input stays unprocessed')

    // Even though material still exists, the pending review gates auto dreams.
    const { scheduler } = fakeScheduler(ctx.repo, { ...ctx.config, autoDream: true, idleMinutes: 10, cooldownMinutes: 0 }, { t: T + 1000 })
    const status = await scheduler.status(T + 2_000_000)
    assertEqual(status.actionablePending, 1)
    assertEqual(status.reason, 'pending-review')
    assertEqual(status.unprocessed.details, 0, 'the held detail is excluded from the material count')
    const material = pendingDreamMaterial({
      store: current.store, cursor, config: ctx.config, excludeInputIds: artifacts.review.inputIds,
    })
    assertEqual(material.detailIds, [], 'the held input is not reported as fresh L1 material')

    // Accepting works without being stale and consumes only the accepted input.
    const accept = await acceptProposal({ repo: ctx.repo, dreamId, now: () => T + 2000 })
    assertEqual(accept.ok, true, JSON.stringify(accept))
    assertEqual(accept.status, 'accepted')
    const afterAccept = await ctx.repo.readCurrent()
    assertEqual(afterAccept.revision, accept.revision)
    const cursorAfter = ctx.repo.coordination.getDreamCursor()
    assert(cursorAfter.processedDetailIds.includes(checkpoint.id), 'accepted op input is marked processed')
    assertEqual(listPendingReviews(ctx.root).length, 0)
    assert(afterAccept.store.keys.some((key) => key.status === 'active' && key.derivedFrom.includes(checkpoint.id)), 'the accepted checkpoint key is active')

    // The next cycle can continue downstream (distill) without re-proposing.
    const second = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, now: () => T + 3000 })
    assertEqual(second.stages.find((stage) => stage.stage === 'integrate').status, 'skipped', 'no input is re-proposed after accept')
    assertEqual(second.stages.find((stage) => stage.stage === 'distill').status, 'applied')
    assertEqual(calls.filter((call) => call.stage === 'integrate').length, 1)
  } finally {
    await ctx.dispose()
  }
})

test('B3-B E5: rejecting a current review consumes its inputs; a stale reject keeps them retryable', async () => {
  // --- current review: explicit rejection consumes its inputs --------------
  const ctx = await tempRepo({ autoMode: 'balanced' })
  try {
    await seedMixed(ctx)
    const { client } = fakeClient({ integrate: mixedIntegrateHandler(ctx.repo) })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, now: () => T + 1000 })
    const dreamId = run.stages[0].dreamId
    const review = (await readDreamArtifacts(ctx.root, dreamId)).review
    const checkpointId = review.inputIds[0]
    const rejected = await rejectProposal({ repo: ctx.repo, dreamId, reason: 'not wanted', now: () => T + 2000 })
    assertEqual(rejected.ok, true)
    assertEqual(rejected.stale, false)
    const cursorAfterReject = ctx.repo.coordination.getDreamCursor()
    assert(cursorAfterReject.processedDetailIds.includes(checkpointId), 'explicit rejection of a current review consumes its input')
  } finally {
    await ctx.dispose()
  }

  // --- stale review: accept is refused, reject retains the input -----------
  const staleCtx = await tempRepo({ autoMode: 'balanced' })
  try {
    await seedMixed(staleCtx)
    const { client } = fakeClient({ integrate: mixedIntegrateHandler(staleCtx.repo) })
    const run = await runDreamCycle({ repo: staleCtx.repo, config: staleCtx.config, client, now: () => T + 1000 })
    assertEqual(run.stages[0].status, 'awaiting_review')
    const staleId = run.stages[0].dreamId
    const staleReview = (await readDreamArtifacts(staleCtx.root, staleId)).review
    const staleInputs = [...staleReview.inputIds]
    assert(staleInputs.length > 0)

    // External write makes it stale.
    const extra = primaryDetail('d_extra', { content: 'Another external detail about the port.', sessionId: 'sess-extra' })
    await seedStore(staleCtx.repo, { details: [extra] }, T + 2000)

    const staleAccept = await acceptProposal({ repo: staleCtx.repo, dreamId: staleId, now: () => T + 3000 })
    assertEqual(staleAccept.ok, false)
    assertEqual(staleAccept.status, 'stale')

    const staleReject = await rejectProposal({ repo: staleCtx.repo, dreamId: staleId, reason: 'stale, re-propose', now: () => T + 3001 })
    assertEqual(staleReject.ok, true)
    assertEqual(staleReject.stale, true)
    assertEqual(staleReject.inputsRetained, true)
    const cursorAfterStaleReject = staleCtx.repo.coordination.getDreamCursor()
    for (const id of staleInputs) {
      assert(!cursorAfterStaleReject.processedDetailIds.includes(id), `stale reject must not consume ${id}`)
    }
    assertEqual(listPendingReviews(staleCtx.root).length, 0, 'the stale review is closed')

    // The next cycle re-proposes the retained input instead of losing it.
    const retry = await runDreamCycle({ repo: staleCtx.repo, config: staleCtx.config, client, now: () => T + 4000 })
    assertEqual(retry.stages[0].stage, 'integrate')
    assertEqual(retry.stages[0].status, 'awaiting_review', 'retained inputs are proposed again against the new store')
    const retried = (await readDreamArtifacts(staleCtx.root, retry.stages[0].dreamId)).review
    assert(retried.inputIds.includes(staleInputs[0]), 'the retried review cites the retained checkpoint input again')
  } finally {
    await staleCtx.dispose()
  }
})

test('B3-B E5: partial accept marks only the accepted inputs and leaves the rest pending/blocking', async () => {
  const ctx = await tempRepo({ autoMode: 'balanced' })
  try {
    const d1 = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    const cp1 = checkpointDetail('d_cp1', { content: 'Plugin dependencies use pnpm for reproducible installs.', sessionId: 'sess-cp1' })
    const cp2 = checkpointDetail('d_cp2', { content: 'Backups run every night from the vault.', sessionId: 'sess-cp2' })
    await seedStore(ctx.repo, { details: [d1, cp1, cp2] })
    const { client } = fakeClient({
      async integrate() {
        const { store, revision } = await ctx.repo.readCurrent()
        const ops = [
          { op: 'create_key', tmpId: 'a', statement: 'Office deployment uses port 4100.', kind: 'fact', derivedFrom: ['d_a'] },
          { op: 'create_key', tmpId: 'b', statement: 'Plugin dependencies use pnpm for reproducible installs.', kind: 'preference', derivedFrom: ['d_cp1'] },
          { op: 'create_key', tmpId: 'c', statement: 'Backups run every night from the vault.', kind: 'state', derivedFrom: ['d_cp2'] },
        ].filter((op) => !store.keys.some((key) => key.derivedFrom?.includes(op.derivedFrom[0])))
        return JSON.stringify(patchOf('integrate', ops, revision))
      },
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, now: () => T + 1000 })
    assertEqual(run.stages[0].status, 'awaiting_review')
    const dreamId = run.stages[0].dreamId
    const review = (await readDreamArtifacts(ctx.root, dreamId)).review
    assertEqual(review.pendingOpIndexes.length, 2, 'two checkpoint-only keys await review')

    const partial = await acceptProposal({ repo: ctx.repo, dreamId, opIndexes: [review.pendingOpIndexes[0]], now: () => T + 2000 })
    assertEqual(partial.ok, true, JSON.stringify(partial))
    assertEqual(partial.status, 'partial')
    assertEqual(partial.appliedOpIndexes, [review.pendingOpIndexes[0]])
    let cursor = ctx.repo.coordination.getDreamCursor()
    const acceptedInput = review.opInputs[String(review.pendingOpIndexes[0])][0]
    const remainingInput = review.opInputs[String(review.pendingOpIndexes[1])][0]
    assert(cursor.processedDetailIds.includes(acceptedInput), 'accepted input is processed')
    assert(!cursor.processedDetailIds.includes(remainingInput), 'remaining pending input stays unprocessed')
    const remainingReview = (await readDreamArtifacts(ctx.root, dreamId)).review
    assertEqual(remainingReview.status, 'partial')
    assertEqual(remainingReview.acceptableOpIndexes.length, 1, 'the remaining op is still acceptable')

    // Auto dreams stay blocked while a partial review is still actionable.
    const { scheduler } = fakeScheduler(ctx.repo, { ...ctx.config, autoDream: true, idleMinutes: 10, cooldownMinutes: 0 }, { t: T + 3000 })
    assertEqual((await scheduler.status(T + 2_000_000)).reason, 'pending-review')

    const rest = await acceptProposal({ repo: ctx.repo, dreamId, now: () => T + 4000 })
    assertEqual(rest.ok, true, JSON.stringify(rest))
    cursor = ctx.repo.coordination.getDreamCursor()
    assert(cursor.processedDetailIds.includes(remainingInput), 'accepting the rest consumes the remaining input')
    assertEqual(listPendingReviews(ctx.root).length, 0)
  } finally {
    await ctx.dispose()
  }
})

test('B3-B E5: an unresolved (even stale) pending review blocks auto dreams before the material gate', async () => {
  const ctx = await tempRepo({ autoDream: true, idleMinutes: 10, cooldownMinutes: 0, maxCyclesPerDay: 4 })
  const clock = { t: T + 1000 }
  try {
    await seedMixed(ctx)
    const { client } = fakeClient({ integrate: mixedIntegrateHandler(ctx.repo) })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, now: () => clock.t })
    assertEqual(run.stages[0].status, 'awaiting_review')
    const dreamId = run.stages[0].dreamId

    const { scheduler, calls } = fakeScheduler(ctx.repo, ctx.config, clock)
    let status = await scheduler.status(clock.t + 1_000_000)
    assertEqual(status.reason, 'pending-review')
    assertEqual(status.actionablePending, 1)
    // no new input would otherwise be reported (`no-new-input`) — pending wins.
    assertEqual(status.unprocessed.counts ? false : true, true)

    // Make the review stale via an external write: it must still gate auto dreams.
    const late = primaryDetail('d_late', { content: 'A late external detail about the port.', sessionId: 'sess-late' })
    await seedStore(ctx.repo, { details: [late] }, T + 2000)
    status = await scheduler.status(T + 2_000_000)
    assertEqual(status.reason, 'pending-review', 'stale reviews do not get silently orphaned')

    // Reject the stale review: inputs stay retryable and auto dreams may run again.
    const rejected = await rejectProposal({ repo: ctx.repo, dreamId, reason: 'stale', now: () => T + 3000 })
    assertEqual(rejected.stale, true)
    const tick = await scheduler.tick(T + 3_000_000)
    assertEqual(tick.reason !== 'pending-review', true, `after resolving the review auto dreams may run: ${tick.reason}`)
    assertEqual(calls.length, 1)
  } finally {
    await ctx.dispose()
  }
})

// ===========================================================================
// E6 — feedback cascade
// ===========================================================================

async function seedCascadeStore(ctx) {
  // Two independent evidence chains: A (sess-a/sess-b) and a sibling C
  // (sess-c/sess-d). A has an L3 and a dependent L4; the sibling chain must
  // survive feedback on A untouched.
  const dA = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
  const dB = primaryDetail('d_b', { content: 'Build runs pnpm install before testing.', sessionId: 'sess-b' })
  const dC = primaryDetail('d_c', { content: 'Nightly backups run from the vault.', sessionId: 'sess-c' })
  const dD = primaryDetail('d_d', { content: 'The logging directory is /var/log/dsm.', sessionId: 'sess-d' })
  const kA = activeKey('k_a', 'Office deployment uses port 4100.', ['d_a'])
  const kB = activeKey('k_b', 'Build runs pnpm install before testing.', ['d_b'])
  const kC = activeKey('k_c', 'Nightly backups run from the vault.', ['d_c'])
  const kD = activeKey('k_d', 'The logging directory is /var/log/dsm.', ['d_d'])
  const eA = activeExperience('e_a', ['k_a', 'k_b'], 'Deploy with the documented port and pnpm installs.')
  const eSibling = activeExperience('e_sibling', ['k_c', 'k_d'], 'Keep nightly backups and a documented log directory.')
  const cA = activeCapability('c_a', ['e_a'], 'Always document the deployment port before shipping.', { userAccepted: true })
  const cSibling = activeCapability('c_sibling', ['e_sibling'], 'Always keep backups and log directories documented.', { userAccepted: true })
  await seedStore(ctx.repo, { details: [dA, dB, dC, dD], keys: [kA, kB, kC, kD], experiences: [eA, eSibling], capabilities: [cA, cSibling] })
  const current = await ctx.repo.readCurrent()
  assertEqual(validateStore(current.store, { config: ctx.config }).ok, true, JSON.stringify(validateStore(current.store, { config: ctx.config }).errors))
  return { dA, dB, dC, dD, kA, kB, kC, kD, eA, eSibling, cA, cSibling, revision: current.revision }
}

test('B3-B E6: key feedback demotes dependent L3 and transitive L4 to contested (not injected, not counted)', async () => {
  const ctx = await tempRepo()
  try {
    const seed = await seedCascadeStore(ctx)
    const result = await feedback(ctx.repo, {
      objectId: seed.kA.id, result: 'useless', note: 'The port changed after the service rewrite.', now: T + 1000,
    })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.newStatus, 'contested')
    assertEqual(result.cascaded.sort(), [seed.eA.id, seed.cA.id].sort(), 'the derived L3 and the transitive L4 are cascaded')

    const store = (await ctx.repo.readCurrent()).store
    assertEqual(store.keys.find((key) => key.id === seed.kA.id).status, 'contested')
    const eA = store.experiences.find((record) => record.id === seed.eA.id)
    assertEqual(eA.status, 'contested')
    assertEqual(eA.needsReview, true)
    assertEqual(eA.degradedBy.cascade, true)
    assertEqual(eA.degradedBy.cascadeDepth, 1)
    assertEqual(eA.degradedBy.cascadeRootId, seed.kA.id)
    const cA = store.capabilities.find((record) => record.id === seed.cA.id)
    assertEqual(cA.status, 'contested', 'a protected L4 is still demoted for safety')
    assertEqual(cA.needsReview, true)
    assertEqual(cA.degradedBy.cascadeDepth, 2)
    assertEqual(cA.degradedBy.cascadeRootId, seed.kA.id)

    // Unrelated siblings stay untouched.
    for (const id of [seed.kC.id, seed.kD.id]) assertEqual(store.keys.find((key) => key.id === id).status, 'active', id)
    assertEqual(store.experiences.find((record) => record.id === seed.eSibling.id).status, 'active')
    assertEqual(store.capabilities.find((record) => record.id === seed.cSibling.id).status, 'active')
    assertEqual(validateStore(store, { config: ctx.config }).ok, true)

    // The audit L1 lists the cascaded ids exactly once and explains the count.
    const detail = store.details.find((record) => record.id === result.detailId)
    assertEqual(detail.cascadedIds, [seed.eA.id, seed.cA.id])
    assertEqual(detail.cascade.count, 2)
    assertEqual(new Set(detail.cascadedIds).size, detail.cascadedIds.length, 'no duplicate cascade ids')
    assert(detail.content.includes(seed.eA.id) && detail.content.includes(seed.cA.id), detail.content)

    // Contested records are excluded from injection and from L4 evidence.
    const injection = composeInjectionFromStore(store, { revision: 1, config: ctx.config, scopeCtx: {} })
    assert(!injection.text.includes('Deploy with the documented port'), 'contested L3 is not injected')
    assert(!injection.text.includes('Always document the deployment port'), 'contested L4 is not injected')
    assert(!injection.text.includes('Office deployment uses port 4100'), 'contested key is not injected')
    assert(injection.text.includes('Keep nightly backups'), 'the unrelated sibling is still injected')
    const selected = composeInjectionFromStore(store, { revision: 1, config: ctx.config, scopeCtx: {} }).metrics.layers
    assertEqual(selected.find((layer) => layer.layer === 'experience').shown, 1, 'only the sibling L3 is injected')
    assertEqual(selected.find((layer) => layer.layer === 'capability').shown, 1, 'only the sibling L4 is injected')
  } finally {
    await ctx.dispose()
  }
})

test('B3-B E6: L3 feedback demotes its active L4; corrected/expired cascade the same way', async () => {
  const ctx = await tempRepo()
  try {
    const seed = await seedCascadeStore(ctx)
    const corrected = await feedback(ctx.repo, {
      objectId: seed.eA.id, result: 'corrected', note: 'The insight was wrong: the port matters, not the installer.', now: T + 1000,
    })
    assertEqual(corrected.ok, true, JSON.stringify(corrected))
    assertEqual(corrected.cascaded, [seed.cA.id])
    let store = (await ctx.repo.readCurrent()).store
    assertEqual(store.experiences.find((record) => record.id === seed.eA.id).status, 'contested')
    assertEqual(store.capabilities.find((record) => record.id === seed.cA.id).status, 'contested')
    assertEqual(store.capabilities.find((record) => record.id === seed.cSibling.id).status, 'active')
    assertEqual(store.keys.find((key) => key.id === seed.kA.id).status, 'active', 'a corrected L3 does not demote its lower keys')
    assertEqual(validateStore(store, { config: ctx.config }).ok, true)

    // `expired` on an L3 follows the same downstream cascade.
    const second = await tempRepo()
    try {
      const seed2 = await seedCascadeStore(second)
      const expired = await feedback(second.repo, { objectId: seed2.eA.id, result: 'expired', now: T + 2000 })
      assertEqual(expired.ok, true, JSON.stringify(expired))
      store = (await second.repo.readCurrent()).store
      assertEqual(store.capabilities.find((record) => record.id === seed2.cA.id).status, 'contested')
      assertEqual(store.capabilities.find((record) => record.id === seed2.cSibling.id).status, 'active')
      assertEqual(validateStore(store, { config: second.config }).ok, true)
    } finally {
      await second.dispose()
    }
  } finally {
    await ctx.dispose()
  }
})

test('B3-B E6: useful only stamps verification — no cascade, no activation, no resurrection', async () => {
  const ctx = await tempRepo()
  try {
    const seed = await seedCascadeStore(ctx)
    const result = await feedback(ctx.repo, { objectId: seed.kA.id, result: 'useful', note: 'The port is still correct.', now: T + 1000 })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.cascaded, [])
    const store = (await ctx.repo.readCurrent()).store
    const key = store.keys.find((record) => record.id === seed.kA.id)
    assertEqual(key.status, 'active')
    assertEqual(key.verifiedAt, iso(T + 1000))
    assertEqual(store.experiences.find((record) => record.id === seed.eA.id).status, 'active')
    assertEqual(store.capabilities.find((record) => record.id === seed.cA.id).status, 'active')
    const detail = store.details.find((record) => record.id === result.detailId)
    assertEqual(detail.cascadedIds, undefined, 'no cascade audit is written for useful feedback')
    assertEqual(validateStore(store, { config: ctx.config }).ok, true)

    // useful on a contested record must not resurrect it or demote dependents.
    const contested = await feedback(ctx.repo, { objectId: seed.kA.id, result: 'useless', now: T + 2000 })
    assertEqual(contested.ok, true)
    const usefulAfter = await feedback(ctx.repo, { objectId: seed.kA.id, result: 'useful', note: 'Re-checked', now: T + 3000 })
    assertEqual(usefulAfter.ok, true)
    assertEqual(usefulAfter.cascaded, [])
    const after = (await ctx.repo.readCurrent()).store
    assertEqual(after.keys.find((record) => record.id === seed.kA.id).status, 'contested', 'useful never resurrects a contested key')
    assertEqual(after.experiences.find((record) => record.id === seed.eA.id).status, 'contested')
    assertEqual(validateStore(after, { config: ctx.config }).ok, true)
  } finally {
    await ctx.dispose()
  }
})

test('B3-B E6: feedback on a candidate L4 has no higher dependents and just records the outcome', async () => {
  const ctx = await tempRepo()
  try {
    const seed = await seedCascadeStore(ctx)
    const store = (await ctx.repo.readCurrent()).store
    const cCap = { ...store.capabilities.find((record) => record.id === seed.cSibling.id) }
    assert(cCap.status === 'active')
    const result = await feedback(ctx.repo, { objectId: seed.cSibling.id, result: 'expired', now: T + 1000 })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.newStatus, 'contested')
    assertEqual(result.cascaded, [])
    const after = (await ctx.repo.readCurrent()).store
    assertEqual(after.capabilities.find((record) => record.id === seed.cSibling.id).status, 'contested')
    assertEqual(after.experiences.find((record) => record.id === seed.eSibling.id).status, 'active', 'feedback never demotes lower layers')
    assertEqual(validateStore(after, { config: ctx.config }).ok, true)
  } finally {
    await ctx.dispose()
  }
})

test('B3-B E4/E6: /dream review text marks acceptable vs un-acceptable ops and protected targets (command entry)', async () => {
  const ctx = await tempRepo({ autoMode: 'conservative' })
  try {
    const dA = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    const kA = activeKey('k_a', 'Office deployment uses port 4100.', ['d_a'], { pin: true })
    await seedStore(ctx.repo, { details: [dA], keys: [kA] })
    const { client } = fakeClient({
      async integrate() {
        const { revision } = await ctx.repo.readCurrent()
        return JSON.stringify(patchOf('integrate', [{
          op: 'update_key', id: 'k_a', statement: 'Office deployment uses port 4200.',
        }], revision))
      },
      async maintain() {
        const { revision } = await ctx.repo.readCurrent()
        return JSON.stringify(patchOf('maintain', [
          { op: 'flag_review', id: 'k_a', layer: 'key', reason: 'The port may have changed.' },
        ], revision))
      },
    })
    // Protected content update in conservative mode → pending review with a real
    // artifact; the command formatter must expose acceptability + protection.
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => T + 1000 })
    assertEqual(run.stages[0].status, 'awaiting_review')
    const artifact = await readDreamArtifacts(ctx.root, run.stages[0].dreamId)
    const text = formatReviewArtifact(artifact, run.stages[0].dreamId)
    assert(text.includes('可接受 1 项'), text)
    assert(text.includes('不可接受 0 项'), text)
    assert(text.includes('受保护记录'), text)
    assert(text.includes('protected-update'), text)
    assert(!text.includes('nothing-acceptable'), text)

    // An un-acceptable flag_review-only review says so (and how many are left).
    const flagRun = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['maintain'], now: () => T + 2000 })
    assertEqual(flagRun.stages[0].status, 'awaiting_review')
    const flagArtifact = await readDreamArtifacts(ctx.root, flagRun.stages[0].dreamId)
    const flagText = formatReviewArtifact(flagArtifact, flagRun.stages[0].dreamId)
    assert(flagText.includes('可接受 0 项'), flagText)
    assert(flagText.includes('不可接受（证据不足，不可激活）'), flagText)
  } finally {
    await ctx.dispose()
  }
})
