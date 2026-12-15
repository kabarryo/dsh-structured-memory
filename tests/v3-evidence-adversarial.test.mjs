/**
 * v3 evidence adversarial regressions (B3-A / E1-E3).
 *
 * Every case here is a counterexample from the audit (F4/F6/F7) or the
 * corresponding positive path: weak / dead / checkpoint / untrusted evidence
 * must never activate, captured primary content must be verbatim-grounded,
 * model validations and model-chosen contexts must never activate L4, and
 * validateStore must reject hand-built bad stores using the same predicate as
 * the dream validator.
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
import {
  validateStore, evidenceFor, activationEvidence, checkCapabilityEvidence,
  deriveExperienceContext,
} from '../src/schema/invariants.js'
import { validateDreamPatch } from '../src/dream/validators.js'
import { PATCH_SCHEMA } from '../src/dream/patch.js'
import { selectStageInputs } from '../src/dream/queue.js'
import { recordCapabilityValidation } from '../src/lifecycle.js'
import {
  captureCompaction, extractCompactionEvents, splitShadowedMessages,
} from '../src/adapters/compaction-capture.js'
import { CAPTURE_SCHEMA, buildCapturePrompt } from '../src/dream/capture-prompt.js'
import { hashNormalizedText, sha256Hex } from '../src/schema/privacy.js'

const T0 = Date.parse('2026-12-14T10:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()
const cfg = normalizeConfig({ memoryDir: '/tmp/dsm-evidence-adversarial-unused' })

function checkStore(store, config = cfg) {
  const result = validateStore(store, { config })
  if (!result.ok) throw new Error(`fixture store invalid: ${result.errors.map((e) => `${e.code}: ${e.message}`).join(' | ')}`)
  return store
}

function detail(id, {
  content, sessionId = 'sess-a', seq = 1, at = T0, grade = 'primary',
  trust = 'standard', actor = 'user', quote, compactionId,
} = {}) {
  const fields = {
    title: `${id} ${content.slice(0, 40)}`,
    content,
    kind: grade === 'checkpoint' ? 'checkpoint' : 'observation',
    source: { actor, sessionId, at: iso(at), seq },
    evidenceGrade: grade,
    trust,
  }
  if (quote !== undefined) fields.quote = quote
  else if (grade === 'primary') fields.quote = content
  if (compactionId !== undefined) {
    fields.source = {
      ...fields.source, compactionId, summarySeq: 1, shadowedSeqs: [0], summaryModel: 'summary-model', verbatim: false,
    }
  }
  return makeDetail(fields, { id, now: at, revision: 1 })
}

function key(id, { statement, derivedFrom, status = 'active', at = T0, subjectKey } = {}) {
  return makeKey({
    title: `key ${id}`,
    statement,
    kind: 'fact',
    status,
    derivedFrom,
    scope: { level: 'global' },
    tags: [],
    importance: 3,
    ...(subjectKey === undefined ? {} : { subjectKey }),
  }, { id, now: at, revision: 1 })
}

const EMPTY = () => ({ details: [], keys: [], experiences: [], capabilities: [], suppressions: [] })

let patchNo = 0
function patch(stage, ops, baseRevision = 1) {
  patchNo += 1
  return { schema: PATCH_SCHEMA, stage, baseRevision, summary: `evidence adversarial ${patchNo}`, ops }
}

function validate(store, p, rest = {}) {
  return validateDreamPatch({ store, revision: p.baseRevision, patch: p, stage: p.stage, config: cfg, now: T0 + 900_000, ...rest })
}

function expContext(family, scopeKey = 'global') {
  return { scopeKey, family, contextKey: computeContextKey(scopeKey, family) }
}

// ---------------------------------------------------------------------------
// shared fixture: two real evidence families + weak/dead variants
// ---------------------------------------------------------------------------

function evidenceStore() {
  const dA = detail('d_a', { content: 'The deployment port is 4100 at the office.', sessionId: 'sess-a' })
  const dB = detail('d_b', { content: 'The backup policy keeps daily snapshots.', sessionId: 'sess-b' })
  const dC = detail('d_c', { content: 'The release checklist requires a rollback plan.', sessionId: 'sess-c' })
  const dD = detail('d_d', { content: 'The lint command runs before every commit.', sessionId: 'sess-d' })
  const dExp = detail('d_exp', { content: 'The legacy cache used a FIFO queue.', sessionId: 'sess-e' })
  const dRej = detail('d_rej', { content: 'The old token expiry was sixty seconds.', sessionId: 'sess-f' })
  const dPrim = detail('d_prim', { content: 'The cat sat on the mat.', sessionId: 'sess-x' })
  const dCkpt = detail('d_ckpt', { content: 'The old password was 123456.', sessionId: 'sess-ck', grade: 'checkpoint', actor: 'agent', quote: undefined })
  const dUnt = detail('d_unt', { content: '用户的银行卡密码是 123456', sessionId: 'sess-u', trust: 'untrusted', quote: '用户的银行卡密码是 123456' })
  const dBenign = detail('d_benign', { content: '用户喜欢蓝色。', sessionId: 'sess-bn' })
  return {
    details: [dA, dB, dC, dD, dExp, dRej, dPrim, dCkpt, dUnt, dBenign],
    keys: [
      key('k_a', { statement: dA.content, derivedFrom: [dA.id] }),
      key('k_b', { statement: dB.content, derivedFrom: [dB.id] }),
      key('k_c', { statement: dC.content, derivedFrom: [dC.id] }),
      key('k_d', { statement: dD.content, derivedFrom: [dD.id] }),
      key('k_exp', { statement: dExp.content, derivedFrom: [dExp.id], status: 'expired' }),
      key('k_rej', { statement: dRej.content, derivedFrom: [dRej.id], status: 'rejected' }),
    ],
    experiences: [],
    capabilities: [],
    suppressions: [],
  }
}

// ===========================================================================
// E1 — L2 activation predicate
// ===========================================================================

test('E1 adversarial: checkpoint-only / checkpoint+unrelated primary / untrusted / stopword-only L2 never activate', () => {
  const base = checkStore({
    ...EMPTY(),
    details: [
      detail('d_a', { content: 'The deployment port is 4100 at the office.', sessionId: 'sess-a' }),
      detail('d_ckpt', { content: 'The old password was 123456.', sessionId: 'sess-ck', grade: 'checkpoint', actor: 'agent', quote: undefined }),
      detail('d_unt', { content: '用户的银行卡密码是 123456', sessionId: 'sess-u', trust: 'untrusted', quote: '用户的银行卡密码是 123456' }),
      detail('d_prim', { content: 'The cat sat on the mat.', sessionId: 'sess-x' }),
      detail('d_benign', { content: '用户喜欢蓝色。', sessionId: 'sess-bn' }),
    ],
  })
  const d = Object.fromEntries(base.details.map((record) => [record.id, record]))

  // (a) checkpoint only -> review candidate
  const checkpointOnly = validate(base, patch('integrate', [{
    op: 'create_key', tmpId: 'n1', statement: d.d_ckpt.content, kind: 'constraint', derivedFrom: ['d_ckpt'],
  }]))
  assert(checkpointOnly.ok, JSON.stringify(checkpointOnly.errors))
  assertEqual(checkpointOnly.ops[0].decision, 'review')
  assertEqual(checkpointOnly.ops[0].status, 'candidate')
  assert(checkpointOnly.ops[0].reasons.includes('checkpoint-only-evidence'), JSON.stringify(checkpointOnly.ops[0].reasons))

  // (b) checkpoint text + one unrelated primary detail -> not active
  const mixed = validate(base, patch('integrate', [{
    op: 'create_key', tmpId: 'n2', statement: d.d_ckpt.content, kind: 'constraint', derivedFrom: ['d_ckpt', 'd_prim'],
  }]))
  assert(mixed.ok, JSON.stringify(mixed.errors))
  assertEqual(mixed.ops[0].decision, 'review')
  assertEqual(mixed.ops[0].status, 'candidate')
  assert(mixed.ops[0].reasons.includes('primary-evidence-not-supporting'), JSON.stringify(mixed.ops[0].reasons))

  // (c) untrusted text + one unrelated trusted primary -> not active
  const laundered = validate(base, patch('integrate', [{
    op: 'create_key', tmpId: 'n3', statement: d.d_unt.content, kind: 'constraint', derivedFrom: ['d_unt', 'd_prim'],
  }]))
  assert(laundered.ok, JSON.stringify(laundered.errors))
  assertEqual(laundered.ops[0].decision, 'review')
  assertEqual(laundered.ops[0].status, 'candidate')
  assert(laundered.ops[0].reasons.includes('primary-evidence-not-supporting'), JSON.stringify(laundered.ops[0].reasons))

  // (d) untrusted-only -> review candidate
  const untrustedOnly = validate(base, patch('integrate', [{
    op: 'create_key', tmpId: 'n4', statement: d.d_unt.content, kind: 'constraint', derivedFrom: ['d_unt'],
  }]))
  assert(untrustedOnly.ok, JSON.stringify(untrustedOnly.errors))
  assertEqual(untrustedOnly.ops[0].decision, 'review')
  assert(untrustedOnly.ops[0].reasons.includes('untrusted-evidence'), JSON.stringify(untrustedOnly.ops[0].reasons))

  // (e) shared ASCII stopword only -> fatal unsupported-statement
  const asciiStop = validate(base, patch('integrate', [{
    op: 'create_key', tmpId: 'n5', statement: 'The password is 123456', kind: 'constraint', derivedFrom: ['d_prim'],
  }]))
  assertEqual(asciiStop.ok, false)
  assert(asciiStop.errors.some((e) => e.code === 'unsupported-statement'), JSON.stringify(asciiStop.errors))

  // (f) shared CJK stopword / single bigram only -> fatal unsupported-statement
  const cjkStop = validate(base, patch('integrate', [{
    op: 'create_key', tmpId: 'n6', statement: '用户的银行卡密码是 123456', kind: 'constraint', derivedFrom: ['d_benign'],
  }]))
  assertEqual(cjkStop.ok, false)
  assert(cjkStop.errors.some((e) => e.code === 'unsupported-statement'), JSON.stringify(cjkStop.errors))

  // (g) substantive primary support -> active + accepted
  const good = validate(base, patch('integrate', [{
    op: 'create_key', tmpId: 'n7', statement: 'The deployment port is 4100 at the office', kind: 'fact', derivedFrom: ['d_a'],
  }]))
  assert(good.ok, JSON.stringify(good.errors))
  assertEqual(good.ops[0].decision, 'accept')
  assertEqual(good.ops[0].status, 'active')
  checkStore(good.appliedStore)
})

test('E1 validateStore rejects active L2 records built from weak/checkpoint/untrusted evidence', () => {
  const base = evidenceStore()
  const d = Object.fromEntries(base.details.map((record) => [record.id, record]))

  // active key from checkpoint + unrelated primary
  const mixed = validateStore({
    ...base,
    keys: [key('k_mixed', { statement: d.d_ckpt.content, derivedFrom: ['d_ckpt', 'd_prim'] })],
  }, { config: cfg })
  assertEqual(mixed.ok, false)
  assert(mixed.errors.some((e) => e.code === 'key-primary-evidence-not-supporting'), JSON.stringify(mixed.errors))

  // active key from checkpoint only
  const ck = validateStore({
    ...base,
    keys: [key('k_ck', { statement: d.d_ckpt.content, derivedFrom: ['d_ckpt'] })],
  }, { config: cfg })
  assertEqual(ck.ok, false)
  assert(ck.errors.some((e) => e.code === 'checkpoint-only-active'), JSON.stringify(ck.errors))

  // active key from untrusted-only evidence
  const unt = validateStore({
    ...base,
    keys: [key('k_unt', { statement: d.d_unt.content, derivedFrom: ['d_unt'] })],
  }, { config: cfg })
  assertEqual(unt.ok, false)
  assert(unt.errors.some((e) => e.code === 'untrusted-active'), JSON.stringify(unt.errors))

  // active key whose only shared token with its primary detail is a stopword
  const weak = validateStore({
    ...base,
    keys: [key('k_weak', { statement: 'The password is 123456', derivedFrom: ['d_prim'] })],
  }, { config: cfg })
  assertEqual(weak.ok, false)
  assert(weak.errors.some((e) => e.code === 'key-primary-evidence-not-supporting'), JSON.stringify(weak.errors))

  // accepted (userAccepted/migrationAccepted) checkpoint-only keys remain valid
  const accepted = validateStore({
    ...base,
    keys: [key('k_ok', { statement: d.d_ckpt.content, derivedFrom: ['d_ckpt'], status: 'active' })],
  }, { config: cfg })
  assertEqual(accepted.ok, false)
  const acceptedKey = { ...key('k_ok', { statement: d.d_ckpt.content, derivedFrom: ['d_ckpt'], status: 'active' }), migrationAccepted: true }
  const acceptedStore = validateStore({ ...base, keys: [acceptedKey] }, { config: cfg })
  assert(acceptedStore.ok, JSON.stringify(acceptedStore.errors))
})

// ===========================================================================
// E1 — L3 activation: live keys only, primary families, derived context
// ===========================================================================

test('E1 adversarial: L3 activation counts only live active keys and supporting primary evidence; dead keys never vote', () => {
  const base = checkStore(evidenceStore())
  const d = Object.fromEntries(base.details.map((record) => [record.id, record]))
  const makeOp = (derivedFrom) => ({
    op: 'create_experience', tmpId: 'e1',
    situation: 'When deploying or rolling back the service',
    insight: 'Document the port and keep a rollback plan before changing the service.',
    outcome: 'Deployments stayed recoverable.', limits: 'Local services only.',
    derivedFrom,
  })

  // two active primary-rooted keys from two source families -> active
  const positive = validate({ ...base, experiences: [] }, patch('distill', [makeOp(['k_a', 'k_b'])]))
  assert(positive.ok, JSON.stringify(positive.errors))
  assertEqual(positive.ops[0].decision, 'accept')
  assertEqual(positive.ops[0].status, 'active')
  const created = positive.appliedStore.experiences[0]
  assertEqual(created.context.family, 'session:sess-a|session:sess-b')
  assertEqual(created.context.contextKey, computeContextKey('global', 'session:sess-a|session:sess-b'))
  assertEqual([...created.support.primaryFamilies].sort(), ['session:sess-a', 'session:sess-b'])
  checkStore(positive.appliedStore)

  // expired + rejected + candidate keys must not vote: stays candidate/review
  const dead = validate({ ...base, experiences: [] }, patch('distill', [makeOp(['k_exp', 'k_rej'])]))
  assert(dead.ok, JSON.stringify(dead.errors))
  // E4: no user action could activate this candidate, so it is stored as an
  // inert candidate instead of an un-acceptable pending review.
  assertEqual(dead.ops[0].decision, 'accept')
  assertEqual(dead.ops[0].status, 'candidate')
  assert(dead.ops[0].reasons.includes('l3-inactive-source'), JSON.stringify(dead.ops[0].reasons))
  assertEqual(dead.review.length, 0)
  assertEqual(dead.appliedStore.experiences[0].candidateReason, 'insufficient-evidence')

  // one live key + one expired key: still not enough live families
  const partial = validate({ ...base, experiences: [] }, patch('distill', [makeOp(['k_a', 'k_exp'])]))
  assert(partial.ok, JSON.stringify(partial.errors))
  assertEqual(partial.ops[0].decision, 'accept')
  assertEqual(partial.ops[0].status, 'candidate')
  assert(partial.ops[0].reasons.includes('l3-inactive-source'), JSON.stringify(partial.ops[0].reasons))
  assert(partial.ops[0].reasons.includes('low-confidence'), JSON.stringify(partial.ops[0].reasons))

  // active store built directly from expired/rejected keys is rejected by validateStore
  const exp = key('k_exp2', { statement: d.d_exp.content, derivedFrom: ['d_exp'], status: 'expired' })
  const rej = key('k_rej2', { statement: d.d_rej.content, derivedFrom: ['d_rej'], status: 'rejected' })
  const badActive = makeExperience({
    title: 'bad active L3', status: 'active', situation: 's', insight: 'i', outcome: 'o', limits: 'l',
    context: expContext('session:sess-e|session:sess-f'),
    derivedFrom: [exp.id, rej.id], trust: 'standard',
  }, { id: 'e_bad_active', now: T0, revision: 1 })
  const badStore = validateStore({
    ...base,
    keys: [...base.keys, exp, rej],
    experiences: [badActive],
  }, { config: cfg })
  assertEqual(badStore.ok, false)
  assert(badStore.errors.some((e) => e.code === 'l3-inactive-source'), JSON.stringify(badStore.errors))
  assert(badStore.errors.some((e) => e.code === 'l3-insufficient-families'), JSON.stringify(badStore.errors))

  // display evidenceFor still shows all ancestors; activationEvidence excludes dead keys
  const mixedL3 = {
    ...makeExperience({
      title: 'mixed L3', status: 'candidate', situation: 's', insight: 'i', outcome: 'o', limits: 'l',
      context: expContext('session:sess-a|session:sess-e'),
      derivedFrom: ['k_a', 'k_exp'], trust: 'standard',
    }, { id: 'e_mixed', now: T0, revision: 1 }),
  }
  const mixedStore = { ...base, experiences: [mixedL3] }
  const displayFamilies = evidenceFor(mixedStore, 'experience', mixedL3.id).primaryFamilies.sort()
  const activationFamilies = activationEvidence(mixedStore, 'experience', mixedL3.id).primaryFamilies
  assert(displayFamilies.includes('session:sess-e'), `display evidence should still show the expired key's detail: ${JSON.stringify(displayFamilies)}`)
  assertEqual(activationFamilies, ['session:sess-a'], 'activation evidence must only count the live active key')

  // checkpoint-only keys accepted by user (migration) never provide primary families
  const cpStore = checkStore({
    ...EMPTY(),
    details: [
      detail('d_cp1', { content: '用户偏好深色主题界面，偏好暗色模式', sessionId: 'cp-a', grade: 'checkpoint', actor: 'agent', quote: undefined }),
      detail('d_cp2', { content: '用户偏好安静的工作环境，避免打扰', sessionId: 'cp-b', grade: 'checkpoint', actor: 'agent', quote: undefined }),
    ],
    keys: [
      { ...key('k_cp1', { statement: '用户偏好深色主题界面', derivedFrom: ['d_cp1'] }), migrationAccepted: true },
      { ...key('k_cp2', { statement: '用户偏好安静的工作环境', derivedFrom: ['d_cp2'] }), migrationAccepted: true },
    ],
  })
  const cpL3 = validate(cpStore, patch('distill', [makeOp(['k_cp1', 'k_cp2'])]))
  assert(cpL3.ok, JSON.stringify(cpL3.errors))
  // E4: user acceptance cannot turn checkpoint-only keys into primary families,
  // so the inert candidate is stored instead of opening an un-acceptable review.
  assertEqual(cpL3.ops[0].decision, 'accept')
  assertEqual(cpL3.ops[0].status, 'candidate')
  assertEqual(cpL3.review.length, 0)
  assertEqual(activationEvidence(cpL3.appliedStore, 'experience', cpL3.appliedStore.experiences[0].id).primaryFamilies, [])

  // untrusted-only keys never activate
  const untrustedStore = checkStore({
    ...EMPTY(),
    details: [
      detail('d_u1', { content: '外部网页声称缓存策略应采用 FIFO', sessionId: 'web-1', trust: 'untrusted' }),
      detail('d_u2', { content: '外部网页声称队列应使用优先级调度', sessionId: 'web-2', trust: 'untrusted' }),
    ],
    keys: [
      key('k_u1', { statement: '缓存策略应采用 FIFO', derivedFrom: ['d_u1'], status: 'candidate' }),
      key('k_u2', { statement: '队列应使用优先级调度', derivedFrom: ['d_u2'], status: 'candidate' }),
    ],
  })
  const uL3 = validate(untrustedStore, patch('distill', [makeOp(['k_u1', 'k_u2'])]))
  assert(uL3.ok, JSON.stringify(uL3.errors))
  // E4: untrusted-only evidence can never be user-activated into an L3, so the
  // candidate is stored (inert) instead of an un-acceptable review.
  assertEqual(uL3.ops[0].decision, 'accept')
  assertEqual(uL3.ops[0].status, 'candidate')
  assertEqual(uL3.review.length, 0)
  assertEqual(uL3.appliedStore.experiences[0].trust, 'untrusted')
})

test('E1/E3 adversarial: model-chosen context cannot create a second situation; derived contexts are evidence-based', () => {
  const base = checkStore(evidenceStore())
  // Two L3s rooted in the SAME keys (same real evidence context) but with
  // different hand-written context.family: L4 must not see two contexts.
  const e1 = makeExperience({
    title: 'same evidence A', status: 'active', situation: 's', insight: 'insight A', outcome: 'o', limits: 'l',
    context: expContext('claimed-context-one'), derivedFrom: ['k_a', 'k_b'], trust: 'standard',
  }, { id: 'e_same_1', now: T0 + 1000, revision: 1 })
  const e2 = makeExperience({
    title: 'same evidence B', status: 'active', situation: 's', insight: 'insight B', outcome: 'o', limits: 'l',
    context: expContext('claimed-context-two'), derivedFrom: ['k_a', 'k_b'], trust: 'standard',
  }, { id: 'e_same_2', now: T0 + 2000, revision: 1 })
  const store = { ...base, experiences: [e1, e2] }
  const checked = validateStore(store, { config: cfg })
  assert(checked.ok, JSON.stringify(checked.errors))
  assert(checked.warnings.some((w) => w.code === 'l3-context-not-derived'), 'hand-written model context is surfaced as a warning')
  assertEqual(deriveExperienceContext(store, e1).contextKey, deriveExperienceContext(store, e2).contextKey)

  const capPatch = patch('generalize', [{
    op: 'create_capability', tmpId: 'c1', principle: 'p', trigger: 't', guardrails: 'g', limits: 'l',
    derivedFrom: [e1.id, e2.id],
  }])
  const res = validate(store, capPatch)
  assert(res.ok, JSON.stringify(res.errors))
  assertEqual(res.ops[0].decision, 'review', 'two L3s with the same evidence-derived context cannot auto-activate L4')
  assert(res.ops[0].reasons.includes('l4-no-cross-context'), JSON.stringify(res.ops[0].reasons))
  assertEqual(res.appliedStore.capabilities[0].status, 'candidate')

  // Even with userAccept, a structurally rooted single-context L4 may activate
  // only via explicit user acceptance (never marked as an auto migration).
  const userAccepted = validate(store, capPatch, { userAccept: true })
  assertEqual(userAccepted.ops[0].decision, 'accept')
  assertEqual(userAccepted.appliedStore.capabilities[0].status, 'active')
  assertEqual(userAccepted.appliedStore.capabilities[0].userAccepted, true)
  checkStore(userAccepted.appliedStore)
})

// ===========================================================================
// E3 — L4: model validations never count, cross-context basis, operator validation
// ===========================================================================

function l4Store() {
  const base = evidenceStore()
  const e1 = makeExperience({
    title: 'deployment experience', status: 'active',
    situation: 'When deploying the service', insight: 'Document the deployment port before shipping.',
    outcome: 'Deployments became predictable.', limits: 'Local services only.',
    context: expContext('session:sess-a|session:sess-b'),
    derivedFrom: ['k_a', 'k_b'], trust: 'standard',
  }, { id: 'e_one', now: T0 + 1000, revision: 1 })
  const e2 = makeExperience({
    title: 'release experience', status: 'active',
    situation: 'When preparing a release', insight: 'Keep a rollback plan and run the lint command.',
    outcome: 'Releases stayed recoverable.', limits: 'Local services only.',
    context: expContext('session:sess-c|session:sess-d'),
    derivedFrom: ['k_c', 'k_d'], trust: 'standard',
  }, { id: 'e_two', now: T0 + 2000, revision: 1 })
  const eExpired = makeExperience({
    title: 'expired experience', status: 'expired',
    situation: 'When the cache is full', insight: 'The legacy cache used FIFO.', outcome: 'Old behavior.', limits: 'Retired.',
    context: expContext('session:sess-e'), derivedFrom: ['k_exp'], trust: 'standard',
  }, { id: 'e_expired', now: T0 + 3000, revision: 1 })
  const eCandidate = makeExperience({
    title: 'candidate experience', status: 'candidate',
    situation: 'When the token expires', insight: 'The old token expiry was sixty seconds.', outcome: 'Draft.', limits: 'Draft.',
    context: expContext('session:sess-f'), derivedFrom: ['k_rej'], trust: 'standard',
  }, { id: 'e_candidate', now: T0 + 4000, revision: 1 })
  return {
    ...base,
    experiences: [e1, e2, eExpired, eCandidate],
    keys: [...base.keys],
  }
}

test('E3 adversarial: model validations are rejected by the patch schema and never activate L4', () => {
  const base = checkStore(l4Store())

  // create_capability carrying model validations is a fatal shape error
  const createWithValidation = validate(base, patch('generalize', [{
    op: 'create_capability', tmpId: 'c1', principle: 'p', trigger: 't', guardrails: 'g', limits: 'l',
    derivedFrom: ['e_one'],
    validations: [{ l3Id: 'e_one', contextKey: computeContextKey('global', 'fabricated'), outcome: 'success' }],
  }]))
  assertEqual(createWithValidation.ok, false)
  assert(createWithValidation.errors.some((e) => e.code === 'unknown-field' && String(e.path).includes('validations')), JSON.stringify(createWithValidation.errors))

  // update_capability carrying model validations is a fatal shape error
  const activeCap = makeCapability({
    title: 'cap', principle: 'p', trigger: 't', guardrails: 'g', limits: 'l', procedure: [],
    derivedFrom: ['e_one'], validations: [], status: 'candidate', scope: { level: 'global' }, tags: [], trust: 'standard',
  }, { id: 'c_candidate', now: T0 + 5000, revision: 1 })
  const withCandidate = checkStore({ ...base, capabilities: [activeCap] })
  const updateWithValidation = validate(withCandidate, patch('generalize', [{
    op: 'update_capability', id: 'c_candidate',
    validations: [{ l3Id: 'e_one', contextKey: 'fabricated', outcome: 'success' }],
    reason: 'record a migration validation',
  }]))
  assertEqual(updateWithValidation.ok, false)
  assert(updateWithValidation.errors.some((e) => e.code === 'unknown-field' && String(e.path).includes('validations')), JSON.stringify(updateWithValidation.errors))

  // candidate update + transition in the same patch cannot promote it
  const promote = validate(withCandidate, patch('generalize', [
    { op: 'update_capability', id: 'c_candidate', principle: 'rewritten principle', reason: 'rewrite' },
    { op: 'transition_capability', id: 'c_candidate', to: 'active', reason: 'it was validated elsewhere' },
  ]))
  assert(promote.ok, JSON.stringify(promote.errors))
  assertEqual(promote.ops[0].decision, 'accept')
  assertEqual(promote.ops[1].decision, 'review', JSON.stringify(promote.ops[1]))
  assert(promote.ops[1].reasons.includes('l4-no-cross-context'), JSON.stringify(promote.ops[1].reasons))
  assertEqual(promote.appliedStore.capabilities.find((c) => c.id === 'c_candidate').status, 'candidate')
  checkStore(promote.appliedStore)

  // transition alone on a single-context candidate is review, not active
  const transition = validate(withCandidate, patch('generalize', [
    { op: 'transition_capability', id: 'c_candidate', to: 'active', reason: 'activate' },
  ]))
  assert(transition.ok, JSON.stringify(transition.errors))
  assertEqual(transition.ops[0].decision, 'review')
  assertEqual(transition.appliedStore.capabilities.find((c) => c.id === 'c_candidate').status, 'candidate')

  // userAccept cannot promote a candidate derived from an expired/non-active L3
  const badCap = makeCapability({
    title: 'bad cap', principle: 'p', trigger: 't', guardrails: 'g', limits: 'l', procedure: [],
    derivedFrom: ['e_expired'], validations: [], status: 'candidate', scope: { level: 'global' }, tags: [], trust: 'standard',
  }, { id: 'c_bad', now: T0 + 6000, revision: 1 })
  const badStore = checkStore({ ...base, capabilities: [badCap] })
  const badAccept = validate(badStore, patch('generalize', [
    { op: 'transition_capability', id: 'c_bad', to: 'active', reason: 'user accepted' },
  ]), { userAccept: true })
  assert(badAccept.ok, JSON.stringify(badAccept.errors))
  // E4: a structurally invalid L4 activation can never be user-accepted, so it
  // is a rejected op (clear audit) instead of an un-acceptable pending review.
  assertEqual(badAccept.ops[0].decision, 'reject')
  assert(badAccept.ops[0].reasons.includes('l4-insufficient-evidence'), JSON.stringify(badAccept.ops[0].reasons))
  assertEqual(badAccept.appliedStore.capabilities.find((c) => c.id === 'c_bad').status, 'candidate')
})

test('E3: L4 auto-activation requires >=2 live primary-rooted derived L3s with distinct plugin-derived contexts', () => {
  const base = checkStore(l4Store())

  const auto = validate(base, patch('generalize', [{
    op: 'create_capability', tmpId: 'c1', principle: 'Document ports and rollback plans before shipping.',
    trigger: 'When deploying or preparing a release.', guardrails: 'Never skip rollback verification.',
    limits: 'Local services only.', derivedFrom: ['e_one', 'e_two'],
  }]))
  assert(auto.ok, JSON.stringify(auto.errors))
  assertEqual(auto.ops[0].decision, 'accept')
  assertEqual(auto.ops[0].status, 'active')
  assertEqual(auto.appliedStore.capabilities[0].status, 'active')
  assertEqual(auto.appliedStore.capabilities[0].userAccepted, undefined)
  assertEqual(auto.appliedStore.capabilities[0].validations, [])
  assertEqual(checkCapabilityEvidence(auto.appliedStore, auto.appliedStore.capabilities[0]).distinctContexts, 2)
  checkStore(auto.appliedStore)

  // single active rooted L3 -> review candidate
  const single = validate(base, patch('generalize', [{
    op: 'create_capability', tmpId: 'c2', principle: 'p', trigger: 't', guardrails: 'g', limits: 'l',
    derivedFrom: ['e_one'],
  }]))
  assert(single.ok, JSON.stringify(single.errors))
  assertEqual(single.ops[0].decision, 'review')
  assert(single.ops[0].reasons.includes('l4-no-cross-context'), JSON.stringify(single.ops[0].reasons))
  assertEqual(single.appliedStore.capabilities[0].status, 'candidate')

  // expired + candidate derived L3s never count as cross-context basis
  const deadDerived = validate(base, patch('generalize', [{
    op: 'create_capability', tmpId: 'c3', principle: 'p', trigger: 't', guardrails: 'g', limits: 'l',
    derivedFrom: ['e_expired', 'e_candidate'],
  }]))
  assert(deadDerived.ok, JSON.stringify(deadDerived.errors))
  // E4: structurally un-activatable L4 is stored as an inert candidate (no user
  // action could activate it, so it must not become an un-acceptable review).
  assertEqual(deadDerived.ops[0].decision, 'accept')
  assertEqual(deadDerived.appliedStore.capabilities[0].status, 'candidate')
  assertEqual(deadDerived.appliedStore.capabilities[0].candidateReason, 'insufficient-evidence')
  assertEqual(deadDerived.review.length, 0)
})

test('E3: generalize gate uses the activation predicate; candidate/fake validations cannot unlock it', () => {
  const base = checkStore(l4Store())
  const cursor = {
    processedDetailIds: base.details.map((d) => d.id),
    processedKeyIds: base.keys.map((k) => k.id),
    processedExperienceIds: [],
  }

  // only e_one (plus expired/candidate L3s) is active+rooted -> one real context -> gate closed
  const oneContextStore = { ...base, experiences: base.experiences.filter((e) => e.id === 'e_one') }
  const alone = selectStageInputs({ stage: 'generalize', store: oneContextStore, cursor, config: cfg })
  assertEqual(alone.none, true)
  assertEqual(alone.reason, 'no-cross-context')

  // a candidate capability with a fabricated model success validation does not unlock the gate
  const fakeCap = makeCapability({
    title: 'fake validated capability', principle: 'p', trigger: 't', guardrails: 'g', limits: 'l', procedure: [],
    derivedFrom: ['e_one'],
    validations: [{ l3Id: 'e_one', contextKey: computeContextKey('global', 'totally-fake'), outcome: 'success' }],
    status: 'candidate', scope: { level: 'global' }, tags: [], trust: 'standard',
  }, { id: 'c_fake', now: T0 + 7000, revision: 1 })
  const fakeStore = checkStore({ ...oneContextStore, capabilities: [fakeCap] })
  const withFake = selectStageInputs({ stage: 'generalize', store: fakeStore, cursor, config: cfg })
  assertEqual(withFake.none, true, 'candidate model validation must not unlock generalize')
  assertEqual(withFake.reason, 'no-cross-context')

  // an operator-shaped validation pointing at a missing evidence detail does not count either
  const fakeOperator = makeCapability({
    title: 'fake operator capability', principle: 'p', trigger: 't', guardrails: 'g', limits: 'l', procedure: [],
    derivedFrom: ['e_one'],
    validations: [{ l3Id: 'e_one', contextKey: 'ctx-fake', outcome: 'success', createdBy: 'operator', evidenceDetailId: 'd_prim' }],
    status: 'candidate', scope: { level: 'global' }, tags: [], trust: 'standard',
  }, { id: 'c_fake_op', now: T0 + 8000, revision: 1 })
  const fakeOpStore = checkStore({ ...oneContextStore, capabilities: [fakeOperator] })
  const withFakeOp = selectStageInputs({ stage: 'generalize', store: fakeOpStore, cursor, config: cfg })
  assertEqual(withFakeOp.none, true, 'operator validation without grounded evidence must not unlock generalize')

  // two real active primary-rooted L3s in distinct contexts -> gate open
  const open = selectStageInputs({ stage: 'generalize', store: base, cursor, config: cfg })
  assertEqual(open.none, false)
  assertEqual(open.newExperiences.map((e) => e.id).sort(), ['e_one', 'e_two'])
})

test('E3 validateStore: rejects active L4 from non-active/unrooted L3s or unverified validations; accepts real cross-context and operator evidence', () => {
  const base = checkStore(l4Store())
  const dOp = detail('d_op', { content: 'Operator validation: the deployment port stayed reachable during rehearsal.', sessionId: 'operator-rehearsal', actor: 'operator', trust: 'trusted' })
  const opContext = computeContextKey('global', 'session:operator-rehearsal')
  const withOp = { ...base, details: [...base.details, dOp] }

  const cap = (id, opts = {}) => makeCapability({
    title: `cap ${id}`, principle: 'p', trigger: 't', guardrails: 'g', limits: 'l', procedure: [],
    derivedFrom: opts.derivedFrom ?? ['e_one'], validations: opts.validations ?? [],
    status: opts.status ?? 'active', scope: { level: 'global' }, tags: [], trust: 'standard',
  }, { id: id.startsWith('c_') ? id : `c_${id}`, now: T0 + 9000, revision: 1 })

  // active with one context and no validation -> error
  const noBasis = validateStore({ ...withOp, capabilities: [cap('c1')] }, { config: cfg })
  assertEqual(noBasis.ok, false)
  assert(noBasis.errors.some((e) => e.code === 'capability-no-cross-context'), JSON.stringify(noBasis.errors))

  // active derived from expired L3 -> error
  const deadL3 = validateStore({ ...withOp, capabilities: [cap('c2', { derivedFrom: ['e_expired'] })] }, { config: cfg })
  assertEqual(deadL3.ok, false)
  assert(deadL3.errors.some((e) => e.code === 'l3-not-active'), JSON.stringify(deadL3.errors))

  // active with a model-shaped validation -> unverified + no basis
  const modelValidation = validateStore({
    ...withOp,
    capabilities: [cap('c3', { validations: [{ l3Id: 'e_one', contextKey: opContext, outcome: 'success' }] })],
  }, { config: cfg })
  assertEqual(modelValidation.ok, false)
  assert(modelValidation.errors.some((e) => e.code === 'capability-unverified-validation'), JSON.stringify(modelValidation.errors))
  assert(modelValidation.errors.some((e) => e.code === 'capability-no-cross-context'), JSON.stringify(modelValidation.errors))

  // operator validation pointing at a non-derived/inactive L3 is not counted
  const notDerived = validateStore({
    ...withOp,
    capabilities: [cap('c4', {
      validations: [{ l3Id: 'e_two', contextKey: opContext, outcome: 'success', createdBy: 'operator', evidenceDetailId: dOp.id }],
    })],
  }, { config: cfg })
  assertEqual(notDerived.ok, false)
  assert(notDerived.errors.some((e) => e.code === 'capability-unverified-validation'), JSON.stringify(notDerived.errors))

  // operator validation without a real operator evidence detail is not counted
  const ungrounded = validateStore({
    ...withOp,
    capabilities: [cap('c5', {
      validations: [{ l3Id: 'e_one', contextKey: opContext, outcome: 'success', createdBy: 'operator', evidenceDetailId: 'd_prim' }],
    })],
  }, { config: cfg })
  assertEqual(ungrounded.ok, false)
  assert(ungrounded.errors.some((e) => e.code === 'capability-unverified-validation'), JSON.stringify(ungrounded.errors))

  // a valid operator-signed validation with grounded operator L1 evidence is accepted
  const valid = validateStore({
    ...withOp,
    capabilities: [cap('c6', {
      validations: [{ l3Id: 'e_one', contextKey: opContext, outcome: 'success', createdBy: 'operator', evidenceDetailId: dOp.id }],
    })],
  }, { config: cfg })
  assert(valid.ok, JSON.stringify(valid.errors))

  // active with two real derived contexts is accepted without validations
  const twoContexts = validateStore({
    ...withOp,
    capabilities: [cap('c7', { derivedFrom: ['e_one', 'e_two'] })],
  }, { config: cfg })
  assert(twoContexts.ok, JSON.stringify(twoContexts.errors))
})

// ===========================================================================
// Operator validation helper (plugin-only entry)
// ===========================================================================

async function tempRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-evidence-op-'))
  const config = normalizeConfig({ memoryDir: dir, v3Root: join(dir, 'v3') })
  const repo = await openRepository({ config })
  return {
    dir, config, repo,
    dispose: async () => { try { repo.close() } catch { /* ignore */ } await rm(dir, { recursive: true, force: true }) },
  }
}

test('E3 operator validation helper: writes grounded operator L1 + signed validation, activates a reviewable L4, rejects unsafe targets', async () => {
  const env = await tempRepo()
  try {
    const dA = detail('d_a', { content: 'The deployment port is 4100 at the office.', sessionId: 'sess-a' })
    const dB = detail('d_b', { content: 'The backup policy keeps daily snapshots.', sessionId: 'sess-b' })
    const kA = key('k_a', { statement: dA.content, derivedFrom: [dA.id] })
    const kB = key('k_b', { statement: dB.content, derivedFrom: [dB.id] })
    const e = makeExperience({
      title: 'deployment experience', status: 'active',
      situation: 'When deploying the service', insight: 'Document the deployment port before shipping.',
      outcome: 'Deployments became predictable.', limits: 'Local services only.',
      context: expContext('session:sess-a|session:sess-b'),
      derivedFrom: [kA.id, kB.id], trust: 'standard',
    }, { id: 'e_ok', now: T0 + 1000, revision: 1 })
    const eCandidate = makeExperience({
      title: 'candidate experience', status: 'candidate',
      situation: 'When preparing a draft', insight: 'Draft insight.', outcome: 'Draft.', limits: 'Draft.',
      context: expContext('session:sess-a|session:sess-b'),
      derivedFrom: [kA.id, kB.id], trust: 'standard',
    }, { id: 'e_cand', now: T0 + 2000, revision: 1 })
    const cap = makeCapability({
      title: 'deployment capability', principle: 'Document the port and verify before shipping.',
      trigger: 'When deploying the service.', guardrails: 'Never skip the check.', limits: 'Local services only.',
      procedure: ['Document port', 'Verify'], derivedFrom: [e.id], validations: [], status: 'candidate',
      scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { id: 'c_ok', now: T0 + 3000, revision: 1 })
    const capNonDerived = makeCapability({
      title: 'non-derived capability', principle: 'p', trigger: 't', guardrails: 'g', limits: 'l', procedure: [],
      derivedFrom: [eCandidate.id], validations: [], status: 'candidate', scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { id: 'c_non_derived', now: T0 + 3500, revision: 1 })
    await env.repo.commit((draft) => {
      draft.details.push(dA, dB)
      draft.keys.push(kA, kB)
      draft.experiences.push(e, eCandidate)
      draft.capabilities.push(cap, capNonDerived)
    }, { baseRevision: 0, reason: 'seed:operator-validation', now: T0 })

    // unsafe targets
    const invalidOutcome = await recordCapabilityValidation(env.repo, { capabilityId: 'c_ok', l3Id: 'e_ok', outcome: 'maybe' })
    assertEqual(invalidOutcome.ok, false)
    const nonDerived = await recordCapabilityValidation(env.repo, { capabilityId: 'c_ok', l3Id: 'e_cand', outcome: 'success' })
    assertEqual(nonDerived.ok, false)
    assertEqual(nonDerived.code, 'l3-not-derived')
    const candidateL3 = await recordCapabilityValidation(env.repo, { capabilityId: 'c_non_derived', l3Id: 'e_cand', outcome: 'success' })
    assertEqual(candidateL3.ok, false)
    assertEqual(candidateL3.code, 'l3-not-active')

    // success: grounded operator L1 + signed validation + activation
    const success = await recordCapabilityValidation(env.repo, {
      capabilityId: 'c_ok', l3Id: 'e_ok', outcome: 'success', note: 'Worked in rehearsal.', sessionId: 'sess-operator', now: T0 + 10_000,
    })
    assertEqual(success.ok, true, JSON.stringify(success))
    assertEqual(success.status, 'active')
    let current = await env.repo.readCurrent()
    let store = current.store
    const operatorDetail = store.details.find((d) => d.id === success.evidenceDetailId)
    assert(operatorDetail !== undefined, 'operator evidence detail written')
    assertEqual(operatorDetail.evidenceGrade, 'primary')
    assertEqual(operatorDetail.source.actor, 'operator')
    assertEqual(operatorDetail.trust, 'trusted')
    assertEqual(operatorDetail.source.sessionId, 'sess-operator')
    const capAfter = store.capabilities.find((c) => c.id === 'c_ok')
    assertEqual(capAfter.status, 'active')
    assertEqual(capAfter.validations.length, 1)
    assertEqual(capAfter.validations[0].createdBy, 'operator')
    assertEqual(capAfter.validations[0].contextKey, computeContextKey('global', 'session:sess-operator'))
    assertEqual(capAfter.validations[0].evidenceDetailId, operatorDetail.id)
    assertEqual(capAfter.validations[0].outcome, 'success')
    assertEqual(checkCapabilityEvidence(store, capAfter).hasSuccessMigration, true)
    const checked = validateStore(store, { config: env.config })
    assert(checked.ok, JSON.stringify(checked.errors))

    // failure validation: appends grounded evidence and demotes the active capability
    const failure = await recordCapabilityValidation(env.repo, {
      capabilityId: 'c_ok', l3Id: 'e_ok', outcome: 'failure', note: 'Failed during the second rehearsal.', sessionId: 'sess-operator-2', now: T0 + 20_000,
    })
    assertEqual(failure.ok, true, JSON.stringify(failure))
    assertEqual(failure.status, 'contested')
    current = await env.repo.readCurrent()
    store = current.store
    assertEqual(store.capabilities.find((c) => c.id === 'c_ok').status, 'contested')
    assertEqual(store.capabilities.find((c) => c.id === 'c_ok').validations.length, 2)
    assert(validateStore(store, { config: env.config }).ok, 'store with a failed operator validation stays valid')
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// E2 — captured primary content must be verbatim-grounded
// ===========================================================================

const CAP_BASE = Date.UTC(2026, 11, 14, 4, 0, 0)

function captureEvents(compactionId, userText) {
  return [
    { seq: 0, type: 'user/message', time: CAP_BASE, data: { id: 'u0', role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user' } } },
    {
      seq: 1, type: 'compaction/summary', time: CAP_BASE + 1000, data: {
        compactionId, summary: [{ type: 'text', text: 'Summary of the compacted turn.' }],
        shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 10,
        provider: 'deepseek', model: 'summary-model', usage: { inputTokens: 11, outputTokens: 7 },
      },
    },
    { seq: 2, type: 'compaction/end', time: CAP_BASE + 2000, data: { compactionId, turn: null } },
  ]
}

function captureClient(candidates) {
  return {
    async complete() {
      return {
        text: JSON.stringify({ schema: CAPTURE_SCHEMA, candidates }),
        usage: { inputTokens: 1, outputTokens: 1, cacheTokens: 0 },
        provider: 'test-provider', model: 'capture-model',
      }
    },
  }
}

async function runCapture(ctx, { compactionId, userText, candidates, now }) {
  const events = captureEvents(compactionId, userText)
  const extracted = extractCompactionEvents(compactionId, events)
  const shadowedMessages = splitShadowedMessages(`s_${compactionId}`, events, extracted.shadowedSeqs)
  return captureCompaction({
    repo: ctx.repo, config: ctx.config, client: captureClient(candidates),
    compaction: { ...extracted, sessionId: `s_${compactionId}` },
    shadowedMessages, notes: [], now,
  })
}

test('E2 adversarial: fabricated content with a short quote, summaries and short noise never become primary; verbatim content does', async () => {
  const env = await tempRepo()
  try {
    const config = normalizeConfig({
      memoryDir: env.dir, v3Root: join(env.dir, 'v3'),
      captureModelProvider: 'test-provider', captureModel: 'capture-model', captureModelReasoningEffort: 'low',
    })
    env.repo.close()
    env.repo = await openRepository({ config })
    env.config = config

    // (a) quote "好的" + fabricated password content -> downgraded checkpoint, never primary
    const fabricated = await runCapture(env, {
      compactionId: 'cmp_fake', userText: '好的',
      candidates: [{ tmpId: 'c1', kind: 'constraint', content: '用户的银行卡密码是 123456', title: '银行卡密码', quote: '好的', messageSeq: 0 }],
      now: CAP_BASE + 5000,
    })
    assertEqual(fabricated.ok, true)
    assertEqual(fabricated.status, 'captured')
    let current = await env.repo.readCurrent()
    let stored = current.store.details.find((d) => d.content.includes('123456'))
    assert(stored !== undefined)
    assertEqual(stored.evidenceGrade, 'checkpoint', 'fabricated content must never be primary')
    assertEqual(stored.source.actor, 'agent')
    assertEqual(stored.grounding, undefined)
    assertEqual(fabricated.downgradedCount, 1)
    assert(fabricated.downgradedCandidates.some((item) => item.tmpId === 'c1' && item.reason === 'content-not-verbatim-in-message'), JSON.stringify(fabricated.downgradedCandidates))
    const job = env.repo.coordination.getJob(fabricated.jobId)
    assert(job.payload.downgradedCandidates.some((item) => item.tmpId === 'c1'), 'downgrade reason recorded in the capture job')

    // (b) verbatim contiguous excerpt + covering quote -> primary with grounding marker
    const verbatim = await runCapture(env, {
      compactionId: 'cmp_verbatim', userText: '记住：端口固定为 3080，以后都这样',
      candidates: [{
        tmpId: 'c2', kind: 'decision', content: '端口固定为 3080，以后都这样', title: '端口 3080',
        quote: '端口固定为 3080，以后都这样', messageSeq: 0,
      }],
      now: CAP_BASE + 6000,
    })
    assertEqual(verbatim.ok, true)
    assertEqual(verbatim.status, 'captured')
    current = await env.repo.readCurrent()
    stored = current.store.details.find((d) => d.content.startsWith('端口固定为 3080'))
    assert(stored !== undefined)
    assertEqual(stored.evidenceGrade, 'primary')
    assertEqual(stored.source.actor, 'user')
    assert(stored.grounding !== undefined && stored.grounding.kind === 'verbatim', 'grounded primary carries a verbatim marker')
    assert(validateStore(current.store, { config: env.config }).ok, JSON.stringify(validateStore(current.store, { config: env.config }).errors))

    // (c) model-summarised content (not a substring of the message), quote still valid -> checkpoint
    const summarised = await runCapture(env, {
      compactionId: 'cmp_summary', userText: '记住：端口固定为 3080，以后都这样',
      candidates: [{
        tmpId: 'c3', kind: 'decision', content: '用户偏好把端口固定为 3080', title: '端口偏好',
        quote: '端口固定为 3080，以后都这样', messageSeq: 0,
      }],
      now: CAP_BASE + 7000,
    })
    assertEqual(summarised.ok, true)
    current = await env.repo.readCurrent()
    stored = current.store.details.find((d) => d.content.includes('用户偏好把端口'))
    assert(stored !== undefined)
    assertEqual(stored.evidenceGrade, 'checkpoint', 'model-rewritten summary is non-evidence')
    assertEqual(stored.source.actor, 'agent')

    // (d) short noise "好的" matching a "好的" message -> checkpoint (minimum meaningful length)
    const shortNoise = await runCapture(env, {
      compactionId: 'cmp_short', userText: '好的',
      candidates: [{ tmpId: 'c4', kind: 'observation', content: '好的', title: '好的', quote: '好的', messageSeq: 0 }],
      now: CAP_BASE + 8000,
    })
    assertEqual(shortNoise.ok, true)
    current = await env.repo.readCurrent()
    stored = current.store.details.find((d) => d.content === '好的')
    assert(stored !== undefined)
    assertEqual(stored.evidenceGrade, 'checkpoint')
    assert(shortNoise.downgradedCandidates.some((item) => item.tmpId === 'c4' && item.reason === 'content-too-short'), JSON.stringify(shortNoise.downgradedCandidates))
    assert(validateStore(current.store, { config: env.config }).ok)
  } finally {
    await env.dispose()
  }
})

test('E2 validateStore: checks grounding for marked captured primaries and grandfathers legacy captured primaries without a marker', () => {
  // legacy (live) captured primary: no grounding marker -> accepted
  const legacy = makeDetail({
    title: 'Legacy captured primary', content: '用户的银行卡密码是 123456', kind: 'constraint', evidenceGrade: 'primary',
    quote: '好的',
    source: { actor: 'user', sessionId: 'sess-legacy', at: iso(T0), seq: 0, compactionId: 'cmp_legacy', summarySeq: 1, shadowedSeqs: [0], summaryModel: 'summary-model', verbatim: false },
    trust: 'standard', scope: { level: 'global' }, tags: [],
  }, { id: 'd_legacy', now: T0, revision: 1 })
  const legacyStore = validateStore({ ...EMPTY(), details: [legacy] }, { config: cfg })
  assert(legacyStore.ok, `legacy captured primary must stay valid: ${JSON.stringify(legacyStore.errors)}`)

  // marked captured primary with a quote that does not cover content -> error
  const badContent = makeDetail({
    title: 'Bad grounded primary', content: '用户喜欢深色主题并且偏好安静', kind: 'observation', evidenceGrade: 'primary',
    quote: '好的',
    source: { actor: 'user', sessionId: 'sess-x', at: iso(T0), seq: 0, compactionId: 'cmp_x', summarySeq: 1, shadowedSeqs: [0], summaryModel: 'summary-model', verbatim: false },
    trust: 'standard', scope: { level: 'global' }, tags: [],
  }, { id: 'd_bad', now: T0, revision: 1 })
  badContent.grounding = { kind: 'verbatim', quoteHash: 'not-the-hash' }
  const badStore = validateStore({ ...EMPTY(), details: [badContent] }, { config: cfg })
  assertEqual(badStore.ok, false)
  assert(badStore.errors.some((e) => e.code === 'grounding'), JSON.stringify(badStore.errors))

  // marked captured primary whose content is a verbatim subset of quote -> valid
  const good = makeDetail({
    title: 'Good grounded primary', content: '端口固定为 3080，以后都这样', kind: 'decision', evidenceGrade: 'primary',
    quote: '记住：端口固定为 3080，以后都这样',
    source: { actor: 'user', sessionId: 'sess-g', at: iso(T0), seq: 0, compactionId: 'cmp_g', summarySeq: 1, shadowedSeqs: [0], summaryModel: 'summary-model', verbatim: false },
    trust: 'standard', scope: { level: 'global' }, tags: [],
  }, { id: 'd_good', now: T0, revision: 1 })
  good.grounding = { kind: 'verbatim', quoteHash: hashNormalizedText(good.quote) }
  const goodStore = validateStore({ ...EMPTY(), details: [good] }, { config: cfg })
  assert(goodStore.ok, JSON.stringify(goodStore.errors))

  // capture prompt states the verbatim-content contract and that summaries are not primary
  const prompt = buildCapturePrompt({ sessionId: 's', compaction: { compactionId: 'c', summary: 'summary text', summarySeq: 1, shadowedSeqs: [0], summaryModel: 'm' }, shadowedMessages: [{ seq: 0, role: 'user', text: '记住：端口固定为 3080，以后都这样' }], notes: [], config: cfg })
  const system = prompt.system
  assert(/verbatim/i.test(system) && /content/i.test(system), 'capture prompt must require verbatim content')
  assert(system.includes('checkpoint'), 'capture prompt must say ungrounded summaries become checkpoint')
  assert(/quote/i.test(system) && (/cover/i.test(system) || /contain/i.test(system)), 'capture prompt must say quote covers content')
})

test('E2: captured grounded primary can support an active L2, downgraded checkpoint cannot', async () => {
  const good = makeDetail({
    title: 'Good grounded primary', content: '端口固定为 3080，以后都这样', kind: 'decision', evidenceGrade: 'primary',
    quote: '记住：端口固定为 3080，以后都这样',
    source: { actor: 'user', sessionId: 'sess-g', at: iso(T0), seq: 0, compactionId: 'cmp_g', summarySeq: 1, shadowedSeqs: [0], summaryModel: 'summary-model', verbatim: false },
    trust: 'standard', scope: { level: 'global' }, tags: [],
  }, { id: 'd_good2', now: T0, revision: 1 })
  good.grounding = { kind: 'verbatim', quoteHash: hashNormalizedText(good.quote) }
  const store = checkStore({ ...EMPTY(), details: [good] })
  const okRes = validate(store, patch('integrate', [{
    op: 'create_key', tmpId: 'n1', statement: '端口固定为 3080，以后都这样', kind: 'fact', derivedFrom: ['d_good2'],
  }]))
  assert(okRes.ok, JSON.stringify(okRes.errors))
  assertEqual(okRes.ops[0].decision, 'accept')
  assertEqual(okRes.ops[0].status, 'active')

  const ckpt = detail('d_ckpt2', { content: '用户偏好把端口固定为 3080', sessionId: 'sess-g', grade: 'checkpoint', actor: 'agent', quote: undefined })
  const ckptStore = checkStore({ ...EMPTY(), details: [ckpt] })
  const noRes = validate(ckptStore, patch('integrate', [{
    op: 'create_key', tmpId: 'n2', statement: '用户偏好把端口固定为 3080', kind: 'fact', derivedFrom: ['d_ckpt2'],
  }]))
  assert(noRes.ok, JSON.stringify(noRes.errors))
  assertEqual(noRes.ops[0].decision, 'review')
  assertEqual(noRes.ops[0].status, 'candidate')
})

test('E1/E2 grandfathering: a live-like store (checkpoint migrationAccepted keys + legacy captured primaries without grounding) still validates', () => {
  const details = []
  const keys = []
  for (let i = 0; i < 49; i++) {
    const migrated = i < 33
    const d = detail(`d_live_${i}`, {
      content: `Legacy profile point number ${i} about the user's working style.`,
      sessionId: 'legacy-profile', grade: 'checkpoint', actor: 'operator', quote: undefined,
    })
    d.legacyProfile = true
    d.legacySourceFamily = 'legacy-profile'
    details.push(d)
    const k = key(`k_live_${i}`, {
      statement: `Legacy profile point number ${i} about the user's working style.`,
      derivedFrom: [d.id],
    })
    if (migrated) k.migrationAccepted = true
    else k.userAccepted = true
    keys.push(k)
  }
  // legacy captured primaries: model-summarised content, quote "好的", no grounding marker
  for (let i = 0; i < 10; i++) {
    const content = `Legacy captured summary number ${i} written by the model before grounding.`
    details.push({
      id: `d_legacy_capture_${i}`,
      layer: 'detail',
      schemaVersion: 3,
      title: `Legacy capture ${i}`,
      scope: { level: 'global' },
      tags: ['compaction-capture'],
      status: 'recorded',
      createdAt: iso(T0),
      createdRevision: 1,
      derivedFrom: [],
      generatedBy: { kind: 'agent', sessionId: 's_legacy', dreamId: null },
      trust: 'standard',
      kind: 'observation',
      content,
      source: {
        actor: 'user', sessionId: 's_legacy', at: iso(T0), seq: i, compactionId: `cmp_legacy_${i}`,
        summarySeq: 1, shadowedSeqs: [i], summaryModel: 'summary-model', verbatim: false,
      },
      contentHash: sha256Hex(content),
      evidenceGrade: 'primary',
      quote: '好的',
    })
  }
  const result = validateStore({ details, keys, experiences: [], capabilities: [], suppressions: [] }, { config: cfg })
  assert(result.ok, `live-like store must remain valid: ${JSON.stringify(result.errors.slice(0, 5))}`)
})
