/**
 * B3-B follow-up regressions (independent verifier round 2: R1–R11).
 *
 * Covers:
 *   P1-A  every accepted transition persists userAccepted/acceptedBy/acceptedAt
 *         on the resulting ACTIVE record (create/update/merge/capability/L4),
 *         and inert candidates/contested drafts never carry them.
 *   P1-B  a pending op without (or not citing) stage selection inputs holds the
 *         whole stage selection, so a stale reject re-proposes it.
 *   P1-C  contested/candidate L2/L3 records are reactivated by new primary
 *         evidence (dedupe + transition), dropping demoted lower refs and
 *         clearing candidate/feedback/cascade metadata.
 *   P2    conservative inert candidates are auto-stored (not dead-end
 *         reviews); a failed accept subset preserves the review's acceptable
 *         index list; protected scope/derivedFrom/context changes and merging
 *         into a protected target require review; the dream cursor is merge-
 *         safe; accept/reject serialize per proposal; applyValidatedPatch
 *         refuses forged pin writes.
 *
 * Fake LLM client only (external boundary), temp roots only.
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
  DreamScheduler, readDreamArtifacts, listPendingReviews, selectStageInputs,
  writeDreamArtifacts, enqueueJob,
} from '../src/dream/queue.js'
import { feedback } from '../src/lifecycle.js'
import { composeInjectionFromStore } from '../src/retrieval/inject.js'

const T = Date.UTC(2026, 11, 14, 4, 0, 0)
const iso = (ms) => new Date(ms).toISOString()

async function tempRepo(overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-b3b2-'))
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
    dir, root: config.root, config, repo,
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
    title: id, content, quote: content, kind, evidenceGrade: 'primary', trust,
    source: { actor: 'user', sessionId, at: iso(T), seq },
  }, { id, revision: 1, now: T })
}

function checkpointDetail(id, { content, sessionId, seq = 1 } = {}) {
  return makeDetail({
    title: id, content, kind: 'checkpoint', evidenceGrade: 'checkpoint',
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
    title: id, status: 'active', situation: 'When working on the service', insight,
    outcome: 'It worked', limits: 'This repository only', action: 'Follow the documented steps',
    context: { scopeKey: 'global', family: `family-${id}` }, derivedFrom,
    scope: { level: 'global' }, tags: [], ...extra,
  }, { id, revision: 1, now: T })
}

function activeCapability(id, derivedFrom, principle, extra = {}) {
  return makeCapability({
    title: id, status: 'active', principle, trigger: 'When deploying', guardrails: ['Never skip checks'],
    limits: 'Local only', procedure: ['Check'], validations: [], derivedFrom,
    scope: { level: 'global' }, tags: [], ...extra,
  }, { id, revision: 1, now: T })
}

function fakeClient(handlers = {}) {
  const calls = []
  const client = {
    async complete(options) {
      calls.push({ stage: options.stage })
      const handler = handlers[options.stage]
      if (typeof handler !== 'function') throw new Error(`no handler for stage ${String(options.stage)}`)
      const text = await handler(options)
      return { text, usage: { inputTokens: 10, outputTokens: 5, cacheTokens: 0 }, provider: options.provider, model: options.model }
    },
  }
  return { client, calls }
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/* ------------------------------------------------------------------------- */
/* P1-A: accepted transitions persist the acceptance on active records       */
/* ------------------------------------------------------------------------- */

test('B3-B followup P1-A: accepting a create_key review persists the operator acceptance and protects the key', async () => {
  const ctx = await tempRepo({ autoMode: 'balanced' })
  try {
    const dA = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    const dN = primaryDetail('d_new', { content: 'Office deployment uses port 4200 in production.', sessionId: 'sess-new' })
    const kProt = activeKey('k_prot', 'Office deployment uses port 4100.', ['d_a'], { pin: true })
    await seedStore(ctx.repo, { details: [dA, dN], keys: [kProt] })
    const { client } = fakeClient({
      integrate: async () => JSON.stringify(patchOf('integrate', [{
        op: 'create_key', tmpId: 'n1', statement: 'Office deployment uses port 4200 in production.',
        kind: 'fact', derivedFrom: ['d_new'], supersedes: ['k_prot'], reason: 'the port changed in production',
      }], (await ctx.repo.readCurrent()).revision)),
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => T + 1000 })
    assertEqual(run.stages[0].status, 'awaiting_review')
    const dreamId = run.stages[0].dreamId
    const acc = await acceptProposal({ repo: ctx.repo, dreamId, now: () => T + 2000 })
    assertEqual(acc.ok, true, JSON.stringify(acc))
    const cur = await ctx.repo.readCurrent()
    const created = cur.store.keys.find((key) => key.id !== 'k_prot')
    assertEqual(created.status, 'active')
    assertEqual(created.userAccepted, true, 'an accepted active create_key carries userAccepted')
    assertEqual(created.acceptedBy, 'operator')
    assert(typeof created.acceptedAt === 'string' && created.acceptedAt.length > 0)
    assertEqual(validateStore(cur.store, { config: ctx.config }).ok, true)

    // The accepted key is now protected: a later model rewrite goes to review.
    const upd = validate(ctx, {
      store: cur.store, revision: cur.revision,
      patch: patchOf('integrate', [{ op: 'update_key', id: created.id, title: 'Model-rewritten title' }], cur.revision),
    })
    assertEqual(upd.ops[0].decision, 'review')
    assert(upd.ops[0].reasons.includes('protected-update'), JSON.stringify(upd.ops[0].reasons))
  } finally {
    await ctx.dispose()
  }
})

test('B3-B followup P1-A: conservative accept flags create_key, capability, anchor update, merge target and transition', async () => {
  // conservative: an eligible create_key is held for review; accepting it must
  // produce a protected active key (not just a bare active key).
  const ctx = await tempRepo({ autoMode: 'conservative' })
  try {
    const dA = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    await seedStore(ctx.repo, { details: [dA] })
    const { client } = fakeClient({
      integrate: async () => JSON.stringify(patchOf('integrate', [{
        op: 'create_key', tmpId: 'n1', statement: 'Office deployment uses port 4100.', kind: 'fact', derivedFrom: ['d_a'],
      }], (await ctx.repo.readCurrent()).revision)),
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => T + 1000 })
    const acc = await acceptProposal({ repo: ctx.repo, dreamId: run.stages[0].dreamId, now: () => T + 2000 })
    assertEqual(acc.ok, true, JSON.stringify(acc))
    const cur = await ctx.repo.readCurrent()
    const created = cur.store.keys[0]
    assertEqual(created.status, 'active')
    assertEqual(created.userAccepted, true)
    assertEqual(created.acceptedBy, 'operator')
    const later = validate(ctx, {
      store: cur.store, revision: cur.revision,
      patch: patchOf('integrate', [{ op: 'update_key', id: created.id, title: 'Model-rewritten title' }], cur.revision),
    })
    assertEqual(later.ops[0].decision, 'review')
  } finally {
    await ctx.dispose()
  }
})

test('B3-B followup P1-A: direct userAccept marks every resulting active record (L4, anchor update, merge target) and never inert candidates', async () => {
  const ctx = await tempRepo()
  try {
    const d1 = primaryDetail('d_1', { content: 'Alpha deployment uses port 4100.', sessionId: 'sess-a' })
    const d2 = primaryDetail('d_2', { content: 'Beta build runs pnpm install.', sessionId: 'sess-b' })
    const d3 = primaryDetail('d_3', { content: 'Gamma backup runs nightly.', sessionId: 'sess-c' })
    const d4 = primaryDetail('d_4', { content: 'Delta logs live in /var/log.', sessionId: 'sess-d' })
    const k1 = activeKey('k_1', 'Alpha deployment uses port 4100.', ['d_1'])
    const k2 = activeKey('k_2', 'Beta build runs pnpm install.', ['d_2'])
    const k3 = activeKey('k_3', 'Gamma backup runs nightly.', ['d_3'])
    const k4 = activeKey('k_4', 'Delta logs live in /var/log.', ['d_4'])
    const dS1 = primaryDetail('d_s1', { content: 'Office deployment uses port 4100.', sessionId: 'sess-same' })
    const dS2 = primaryDetail('d_s2', { content: 'Build runs pnpm install before testing.', sessionId: 'sess-same' })
    const kS1 = activeKey('k_s1', 'Office deployment uses port 4100.', ['d_s1'])
    const kS2 = activeKey('k_s2', 'Build runs pnpm install before testing.', ['d_s2'])
    const e1 = activeExperience('e_1', ['k_1', 'k_2'], 'Deploy with the documented port and pnpm installs.')
    const e2 = activeExperience('e_2', ['k_3', 'k_4'], 'Backups run nightly and logs live in /var/log.')
    const kMergeTarget = activeKey('k_mt', 'Alpha deployment uses port 4100.', ['d_1'])
    const kProt = activeKey('k_prot', 'Alpha deployment uses port 4100.', ['d_1'], { pin: true })
    await seedStore(ctx.repo, { details: [d1, d2, d3, d4, dS1, dS2], keys: [k1, k2, k3, k4, kS1, kS2, kMergeTarget, kProt], experiences: [e1, e2] })
    const cur = await ctx.repo.readCurrent()

    // create_capability (already autoOk, user confirms) -> flags
    let res = validate(ctx, {
      store: cur.store, revision: cur.revision, userAccept: true,
      patch: patchOf('generalize', [{
        op: 'create_capability', tmpId: 'c1', principle: 'Always document deployment ports before shipping.',
        trigger: 'When deploying', guardrails: ['Never skip checks'], limits: 'Local only', procedure: ['Check'],
        derivedFrom: ['e_1', 'e_2'],
      }], cur.revision),
    })
    const cap = res.appliedStore.capabilities.find((record) => !cur.store.capabilities.some((item) => item.id === record.id))
    assertEqual(res.ops[0].decision, 'accept')
    assertEqual(cap.status, 'active')
    assertEqual(cap.userAccepted, true, 'an accepted active L4 carries userAccepted')
    assertEqual(cap.acceptedBy, 'operator')

    // update_key accepted because of an anchor review -> flags
    res = validate(ctx, {
      store: cur.store, revision: cur.revision, userAccept: true,
      patch: patchOf('integrate', [{ op: 'update_key', id: 'k_1', statement: 'Alpha deployment uses port 4200.' }], cur.revision),
    })
    assertEqual(res.ops[0].decision, 'accept')
    const updated = res.appliedStore.keys.find((key) => key.id === 'k_1')
    assertEqual(updated.status, 'active')
    assertEqual(updated.userAccepted, true)
    assertEqual(updated.acceptedBy, 'operator')

    // merge_key accepted with a protected source -> the target gets the flags
    res = validate(ctx, {
      store: cur.store, revision: cur.revision, userAccept: true,
      patch: patchOf('integrate', [{ op: 'merge_key', target: 'k_mt', from: ['k_prot'], reason: 'same fact' }], cur.revision),
    })
    assertEqual(res.ops[0].decision, 'accept')
    const merged = res.appliedStore.keys.find((key) => key.id === 'k_mt')
    assertEqual(merged.status, 'active')
    assertEqual(merged.userAccepted, true, 'an accepted merge target carries userAccepted')
    assertEqual(merged.acceptedBy, 'operator')

    // Inert candidate: an under-evidenced L3 stored by userAccept stays a
    // candidate and must NOT be flagged/accepted as active.
    res = validate(ctx, {
      store: cur.store, revision: cur.revision, userAccept: true,
      patch: patchOf('distill', [{
        op: 'create_experience', tmpId: 'ce1', title: 'single family candidate',
        situation: 'When deploying the service', insight: 'Use the documented port and install with pnpm.',
        outcome: 'It worked', action: 'Document the port.', limits: 'This repository only.',
        derivedFrom: ['k_s1', 'k_s2'],
      }], cur.revision),
    })
    const candidate = res.appliedStore.experiences.find((record) => !cur.store.experiences.some((item) => item.id === record.id))
    assertEqual(candidate.status, 'candidate')
    assertEqual(candidate.userAccepted, undefined, 'an inert candidate is never marked userAccepted')
  } finally {
    await ctx.dispose()
  }
})

/* ------------------------------------------------------------------------- */
/* P1-B: pending ops without derivedFrom hold the stage selection            */
/* ------------------------------------------------------------------------- */

test('B3-B followup P1-B: a pending protected update without derivedFrom holds all integrate inputs and a stale reject re-proposes them', async () => {
  const ctx = await tempRepo({ autoMode: 'balanced' })
  try {
    const dA = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    const dNew = primaryDetail('d_new', { content: 'Office deployment uses port 4200 in production.', sessionId: 'sess-b' })
    const kA = activeKey('k_a', 'Office deployment uses port 4100.', ['d_a'], { pin: true })
    await seedStore(ctx.repo, { details: [dA, dNew], keys: [kA] })
    const { client } = fakeClient({
      integrate: async () => JSON.stringify(patchOf('integrate', [{
        op: 'update_key', id: 'k_a', statement: 'Office deployment uses port 4200 in production.', reason: 'port changed',
      }], (await ctx.repo.readCurrent()).revision)),
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => T + 1000 })
    assertEqual(run.stages[0].status, 'awaiting_review')
    const dreamId = run.stages[0].dreamId
    const art = await readDreamArtifacts(ctx.root, dreamId)
    assertEqual(art.review.inputIds.slice().sort(), ['d_a', 'd_new'], 'the pending update holds every stage input')
    assertEqual(art.review.opInputs['0'].slice().sort(), ['d_a', 'd_new'])
    let cursor = ctx.repo.coordination.getDreamCursor()
    assertEqual(cursor.processedDetailIds, [], 'held inputs stay unprocessed')

    // External write makes the review stale; nothing is retained nowhere.
    const dExtra = primaryDetail('d_extra', { content: 'Another external detail about the deployment port.', sessionId: 'sess-extra' })
    await seedStore(ctx.repo, { details: [dExtra] }, T + 2000)
    const rejected = await rejectProposal({ repo: ctx.repo, dreamId, reason: 'stale, try again', now: () => T + 3000 })
    assertEqual(rejected.ok, true)
    assertEqual(rejected.stale, true)
    assertEqual(rejected.inputsRetained, true)
    cursor = ctx.repo.coordination.getDreamCursor()
    assertEqual(cursor.processedDetailIds, [])
    const sel = selectStageInputs({ stage: 'integrate', store: (await ctx.repo.readCurrent()).store, cursor, config: ctx.config })
    assert(sel.newDetails.map((detail) => detail.id).includes('d_new'), 'the next cycle re-proposes the new evidence')
  } finally {
    await ctx.dispose()
  }
})

test('B3-B followup P1-B: a mixed batch advances non-pending inputs and holds only the pending op inputs', async () => {
  const ctx = await tempRepo({ autoMode: 'balanced' })
  try {
    const dP = primaryDetail('d_primary', { content: 'The v3 coordination plane uses SQLite.', sessionId: 'sess-a' })
    const dCp = checkpointDetail('d_checkpoint', { content: 'Plugin dependencies use pnpm for reproducible installs.', sessionId: 'sess-cp' })
    await seedStore(ctx.repo, { details: [dP, dCp] })
    const { client } = fakeClient({
      integrate: async () => JSON.stringify(patchOf('integrate', [
        { op: 'create_key', tmpId: 'a1', statement: 'The v3 coordination plane uses SQLite.', kind: 'fact', derivedFrom: ['d_primary'] },
        { op: 'create_key', tmpId: 'c1', statement: 'Plugin dependencies use pnpm for reproducible installs.', kind: 'preference', derivedFrom: ['d_checkpoint'] },
      ], (await ctx.repo.readCurrent()).revision)),
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => T + 1000 })
    assertEqual(run.stages[0].pendingOpIndexes, [1])
    let cursor = ctx.repo.coordination.getDreamCursor()
    assert(cursor.processedDetailIds.includes('d_primary'), 'the auto-applied op input advances')
    assert(!cursor.processedDetailIds.includes('d_checkpoint'), 'the pending op input is held')
    const dreamId = run.stages[0].dreamId
    const acc = await acceptProposal({ repo: ctx.repo, dreamId, opIndexes: [1], now: () => T + 2000 })
    assertEqual(acc.ok, true, JSON.stringify(acc))
    cursor = ctx.repo.coordination.getDreamCursor()
    assert(cursor.processedDetailIds.includes('d_checkpoint'), 'accepting the review consumes its held input')
  } finally {
    await ctx.dispose()
  }
})

test('B3-B followup P1-B: merge/transition pending ops also hold stage inputs (no swallowing)', async () => {
  const ctx = await tempRepo({ autoMode: 'balanced' })
  try {
    const dOld = primaryDetail('d_old', { content: 'Nightly backups run from the vault.', sessionId: 'sess-old' })
    const dNew = primaryDetail('d_new', { content: 'Nightly backups now run from the cold vault.', sessionId: 'sess-new' })
    const dCp = checkpointDetail('d_cp', { content: 'The backup vault keeps only checkpoint notes.', sessionId: 'sess-cp' })
    const kTarget = activeKey('k_target', 'Nightly backups run from the vault.', ['d_old'], { pin: true })
    const kFrom = activeKey('k_from', 'Nightly backups run from the vault.', ['d_old'])
    const kCand = activeKey('k_cand', 'The backup vault keeps only checkpoint notes.', ['d_cp'], { status: 'candidate' })
    await seedStore(ctx.repo, { details: [dOld, dNew, dCp], keys: [kTarget, kFrom, kCand] })
    ctx.repo.coordination.setDreamCursor({
      processedDetailIds: ['d_old', 'd_cp'], processedKeyIds: [], processedExperienceIds: [], revision: 1, at: T,
    })
    const { client } = fakeClient({
      integrate: async () => JSON.stringify(patchOf('integrate', [
        { op: 'merge_key', target: 'k_target', from: ['k_from'], reason: 'same statement' },
        { op: 'transition_key', id: 'k_cand', to: 'active', reason: 'needs a user check' },
      ], (await ctx.repo.readCurrent()).revision)),
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => T + 1000 })
    assertEqual(run.stages[0].status, 'awaiting_review')
    const art = await readDreamArtifacts(ctx.root, run.stages[0].dreamId)
    assertEqual(art.review.inputIds, ['d_new'], 'both pending ops (no derivedFrom) hold the new detail')
    const cursor = ctx.repo.coordination.getDreamCursor()
    assert(!cursor.processedDetailIds.includes('d_new'))
    const sel = selectStageInputs({ stage: 'integrate', store: (await ctx.repo.readCurrent()).store, cursor, config: ctx.config })
    assertEqual(sel.newDetails.map((detail) => detail.id), ['d_new'], 'the held evidence will be re-proposed after a stale reject')
  } finally {
    await ctx.dispose()
  }
})

/* ------------------------------------------------------------------------- */
/* P1-C: reactivation after feedback                                         */
/* ------------------------------------------------------------------------- */

test('B3-B followup P1-C: new primary evidence reactivates a contested key through dedupe and clears review metadata', async () => {
  const ctx = await tempRepo({ autoMode: 'balanced' })
  try {
    const dA = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    const kA = activeKey('k_a', 'Office deployment uses port 4100.', ['d_a'])
    await seedStore(ctx.repo, { details: [dA], keys: [kA] })
    const fb = await feedback(ctx.repo, { objectId: 'k_a', result: 'corrected', note: 'the port note was disputed', now: T + 1000 })
    assertEqual(fb.ok, true)
    let cur = await ctx.repo.readCurrent()
    assertEqual(cur.store.keys[0].status, 'contested')

    const dA2 = primaryDetail('d_a2', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a2' })
    await seedStore(ctx.repo, { details: [dA2] }, T + 2000)
    const { client } = fakeClient({
      integrate: async () => JSON.stringify(patchOf('integrate', [{
        op: 'create_key', tmpId: 'n1', statement: 'Office deployment uses port 4100.', kind: 'fact', derivedFrom: ['d_a2'],
      }], (await ctx.repo.readCurrent()).revision)),
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => T + 3000 })
    assertEqual(run.stages[0].status, 'applied', JSON.stringify(run.stages[0]))
    cur = await ctx.repo.readCurrent()
    const key = cur.store.keys.find((record) => record.id === 'k_a')
    assertEqual(key.status, 'active', 'new primary evidence reactivates the contested key')
    assertEqual(key.needsReview, undefined, 'stale needsReview is cleared')
    assertEqual(key.candidateReason, undefined)
    assertEqual(key.degradedBy, undefined)
    assert(key.derivedFrom.includes('d_a2'))
    assertEqual(validateStore(cur.store, { config: ctx.config }).ok, true)
    const injection = composeInjectionFromStore(cur.store, { revision: cur.revision, config: ctx.config, scopeCtx: {} })
    assert(injection.text.includes('Office deployment uses port 4100.'), 'the reactivated key is injectable again')

    // No new evidence -> the next cycle does not resurrect it by re-citing old details.
    const run2 = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => T + 4000 })
    assertEqual(run2.stages[0].status, 'skipped')
  } finally {
    await ctx.dispose()
  }
})

test('B3-B followup P1-C: new evidence reactivates a contested L3 through dedupe, dropping demoted lower keys', async () => {
  const ctx = await tempRepo()
  try {
    const dA = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    const dB = primaryDetail('d_b', { content: 'Build runs pnpm install before testing.', sessionId: 'sess-b' })
    const kA = activeKey('k_a', 'Office deployment uses port 4100.', ['d_a'])
    const kB = activeKey('k_b', 'Build runs pnpm install before testing.', ['d_b'])
    const ctxKey = computeContextKey('global', 'session:sess-a|session:sess-b')
    const eA = activeExperience('e_a', ['k_a', 'k_b'], 'Deploy with the documented port and pnpm installs.', {
      context: { scopeKey: 'global', family: 'session:sess-a|session:sess-b', contextKey: ctxKey },
    })
    await seedStore(ctx.repo, { details: [dA, dB], keys: [kA, kB], experiences: [eA] })
    const fb = await feedback(ctx.repo, { objectId: 'k_a', result: 'useless', note: 'port changed', now: T + 1000 })
    assertEqual(fb.ok, true)
    assertEqual(fb.cascaded.includes('e_a'), true)

    const dA2 = primaryDetail('d_a2', { content: 'Office deployment now uses port 4200.', sessionId: 'sess-a' })
    const dB2 = primaryDetail('d_b2', { content: 'Build runs pnpm install before testing, always.', sessionId: 'sess-b' })
    const kA2 = activeKey('k_a2', 'Office deployment now uses port 4200.', ['d_a2'])
    const kB2 = activeKey('k_b2', 'Build runs pnpm install before testing, always.', ['d_b2'])
    await seedStore(ctx.repo, { details: [dA2, dB2], keys: [kA2, kB2] }, T + 2000)
    const cur = await ctx.repo.readCurrent()
    const res = validate(ctx, {
      store: cur.store, revision: cur.revision,
      patch: patchOf('distill', [{
        op: 'create_experience', tmpId: 'n1', title: 'deployment and build choices',
        situation: 'When working on the service', insight: 'Deploy with the documented port and pnpm installs.',
        outcome: 'It worked', action: 'Follow the documented steps', limits: 'This repository only',
        derivedFrom: ['k_a2', 'k_b2'],
      }], cur.revision),
    })
    assertEqual(res.ok, true, JSON.stringify(res.errors))
    const promoted = res.appliedStore.experiences.find((record) => record.id === 'e_a')
    assertEqual(promoted.status, 'active', 'new evidence promotes the contested L3')
    assert(!promoted.derivedFrom.includes('k_a'), 'the demoted lower key is dropped from derivedFrom')
    assert(promoted.derivedFrom.includes('k_a2') && promoted.derivedFrom.includes('k_b2'))
    assertEqual(promoted.needsReview, undefined)
    assertEqual(promoted.degradedBy, undefined)
    assertEqual(promoted.candidateReason, undefined)
    assertEqual(validateStore(res.appliedStore, { config: ctx.config }).ok, true)
    const injection = composeInjectionFromStore(res.appliedStore, { revision: cur.revision + 1, config: ctx.config, scopeCtx: {} })
    assert(injection.text.includes('Deploy with the documented port and pnpm installs.'), 'the reactivated L3 is injectable')
  } finally {
    await ctx.dispose()
  }
})

test('B3-B followup P1-C: a transition to active drops demoted lower refs and clears review metadata', async () => {
  const ctx = await tempRepo()
  try {
    const dA = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    const dB = primaryDetail('d_b', { content: 'Build runs pnpm install before testing.', sessionId: 'sess-b' })
    const dC = primaryDetail('d_c', { content: 'Nightly backups run from the vault.', sessionId: 'sess-c' })
    const kA = activeKey('k_a', 'Office deployment uses port 4100.', ['d_a'])
    const kB = activeKey('k_b', 'Build runs pnpm install before testing.', ['d_b'])
    const kC = activeKey('k_c', 'Nightly backups run from the vault.', ['d_c'])
    const eA = activeExperience('e_a', ['k_a', 'k_b', 'k_c'], 'Deploy with the documented port and pnpm installs.')
    await seedStore(ctx.repo, { details: [dA, dB, dC], keys: [kA, kB, kC], experiences: [eA] })
    const fb = await feedback(ctx.repo, { objectId: 'k_a', result: 'expired', note: 'port expired', now: T + 1000 })
    assertEqual(fb.ok, true)
    const cur = await ctx.repo.readCurrent()
    assertEqual(cur.store.experiences[0].status, 'contested')
    // k_b + k_c remain live with two primary families: the L3 is activatable
    // once the demoted ref is dropped from derivedFrom.
    const res = validate(ctx, {
      store: cur.store, revision: cur.revision,
      patch: patchOf('maintain', [{ op: 'transition_experience', id: 'e_a', to: 'active', reason: 'live evidence remains' }], cur.revision),
    })
    assertEqual(res.ok, true, JSON.stringify(res.errors))
    assertEqual(res.ops[0].decision, 'accept', JSON.stringify(res.ops[0].reasons))
    const active = res.appliedStore.experiences.find((record) => record.id === 'e_a')
    assertEqual(active.status, 'active')
    assert(!active.derivedFrom.includes('k_a'))
    assertEqual(active.needsReview, undefined)
    assertEqual(active.degradedBy, undefined)
    assertEqual(validateStore(res.appliedStore, { config: ctx.config }).ok, true)
  } finally {
    await ctx.dispose()
  }
})

/* ------------------------------------------------------------------------- */
/* P2: conservative inert candidates are not dead-end reviews                */
/* ------------------------------------------------------------------------- */

test('B3-B followup P2: conservative auto-stores an inert L3 candidate instead of an unacceptable review', async () => {
  const ctx = await tempRepo({ autoMode: 'conservative' })
  try {
    const d1 = primaryDetail('d_s1', { content: 'Office deployment uses port 4100.', sessionId: 'sess-same' })
    const d2 = primaryDetail('d_s2', { content: 'Build runs pnpm install before testing.', sessionId: 'sess-same' })
    const k1 = activeKey('k_s1', 'Office deployment uses port 4100.', ['d_s1'])
    const k2 = activeKey('k_s2', 'Build runs pnpm install before testing.', ['d_s2'])
    await seedStore(ctx.repo, { details: [d1, d2], keys: [k1, k2] })
    const { client } = fakeClient({
      distill: async () => JSON.stringify(patchOf('distill', [{
        op: 'create_experience', tmpId: 'ce1', title: 'single-session candidate',
        situation: 'When deploying the service', insight: 'Use the documented port and install with pnpm.',
        outcome: 'It worked', action: 'Document the port.', limits: 'This repository only.',
        derivedFrom: ['k_s1', 'k_s2'],
      }], (await ctx.repo.readCurrent()).revision)),
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['distill'], now: () => T + 1000 })
    assertEqual(run.stages[0].status, 'applied', 'a candidate is stored directly, not queued for acceptance')
    assertEqual(listPendingReviews(ctx.root).length, 0)
    const cur = await ctx.repo.readCurrent()
    const candidate = cur.store.experiences[0]
    assertEqual(candidate.status, 'candidate')
    assertEqual(candidate.candidateReason, 'insufficient-evidence')
    assertEqual(candidate.userAccepted, undefined)
    const acc = await acceptProposal({ repo: ctx.repo, dreamId: run.stages[0].dreamId, now: () => T + 2000 })
    assertEqual(acc.ok, false)
    assert(JSON.stringify(acc.errors).includes('review-not-pending'), JSON.stringify(acc.errors))
  } finally {
    await ctx.dispose()
  }
})

test('B3-B followup P2: accepting only an unacceptable op preserves the remaining acceptable index list', async () => {
  const ctx = await tempRepo({ autoMode: 'balanced' })
  try {
    const dCp = checkpointDetail('d_cp', { content: 'Plugin dependencies use pnpm for reproducible installs.', sessionId: 'sess-cp' })
    const kCand = activeKey('k_cand', 'Plugin dependencies use pnpm for reproducible installs.', ['d_cp'], { status: 'candidate' })
    await seedStore(ctx.repo, { details: [dCp], keys: [kCand] })
    const { client } = fakeClient({
      maintain: async () => JSON.stringify(patchOf('maintain', [
        { op: 'transition_key', id: 'k_cand', to: 'active', reason: 'user accepted' },
        { op: 'flag_review', id: 'k_cand', layer: 'key', reason: 'please look at this' },
      ], (await ctx.repo.readCurrent()).revision)),
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['maintain'], now: () => T + 1000 })
    const dreamId = run.stages[0].dreamId
    let art = await readDreamArtifacts(ctx.root, dreamId)
    assertEqual(art.review.acceptableOpIndexes, [0])
    assertEqual(art.review.notAcceptableOpIndexes, [1])

    const bad = await acceptProposal({ repo: ctx.repo, dreamId, opIndexes: [1], now: () => T + 2000 })
    assertEqual(bad.ok, false)
    art = await readDreamArtifacts(ctx.root, dreamId)
    assertEqual(art.review.status, 'pending')
    assertEqual(art.review.pendingOpIndexes, [0, 1])
    assertEqual(art.review.acceptableOpIndexes, [0], 'one rejected request must not wipe the acceptable list')
    assertEqual(art.review.notAcceptableOpIndexes, [1])
    assert(art.review.lastAcceptAttempt !== undefined)
    const pending = listPendingReviews(ctx.root)
    assertEqual(pending.length, 1)
    assertEqual(pending[0].acceptableOpIndexes, [0])

    const good = await acceptProposal({ repo: ctx.repo, dreamId, opIndexes: [0], now: () => T + 3000 })
    assertEqual(good.ok, true, JSON.stringify(good))
    assertEqual(good.status, 'partial')
    const cur = await ctx.repo.readCurrent()
    assertEqual(cur.store.keys.find((key) => key.id === 'k_cand').status, 'active')
  } finally {
    await ctx.dispose()
  }
})

/* ------------------------------------------------------------------------- */
/* P2: protected applicability + merge-into-protected                        */
/* ------------------------------------------------------------------------- */

test('B3-B followup P2: protected scope/derivedFrom/context changes and merges into a protected target require review', async () => {
  const ctx = await tempRepo()
  try {
    const dA = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    const dB = primaryDetail('d_b', { content: 'Build runs pnpm install before testing.', sessionId: 'sess-b' })
    const dC = primaryDetail('d_c', { content: 'Nightly backups run from the vault.', sessionId: 'sess-c' })
    const dT = primaryDetail('d_t', { content: 'The release checklist requires a rollback plan.', sessionId: 'sess-t' })
    const dU = primaryDetail('d_u', { content: 'The release checklist requires a rollback plan and owner.', sessionId: 'sess-u' })
    const kA = activeKey('k_a', 'Office deployment uses port 4100.', ['d_a'])
    const kB = activeKey('k_b', 'Build runs pnpm install before testing.', ['d_b'])
    const kC = activeKey('k_c', 'Nightly backups run from the vault.', ['d_c'], { pin: true })
    const kT = activeKey('k_t', 'The release checklist requires a rollback plan.', ['d_t'], { pin: true })
    const kU = activeKey('k_u', 'The release checklist requires a rollback plan and owner.', ['d_u'])
    const eProt = activeExperience('e_prot', ['k_a', 'k_b'], 'Deploy with the documented port and pnpm installs.', { pin: true, userAccepted: true, acceptedBy: 'operator', acceptedAt: iso(T) })
    const cProt = activeCapability('c_prot', ['e_prot'], 'Always document the deployment port before shipping.', { pin: true, userAccepted: true, acceptedBy: 'operator', acceptedAt: iso(T) })
    await seedStore(ctx.repo, { details: [dA, dB, dC, dT, dU], keys: [kA, kB, kC, kT, kU], experiences: [eProt], capabilities: [cProt] })
    const cur = await ctx.repo.readCurrent()

    // (a) protected L3 derivedFrom/context change -> review
    let res = validate(ctx, {
      store: cur.store, revision: cur.revision,
      patch: patchOf('distill', [{ op: 'update_experience', id: 'e_prot', derivedFrom: ['k_c'] }], cur.revision),
    })
    assertEqual(res.ops[0].decision, 'review')
    assert(res.ops[0].reasons.includes('protected-update'), JSON.stringify(res.ops[0].reasons))
    const after = res.acceptOnlyStore.experiences.find((record) => record.id === 'e_prot')
    assertEqual(after.derivedFrom, ['k_a', 'k_b'], 'nothing changes without explicit acceptance')

    // (b) protected L3 scope change -> review
    res = validate(ctx, {
      store: cur.store, revision: cur.revision,
      patch: patchOf('distill', [{ op: 'update_experience', id: 'e_prot', scope: { level: 'workspace', path: '/other/repo' } }], cur.revision),
    })
    assertEqual(res.ops[0].decision, 'review')
    assert(res.ops[0].reasons.includes('protected-update'))

    // (c) protected L4 scope change -> review
    res = validate(ctx, {
      store: cur.store, revision: cur.revision,
      patch: patchOf('generalize', [{ op: 'update_capability', id: 'c_prot', scope: { level: 'unscoped' } }], cur.revision),
    })
    assertEqual(res.ops[0].decision, 'review')
    assert(res.ops[0].reasons.includes('protected-update'))

    // (d) merge into a protected target -> review; explicit acceptance applies it
    res = validate(ctx, {
      store: cur.store, revision: cur.revision,
      patch: patchOf('integrate', [{ op: 'merge_key', target: 'k_t', from: ['k_u'], reason: 'same fact' }], cur.revision),
    })
    assertEqual(res.ops[0].decision, 'review')
    assert(res.ops[0].reasons.includes('protected-update'), JSON.stringify(res.ops[0].reasons))
    assertEqual(res.acceptOnlyStore.keys.find((key) => key.id === 'k_u').status, 'active')
    const accepted = validate(ctx, {
      store: cur.store, revision: cur.revision, userAccept: true,
      patch: patchOf('integrate', [{ op: 'merge_key', target: 'k_t', from: ['k_u'], reason: 'same fact' }], cur.revision),
    })
    assertEqual(accepted.ops[0].decision, 'accept')
    assertEqual(accepted.ok, true, JSON.stringify(accepted.errors))
    assertEqual(accepted.appliedStore.keys.find((key) => key.id === 'k_u').status, 'superseded')
    assertEqual(accepted.appliedStore.keys.find((key) => key.id === 'k_t').userAccepted, true)

    // (e) protected L2 evidence-graph change -> review
    res = validate(ctx, {
      store: cur.store, revision: cur.revision,
      patch: patchOf('integrate', [{ op: 'update_key', id: 'k_c', derivedFrom: ['d_a'] }], cur.revision),
    })
    assertEqual(res.ops[0].decision, 'review')
    assert(res.ops[0].reasons.includes('protected-update'))
    // metadata-only changes stay auto-accepted (B3-B contract)
    res = validate(ctx, {
      store: cur.store, revision: cur.revision,
      patch: patchOf('integrate', [{ op: 'update_key', id: 'k_c', tags: ['ops'], importance: 5 }], cur.revision),
    })
    assertEqual(res.ops[0].decision, 'accept')
  } finally {
    await ctx.dispose()
  }
})

/* ------------------------------------------------------------------------- */
/* P2: cursor lost update + accept/reject serialization                      */
/* ------------------------------------------------------------------------- */

test('B3-B followup P2: a reject during a dream cycle is not clobbered by the cycle cursor write', async () => {
  const ctx = await tempRepo({ autoMode: 'balanced' })
  try {
    const dAuto = primaryDetail('d_auto', { content: 'The v3 coordination plane uses SQLite.', sessionId: 'sess-a' })
    const dCp = checkpointDetail('d_checkpoint', { content: 'Plugin dependencies use pnpm for reproducible installs.', sessionId: 'sess-cp' })
    const dX = primaryDetail('d_x', { content: 'The logging directory is /var/log/dsm.', sessionId: 'sess-x' })
    const dY = primaryDetail('d_y', { content: 'Nightly backups run from the vault.', sessionId: 'sess-y' })
    const kX = activeKey('k_x', 'The logging directory is /var/log/dsm.', ['d_x'])
    const kY = activeKey('k_y', 'Nightly backups run from the vault.', ['d_y'])
    const eProt = activeExperience('e_prot', ['k_x', 'k_y'], 'Keep the log directory and backup schedule documented.', { userAccepted: true, acceptedBy: 'operator', acceptedAt: iso(T) })
    await seedStore(ctx.repo, { details: [dAuto, dCp, dX, dY], keys: [kX, kY], experiences: [eProt] })
    ctx.repo.coordination.setDreamCursor({
      processedDetailIds: ['d_x', 'd_y'], processedKeyIds: [], processedExperienceIds: [], revision: 1, at: T,
    })
    const { client } = fakeClient({
      integrate: async () => JSON.stringify(patchOf('integrate', [
        { op: 'create_key', tmpId: 'a1', statement: 'The v3 coordination plane uses SQLite.', kind: 'fact', derivedFrom: ['d_auto'] },
        { op: 'create_key', tmpId: 'cp1', statement: 'Plugin dependencies use pnpm for reproducible installs.', kind: 'preference', derivedFrom: ['d_checkpoint'] },
      ], (await ctx.repo.readCurrent()).revision)),
    })
    const run1 = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => T + 1000 })
    const dreamId = run1.stages[0].dreamId

    let rejectResult = null
    const { client: c2 } = fakeClient({
      distill: async () => {
        const patchBase = (await ctx.repo.readCurrent()).revision
        rejectResult = await rejectProposal({ repo: ctx.repo, dreamId, reason: 'user rejected during cycle', now: () => T + 2500 })
        return JSON.stringify(patchOf('distill', [{
          op: 'update_experience', id: 'e_prot',
          insight: 'Keep the log directory and backup schedule documented in the runbook.',
        }], patchBase))
      },
    })
    const run2 = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client: c2, stages: ['distill'], now: () => T + 2000 })
    assertEqual(rejectResult.ok, true, JSON.stringify(rejectResult))
    assert(run2.stages[0].status === 'awaiting_review' || run2.stages[0].status === 'applied' || run2.stages[0].status === 'failed')
    const cursor = ctx.repo.coordination.getDreamCursor()
    assert(cursor.processedDetailIds.includes('d_checkpoint'), 'the rejected review input stays processed after the cycle cursor write')
    const sel = selectStageInputs({ stage: 'integrate', store: (await ctx.repo.readCurrent()).store, cursor, config: ctx.config })
    assert(!sel.newDetails.map((detail) => detail.id).includes('d_checkpoint'), 'a rejected input is not re-proposed')
  } finally {
    await ctx.dispose()
  }
})

test('B3-B followup P2: accept and reject serialize per proposal; a late reject never overwrites an accepted review', async () => {
  const ctx = await tempRepo({ autoMode: 'balanced' })
  try {
    const dP = primaryDetail('d_primary', { content: 'The v3 coordination plane uses SQLite.', sessionId: 'sess-a' })
    const dCp = checkpointDetail('d_checkpoint', { content: 'Plugin dependencies use pnpm for reproducible installs.', sessionId: 'sess-cp' })
    await seedStore(ctx.repo, { details: [dP, dCp] })
    const { client } = fakeClient({
      integrate: async () => JSON.stringify(patchOf('integrate', [{
        op: 'create_key', tmpId: 'ck1', statement: 'Plugin dependencies use pnpm for reproducible installs.',
        kind: 'preference', derivedFrom: ['d_checkpoint'],
      }], (await ctx.repo.readCurrent()).revision)),
    })
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => T + 1000 })
    const dreamId = run.stages[0].dreamId
    // Delay reject's revision read so accept completes its commit + review write first.
    const origCurrentRevision = ctx.repo.currentRevision.bind(ctx.repo)
    ctx.repo.currentRevision = async (...args) => { await sleep(150); return origCurrentRevision(...args) }
    let acc
    let rej
    try {
      // Start the accept first so it owns the review lock; the reject arrives
      // while accept is still committing and must wait, re-read and abort.
      const acceptPromise = acceptProposal({ repo: ctx.repo, dreamId, now: () => T + 2000 })
      await sleep(30)
      const rejectPromise = rejectProposal({ repo: ctx.repo, dreamId, reason: 'race reject', now: () => T + 2001 })
      ;[acc, rej] = await Promise.all([acceptPromise, rejectPromise])
    } finally {
      ctx.repo.currentRevision = origCurrentRevision
    }
    assertEqual(acc.ok, true, JSON.stringify(acc))
    assertEqual(rej.ok, false, JSON.stringify(rej))
    assertEqual(rej.status, 'conflict')
    const cur = await ctx.repo.readCurrent()
    const art = await readDreamArtifacts(ctx.root, dreamId)
    const job = ctx.repo.coordination.getJob(dreamId)
    assertEqual(cur.store.keys.filter((key) => key.status === 'active').length, 1, 'the accepted store write is kept')
    assertEqual(art.review.status, 'accepted')
    assertEqual(art.review.rejectedAt, null, 'the late reject did not overwrite the accepted review')
    assertEqual(art.review.acceptedRevision, cur.revision)
    assertEqual(job.status, 'applied')
  } finally {
    await ctx.dispose()
  }
})

test('B3-B followup P2: acceptProposal refuses a legacy review whose only op can never become active', async () => {
  const ctx = await tempRepo()
  try {
    const d1 = primaryDetail('d_s1', { content: 'Office deployment uses port 4100.', sessionId: 'sess-same' })
    const d2 = primaryDetail('d_s2', { content: 'Build runs pnpm install before testing.', sessionId: 'sess-same' })
    const k1 = activeKey('k_s1', 'Office deployment uses port 4100.', ['d_s1'])
    const k2 = activeKey('k_s2', 'Build runs pnpm install before testing.', ['d_s2'])
    await seedStore(ctx.repo, { details: [d1, d2], keys: [k1, k2] })
    const cur = await ctx.repo.readCurrent()
    const id = 'dream_distill_legacy_candidate'
    const patch = patchOf('distill', [{
      op: 'create_experience', tmpId: 'ce1', title: 'single-session candidate',
      situation: 'When deploying the service', insight: 'Use the documented port and install with pnpm.',
      outcome: 'It worked', action: 'Document the port.', limits: 'This repository only.',
      derivedFrom: [k1.id, k2.id],
    }], cur.revision)
    const validation = {
      ok: true, errors: [], warnings: [], autoMode: 'balanced',
      ops: [{ index: 0, op: 'create_experience', decision: 'review', opDef: patch.ops[0], reasons: ['low-confidence'], status: 'candidate', effects: { accept: [], review: [] } }],
      review: [{ opIndex: 0, op: 'create_experience', opDef: patch.ops[0], reasons: ['low-confidence'] }],
    }
    const review = {
      dreamId: id, stage: 'distill', status: 'pending', autoMode: 'balanced',
      baseRevision: cur.revision, originalBaseRevision: cur.revision, createdAt: T, updatedAt: T,
      summary: patch.summary, ops: validation.ops, pendingOpIndexes: [0], acceptedOpIndexes: [],
      rejectedOpIndexes: [], appliedOpIndexes: [], acceptableOpIndexes: [0], notAcceptableOpIndexes: [],
      inputIds: [], opInputs: { 0: [k1.id, k2.id] }, acceptedRevision: null, acceptedAt: null,
      acceptedByUserOpIndexes: [], rejectedAt: null, rejectReason: null,
    }
    await writeDreamArtifacts({ root: ctx.root, id, job: { id, status: 'awaiting_review', stage: 'distill' }, patch, validation, review })
    const res = await acceptProposal({ repo: ctx.repo, dreamId: id, now: () => T + 1000 })
    assertEqual(res.ok, false, JSON.stringify(res))
    assertEqual(res.errors[0].code, 'insufficient-evidence', JSON.stringify(res.errors))
    const after = await readDreamArtifacts(ctx.root, id)
    assertEqual(after.review.status, 'pending')
    assertEqual(after.review.acceptableOpIndexes, [], 'an inert candidate op is not offered as acceptable')
    // Nothing was committed: a candidate can never be user-activated.
    assertEqual((await ctx.repo.readCurrent()).store.experiences.length, 0)
  } finally {
    await ctx.dispose()
  }
})

test('B3-B followup P2: applyValidatedPatch refuses a forged plan that writes pin', async () => {
  const ctx = await tempRepo()
  try {
    const dA = primaryDetail('d_a', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    await seedStore(ctx.repo, { details: [dA] })
    const cur = await ctx.repo.readCurrent()
    const pinned = makeKey({
      title: 'forged', statement: 'Office deployment uses port 4100.', kind: 'fact', status: 'active',
      derivedFrom: ['d_a'], scope: { level: 'global' }, tags: [], importance: 5, pin: true,
    }, { id: 'k_forged', revision: 2, now: T + 1000 })
    const forged = {
      ok: true,
      ops: [{
        index: 0, op: 'create_key', decision: 'accept', opDef: { op: 'create_key', pin: true },
        effects: { accept: [{ kind: 'append', collection: 'keys', record: pinned, tmpId: 'n1' }], review: [] },
      }],
      review: [],
    }
    let error = null
    try {
      applyValidatedPatch(cur.store, forged)
    } catch (caught) {
      error = caught
    }
    assert(error !== null, 'a forged pin plan must not replay')
    assertEqual(error.code, 'apply-mismatch')
    assertEqual(cur.store.keys.length, 0)
  } finally {
    await ctx.dispose()
  }
})

/* ------------------------------------------------------------------------- */
/* B4-C4/P3: a cycle that did no work must not consume the re-arm signal     */
/* ------------------------------------------------------------------------- */

function configuredConfig(dir, overrides = {}) {
  return normalizeConfig({
    memoryDir: dir,
    v3Root: join(dir, 'v3'),
    memoryModelProvider: 'test-provider',
    memoryModelName: 'test-model',
    captureModelProvider: 'test-provider',
    captureModel: 'test-model',
    autoMode: 'balanced',
    autoDream: true,
    idleMinutes: 10,
    cooldownMinutes: 0,
    maxCyclesPerDay: 10,
    ...overrides,
  })
}

test('B4-C4/P3: blocked_no_model does not consume the fresh-capture re-arm; the L1 integrates once a model is configured', async () => {
  const noModel = await tempRepo({
    memoryModelProvider: '', memoryModelName: '',
    autoMode: 'balanced', autoDream: true, idleMinutes: 10, cooldownMinutes: 0, maxCyclesPerDay: 10,
  })
  try {
    const clock = { t: T }
    const d = primaryDetail('d_l1', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    await seedStore(noModel.repo, { details: [d] }, T)
    const { client } = fakeClient({
      integrate: async () => JSON.stringify(patchOf('integrate', [{
        op: 'create_key', tmpId: 'n1', statement: 'Office deployment uses port 4100.', kind: 'fact', derivedFrom: ['d_l1'],
      }], (await noModel.repo.readCurrent()).revision)),
      distill: async () => JSON.stringify(patchOf('distill', [], (await noModel.repo.readCurrent()).revision)),
    })
    const noModelScheduler = new DreamScheduler({
      repo: noModel.repo,
      config: noModel.config,
      runCycle: (args) => runDreamCycle({ repo: noModel.repo, config: noModel.config, client, trigger: args.trigger, stages: args.stages, now: () => clock.t }),
      now: () => clock.t,
      timers: false,
    })
    await noModelScheduler.noteActivity({ at: T, kind: 'turn', sessionId: 'sess-a' })
    clock.t = T + 600_000
    const blocked = await noModelScheduler.tick(clock.t)
    assertEqual(blocked.ran, false, JSON.stringify(blocked.reason))
    assertEqual(blocked.reason, 'blocked-no-model')
    assertEqual(noModel.repo.coordination.getDreamCursor().processedDetailIds, [])

    // The operator configures a model afterwards; the same store/scheduler
    // config is upgraded and a new scheduler instance uses it.
    const config = configuredConfig(noModel.dir)
    const scheduler = new DreamScheduler({
      repo: noModel.repo,
      config,
      runCycle: (args) => runDreamCycle({ repo: noModel.repo, config, client, trigger: args.trigger, stages: args.stages, now: () => clock.t }),
      now: () => clock.t,
      timers: false,
    })
    clock.t = T + 600_001
    const ran = await scheduler.tick(clock.t)
    assertEqual(ran.ran, true, `a blocked cycle must not consume the re-arm: ${JSON.stringify({ reason: ran.reason, error: ran.error })}`)
    assertEqual(ran.reason, 'completed', JSON.stringify({ error: ran.error, stages: ran.result?.stages }))
    const integrate = ran.result.stages.find((stage) => stage.stage === 'integrate')
    assertEqual(integrate.status, 'applied')
    assert(noModel.repo.coordination.getDreamCursor().processedDetailIds.includes('d_l1'), 'the fresh L1 is integrated')
    assertEqual((await noModel.repo.readCurrent()).store.keys.length, 1)
  } finally {
    await noModel.dispose()
  }
})

test('B4-C4/P3: paused_budget does not consume the fresh-capture re-arm; the L1 integrates once the budget allows it', async () => {
  const ctx = await tempRepo({
    autoMode: 'balanced', autoDream: true, idleMinutes: 10, cooldownMinutes: 0, maxCyclesPerDay: 10,
    maxDailyInputTokens: 1,
  })
  try {
    const clock = { t: T }
    const d = primaryDetail('d_budget', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    await seedStore(ctx.repo, { details: [d] }, T)
    ctx.repo.coordination.addUsage({
      at: T, stage: 'integrate', provider: 'test-provider', model: 'test-model',
      inputTokens: 100, outputTokens: 0, cacheTokens: 0, dreamId: null,
    })
    const { client } = fakeClient({
      integrate: async () => JSON.stringify(patchOf('integrate', [{
        op: 'create_key', tmpId: 'n1', statement: 'Office deployment uses port 4100.', kind: 'fact', derivedFrom: ['d_budget'],
      }], (await ctx.repo.readCurrent()).revision)),
      distill: async () => JSON.stringify(patchOf('distill', [], (await ctx.repo.readCurrent()).revision)),
    })
    const budgetedScheduler = new DreamScheduler({
      repo: ctx.repo,
      config: ctx.config,
      runCycle: (args) => runDreamCycle({ repo: ctx.repo, config: ctx.config, client, trigger: args.trigger, stages: args.stages, now: () => clock.t }),
      now: () => clock.t,
      timers: false,
    })
    await budgetedScheduler.noteActivity({ at: T, kind: 'turn', sessionId: 'sess-a' })
    clock.t = T + 600_000
    const paused = await budgetedScheduler.tick(clock.t)
    assertEqual(paused.ran, false, JSON.stringify(paused.reason))
    assertEqual(paused.reason, 'paused-budget')
    assertEqual(ctx.repo.coordination.getDreamCursor().processedDetailIds, [])

    // The operator raises the budget; the pending fresh L1 must still be there.
    const config = configuredConfig(ctx.dir, { maxDailyInputTokens: 0 })
    const scheduler = new DreamScheduler({
      repo: ctx.repo,
      config,
      runCycle: (args) => runDreamCycle({ repo: ctx.repo, config, client, trigger: args.trigger, stages: args.stages, now: () => clock.t }),
      now: () => clock.t,
      timers: false,
    })
    clock.t = T + 600_001
    const ran = await scheduler.tick(clock.t)
    assertEqual(ran.ran, true, `a paused cycle must not consume the re-arm: ${JSON.stringify({ reason: ran.reason, error: ran.error })}`)
    assertEqual(ran.result.stages.find((stage) => stage.stage === 'integrate').status, 'applied')
    assert(ctx.repo.coordination.getDreamCursor().processedDetailIds.includes('d_budget'))
  } finally {
    await ctx.dispose()
  }
})

test('B4-C4/P3: a crash-recovered queued distill-only job does not swallow fresh L1; the next idle period integrates it', async () => {
  const ctx = await tempRepo({ autoMode: 'balanced', autoDream: true, idleMinutes: 10, cooldownMinutes: 0, maxCyclesPerDay: 10 })
  try {
    const clock = { t: T }
    const dOne = primaryDetail('d_one', { content: 'Office deployment uses port 4100.', sessionId: 'sess-a' })
    const dTwo = primaryDetail('d_two', { content: 'Build runs pnpm install before testing.', sessionId: 'sess-b' })
    const kOne = activeKey('k_one', 'Office deployment uses port 4100.', ['d_one'])
    // A previous cycle processed d_one; the queued distill job has not touched L1.
    ctx.repo.coordination.setDreamCursor({
      processedDetailIds: ['d_one'], processedKeyIds: [], processedExperienceIds: [], revision: 1, at: T,
    })
    await seedStore(ctx.repo, { details: [dOne], keys: [kOne] }, T)
    // Fresh L1 captured after the previous idle period.
    await seedStore(ctx.repo, { details: [dTwo] }, T + 1000)
    await enqueueJob(ctx.repo, {
      kind: 'dream', stage: 'distill', trigger: 'idle',
      payload: { stages: ['distill'], trigger: 'idle' }, now: T,
    })
    const { client } = fakeClient({
      distill: async () => JSON.stringify(patchOf('distill', [], (await ctx.repo.readCurrent()).revision)),
      integrate: async () => JSON.stringify(patchOf('integrate', [{
        op: 'create_key', tmpId: 'n1', statement: 'Build runs pnpm install before testing.', kind: 'fact', derivedFrom: ['d_two'],
      }], (await ctx.repo.readCurrent()).revision)),
    })
    const scheduler = new DreamScheduler({
      repo: ctx.repo,
      config: ctx.config,
      runCycle: (args) => runDreamCycle({ repo: ctx.repo, config: ctx.config, client, trigger: args.trigger, stages: args.stages, now: () => clock.t }),
      now: () => clock.t,
      timers: false,
    })
    await scheduler.noteActivity({ at: T + 1000, kind: 'turn', sessionId: 'sess-b' })
    clock.t = T + 601_000
    const first = await scheduler.tick(clock.t)
    assertEqual(first.ran, true, JSON.stringify(first.reason))
    assertEqual(first.result.stages.map((stage) => stage.stage), ['distill'], 'the recovered queued job ran only distill')
    assertEqual(ctx.repo.coordination.getDreamCursor().processedDetailIds, ['d_one'], 'the distill-only cycle did not process L1')

    clock.t = T + 601_001
    const second = await scheduler.tick(clock.t)
    assertEqual(second.ran, true, `fresh L1 must still re-arm: ${JSON.stringify({ reason: second.reason, error: second.error })}`)
    const integrate = second.result.stages.find((stage) => stage.stage === 'integrate')
    assertEqual(integrate.status, 'applied')
    assert(ctx.repo.coordination.getDreamCursor().processedDetailIds.includes('d_two'), 'the fresh L1 is integrated afterwards')
  } finally {
    await ctx.dispose()
  }
})
