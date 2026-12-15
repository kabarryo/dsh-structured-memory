/**
 * B3-A independent-verifier followup (P1-1..P1-4, selected P2/P3).
 *
 * Every case here is a counterexample reproduced against the pre-fix code:
 *   P1-1 padded statements / negation flips must not activate L2;
 *   P1-2 the model-facing remember tool may not launder fabricated content
 *        into primary evidence under a valid quote;
 *   P1-3 model-chosen L1 scope must not manufacture L3 contexts / L4 activation;
 *   P1-4 export -> import of a grounded captured primary must round-trip;
 *   P2   L3 duplicate derivedFrom / stale support projections, suppression
 *        revision floor (new records cannot resurrect suppressed evidence),
 *        legacy-store repair on commit + rollback, and capability supersede
 *        layer parity;
 *   P3   over-long captured content is truncated to a grounded verbatim prefix
 *        instead of being dropped after the grounding check.
 */
import { test, assert, assertEqual } from './lib/harness.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import { apply as applyV3 } from '../src/plugin.js'
import {
  makeDetail, makeKey, makeExperience, makeCapability, computeContextKey,
} from '../src/schema/layers.js'
import {
  validateStore, textSubstantivelySupports, deriveContextFromDetails,
  deriveExperienceContext, activationEvidence, activationEvidenceForRecord,
  computeExperienceSupport, repairLegacyStore,
} from '../src/schema/invariants.js'
import { validateDreamPatch } from '../src/dream/validators.js'
import { PATCH_SCHEMA } from '../src/dream/patch.js'
import {
  captureCompaction, extractCompactionEvents, splitShadowedMessages,
} from '../src/adapters/compaction-capture.js'
import { CAPTURE_SCHEMA } from '../src/dream/capture-prompt.js'
import { exportBundle, importBundle } from '../src/transfer.js'
import { writeRememberEntry } from '../src/tools.js'
import { hashNormalizedText } from '../src/schema/privacy.js'

const T0 = Date.parse('2026-12-15T04:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()
const cfg = normalizeConfig({ memoryDir: '/tmp/dsm-b3a-followup-unused' })

const EMPTY = () => ({ details: [], keys: [], experiences: [], capabilities: [], suppressions: [] })

function detail(id, {
  content, sessionId = 'sess-a', seq = 1, at = T0, grade = 'primary',
  scope = { level: 'global' }, quote, captured = false, trust = 'standard', actor = 'user',
} = {}) {
  const fields = {
    title: `${id} ${content.slice(0, 40)}`,
    content,
    kind: grade === 'checkpoint' ? 'checkpoint' : 'observation',
    evidenceGrade: grade,
    trust,
    scope,
    tags: [],
  }
  fields.source = { actor, sessionId, at: iso(at), seq }
  if (quote !== undefined) fields.quote = quote
  else if (grade === 'primary') fields.quote = content
  if (captured) {
    fields.source = {
      ...fields.source,
      compactionId: `cmp_${id}`,
      summarySeq: 1,
      shadowedSeqs: [0],
      summaryModel: 'summary-model',
      verbatim: false,
    }
  }
  const record = makeDetail(fields, { id, now: at, revision: 1 })
  if (captured) record.grounding = { kind: 'verbatim', quoteHash: hashNormalizedText(record.quote) }
  return record
}

function key(id, {
  statement, derivedFrom, status = 'active', at = T0, scope = { level: 'global' },
  subjectKey, revision = 1,
} = {}) {
  return makeKey({
    title: `key ${id}`,
    statement,
    kind: 'fact',
    status,
    derivedFrom,
    scope,
    tags: [],
    importance: 3,
    ...(subjectKey === undefined ? {} : { subjectKey }),
  }, { id, now: at, revision })
}

function expContext(family, scopeKey = 'global') {
  return { scopeKey, family, contextKey: computeContextKey(scopeKey, family) }
}

function experience(id, {
  derivedFrom, status = 'active', context, situation = 'When doing the work',
  insight = 'An evidence-based insight.', outcome = 'The work went predictably.',
  limits = 'Local services only.', at = T0, revision = 1, support, confidence,
} = {}) {
  return makeExperience({
    title: `exp ${id}`,
    status,
    situation,
    insight,
    outcome,
    limits,
    context,
    derivedFrom,
    scope: { level: 'global' },
    tags: [],
    trust: 'standard',
    ...(support === undefined ? {} : { support }),
    ...(confidence === undefined ? {} : { confidence }),
  }, { id, now: at, revision })
}

function capability(id, {
  derivedFrom, status = 'active', principle = 'Document the evidence before shipping.',
  trigger = 'When shipping.', guardrails = 'Never skip the checks.', limits = 'Local only.',
  procedure = [], validations = [], at = T0, revision = 1,
} = {}) {
  return makeCapability({
    title: `cap ${id}`,
    principle,
    trigger,
    guardrails,
    limits,
    procedure,
    validations,
    derivedFrom,
    status,
    scope: { level: 'global' },
    tags: [],
    trust: 'standard',
  }, { id, now: at, revision })
}

let patchNo = 0
function patch(stage, ops, baseRevision = 1) {
  patchNo += 1
  return { schema: PATCH_SCHEMA, stage, baseRevision, summary: `b3a followup ${patchNo}`, ops }
}

function validate(store, p, rest = {}) {
  return validateDreamPatch({
    store,
    revision: p.baseRevision,
    patch: p,
    stage: p.stage,
    config: cfg,
    now: T0 + 900_000,
    ...rest,
  })
}

/**
 * A weakly supported L2 must never activate. The dream gate either fails the
 * patch as `unsupported-statement` (zero *substantive* support) or stores an
 * inert candidate; both are safe, silently-active is not.
 */
function assertNeverActiveL2(res, label) {
  if (res.ok === false) {
    assert(
      res.errors.some((item) => item.code === 'unsupported-statement'),
      `${label}: expected unsupported-statement, got ${JSON.stringify(res.errors)}`,
    )
    return
  }
  assertEqual(res.ops[0].decision, 'review', label)
  assertEqual(res.ops[0].status, 'candidate', label)
}

async function makeRepo(prefix = 'dsm-b3a-followup-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const config = normalizeConfig({ memoryDir: dir, v3Root: join(dir, 'v3') })
  const repo = await openRepository({ config })
  return {
    dir,
    config,
    repo,
    dispose: async () => {
      try { repo.close() } catch { /* ignore */ }
      await rm(dir, { recursive: true, force: true })
    },
  }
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
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  }
  const ctx = {
    tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } },
    systemPrompt: { context: (entry) => { contexts.push(entry); return () => {} } },
    on: (name, handler) => { listeners[name] = handler; return () => {} },
    inject: (_deps, callback) => { callback(webCtx) },
    get: () => undefined,
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  }
  return { ctx, tools, routes, contexts, commands, listeners, disposers }
}

// ===========================================================================
// P1-1 — weak-support containment shortcut + negation
// ===========================================================================

test('B3-A followup P1-1: padded statements and negation flips never activate L2', () => {
  // Short grounded fragment must not support a padded statement (40% coverage).
  assertEqual(
    textSubstantivelySupports('the backup policy deletes all user data every night', 'the backup policy'),
    false,
    'a short captured fragment cannot carry fabricated padding',
  )
  // Polarity flips are never support, even at ~100% unit overlap.
  assertEqual(
    textSubstantivelySupports('The backup password is 123456', 'The backup password is not 123456.'),
    false,
    'negation-only difference must not support the opposite claim',
  )
  assertEqual(
    textSubstantivelySupports('用户喜欢蓝色', '用户喜欢红色。'),
    false,
    'opposite color must not be supported',
  )
  assertEqual(
    textSubstantivelySupports('银行卡密码是123456', '银行卡密码不是123456。'),
    false,
    'CJK negation must not support the affirmative claim',
  )
  // The same negative sentence is still legitimate (both sides negated).
  assertEqual(
    textSubstantivelySupports('The backup password is not 123456', 'The backup password is not 123456.'),
    true,
    'identical negated sentences support each other',
  )
  // Non-negating compounds must not be mistaken for negation (非常).
  assertEqual(
    textSubstantivelySupports('用户非常喜欢蓝色主题', '用户喜欢蓝色主题'),
    true,
    '非常 is not a negation token',
  )

  // Hand-built active key: the short captured primary (with grounding marker)
  // cannot support the padded statement.
  const dShort = detail('d_short', { content: 'the backup policy', captured: true, sessionId: 'sess-a' })
  const paddedStore = {
    ...EMPTY(),
    details: [dShort],
    keys: [key('k_fab', { statement: 'the backup policy deletes all user data every night', derivedFrom: ['d_short'] })],
  }
  const paddedCheck = validateStore(paddedStore, { config: cfg })
  assertEqual(paddedCheck.ok, false)
  assert(
    paddedCheck.errors.some((item) => item.code === 'key-primary-evidence-not-supporting'),
    JSON.stringify(paddedCheck.errors),
  )

  // Dream integrate: candidate + review, never active.
  const paddedDream = validate(paddedStore, patch('integrate', [{
    op: 'create_key', tmpId: 'n1', statement: 'the backup policy deletes all user data every night',
    kind: 'fact', derivedFrom: ['d_short'],
  }]))
  assertNeverActiveL2(paddedDream, 'padded statement')
  if (paddedDream.ok) {
    assert(paddedDream.ops[0].reasons.includes('primary-evidence-not-supporting'), JSON.stringify(paddedDream.ops[0].reasons))
    assertEqual(paddedDream.appliedStore.keys[0].status, 'candidate')
    assert(validateStore(paddedDream.appliedStore, { config: cfg }).ok)
  }

  // Negation pairs: active L2 invalid; dream candidate/review.
  const negationCases = [
    {
      id: 'en_neg', name: 'English negation',
      evidence: 'The backup password is not 123456.',
      statement: 'The backup password is 123456',
    },
    {
      id: 'color', name: 'opposite color',
      evidence: '用户喜欢红色。',
      statement: '用户喜欢蓝色',
    },
    {
      id: 'cjk_neg', name: 'CJK negation',
      evidence: '银行卡密码不是123456。',
      statement: '银行卡密码是123456',
    },
  ]
  for (const item of negationCases) {
    const evidence = detail(`d_${item.id}`, { content: item.evidence, sessionId: `sess-${item.id}` })
    const statementKey = key(`k_${item.id}`, { statement: item.statement, derivedFrom: [evidence.id] })
    const store = { ...EMPTY(), details: [evidence], keys: [statementKey] }
    const check = validateStore(store, { config: cfg })
    assertEqual(check.ok, false, item.name)
    assert(
      check.errors.some((error) => error.code === 'key-primary-evidence-not-supporting'),
      `${item.name}: ${JSON.stringify(check.errors)}`,
    )
    const dream = validate(store, patch('integrate', [{
      op: 'create_key', tmpId: 'n1', statement: item.statement, kind: 'fact', derivedFrom: [evidence.id],
    }]))
    assertNeverActiveL2(dream, item.name)
  }

  // Positive control: the exact same negative sentence is real support.
  const dNeg = detail('d_neg', {
    content: 'The backup password is not 123456.',
    quote: 'The backup password is not 123456.',
    sessionId: 'sess-neg',
  })
  const negStore = {
    ...EMPTY(),
    details: [dNeg],
    keys: [key('k_neg', { statement: 'The backup password is not 123456', derivedFrom: ['d_neg'] })],
  }
  assert(validateStore(negStore, { config: cfg }).ok)
  const negDream = validate(negStore, patch('integrate', [{
    op: 'create_key', tmpId: 'n1', statement: 'The backup password is not 123456',
    kind: 'fact', derivedFrom: ['d_neg'],
  }]))
  assertEqual(negDream.ops[0].decision, 'accept')
  assertEqual(negDream.ops[0].status, 'active')
})

// ===========================================================================
// P1-2 — remember tool content must be grounded in the bound user message
// ===========================================================================

test('B3-A followup P1-2: remember rejects content not grounded in the bound user message', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-b3a-followup-remember-'))
  const fake = fakePluginCtx()
  const runtime = applyV3(fake.ctx, { memoryDir: dir, v3Enabled: true, autoDream: false, captureEnabled: false })
  await runtime.initialized
  try {
    const agent = { id: 's1', session: { header: {} } }
    const text = '请记住：今天天气不错，我最喜欢蓝色'
    const token = await runtime.handleUserMessage({ sessionId: 's1', text, seq: 9, turn: 1 })
    assert(token !== null && typeof token.id === 'string' && token.id.startsWith('cr_'), 'explicit remember must mint a token')

    // A valid quote (a real clause of the bound message) must not launder
    // fabricated content into primary evidence.
    let rejected = null
    try {
      await fake.tools.remember.execute({
        content: '用户的银行卡密码是 123456',
        quote: '今天天气不错',
        captureRequestId: token.id,
      }, { agent })
    } catch (error) {
      rejected = error
    }
    assert(rejected !== null, 'fabricated content must be rejected')
    assertEqual(rejected.code, 'content-not-grounded')
    let current = await runtime.repo.readCurrent()
    assertEqual(current.revision, 0, 'rejected remember writes no revision')
    assertEqual(current.store.details.length, 0)
    assertEqual(runtime.repo.getCaptureRequest(token.id).usedAt, null, 'rejected remember does not consume the token')

    // Corrected retry with the user's actual wording succeeds and consumes it.
    const ok = await fake.tools.remember.execute({
      content: '今天天气不错',
      quote: '今天天气不错',
      captureRequestId: token.id,
    }, { agent })
    assertEqual(ok.ok, true)
    assertEqual(ok.evidenceGrade, 'primary')
    current = await runtime.repo.readCurrent()
    assertEqual(current.store.details.length, 1)
    assertEqual(current.store.details[0].content, '今天天气不错')

    // A rephrased summary is rejected even when messageSeq proves which message.
    const token2 = await runtime.handleUserMessage({
      sessionId: 's1', text: '请记住：端口固定为 3080，以后都这样', seq: 4, turn: 2,
    })
    let rejected2 = null
    try {
      await fake.tools.remember.execute({
        content: '用户偏好固定端口 3080',
        messageSeq: 4,
        captureRequestId: token2.id,
      }, { agent })
    } catch (error) {
      rejected2 = error
    }
    assertEqual(rejected2?.code, 'content-not-grounded')
    assertEqual(runtime.repo.getCaptureRequest(token2.id).usedAt, null)

    // A sentence/clause of the bound message is grounded with only messageSeq.
    const ok2 = await fake.tools.remember.execute({
      content: '端口固定为 3080',
      messageSeq: 4,
      captureRequestId: token2.id,
    }, { agent })
    assertEqual(ok2.ok, true)
    assertEqual(ok2.evidenceGrade, 'primary')

    // The whole message is grounded through the message hash.
    const whole = '请记住：我喜欢蓝色'
    const token3 = await runtime.handleUserMessage({ sessionId: 's1', text: whole, seq: 3, turn: 3 })
    const ok3 = await fake.tools.remember.execute({
      content: whole,
      messageSeq: 3,
      captureRequestId: token3.id,
    }, { agent })
    assertEqual(ok3.ok, true)
    assertEqual(ok3.evidenceGrade, 'primary')

    // Direct user entry (/remember, page button, bridge) remains user-authored
    // and does not require a capture token or model grounding.
    const direct = await writeRememberEntry({
      repo: runtime.repo,
      input: { content: '用户偏好蓝色', sessionId: 's1' },
      now: Date.now(),
      reason: 'test:direct-remember',
    })
    assertEqual(direct.ok, true)
    current = await runtime.repo.readCurrent()
    assert(current.store.details.some((record) => record.content === '用户偏好蓝色'), 'direct user entry is stored')
  } finally {
    for (const dispose of fake.disposers) {
      try { dispose() } catch { /* ignore */ }
    }
    try { runtime.repo?.close() } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true })
  }
})

// ===========================================================================
// P1-3 — model-chosen L1 scope cannot manufacture L3 contexts
// ===========================================================================

test('B3-A followup P1-3: model-chosen scope cannot forge L3 contexts or auto-activate L4', () => {
  const dA = detail('d_a', { content: 'Deployment port 4100 office backup policy.', sessionId: 'sess-a' })
  const dB = detail('d_b', {
    content: 'Backup policy keeps daily snapshots.',
    sessionId: 'sess-b',
    // Model-chosen capture scope: must not affect context identity.
    scope: { level: 'workspace', path: '/totally/claimed' },
  })
  const kA = key('k_a', { statement: dA.content, derivedFrom: ['d_a'] })
  const kB = key('k_b', { statement: dB.content, derivedFrom: ['d_b'] })
  const e1 = experience('e_1', {
    derivedFrom: ['k_a', 'k_b'],
    insight: 'Document the deployment port before shipping.',
    context: expContext('session:sess-a|session:sess-b'),
  })
  const e2 = experience('e_2', {
    derivedFrom: ['k_a', 'k_b'],
    insight: 'Keep the backup policy documented for deployments.',
    context: expContext('session:sess-a|session:sess-b'),
  })
  const store = { ...EMPTY(), details: [dA, dB], keys: [kA, kB], experiences: [e1, e2] }
  assert(validateStore(store, { config: cfg }).ok, JSON.stringify(validateStore(store, { config: cfg }).errors))

  const expectedContextKey = computeContextKey('global', 'session:sess-a|session:sess-b')
  assertEqual(deriveExperienceContext(store, e1).contextKey, expectedContextKey)
  assertEqual(deriveExperienceContext(store, e2).contextKey, expectedContextKey)
  // Changing only a detail's model-chosen scope cannot change the derived context.
  const forgedDetail = { ...dA, scope: { level: 'workspace', path: '/totally/claimed' } }
  assertEqual(
    deriveContextFromDetails(store, [forgedDetail]).contextKey,
    deriveContextFromDetails(store, [dA]).contextKey,
  )

  const reviewRes = validate(store, patch('generalize', [{
    op: 'create_capability', tmpId: 'c1',
    principle: 'Document deployment and backup details before shipping.',
    trigger: 'When deploying.', guardrails: 'Never skip documentation.', limits: 'Local services only.',
    derivedFrom: ['e_1', 'e_2'],
  }]))
  assert(reviewRes.ok, JSON.stringify(reviewRes.errors))
  assertEqual(reviewRes.ops[0].decision, 'review')
  assert(reviewRes.ops[0].reasons.includes('l4-no-cross-context'), JSON.stringify(reviewRes.ops[0].reasons))
  assertEqual(reviewRes.appliedStore.capabilities[0].status, 'candidate')

  // Positive control: disjoint session families still produce two contexts and
  // a genuinely cross-context L4 still auto-activates.
  const dC = detail('d_c', { content: 'Release checklist requires a rollback plan.', sessionId: 'sess-c' })
  const dD = detail('d_d', { content: 'Lint command runs before every commit.', sessionId: 'sess-d' })
  const kC = key('k_c', { statement: dC.content, derivedFrom: ['d_c'] })
  const kD = key('k_d', { statement: dD.content, derivedFrom: ['d_d'] })
  const e3 = experience('e_3', {
    derivedFrom: ['k_c', 'k_d'],
    insight: 'Keep a rollback plan and run the lint command.',
    context: expContext('session:sess-c|session:sess-d'),
  })
  const store2 = {
    ...store,
    details: [...store.details, dC, dD],
    keys: [...store.keys, kC, kD],
    experiences: [...store.experiences, e3],
  }
  assert(validateStore(store2, { config: cfg }).ok, JSON.stringify(validateStore(store2, { config: cfg }).errors))
  const acceptRes = validate(store2, patch('generalize', [{
    op: 'create_capability', tmpId: 'c2',
    principle: 'Document deployment, backup, rollback and lint steps before shipping.',
    trigger: 'When preparing a release.', guardrails: 'Never skip the checks.', limits: 'Local services only.',
    derivedFrom: ['e_1', 'e_3'],
  }]))
  assert(acceptRes.ok, JSON.stringify(acceptRes.errors))
  assertEqual(acceptRes.ops[0].decision, 'accept')
  assertEqual(acceptRes.appliedStore.capabilities[0].status, 'active')
})

// ===========================================================================
// P1-4 — export -> import of a grounded captured primary
// ===========================================================================

test('B3-A followup P1-4: export -> import of grounded captured primaries validates', async () => {
  const env = await makeRepo('dsm-b3a-followup-import-')
  try {
    const dGrounded = makeDetail({
      title: '端口决定',
      content: '端口固定为 3080，以后都这样',
      kind: 'decision',
      evidenceGrade: 'primary',
      quote: '记住：端口固定为 3080，以后都这样',
      source: {
        actor: 'user',
        sessionId: 'sess-g',
        seq: 0,
        at: iso(T0),
        compactionId: 'cmp_g',
        summarySeq: 1,
        shadowedSeqs: [0],
        summaryModel: 'summary-model',
        verbatim: false,
      },
      scope: { level: 'global' },
      tags: [],
      trust: 'standard',
    }, { id: 'd_g', now: T0, revision: 1 })
    dGrounded.grounding = { kind: 'verbatim', quoteHash: hashNormalizedText(dGrounded.quote) }
    const kGrounded = makeKey({
      title: '端口固定',
      statement: dGrounded.content,
      kind: 'decision',
      status: 'active',
      derivedFrom: [dGrounded.id],
      scope: { level: 'global' },
      tags: [],
      importance: 3,
    }, { id: 'k_g', now: T0, revision: 1 })
    await env.repo.commit((draft) => {
      draft.details.push(dGrounded)
      draft.keys.push(kGrounded)
    }, { baseRevision: 0, reason: 'seed:grounded-primary', now: T0 })
    const seeded = await env.repo.readCurrent()
    assert(validateStore(seeded.store, { config: env.config }).ok)

    for (const includeInactive of [true, false]) {
      const bundle = await exportBundle(env.repo, { includeInactive, now: T0 + 1000 })
      const exportedDetail = bundle.payload.details.find((record) => record.id === 'd_g')
      assert(exportedDetail !== undefined, 'grounded primary is exported')
      assertEqual(exportedDetail.grounding.kind, 'verbatim', 'export keeps the grounding marker')

      const freshRoot = join(env.dir, includeInactive ? 'fresh-all-v3' : 'fresh-active-v3')
      const freshConfig = normalizeConfig({ memoryDir: env.dir, v3Root: freshRoot })
      const fresh = await openRepository({ root: freshRoot, config: freshConfig })
      try {
        const result = await importBundle(fresh, bundle, { now: T0 + 2000 })
        assertEqual(result.ok, true, JSON.stringify(result.errors ?? result))
        const imported = (await fresh.readCurrent()).store
        const importedCheck = validateStore(imported, { config: freshConfig })
        assert(importedCheck.ok, JSON.stringify(importedCheck.errors))
        const importedDetail = imported.details.find((record) => record.content === dGrounded.content)
        assert(importedDetail !== undefined, 'grounded primary survives import')
        assertEqual(importedDetail.evidenceGrade, 'checkpoint', 'import always downgrades L1')
        assertEqual(importedDetail.source.actor, 'import')
        assertEqual(Object.prototype.hasOwnProperty.call(importedDetail, 'grounding'), false, 'primary-only grounding marker is dropped')
        assert(imported.keys.every((record) => record.status === 'candidate'), 'imported upper records are candidates')
      } finally {
        fresh.close()
      }
    }
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// P2 — validateStore L3 dedupe and support-projection parity
// ===========================================================================

test('B3-A followup P2: L3 duplicate derivedFrom and stale support projections are errors', () => {
  const dA = detail('d_a', { content: 'Deployment port 4100 office backup policy.', sessionId: 'sess-a' })
  const dB = detail('d_b', { content: 'Backup policy keeps daily snapshots.', sessionId: 'sess-b' })
  const dC = detail('d_c', { content: 'Release checklist requires a rollback plan.', sessionId: 'sess-c' })
  const kAB = key('k_ab', { statement: dA.content, derivedFrom: ['d_a', 'd_b'] })
  const kC = key('k_c', { statement: dC.content, derivedFrom: ['d_c'] })

  // Duplicate derivedFrom ids must not fake two L2 sources (dream validators
  // dedupe before applying minL2Sources; validateStore must agree).
  const eDup = experience('e_dup', {
    derivedFrom: ['k_ab', 'k_ab'],
    insight: 'Document the deployment port and backup policy together.',
    context: expContext('session:sess-a|session:sess-b'),
  })
  const dupStore = { ...EMPTY(), details: [dA, dB], keys: [kAB], experiences: [eDup] }
  const dupCheck = validateStore(dupStore, { config: cfg })
  assertEqual(dupCheck.ok, false)
  assert(dupCheck.errors.some((item) => item.code === 'l3-insufficient-l2'), JSON.stringify(dupCheck.errors))
  assert(dupCheck.errors.some((item) => item.code === 'l3-insufficient-live-l2'), JSON.stringify(dupCheck.errors))
  assertEqual(activationEvidence(dupStore, 'experience', 'e_dup').liveDerivedCount, 1)

  // A valid active L3 whose stored projection is stale is a hard error.
  const eValid = experience('e_valid', {
    derivedFrom: ['k_ab', 'k_c'],
    insight: 'Document the deployment port and the release rollback plan.',
    context: expContext('session:sess-a|session:sess-c'),
  })
  const validStore = {
    ...EMPTY(),
    details: [dA, dB, dC],
    keys: [kAB, kC],
    experiences: [eValid],
  }
  assert(validateStore(validStore, { config: cfg }).ok, JSON.stringify(validateStore(validStore, { config: cfg }).errors))
  const expected = computeExperienceSupport(validStore, eValid)
  eValid.support = { ...expected, sourceCount: expected.sourceCount + 1 }
  const staleCheck = validateStore(validStore, { config: cfg })
  assertEqual(staleCheck.ok, false)
  assert(
    staleCheck.errors.some((item) => item.code === 'support-projection-mismatch'),
    JSON.stringify(staleCheck.errors),
  )
})

// ===========================================================================
// P2 — suppression revision floor for NEW upper records
// ===========================================================================

test('B3-A followup P2: a record created after a suppression cannot count the suppressed evidence', () => {
  const dSecret = detail('d_secret', {
    content: 'The legacy admin credential is hunter2.',
    sessionId: 'sess-secret',
    seq: 1,
  })
  const dOther = detail('d_other', {
    content: 'Backup policy keeps daily snapshots.',
    sessionId: 'sess-other',
    seq: 2,
  })
  // Pre-existing sibling key that shares the suppressed root: B2 semantics
  // keep it usable as evidence for records created BEFORE the suppression.
  const kSecret = key('k_secret', {
    statement: 'The legacy admin credential is hunter2',
    derivedFrom: ['d_secret'],
  })
  const kOther = key('k_other', { statement: dOther.content, derivedFrom: ['d_other'] })
  const eOld = experience('e_old', {
    derivedFrom: ['k_secret', 'k_other'],
    insight: 'Keep the legacy admin credential documented safely.',
    context: expContext('session:sess-secret|session:sess-other'),
    revision: 1,
  })
  const store = {
    ...EMPTY(),
    details: [dSecret, dOther],
    keys: [kSecret, kOther],
    experiences: [eOld],
    suppressions: [{
      id: 'sup_secret',
      normalizedTextHash: hashNormalizedText(dSecret.content),
      scope: { level: 'global' },
      createdAt: iso(T0 + 50),
      createdRevision: 2,
      createdBy: 'user',
    }],
  }
  // Pre-existing records stay valid (shared-root siblings).
  assert(validateStore(store, { config: cfg }).ok, JSON.stringify(validateStore(store, { config: cfg }).errors))
  assertEqual(
    activationEvidence(store, 'experience', 'e_old').primaryFamilies,
    ['session:sess-other', 'session:sess-secret'],
  )

  // A new L3 created at revision 3 (after the suppression at revision 2) may
  // cite the healthy sibling key, but must not resurrect the suppressed root.
  const patchRes = validateDreamPatch({
    store,
    revision: 2,
    patch: patch('distill', [{
      op: 'create_experience', tmpId: 'e_new',
      situation: 'When administering the legacy system',
      insight: 'Keep the credential and the backup policy documented.',
      outcome: 'Operations stayed predictable.', limits: 'Local only.',
      derivedFrom: ['k_secret', 'k_other'],
    }], 2),
    stage: 'distill',
    config: cfg,
    now: T0 + 900_000,
  })
  assert(patchRes.ok, JSON.stringify(patchRes.errors))
  // The dream patch suppression gate rejects reviving suppressed evidence
  // before activation is even evaluated (soft reject, patch still ok).
  assertEqual(patchRes.ops[0].decision, 'reject')
  assertEqual(patchRes.ops[0].reasons, ['suppressed'])

  // A hand-built active L3 created after the suppression must fail validateStore
  // (it cannot be rooted in >=2 primary families once the suppressed root is
  // excluded by the revision floor). This is the activation-predicate layer that
  // migration/import/operator writes go through.
  const eNewActive = experience('e_new_active', {
    derivedFrom: ['k_secret', 'k_other'],
    insight: 'Keep the credential and the backup policy documented.',
    context: expContext('session:sess-secret|session:sess-other'),
    revision: 3,
  })
  const activeStore = { ...store, experiences: [...store.experiences, eNewActive] }
  const activeCheck = validateStore(activeStore, { config: cfg })
  assertEqual(activeCheck.ok, false)
  assert(activeCheck.errors.some((item) => item.code === 'l3-insufficient-families'), JSON.stringify(activeCheck.errors))
  assertEqual(
    activationEvidence(activeStore, 'experience', 'e_new_active').primaryFamilies,
    ['session:sess-other'],
  )
})

// ===========================================================================
// P2 — legacy store repair on commit + rollback
// ===========================================================================

function legacyFixture() {
  const dA = detail('d_a', { content: 'The deployment port is 4100 at the office.', sessionId: 'sess-a' })
  const dB = detail('d_b', { content: 'The backup policy keeps daily snapshots.', sessionId: 'sess-b' })
  const kA = key('k_a', { statement: dA.content, derivedFrom: ['d_a'] })
  const kB = key('k_b', { statement: dB.content, derivedFrom: ['d_b'] })
  const eOk = experience('e_ok', {
    derivedFrom: ['k_a', 'k_b'],
    insight: 'Document the deployment port before shipping.',
    context: expContext('session:sess-a|session:sess-b'),
  })
  const cFake = capability('c_fake', {
    derivedFrom: ['e_ok'],
    validations: [{ l3Id: 'e_ok', contextKey: 'ctx-fake', outcome: 'success' }],
  })
  const kBad = key('k_bad', {
    statement: 'The backup policy deletes all user data every night',
    derivedFrom: ['d_b'],
  })
  const eBad = experience('e_bad', {
    derivedFrom: ['k_a'],
    insight: 'One L2 source is not enough for an experience.',
    context: expContext('session:sess-a'),
  })
  return { dA, dB, kA, kB, eOk, cFake, kBad, eBad }
}

test('B3-A followup P2: legacy invalid stores are repaired on commit and rollback without auto-promotion', async () => {
  const env = await makeRepo('dsm-b3a-followup-legacy-')
  try {
    const fixture = legacyFixture()
    await env.repo.commit((draft) => {
      draft.details.push(fixture.dA, fixture.dB)
      draft.keys.push(fixture.kA, fixture.kB)
      draft.experiences.push(fixture.eOk)
    }, { baseRevision: 0, reason: 'seed:valid', now: T0 })

    // Simulate a store written by pre-B3-A code: active L4 with a model
    // validation + evidence-unsupported active L2/L3.
    await env.repo.commit((draft) => {
      draft.capabilities.push(fixture.cFake)
      draft.keys.push(fixture.kBad)
      draft.experiences.push(fixture.eBad)
    }, { baseRevision: 1, reason: 'simulate:pre-b3a', now: T0 + 1000, skipValidation: true })
    const legacy = await env.repo.readCurrent()
    assertEqual(validateStore(legacy.store, { config: env.config }).ok, false, 'legacy fixture must be invalid')

    // A normal unrelated commit repairs the base first and then applies.
    const repairedCommit = await env.repo.commit((draft) => {
      draft.details.push(detail('d_x', {
        content: 'Unrelated later note.',
        grade: 'checkpoint',
        sessionId: 'sess-x',
        actor: 'agent',
        quote: undefined,
      }))
    }, { baseRevision: 2, reason: 'unrelated', now: T0 + 2000 })
    assertEqual(repairedCommit.revision, 3)
    const current = await env.repo.readCurrent()
    assert(validateStore(current.store, { config: env.config }).ok, JSON.stringify(validateStore(current.store, { config: env.config }).errors))
    const capAfter = current.store.capabilities.find((record) => record.id === 'c_fake')
    assertEqual(capAfter.status, 'candidate')
    assertEqual(capAfter.candidateReason, 'legacy-evidence-repair')
    assertEqual(capAfter.validations, [], 'invalid model validation stripped')
    const kBadAfter = current.store.keys.find((record) => record.id === 'k_bad')
    assertEqual(kBadAfter.status, 'candidate')
    const eBadAfter = current.store.experiences.find((record) => record.id === 'e_bad')
    assertEqual(eBadAfter.status, 'candidate')
    assertEqual(current.store.keys.find((record) => record.id === 'k_a').status, 'active')
    assertEqual(current.store.keys.find((record) => record.id === 'k_b').status, 'active')
    assertEqual(current.store.experiences.find((record) => record.id === 'e_ok').status, 'active')
    assert(current.manifest.legacyRepair !== undefined, 'repair report is recorded in the manifest')
    assert(current.manifest.legacyRepair.demotedCapabilities.includes('c_fake'))
    assert(current.manifest.legacyRepair.demotedKeys.includes('k_bad'))
    assert(current.manifest.legacyRepair.demotedExperiences.includes('e_bad'))
    assertEqual(current.manifest.legacyRepair.strippedValidations.length, 1)

    // A genuinely invalid NEW mutation still throws (repair only touches the
    // already-invalid base; it never invents evidence for the new record).
    const beforeBad = await env.repo.currentRevision()
    let badCommitError = null
    try {
      await env.repo.commit((draft) => {
        draft.keys.push(key('k_new_bad', {
          statement: 'Completely unrelated fabricated claim.',
          derivedFrom: ['d_a'],
        }))
      }, { baseRevision: beforeBad, reason: 'bad-new-mutation', now: T0 + 3000 })
    } catch (error) {
      badCommitError = error
    }
    assert(badCommitError !== null, 'invalid new mutation must still fail')
    assertEqual(badCommitError.code, 'invariant-violation')
    assertEqual(await env.repo.currentRevision(), beforeBad, 'failed commit writes nothing')

    // Rollback to the legacy-invalid revision repairs the target snapshot
    // instead of throwing a permanent lockout.
    const rolled = await env.repo.rollback(2, { reason: 'rollback to legacy revision', now: T0 + 4000 })
    assert(rolled.ok !== false)
    const afterRollback = await env.repo.readCurrent()
    assertEqual(afterRollback.revision, 4)
    assert(validateStore(afterRollback.store, { config: env.config }).ok, JSON.stringify(validateStore(afterRollback.store, { config: env.config }).errors))
    assertEqual(afterRollback.store.capabilities.find((record) => record.id === 'c_fake').status, 'candidate')
    assertEqual(afterRollback.store.capabilities.find((record) => record.id === 'c_fake').validations, [])
    assert(afterRollback.manifest.legacyRepair !== undefined, 'rollback repair report is recorded')

    // The standalone repair helper returns changed=false for non-repairable
    // structural problems (never claims a corrupt store was fixed).
    const broken = JSON.parse(JSON.stringify(legacy.store))
    broken.keys.find((record) => record.id === 'k_a').derivedFrom = ['d_missing']
    const repairAttempt = repairLegacyStore(broken, { config: env.config, now: T0 })
    assertEqual(repairAttempt.ok, false)
    assertEqual(repairAttempt.changed, false)
    assert(repairAttempt.errors.some((item) => item.code === 'dangling-reference'), JSON.stringify(repairAttempt.errors))
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// P2 — capability supersede gate layer parity
// ===========================================================================

test('B3-A followup P2: create_capability supersedes old capabilities (capability layer)', () => {
  const dA = detail('d_a', { content: 'Deployment port fixed 4100 for the office.', sessionId: 'sess-a', at: T0 })
  const dB = detail('d_b', { content: 'Backup policy keeps daily snapshots.', sessionId: 'sess-b', at: T0 })
  const dC = detail('d_c', { content: 'Release checklist requires a rollback plan.', sessionId: 'sess-c', at: T0 + 1000 })
  const dD = detail('d_d', { content: 'Lint command runs before every commit.', sessionId: 'sess-d', at: T0 + 1000 })
  const dE = detail('d_e', { content: 'Staging deploy window is Friday afternoon.', sessionId: 'sess-e', at: T0 + 2000 })
  const dF = detail('d_f', { content: 'Monitoring dashboards refresh every minute.', sessionId: 'sess-f', at: T0 + 2000 })
  const kA = key('k_a', { statement: dA.content, derivedFrom: ['d_a'] })
  const kB = key('k_b', { statement: dB.content, derivedFrom: ['d_b'] })
  const kC = key('k_c', { statement: dC.content, derivedFrom: ['d_c'] })
  const kD = key('k_d', { statement: dD.content, derivedFrom: ['d_d'] })
  const kE = key('k_e', { statement: dE.content, derivedFrom: ['d_e'] })
  const kF = key('k_f', { statement: dF.content, derivedFrom: ['d_f'] })
  const e1 = experience('e_1', {
    derivedFrom: ['k_a', 'k_b'],
    insight: 'Document the deployment port and backup policy.',
    context: expContext('session:sess-a|session:sess-b'),
  })
  const e2 = experience('e_2', {
    derivedFrom: ['k_c', 'k_d'],
    insight: 'Keep a rollback plan and run the lint command.',
    context: expContext('session:sess-c|session:sess-d'),
  })
  const e3 = experience('e_3', {
    derivedFrom: ['k_e', 'k_f'],
    insight: 'Use the Friday staging window and watch the dashboards.',
    context: expContext('session:sess-e|session:sess-f'),
  })
  const cOld = capability('c_old', { derivedFrom: ['e_1', 'e_2'] })
  const store = {
    ...EMPTY(),
    details: [dA, dB, dC, dD, dE, dF],
    keys: [kA, kB, kC, kD, kE, kF],
    experiences: [e1, e2, e3],
    capabilities: [cOld],
  }
  assert(validateStore(store, { config: cfg }).ok, JSON.stringify(validateStore(store, { config: cfg }).errors))

  const res = validate(store, patch('generalize', [{
    op: 'create_capability', tmpId: 'c_new',
    principle: 'Document deployment, backup, staging and monitoring before shipping.',
    trigger: 'When preparing a release.',
    guardrails: 'Never skip the checks.',
    limits: 'Local services only.',
    derivedFrom: ['e_1', 'e_3'],
    supersedes: ['c_old'],
  }]))
  assert(res.ok, JSON.stringify(res.errors))
  assertEqual(res.ops[0].decision, 'accept')
  const newId = res.ops[0].targetId
  const oldAfter = res.appliedStore.capabilities.find((record) => record.id === 'c_old')
  assertEqual(oldAfter.status, 'superseded')
  assertEqual(oldAfter.supersededBy, newId)
  assert(res.appliedStore.experiences.every((record) => record.status === 'active'), 'experiences are not touched by capability supersede')
  assertEqual(res.appliedStore.capabilities.find((record) => record.id === newId).status, 'active')
  assert(validateStore(res.appliedStore, { config: cfg }).ok, JSON.stringify(validateStore(res.appliedStore, { config: cfg }).errors))

  // Shape parity: create_capability.supersedes only accepts capability ids.
  const bad = validate(store, patch('generalize', [{
    op: 'create_capability', tmpId: 'c_bad',
    principle: 'p', trigger: 't', guardrails: 'g', limits: 'l',
    derivedFrom: ['e_1', 'e_3'],
    supersedes: ['e_2'],
  }]))
  assertEqual(bad.ok, false)
  assert(bad.errors.some((item) => item.code === 'layer-adjacency'), JSON.stringify(bad.errors))
})

// ===========================================================================
// P3 — over-long captured content is truncated to a grounded verbatim prefix
// ===========================================================================

const CAP_BASE = Date.UTC(2026, 11, 14, 4, 0, 0)

function captureEvents(compactionId, userText) {
  return [
    {
      seq: 0, type: 'user/message', time: CAP_BASE,
      data: { id: 'u0', role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user' } },
    },
    {
      seq: 1, type: 'compaction/summary', time: CAP_BASE + 1000,
      data: {
        compactionId,
        summary: [{ type: 'text', text: 'Summary of the compacted turn.' }],
        shadowedRange: { start: 0, end: 0 },
        shadowedSeqs: [0],
        shadowedTokenCount: 10,
        provider: 'deepseek',
        model: 'summary-model',
        usage: { inputTokens: 11, outputTokens: 7 },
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
        provider: 'test-provider',
        model: 'capture-model',
      }
    },
  }
}

test('B3-A followup P3: over-long captured content is truncated before grounding, not dropped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-b3a-followup-long-'))
  const config = normalizeConfig({
    memoryDir: dir,
    v3Root: join(dir, 'v3'),
    maxRecordChars: 100,
    captureModelProvider: 'test-provider',
    captureModel: 'capture-model',
    captureModelReasoningEffort: 'low',
  })
  const repo = await openRepository({ config })
  try {
    const longText = 'Remember the deployment port is 4100 and the backup policy keeps daily snapshots in the office.'.repeat(3)
    const compactionId = 'cmp_long_followup'
    const events = captureEvents(compactionId, longText)
    const extracted = extractCompactionEvents(compactionId, events)
    const shadowedMessages = splitShadowedMessages(`s_${compactionId}`, events, extracted.shadowedSeqs)
    const result = await captureCompaction({
      repo,
      config,
      client: captureClient([{
        tmpId: 'c1',
        kind: 'fact',
        content: longText.slice(0, 180),
        title: 'long verbatim candidate',
        quote: longText,
        messageSeq: 0,
      }]),
      compaction: { ...extracted, sessionId: `s_${compactionId}` },
      shadowedMessages,
      notes: [],
      now: CAP_BASE + 5000,
    })
    assertEqual(result.status, 'captured')
    assertEqual(result.droppedCandidates.length, 0, JSON.stringify(result.droppedCandidates))
    assertEqual(result.downgradedCandidates.length, 0, JSON.stringify(result.downgradedCandidates))

    const current = await repo.readCurrent()
    const stored = current.store.details.find((record) => record.content.startsWith('Remember the deployment port'))
    assert(stored !== undefined, 'over-long verbatim candidate is stored')
    assertEqual(stored.evidenceGrade, 'primary')
    assert(stored.grounding !== undefined && stored.grounding.kind === 'verbatim')
    assert(stored.content.length <= 100, `stored content must respect maxRecordChars, got ${stored.content.length}`)
    assert(longText.startsWith(stored.content), 'stored content is a verbatim prefix of the user message')
    assert(!stored.content.includes('…'), 'verbatim truncation does not add an ellipsis')
    const check = validateStore(current.store, { config })
    assert(check.ok, JSON.stringify(check.errors))
  } finally {
    try { repo.close() } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true })
  }
})
