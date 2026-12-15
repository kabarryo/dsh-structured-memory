/**
 * B5 operator entries: `/memory backfill-captures` (B4-C2), `/memory validate`
 * (E3) and `/memory pin|unpin` (B5), plus the two operator bridge actions and
 * the "not a model tool / not writable by dreams" guarantees.
 *
 * Every command test drives the real handler built by `createCommandHandlers`
 * against a real repository in a temp dir; the bridge tests drive the real
 * `createBridgeHandler` with CSRF bootstrap. No live data is touched.
 */

import { test, assert, assertEqual, fakeRequest, fakeResponse } from './lib/harness.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import {
  makeDetail, makeKey, makeExperience, makeCapability, computeContextKey, isProtectedRecord,
} from '../src/schema/layers.js'
import {
  checkCapabilityEvidence, checkOperatorValidation, validateStore,
} from '../src/schema/invariants.js'
import { createCommandHandlers } from '../src/commands.js'
import { setRecordPin } from '../src/operator-actions.js'
import { OP_FIELDS, PATCH_SCHEMA, validatePatchShape } from '../src/dream/patch.js'
import { setupV3Tools } from '../src/tools.js'
import {
  STORE_BRIDGE_PATH, BRIDGE_CSRF_HEADER, createBridgeHandler, resetBridgeTokenCache,
} from '../src/adapters/bridge.js'

const T0 = Date.parse('2026-12-14T10:00:00.000Z')
const NOW = T0 + 60_000
const iso = (ms) => new Date(ms).toISOString()
const PATH = STORE_BRIDGE_PATH
const HOST = '127.0.0.1:3080'

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function detail(id, { content, sessionId = 'sess-a', seq = 1, at = T0, actor = 'user', grade = 'primary' } = {}) {
  return makeDetail({
    title: `${id} ${content.slice(0, 40)}`,
    content,
    kind: grade === 'checkpoint' ? 'checkpoint' : 'observation',
    source: { actor, sessionId, at: iso(at), seq },
    evidenceGrade: grade,
    trust: 'standard',
    quote: content,
  }, { id, now: at, revision: 1 })
}

function key(id, { statement, derivedFrom, status = 'active', at = T0 } = {}) {
  return makeKey({
    title: `key ${id}`, statement, kind: 'fact', status, derivedFrom,
    scope: { level: 'global' }, tags: [], importance: 3,
  }, { id, now: at, revision: 1 })
}

function expContext(family, scopeKey = 'global') {
  return { scopeKey, family, contextKey: computeContextKey(scopeKey, family) }
}

/**
 * Store with real evidence: two primary L1 from different sessions → two
 * active rooted L2 → one active rooted L3 (one derived context). Also a
 * candidate L3/L4 and an operator-validated active L4 so pinning an L4 can be
 * exercised.
 */
function seedStore() {
  const dA = detail('d_a', { content: 'The deployment port is 4100 at the office.', sessionId: 'sess-a' })
  const dB = detail('d_b', { content: 'The backup policy keeps daily snapshots.', sessionId: 'sess-b' })
  const dOp = detail('d_op', { content: 'The deployment was re-verified during a rehearsal.', sessionId: 'sess-op-seed', actor: 'operator' })
  const kA = key('k_a', { statement: dA.content, derivedFrom: [dA.id] })
  const kB = key('k_b', { statement: dB.content, derivedFrom: [dB.id] })
  const eOk = makeExperience({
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
  const cOk = makeCapability({
    title: 'deployment capability', principle: 'Document the port and verify before shipping.',
    trigger: 'When deploying the service.', guardrails: ['Never skip the check.'], limits: 'Local services only.',
    procedure: ['Document port', 'Verify'], derivedFrom: [eOk.id], validations: [], status: 'candidate',
    scope: { level: 'global' }, tags: [], trust: 'standard',
  }, { id: 'c_ok', now: T0 + 3000, revision: 1 })
  const cActive = makeCapability({
    title: 'operator-validated capability', principle: 'Verify the deployment port in a separate context.',
    trigger: 'When deploying the service.', guardrails: ['Never skip the check.'], limits: 'Local services only.',
    procedure: ['Verify port'], derivedFrom: [eOk.id], status: 'active',
    validations: [{
      l3Id: eOk.id, outcome: 'success', createdBy: 'operator', evidenceDetailId: dOp.id,
      contextKey: computeContextKey('global', 'session:sess-op-seed'),
      createdAt: iso(T0 + 4000),
    }],
    scope: { level: 'global' }, tags: [], trust: 'standard',
  }, { id: 'c_active', now: T0 + 4000, revision: 1 })
  const cNonDerived = makeCapability({
    title: 'non-derived capability', principle: 'p', trigger: 't', guardrails: ['g'], limits: 'l', procedure: [],
    derivedFrom: [eCandidate.id], validations: [], status: 'candidate',
    scope: { level: 'global' }, tags: [], trust: 'standard',
  }, { id: 'c_non_derived', now: T0 + 4500, revision: 1 })
  return {
    details: [dA, dB, dOp],
    keys: [kA, kB],
    experiences: [eOk, eCandidate],
    capabilities: [cOk, cActive, cNonDerived],
    suppressions: [],
  }
}

async function tempRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-operator-'))
  const config = normalizeConfig({ memoryDir: dir })
  const repo = await openRepository({ config })
  return {
    dir, config, repo,
    dispose: async () => {
      try { repo.close() } catch { /* ignore */ }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

async function seededRepo() {
  const env = await tempRepo()
  await env.repo.commit((draft) => {
    const seed = seedStore()
    draft.details.push(...seed.details)
    draft.keys.push(...seed.keys)
    draft.experiences.push(...seed.experiences)
    draft.capabilities.push(...seed.capabilities)
  }, { baseRevision: 0, reason: 'seed:operator-entries', now: T0 })
  const checked = validateStore((await env.repo.readCurrent()).store, { config: env.config })
  assert(checked.ok, `seed store must be valid: ${JSON.stringify(checked.errors)}`)
  return env
}

function handlersFor(repo, extra = {}) {
  const runtime = {
    repo,
    config: repo.config ?? {},
    now: () => NOW,
    scopeContextOf: () => ({}),
    ...extra,
  }
  return { runtime, handlers: createCommandHandlers(runtime) }
}

const agent = (id = 'sess-operator') => ({ id, session: { header: {} } })

// ---------------------------------------------------------------------------
// /memory backfill-captures (B4-C2)
// ---------------------------------------------------------------------------

function backfillRuntime(calls, responses) {
  let index = 0
  return {
    backfillCaptures: async (options) => {
      calls.push(options)
      const response = responses[Math.min(index, responses.length - 1)]
      index += 1
      return response
    },
  }
}

test('operator entries: /memory backfill-captures is dry-run by default and lists retryable/reason/source/estimate', async () => {
  const env = await tempRepo()
  try {
    const calls = []
    const dry = {
      ok: true, dryRun: true, confirm: false, confirmed: false,
      total: 2, retryableCount: 1, estimatedInputTokens: 1234, remaining: 2,
      pending: [
        {
          jobId: 'job_a', sessionId: 's1', compactionId: 'cmp_a', mode: 'backfill',
          retryable: true, reason: null, inputSource: 'session-log', estimatedInputTokens: 1234,
          attempts: 1, maxAttempts: 3,
        },
        {
          jobId: 'job_b', sessionId: 's2', compactionId: 'cmp_b', mode: 'retry',
          retryable: false, reason: 'missing-retry-inputs', inputSource: null, estimatedInputTokens: null,
        },
      ],
    }
    const { handlers } = handlersFor(env.repo, backfillRuntime(calls, [dry]))
    const result = await handlers.memory({ rawInput: 'backfill-captures', agent: agent() })
    assertEqual(result.kind, 'success')
    assertEqual(calls.length, 1)
    assertEqual(calls[0], { confirm: false }, 'default call must be dry-run and pass no ids/limit')
    for (const needle of [
      '待回填压缩捕获：共 2 个（可重试 1）', '估算 input ≈ 1234 tokens', '当前待处理捕获作业 2 个',
      'job_a', 'session=s1', 'compaction=cmp_a', 'mode=backfill', 'retryable=是', 'inputSource=session-log',
      '估算 inputTokens≈1234', 'job_b', 'retryable=否', 'reason=missing-retry-inputs',
      '未写入任何数据（dry-run）', '确认回填请显式追加 --confirm', '命令不会自动确认',
    ]) {
      assert(result.text.includes(needle), `dry-run text missing "${needle}"\n${result.text}`)
    }
  } finally {
    await env.dispose()
  }
})

test('operator entries: /memory backfill-captures --confirm reports captured/detailsAppended/failed/remaining and passes limit/id', async () => {
  const env = await tempRepo()
  try {
    const calls = []
    const confirmed = {
      ok: true, dryRun: false, confirm: true, confirmed: true,
      total: 2, processed: 2, captured: 1, detailsAppended: 2, failed: 1, skipped: 0,
      duplicate: 0, budgetPaused: 0, remaining: 1,
      budget: { maxCalls: 5, maxTokens: 100000, callsUsed: 2, estimatedTokensUsed: 2100, exhausted: false, reason: null },
      results: [
        { jobId: 'job_a', status: 'captured', detailIds: ['d_new_1', 'd_new_2'], revision: 5 },
        { jobId: 'job_b', status: 'failed', reason: 'model-error', error: 'provider 502' },
      ],
    }
    const { handlers } = handlersFor(env.repo, backfillRuntime(calls, [confirmed]))
    const result = await handlers.memory({ rawInput: 'backfill-captures --confirm --limit 1 --id job_a', agent: agent() })
    assertEqual(result.kind, 'success')
    assertEqual(calls.length, 1)
    assertEqual(calls[0], { confirm: true, limit: 1, ids: ['job_a'] })
    for (const needle of [
      '回填完成：捕获 1', '追加 L1 2', '失败 1', '跳过 0', '剩余待处理 1',
      '预算：调用 2/5', '估算 tokens 2100/100000', 'job_b', 'reason=model-error', 'provider 502',
      '可用 /memory recall',
    ]) {
      assert(result.text.includes(needle), `confirm text missing "${needle}"\n${result.text}`)
    }
  } finally {
    await env.dispose()
  }
})

test('operator entries: backfill command handles no-pending, bad flags, runtime errors and never auto-confirms', async () => {
  const env = await tempRepo()
  try {
    // no pending: clear message
    const calls = []
    const empty = { ok: true, dryRun: true, confirm: false, total: 0, retryableCount: 0, estimatedInputTokens: 0, remaining: 0, pending: [], targets: [] }
    let { handlers } = handlersFor(env.repo, backfillRuntime(calls, [empty]))
    let result = await handlers.memory({ rawInput: 'backfill-captures', agent: agent() })
    assertEqual(result.kind, 'success')
    assert(result.text.includes('没有待回填的压缩捕获'), result.text)
    assert(!result.text.includes('--confirm 会写入'), 'no-pending text must not ask for confirm')

    // invalid flags never reach the runtime
    calls.length = 0
    ;({ handlers } = handlersFor(env.repo, backfillRuntime(calls, [empty])))
    for (const [raw, needle] of [
      ['backfill-captures --limit 0', '--limit 需要正整数'],
      ['backfill-captures --limit abc', '--limit 需要正整数'],
      ['backfill-captures --id', '--id 需要一个 jobId 或 compactionId'],
      ['backfill-captures --bogus', '未知参数「--bogus」'],
    ]) {
      result = await handlers.memory({ rawInput: raw, agent: agent() })
      assertEqual(result.kind, 'error', raw)
      assert(result.text.includes(needle), `${raw} -> ${result.text}`)
    }
    assertEqual(calls.length, 0, 'invalid invocations must not call backfillCaptures')

    // runtime error is visible, not swallowed
    ;({ handlers } = handlersFor(env.repo, {
      backfillCaptures: async () => ({ ok: false, dryRun: true, error: 'model unavailable' }),
    }))
    result = await handlers.memory({ rawInput: 'backfill-captures --confirm', agent: agent() })
    assertEqual(result.kind, 'error')
    assert(result.text.includes('回填失败') && result.text.includes('model unavailable'), result.text)

    // runtime without the entry point
    ;({ handlers } = handlersFor(env.repo))
    result = await handlers.memory({ rawInput: 'backfill-captures', agent: agent() })
    assertEqual(result.kind, 'error')
    assert(result.text.includes('未提供 backfillCaptures'), result.text)

    // never auto-confirm: --confirm is the only confirmed call
    const seen = []
    ;({ handlers } = handlersFor(env.repo, backfillRuntime(seen, [empty, empty])))
    await handlers.memory({ rawInput: 'backfill-captures', agent: agent() })
    await handlers.memory({ rawInput: 'backfill-captures --confirm', agent: agent() })
    assertEqual(seen.map((item) => item.confirm), [false, true])
  } finally {
    await env.dispose()
  }
})

// ---------------------------------------------------------------------------
// /memory validate (E3)
// ---------------------------------------------------------------------------

test('operator entries: /memory validate success activates a reviewable L4 with a signed validation and a new revision', async () => {
  const env = await seededRepo()
  try {
    const { handlers } = handlersFor(env.repo)
    const before = await env.repo.currentRevision()
    const result = await handlers.memory({
      rawInput: 'validate c_ok e_ok success --note Worked in rehearsal.',
      agent: agent('sess-operator'),
    })
    assertEqual(result.kind, 'success', result.text)
    const current = await env.repo.readCurrent()
    const revision = current.revision
    assert(revision > before, 'validation must create a new revision')
    for (const needle of [`能力 c_ok`, 'L3 e_ok', '成功', '状态 active', `修订 ${revision}`, '证据 L1', '独立情境']) {
      assert(result.text.includes(needle), `validate text missing "${needle}"\n${result.text}`)
    }
    const cap = current.store.capabilities.find((item) => item.id === 'c_ok')
    assertEqual(cap.status, 'active', 'a success validation activates the candidate L4')
    assertEqual(cap.validations.length, 1)
    assertEqual(cap.validations[0].createdBy, 'operator')
    assertEqual(cap.validations[0].outcome, 'success')
    assert(typeof cap.validations[0].evidenceDetailId === 'string' && cap.validations[0].evidenceDetailId.length > 0)
    const operatorDetail = current.store.details.find((item) => item.id === cap.validations[0].evidenceDetailId)
    assert(operatorDetail !== undefined, 'operator evidence L1 written')
    assertEqual(operatorDetail.evidenceGrade, 'primary')
    assertEqual(operatorDetail.source.actor, 'operator')
    assertEqual(operatorDetail.source.sessionId, 'sess-operator')
    assertEqual(checkCapabilityEvidence(current.store, cap).hasSuccessMigration, true)
    const checked = validateStore(current.store, { config: env.config })
    assert(checked.ok, `store after validation must stay valid: ${JSON.stringify(checked.errors)}`)
  } finally {
    await env.dispose()
  }
})

test('operator entries: /memory validate failure demotes an active L4 to contested and keeps the store valid', async () => {
  const env = await seededRepo()
  try {
    const { handlers } = handlersFor(env.repo)
    // c_active is active thanks to a signed validation; a failure demotes it.
    const before = await env.repo.currentRevision()
    const result = await handlers.memory({
      rawInput: 'validate c_active e_ok failure --note Failed in the second rehearsal.',
      agent: agent('sess-operator-2'),
    })
    assertEqual(result.kind, 'success', result.text)
    assert(result.text.includes('失败') && result.text.includes('状态 contested'), result.text)
    const current = await env.repo.readCurrent()
    assert(current.revision > before)
    assert(result.text.includes(`修订 ${current.revision}`), result.text)
    const cap = current.store.capabilities.find((item) => item.id === 'c_active')
    assertEqual(cap.status, 'contested')
    assertEqual(cap.validations.length, 2)
    assertEqual(cap.validations[1].outcome, 'failure')
    assertEqual(cap.validations[1].createdBy, 'operator')
    const checked = validateStore(current.store, { config: env.config })
    assert(checked.ok, `store after failed validation must stay valid: ${JSON.stringify(checked.errors)}`)
  } finally {
    await env.dispose()
  }
})

test('operator entries: /memory validate rejects invalid outcome/targets with clear errors and writes nothing', async () => {
  const env = await seededRepo()
  try {
    const { handlers } = handlersFor(env.repo)
    const before = await env.repo.currentRevision()
    const cases = [
      ['validate', '用法：/memory validate'],
      ['validate c_ok e_ok', '用法：/memory validate'],
      ['validate c_ok e_ok maybe', '结果必须是 success 或 failure（收到「maybe」）'],
      ['validate c_missing e_ok success', '找不到目标'],
      ['validate c_ok e_cand success', '不在能力 c_ok 的 derivedFrom 中'],
      ['validate c_non_derived e_cand success', 'L3 e_cand 不是 active'],
      ['validate c_ok e_ok success --bogus', '未知参数「--bogus」'],
    ]
    for (const [raw, needle] of cases) {
      const result = await handlers.memory({ rawInput: raw, agent: agent() })
      assertEqual(result.kind, 'error', `${raw} must be rejected`)
      assert(result.text.includes(needle), `${raw} -> ${result.text}`)
    }
    assertEqual(await env.repo.currentRevision(), before, 'rejected validations write nothing')

    // Same-context rejection has a dedicated operator-facing explanation.
    const { formatValidationFailure } = await import('../src/commands.js')
    const sameContext = formatValidationFailure({ ok: false, code: 'validation-context-same' }, { capabilityId: 'c_ok', l3Id: 'e_ok', outcome: 'success' })
    assert(sameContext.includes('同一批 session 来源') && sameContext.includes('另一个会话'), sameContext)
  } finally {
    await env.dispose()
  }
})

// ---------------------------------------------------------------------------
// /memory pin | unpin (B5)
// ---------------------------------------------------------------------------

test('operator entries: /memory pin and unpin set/clear the store flag through a real revision', async () => {
  const env = await seededRepo()
  try {
    const { handlers } = handlersFor(env.repo)
    const start = await env.repo.currentRevision()

    const pinned = await handlers.memory({ rawInput: 'pin k_a', agent: agent() })
    assertEqual(pinned.kind, 'success', pinned.text)
    assert(pinned.text.includes('已 pin k_a') && pinned.text.includes('L2 关键信息'), pinned.text)
    let current = await env.repo.readCurrent()
    assertEqual(current.revision, start + 1)
    assert(pinned.text.includes(`修订 ${current.revision}`), pinned.text)
    let record = current.store.keys.find((item) => item.id === 'k_a')
    assertEqual(record.pin, true)
    assertEqual(isProtectedRecord(record), true, 'a pinned record is protected')
    assertEqual(record.status, 'active', 'pin never changes status')

    // idempotent: no revision, explicit message
    const again = await handlers.memory({ rawInput: 'pin k_a', agent: agent() })
    assertEqual(again.kind, 'success')
    assert(again.text.includes('已经处于 pin 状态') && again.text.includes('未变'), again.text)
    assertEqual(await env.repo.currentRevision(), start + 1)

    // L3 and L4 pins work too
    assertEqual((await handlers.memory({ rawInput: 'pin e_ok', agent: agent() })).kind, 'success')
    assertEqual((await handlers.memory({ rawInput: 'pin c_active', agent: agent() })).kind, 'success')
    current = await env.repo.readCurrent()
    assertEqual(current.store.experiences.find((item) => item.id === 'e_ok').pin, true)
    assertEqual(current.store.capabilities.find((item) => item.id === 'c_active').pin, true)

    // unpin clears the field (not `false`)
    const unpinned = await handlers.memory({ rawInput: 'unpin k_a', agent: agent() })
    assertEqual(unpinned.kind, 'success', unpinned.text)
    assert(unpinned.text.includes('已取消 pin k_a'), unpinned.text)
    current = await env.repo.readCurrent()
    record = current.store.keys.find((item) => item.id === 'k_a')
    assertEqual(record.pin, undefined, 'unpin removes the pin field')
    const noop = await handlers.memory({ rawInput: 'unpin k_a', agent: agent() })
    assertEqual(noop.kind, 'success')
    assert(noop.text.includes('本来就没有 pin'), noop.text)

    // L1 is never pinnable, candidates are not live, unknown ids fail clearly
    const revBefore = await env.repo.currentRevision()
    for (const [raw, needle] of [
      ['pin d_a', 'L1 详细情报'],
      ['pin e_cand', '不是 active'],
      ['pin nope', '没有找到记录 nope'],
      ['pin', '用法：/memory pin <id>'],
      ['pin k_a extra', '用法：/memory pin <id>'],
      ['unpin', '用法：/memory unpin <id>'],
    ]) {
      const result = await handlers.memory({ rawInput: raw, agent: agent() })
      assertEqual(result.kind, 'error', `${raw} must be rejected`)
      assert(result.text.includes(needle), `${raw} -> ${result.text}`)
    }
    assertEqual(await env.repo.currentRevision(), revBefore, 'rejected pins write nothing')
  } finally {
    await env.dispose()
  }
})

test('operator entries: pin helper validates targets without requiring a command and reports revision/no-op', async () => {
  const env = await seededRepo()
  try {
    const before = await env.repo.currentRevision()
    const badRepo = await setRecordPin(null, { id: 'k_a' })
    assertEqual(badRepo.ok, false)
    assertEqual(badRepo.code, 'repo-unavailable')
    const empty = await setRecordPin(env.repo, { id: '' })
    assertEqual(empty.ok, false)
    assertEqual(empty.code, 'invalid-target')
    const notFound = await setRecordPin(env.repo, { id: 'zzz' })
    assertEqual(notFound.code, 'not-found')
    const l1 = await setRecordPin(env.repo, { id: 'd_a' })
    assertEqual(l1.code, 'layer-not-pinnable')
    assert(l1.message.includes('L1'))
    const candidate = await setRecordPin(env.repo, { id: 'c_ok' })
    assertEqual(candidate.code, 'record-not-active')
    const pin = await setRecordPin(env.repo, { id: 'k_b', now: NOW })
    assertEqual(pin.ok, true)
    assertEqual(pin.changed, true)
    assertEqual(pin.revision, before + 1)
    const repin = await setRecordPin(env.repo, { id: 'k_b', now: NOW })
    assertEqual(repin.ok, true)
    assertEqual(repin.changed, false)
    assertEqual(repin.revision, before + 1)
  } finally {
    await env.dispose()
  }
})

// ---------------------------------------------------------------------------
// no model path
// ---------------------------------------------------------------------------

test('operator entries: pin/validate are not model tools and dream patches cannot write pin or validations', async () => {
  const tools = {}
  const toolCtx = { tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } } }
  setupV3Tools({
    ctx: toolCtx,
    getRepo: async () => null,
    getConfig: () => normalizeConfig({ memoryDir: '/tmp/dsm-operator-unused' }),
    getRuntime: () => ({}),
  })
  const names = Object.keys(tools).sort()
  assertEqual(names, ['forget_memory', 'get_memory', 'load_session_memory', 'note', 'recall_memory', 'remember', 'save_memory'])
  for (const name of names) {
    assert(!/pin|validat/i.test(name), `no model tool may expose operator pin/validate (${name})`)
  }

  // `pin` is operator/UI-only. create_key recognizes it only so the validator
  // can reject that single op (`pin-not-writable`); every other model op does
  // not even accept the field.
  assert(Array.isArray(OP_FIELDS.create_key.notWritable) && OP_FIELDS.create_key.notWritable.includes('pin'))
  const unknownField = (ops, stage = 'integrate') => validatePatchShape({
    schema: PATCH_SCHEMA, stage, baseRevision: 1, summary: 'x', ops,
  }, { stage })
  const updatePin = unknownField([{ op: 'update_key', id: 'k_a', statement: 'y', pin: true }])
  assertEqual(updatePin.ok, false)
  assert(updatePin.errors.some((item) => item.code === 'unknown-field'), JSON.stringify(updatePin.errors))
  const createPinned = unknownField([{
    op: 'create_experience', tmpId: 'e1', situation: 's', insight: 'i', outcome: 'o', limits: 'l',
    derivedFrom: ['k_a'], pin: true,
  }], 'distill')
  assertEqual(createPinned.ok, false)
  assert(createPinned.errors.some((item) => item.code === 'unknown-field'), JSON.stringify(createPinned.errors))
  // Model patches can never author `validations` either.
  const modelValidation = unknownField([{
    op: 'create_capability', tmpId: 'c1', principle: 'p', trigger: 't', guardrails: ['g'], limits: 'l',
    derivedFrom: ['e_ok'], validations: [{ l3Id: 'e_ok', outcome: 'success', createdBy: 'operator' }],
  }], 'generalize')
  assertEqual(modelValidation.ok, false)
  assert(modelValidation.errors.some((item) => item.code === 'unknown-field'), JSON.stringify(modelValidation.errors))

  // A model-signed validation is never accepted as an activation basis, even
  // when it points at real evidence.
  const store = seedStore()
  const capability = { ...store.capabilities[0], validations: [{ l3Id: 'e_ok', outcome: 'success', createdBy: 'dream', contextKey: 'x', evidenceDetailId: 'd_op' }] }
  const check = checkOperatorValidation(store, capability, capability.validations[0])
  assertEqual(check.valid, false)
  assertEqual(check.reason, 'not-operator-signed')
  assertEqual(checkCapabilityEvidence(store, capability).hasSuccessMigration, false)
})

// ---------------------------------------------------------------------------
// bridge actions
// ---------------------------------------------------------------------------

function makeReq({ method = 'GET', view = null, action = null, body, token, headers = {} } = {}) {
  const url = new URL(`http://127.0.0.1${PATH}`)
  if (view !== null) url.searchParams.set('view', view)
  if (action !== null) url.searchParams.set('action', action)
  const finalHeaders = { host: HOST }
  if (method === 'POST' && body !== undefined) finalHeaders['content-type'] = 'application/json'
  if (token !== undefined && token !== null) finalHeaders[BRIDGE_CSRF_HEADER] = token
  for (const [name, value] of Object.entries(headers)) finalHeaders[name.toLowerCase()] = value
  const req = fakeRequest({ method, url: `${url.pathname}${url.search}`, body })
  req.headers = finalHeaders
  return req
}

async function call(handler, options = {}) {
  const { res, out } = fakeResponse()
  await handler(makeReq(options), res)
  let json = null
  try { json = JSON.parse(out.body) } catch { /* not json */ }
  return { status: out.status, json, raw: out.body }
}

async function bridgeEnv({ repo, config, runtime = {} }) {
  resetBridgeTokenCache()
  const handler = createBridgeHandler({
    getRepo: async () => repo,
    getConfig: () => config ?? repo.config,
    getRuntime: () => runtime,
    webCtx: null,
    name: 'dsh-structured-memory',
    now: () => NOW,
  })
  const boot = await call(handler, { view: 'bootstrap' })
  assertEqual(boot.status, 200, boot.raw)
  assert(boot.json.ok === true, boot.raw)
  return { handler, token: boot.json.token }
}

test('operator entries bridge: captures.backfill is routed to the runtime, dry-run by default, confirm explicit', async () => {
  const env = await tempRepo()
  try {
    const calls = []
    const runtime = {
      backfillCaptures: async (options) => {
        calls.push(options)
        if (options.confirm === true) {
          return { ok: true, dryRun: false, confirm: true, confirmed: true, total: 1, captured: 1, detailsAppended: 1, failed: 0, skipped: 0, duplicate: 0, budgetPaused: 0, remaining: 0, results: [] }
        }
        return {
          ok: true, dryRun: true, confirm: false, confirmed: false, total: 1, retryableCount: 1,
          estimatedInputTokens: 900, remaining: 1,
          pending: [{ jobId: 'job_1', sessionId: 's1', compactionId: 'cmp_1', retryable: true, reason: null, inputSource: 'session-log', estimatedInputTokens: 900 }],
        }
      },
    }
    const { handler, token } = await bridgeEnv({ repo: env.repo, config: env.config, runtime })
    const preview = await call(handler, { method: 'POST', action: 'captures.backfill', token, body: {} })
    assertEqual(preview.status, 200, preview.raw)
    assertEqual(preview.json.ok, true)
    assertEqual(preview.json.dryRun, true)
    assertEqual(preview.json.pending[0].jobId, 'job_1')
    assertEqual(calls[0], { confirm: false }, 'bridge must not confirm on its own')

    const confirmed = await call(handler, { method: 'POST', action: 'captures.backfill', token, body: { confirm: true, limit: 2, ids: ['job_1', 'cmp_2'] } })
    assertEqual(confirmed.status, 200, confirmed.raw)
    assertEqual(confirmed.json.captured, 1)
    assertEqual(calls[1], { confirm: true, limit: 2, ids: ['job_1', 'cmp_2'] })

    const badLimit = await call(handler, { method: 'POST', action: 'captures.backfill', token, body: { limit: -1 } })
    assertEqual(badLimit.status, 400)
    assertEqual(badLimit.json.code, 'invalid-limit')
    assertEqual(calls.length, 2, 'invalid requests never reach the runtime')

    const badIds = await call(handler, { method: 'POST', action: 'captures.backfill', token, body: { ids: ['  '] } })
    assertEqual(badIds.status, 400)
    assertEqual(badIds.json.code, 'invalid-id')

    const failing = await bridgeEnv({ repo: env.repo, config: env.config, runtime: { backfillCaptures: async () => ({ ok: false, error: 'model unavailable' }) } })
    const failure = await call(failing.handler, { method: 'POST', action: 'captures.backfill', token: failing.token, body: { confirm: true } })
    assertEqual(failure.status, 400)
    assertEqual(failure.json.code, 'backfill-failed')
    assert(failure.json.message.includes('model unavailable'), failure.raw)

    const missing = await bridgeEnv({ repo: env.repo, config: env.config, runtime: {} })
    const unavailable = await call(missing.handler, { method: 'POST', action: 'captures.backfill', token: missing.token, body: {} })
    assertEqual(unavailable.status, 503)
    assertEqual(unavailable.json.code, 'backfill-unavailable')
  } finally {
    await env.dispose()
  }
})

test('operator entries bridge: capabilities.validate records an operator-signed validation through the lifecycle helper', async () => {
  const env = await seededRepo()
  try {
    // No runtime.recordCapabilityValidation: the bridge must fall back to the
    // lifecycle helper with the repository (the real operator path).
    const { handler, token } = await bridgeEnv({ repo: env.repo, config: env.config, runtime: {} })
    const success = await call(handler, {
      method: 'POST', action: 'capabilities.validate', token,
      body: { capabilityId: 'c_ok', l3Id: 'e_ok', outcome: 'success', note: 'bridge rehearsal', sessionId: 'sess-bridge-op' },
    })
    assertEqual(success.status, 200, success.raw)
    assertEqual(success.json.ok, true)
    assertEqual(success.json.status, 'active')
    assert(typeof success.json.revision === 'number')
    assert(/^d_/.test(success.json.evidenceDetailId || ''), success.raw)
    let current = await env.repo.readCurrent()
    const cap = current.store.capabilities.find((item) => item.id === 'c_ok')
    assertEqual(cap.status, 'active')
    assertEqual(cap.validations.at(-1).createdBy, 'operator')
    assertEqual(cap.validations.at(-1).note, 'bridge rehearsal')

    const failure = await call(handler, {
      method: 'POST', action: 'capabilities.validate', token,
      body: { capabilityId: 'c_active', l3Id: 'e_ok', outcome: 'failure', sessionId: 'sess-bridge-op-2' },
    })
    assertEqual(failure.status, 200, failure.raw)
    assertEqual(failure.json.status, 'contested')
    current = await env.repo.readCurrent()
    assertEqual(current.store.capabilities.find((item) => item.id === 'c_active').status, 'contested')

    const invalidOutcome = await call(handler, {
      method: 'POST', action: 'capabilities.validate', token,
      body: { capabilityId: 'c_ok', l3Id: 'e_ok', outcome: 'maybe' },
    })
    assertEqual(invalidOutcome.status, 400)
    assertEqual(invalidOutcome.json.code, 'invalid-outcome')
    const missingField = await call(handler, { method: 'POST', action: 'capabilities.validate', token, body: { l3Id: 'e_ok', outcome: 'success' } })
    assertEqual(missingField.status, 400)
    assertEqual(missingField.json.code, 'invalid-input')
    const notFound = await call(handler, {
      method: 'POST', action: 'capabilities.validate', token,
      body: { capabilityId: 'c_missing', l3Id: 'e_ok', outcome: 'success' },
    })
    assertEqual(notFound.status, 404)
    assertEqual(notFound.json.code, 'not-found')
    const notDerived = await call(handler, {
      method: 'POST', action: 'capabilities.validate', token,
      body: { capabilityId: 'c_ok', l3Id: 'e_cand', outcome: 'success' },
    })
    assertEqual(notDerived.status, 400)
    assertEqual(notDerived.json.code, 'l3-not-derived')
  } finally {
    await env.dispose()
  }
})

// ---------------------------------------------------------------------------
// plugin registration: the new subcommands go through the registered /memory
// ---------------------------------------------------------------------------

function fakePluginCtx() {
  const commands = {}
  const webCtx = {
    webServer: { register: () => () => {} },
    commands: { register(definition) { commands[definition.name] = definition; return () => {} } },
    get: () => undefined,
    effect: (fn) => { fn() },
  }
  const ctx = {
    tools: { register: () => () => {} },
    systemPrompt: { context: () => () => {} },
    on: () => () => {},
    inject: (_deps, callback) => { callback(webCtx) },
    get: () => undefined,
    effect: (fn) => { fn() },
  }
  return { ctx, commands }
}

test('operator entries: the registered /memory command reaches backfill/pin/validate and reports clear errors', async () => {
  const { apply } = await import('../src/plugin.js')
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-operator-reg-'))
  try {
    const fake = fakePluginCtx()
    const runtime = apply(fake.ctx, { memoryDir: dir, v3Enabled: true })
    await runtime.initialized
    assert(fake.commands.memory !== undefined && typeof fake.commands.memory.handler === 'function', 'the /memory command must be registered')
    const invoke = (rawInput) => fake.commands.memory.handler({ rawInput, agent: agent('sess-reg') })

    const backfill = await invoke('backfill-captures')
    assertEqual(backfill.kind, 'success', backfill.text)
    assert(backfill.text.includes('没有待回填的压缩捕获'), backfill.text)

    const pin = await invoke('pin nope')
    assertEqual(pin.kind, 'error')
    assert(pin.text.includes('没有找到记录 nope'), pin.text)

    const validate = await invoke('validate c_missing e_missing success')
    assertEqual(validate.kind, 'error')
    assert(validate.text.includes('找不到目标'), validate.text)

    const usage = await invoke('bogus-subcommand')
    assertEqual(usage.kind, 'error')
    assert(usage.text.includes('backfill-captures') && usage.text.includes('validate') && usage.text.includes('pin <id>'), usage.text)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
