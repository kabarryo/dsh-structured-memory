/**
 * B4 capture recovery tests (C1/C2/C3):
 *   C1 — atomic once-only per (sessionId, compactionId) inside the commit tx,
 *        concurrent + staggered captures, concurrent fallback checkpoints, and
 *        coordinationWrite rollback semantics.
 *   C2 — capture_pending dry-run + operator retry/backfill: appends a linked
 *        primary while keeping the old checkpoint immutable, updates the ledger
 *        atomically, respects suppression/privacy/budget/maxAttempts, and is
 *        idempotent under concurrent retries. Legacy jobs without stored
 *        inputs are listed non-retryable; session-log / explicit inputs work.
 *   C3 — catch-up has no implicit 100-session cap, and explicit paging resumes
 *        from a persistent cursor even for an unordered sessionPersistence.
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test, assert, assertEqual, tempStore } from './lib/harness.mjs'
import { openRepository } from '../src/store/repository.js'
import { normalizeConfig } from '../src/config.js'
import { hashNormalizedText } from '../src/schema/privacy.js'
import { makeDetail } from '../src/schema/layers.js'
import {
  extractCompactionEvents,
  splitShadowedMessages,
  captureCompaction,
  retryPendingCaptures,
  catchUpCompactions,
} from '../src/adapters/compaction-capture.js'
import { CAPTURE_SCHEMA } from '../src/dream/capture-prompt.js'

const BASE_TIME = Date.UTC(2026, 11, 14, 4, 0, 0)
const NOW = BASE_TIME + 2 * 60 * 60 * 1000

const MODEL_OVERRIDES = {
  captureModelProvider: 'test-provider',
  captureModel: 'capture-model',
  captureModelReasoningEffort: 'low',
}
const NO_MODEL_OVERRIDES = { captureModelProvider: '', captureModel: '' }

async function setup(overrides = {}, now = NOW) {
  const temp = await tempStore()
  const config = normalizeConfig({ memoryDir: temp.dir, ...overrides })
  const repo = await openRepository({ config, now: () => now })
  return {
    repo,
    config,
    dir: temp.dir,
    async dispose() {
      try { repo.close() } catch { /* ignore */ }
      await temp.dispose()
    },
  }
}

async function reopen(ctx, overrides = {}, now = NOW) {
  const config = normalizeConfig({ memoryDir: ctx.dir, ...overrides })
  const repo = await openRepository({ config, now: () => now })
  return { repo, config }
}

function makeEvents({ compactionId = 'cmp_1', summary = 'Summary: the user prefers pnpm and keeps the staging port at 3080.' } = {}) {
  const events = []
  const add = (seq, type, data) => {
    const event = { seq, type, time: BASE_TIME + seq * 1000, data }
    events.push(event)
    return event
  }
  add(0, 'user/message', {
    id: 'u_0', role: 'user',
    content: [{ type: 'text', text: '请记住：我偏好 pnpm，不要用 npm。项目使用 Node 22。' }],
    source: { kind: 'user' },
  })
  add(1, 'assistant/message', {
    turn: 1, step: 1,
    message: {
      id: 'a_1', role: 'assistant',
      content: [{ type: 'text', text: '我建议使用 yarn 来安装依赖。' }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    },
    stream: [],
  })
  add(6, 'compaction/summary', {
    compactionId,
    summary: [{ type: 'text', text: summary }],
    shadowedRange: { start: 0, end: 2 },
    shadowedSeqs: [0, 1],
    shadowedTokenCount: 123,
    provider: 'deepseek',
    model: 'summary-model',
    usage: { inputTokens: 11, outputTokens: 7 },
  })
  add(7, 'compaction/end', { compactionId, turn: null })
  return events
}

const PRIMARY_CANDIDATE = {
  tmpId: 'c1', kind: 'constraint',
  content: '我偏好 pnpm，不要用 npm。', title: '包管理器偏好',
  quote: '我偏好 pnpm，不要用 npm。', messageSeq: 0,
}

function fakeClient(candidates = [PRIMARY_CANDIDATE], options = {}) {
  const calls = []
  return {
    calls,
    async complete(request) {
      calls.push(request)
      if (options.onCall !== undefined) await options.onCall(request, calls.length)
      if (options.error !== undefined) throw (options.error instanceof Error ? options.error : new Error(String(options.error)))
      if (options.result !== undefined) return options.result
      return {
        text: JSON.stringify({ schema: CAPTURE_SCHEMA, candidates }),
        usage: { inputTokens: 123, outputTokens: 45, cacheTokens: 6 },
        provider: 'test-provider',
        model: 'capture-model',
      }
    },
  }
}

function fixture({ compactionId = 'cmp_1', sessionId = 's_1', summary } = {}) {
  const events = makeEvents({ compactionId, ...(summary !== undefined ? { summary } : {}) })
  const extracted = extractCompactionEvents(compactionId, events)
  assert(extracted !== null, 'fixture should contain a summary+end pair')
  const shadowedMessages = splitShadowedMessages(sessionId, events, extracted.shadowedSeqs)
  return { events, extracted, shadowedMessages, compaction: { ...extracted, sessionId } }
}

async function runCapture({ repo, config, client, compaction, shadowedMessages, notes = [], now = NOW }) {
  return captureCompaction({ repo, config, client, compaction, shadowedMessages, notes, now })
}

async function readDetails(repo) {
  return (await repo.readCurrent()).store.details
}

async function stagingDirs(repo) {
  try {
    return (await readdir(join(repo.root, 'generations'))).filter((name) => name.startsWith('.staging-'))
  } catch {
    return []
  }
}

function pendingCaptureJobs(repo) {
  return repo.coordination.listJobs({ kind: 'capture', limit: 1000 })
}

// ---------------------------------------------------------------------------
// C1 — atomic once-only claim inside the generation commit
// ---------------------------------------------------------------------------

test('v3 capture C1: simultaneous captures for one compaction write one detail, one revision and one ledger winner', async () => {
  const ctx = await setup(MODEL_OVERRIDES)
  try {
    const fx = fixture()
    let waiting = 0
    let release = null
    const releasePromise = new Promise((resolve) => { release = resolve })
    const makeBarrierClient = () => ({
      calls: 0,
      async complete() {
        this.calls += 1
        waiting += 1
        if (waiting === 2) release()
        await releasePromise
        return {
          text: JSON.stringify({ schema: CAPTURE_SCHEMA, candidates: [PRIMARY_CANDIDATE] }),
          usage: { inputTokens: 1, outputTokens: 1 },
          provider: 'test-provider', model: 'capture-model',
        }
      },
    })
    const clientA = makeBarrierClient()
    const clientB = makeBarrierClient()
    const results = await Promise.all([
      runCapture({ repo: ctx.repo, config: ctx.config, client: clientA, ...fx }),
      runCapture({ repo: ctx.repo, config: ctx.config, client: clientB, ...fx }),
    ])
    assertEqual(results.map((r) => r.status).sort(), ['captured', 'duplicate'])
    assertEqual(results.filter((r) => r.status === 'captured').length, 1)
    const winner = results.find((r) => r.status === 'captured')
    const loser = results.find((r) => r.status === 'duplicate')
    assertEqual(loser.detailIds, [])
    assertEqual(winner.detailIds.length, 1)

    const current = await ctx.repo.readCurrent()
    assertEqual(current.revision, 1, 'exactly one revision')
    assertEqual(current.store.details.length, 1, 'exactly one L1 detail')
    assertEqual(current.store.details[0].id, winner.detailIds[0])
    assertEqual(current.store.details[0].evidenceGrade, 'primary')

    const ledger = ctx.repo.coordination.listCompactions('s_1')
    assertEqual(ledger.length, 1)
    assertEqual(ledger[0].detailId, winner.detailIds[0], 'ledger points at the winning detail')
    assertEqual(ledger[0].compactionId, 'cmp_1')

    const jobs = pendingCaptureJobs(ctx.repo)
    assertEqual(jobs.length, 1, 'one capture job row')
    assertEqual(jobs[0].status, 'captured')
    assertEqual(jobs[0].payload.detailIds, winner.detailIds)
    assertEqual(await stagingDirs(ctx.repo), [], 'no staging directory left behind')
  } finally {
    await ctx.dispose()
  }
})

test('v3 capture C1: staggered capture that passed the pre-check becomes duplicate, not a second L1/fallback', async () => {
  const ctx = await setup(MODEL_OVERRIDES)
  try {
    const fx = fixture()
    let bEntered = null
    const bEnteredPromise = new Promise((resolve) => { bEntered = resolve })
    const clientB = {
      calls: 0,
      async complete() {
        this.calls += 1
        bEntered()
        // B passed the pre-check before A committed; it waits until A's commit
        // is visible so B's model result arrives after the winner.
        for (let i = 0; i < 2000; i += 1) {
          if (ctx.repo.coordination.hasCompaction('s_1', 'cmp_1')) break
          await new Promise((resolve) => setTimeout(resolve, 2))
        }
        return {
          text: JSON.stringify({ schema: CAPTURE_SCHEMA, candidates: [PRIMARY_CANDIDATE] }),
          usage: { inputTokens: 1, outputTokens: 1 },
          provider: 'test-provider', model: 'capture-model',
        }
      },
    }
    const clientA = {
      calls: 0,
      async complete() {
        this.calls += 1
        await bEnteredPromise
        return {
          text: JSON.stringify({ schema: CAPTURE_SCHEMA, candidates: [PRIMARY_CANDIDATE] }),
          usage: { inputTokens: 1, outputTokens: 1 },
          provider: 'test-provider', model: 'capture-model',
        }
      },
    }
    const pB = runCapture({ repo: ctx.repo, config: ctx.config, client: clientB, ...fx })
    await bEnteredPromise
    const pA = runCapture({ repo: ctx.repo, config: ctx.config, client: clientA, ...fx })
    const [rB, rA] = await Promise.all([pB, pA])
    assertEqual(rA.status, 'captured')
    assertEqual(rB.status, 'duplicate')
    assertEqual(rB.detailIds, [])
    assertEqual((await ctx.repo.currentRevision()), 1, 'no fallback checkpoint from the stale loser')
    const details = await readDetails(ctx.repo)
    assertEqual(details.length, 1)
    assertEqual(details[0].evidenceGrade, 'primary', 'loser must not append a checkpoint')
    assertEqual(ctx.repo.coordination.listCompactions('s_1')[0].detailId, details[0].id)
    const job = ctx.repo.coordination.getJob(rA.jobId)
    assertEqual(job.status, 'captured')
    assertEqual(job.payload.detailIds, [details[0].id])
    assertEqual(await stagingDirs(ctx.repo), [])
  } finally {
    await ctx.dispose()
  }
})

test('v3 capture C1: concurrent fallback checkpoints still claim once (one checkpoint, one revision)', async () => {
  const ctx = await setup(NO_MODEL_OVERRIDES)
  try {
    const fx = fixture()
    const results = await Promise.all([
      runCapture({ repo: ctx.repo, config: ctx.config, client: null, ...fx }),
      runCapture({ repo: ctx.repo, config: ctx.config, client: null, ...fx }),
    ])
    assertEqual(results.map((r) => r.status).sort(), ['checkpoint', 'duplicate'])
    const winner = results.find((r) => r.status === 'checkpoint')
    assertEqual(winner.detailIds.length, 1)
    const current = await ctx.repo.readCurrent()
    assertEqual(current.revision, 1)
    assertEqual(current.store.details.length, 1)
    assertEqual(current.store.details[0].evidenceGrade, 'checkpoint')
    const ledger = ctx.repo.coordination.listCompactions('s_1')
    assertEqual(ledger.length, 1)
    assertEqual(ledger[0].detailId, winner.detailIds[0])
    const job = ctx.repo.coordination.getJob(winner.jobId)
    assertEqual(job.status, 'capture_pending')
    assertEqual(job.payload.detailIds, winner.detailIds)
    assertEqual(await stagingDirs(ctx.repo), [])
  } finally {
    await ctx.dispose()
  }
})

test('v3 capture C1: coordinationWrite runs inside the commit transaction and a throw rolls back claim, token and staging', async () => {
  const ctx = await setup()
  try {
    const token = ctx.repo.issueCaptureRequest({ sessionId: 's_token', messageText: '请记住：记住这个事实。', messageSeq: 0 })
    const makeDetailFor = (revision) => makeDetail({
      title: 'atomic hook fact',
      content: '请记住：记住这个事实。',
      kind: 'constraint',
      quote: '请记住：记住这个事实。',
      evidenceGrade: 'primary',
      source: { actor: 'user', sessionId: 's_token', seq: 0, at: new Date(NOW).toISOString() },
      scope: { level: 'global' },
    }, { revision, now: NOW, generatedBy: { kind: 'agent', sessionId: 's_token', dreamId: null } })

    // The hook throws after claiming a ledger row; the whole commit must roll
    // back (claim not visible, token unused, no revision, staging removed).
    let failed = false
    try {
      await ctx.repo.commit((draft) => {
        draft.details.push(makeDetailFor(1))
      }, {
        baseRevision: 0,
        token: { id: token.id, sessionId: 's_token', messageSeq: 0 },
        reason: 'test: coordinationWrite throw',
        now: NOW,
        coordinationWrite: (coord) => {
          coord.claimCompaction('s_token', 'cmp_atomic', 'd_claimed', { summarySeq: 6, capturedAt: NOW })
          throw new Error('claim failed inside tx')
        },
      })
    } catch (error) {
      failed = true
      assert(/claim failed inside tx/.test(String(error?.message ?? error)))
    }
    assert(failed, 'commit must reject when coordinationWrite throws')
    assertEqual(await ctx.repo.currentRevision(), 0, 'no revision produced')
    assertEqual(await readDetails(ctx.repo), [])
    assertEqual(ctx.repo.coordination.hasCompaction('s_token', 'cmp_atomic'), false, 'ledger claim rolled back')
    const tokenAfterFail = ctx.repo.coordination.getToken(token.id)
    assert(tokenAfterFail.usedAt === null || tokenAfterFail.usedAt === undefined, 'token must not be consumed on rollback')
    assertEqual(await stagingDirs(ctx.repo), [], 'staging generation cleaned up')

    // A successful hook commits the claim atomically with the generation + token.
    const good = makeDetailFor(1)
    const result = await ctx.repo.commit((draft) => {
      draft.details.push(good)
    }, {
      baseRevision: 0,
      token: { id: token.id, sessionId: 's_token', messageSeq: 0 },
      reason: 'test: coordinationWrite success',
      now: NOW,
      coordinationWrite: (coord) => {
        const inserted = coord.claimCompaction('s_token', 'cmp_atomic', good.id, { summarySeq: 6, capturedAt: NOW })
        if (!inserted) throw new Error('unexpected duplicate')
      },
    })
    assertEqual(result.revision, 1)
    assertEqual(ctx.repo.coordination.hasCompaction('s_token', 'cmp_atomic'), true)
    assertEqual(ctx.repo.coordination.getCompaction('s_token', 'cmp_atomic').detailId, good.id)
    const tokenAfterSuccess = ctx.repo.coordination.getToken(token.id)
    assertEqual(tokenAfterSuccess.usedAt, NOW)
    assertEqual(tokenAfterSuccess.usedRevision, 1)
    // Second claim never overwrites the winner's detailId.
    assertEqual(ctx.repo.coordination.claimCompaction('s_token', 'cmp_atomic', 'd_other', { summarySeq: 6, capturedAt: NOW + 1 }), false)
    assertEqual(ctx.repo.coordination.getCompaction('s_token', 'cmp_atomic').detailId, good.id)
  } finally {
    await ctx.dispose()
  }
})

// ---------------------------------------------------------------------------
// C2 — capture_pending retry + operator backfill
// ---------------------------------------------------------------------------

async function createPendingCheckpoint(ctx, fx = fixture()) {
  const result = await runCapture({
    repo: ctx.repo, config: ctx.config, client: null, ...fx,
  })
  assertEqual(result.status, 'checkpoint')
  const job = ctx.repo.coordination.getJob(result.jobId)
  assert(job !== null, 'pending capture job exists')
  return { result, job, oldDetailId: result.detailIds[0], ...fx }
}

test('v3 capture C2: dry-run lists pending checkpoint; confirmed retry appends linked primary, keeps old checkpoint, updates ledger/job', async () => {
  const ctx = await setup(NO_MODEL_OVERRIDES)
  try {
    const fx = fixture({ summary: 'Summary: public summary fact. <private>hidden-summary-token</private>' })
    const pending = await createPendingCheckpoint(ctx, fx)
    assertEqual(pending.job.status, 'capture_pending')
    assertEqual(pending.job.attempts, 0)
    assert(pending.job.payload.retryInputs !== undefined && pending.job.payload.retryInputs !== null, 'pending job stores scrubbed retry inputs')
    assertEqual(pending.job.payload.retryInputs.summary.includes('hidden-summary-token'), false, 'retry inputs never store private spans')
    assertEqual(pending.job.payload.retryInputs.shadowedMessages.length, 2)

    const modelCfg = normalizeConfig({ memoryDir: ctx.dir, ...MODEL_OVERRIDES })
    const client = fakeClient()
    const revBefore = await ctx.repo.currentRevision()
    const dry = await retryPendingCaptures({ repo: ctx.repo, config: modelCfg, client, now: NOW })
    assertEqual(dry.ok, true)
    assertEqual(dry.dryRun, true)
    assertEqual(dry.total, 1)
    assertEqual(dry.pending.length, 1)
    assertEqual(dry.pending[0].retryable, true)
    assertEqual(dry.pending[0].inputSource, 'job-payload')
    assert(dry.pending[0].estimatedInputTokens > 0)
    assertEqual(dry.retryableCount, 1)
    assertEqual(client.calls.length, 0, 'dry-run never calls the model')
    assertEqual(await ctx.repo.currentRevision(), revBefore, 'dry-run writes nothing')
    assertEqual((await readDetails(ctx.repo)).length, 1)
    assertEqual(ctx.repo.coordination.getJob(pending.job.id).status, 'capture_pending')

    const run = await retryPendingCaptures({ repo: ctx.repo, config: modelCfg, client, confirm: true, now: NOW })
    assertEqual(run.ok, true)
    assertEqual(run.dryRun, false)
    assertEqual(run.captured, 1)
    assertEqual(run.detailsAppended, 1)
    assertEqual(run.failed, 0)
    assertEqual(run.remaining, 0)
    assertEqual(client.calls.length, 1)

    const details = await readDetails(ctx.repo)
    assertEqual(details.length, 2, 'old checkpoint retained + new primary appended')
    const oldDetail = details.find((detail) => detail.id === pending.oldDetailId)
    const newDetail = details.find((detail) => detail.id !== pending.oldDetailId)
    assert(oldDetail !== undefined && newDetail !== undefined)
    assertEqual(oldDetail.evidenceGrade, 'checkpoint', 'old checkpoint stays a checkpoint and is not mutated')
    assertEqual(oldDetail.content, 'Summary: public summary fact.')
    assertEqual(oldDetail.corrects, undefined)
    assertEqual(newDetail.evidenceGrade, 'primary')
    assertEqual(newDetail.content, PRIMARY_CANDIDATE.content)
    assertEqual(newDetail.corrects, [pending.oldDetailId], 'new primary corrects the old checkpoint')
    assertEqual(newDetail.source.replacesDetailId, pending.oldDetailId)
    assertEqual(newDetail.source.capturedFrom, pending.oldDetailId)
    assertEqual(newDetail.source.compactionId, 'cmp_1')
    assertEqual(newDetail.grounding.kind, 'verbatim')
    assertEqual((await ctx.repo.currentRevision()), 2, 'new revision for appended primary')

    const ledger = ctx.repo.coordination.listCompactions('s_1')
    assertEqual(ledger.length, 1)
    assertEqual(ledger[0].detailId, newDetail.id, 'ledger updated to the new primary')
    const jobAfter = ctx.repo.coordination.getJob(pending.job.id)
    assertEqual(jobAfter.status, 'captured')
    assertEqual(jobAfter.attempts, 1)
    assertEqual(jobAfter.payload.detailIds, [newDetail.id])
    assertEqual(jobAfter.payload.backfill, true)
    assertEqual(jobAfter.payload.previousDetailIds, [pending.oldDetailId])
    assertEqual(jobAfter.error, null)

    // Idempotent: the job is captured and the ledger points at a primary, so a
    // second retry has nothing to do and never calls the model or writes L1.
    const revAfter = await ctx.repo.currentRevision()
    const dryAgain = await retryPendingCaptures({ repo: ctx.repo, config: modelCfg, client, now: NOW + 1000 })
    assertEqual(dryAgain.total, 0)
    const again = await retryPendingCaptures({ repo: ctx.repo, config: modelCfg, client, confirm: true, now: NOW + 1000 })
    assertEqual(again.captured, 0)
    assertEqual(again.total, 0)
    assertEqual(client.calls.length, 1)
    assertEqual(await ctx.repo.currentRevision(), revAfter)
    assertEqual((await readDetails(ctx.repo)).length, 2)
  } finally {
    await ctx.dispose()
  }
})

test('v3 capture C2: concurrent confirmed retries append only one primary (one captured, one duplicate)', async () => {
  const ctx = await setup(NO_MODEL_OVERRIDES)
  try {
    await createPendingCheckpoint(ctx)
    const modelCfg = normalizeConfig({ memoryDir: ctx.dir, ...MODEL_OVERRIDES })
    let waiting = 0
    let release = null
    const releasePromise = new Promise((resolve) => { release = resolve })
    const barrierClient = () => ({
      calls: 0,
      async complete() {
        this.calls += 1
        waiting += 1
        if (waiting === 2) release()
        await releasePromise
        return {
          text: JSON.stringify({ schema: CAPTURE_SCHEMA, candidates: [PRIMARY_CANDIDATE] }),
          usage: { inputTokens: 1, outputTokens: 1 },
          provider: 'test-provider', model: 'capture-model',
        }
      },
    })
    const clientA = barrierClient()
    const clientB = barrierClient()
    const [a, b] = await Promise.all([
      retryPendingCaptures({ repo: ctx.repo, config: modelCfg, client: clientA, confirm: true, now: NOW }),
      retryPendingCaptures({ repo: ctx.repo, config: modelCfg, client: clientB, confirm: true, now: NOW }),
    ])
    const capturedTotal = (a.captured || 0) + (b.captured || 0)
    assertEqual(capturedTotal, 1, `exactly one concurrent retry wins (a=${a.captured}, b=${b.captured})`)
    assertEqual((a.duplicate || 0) + (b.duplicate || 0), 1, 'the loser is reported as duplicate/skipped')
    const details = await readDetails(ctx.repo)
    assertEqual(details.length, 2, 'old checkpoint + exactly one appended primary')
    assertEqual(details.filter((detail) => detail.evidenceGrade === 'primary').length, 1)
    assertEqual((await ctx.repo.currentRevision()), 2, 'only one new revision')
    const ledger = ctx.repo.coordination.listCompactions('s_1')
    assertEqual(ledger[0].detailId, details.find((detail) => detail.evidenceGrade === 'primary').id)
    assertEqual(await stagingDirs(ctx.repo), [])
  } finally {
    await ctx.dispose()
  }
})

test('v3 capture C2: suppression is respected — suppressed checkpoint is skipped and suppressed candidates never resurrect', async () => {
  // (a) suppressed old checkpoint → target is non-retryable and never resurrected.
  const ctx = await setup(NO_MODEL_OVERRIDES)
  try {
    const pending = await createPendingCheckpoint(ctx)
    const oldDetail = (await readDetails(ctx.repo)).find((detail) => detail.id === pending.oldDetailId)
    await ctx.repo.commit((draft) => {
      draft.suppressions.push({
        id: 'sup_backfill_checkpoint',
        normalizedTextHash: hashNormalizedText(oldDetail.content),
        scope: { level: 'global' },
        createdAt: new Date(NOW).toISOString(),
        createdBy: 'user',
      })
    }, { now: NOW, reason: 'test: suppress checkpoint' })
    const modelCfg = normalizeConfig({ memoryDir: ctx.dir, ...MODEL_OVERRIDES })
    const client = fakeClient()
    const dry = await retryPendingCaptures({ repo: ctx.repo, config: modelCfg, client, now: NOW })
    assertEqual(dry.total, 1)
    assertEqual(dry.pending[0].retryable, false)
    assertEqual(dry.pending[0].reason, 'suppressed')
    const revBefore = await ctx.repo.currentRevision()
    const run = await retryPendingCaptures({ repo: ctx.repo, config: modelCfg, client, confirm: true, now: NOW })
    assertEqual(run.captured, 0)
    assertEqual(client.calls.length, 0)
    assertEqual(await ctx.repo.currentRevision(), revBefore)
    assertEqual((await readDetails(ctx.repo)).length, 1, 'no primary appended for a suppressed checkpoint')
  } finally {
    await ctx.dispose()
  }

  // (b) candidate suppressed by text hash → retry captures only the safe sibling.
  const ctx2 = await setup(NO_MODEL_OVERRIDES)
  try {
    await createPendingCheckpoint(ctx2)
    const suppressedContent = '我偏好 pnpm，不要用 npm。'
    const safeContent = '项目使用 Node 22。'
    await ctx2.repo.commit((draft) => {
      draft.suppressions.push({
        id: 'sup_candidate',
        normalizedTextHash: hashNormalizedText(suppressedContent),
        scope: { level: 'global' },
        createdAt: new Date(NOW).toISOString(),
        createdBy: 'user',
      })
    }, { now: NOW, reason: 'test: suppress candidate' })
    const modelCfg = normalizeConfig({ memoryDir: ctx2.dir, ...MODEL_OVERRIDES })
    const client = fakeClient([
      { tmpId: 'bad', kind: 'constraint', content: suppressedContent, title: 'should be suppressed', quote: suppressedContent, messageSeq: 0 },
      { tmpId: 'good', kind: 'observation', content: safeContent, title: 'node version', quote: safeContent, messageSeq: 0 },
    ])
    const run = await retryPendingCaptures({ repo: ctx2.repo, config: modelCfg, client, confirm: true, now: NOW + 1000 })
    assertEqual(run.captured, 1)
    assertEqual(run.detailsAppended, 1, 'only the non-suppressed candidate is appended')
    const details = await readDetails(ctx2.repo)
    assertEqual(details.length, 2)
    const primary = details.find((detail) => detail.evidenceGrade === 'primary')
    assertEqual(primary.content, safeContent)
    assert(!JSON.stringify(await ctx2.repo.readCurrent()).includes(suppressedContent), 'suppressed candidate never resurrected')
  } finally {
    await ctx2.dispose()
  }
})

test('v3 capture C2: budget pause leaves the job pending without attempts/new revision; later retry succeeds; maxAttempts ends failed', async () => {
  const ctx = await setup(NO_MODEL_OVERRIDES)
  try {
    const pending = await createPendingCheckpoint(ctx)
    const modelCfg = normalizeConfig({ memoryDir: ctx.dir, ...MODEL_OVERRIDES })
    const tightCfg = { ...modelCfg, budget: { ...modelCfg.budget, maxDailyInputTokens: 100 } }
    ctx.repo.coordination.addUsage({ at: NOW, stage: 'test', provider: 'test-provider', model: 'capture-model', inputTokens: 500, outputTokens: 5 })
    const client = fakeClient()
    const paused = await retryPendingCaptures({ repo: ctx.repo, config: tightCfg, client, confirm: true, now: NOW })
    assertEqual(paused.budgetPaused, 1)
    assertEqual(paused.captured, 0)
    assertEqual(client.calls.length, 0, 'over budget means no model call')
    assertEqual(await ctx.repo.currentRevision(), 1, 'no new revision on budget pause')
    assertEqual((await readDetails(ctx.repo)).length, 1)
    assertEqual(paused.remaining, 1)
    const pausedJob = ctx.repo.coordination.getJob(pending.job.id)
    assertEqual(pausedJob.status, 'retry_pending')
    assertEqual(pausedJob.attempts, 0, 'budget pause does not burn attempts')
    assertEqual(pausedJob.payload.paused_budget, true)
    assert(pausedJob.payload.budgetReason === 'budget-daily-input')

    // Same pending job succeeds once the budget/config allows it.
    const okConfig = { ...modelCfg, budget: { ...modelCfg.budget, maxDailyInputTokens: 100000 } }
    const ok = await retryPendingCaptures({ repo: ctx.repo, config: okConfig, client, confirm: true, now: NOW + 1000 })
    assertEqual(ok.captured, 1)
    assertEqual(ok.detailsAppended, 1)
    assertEqual((await readDetails(ctx.repo)).length, 2)
    assertEqual((await ctx.repo.currentRevision()), 2)
    const okJob = ctx.repo.coordination.getJob(pending.job.id)
    assertEqual(okJob.status, 'captured')
    assertEqual(okJob.attempts, 1)
    assertEqual(okJob.payload.paused_budget, undefined)
  } finally {
    await ctx.dispose()
  }

  // Failure path: attempts accumulate, then the job becomes failed at maxAttempts.
  const ctx2 = await setup(NO_MODEL_OVERRIDES)
  try {
    const pending = await createPendingCheckpoint(ctx2)
    const modelCfg = normalizeConfig({ memoryDir: ctx2.dir, ...MODEL_OVERRIDES })
    const failing = fakeClient([], { error: 'provider unavailable' })
    const revBefore = await ctx2.repo.currentRevision()
    for (const expected of [1, 2, 3]) {
      const run = await retryPendingCaptures({ repo: ctx2.repo, config: modelCfg, client: failing, confirm: true, now: NOW + expected * 2000 })
      assertEqual(run.captured, 0)
      assertEqual(run.failed, 1)
      const job = ctx2.repo.coordination.getJob(pending.job.id)
      assertEqual(job.attempts, expected)
      assertEqual(job.status, expected < 3 ? 'retry_pending' : 'failed')
      assert(job.error !== null && job.error.length > 0, 'error is recorded')
      assert(job.payload.nextRunAt > NOW + expected * 2000, 'nextRunAt persisted')
    }
    assertEqual(failing.calls.length, 3)
    assertEqual(await ctx2.repo.currentRevision(), revBefore, 'no new revision from failed retries')
    assertEqual((await readDetails(ctx2.repo)).length, 1, 'old checkpoint retained, no new checkpoint appended')
    const dry = await retryPendingCaptures({ repo: ctx2.repo, config: modelCfg, client: failing, now: NOW + 99999 })
    assertEqual(dry.pending.length, 1)
    assertEqual(dry.pending[0].retryable, false)
    assertEqual(dry.pending[0].reason, 'max-attempts')
    const exhausted = await retryPendingCaptures({ repo: ctx2.repo, config: modelCfg, client: failing, confirm: true, now: NOW + 99999 })
    assertEqual(exhausted.captured, 0)
    assertEqual(failing.calls.length, 3, 'exhausted job is not retried again')
  } finally {
    await ctx2.dispose()
  }
})

test('v3 capture C2: legacy pending job without inputs is listed non-retryable; session log and explicit inputs enable backfill', async () => {
  const ctx = await setup(NO_MODEL_OVERRIDES)
  try {
    const fx = fixture()
    const pending = await createPendingCheckpoint(ctx, fx)
    // Simulate a legacy live job: same ledger/detail, payload has no retryInputs.
    const legacyPayload = { ...pending.job.payload }
    delete legacyPayload.retryInputs
    ctx.repo.coordination.updateJob(pending.job.id, { payload: legacyPayload, updatedAt: NOW })

    const modelCfg = normalizeConfig({ memoryDir: ctx.dir, ...MODEL_OVERRIDES })
    const client = fakeClient()
    const dry = await retryPendingCaptures({ repo: ctx.repo, config: modelCfg, client, now: NOW })
    assertEqual(dry.total, 1)
    assertEqual(dry.pending[0].retryable, false)
    assertEqual(dry.pending[0].reason, 'missing-retry-inputs')
    assertEqual(dry.retryableCount, 0)
    const revBefore = await ctx.repo.currentRevision()
    const skipped = await retryPendingCaptures({ repo: ctx.repo, config: modelCfg, client, confirm: true, now: NOW })
    assertEqual(skipped.captured, 0)
    assertEqual(skipped.skipped, 1)
    assertEqual(client.calls.length, 0)
    assertEqual(await ctx.repo.currentRevision(), revBefore)

    // sessionQuery supplies the original log → retryable + recoverable.
    const events = makeEvents({ compactionId: 'cmp_1' })
    const sessionQuery = {
      async listSessions() { return [{ header: { id: 's_1' }, persisted: true }] },
      async listEvents() { return events.map((event) => ({ sessionId: 's_1', seq: event.seq, type: event.type, time: event.time })) },
      async readSession() { return { session: { id: 's_1' }, events } },
    }
    const dryLog = await retryPendingCaptures({ repo: ctx.repo, config: modelCfg, client, sessionQuery, now: NOW })
    assertEqual(dryLog.total, 1)
    assertEqual(dryLog.pending[0].retryable, true)
    assertEqual(dryLog.pending[0].inputSource, 'session-log')
    const run = await retryPendingCaptures({ repo: ctx.repo, config: modelCfg, client, sessionQuery, confirm: true, now: NOW })
    assertEqual(run.captured, 1)
    assertEqual(run.detailsAppended, 1)
    assertEqual((await readDetails(ctx.repo)).length, 2)
    assertEqual(ctx.repo.coordination.getJob(pending.job.id).status, 'captured')
  } finally {
    await ctx.dispose()
  }

  // Explicit compaction + shadowedMessages override works for another legacy job.
  const ctx2 = await setup(NO_MODEL_OVERRIDES)
  try {
    const fx = fixture({ compactionId: 'cmp_explicit' })
    const pending = await createPendingCheckpoint(ctx2, fx)
    const legacyPayload = { ...pending.job.payload }
    delete legacyPayload.retryInputs
    ctx2.repo.coordination.updateJob(pending.job.id, { payload: legacyPayload, updatedAt: NOW })
    const modelCfg = normalizeConfig({ memoryDir: ctx2.dir, ...MODEL_OVERRIDES })
    const client = fakeClient()
    const dry = await retryPendingCaptures({
      repo: ctx2.repo, config: modelCfg, client, now: NOW,
      compaction: { ...fx.extracted, sessionId: 's_1' },
      shadowedMessages: fx.shadowedMessages,
      notes: [],
    })
    assertEqual(dry.pending[0].retryable, true)
    assertEqual(dry.pending[0].inputSource, 'explicit')
    const run = await retryPendingCaptures({
      repo: ctx2.repo, config: modelCfg, client, confirm: true, now: NOW,
      compaction: { ...fx.extracted, sessionId: 's_1' },
      shadowedMessages: fx.shadowedMessages,
      notes: [],
    })
    assertEqual(run.captured, 1)
    assertEqual((await readDetails(ctx2.repo)).length, 2)
  } finally {
    await ctx2.dispose()
  }
})

test('v3 capture C2: runtime.backfillCaptures exposes the operator entry (dry-run by default)', async () => {
  const ctx = await setup(NO_MODEL_OVERRIDES)
  try {
    await createPendingCheckpoint(ctx)
    const { createRuntime } = await import('../src/plugin.js')
    const runtime = createRuntime({ get: () => undefined }, ctx.config)
    runtime.repo = ctx.repo
    runtime.ensureReady = async () => ctx.repo
    assert(typeof runtime.backfillCaptures === 'function', 'runtime.backfillCaptures exists')
    const dry = await runtime.backfillCaptures({ now: NOW })
    assertEqual(dry.dryRun, true)
    assertEqual(dry.total, 1)
    assertEqual(dry.pending[0].retryable, true)
    assertEqual((await readDetails(ctx.repo)).length, 1, 'runtime dry-run writes nothing')
  } finally {
    await ctx.dispose()
  }
})

// ---------------------------------------------------------------------------
// C3 — catch-up all sessions + persistent cursor
// ---------------------------------------------------------------------------

function sessionsWithOldestCompaction(count, compactionId = 'cmp_old') {
  const sessions = []
  for (let i = 0; i < count; i += 1) {
    const id = `sess_${String(i).padStart(3, '0')}`
    const events = i === 0
      ? [
        { seq: 0, type: 'user/message', time: BASE_TIME, data: { id: 'u0', role: 'user', content: [{ type: 'text', text: '我偏好 pnpm。' }], source: { kind: 'user' } } },
        { seq: 6, type: 'compaction/summary', time: BASE_TIME + 6000, data: { compactionId, summary: [{ type: 'text', text: 'Summary: user prefers pnpm.' }], shadowedSeqs: [0], model: 'summary-model', provider: 'p' } },
        { seq: 7, type: 'compaction/end', time: BASE_TIME + 7000, data: { compactionId } },
      ]
      : []
    sessions.push({ id, events, hasCompaction: i === 0 })
  }
  return sessions
}

function fakeSessionQuery(sessions, { order } = {}) {
  const calls = { listSessions: 0, listEvents: [], readSession: [] }
  const find = (id) => sessions.find((session) => session.id === id)
  return {
    calls,
    async listSessions() {
      calls.listSessions += 1
      const ordered = [...sessions].reverse()
      const sequence = typeof order === 'function' ? order(ordered, calls.listSessions) : ordered
      return sequence.map((session) => ({ header: { id: session.id }, live: false, persisted: true }))
    },
    async listEvents(id) {
      calls.listEvents.push(id)
      const session = find(id)
      return session.events.map((event) => ({ sessionId: id, seq: event.seq, type: event.type, time: event.time, surface: 'current' }))
    },
    async readSession(id) {
      calls.readSession.push(id)
      const session = find(id)
      return { session: { id }, events: session.events }
    },
  }
}

function fakeSessionPersistence(sessions, { order } = {}) {
  const calls = { list: 0, open: [], read: [], close: [] }
  const find = (id) => sessions.find((session) => session.id === id)
  return {
    calls,
    async list() {
      calls.list += 1
      const sequence = typeof order === 'function' ? order([...sessions], calls.list) : sessions
      return sequence.map((session) => ({ header: { id: session.id }, revision: 'r1', eventCount: session.events.length }))
    },
    async open(id, access) {
      calls.open.push([id, access])
      const session = find(id)
      return {
        id,
        header: { id },
        access,
        async read() {
          calls.read.push(id)
          return { events: session.events, eventState: 'current' }
        },
        async close() {
          calls.close.push(id)
        },
      }
    },
  }
}

test('v3 capture C3: default catch-up scans all sessions (oldest of 101 recovered), no implicit 100 cap, repeated call idempotent', async () => {
  const ctx = await setup(MODEL_OVERRIDES)
  try {
    const sessions = sessionsWithOldestCompaction(101, 'cmp_old')
    const query = fakeSessionQuery(sessions)
    const client = fakeClient([{
      tmpId: 'c1', kind: 'constraint',
      content: '我偏好 pnpm。', title: '包管理器偏好', quote: '我偏好 pnpm。', messageSeq: 0,
    }])
    const first = await catchUpCompactions({ repo: ctx.repo, config: ctx.config, client, sessionQuery: query, now: NOW })
    assertEqual(first.unavailable, false)
    assertEqual(first.recovered, 1, 'oldest session (index 100 of newest-first list) recovered without an explicit limit')
    assertEqual(first.scanned, 101)
    assertEqual(first.errors, [])
    assertEqual(ctx.repo.coordination.hasCompaction('sess_000', 'cmp_old'), true)
    const ledger = ctx.repo.coordination.listCompactions('sess_000')
    assertEqual(ledger.length, 1)
    assertEqual((await readDetails(ctx.repo)).length, 1)
    assertEqual(await ctx.repo.currentRevision(), 1)
    assertEqual(client.calls.length, 1)

    // Per-session watermark + pass cursor are persisted.
    const cursor = ctx.repo.coordination.getCaptureCursor('sess_000')
    assert(cursor.lastSeq >= 7, `per-session cursor should record lastSeq, got ${JSON.stringify(cursor)}`)
    assertEqual(cursor.lastCompactionId, 'cmp_old')
    const pass = ctx.repo.coordination.getCatchUpCursor('sessionQuery')
    assertEqual(pass.complete, true)
    assertEqual(pass.total, 101)

    // Repeated default catch-up starts a new pass, but the ledger prevents any
    // duplicate capture / model call / revision.
    const second = await catchUpCompactions({ repo: ctx.repo, config: ctx.config, client, sessionQuery: query, now: NOW + 60_000 })
    assertEqual(second.recovered, 0)
    assertEqual(second.errors, [])
    assertEqual(client.calls.length, 1, 'already-captured compaction is not modeled again')
    assertEqual((await readDetails(ctx.repo)).length, 1)
    assertEqual(await ctx.repo.currentRevision(), 1)
  } finally {
    await ctx.dispose()
  }
})

test('v3 capture C3: explicit maxSessions/limit pages persist across restarts; unordered persistence pagination misses nothing', async () => {
  // (a) sessionQuery with maxSessions=2, resuming across a repository restart.
  const ctx = await setup(MODEL_OVERRIDES)
  try {
    const sessions = sessionsWithOldestCompaction(5, 'cmp_old')
    const query = fakeSessionQuery(sessions)
    const client = fakeClient([{
      tmpId: 'c1', kind: 'constraint',
      content: '我偏好 pnpm。', title: '包管理器偏好', quote: '我偏好 pnpm。', messageSeq: 0,
    }])
    const first = await catchUpCompactions({ repo: ctx.repo, config: ctx.config, client, sessionQuery: query, maxSessions: 2, now: NOW })
    assertEqual(first.recovered, 0)
    assertEqual(first.scanned, 2, 'explicit maxSessions=2 respected')
    assertEqual(ctx.repo.coordination.getCatchUpCursor('sessionQuery').complete, false)
    assertEqual(ctx.repo.coordination.getCatchUpCursor('sessionQuery').scannedIds.length, 2)

    // Simulate restart: close the repository and reopen the same store.
    ctx.repo.close()
    const reopened = await reopen(ctx)
    const second = await catchUpCompactions({ repo: reopened.repo, config: reopened.config, client, sessionQuery: query, maxSessions: 2, now: NOW + 1000 })
    assertEqual(second.scanned, 2, 'resumes after the persisted cursor, does not rescan the first page')
    assertEqual(second.recovered, 0)
    const third = await catchUpCompactions({ repo: reopened.repo, config: reopened.config, client, sessionQuery: query, maxSessions: 2, now: NOW + 2000 })
    assertEqual(third.scanned, 1, 'last page has one session left')
    assertEqual(third.recovered, 1, 'compaction in the oldest session is recovered after paging')
    assertEqual(reopened.repo.coordination.hasCompaction('sess_000', 'cmp_old'), true)
    assertEqual((await readDetails(reopened.repo)).length, 1)
    assertEqual(query.calls.listEvents.length, 5, 'each session was scanned exactly once in this pass')
    reopened.repo.close()

    // legacy `limit` alias is still honored as an explicit limit.
    const ctxLimit = await setup(MODEL_OVERRIDES)
    try {
      const sessions2 = sessionsWithOldestCompaction(3, 'cmp_limit')
      const query2 = fakeSessionQuery(sessions2)
      const client2 = fakeClient([{
        tmpId: 'c1', kind: 'constraint',
        content: '我偏好 pnpm。', title: '包管理器偏好', quote: '我偏好 pnpm。', messageSeq: 0,
      }])
      const one = await catchUpCompactions({ repo: ctxLimit.repo, config: ctxLimit.config, client: client2, sessionQuery: query2, limit: 1, now: NOW })
      assertEqual(one.scanned, 1)
      assertEqual(one.recovered, 0)
    } finally {
      await ctxLimit.dispose()
    }
  } finally {
    await ctx.dispose()
  }

  // (b) sessionPersistence with a shuffled (unordered) listing and maxSessions=2.
  const ctxP = await setup(MODEL_OVERRIDES)
  try {
    const sessions = sessionsWithOldestCompaction(5, 'cmp_persist_old')
    // Shuffle deterministically on every listing call so order differs between calls.
    const persistence = fakeSessionPersistence(sessions, {
      order: (list, call) => {
        if (call % 2 === 1) return [...list].reverse()
        return [list[2], list[0], list[4], list[1], list[3]]
      },
    })
    const client = fakeClient([{
      tmpId: 'c1', kind: 'constraint',
      content: '我偏好 pnpm。', title: '包管理器偏好', quote: '我偏好 pnpm。', messageSeq: 0,
    }])
    let totalRecovered = 0
    let totalScanned = 0
    const seenOpens = new Set()
    for (let page = 0; page < 4; page += 1) {
      const result = await catchUpCompactions({
        repo: ctxP.repo, config: ctxP.config, client, sessionPersistence: persistence, maxSessions: 2, now: NOW + page * 1000,
      })
      totalRecovered += result.recovered
      totalScanned += result.scanned
      for (const id of result.details.map((detail) => detail.sessionId)) seenOpens.add(id)
      if (ctxP.repo.coordination.getCatchUpCursor('sessionPersistence').complete === true) break
    }
    // 5 sessions at page size 2 → 3 pages (2+2+1), regardless of list order.
    assertEqual(totalScanned, 5, 'all five sessions were scanned exactly once across pages')
    assertEqual(totalRecovered, 1, 'oldest session compaction recovered despite unordered listing')
    assertEqual(ctxP.repo.coordination.hasCompaction('sess_000', 'cmp_persist_old'), true)
    assertEqual((await readDetails(ctxP.repo)).length, 1)
    assertEqual(persistence.calls.close.length, persistence.calls.open.length, 'every opened handle was closed')
    assertEqual(ctxP.repo.coordination.getCatchUpCursor('sessionPersistence').complete, true)
  } finally {
    await ctxP.dispose()
  }
})

// ---------------------------------------------------------------------------
// N1 — null-detail outcomes must not consume the ledger / beat a valid primary
// ---------------------------------------------------------------------------

test('v3 capture N1: simultaneous empty-candidates capture vs valid primary loses nothing (one detail/revision, valid wins)', async () => {
  const ctx = await setup(MODEL_OVERRIDES)
  try {
    const fx = fixture()
    let waiting = 0
    let release = null
    const releasePromise = new Promise((resolve) => { release = resolve })
    const makeBarrierClient = (candidates) => ({
      calls: 0,
      async complete() {
        this.calls += 1
        waiting += 1
        if (waiting === 2) release()
        await releasePromise
        return {
          text: JSON.stringify({ schema: CAPTURE_SCHEMA, candidates }),
          usage: { inputTokens: 1, outputTokens: 1 },
          provider: 'test-provider', model: 'capture-model',
        }
      },
    })
    const emptyClient = makeBarrierClient([])
    const validClient = makeBarrierClient([PRIMARY_CANDIDATE])
    const [emptyResult, validResult] = await Promise.all([
      runCapture({ repo: ctx.repo, config: ctx.config, client: emptyClient, ...fx }),
      runCapture({ repo: ctx.repo, config: ctx.config, client: validClient, ...fx }),
    ])
    assertEqual(validResult.status, 'captured', 'valid primary must win the commit')
    assertEqual(validResult.detailIds.length, 1)
    assert(emptyResult.status === 'duplicate' || (emptyResult.status === 'captured' && emptyResult.detailIds.length === 0),
      `empty result must be duplicate or a no-detail pending result, got ${emptyResult.status}`)

    const current = await ctx.repo.readCurrent()
    assertEqual(current.revision, 1, 'exactly one revision')
    assertEqual(current.store.details.length, 1, 'exactly one detail; no checkpoint/empty overwrite')
    assertEqual(current.store.details[0].id, validResult.detailIds[0])
    assertEqual(current.store.details[0].evidenceGrade, 'primary')
    const ledger = ctx.repo.coordination.listCompactions('s_1')
    assertEqual(ledger.length, 1)
    assertEqual(ledger[0].detailId, validResult.detailIds[0], 'ledger points at the valid primary detail')
    const job = ctx.repo.coordination.getJob(validResult.jobId)
    assertEqual(job.status, 'captured', 'winner job is not clobbered by the empty capture')
    assertEqual(job.payload.detailIds, validResult.detailIds)
    assertEqual(await stagingDirs(ctx.repo), [])
  } finally {
    await ctx.dispose()
  }
})

test('v3 capture N1: standalone empty capture leaves job capture_pending/no ledger and C2 backfill recovers the primary', async () => {
  const ctx = await setup(MODEL_OVERRIDES)
  try {
    const fx = fixture()
    const emptyClient = fakeClient([])
    const empty = await runCapture({ repo: ctx.repo, config: ctx.config, client: emptyClient, ...fx })
    assertEqual(empty.status, 'captured')
    assertEqual(empty.detailIds, [])
    assertEqual(await ctx.repo.currentRevision(), 0, 'no revision for an empty result')
    assertEqual(await readDetails(ctx.repo), [])
    assertEqual(ctx.repo.coordination.listCompactions('s_1'), [], 'empty result must not claim the ledger')
    const job = ctx.repo.coordination.getJob(empty.jobId)
    assertEqual(job.status, 'capture_pending', 'empty result leaves a retryable pending job')
    assertEqual(job.payload.reason, 'no-candidates')
    assert(job.payload.retryInputs !== undefined && job.payload.retryInputs !== null, 'empty capture keeps scrubbed retry inputs')

    const validClient = fakeClient([PRIMARY_CANDIDATE])
    const dry = await retryPendingCaptures({ repo: ctx.repo, config: ctx.config, client: validClient, now: NOW })
    assertEqual(dry.total, 1)
    assertEqual(dry.pending[0].retryable, true)
    assertEqual(dry.pending[0].mode, 'claim')
    const run = await retryPendingCaptures({ repo: ctx.repo, config: ctx.config, client: validClient, confirm: true, now: NOW })
    assertEqual(run.captured, 1)
    assertEqual(run.detailsAppended, 1)
    const details = await readDetails(ctx.repo)
    assertEqual(details.length, 1)
    assertEqual(details[0].evidenceGrade, 'primary')
    assertEqual(details[0].content, PRIMARY_CANDIDATE.content)
    const ledger = ctx.repo.coordination.listCompactions('s_1')
    assertEqual(ledger.length, 1)
    assertEqual(ledger[0].detailId, details[0].id)
    assertEqual(ctx.repo.coordination.getJob(empty.jobId).status, 'captured')
  } finally {
    await ctx.dispose()
  }
})

test('v3 capture N1: a completed empty capture cannot block a later valid capture (no ledger, one detail/revision)', async () => {
  const ctx = await setup(MODEL_OVERRIDES)
  try {
    const fx = fixture()
    const empty = await runCapture({ repo: ctx.repo, config: ctx.config, client: fakeClient([]), ...fx })
    assertEqual(empty.detailIds, [])
    assertEqual(empty.status, 'captured')
    assertEqual(ctx.repo.coordination.listCompactions('s_1'), [])
    assertEqual(await ctx.repo.currentRevision(), 0)
    assertEqual(ctx.repo.coordination.getJob(empty.jobId).status, 'capture_pending')

    const valid = await runCapture({ repo: ctx.repo, config: ctx.config, client: fakeClient([PRIMARY_CANDIDATE]), ...fx })
    assertEqual(valid.status, 'captured')
    assertEqual(valid.detailIds.length, 1)
    const details = await readDetails(ctx.repo)
    assertEqual(details.length, 1)
    assertEqual(details[0].evidenceGrade, 'primary')
    assertEqual(await ctx.repo.currentRevision(), 1)
    const ledger = ctx.repo.coordination.listCompactions('s_1')
    assertEqual(ledger.length, 1)
    assertEqual(ledger[0].detailId, details[0].id)
    const job = ctx.repo.coordination.getJob(valid.jobId)
    assertEqual(job.status, 'captured')
    assertEqual(job.payload.detailIds, valid.detailIds)
  } finally {
    await ctx.dispose()
  }
})

test('v3 capture N1: legacy null-detail ledger row is retryable and can be taken over by a real detail commit', async () => {
  const ctx = await setup(MODEL_OVERRIDES)
  try {
    const fx = fixture()
    const empty = await runCapture({ repo: ctx.repo, config: ctx.config, client: fakeClient([]), ...fx })
    const job = ctx.repo.coordination.getJob(empty.jobId)
    // Simulate pre-N1 state: a NULL-detail ledger row + a stale "captured" job.
    ctx.repo.coordination.recordCompaction({ sessionId: 's_1', compactionId: 'cmp_1', summarySeq: 6, detailId: null, capturedAt: NOW })
    ctx.repo.coordination.updateJob(job.id, { status: 'captured', payload: { ...job.payload, detailIds: [] }, updatedAt: NOW })
    const validClient = fakeClient([PRIMARY_CANDIDATE])
    const dry = await retryPendingCaptures({ repo: ctx.repo, config: ctx.config, client: validClient, now: NOW })
    assertEqual(dry.total, 1)
    assertEqual(dry.pending[0].retryable, true, 'null-detail ledger row must not look already captured')
    assertEqual(dry.pending[0].oldDetailId, null)
    const run = await retryPendingCaptures({ repo: ctx.repo, config: ctx.config, client: validClient, confirm: true, now: NOW })
    assertEqual(run.captured, 1)
    assertEqual(run.detailsAppended, 1)
    const details = await readDetails(ctx.repo)
    assertEqual(details.length, 1)
    assertEqual(details[0].evidenceGrade, 'primary')
    const ledger = ctx.repo.coordination.listCompactions('s_1')
    assertEqual(ledger.length, 1)
    assertEqual(ledger[0].detailId, details[0].id, 'NULL ledger detail was migrated to the committed primary')
    assertEqual(ctx.repo.coordination.getJob(job.id).status, 'captured')
  } finally {
    await ctx.dispose()
  }
})

// ---------------------------------------------------------------------------
// N2 — transient read errors must not be persisted as scanned
// ---------------------------------------------------------------------------

test('v3 capture N2: transient listEvents/readSession errors are retried on the next catch-up call', async () => {
  const ctx = await setup(MODEL_OVERRIDES)
  try {
    const eventsA = makeEvents({ compactionId: 'cmp_list' })
    const eventsB = makeEvents({ compactionId: 'cmp_read' })
    const state = { listFailures: 1, readFailures: 1 }
    const calls = { listEvents: [], read: [] }
    const query = {
      async listSessions() {
        return [{ header: { id: 's_list' } }, { header: { id: 's_read' } }, { header: { id: 's_plain' } }]
      },
      async listEvents(id) {
        calls.listEvents.push(id)
        if (id === 's_list' && state.listFailures > 0) {
          state.listFailures -= 1
          throw new Error('transient listEvents failure')
        }
        if (id === 's_list') return eventsA.map((event) => ({ sessionId: id, seq: event.seq, type: event.type, time: event.time }))
        if (id === 's_read') return eventsB.map((event) => ({ sessionId: id, seq: event.seq, type: event.type, time: event.time }))
        return []
      },
      async readSession(id) {
        calls.read.push(id)
        if (id === 's_read' && state.readFailures > 0) {
          state.readFailures -= 1
          throw new Error('transient readSession failure')
        }
        if (id === 's_list') return { session: { id }, events: eventsA }
        if (id === 's_read') return { session: { id }, events: eventsB }
        return { session: { id }, events: [] }
      },
    }
    const client = fakeClient([PRIMARY_CANDIDATE])
    const first = await catchUpCompactions({ repo: ctx.repo, config: ctx.config, client, sessionQuery: query, now: NOW })
    assertEqual(first.recovered, 0)
    assertEqual(first.errors.length, 2, 'both transient read errors are reported')
    assertEqual(first.scanned, 3)
    const cursorAfterFirst = ctx.repo.coordination.getCatchUpCursor('sessionQuery')
    assertEqual(cursorAfterFirst.complete, false, 'failed sessions keep the pass incomplete')
    assertEqual(cursorAfterFirst.scannedIds, ['s_plain'], 'only the successfully scanned session is persisted')
    assertEqual(ctx.repo.coordination.hasCompaction('s_list', 'cmp_list'), false)
    assertEqual(ctx.repo.coordination.hasCompaction('s_read', 'cmp_read'), false)

    const second = await catchUpCompactions({ repo: ctx.repo, config: ctx.config, client, sessionQuery: query, now: NOW + 1000 })
    assertEqual(second.errors, [])
    assertEqual(second.recovered, 2, 'both failed sessions are retried and recovered')
    assertEqual(second.scanned, 2, 'only the previously failed sessions are rescanned')
    assertEqual(ctx.repo.coordination.getCatchUpCursor('sessionQuery').complete, true)
    assertEqual(ctx.repo.coordination.hasCompaction('s_list', 'cmp_list'), true)
    assertEqual(ctx.repo.coordination.hasCompaction('s_read', 'cmp_read'), true)
    assertEqual((await readDetails(ctx.repo)).length, 2)
    assertEqual(calls.listEvents.filter((id) => id === 's_list').length, 2)
    assertEqual(calls.listEvents.filter((id) => id === 's_plain').length, 1, 'successfully scanned sessions are skipped on resume')
  } finally {
    await ctx.dispose()
  }
})

test('v3 capture N2: transient sessionPersistence open error is not marked scanned and is retried', async () => {
  const ctxP = await setup(MODEL_OVERRIDES)
  try {
    const events = makeEvents({ compactionId: 'cmp_p' })
    const base = fakeSessionPersistence([{ id: 's_p', events }])
    let openFailed = false
    const persistence = {
      ...base,
      async open(id, access) {
        if (!openFailed) {
          openFailed = true
          throw new Error('transient persistence open failure')
        }
        return base.open(id, access)
      },
    }
    const client = fakeClient([PRIMARY_CANDIDATE])
    const first = await catchUpCompactions({ repo: ctxP.repo, config: ctxP.config, client, sessionPersistence: persistence, now: NOW })
    assertEqual(first.recovered, 0)
    assertEqual(first.errors.length, 1)
    assertEqual(first.scanned, 1)
    assertEqual(ctxP.repo.coordination.getCatchUpCursor('sessionPersistence').complete, false)
    assertEqual(ctxP.repo.coordination.getCatchUpCursor('sessionPersistence').scannedIds, [])
    const second = await catchUpCompactions({ repo: ctxP.repo, config: ctxP.config, client, sessionPersistence: persistence, now: NOW + 1000 })
    assertEqual(second.errors, [])
    assertEqual(second.recovered, 1)
    assertEqual(second.scanned, 1)
    assertEqual(ctxP.repo.coordination.hasCompaction('s_p', 'cmp_p'), true)
    assertEqual((await readDetails(ctxP.repo)).length, 1)
    assertEqual(persistence.calls.close.length, persistence.calls.open.length)
  } finally {
    await ctxP.dispose()
  }
})

// ---------------------------------------------------------------------------
// P-B — persisted capture health/visibility in doctor & runtime.health
// ---------------------------------------------------------------------------

test('v3 capture P-B: doctor/health expose persisted pending/failed/legacy capture state after restart', async () => {
  const temp = await tempStore()
  const configNoModel = normalizeConfig({ memoryDir: temp.dir, ...NO_MODEL_OVERRIDES })
  const { createRuntime } = await import('../src/plugin.js')
  const ctx = { get: () => undefined }
  const runtime1 = createRuntime(ctx, configNoModel)
  runtime1.now = () => NOW
  let runtime2 = null
  try {
    await runtime1.ensureReady()
    try { await runtime1.startupBackup } catch { /* best effort */ }
    // 1) modern pending job (has scrubbed retryInputs)
    const pending = await captureCompaction({
      repo: runtime1.repo, config: configNoModel, client: null, ...fixture({ compactionId: 'cmp_pending' }), now: NOW,
    })
    assertEqual(pending.status, 'checkpoint')
    // 2) legacy pending job: capture_pending with no retryInputs
    const legacy = await captureCompaction({
      repo: runtime1.repo, config: configNoModel, client: null, ...fixture({ compactionId: 'cmp_legacy' }), now: NOW,
    })
    const legacyJob = runtime1.repo.coordination.getJob(legacy.jobId)
    const legacyPayload = { ...legacyJob.payload }
    delete legacyPayload.retryInputs
    runtime1.repo.coordination.updateJob(legacyJob.id, { payload: legacyPayload, updatedAt: NOW })
    // 3) failed job after a real retry exhaustion with a model error
    const failedCapture = await captureCompaction({
      repo: runtime1.repo, config: configNoModel, client: null, ...fixture({ compactionId: 'cmp_failed' }), now: NOW,
    })
    const modelCfg = normalizeConfig({ memoryDir: temp.dir, ...MODEL_OVERRIDES })
    const failing = fakeClient([], { error: 'provider 503 down' })
    for (let i = 1; i <= 3; i += 1) {
      await retryPendingCaptures({
        repo: runtime1.repo, config: modelCfg, client: failing, confirm: true, ids: [failedCapture.jobId], now: NOW + i * 1000,
      })
    }
    assertEqual(runtime1.repo.coordination.getJob(failedCapture.jobId).status, 'failed')
    runtime1.repo.close()

    // Simulated restart: a fresh runtime on the same store sees the persisted state.
    runtime2 = createRuntime(ctx, configNoModel)
    runtime2.now = () => NOW + 5000
    await runtime2.ensureReady()
    try { await runtime2.startupBackup } catch { /* best effort */ }
    assert(runtime2.health.capture !== null && runtime2.health.capture !== undefined, 'health.capture is populated at startup')
    assertEqual(runtime2.health.capture.failed, 1)
    assertEqual(runtime2.health.capture.pending, 2)
    assertEqual(runtime2.health.capture.legacyPending, 1)

    const doctor = await runtime2.doctor()
    assertEqual(doctor.capture.failed, 1)
    assertEqual(doctor.capture.pending, 2)
    assertEqual(doctor.capture.capturePending, 2)
    assertEqual(doctor.capture.retryPending, 0)
    assertEqual(doctor.capture.legacyPending, 1)
    assert(doctor.capture.lastError !== null && doctor.capture.lastError.includes('provider 503'),
      `last error should be visible after restart: ${doctor.capture.lastError}`)
    assertEqual(doctor.capture.lastErrorReason, 'model-error')
    assert(doctor.capture.failedJobs.some((job) => job.jobId === failedCapture.jobId && String(job.error).includes('provider 503')),
      'failed job list includes error')
    assert(doctor.capture.pendingJobs.some((job) => job.jobId === pending.jobId))
    assert(doctor.capture.legacyPendingJobs.some((job) => job.jobId === legacy.jobId))
    assert(doctor.captures !== undefined && doctor.captures.failed === 1)
    assert(doctor.health !== undefined && doctor.health.capture !== undefined && doctor.health.capture.failed === 1)
    assertEqual(runtime2.health.capture.failed, 1)

    const status = await runtime2.inspectStatus()
    assert(status.capture !== undefined && status.capture.failed === 1, 'inspectStatus exposes capture health')
  } finally {
    try { runtime2?.repo?.close() } catch { /* ignore */ }
    try { runtime1.repo?.close() } catch { /* ignore */ }
    await temp.dispose()
  }
})
