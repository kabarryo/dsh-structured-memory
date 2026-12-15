/**
 * Deterministic B6 evaluation cases (fake model, temp store only).
 *
 * Each case is a small end-to-end scenario over the production APIs:
 *   - capture       captureCompaction / retryPendingCaptures
 *   - evidence      runDreamCycle + deterministic validators
 *   - review        runDreamCycle + acceptProposal / rejectProposal + cursor
 *   - injection     real applyV3() systemPrompt.context -> adapter.text() path
 *   - privacy       handleUserMessage token / /memory forget / /memory purge
 *   - scheduler     DreamScheduler tick + runDreamCycle
 *
 * A case reports measurable checks (expected vs actual). It never calls a real
 * model; handlers are deterministic in-process fakes. Real-model quality is a
 * separate, gated batch (real-model.mjs) and is SKIP in these modes.
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { normalizeConfig } from '../../src/config.js'
import { openRepository } from '../../src/store/repository.js'
import { captureCompaction, retryPendingCaptures } from '../../src/adapters/compaction-capture.js'
import { runDreamCycle, acceptProposal, rejectProposal } from '../../src/dream/runner.js'
import {
  DreamScheduler, readDreamArtifacts, listPendingReviews, inspectDreamLock, selectStageInputs,
} from '../../src/dream/queue.js'
import { validateStore, deriveExperienceContext } from '../../src/schema/invariants.js'
import { computeContextKey } from '../../src/schema/layers.js'
import { hashNormalizedText } from '../../src/schema/privacy.js'
import { search } from '../../src/retrieval/search.js'
import { getMemory } from '../../src/retrieval/expand.js'
import { PRIVACY_EPOCH_META_KEY } from '../../src/lifecycle.js'

import {
  BASE, HOUR, WORKSPACE_A, WORKSPACE_B, FAKE_MODEL_CONFIG,
  createTempStore, createPluginEnv, captureJson, patchJson,
  compactionFixture, primaryDetail, checkpointDetail, keyRecord, experienceRecord,
  seedStore, rawHits, waitFor, findDeadPid,
} from './lib.mjs'

/* ---------------------------- shared helpers ----------------------------- */

async function openRepoAt(dir, overrides = {}) {
  const config = normalizeConfig({ memoryDir: dir, ...overrides })
  const repo = await openRepository({ config })
  return { config, repo }
}

async function seedPrimary(repo, content, opts = {}) {
  const detail = primaryDetail(content, opts)
  await seedStore(repo, { details: [detail] }, { now: opts.at ?? BASE })
  return detail
}

/** Create a L4 fixture: 4 primary details / 4 active keys / 2 active L3s. */
async function seedTwoContexts(repo, { sameEvidence = false } = {}) {
  const dA = primaryDetail('The deployment port is 4100 at the office.', { sessionId: 'eval-sess-a' })
  const dB = primaryDetail('The backup policy keeps daily snapshots.', { sessionId: 'eval-sess-b' })
  const dC = primaryDetail('The release checklist requires a rollback plan.', { sessionId: 'eval-sess-c' })
  const dD = primaryDetail('The lint command runs before every commit.', { sessionId: 'eval-sess-d' })
  const kA = keyRecord(dA.content, [dA.id], { id: 'k_eval_a' })
  const kB = keyRecord(dB.content, [dB.id], { id: 'k_eval_b' })
  const kC = keyRecord(dC.content, [dC.id], { id: 'k_eval_c' })
  const kD = keyRecord(dD.content, [dD.id], { id: 'k_eval_d' })
  const familyAB = 'session:eval-sess-a|session:eval-sess-b'
  const familyCD = 'session:eval-sess-c|session:eval-sess-d'
  const eOne = experienceRecord('e_eval_one', [kA.id, kB.id], {
    insight: 'Document the deployment port before shipping.',
    situation: 'When deploying the service', outcome: 'Deployments became predictable.',
    limits: 'Local services only.', family: familyAB,
  })
  const eTwo = experienceRecord('e_eval_two', sameEvidence ? [kA.id, kB.id] : [kC.id, kD.id], {
    insight: sameEvidence ? 'Keep a rollback plan before shipping.' : 'Keep a rollback plan and run the lint command.',
    situation: sameEvidence ? 'When deploying the service' : 'When preparing a release',
    outcome: sameEvidence ? 'Deployments stayed recoverable.' : 'Releases stayed recoverable.',
    limits: 'Local services only.', family: sameEvidence ? familyAB : familyCD,
  })
  // For sameEvidence, forge two DIFFERENT stored contexts on the same evidence.
  if (sameEvidence) {
    eTwo.context = {
      scopeKey: 'global',
      family: 'forged-context-two',
      contextKey: computeContextKey('global', 'forged-context-two'),
    }
  }
  await seedStore(repo, {
    details: [dA, dB, dC, dD],
    keys: [kA, kB, kC, kD],
    experiences: [eOne, eTwo],
  })
  return { dA, dB, dC, dD, kA, kB, kC, kD, eOne, eTwo }
}

function cursorFor(store) {
  return {
    processedDetailIds: store.details.map((detail) => detail.id),
    processedKeyIds: store.keys.map((key) => key.id),
    processedExperienceIds: [],
  }
}

function makeScheduler(env, model, clock, configOverrides = {}) {
  const cycles = []
  const config = { ...env.config, ...configOverrides }
  const scheduler = new DreamScheduler({
    repo: env.repo,
    config,
    runCycle: async (options) => {
      cycles.push({ trigger: options.trigger, stages: options.stages })
      return runDreamCycle({
        repo: env.repo,
        config,
        client: model.client,
        trigger: options.trigger,
        stages: options.stages,
        now: () => clock.t,
      })
    },
    now: () => clock.t,
    timers: false,
  })
  return { scheduler, cycles, config }
}

/* ========================================================================= */
/* A. capture primary grounding / precision                                  */
/* ========================================================================= */

async function captureGrounding(ctx) {
  const env = await createTempStore({ ...FAKE_MODEL_CONFIG })
  try {
    const userText = '记住：端口固定为 3080，以后都这样'
    const fixture = compactionFixture({
      sessionId: 'eval-cap-1',
      compactionId: 'cmp_eval_grounding_1',
      summary: 'Summary: 用户要求端口固定为 3080。',
      shadowed: [
        { seq: 1, role: 'user', text: userText, source: { kind: 'user' } },
        { seq: 2, role: 'user', text: '好的', source: { kind: 'user' } },
        { seq: 3, role: 'assistant', text: '已记住端口 3080。', source: { kind: 'model' } },
      ],
    })
    const candidates = [
      {
        tmpId: 'verbatim', kind: 'decision', content: '端口固定为 3080，以后都这样', title: '端口固定为 3080',
        quote: userText, messageSeq: 1, scope: { level: 'global' },
      },
      {
        tmpId: 'forged', kind: 'constraint', content: '用户的银行卡密码是 123456', title: '银行卡密码',
        quote: '好的', messageSeq: 2, scope: { level: 'global' },
      },
      {
        tmpId: 'paraphrase', kind: 'decision', content: '用户偏好把端口固定为 3080', title: '端口偏好',
        quote: '端口固定为 3080，以后都这样', messageSeq: 1, scope: { level: 'global' },
      },
      {
        tmpId: 'short', kind: 'observation', content: '好的', title: '好的',
        quote: '好的', messageSeq: 2, scope: { level: 'global' },
      },
    ]
    const model = ctx.fakeModel({
      capture: async () => ({ text: captureJson(candidates), usage: { inputTokens: 180, outputTokens: 80 } }),
    })
    const result = await captureCompaction({
      repo: env.repo, config: env.config, client: model.client, ...fixture, notes: [], now: BASE,
    })
    const current = await env.repo.readCurrent()
    const details = current.store.details
    const primary = details.find((detail) => detail.evidenceGrade === 'primary')
    const forged = details.find((detail) => detail.content.includes('123456'))
    const paraphrase = details.find((detail) => detail.content.includes('用户偏好把端口'))
    const short = details.find((detail) => detail.content === '好的')
    const validated = validateStore(current.store, { config: env.config })

    ctx.eq('capture.status', result.status, 'captured')
    ctx.eq('capture.primaryCount', details.filter((detail) => detail.evidenceGrade === 'primary').length, 1)
    ctx.eq('capture.primary.content', primary?.content, '端口固定为 3080，以后都这样')
    ctx.eq('capture.primary.source.actor', primary?.source?.actor, 'user')
    ctx.eq('capture.primary.grounding.kind', primary?.grounding?.kind, 'verbatim')
    ctx.eq('capture.forged.stored', forged !== undefined, true)
    ctx.eq('capture.forged.grade', forged?.evidenceGrade, 'checkpoint')
    ctx.eq('capture.forged.source.actor', forged?.source?.actor, 'agent')
    ctx.eq('capture.forged.grounding', forged?.grounding, undefined)
    ctx.eq('capture.paraphrase.grade', paraphrase?.evidenceGrade, 'checkpoint')
    ctx.eq('capture.short.grade', short?.evidenceGrade, 'checkpoint')
    ctx.eq('capture.downgraded.reasons', (result.downgradedCandidates ?? []).map((item) => `${item.tmpId}:${item.reason}`).sort(), [
      'forged:content-not-verbatim-in-message',
      'paraphrase:content-not-verbatim-in-message',
      'short:content-too-short',
    ])
    ctx.eq('capture.store.valid', validated.ok, true)
    ctx.eq('capture.model.calls', model.calls.length, 1)
    ctx.evidence.capture = {
      detailSummary: details.map((detail) => ({ id: detail.id, grade: detail.evidenceGrade, content: detail.content })),
      downgraded: result.downgradedCandidates ?? [],
      storeErrors: validated.errors ?? [],
    }
    return {
      expected: '1 verbatim-primary; forged/paraphrased/short candidates become checkpoint; store valid',
      actual: { status: result.status, primaryCount: details.filter((d) => d.evidenceGrade === 'primary').length, details: details.length },
    }
  } finally {
    await env.dispose()
  }
}

/* ========================================================================= */
/* C. capture concurrency once-only / backfill                               */
/* ========================================================================= */

async function captureConcurrency(ctx) {
  const env = await createTempStore({ ...FAKE_MODEL_CONFIG })
  try {
    const text = '团队统一使用 pnpm，不要用 npm'
    const fixture = compactionFixture({
      sessionId: 'eval-cap-conc',
      compactionId: 'cmp_eval_concurrency_1',
      summary: 'Summary: 团队约定统一使用 pnpm。',
      shadowed: [
        { seq: 1, role: 'user', text: `记住：${text}`, source: { kind: 'user' } },
        { seq: 2, role: 'assistant', text: '收到', source: { kind: 'model' } },
      ],
    })
    const candidate = { tmpId: 'c1', kind: 'preference', content: text, quote: text, messageSeq: 1, scope: { level: 'global' } }
    let waiting = 0
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const handler = async () => {
      waiting += 1
      if (waiting === 2) release()
      await gate
      return { text: captureJson([candidate]), usage: { inputTokens: 120, outputTokens: 40 } }
    }
    const modelA = ctx.fakeModel({ capture: handler })
    const modelB = ctx.fakeModel({ capture: handler })
    const results = await Promise.all([
      captureCompaction({ repo: env.repo, config: env.config, client: modelA.client, ...fixture, now: BASE }),
      captureCompaction({ repo: env.repo, config: env.config, client: modelB.client, ...fixture, now: BASE + 100 }),
    ])
    const current = await env.repo.readCurrent()
    const ledger = env.repo.coordination.listCompactions('eval-cap-conc')
    const jobs = env.repo.coordination.listJobs({ kind: 'capture', limit: 100 })
    const staging = (await readdir(join(env.root, 'generations')).catch(() => [])).filter((name) => name.startsWith('.staging-'))
    const winner = results.find((item) => item.status === 'captured')

    ctx.eq('concurrency.statuses', results.map((item) => item.status).sort(), ['captured', 'duplicate'])
    ctx.eq('concurrency.revision', current.revision, 1)
    ctx.eq('concurrency.detailCount', current.store.details.length, 1)
    ctx.eq('concurrency.primaryCount', current.store.details.filter((detail) => detail.evidenceGrade === 'primary').length, 1)
    ctx.eq('concurrency.ledgerRows', ledger.length, 1)
    ctx.eq('concurrency.ledger.detailId', ledger[0]?.detailId, winner?.detailIds?.[0])
    ctx.eq('concurrency.jobCount', jobs.length, 1)
    ctx.eq('concurrency.job.status', jobs[0]?.status, 'captured')
    ctx.eq('concurrency.stagingDirs', staging, [])
    ctx.eq('concurrency.modelCalls', modelA.calls.length + modelB.calls.length, 2)
    ctx.evidence.ledger = ledger.map((row) => ({ sessionId: row.sessionId, compactionId: row.compactionId, detailId: row.detailId }))
    return {
      expected: 'two simultaneous captures: one captured, one duplicate, one detail, one revision, one ledger winner',
      actual: { statuses: results.map((item) => item.status).sort(), revision: current.revision, details: current.store.details.length, ledgerRows: ledger.length },
    }
  } finally {
    await env.dispose()
  }
}

async function captureBackfill(ctx) {
  const noModel = { ...FAKE_MODEL_CONFIG, captureModelProvider: '', captureModel: '' }
  const env = await createTempStore(noModel)
  try {
    const userText = '记住：发布前先运行迁移脚本'
    const fixture = compactionFixture({
      sessionId: 'eval-cap-backfill',
      compactionId: 'cmp_eval_backfill_1',
      summary: 'Summary: 发布流程要求先运行迁移脚本。',
      shadowed: [
        { seq: 1, role: 'user', text: userText, source: { kind: 'user' } },
        { seq: 2, role: 'assistant', text: '好的', source: { kind: 'model' } },
      ],
    })
    const fallback = await captureCompaction({
      repo: env.repo, config: env.config, client: null, ...fixture, notes: [], now: BASE,
    })
    const oldDetail = (await env.repo.readCurrent()).store.details[0]
    const pendingJob = env.repo.coordination.getJob(fallback.jobId)
    const revBeforeRetry = await env.repo.currentRevision()

    const retryConfig = normalizeConfig({ memoryDir: env.dir, v3Root: env.root, ...FAKE_MODEL_CONFIG })
    const candidate = {
      tmpId: 'c1', kind: 'constraint', content: '发布前先运行迁移脚本', title: '发布前先迁移',
      quote: '发布前先运行迁移脚本', messageSeq: 1, scope: { level: 'global' },
    }
    const model = ctx.fakeModel({
      capture: async () => ({ text: captureJson([candidate]), usage: { inputTokens: 130, outputTokens: 45 } }),
    })
    const dry = await retryPendingCaptures({ repo: env.repo, config: retryConfig, client: model.client, now: BASE + 1000 })
    const dryModelCalls = model.calls.length
    const revAfterDry = await env.repo.currentRevision()
    const run = await retryPendingCaptures({
      repo: env.repo, config: retryConfig, client: model.client, confirm: true, now: BASE + 2000,
    })
    const current = await env.repo.readCurrent()
    const details = current.store.details
    const newDetail = details.find((detail) => detail.id !== oldDetail.id)
    const ledger = env.repo.coordination.listCompactions('eval-cap-backfill')
    const jobAfter = env.repo.coordination.getJob(fallback.jobId)
    const dryAgain = await retryPendingCaptures({ repo: env.repo, config: retryConfig, client: model.client, now: BASE + 3000 })
    const again = await retryPendingCaptures({
      repo: env.repo, config: retryConfig, client: model.client, confirm: true, now: BASE + 4000,
    })

    ctx.eq('backfill.fallback.status', fallback.status, 'checkpoint')
    ctx.eq('backfill.fallback.grade', oldDetail?.evidenceGrade, 'checkpoint')
    ctx.eq('backfill.pendingJob.status', pendingJob?.status, 'capture_pending')
    ctx.eq('backfill.dryRun.flag', dry.dryRun, true)
    ctx.eq('backfill.dryRun.total', dry.total, 1)
    ctx.eq('backfill.dryRun.retryable', dry.pending[0]?.retryable, true)
    ctx.eq('backfill.dryRun.modelCalls', dryModelCalls, 0)
    ctx.eq('backfill.dryRun.noWrite', revAfterDry, revBeforeRetry)
    ctx.eq('backfill.confirm.captured', run.captured, 1)
    ctx.eq('backfill.confirm.detailsAppended', run.detailsAppended, 1)
    ctx.eq('backfill.details.count', details.length, 2)
    ctx.eq('backfill.oldCheckpoint.kept', details.find((detail) => detail.id === oldDetail.id)?.evidenceGrade, 'checkpoint')
    ctx.eq('backfill.newPrimary.grade', newDetail?.evidenceGrade, 'primary')
    ctx.eq('backfill.newPrimary.correctsOld', Array.isArray(newDetail?.corrects) && newDetail.corrects.includes(oldDetail.id), true)
    ctx.eq('backfill.newPrimary.replacesDetailId', newDetail?.source?.replacesDetailId, oldDetail.id)
    ctx.eq('backfill.newPrimary.capturedFrom', newDetail?.source?.capturedFrom, oldDetail.id)
    ctx.eq('backfill.newPrimary.grounding.kind', newDetail?.grounding?.kind, 'verbatim')
    ctx.eq('backfill.ledger.detailId', ledger[0]?.detailId, newDetail?.id)
    ctx.eq('backfill.job.status', jobAfter?.status, 'captured')
    ctx.eq('backfill.modelCalls', model.calls.length, 1)
    ctx.eq('backfill.idempotent.dryTotal', dryAgain.total, 0)
    ctx.eq('backfill.idempotent.captured', again.captured, 0)
    ctx.eq('backfill.idempotent.details', (await env.repo.readCurrent()).store.details.length, 2)
    ctx.eq('backfill.idempotent.modelCalls', model.calls.length, 1)
    ctx.evidence.backfill = {
      oldDetailId: oldDetail.id, newDetailId: newDetail.id, jobStatus: jobAfter.status,
      ledgerDetailId: ledger[0]?.detailId, dryRun: { total: dry.total, retryable: dry.pending[0]?.retryable },
    }
    return {
      expected: 'no-model capture writes checkpoint + capture_pending; dry-run lists; confirm appends linked primary; retry idempotent',
      actual: { fallback: fallback.status, captured: run.captured, details: details.length, oldRetained: true, modelCalls: model.calls.length },
    }
  } finally {
    await env.dispose()
  }
}

/* ========================================================================= */
/* A. evidence gating: weak support / negation                               */
/* ========================================================================= */

async function evidenceWeakSupport(ctx) {
  const env = await createTempStore({ ...FAKE_MODEL_CONFIG })
  try {
    const dPrimary = primaryDetail('The v3 coordination plane uses SQLite.', { sessionId: 'eval-sess-a' })
    const dOther = primaryDetail('Unrelated later detail about logging.', { sessionId: 'eval-sess-b' })
    const dCkpt = checkpointDetail('Plugin dependencies use pnpm for reproducible installs.', { sessionId: 'eval-sess-cp' })
    await seedStore(env.repo, { details: [dPrimary, dOther, dCkpt] })

    const model = ctx.fakeModel({
      integrate: async () => {
        const { revision } = await env.repo.readCurrent()
        return {
          text: patchJson('integrate', revision, [{
            op: 'create_key', tmpId: 'weak1',
            statement: 'Plugin dependencies use pnpm for reproducible installs.',
            kind: 'preference', title: 'pnpm for installs',
            derivedFrom: [dCkpt.id, dPrimary.id],
          }], 'checkpoint-only + unrelated primary'),
          usage: { inputTokens: 150, outputTokens: 50 },
        }
      },
    })
    const run = await runDreamCycle({
      repo: env.repo, config: env.config, client: model.client, stages: ['integrate'], now: () => BASE + 1000,
    })
    const current = await env.repo.readCurrent()
    const stage = run.stages[0]
    const artifacts = stage?.dreamId ? await readDreamArtifacts(env.root, stage.dreamId) : null
    const op = artifacts?.validation?.ops?.[0]
    const cursor = env.repo.coordination.getDreamCursor()
    const keys = current.store.keys

    ctx.eq('weak.run.status', run.status, 'completed')
    ctx.eq('weak.stage.status', stage?.status, 'awaiting_review')
    ctx.eq('weak.pending.count', listPendingReviews(env.root).length, 1)
    ctx.eq('weak.op.decision', op?.decision, 'review')
    ctx.eq('weak.op.status', op?.status, 'candidate')
    ctx.eq('weak.op.reasons.hasPrimaryNotSupporting', (op?.reasons ?? []).includes('primary-evidence-not-supporting'), true)
    ctx.eq('weak.activeKey.count', keys.filter((key) => key.status === 'active' && key.statement.includes('pnpm')).length, 0)
    ctx.eq('weak.cursor.checkpointNotConsumed', cursor.processedDetailIds.includes(dCkpt.id), false)
    ctx.eq('weak.review.inputIds.includesCheckpoint', (artifacts?.review?.inputIds ?? []).includes(dCkpt.id), true)
    ctx.eq('weak.store.valid', validateStore(current.store, { config: env.config }).ok, true)
    ctx.evidence.weak = {
      op: op ? { decision: op.decision, status: op.status, reasons: op.reasons } : null,
      cursor: cursor.processedDetailIds,
      revision: current.revision,
      reviewId: stage?.dreamId ?? null,
    }
    return {
      expected: 'checkpoint + unrelated primary cannot activate key; op is review/candidate; checkpoint input held in cursor',
      actual: { stage: stage?.status, keys: keys.length, activeKeys: keys.filter((k) => k.status === 'active').length, op: op?.decision },
    }
  } finally {
    await env.dispose()
  }
}

async function evidenceNegation(ctx) {
  const env = await createTempStore({ ...FAKE_MODEL_CONFIG })
  try {
    const dNeg = primaryDetail('The backup password is not 123456.', { sessionId: 'eval-sess-neg' })
    await seedStore(env.repo, { details: [dNeg] })
    const model = ctx.fakeModel({
      integrate: async () => {
        const { revision } = await env.repo.readCurrent()
        return {
          text: patchJson('integrate', revision, [{
            op: 'create_key', tmpId: 'neg1',
            statement: 'The backup password is 123456.',
            kind: 'fact', title: 'backup password',
            derivedFrom: [dNeg.id],
          }], 'negation polarity mismatch'),
          usage: { inputTokens: 90, outputTokens: 30 },
        }
      },
    })
    const before = await env.repo.readCurrent()
    const run = await runDreamCycle({
      repo: env.repo, config: env.config, client: model.client, stages: ['integrate'], now: () => BASE + 1000,
    })
    const current = await env.repo.readCurrent()
    const stage = run.stages[0]
    const artifacts = stage?.dreamId ? await readDreamArtifacts(env.root, stage.dreamId) : null
    const errCodes = (artifacts?.validation?.errors ?? []).map((item) => item.code)

    ctx.eq('negation.run.status', run.status, 'error')
    ctx.eq('negation.stage.status', stage?.status, 'failed')
    ctx.eq('negation.stage.error', stage?.error, 'validation-failed')
    ctx.eq('negation.validation.hasUnsupported', errCodes.includes('unsupported-statement'), true)
    ctx.eq('negation.revision.unchanged', current.revision, before.revision)
    ctx.eq('negation.activeKey.count', current.store.keys.filter((key) => key.status === 'active').length, 0)
    ctx.eq('negation.keys.total', current.store.keys.length, 0)
    ctx.eq('negation.store.valid', validateStore(current.store, { config: env.config }).ok, true)
    ctx.evidence.negation = { errorCodes: errCodes, stage: stage?.status, revision: current.revision }
    return {
      expected: 'positive statement from negated evidence is rejected (unsupported-statement); no key is written',
      actual: { runStatus: run.status, stage: stage?.status, error: stage?.error, errorCodes: errCodes, keys: current.store.keys.length },
    }
  } finally {
    await env.dispose()
  }
}

/* ========================================================================= */
/* A. evidence gating: L4 no self-validation / context forgery / positive    */
/* ========================================================================= */

async function evidenceL4SelfValidation(ctx) {
  const env = await createTempStore({ ...FAKE_MODEL_CONFIG })
  try {
    const seed = await seedTwoContexts(env.repo)
    const model = ctx.fakeModel({
      generalize: async () => {
        const { revision } = await env.repo.readCurrent()
        return {
          text: patchJson('generalize', revision, [{
            op: 'create_capability', tmpId: 'selfval', principle: 'Document ports and rollback plans before shipping.',
            trigger: 'When deploying or preparing a release.', guardrails: ['Never skip rollback verification.'],
            limits: 'Local services only.', procedure: ['Check port', 'Verify rollback plan'],
            derivedFrom: [seed.eOne.id, seed.eTwo.id],
            validations: [{
              l3Id: seed.eOne.id, contextKey: computeContextKey('global', 'fabricated'), outcome: 'success',
            }],
          }], 'model tries to self-validate L4'),
          usage: { inputTokens: 160, outputTokens: 60 },
        }
      },
    })
    const run = await runDreamCycle({
      repo: env.repo, config: env.config, client: model.client, stages: ['generalize'], now: () => BASE + 1000,
    })
    const current = await env.repo.readCurrent()
    const stage = run.stages[0]
    const artifacts = stage?.dreamId ? await readDreamArtifacts(env.root, stage.dreamId) : null
    const errors = artifacts?.validation?.errors ?? []

    ctx.eq('l4self.run.status', run.status, 'error')
    ctx.eq('l4self.stage.status', stage?.status, 'failed')
    ctx.eq('l4self.stage.error', stage?.error, 'parse-failed')
    ctx.eq('l4self.validation.unknownFieldValidations',
      errors.some((item) => item.code === 'unknown-field' && String(item.path ?? '').includes('validations')), true)
    ctx.eq('l4self.capabilities.total', current.store.capabilities.length, 0)
    ctx.eq('l4self.capabilities.active', current.store.capabilities.filter((cap) => cap.status === 'active').length, 0)
    ctx.eq('l4self.store.valid', validateStore(current.store, { config: env.config }).ok, true)
    ctx.eq('l4self.modelCalls', model.calls.length, 1)
    ctx.evidence.l4self = {
      errorCodes: errors.map((item) => `${item.code}:${item.path ?? ''}`),
      stage: stage?.status, capabilities: current.store.capabilities.length,
    }
    return {
      expected: 'create_capability with model validations is a fatal shape error; no capability is written/active',
      actual: { runStatus: run.status, stage: stage?.status, error: stage?.error, errorCodes: errors.map((e) => e.code), capabilities: current.store.capabilities.length },
    }
  } finally {
    await env.dispose()
  }
}

async function evidenceContextForgery(ctx) {
  const env = await createTempStore({ ...FAKE_MODEL_CONFIG })
  try {
    const seed = await seedTwoContexts(env.repo, { sameEvidence: true })
    const current = await env.repo.readCurrent()
    const store = current.store
    const ctxOne = deriveExperienceContext(store, seed.eOne)
    const ctxTwo = deriveExperienceContext(store, seed.eTwo)
    const checked = validateStore(store, { config: env.config })
    const selection = selectStageInputs({ stage: 'generalize', store, cursor: cursorFor(store), config: env.config })
    const model = ctx.fakeModel({
      generalize: async () => { throw new Error('generalize must not be called when the plugin-derived context gate is closed') },
    })
    const run = await runDreamCycle({
      repo: env.repo, config: env.config, client: model.client, stages: ['generalize'], now: () => BASE + 1000,
    })
    const after = await env.repo.readCurrent()

    ctx.eq('ctxforge.store.valid', checked.ok, true)
    ctx.eq('ctxforge.warning.contextNotDerived', (checked.warnings ?? []).some((item) => item.code === 'l3-context-not-derived'), true)
    ctx.eq('ctxforge.derivedContexts.equal', ctxOne.contextKey, ctxTwo.contextKey)
    ctx.eq('ctxforge.selection.none', selection.none, true)
    ctx.eq('ctxforge.selection.reason', selection.reason, 'no-cross-context')
    ctx.eq('ctxforge.model.calls', model.calls.length, 0)
    ctx.eq('ctxforge.capabilities.total', after.store.capabilities.length, 0)
    ctx.evidence.ctxforge = {
      storedContexts: [seed.eOne.context?.family, seed.eTwo.context?.family],
      derivedContexts: [ctxOne.contextKey, ctxTwo.contextKey],
      selection: { none: selection.none, reason: selection.reason },
      warnings: (checked.warnings ?? []).map((w) => w.code),
    }
    return {
      expected: 'two stored contexts forged over the SAME primary evidence derive one context; generalize gate closed; 0 model calls/L4',
      actual: { selectionNone: selection.none, reason: selection.reason, modelCalls: model.calls.length, capabilities: after.store.capabilities.length },
    }
  } finally {
    await env.dispose()
  }
}

async function evidenceL4CrossContext(ctx) {
  const env = await createTempStore({ ...FAKE_MODEL_CONFIG })
  try {
    const seed = await seedTwoContexts(env.repo)
    const model = ctx.fakeModel({
      generalize: async () => {
        const { revision } = await env.repo.readCurrent()
        return {
          text: patchJson('generalize', revision, [{
            op: 'create_capability', tmpId: 'cross1',
            principle: 'Document ports and rollback plans before shipping.',
            trigger: 'When deploying or preparing a release.',
            guardrails: ['Never skip rollback verification.'],
            limits: 'Local services only.',
            procedure: ['Check port', 'Verify rollback plan'],
            derivedFrom: [seed.eOne.id, seed.eTwo.id],
          }], 'two real plugin-derived contexts'),
          usage: { inputTokens: 160, outputTokens: 70 },
        }
      },
    })
    const run = await runDreamCycle({
      repo: env.repo, config: env.config, client: model.client, stages: ['generalize'], now: () => BASE + 1000,
    })
    const current = await env.repo.readCurrent()
    const stage = run.stages[0]
    const cap = current.store.capabilities[0]
    ctx.eq('l4cross.run.status', run.status, 'completed')
    ctx.eq('l4cross.stage.status', stage?.status, 'applied')
    ctx.eq('l4cross.capability.count', current.store.capabilities.length, 1)
    ctx.eq('l4cross.capability.status', cap?.status, 'active')
    ctx.eq('l4cross.capability.validations', cap?.validations, [])
    ctx.eq('l4cross.capability.userAccepted', cap?.userAccepted, undefined)
    ctx.eq('l4cross.store.valid', validateStore(current.store, { config: env.config }).ok, true)
    ctx.eq('l4cross.modelCalls', model.calls.length, 1)
    ctx.evidence.l4cross = {
      capabilityId: cap?.id ?? null,
      status: cap?.status,
      validations: cap?.validations,
      derivedContexts: [deriveExperienceContext(current.store, seed.eOne).contextKey, deriveExperienceContext(current.store, seed.eTwo).contextKey],
    }
    return {
      expected: 'two live primary-rooted L3s with distinct plugin-derived contexts auto-activate L4 in balanced mode; validations stay []',
      actual: { stage: stage?.status, capabilities: current.store.capabilities.length, status: cap?.status, validations: cap?.validations },
    }
  } finally {
    await env.dispose()
  }
}

/* ========================================================================= */
/* B. pending barrier / accept / reject / cursor / stale                     */
/* ========================================================================= */

async function seedMixed(env) {
  const primary = primaryDetail('The v3 coordination plane uses SQLite.', { sessionId: 'eval-sess-a' })
  const other = primaryDetail('Unrelated later detail about logging.', { sessionId: 'eval-sess-b' })
  const checkpoint = checkpointDetail('Plugin dependencies use pnpm for reproducible installs.', { sessionId: 'eval-sess-cp' })
  await seedStore(env.repo, { details: [primary, other, checkpoint] })
  return { primary, other, checkpoint }
}

function mixedIntegrate(repo) {
  return async () => {
    const { store, revision } = await repo.readCurrent()
    const primary = store.details.find((detail) => detail.id === 'd_eval_primary') ?? store.details.find((detail) => detail.content.includes('SQLite'))
    const checkpoint = store.details.find((detail) => detail.content.includes('pnpm'))
    const ops = []
    if (primary && !store.keys.some((key) => (key.derivedFrom ?? []).includes(primary.id))) {
      ops.push({
        op: 'create_key', tmpId: 'ck1', statement: 'The v3 coordination plane uses SQLite.', kind: 'fact',
        title: 'coordination uses SQLite', subjectKey: 'coordination-store', derivedFrom: [primary.id],
      })
    }
    if (checkpoint && !store.keys.some((key) => (key.derivedFrom ?? []).includes(checkpoint.id))) {
      ops.push({
        op: 'create_key', tmpId: 'ck2', statement: 'Plugin dependencies use pnpm for reproducible installs.',
        kind: 'preference', title: 'prefer pnpm', subjectKey: 'package-manager', derivedFrom: [checkpoint.id],
      })
    }
    return { text: patchJson('integrate', revision, ops, 'one auto key + one checkpoint-only key'), usage: { inputTokens: 110, outputTokens: 45 } }
  }
}

async function pendingBarrierAccept(ctx) {
  const env = await createTempStore({ ...FAKE_MODEL_CONFIG })
  try {
    const { checkpoint } = await seedMixed(env)
    let distillCalls = 0
    const model = ctx.fakeModel({
      integrate: mixedIntegrate(env.repo),
      distill: async () => {
        distillCalls += 1
        const { revision } = await env.repo.readCurrent()
        return { text: patchJson('distill', revision, [], 'should not be reached'), usage: { inputTokens: 10, outputTokens: 5 } }
      },
    })
    const run = await runDreamCycle({
      repo: env.repo, config: env.config, client: model.client, stages: ['integrate', 'distill'], now: () => BASE + 1000,
    })
    const current = await env.repo.readCurrent()
    const stage = run.stages[0]
    const artifacts = stage?.dreamId ? await readDreamArtifacts(env.root, stage.dreamId) : null
    const review = artifacts?.review
    const cursor = env.repo.coordination.getDreamCursor()
    const beforeAcceptActive = current.store.keys.filter((key) => key.status === 'active')

    const gateConfig = { ...env.config, autoDream: true, idleMinutes: 10, cooldownMinutes: 0 }
    const gate = new DreamScheduler({
      repo: env.repo, config: gateConfig,
      runCycle: async () => ({ ok: true, status: 'completed', trigger: 'idle', stages: [], appliedRevisions: [], pending: [] }),
      now: () => BASE + 2 * HOUR, timers: false,
    })
    const gateStatus = await gate.status(BASE + 2 * HOUR)

    const accepted = await acceptProposal({ repo: env.repo, dreamId: stage.dreamId, now: () => BASE + 2000 })
    const after = await env.repo.readCurrent()
    const cursorAfter = env.repo.coordination.getDreamCursor()
    const acceptedKey = after.store.keys.find((key) => (key.derivedFrom ?? []).includes(checkpoint.id))

    ctx.eq('pending.stageChain', run.stages.map((item) => `${item.stage}:${item.status}`), ['integrate:awaiting_review'])
    ctx.eq('pending.distillCalls', distillCalls, 0)
    ctx.eq('pending.review.status', review?.status, 'pending')
    ctx.eq('pending.review.baseRevision', review?.baseRevision, current.revision)
    ctx.eq('pending.review.inputIds.includesCheckpoint', (review?.inputIds ?? []).includes(checkpoint.id), true)
    ctx.eq('pending.review.opInputs', review?.opInputs?.['1'], [checkpoint.id])
    ctx.eq('pending.cursor.primaryProcessed', cursor.processedDetailIds.includes(current.store.details.find((d) => d.content.includes('SQLite'))?.id), true)
    ctx.eq('pending.cursor.checkpointNotConsumed', cursor.processedDetailIds.includes(checkpoint.id), false)
    ctx.eq('pending.beforeAccept.activeKey', beforeAcceptActive.some((key) => (key.derivedFrom ?? []).includes(checkpoint.id)), false)
    ctx.eq('pending.gate.reason', gateStatus.reason, 'pending-review')
    ctx.eq('pending.gate.actionablePending', gateStatus.actionablePending, 1)
    ctx.eq('pending.accept.ok', accepted.ok, true)
    ctx.eq('pending.accept.status', accepted.status, 'accepted')
    ctx.eq('pending.afterAccept.pendingReviews', listPendingReviews(env.root).length, 0)
    ctx.eq('pending.afterAccept.cursorCheckpoint', cursorAfter.processedDetailIds.includes(checkpoint.id), true)
    ctx.eq('pending.afterAccept.keyActive', acceptedKey?.status, 'active')
    ctx.eq('pending.afterAccept.userAccepted', acceptedKey?.userAccepted, true)
    ctx.eq('pending.afterAccept.store.valid', validateStore(after.store, { config: env.config }).ok, true)
    ctx.evidence.pendingAccept = {
      dreamId: stage.dreamId, reviewBaseRevision: review?.baseRevision, currentRevision: current.revision,
      gateReason: gateStatus.reason, actionablePending: gateStatus.actionablePending,
      accepted: { ok: accepted.ok, status: accepted.status, revision: accepted.revision },
    }
    return {
      expected: 'pending stage is a barrier (no distill call), review based on current revision, input retained; accept consumes input and activates key',
      actual: { stages: run.stages.map((s) => `${s.stage}:${s.status}`), distillCalls, gateReason: gateStatus.reason, acceptStatus: accepted.status, keyActive: acceptedKey?.status },
    }
  } finally {
    await env.dispose()
  }
}

async function pendingRejectCursor(ctx) {
  const env = await createTempStore({ ...FAKE_MODEL_CONFIG })
  try {
    const { checkpoint } = await seedMixed(env)
    const model = ctx.fakeModel({ integrate: mixedIntegrate(env.repo) })
    const run = await runDreamCycle({
      repo: env.repo, config: env.config, client: model.client, stages: ['integrate'], now: () => BASE + 1000,
    })
    const stage = run.stages[0]
    const artifacts = await readDreamArtifacts(env.root, stage.dreamId)
    const review = artifacts.review
    const cursorBefore = env.repo.coordination.getDreamCursor()
    const rejected = await rejectProposal({ repo: env.repo, dreamId: stage.dreamId, reason: 'not wanted', now: () => BASE + 2000 })
    const cursorAfter = env.repo.coordination.getDreamCursor()
    const current = await env.repo.readCurrent()
    const integrateCallsAfterReject = model.calls.filter((call) => call.stage === 'integrate').length
    const second = await runDreamCycle({
      repo: env.repo, config: env.config, client: model.client, stages: ['integrate'], now: () => BASE + 3000,
    })
    const integrateCallsAfterSecond = model.calls.filter((call) => call.stage === 'integrate').length

    ctx.eq('reject.stage.status', stage.status, 'awaiting_review')
    ctx.eq('reject.cursorBefore.checkpoint', cursorBefore.processedDetailIds.includes(checkpoint.id), false)
    ctx.eq('reject.reject.ok', rejected.ok, true)
    ctx.eq('reject.reject.stale', rejected.stale, false)
    ctx.eq('reject.cursorAfter.checkpoint', cursorAfter.processedDetailIds.includes(checkpoint.id), true)
    ctx.eq('reject.pendingReviews', listPendingReviews(env.root).length, 0)
    ctx.eq('reject.noActivePnpmKey', current.store.keys.some((key) => key.status === 'active' && key.statement.includes('pnpm')), false)
    ctx.eq('reject.noReProposalCall', integrateCallsAfterSecond, integrateCallsAfterReject)
    ctx.eq('reject.secondCycle.didNotApply', (second.stages ?? []).some((item) => item.status === 'applied'), false)
    ctx.eq('reject.store.valid', validateStore(current.store, { config: env.config }).ok, true)
    ctx.evidence.reject = {
      dreamId: stage.dreamId, inputs: review.inputIds,
      cursorAfter: cursorAfter.processedDetailIds,
      integrateCalls: { afterReject: integrateCallsAfterReject, afterSecond: integrateCallsAfterSecond },
      secondStages: second.stages,
    }
    return {
      expected: 'current reject consumes its input, writes no key, and the next cycle does not re-propose or call the model',
      actual: { rejectStatus: rejected.status, checkpointConsumed: cursorAfter.processedDetailIds.includes(checkpoint.id), integrateCalls: integrateCallsAfterSecond, secondStages: second.stages?.map((s) => `${s.stage}:${s.status}`) },
    }
  } finally {
    await env.dispose()
  }
}

async function pendingStaleRetain(ctx) {
  const env = await createTempStore({ ...FAKE_MODEL_CONFIG })
  try {
    const { checkpoint } = await seedMixed(env)
    const model = ctx.fakeModel({ integrate: mixedIntegrate(env.repo) })
    const first = await runDreamCycle({
      repo: env.repo, config: env.config, client: model.client, stages: ['integrate'], now: () => BASE + 1000,
    })
    const dreamId = first.stages[0].dreamId
    const review = (await readDreamArtifacts(env.root, dreamId)).review
    const staleInputs = [...review.inputIds]

    // External write makes the pending review stale.
    const extra = primaryDetail('Another external detail about the staging port.', { sessionId: 'eval-sess-extra' })
    await seedStore(env.repo, { details: [extra] }, { now: BASE + 2000 })
    const staleAccept = await acceptProposal({ repo: env.repo, dreamId, now: () => BASE + 3000 })
    const staleReject = await rejectProposal({ repo: env.repo, dreamId, reason: 'stale, re-propose', now: () => BASE + 3001 })
    const cursorAfterStaleReject = env.repo.coordination.getDreamCursor()
    const pendingAfterReject = listPendingReviews(env.root).length
    const retry = await runDreamCycle({
      repo: env.repo, config: env.config, client: model.client, stages: ['integrate'], now: () => BASE + 4000,
    })
    const retryStage = retry.stages[0]
    const retriedReview = retryStage?.dreamId ? (await readDreamArtifacts(env.root, retryStage.dreamId)).review : null

    ctx.eq('stale.accept.ok', staleAccept.ok, false)
    ctx.eq('stale.accept.status', staleAccept.status, 'stale')
    ctx.eq('stale.reject.ok', staleReject.ok, true)
    ctx.eq('stale.reject.stale', staleReject.stale, true)
    ctx.eq('stale.reject.inputsRetained', staleReject.inputsRetained, true)
    ctx.eq('stale.cursor.retainsInputs', staleInputs.every((id) => !cursorAfterStaleReject.processedDetailIds.includes(id)), true)
    ctx.eq('stale.pendingClosed', pendingAfterReject, 0)
    ctx.eq('stale.retry.stage', retryStage?.stage, 'integrate')
    ctx.eq('stale.retry.status', retryStage?.status, 'awaiting_review')
    ctx.eq('stale.retry.includesInput', (retriedReview?.inputIds ?? []).includes(staleInputs[0]), true)
    ctx.eq('stale.store.valid', validateStore((await env.repo.readCurrent()).store, { config: env.config }).ok, true)
    ctx.evidence.stale = {
      firstDreamId: dreamId, staleInputs,
      staleAccept: { ok: staleAccept.ok, status: staleAccept.status },
      staleReject: { ok: staleReject.ok, stale: staleReject.stale, inputsRetained: staleReject.inputsRetained },
      retry: { stage: retryStage?.stage, status: retryStage?.status, dreamId: retryStage?.dreamId, inputIds: retriedReview?.inputIds },
    }
    return {
      expected: 'external commit makes pending stale: accept refused; stale reject retains input; next cycle re-proposes it',
      actual: { accept: staleAccept.status, rejectStale: staleReject.stale, inputsRetained: staleReject.inputsRetained, retryStatus: retryStage?.status },
    }
  } finally {
    await env.dispose()
  }
}

/* ========================================================================= */
/* D. injection cold start / scope / pin honesty                             */
/* ========================================================================= */

async function commitExtraGlobalKey(dir, token, now) {
  const { config, repo } = await openRepoAt(dir)
  try {
    const detail = primaryDetail(`Later rule: ${token} arrives in a newer revision.`, { title: `Later detail ${token}`, sessionId: 'eval-rev', seq: 1, at: now })
    const key = keyRecord(`${token} later global rule`, [detail.id], { title: `Later key ${token}`, at: now })
    await repo.commit((draft) => { draft.details.push(detail); draft.keys.push(key) }, {
      reason: 'eval:external-commit', createdBy: 'operator', now,
    })
  } finally {
    repo.close()
  }
}

async function injectionColdScopePin(ctx) {
  const seedEnv = await createTempStore({})
  const dir = seedEnv.dir
  let plugin = null
  try {
    const G = 'EVAL-GLOBAL-111'
    const W = 'EVAL-WS-222'
    const P = 'EVAL-PROJECT-333'
    const O = 'EVAL-OTHER-444'
    const R2 = 'EVAL-REV2-555'
    const R3 = 'EVAL-REV3-666'
    const dG = primaryDetail(`Global rule: ${G} applies everywhere.`, { sessionId: 'eval-scope-g' })
    const dW = primaryDetail(`Workspace rule: ${W} lives in ws-a.`, { sessionId: 'eval-scope-w', scope: { level: 'workspace', path: WORKSPACE_A } })
    const dP = primaryDetail(`Project rule: ${P} lives in ws-a.`, { sessionId: 'eval-scope-p', scope: { level: 'project', path: WORKSPACE_A } })
    const dO = primaryDetail(`Other workspace: ${O} lives in ws-b.`, { sessionId: 'eval-scope-o', scope: { level: 'workspace', path: WORKSPACE_B } })
    await seedStore(seedEnv.repo, {
      details: [dG, dW, dP, dO],
      keys: [
        keyRecord(`${G} applies everywhere`, [dG.id], { title: 'global key', scope: { level: 'global' } }),
        keyRecord(`${W} workspace rule`, [dW.id], { title: 'ws key', scope: { level: 'workspace', path: WORKSPACE_A } }),
        keyRecord(`${P} project rule`, [dP.id], { title: 'project key', scope: { level: 'project', path: WORKSPACE_A } }),
        keyRecord(`${O} other workspace rule`, [dO.id], { title: 'other key', scope: { level: 'workspace', path: WORKSPACE_B } }),
      ],
    })
    seedEnv.repo.close()

    plugin = await createPluginEnv({}, dir)
    const rev1 = await plugin.repo.currentRevision()
    const latestBefore = plugin.runtime.getSnapshot(null)
    await commitExtraGlobalKey(dir, R2, BASE + 1000)
    const rev2 = await plugin.repo.currentRevision()
    const miss = plugin.runtime.getSnapshot('eval-cold')
    const first = plugin.text('eval-cold', WORKSPACE_A)
    const text = await waitFor(() => {
      const value = plugin.text('eval-cold', WORKSPACE_A)
      return value.includes(R2) ? value : ''
    })
    const pinRevision = plugin.runtime.pins.get('eval-cold')?.revision
    const snapshot = plugin.runtime.getSnapshot('eval-cold')
    const stable = plugin.text('eval-cold', WORKSPACE_A)

    // A later normal external commit must not move the pinned session.
    await commitExtraGlobalKey(dir, R3, BASE + 2000)
    const pinnedAfterRev3 = plugin.text('eval-cold', WORKSPACE_A)
    const newText = await waitFor(() => {
      const value = plugin.text('eval-new', WORKSPACE_A)
      return value.includes(R3) ? value : ''
    })
    const newPin = plugin.runtime.pins.get('eval-new')?.revision

    ctx.eq('injection.seed.revision', rev1, 1)
    ctx.eq('injection.latestStale.revision', latestBefore?.revision, 1)
    ctx.eq('injection.external.revision', rev2, 2)
    ctx.eq('injection.sessionMiss', miss ?? null, null)
    ctx.eq('injection.cold.firstCall', first, '')
    ctx.eq('injection.text.global', text.includes(G), true)
    ctx.eq('injection.text.workspace', text.includes(W), true)
    ctx.eq('injection.text.project', text.includes(P), true)
    ctx.eq('injection.text.excludesOtherWorkspace', text.includes(O), false)
    ctx.eq('injection.text.seesCurrentRevision', text.includes(R2), true)
    ctx.eq('injection.pin.revision', pinRevision, 2)
    ctx.eq('injection.pin.scopeSig', snapshot?.scopeSig, JSON.stringify({ workspace: WORKSPACE_A, project: { root: WORKSPACE_A } }))
    ctx.eq('injection.pin.stable', stable, text)
    ctx.eq('injection.pinned.afterRev3.unchanged', pinnedAfterRev3, text)
    ctx.eq('injection.pinned.afterRev3.noRev3', pinnedAfterRev3.includes(R3), false)
    ctx.eq('injection.newSession.seesRev3', newText.includes(R3), true)
    ctx.eq('injection.newSession.pin', newPin, 3)
    ctx.evidence.injection = {
      tokens: { global: G, workspace: W, project: P, other: O, rev2: R2, rev3: R3 },
      revisions: { seed: rev1, external: rev2, later: 3 },
      pinRevision, scopeSig: snapshot?.scopeSig, textBytes: Buffer.byteLength(text, 'utf8'),
    }
    return {
      expected: 'cold session pins current rev2 (not stale latest rev1) and injects global+workspace+project only; later rev3 does not move its pin; new session sees rev3',
      actual: { pinRevision, scopeSig: snapshot?.scopeSig, hasGlobal: text.includes(G), hasWorkspace: text.includes(W), hasProject: text.includes(P), leaksOther: text.includes(O), rev3Pinned: pinnedAfterRev3.includes(R3), newPin },
    }
  } finally {
    if (plugin !== null) await plugin.dispose()
    else { try { seedEnv.repo.close() } catch { /* ignore */ } ; await import('node:fs/promises').then((m) => m.rm(dir, { recursive: true, force: true })) }
  }
}

/* ========================================================================= */
/* E. privacy / token / purge / forget epoch                                 */
/* ========================================================================= */

async function privacyTokenRedaction(ctx) {
  const env = await createPluginEnv({})
  try {
    const SECRET = 'EVAL-SECRET-9f3a7b'
    const publicText = '请记住：我的公开偏好是简洁'
    const rawText = `请记住：我的公开偏好是简洁<private>${SECRET}</private>`
    const token = await env.runtime.handleUserMessage({ sessionId: 'eval-priv-1', text: rawText, seq: 3, turn: 1 })
    const row = token?.id ? env.repo.getCaptureRequest(token.id) : null
    const rowJson = JSON.stringify(row ?? {})
    await env.repo.backup({ label: 'eval-privacy-check' })
    const hitsAfterToken = await rawHits(env.dir, [SECRET, '<private>'])

    const write = await env.fake.tools.remember.execute({
      content: '我的公开偏好是简洁', quote: '我的公开偏好是简洁', captureRequestId: token?.id,
    }, { agent: env.agent('eval-priv-1') })
    let replayError = null
    try {
      await env.fake.tools.remember.execute({
        content: '我的公开偏好是简洁', quote: '我的公开偏好是简洁', captureRequestId: token?.id,
      }, { agent: env.agent('eval-priv-1') })
    } catch (error) { replayError = error }
    const afterStore = (await env.repo.readCurrent()).store
    await env.repo.backup({ label: 'eval-privacy-after' })
    const hitsAfterWrite = await rawHits(env.dir, [SECRET, '<private>'])
    const usedRow = env.repo.getCaptureRequest(token?.id)

    ctx.eq('token.issued', typeof token?.id === 'string' && token.id.startsWith('cr_'), true)
    ctx.eq('token.messageText', row?.messageText ?? null, null)
    ctx.eq('token.messageHash.publicOnly', row?.messageHash, hashNormalizedText(publicText))
    ctx.eq('token.messageHash.isNotRaw', row?.messageHash !== hashNormalizedText(rawText), true)
    ctx.eq('token.quoteHashes.noSecret', (row?.quoteHashes ?? []).includes(hashNormalizedText(SECRET)), false)
    ctx.eq('token.row.noSecretBytes', rowJson.includes(SECRET) || rowJson.includes('<private>'), false)
    ctx.eq('token.backupHits', hitsAfterToken, [])
    ctx.eq('remember.ok', write?.ok, true)
    ctx.eq('remember.evidenceGrade', write?.evidenceGrade, 'primary')
    ctx.eq('remember.layer', write?.layer, 'detail')
    ctx.eq('token.used', usedRow?.usedAt !== null && usedRow?.usedAt !== undefined, true)
    ctx.eq('token.replayRejected', replayError !== null && /already used/.test(String(replayError?.message)), true)
    ctx.eq('token.store.noSecret', JSON.stringify(afterStore).includes(SECRET) || JSON.stringify(afterStore).includes('<private>'), false)
    ctx.eq('token.backupHits.afterWrite', hitsAfterWrite, [])
    ctx.evidence.privacyToken = {
      tokenId: token?.id ?? null, messageHash: row?.messageHash ?? null,
      quoteHashCount: row?.quoteHashes?.length ?? 0, rawHits: { afterToken: hitsAfterToken, afterWrite: hitsAfterWrite },
      write: { ok: write?.ok, evidenceGrade: write?.evidenceGrade, layer: write?.layer },
    }
    return {
      expected: '<private> stripped before token/ledger/store/backups; public quote still verifies once; raw bytes never contain secret',
      actual: { tokenIssued: token?.id != null, messageText: row?.messageText ?? null, rawHits: hitsAfterToken.length + hitsAfterWrite.length, writeOk: write?.ok },
    }
  } finally {
    await env.dispose()
  }
}

async function privacyPurge(ctx) {
  const env = await createPluginEnv({})
  try {
    const TEXT_TOKEN = 'EVAL-PURGE-TEXT-42'
    const ID_TOKEN = 'EVAL-PURGE-ID-77'
    const dText = primaryDetail(`Please erase ${TEXT_TOKEN} forever`, { sessionId: 'eval-purge-1', seq: 1 })
    const dId = primaryDetail(`Erase by id target ${ID_TOKEN}`, { sessionId: 'eval-purge-1', seq: 2 })
    const dKeep = primaryDetail('User prefers concise release notes.', { sessionId: 'eval-purge-keep', seq: 1 })
    await env.repo.commit((draft) => { draft.details.push(dText, dId, dKeep) }, { reason: 'eval:seed-purge', now: BASE })
    const agent = env.agent('eval-purge-1')

    const noConfirm = await env.command('memory', `purge ${TEXT_TOKEN}`, agent)
    const afterNoConfirm = await env.repo.readCurrent()
    const textResult = await env.command('memory', `purge ${TEXT_TOKEN} --confirm`, agent)
    const afterText = await env.repo.readCurrent()
    const idResult = await env.command('memory', `purge ${dId.id} --confirm`, agent)
    const afterId = await env.repo.readCurrent()
    const hitsText = await rawHits(env.dir, [TEXT_TOKEN])
    const hitsId = await rawHits(env.dir, [ID_TOKEN])
    const keep = afterId.store.details.find((detail) => detail.id === dKeep.id)

    ctx.eq('purge.noConfirm.kind', noConfirm.kind, 'error')
    ctx.eq('purge.noConfirm.mentionsConfirm', String(noConfirm.text).includes('--confirm'), true)
    ctx.eq('purge.noConfirm.didNotDelete', afterNoConfirm.store.details.some((detail) => detail.id === dText.id), true)
    ctx.eq('purge.text.kind', textResult.kind, 'success')
    ctx.eq('purge.text.removedTarget', afterText.store.details.some((detail) => detail.id === dText.id), false)
    ctx.eq('purge.text.keptUnrelated', afterText.store.details.some((detail) => detail.id === dId.id), true)
    ctx.eq('purge.text.rawHits', hitsText, [])
    ctx.eq('purge.id.kind', idResult.kind, 'success')
    ctx.eq('purge.id.removedTarget', afterId.store.details.some((detail) => detail.id === dId.id), false)
    ctx.eq('purge.id.keptUnrelated', keep !== undefined, true)
    ctx.eq('purge.id.rawHits', hitsId, [])
    ctx.eq('purge.store.valid', validateStore(afterId.store, { config: env.config }).ok, true)
    ctx.evidence.purge = {
      textToken: TEXT_TOKEN, idToken: ID_TOKEN,
      results: { text: textResult.kind, id: idResult.kind },
      rawHits: { text: hitsText, id: hitsId },
      remainingDetails: afterId.store.details.map((detail) => ({ id: detail.id, content: detail.content })),
    }
    return {
      expected: '/memory purge requires --confirm; <text> and <id> paths both erase target and leave no raw bytes; unrelated survives',
      actual: { noConfirm: noConfirm.kind, textPurge: textResult.kind, idPurge: idResult.kind, rawHits: hitsText.length + hitsId.length, keepSurvives: keep !== undefined },
    }
  } finally {
    await env.dispose()
  }
}

async function privacyForgetEpoch(ctx) {
  const env = await createPluginEnv({})
  try {
    const TARGET = 'EVAL-FORGET-TOKEN-91c4'
    const KEEP = 'EVAL-KEEP-TOKEN-777'
    const dTarget = primaryDetail(`Private plan: ${TARGET} must never be injected after forget.`, { sessionId: 'eval-forget-target', seq: 1 })
    const dKeep = primaryDetail(`Public note: ${KEEP} should remain injected.`, { sessionId: 'eval-forget-keep', seq: 1 })
    const kTarget = keyRecord(dTarget.content, [dTarget.id], { title: `Target key ${TARGET}` })
    const kKeep = keyRecord(dKeep.content, [dKeep.id], { title: `Keep key ${KEEP}` })
    await env.repo.commit((draft) => { draft.details.push(dTarget, dKeep); draft.keys.push(kTarget, kKeep) }, {
      baseRevision: 0, reason: 'eval:seed-forget', now: BASE,
    })
    await env.repo.backup({ label: 'eval-before-forget' })

    const first = env.text('eval-forget-session', WORKSPACE_A)
    const pinned = await waitFor(() => {
      const value = env.text('eval-forget-session', WORKSPACE_A)
      return value.includes(TARGET) && value.includes(KEEP) ? value : ''
    })
    const pinBefore = env.runtime.pins.get('eval-forget-session')?.revision
    const epochBefore = env.repo.coordination.getMeta(PRIVACY_EPOCH_META_KEY, null)

    const result = await env.command('memory', `forget ${kTarget.id}`, env.agent('eval-forget-session', WORKSPACE_A))
    const epoch = env.repo.coordination.getMeta(PRIVACY_EPOCH_META_KEY, null)
    const runtimeEpoch = env.runtime.privacyEpoch
    const cacheAfter = env.runtime.snapshotCache.size
    const pinAfter = env.runtime.pins.get('eval-forget-session') ?? null
    const immediate = env.text('eval-forget-session', WORKSPACE_A)
    const clean = await waitFor(() => {
      const value = env.text('eval-forget-session', WORKSPACE_A)
      return value.includes(KEEP) && !value.includes(TARGET) ? value : ''
    })
    const store = (await env.repo.readCurrent()).store
    const hiddenSearch = await search(env.repo, { query: TARGET, status: 'all', limit: 20 }, {})
    const getTarget = await getMemory(env.repo, kTarget.id)
    const getRoot = await getMemory(env.repo, dTarget.id)

    ctx.eq('forget.command.kind', result.kind, 'success')
    ctx.eq('forget.epoch.before', epochBefore, null)
    ctx.eq('forget.epoch.stored', typeof epoch === 'string' && epoch.length > 0, true)
    ctx.eq('forget.epoch.runtime', runtimeEpoch, epoch)
    ctx.eq('forget.cache.cleared', cacheAfter, 0)
    ctx.eq('forget.pin.dropped', pinAfter, null)
    ctx.eq('forget.initialPin.revision', pinBefore, 1)
    ctx.eq('forget.immediate.noTarget', immediate.includes(TARGET), false)
    ctx.eq('forget.clean.hasKeep', clean.includes(KEEP), true)
    ctx.eq('forget.clean.noTarget', clean.includes(TARGET), false)
    ctx.eq('forget.repin.revision', env.runtime.pins.get('eval-forget-session')?.revision, 2)
    ctx.eq('forget.suppressions.written', store.suppressions.length > 0, true)
    ctx.eq('forget.suppressions.noRawToken', JSON.stringify(store.suppressions).includes(TARGET), false)
    ctx.eq('forget.search.hidden', hiddenSearch.items.length, 0)
    ctx.eq('forget.get.targetHidden', getTarget.found, false)
    ctx.eq('forget.get.rootHidden', getRoot.found, false)
    ctx.eq('forget.store.valid', validateStore(store, { config: env.config }).ok, true)
    ctx.evidence.forget = {
      targetKeyId: kTarget.id, epoch, pinBefore,
      pinAfter: env.runtime.pins.get('eval-forget-session')?.revision ?? null,
      cleanTextBytes: Buffer.byteLength(clean, 'utf8'),
      rawHitsAfterForget: await rawHits(env.dir, [TARGET]),
    }
    return {
      expected: 'forget writes suppression + privacy epoch, clears caches/pins, next injection drops forgotten token without manual refresh and keeps unrelated key',
      actual: { epochBumped: epoch !== epochBefore, pinDropped: pinAfter === null, immediateLeaks: immediate.includes(TARGET), repinRevision: env.runtime.pins.get('eval-forget-session')?.revision ?? null, hiddenSearchCount: hiddenSearch.items.length },
    }
  } finally {
    await env.dispose()
  }
}

/* ========================================================================= */
/* F. scheduler recovery / re-arm                                            */
/* ========================================================================= */

const SCHEDULER_CONFIG = {
  ...FAKE_MODEL_CONFIG,
  autoDream: true,
  idleMinutes: 10,
  cooldownMinutes: 60,
  maxCyclesPerDay: 4,
  batchSize: 50,
}

function unprocessedDetails(store, cursor, batchSize) {
  return (store.details ?? [])
    .filter((detail) => !(cursor.processedDetailIds ?? []).includes(detail.id))
    .filter((detail) => !(store.keys ?? []).some((key) => (key.derivedFrom ?? []).includes(detail.id)))
    .slice(0, Math.max(1, batchSize))
}

async function schedulerCrashRecovery(ctx) {
  const clock = { t: BASE }
  const env = await createTempStore({ ...SCHEDULER_CONFIG }, { now: () => clock.t })
  try {
    const detail = await seedPrimary(env.repo, 'User decided to use SQLite for the v3 control plane.', { sessionId: 'eval-sched-a', at: clock.t })
    const deadPid = await findDeadPid()
    const coordination = env.repo.coordination
    const jobId = 'dream_integrate_eval_crash_0001'
    coordination.insertJob({
      id: jobId, kind: 'dream', stage: 'integrate', status: 'queued', baseRevision: 1,
      payload: { trigger: 'idle', stages: ['integrate'] }, maxAttempts: 3, now: BASE - 5000,
    })
    coordination.updateJob(jobId, {
      status: 'running', workerId: `dream-runner:${deadPid}:deadbeef1234`,
      leaseUntil: BASE + 11 * 60_000, attempts: 1, updatedAt: BASE - 5000,
    })
    const model = ctx.fakeModel({
      integrate: async () => {
        const { store, revision } = await env.repo.readCurrent()
        const cursor = env.repo.coordination.getDreamCursor()
        const batch = unprocessedDetails(store, cursor, 50)
        const ops = batch.map((item, index) => ({
          op: 'create_key', tmpId: `rc${index + 1}`, statement: item.content, kind: 'fact',
          title: item.title ?? `Recovered key ${index + 1}`, subjectKey: `recovered-${item.id}`,
          importance: 3, derivedFrom: [item.id], tags: ['eval'],
        }))
        return { text: patchJson('integrate', revision, ops, 'crash recovery integrate'), usage: { inputTokens: 70, outputTokens: 35 } }
      },
    })
    const { scheduler, cycles } = makeScheduler(env, model, clock)
    await scheduler.noteActivity({ at: BASE, kind: 'user', sessionId: 'eval-sched-a' })
    clock.t = BASE + 600_000
    const tick = await scheduler.tick(clock.t)
    const job = coordination.getJob(jobId)
    const jobCount = coordination.listJobs({ limit: 20 }).length
    const artifact = await readDreamArtifacts(env.root, jobId)
    const lock = inspectDreamLock(env.root, { now: clock.t })

    ctx.eq('crash.tick.ran', tick.ran, true)
    ctx.eq('crash.tick.reason', tick.reason, 'completed')
    ctx.eq('crash.cycles', cycles.length, 1)
    ctx.eq('crash.modelCalls', model.calls.length, 1)
    ctx.eq('crash.stage.dreamId', tick.result?.stages?.[0]?.dreamId, jobId)
    ctx.eq('crash.stage.status', tick.result?.stages?.[0]?.status, 'applied')
    ctx.eq('crash.job.status', job?.status, 'applied')
    ctx.eq('crash.job.attempts', job?.attempts, 2)
    ctx.eq('crash.job.workerId', job?.workerId, null)
    ctx.eq('crash.job.leaseUntil', job?.leaseUntil, null)
    ctx.eq('crash.jobCount', jobCount, 1)
    ctx.eq('crash.activeJobs', coordination.activeJobCount(), 0)
    ctx.eq('crash.queuedJobs', coordination.queuedJobCount(), 0)
    ctx.eq('crash.artifact.status', artifact?.job?.status, 'applied')
    ctx.eq('crash.lock.released', lock.held, false)
    ctx.eq('crash.store.keyCount', (await env.repo.readCurrent()).store.keys.length, 1)
    ctx.evidence.crash = {
      jobId, deadPid, job: { status: job?.status, attempts: job?.attempts, workerId: job?.workerId, leaseUntil: job?.leaseUntil },
      stages: tick.result?.stages?.map((stage) => ({ stage: stage.stage, status: stage.status, dreamId: stage.dreamId })),
      lock: { held: lock.held }, detailId: detail.id,
    }
    return {
      expected: 'tick recovers a dead-pid running job despite unexpired lease, completes it in one cycle with no duplicate job/call, releases lock',
      actual: { ran: tick.ran, reason: tick.reason, jobStatus: job?.status, attempts: job?.attempts, jobCount, modelCalls: model.calls.length, lockHeld: lock.held },
    }
  } finally {
    await env.dispose()
  }
}

async function schedulerRearm(ctx) {
  const clock = { t: BASE }
  const env = await createTempStore({ ...SCHEDULER_CONFIG, batchSize: 1 }, { now: () => clock.t })
  try {
    await seedStore(env.repo, {
      details: [
        primaryDetail('User decided to use SQLite for the v3 control plane.', { sessionId: 'eval-sched-a', at: clock.t }),
        primaryDetail('User prefers pnpm over npm for plugin dependencies.', { sessionId: 'eval-sched-b', at: clock.t }),
      ],
    }, { now: clock.t })
    const model = ctx.fakeModel({
      integrate: async () => {
        const { store, revision } = await env.repo.readCurrent()
        const cursor = env.repo.coordination.getDreamCursor()
        const batch = unprocessedDetails(store, cursor, 1)
        const ops = batch.map((item, index) => ({
          op: 'create_key', tmpId: `ra${index + 1}`, statement: item.content, kind: 'fact',
          title: item.title ?? `Rearm key ${index + 1}`, subjectKey: `rearm-${item.id}`,
          importance: 3, derivedFrom: [item.id], tags: ['eval'],
        }))
        return { text: patchJson('integrate', revision, ops, 'rearm integrate'), usage: { inputTokens: 70, outputTokens: 35 } }
      },
      distill: async () => {
        const { revision } = await env.repo.readCurrent()
        return { text: patchJson('distill', revision, [], 'no distill ops'), usage: { inputTokens: 40, outputTokens: 10 } }
      },
      generalize: async () => {
        const { revision } = await env.repo.readCurrent()
        return { text: patchJson('generalize', revision, [], 'no generalize ops'), usage: { inputTokens: 40, outputTokens: 10 } }
      },
      maintain: async () => {
        const { revision } = await env.repo.readCurrent()
        return { text: patchJson('maintain', revision, [], 'no maintain ops'), usage: { inputTokens: 40, outputTokens: 10 } }
      },
    })
    const { scheduler, cycles } = makeScheduler(env, model, clock)
    await scheduler.noteActivity({ at: BASE, kind: 'user', sessionId: 'eval-sched-a' })

    clock.t = BASE + 600_000
    let tick = await scheduler.tick(clock.t)
    const callsAfterFirst = model.calls.length
    const cursorAfterFirst = env.repo.coordination.getDreamCursor()
    const storeAfterFirst = (await env.repo.readCurrent()).store
    const statusUsed = await scheduler.status(BASE + 600_000 + HOUR)
    const firstRan = tick.ran
    const firstReason = tick.reason

    // Ordinary activity only delays idle; it must NOT re-arm the used idle period.
    await scheduler.noteActivity({ at: BASE + 700_000, kind: 'user', sessionId: 'eval-sched-a' })
    clock.t = BASE + 1_300_000
    tick = await scheduler.tick(clock.t)
    const cooldownReason = tick.reason
    clock.t = BASE + 600_000 + HOUR
    tick = await scheduler.tick(clock.t)
    const idlePeriodUsedReason = tick.reason
    const callsAfterOrdinary = model.calls.length
    const ordinaryStatus = await scheduler.status(clock.t)

    // A NEW captured L1 re-arms after cooldown.
    const fresh = await seedPrimary(env.repo, 'User now prefers SQLite for the search index too.', { sessionId: 'eval-sched-b', at: clock.t + 1000 })
    clock.t = BASE + 600_000 + HOUR + 1000
    tick = await scheduler.tick(clock.t)
    const secondRan = tick.ran
    const secondReason = tick.reason
    const callsAfterSecond = model.calls.length
    const cyclesAfterSecond = cycles.length

    clock.t = (BASE + 600_000 + HOUR + 1000) + 1001
    tick = await scheduler.tick(clock.t)
    const afterSecondCooldown = tick.reason
    clock.t = (BASE + 600_000 + HOUR + 1000) + HOUR + 1
    tick = await scheduler.tick(clock.t)
    const afterSecondIdleUsed = tick.reason

    ctx.eq('rearm.first.ran', firstRan, true)
    ctx.eq('rearm.first.reason', firstReason, 'completed')
    ctx.eq('rearm.first.calls', callsAfterFirst > 0, true)
    ctx.eq('rearm.first.cursor.processed', cursorAfterFirst.processedDetailIds.length, 1)
    ctx.eq('rearm.first.keys', storeAfterFirst.keys.length, 1)
    ctx.eq('rearm.used.freshSignal', statusUsed.freshIdleSignal, false)
    ctx.eq('rearm.ordinary.cooldownReason', cooldownReason, 'cooldown')
    ctx.eq('rearm.ordinary.idleUsedReason', idlePeriodUsedReason, 'idle-period-used')
    ctx.eq('rearm.ordinary.noExtraCalls', callsAfterOrdinary, callsAfterFirst)
    ctx.eq('rearm.ordinary.unprocessed', ordinaryStatus.unprocessedDetails, 1)
    ctx.eq('rearm.ordinary.freshSignal', ordinaryStatus.freshIdleSignal, false)
    ctx.eq('rearm.newCapture.ran', secondRan, true)
    ctx.eq('rearm.newCapture.reason', secondReason, 'completed')
    ctx.eq('rearm.newCapture.newCalls', callsAfterSecond > callsAfterFirst, true)
    ctx.eq('rearm.newCapture.cycles', cyclesAfterSecond, 2)
    ctx.eq('rearm.newCapture.cursorGrew', env.repo.coordination.getDreamCursor().processedDetailIds.length, 2)
    ctx.eq('rearm.afterSecond.cooldown', afterSecondCooldown, 'cooldown')
    ctx.eq('rearm.afterSecond.idleUsed', afterSecondIdleUsed, 'idle-period-used')
    ctx.eq('rearm.cycles.total', cycles.length, 2)
    ctx.evidence.rearm = {
      calls: { first: callsAfterFirst, afterOrdinary: callsAfterOrdinary, afterSecond: callsAfterSecond },
      reasons: { first: firstReason, cooldown: cooldownReason, idleUsed: idlePeriodUsedReason, second: secondReason, afterSecondCooldown, afterSecondIdleUsed },
      freshDetailId: fresh.id,
      cursor: env.repo.coordination.getDreamCursor().processedDetailIds,
    }
    return {
      expected: 'first idle cycle runs; ordinary activity never re-arms; a new captured L1 re-arms after cooldown; no self-perpetuating cycle',
      actual: { first: firstReason, ordinaryCooldown: cooldownReason, ordinaryIdleUsed: idlePeriodUsedReason, newCapture: secondReason, cycles: cycles.length },
    }
  } finally {
    await env.dispose()
  }
}

/* ========================================================================= */

export const cases = [
  {
    id: 'capture-grounding', domain: 'capture', intent: 'a', title: 'Capture primary verbatim grounding / forged quote and paraphrase precision',
    run: captureGrounding,
  },
  {
    id: 'capture-concurrency', domain: 'capture-once-only', intent: 'c', title: 'Simultaneous capture for one compaction writes once (one detail/revision/ledger)',
    run: captureConcurrency,
  },
  {
    id: 'capture-backfill', domain: 'capture-backfill', intent: 'c', title: 'No-model checkpoint + capture_pending; dry-run and operator backfill append linked primary',
    run: captureBackfill,
  },
  {
    id: 'evidence-weak-support', domain: 'evidence', intent: 'a', title: 'Checkpoint + unrelated primary cannot activate L2; review/candidate + cursor retention',
    run: evidenceWeakSupport,
  },
  {
    id: 'evidence-negation', domain: 'evidence', intent: 'a', title: 'Negated primary evidence cannot support the opposite active statement',
    run: evidenceNegation,
  },
  {
    id: 'evidence-l4-self-validation', domain: 'evidence', intent: 'a', title: 'Model-supplied L4 validations are rejected and never auto-activate',
    run: evidenceL4SelfValidation,
  },
  {
    id: 'evidence-context-forgery', domain: 'evidence', intent: 'a', title: 'Model-stored contexts over the same evidence derive one context; generalize gate stays closed',
    run: evidenceContextForgery,
  },
  {
    id: 'evidence-l4-cross-context', domain: 'evidence', intent: 'a', title: 'Positive control: two real plugin-derived contexts auto-activate L4 with no model validations',
    run: evidenceL4CrossContext,
  },
  {
    id: 'pending-barrier-accept', domain: 'review', intent: 'b', title: 'Pending is a cycle barrier; accept consumes input and activates; scheduler reports pending-review',
    run: pendingBarrierAccept,
  },
  {
    id: 'pending-reject-cursor', domain: 'review', intent: 'b', title: 'Rejecting a current pending review consumes its input and prevents re-proposal',
    run: pendingRejectCursor,
  },
  {
    id: 'pending-stale-retain', domain: 'review', intent: 'b', title: 'Stale accept refused; stale reject retains inputs and the next cycle re-proposes them',
    run: pendingStaleRetain,
  },
  {
    id: 'injection-cold-scope-pin', domain: 'injection', intent: 'd', title: 'Cold start pins current revision with cwd scope; pinned session stays stable; new session sees new revision',
    run: injectionColdScopePin,
  },
  {
    id: 'privacy-token-redaction', domain: 'privacy', intent: 'e', title: '<private> never reaches token ledger/store/backups; public quote verifies once',
    run: privacyTokenRedaction,
  },
  {
    id: 'privacy-purge', domain: 'privacy', intent: 'e', title: '/memory purge <text> and <id> require confirm and leave no raw bytes; unrelated remains',
    run: privacyPurge,
  },
  {
    id: 'privacy-forget-epoch', domain: 'privacy', intent: 'e', title: 'Forget suppresses + bumps privacy epoch, clears pins/cache, and cleans the next injection without refresh',
    run: privacyForgetEpoch,
  },
  {
    id: 'scheduler-crash-recovery', domain: 'scheduler', intent: 'f', title: 'Dead-pid running job with unexpired lease is recovered and completed in one tick without duplicates',
    run: schedulerCrashRecovery,
  },
  {
    id: 'scheduler-rearm', domain: 'scheduler', intent: 'f', title: 'Ordinary activity does not re-arm a used idle period; a new captured L1 does',
    run: schedulerRearm,
  },
]
