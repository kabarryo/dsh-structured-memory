/**
 * B4-C4 tests: scheduler recovery, worker identification, lease renewal,
 * queued-job execution, and re-arm signals (F11c/d / A6).
 *
 * - Worker pids come from both `worker_<pid>` and `dream-runner:<pid>:<nonce>`.
 * - A dead pid is requeued immediately (even with an unexpired lease); a live
 *   worker holding a live lease is never stolen; queued jobs stay queued.
 * - Automatic scheduling only treats LIVE running jobs as blockers; queued /
 *   crash-recovered jobs are pending work that a tick claims and executes.
 * - The runner renews the dream lock + job lease on a heartbeat, so a >TTL
 *   stage is not stale; losing either aborts without publishing/committing.
 * - Only a newly captured L1 (or an explicit feedback L1) re-arms a used idle
 *   period; ordinary activity only delays `idle` (ADR-003 / A6).
 *
 * Temp dirs and fake model clients only; no live ~/.dsh data.
 */
import { test, assert, assertEqual } from './lib/harness.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import { makeDetail } from '../src/schema/layers.js'
import { feedback } from '../src/lifecycle.js'
import { workerPidOf } from '../src/store/coordination.js'
import {
  DreamScheduler,
  acquireDreamLock,
  enqueueJob,
  inspectDreamLock,
  readDreamArtifacts,
  releaseDreamLock,
} from '../src/dream/queue.js'
import { runDreamCycle } from '../src/dream/runner.js'

const BASE = 1_700_000_000_000
const HOUR = 3_600_000

/* ------------------------------ helpers -------------------------------- */

async function tempRepo(overrides = {}, clock = { t: BASE }) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-c4-'))
  const config = normalizeConfig({ memoryDir: dir, v3Root: join(dir, 'v3'), ...overrides })
  const repo = await openRepository({ config, now: () => clock.t })
  return {
    dir,
    root: config.root,
    config,
    repo,
    clock,
    dispose: async () => {
      try { repo.close() } catch { /* already closed */ }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

function iso(ms) {
  return new Date(ms).toISOString()
}

/** Append one valid primary L1 detail through the real commit path. */
async function addDetail(repo, clock, content, sessionId = 'sess-a', at = clock.t) {
  const detail = makeDetail({
    title: content.slice(0, 60),
    kind: 'decision',
    content,
    quote: content,
    evidenceGrade: 'primary',
    source: { actor: 'user', sessionId, at: iso(at), seq: 1 },
  }, { revision: 1, now: at })
  const current = await repo.currentRevision()
  await repo.commit((draft) => { draft.details.push(detail) }, {
    baseRevision: current,
    reason: 'test:add-detail',
    createdBy: 'operator',
    now: at,
  })
  return detail
}

/** Seed several details in one commit (base revision becomes 1). */
async function seedDetails(repo, clock, contents, at = clock.t) {
  const details = contents.map((content, index) => makeDetail({
    title: content.slice(0, 60),
    kind: 'decision',
    content,
    quote: content,
    evidenceGrade: 'primary',
    source: { actor: 'user', sessionId: `sess-${index}`, at: iso(at), seq: 1 },
  }, { revision: 1, now: at }))
  const current = await repo.currentRevision()
  await repo.commit((draft) => { draft.details.push(...details) }, {
    baseRevision: current,
    reason: 'test:seed-details',
    createdBy: 'operator',
    now: at,
  })
  return details
}

function patchText(stage, baseRevision, ops, summary = 'test patch') {
  return JSON.stringify({ schema: 'dsm.dream.patch/1', stage, baseRevision, summary, ops })
}

/**
 * Fake model client for the production stage shape: integrate turns every
 * not-yet-keyed L1 into a key (balanced auto-applies primary-rooted keys);
 * downstream stages return an empty (valid) patch. Hooks can drive a custom
 * completion for timing/heartbeat/lock-loss scenarios.
 */
function makeClient(repo, hooks = {}) {
  const calls = []
  const client = {
    async complete(options) {
      calls.push({ stage: options.stage })
      if (typeof hooks.complete === 'function') {
        const custom = await hooks.complete(options, calls.length - 1)
        if (custom !== undefined) return custom
      }
      const { store, revision } = await repo.readCurrent()
      if (options.stage === 'integrate') {
        // The real model only sees the bounded selection for this call, so the
        // fake must not key details outside the unprocessed batch.
        const cursor = repo.coordination.getDreamCursor()
        const batch = Math.max(1, Number(repo.config?.batchSize) || 50)
        const unkeyed = (store.details ?? [])
          .filter((detail) => !(cursor.processedDetailIds ?? []).includes(detail.id))
          .filter((detail) => !(store.keys ?? []).some((key) => (key.derivedFrom ?? []).includes(detail.id)))
          .slice(0, batch)
        const ops = unkeyed.map((detail, index) => ({
          op: 'create_key',
          tmpId: `ck${index + 1}`,
          statement: `Captured: ${detail.content}`,
          kind: 'fact',
          title: detail.title ?? `Captured key ${index + 1}`,
          subjectKey: `subject-${detail.id}`,
          importance: 3,
          derivedFrom: [detail.id],
          tags: ['c4'],
        }))
        return {
          text: patchText('integrate', revision, ops),
          usage: { inputTokens: 20, outputTokens: 10, cacheTokens: 0 },
          provider: options.provider,
          model: options.model,
        }
      }
      return {
        text: patchText(options.stage, revision, []),
        usage: { inputTokens: 10, outputTokens: 5, cacheTokens: 0 },
        provider: options.provider,
        model: options.model,
      }
    },
  }
  return { client, calls }
}

/** Real DreamScheduler + real runDreamCycle wired to a fake client and clock. */
function makeScheduler(ctx, client, { runCycleImpl = null } = {}) {
  const cycles = []
  const scheduler = new DreamScheduler({
    repo: ctx.repo,
    config: ctx.config,
    runCycle: async (options) => {
      cycles.push({ trigger: options.trigger, stages: options.stages })
      if (typeof runCycleImpl === 'function') return runCycleImpl(options)
      return runDreamCycle({
        repo: ctx.repo,
        config: ctx.config,
        client,
        trigger: options.trigger,
        stages: options.stages,
        now: () => ctx.clock.t,
      })
    },
    now: () => ctx.clock.t,
    timers: false,
  })
  return { scheduler, cycles }
}

/** Spawn a child that exits immediately and return its now-dead pid. */
async function findDeadPid() {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  const pid = child.pid
  await new Promise((resolve) => {
    child.once('exit', resolve)
    child.once('error', resolve)
  })
  return pid
}

const AUTO_CONFIG = {
  autoDream: true,
  idleMinutes: 10,
  cooldownMinutes: 60,
  maxCyclesPerDay: 4,
  memoryModelProvider: 'test-provider',
  memoryModelName: 'test-model',
  autoMode: 'balanced',
}

/* ======================================================================== */
/* worker identification + recovery semantics                               */
/* ======================================================================== */

test('C4 worker recovery: parses worker_<pid> and dream-runner:<pid>; dead pid requeues even with a live lease; live/queued untouched', async () => {
  const clock = { t: BASE }
  const ctx = await tempRepo({}, clock)
  try {
    assertEqual(workerPidOf('worker_123'), 123)
    assertEqual(workerPidOf('worker_123:extra'), 123)
    assertEqual(workerPidOf('worker_123_extra'), 123)
    assertEqual(workerPidOf('dream-runner:456:deadbeef'), 456)
    assertEqual(workerPidOf('dream-runner:456'), 456)
    assertEqual(workerPidOf('mystery-worker'), null)
    assertEqual(workerPidOf(''), null)
    assertEqual(workerPidOf(null), null)

    const c = ctx.repo.coordination
    const LIVE = process.pid
    const DEAD = 999_999
    const alive = (pid) => pid === LIVE
    const far = BASE + 24 * HOUR
    const seedJob = (id, { status, workerId = null, leaseUntil = null, attempts = 1, maxAttempts = 3 }) => {
      c.insertJob({ id, kind: 'dream', stage: 'integrate', status: 'queued', baseRevision: 1, maxAttempts, now: BASE - 1000 })
      c.updateJob(id, { status, workerId, leaseUntil, attempts, updatedAt: BASE - 1000 })
    }

    seedJob('j_worker_dead', { status: 'running', workerId: `worker_${DEAD}`, leaseUntil: far })
    seedJob('j_runner_dead', { status: 'running', workerId: `dream-runner:${DEAD}:abc123`, leaseUntil: far })
    seedJob('j_live_worker', { status: 'running', workerId: `worker_${LIVE}`, leaseUntil: far })
    seedJob('j_live_runner', { status: 'running', workerId: `dream-runner:${LIVE}:live1`, leaseUntil: far })
    seedJob('j_queued', { status: 'queued' })
    seedJob('j_unknown_live_lease', { status: 'running', workerId: 'mystery-worker', leaseUntil: far })
    seedJob('j_unknown_expired', { status: 'running', workerId: 'mystery-worker', leaseUntil: BASE - 1 })
    seedJob('j_live_expired', { status: 'running', workerId: `dream-runner:${LIVE}:live2`, leaseUntil: BASE - 1 })
    seedJob('j_exhausted', { status: 'running', workerId: `worker_${DEAD}`, leaseUntil: far, attempts: 3, maxAttempts: 3 })
    seedJob('j_dead_expired', { status: 'running', workerId: `worker_${DEAD}`, leaseUntil: BASE - 1 })

    // Gate/active count: queued and dead-pid jobs are not live blockers.
    assertEqual(c.activeJobCount({ now: BASE, pidAlive: alive }), 3,
      'only live running jobs (live-set pid + unknown shape with live lease) count as active')
    assertEqual(c.queuedJobCount(), 1)

    const recovered = c.recoverInflightJobs({ now: BASE, pidAlive: alive })
    assertEqual(recovered, 6, 'dead pids (2 formats), expired leases and the exhausted job are recovered')

    const expectQueued = ['j_worker_dead', 'j_runner_dead', 'j_unknown_expired', 'j_live_expired', 'j_dead_expired']
    for (const id of expectQueued) {
      const job = c.getJob(id)
      assertEqual(job.status, 'queued', `${id} should be requeued`)
      assertEqual(job.workerId, null)
      assertEqual(job.leaseUntil, null)
    }
    for (const id of ['j_live_worker', 'j_live_runner', 'j_unknown_live_lease']) {
      const job = c.getJob(id)
      assertEqual(job.status, 'running', `${id} has a live holder/lease and must not be stolen`)
      assertEqual(job.workerId !== null, true)
    }
    assertEqual(c.getJob('j_queued').status, 'queued', 'queued jobs stay queued')
    const exhausted = c.getJob('j_exhausted')
    assertEqual(exhausted.status, 'failed')
    assertEqual(exhausted.workerId, null)
    assertEqual(exhausted.leaseUntil, null)

    // Default pidAlive against a genuinely dead pid (no injected predicate):
    // recovered even though the lease is far in the future.
    const deadPid = await findDeadPid()
    seedJob('j_real_dead', { status: 'running', workerId: `dream-runner:${deadPid}:real`, leaseUntil: far })
    const realRecovered = c.recoverInflightJobs({ now: BASE })
    assertEqual(realRecovered, 1, 'real dead pid must be recovered with the default pid checker')
    assertEqual(c.getJob('j_real_dead').status, 'queued')
    assertEqual(c.getJob('j_live_worker').status, 'running')
    assertEqual(c.getJob('j_live_runner').status, 'running')
  } finally {
    await ctx.dispose()
  }
})

/* ======================================================================== */
/* crash recovery through the real scheduler + runner                       */
/* ======================================================================== */

test('C4 crash recovery: tick recovers a dead-pid running job with an unexpired lease and completes it in one tick (both worker formats)', async () => {
  const deadPid = await findDeadPid()
  for (const format of ['worker', 'runner']) {
    const clock = { t: BASE }
    const ctx = await tempRepo(AUTO_CONFIG, clock)
    try {
      await addDetail(ctx.repo, clock, 'User decided to use SQLite for the v3 control plane.')
      const c = ctx.repo.coordination
      const jobId = `dream_integrate_crash_${format}_0001`
      const workerId = format === 'worker'
        ? `worker_${deadPid}`
        : `dream-runner:${deadPid}:deadbeef1234`
      c.insertJob({
        id: jobId, kind: 'dream', stage: 'integrate', status: 'queued', baseRevision: 1,
        payload: { trigger: 'idle', stages: ['integrate'] }, maxAttempts: 3, now: BASE - 5000,
      })
      // The lease is NOT expired: only dead-pid detection can release it.
      c.updateJob(jobId, {
        status: 'running', workerId, leaseUntil: BASE + 11 * 60_000,
        attempts: 1, updatedAt: BASE - 5000,
      })
      assertEqual(c.getJob(jobId).status, 'running')

      const { client, calls } = makeClient(ctx.repo)
      const { scheduler, cycles } = makeScheduler(ctx, client)
      await scheduler.noteActivity({ at: BASE, kind: 'user', sessionId: 'sess-a' })

      clock.t = BASE + 600_000
      const r = await scheduler.tick(clock.t)
      assertEqual(r.ran, true, `${format}: expected crash-recovered job to run, got ${JSON.stringify(r.reason)} ${r.error ?? ''}`)
      assertEqual(r.reason, 'completed')
      assertEqual(cycles.length, 1)
      assertEqual(calls.length, 1, 'one integrate call, no extra model work')
      assertEqual(r.result.stages.length, 1)
      assertEqual(r.result.stages[0].stage, 'integrate')
      assertEqual(r.result.stages[0].dreamId, jobId, 'the recovered queued job id is reused as the stage dreamId')
      assertEqual(r.result.stages[0].status, 'applied')

      const job = c.getJob(jobId)
      assertEqual(job.status, 'applied')
      assertEqual(job.attempts, 2, 'claiming the recovered row increments attempts exactly once')
      assertEqual(job.workerId, null)
      assertEqual(job.leaseUntil, null)
      assertEqual(c.listJobs({ limit: 20 }).length, 1, 'no duplicate job was created for the same work')
      assertEqual(c.activeJobCount(), 0)
      assertEqual(c.queuedJobCount(), 0)
      const artifact = await readDreamArtifacts(ctx.root, jobId)
      assertEqual(artifact.job.status, 'applied')
      assertEqual(inspectDreamLock(ctx.root, { now: clock.t }).held, false)

      // Repeated ticks: no duplicate job, no extra cycle/model call, and the
      // recovered queued row never leaves the gate stuck on active-jobs.
      clock.t = BASE + 600_001
      const r2 = await scheduler.tick(clock.t)
      assertEqual(r2.ran, false)
      assertEqual(r2.reason, 'cooldown')
      clock.t = BASE + 600_000 + HOUR + 1
      const r3 = await scheduler.tick(clock.t)
      assertEqual(r3.ran, false)
      assertEqual(r3.reason, 'idle-period-used', 'ordinary elapsed time after the crash does not re-arm the idle period')
      assertEqual(cycles.length, 1)
      assertEqual(calls.length, 1)
      assertEqual(c.listJobs({ limit: 20 }).length, 1, 'repeated ticks never create duplicate jobs')
    } finally {
      await ctx.dispose()
    }
  }
})

test('C4 scheduler: a live running job still blocks; a queued job is claimed and executed instead of duplicated', async () => {
  // --- Live running job (live pid + live lease) blocks the auto gate ---
  const clock = { t: BASE }
  const ctx = await tempRepo(AUTO_CONFIG, clock)
  try {
    await addDetail(ctx.repo, clock, 'User decided to use SQLite for the v3 control plane.')
    const c = ctx.repo.coordination
    const liveId = 'dream_integrate_live_0001'
    c.insertJob({ id: liveId, kind: 'dream', stage: 'integrate', status: 'queued', baseRevision: 1, payload: { trigger: 'idle', stages: ['integrate'] }, now: BASE - 5000 })
    c.updateJob(liveId, {
      status: 'running', workerId: `dream-runner:${process.pid}:live-worker`,
      leaseUntil: BASE + 24 * HOUR, attempts: 1, updatedAt: BASE - 5000,
    })
    const { client, calls } = makeClient(ctx.repo)
    const { scheduler, cycles } = makeScheduler(ctx, client)
    await scheduler.noteActivity({ at: BASE, kind: 'user', sessionId: 'sess-a' })
    clock.t = BASE + 600_000
    const blocked = await scheduler.tick(clock.t)
    assertEqual(blocked.ran, false)
    assertEqual(blocked.reason, 'active-jobs')
    assertEqual(cycles.length, 0)
    assertEqual(calls.length, 0)
    assertEqual(c.getJob(liveId).status, 'running', 'the live worker job is left untouched')
    assertEqual(c.activeJobCount({ now: clock.t }), 1)
  } finally {
    await ctx.dispose()
  }

  // --- Queued job is pending work: tick runs and claims that exact row ---
  const clock2 = { t: BASE }
  const ctx2 = await tempRepo(AUTO_CONFIG, clock2)
  try {
    await addDetail(ctx2.repo, clock2, 'User decided to use SQLite for the v3 control plane.')
    const queued = await enqueueJob(ctx2.repo, {
      stage: 'integrate', trigger: 'idle', payload: { stages: ['integrate'] }, now: BASE - 5000,
    })
    assertEqual(queued.status, 'queued')
    assertEqual(ctx2.repo.coordination.activeJobCount(), 0)
    assertEqual(ctx2.repo.coordination.queuedJobCount(), 1)
    const { client, calls } = makeClient(ctx2.repo)
    const { scheduler, cycles } = makeScheduler(ctx2, client)
    await scheduler.noteActivity({ at: BASE, kind: 'user', sessionId: 'sess-a' })
    clock2.t = BASE + 600_000
    const r = await scheduler.tick(clock2.t)
    assertEqual(r.ran, true, `a queued job must not block the auto gate, got ${JSON.stringify(r.reason)}`)
    assertEqual(r.reason, 'completed')
    assertEqual(cycles.length, 1)
    assertEqual(r.result.stages[0].dreamId, queued.id, 'runCycle claims the existing queued job')
    assertEqual(calls.length, 1)
    const job = ctx2.repo.coordination.getJob(queued.id)
    assertEqual(job.status, 'applied')
    assertEqual(job.attempts, 1)
    assertEqual(ctx2.repo.coordination.listJobs({ limit: 20 }).length, 1, 'no duplicate job row is created')
  } finally {
    await ctx2.dispose()
  }
})

test('C4 manual run: triggerManual claims an existing queued job instead of creating a duplicate', async () => {
  const clock = { t: BASE }
  const ctx = await tempRepo(AUTO_CONFIG, clock)
  try {
    await addDetail(ctx.repo, clock, 'User decided to use SQLite for the v3 control plane.')
    const queued = await enqueueJob(ctx.repo, {
      stage: 'integrate', trigger: 'manual', payload: { stages: ['integrate'] }, now: BASE - 5000,
    })
    const { client, calls } = makeClient(ctx.repo)
    const { scheduler } = makeScheduler(ctx, client)
    clock.t = BASE + 10_000
    const r = await scheduler.triggerManual({ stages: null })
    assertEqual(r.ok, true, JSON.stringify(r))
    assertEqual(r.status, 'completed')
    assertEqual(r.stages.length, 1)
    assertEqual(r.stages[0].dreamId, queued.id, 'manual run reuses the queued job id')
    assertEqual(calls.length, 1)
    const jobs = ctx.repo.coordination.listJobs({ limit: 20 })
    assertEqual(jobs.length, 1, 'manual run must not create a second job beside the queued one')
    assertEqual(jobs[0].id, queued.id)
    assertEqual(jobs[0].status, 'applied')
    assertEqual(jobs[0].attempts, 1)
    assertEqual(ctx.repo.coordination.activeJobCount(), 0)
  } finally {
    await ctx.dispose()
  }
})

/* ======================================================================== */
/* lease renewal / heartbeat / lost-lock safety                             */
/* ======================================================================== */

test('C4 lease heartbeat: a stage longer than the TTL renews lock + job lease and is not stolen as stale', async () => {
  const clock = { t: BASE }
  const ctx = await tempRepo({ memoryModelProvider: 'test-provider', memoryModelName: 'test-model', autoMode: 'balanced' }, clock)
  try {
    await addDetail(ctx.repo, clock, 'User decided to use SQLite for the v3 control plane.')
    const LEASE_TTL = 10 * 60_000
    const HEARTBEAT = 60_000
    const intervals = []
    const cleared = []
    const timerApi = {
      setInterval: (fn, ms) => {
        const handle = { fn, ms, cleared: false }
        intervals.push(handle)
        return handle
      },
      clearInterval: (handle) => {
        if (handle !== null && typeof handle === 'object') handle.cleared = true
        cleared.push(handle)
      },
    }
    const observed = {}
    const { client } = makeClient(ctx.repo, {
      complete: async (options) => {
        if (options.stage !== 'integrate') return undefined
        assertEqual(intervals.length, 1, 'runner must register exactly one heartbeat for the running stage')
        assertEqual(intervals[0].ms, HEARTBEAT)
        const runningBefore = ctx.repo.coordination.listJobs({ status: 'running', kind: 'dream', limit: 10 })
        assertEqual(runningBefore.length, 1)
        observed.initialLeaseUntil = runningBefore[0].leaseUntil
        assertEqual(observed.initialLeaseUntil, BASE + LEASE_TTL, 'initial job lease uses the configured TTL')

        // Simulate an 11-minute stage (beyond the 10-minute TTL) driven by the
        // registered heartbeat, as a real interval would during a long call.
        clock.t = BASE + 11 * 60_000
        for (const handle of intervals) handle.fn()
        clock.t += 60_000
        for (const handle of intervals) handle.fn()

        const running = ctx.repo.coordination.listJobs({ status: 'running', kind: 'dream', limit: 10 })
        assertEqual(running.length, 1)
        observed.jobLeaseUntil = running[0].leaseUntil
        observed.workerId = running[0].workerId
        assert(observed.jobLeaseUntil > clock.t, 'heartbeat must extend the job lease past its initial TTL')
        assertEqual(running[0].workerId, observed.workerId)
        const lock = inspectDreamLock(ctx.root, { now: clock.t })
        assertEqual(lock.held, true, 'lock must still be held after a >TTL stage')
        assert(lock.owner.expiresAt > clock.t, 'heartbeat must extend the dream lock too')

        // A concurrent recovery at the later time must not see the live stage
        // as stale: live pid + renewed lease => zero recovered.
        const recovered = ctx.repo.coordination.recoverInflightJobs({ now: clock.t, pidAlive: () => true })
        assertEqual(recovered, 0)
        assertEqual(ctx.repo.coordination.getJob(running[0].id).status, 'running')

        // Let the normal handler build the patch from the current store.
        return undefined
      },
    })
    const result = await runDreamCycle({
      repo: ctx.repo,
      config: ctx.config,
      client,
      stages: ['integrate'],
      now: () => clock.t,
      leaseTtlMs: LEASE_TTL,
      heartbeatMs: HEARTBEAT,
      timerApi,
    })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.status, 'completed')
    assertEqual(result.stages.length, 1)
    assertEqual(result.stages[0].status, 'applied')
    assert(observed.jobLeaseUntil > BASE + LEASE_TTL, 'job lease was renewed beyond the initial TTL during the long stage')
    assert(observed.jobLeaseUntil > observed.initialLeaseUntil + LEASE_TTL)

    const jobId = result.stages[0].dreamId
    const job = ctx.repo.coordination.getJob(jobId)
    assertEqual(job.status, 'applied')
    assertEqual(job.workerId, null)
    assertEqual(job.leaseUntil, null)
    assertEqual(intervals.length, 1, 'only the integrate stage ran')
    assertEqual(intervals[0].cleared, true, 'heartbeat is cleared when the stage finishes')
    assert(cleared.length >= 1)
    assertEqual(ctx.repo.coordination.listJobs({ limit: 10 }).length, 1)
    assertEqual(inspectDreamLock(ctx.root, { now: clock.t }).held, false, 'lock is released after the cycle')
  } finally {
    await ctx.dispose()
  }
})

test('C4 lock safety: losing the dream lock aborts without committing or publishing', async () => {
  const clock = { t: BASE }
  const ctx = await tempRepo({ memoryModelProvider: 'test-provider', memoryModelName: 'test-model', autoMode: 'balanced' }, clock)
  try {
    await addDetail(ctx.repo, clock, 'User decided to use SQLite for the v3 control plane.')
    let intruder = null
    const { client, calls } = makeClient(ctx.repo, {
      complete: async (options) => {
        if (options.stage !== 'integrate') return undefined
        const lock = inspectDreamLock(ctx.root, { now: clock.t })
        assert(lock.held === true && lock.owner !== undefined, 'runner should hold the lock during the model call')
        // Another process steals the lock while our model call is in flight.
        releaseDreamLock({ root: ctx.root, holder: lock.owner.holder })
        clock.t = BASE + 60_000
        const stolen = acquireDreamLock({ root: ctx.root, holder: 'intruder-worker', ttlMs: 10 * 60_000, now: clock.t })
        assertEqual(stolen.acquired, true)
        intruder = 'intruder-worker'
        return undefined
      },
    })
    const result = await runDreamCycle({
      repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => clock.t,
    })
    assertEqual(result.ok, false)
    assertEqual(result.status, 'error')
    assertEqual(result.error, 'dream-lock-lost')
    assertEqual(calls.length, 1)

    // No store commit, no review, no patch/validation artifact published.
    const current = await ctx.repo.readCurrent()
    assertEqual(current.revision, 1, 'a lost-lock stage must not commit')
    const jobs = ctx.repo.coordination.listJobs({ limit: 10 })
    assertEqual(jobs.length, 1)
    assertEqual(jobs[0].status, 'failed')
    assertEqual(jobs[0].error, 'dream-lock-lost')
    assertEqual(jobs[0].workerId, null)
    assertEqual(jobs[0].leaseUntil, null)
    const artifacts = await readDreamArtifacts(ctx.root, jobs[0].id)
    assert(artifacts !== null)
    assertEqual(artifacts.patch, null, 'no model patch is published after losing the lock')
    assertEqual(artifacts.review, null, 'no review is published after losing the lock')
    assertEqual(artifacts.validation, null)
    assertEqual(inspectDreamLock(ctx.root, { now: clock.t }).owner.holder, 'intruder-worker', 'the new lock owner is not disturbed')
  } finally {
    // Best-effort cleanup of the simulated intruder lock before removing the dir.
    try { releaseDreamLock({ root: ctx.root, holder: intruder ?? 'intruder-worker' }) } catch { /* ignore */ }
    await ctx.dispose()
  }
})

test('C4 lease safety: losing the job lease aborts without clobbering the new owner or publishing', async () => {
  const clock = { t: BASE }
  const ctx = await tempRepo({ memoryModelProvider: 'test-provider', memoryModelName: 'test-model', autoMode: 'balanced' }, clock)
  try {
    await addDetail(ctx.repo, clock, 'User decided to use SQLite for the v3 control plane.')
    let stolenJobId = null
    const { client } = makeClient(ctx.repo, {
      complete: async (options) => {
        if (options.stage !== 'integrate') return undefined
        const running = ctx.repo.coordination.listJobs({ status: 'running', kind: 'dream', limit: 10 })
        assertEqual(running.length, 1)
        stolenJobId = running[0].id
        // Simulate another worker taking over the job row (lease/worker moved).
        ctx.repo.coordination.updateJob(stolenJobId, {
          workerId: 'worker_424242', leaseUntil: clock.t + 10 * 60_000, updatedAt: clock.t,
        })
        clock.t = BASE + 60_000
        return undefined
      },
    })
    const result = await runDreamCycle({
      repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => clock.t,
    })
    assertEqual(result.ok, false)
    assertEqual(result.status, 'error')
    assertEqual(result.error, 'dream-lock-lost')
    const current = await ctx.repo.readCurrent()
    assertEqual(current.revision, 1, 'a stage that lost its job lease must not commit')
    const job = ctx.repo.coordination.getJob(stolenJobId)
    assertEqual(job.status, 'running', 'the new owner row is not clobbered to failed')
    assertEqual(job.workerId, 'worker_424242')
    assertEqual(job.leaseUntil, BASE + 10 * 60_000, 'the new owner lease is untouched')
    const artifacts = await readDreamArtifacts(ctx.root, stolenJobId)
    assertEqual(artifacts.patch, null)
    assertEqual(artifacts.review, null)
    assertEqual(inspectDreamLock(ctx.root, { now: clock.t }).held, false)
  } finally {
    await ctx.dispose()
  }
})

/* ======================================================================== */
/* re-arm: only new captured L1 / explicit feedback                         */
/* ======================================================================== */

test('C4 re-arm: ordinary activity only delays idle; leftover old material and elapsed time do not reopen a used idle period; a new captured L1 does', async () => {
  const clock = { t: BASE }
  const ctx = await tempRepo({ ...AUTO_CONFIG, batchSize: 1 }, clock)
  try {
    // Two L1 details, batchSize=1: the first cycle processes only one of them,
    // so old (already-seen) pending material remains after the cycle.
    await seedDetails(ctx.repo, clock, [
      'User decided to use SQLite for the v3 control plane.',
      'User prefers pnpm over npm for plugin dependencies.',
    ])
    const { client, calls } = makeClient(ctx.repo)
    const { scheduler, cycles } = makeScheduler(ctx, client)
    await scheduler.noteActivity({ at: BASE, kind: 'user', sessionId: 'sess-a' })

    // First idle cycle runs at +10min, exactly like production auto dream.
    clock.t = BASE + 600_000
    let r = await scheduler.tick(clock.t)
    assertEqual(r.ran, true, `first idle cycle should run: ${JSON.stringify(r.reason)} ${r.error ?? ''}`)
    assertEqual(r.reason, 'completed')
    const callsAfterFirst = calls.length
    const cursorAfterFirst = ctx.repo.coordination.getDreamCursor()
    assertEqual(cursorAfterFirst.processedDetailIds.length, 1, 'batchSize=1 processes only the first detail')
    let store = (await ctx.repo.readCurrent()).store
    assertEqual(store.details.length, 2)
    assertEqual(store.keys.length, 1)

    // Ordinary user activity after the cycle. It resets the idle clock but does
    // NOT re-arm: after cooldown, the still-pending second detail is old
    // material, so the used idle period stays used.
    await scheduler.noteActivity({ at: BASE + 700_000, kind: 'user', sessionId: 'sess-a' })
    clock.t = BASE + 1_300_000
    r = await scheduler.tick(clock.t)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'cooldown')
    clock.t = BASE + 600_000 + HOUR // cooldown elapsed, ordinary activity long idle
    r = await scheduler.tick(clock.t)
    assertEqual(r.ran, false, 'ordinary activity must not re-open an already-used idle period')
    assertEqual(r.reason, 'idle-period-used')
    assertEqual(cycles.length, 1)
    assertEqual(calls.length, callsAfterFirst)
    const statusAfterOrdinary = await scheduler.status(clock.t)
    assertEqual(statusAfterOrdinary.freshIdleSignal, false)
    assertEqual(statusAfterOrdinary.freshDetailIds.length, 0)
    assertEqual(statusAfterOrdinary.unprocessedDetails, 1, 'old leftover L1 is pending but not fresh')

    // A NEW captured L1 re-arms. Cooldown still delays it until it elapses.
    const fresh = await addDetail(ctx.repo, clock, 'User now prefers SQLite for the search index too.', 'sess-b', clock.t + 1000)
    clock.t = BASE + 600_000 + HOUR + 1000
    r = await scheduler.tick(clock.t)
    assertEqual(r.ran, true, `a new captured L1 must re-arm after cooldown, got ${JSON.stringify(r.reason)} ${r.error ?? ''}`)
    assertEqual(r.reason, 'completed')
    const callsAfterSecond = calls.length
    assert(callsAfterSecond > callsAfterFirst)
    store = (await ctx.repo.readCurrent()).store
    const freshRecord = store.details.find((detail) => detail.id === fresh.id)
    assert(freshRecord !== undefined)

    // After the second cycle the fresh capture is consumed: repeated ticks do
    // not loop even though one L1 (the new capture) may remain pending.
    clock.t = BASE + 600_000 + HOUR + 1001
    r = await scheduler.tick(clock.t)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'cooldown')
    clock.t = BASE + 600_000 + HOUR + 1000 + HOUR + 1
    r = await scheduler.tick(clock.t)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'idle-period-used')
    assertEqual(cycles.length, 2)
    assertEqual(calls.length, callsAfterSecond)
  } finally {
    await ctx.dispose()
  }
})

test('C4 re-arm: an explicit feedback L1 re-arms after the idle period was used and cooldown elapsed', async () => {
  const clock = { t: BASE }
  const ctx = await tempRepo(AUTO_CONFIG, clock)
  try {
    await seedDetails(ctx.repo, clock, [
      'User decided to use SQLite for the v3 control plane.',
      'User prefers pnpm over npm for plugin dependencies.',
    ])
    const { client, calls } = makeClient(ctx.repo)
    const { scheduler, cycles } = makeScheduler(ctx, client)
    await scheduler.noteActivity({ at: BASE, kind: 'user', sessionId: 'sess-a' })

    // First auto cycle processes all L1: material becomes empty.
    clock.t = BASE + 600_000
    let r = await scheduler.tick(clock.t)
    assertEqual(r.ran, true, `first cycle should run: ${JSON.stringify(r.reason)} ${r.error ?? ''}`)
    assertEqual(r.reason, 'completed')
    const callsAfterFirst = calls.length
    const current = await ctx.repo.readCurrent()
    const key = current.store.keys.find((item) => item.status === 'active')
    assert(key !== undefined, 'expected an active key after the integrate stage')
    assertEqual(ctx.repo.coordination.getDreamCursor().processedDetailIds.length, 2)
    let material = (await scheduler.status(BASE + 600_000 + HOUR)).freshIdleSignal
    assertEqual(material, false, 'no new L1 -> no re-arm')

    // Explicit user feedback writes a feedback L1 (already after cooldown).
    clock.t = BASE + 600_000 + HOUR + 1000
    const fb = await feedback(ctx.repo, {
      objectId: key.id, result: 'useful', note: 'still correct', sessionId: 'sess-a', now: clock.t,
    })
    assertEqual(fb.ok, true, JSON.stringify(fb))
    assertEqual(typeof fb.detailId, 'string')

    // Feedback is a re-arm signal: the next idle tick after cooldown runs again.
    r = await scheduler.tick(clock.t)
    assertEqual(r.ran, true, `explicit feedback must re-arm, got ${JSON.stringify(r.reason)} ${r.error ?? ''}`)
    assertEqual(r.reason, 'completed')
    assert(calls.length > callsAfterFirst, 'feedback re-arm triggered a new model cycle')
    const stages = Object.fromEntries(r.result.stages.map((stage) => [stage.stage, stage.status]))
    assertEqual(stages.integrate, 'applied', 'the feedback L1 is picked up by integrate')
    const cursor = ctx.repo.coordination.getDreamCursor()
    assert(cursor.processedDetailIds.includes(fb.detailId), 'the feedback L1 is processed by the new cycle')
    assertEqual(cycles.length, 2)

    // And no feedback / capture afterwards -> no self-perpetuating loop.
    const callsAfterSecond = calls.length
    clock.t += HOUR + 1000
    r = await scheduler.tick(clock.t)
    assertEqual(r.ran, false)
    assertEqual(r.reason === 'no-new-input' || r.reason === 'idle-period-used', true, `unexpected reason ${r.reason}`)
    assertEqual(calls.length, callsAfterSecond)
    assertEqual(cycles.length, 2)
  } finally {
    await ctx.dispose()
  }
})
