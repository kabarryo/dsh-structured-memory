/**
 * v3 dream runner tests: queue/artifacts/lock/scheduler (queue.js) and the
 * cycle/accept/reject/rollback runner (runner.js). Fake LLM client only; temp
 * dirs only; simulated clocks (no real waiting except a short cross-process
 * lock handshake).
 */
import { test, assert, assertEqual } from './lib/harness.mjs'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import { startOfLocalDay } from '../src/util.js'
import {
  DreamScheduler, newDreamId, dreamDirOf, writeDreamArtifacts, readDreamArtifacts,
  writeReview, listPendingReviews, acquireDreamLock, renewDreamLock, releaseDreamLock,
  inspectDreamLock, enqueueJob, selectStageInputs, pendingDreamMaterial,
} from '../src/dream/queue.js'

const QUEUE_URL = new URL('../src/dream/queue.js', import.meta.url).href

/* ------------------------------ helpers -------------------------------- */

async function tempRepo(overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-dream-'))
  const config = normalizeConfig({ memoryDir: dir, v3Root: join(dir, 'v3'), ...overrides })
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

function iso(ms) {
  return new Date(ms).toISOString()
}

/** Append one valid primary L1 detail (user quote) through the real commit path. */
async function addDetail(repo, { content, sessionId = 's1', actor = 'user', seq = 1, now = Date.now(), kind = 'decision' } = {}) {
  const { makeDetail } = await import('../src/schema/layers.js')
  const detail = makeDetail({
    title: content.slice(0, 60),
    kind,
    content,
    quote: content,
    evidenceGrade: 'primary',
    source: { actor, sessionId, at: iso(now), seq },
  }, { revision: 1, now })
  const current = await repo.currentRevision()
  const result = await repo.commit((draft) => { draft.details.push(detail) }, {
    baseRevision: current,
    reason: 'test:add-detail',
    createdBy: 'operator',
    now,
  })
  return { detail, revision: result.revision }
}

function fakeScheduler(repo, config, clock, { runCycleImpl, ...rest } = {}) {
  const calls = []
  const runCycle = async (args) => {
    calls.push(args)
    if (runCycleImpl !== undefined) return runCycleImpl(args)
    return {
      ok: true,
      status: 'completed',
      trigger: args.trigger,
      stages: [],
      appliedRevisions: [],
      pending: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    }
  }
  const scheduler = new DreamScheduler({ repo, config, runCycle, now: () => clock.t, timers: false, ...rest })
  return { scheduler, calls }
}

/* ------------------------------ artifacts ------------------------------ */

test('dream artifacts: round-trip, pending review listing, invalid ids, missing dirs', async () => {
  const ctx = await tempRepo()
  try {
    const now = 1_700_000_000_000
    const id = newDreamId({ kind: 'dream', stage: 'integrate', now })
    assert(/^dream_integrate_/.test(id), `unexpected dream id ${id}`)
    assertEqual(dreamDirOf(ctx.root, id), join(ctx.root, 'dreams', id))
    let threw = false
    try { dreamDirOf(ctx.root, '../escape') } catch { threw = true }
    assert(threw, 'path traversal dream id must be rejected')
    assertEqual(await readDreamArtifacts(ctx.root, 'dream_missing_000'), null)

    const review = {
      dreamId: id, stage: 'integrate', status: 'pending', baseRevision: 3,
      createdAt: now, updatedAt: now, summary: 'two keys proposed',
      ops: [
        { index: 0, op: 'create_key', kind: 'create_key', decision: 'review', reasons: ['conservative-step-confirmation'] },
        { index: 1, op: 'flag_review', kind: 'flag_review', decision: 'review', reasons: ['low-confidence'] },
      ],
      pendingOpIndexes: [0, 1], acceptedOpIndexes: [], rejectedOpIndexes: [],
    }
    const dir = await writeDreamArtifacts({
      root: ctx.root,
      id,
      job: { id, stage: 'integrate', status: 'awaiting_review', baseRevision: 2 },
      base: { baseRevision: 2, newDetailIds: ['d_1'] },
      patch: { schema: 'dsm.dream.patch/1', stage: 'integrate', baseRevision: 2, ops: [] },
      validation: { ok: true, errors: [], warnings: [], ops: review.ops },
      review,
    })
    assertEqual(dir, dreamDirOf(ctx.root, id))
    for (const file of ['job.json', 'base.json', 'patch.json', 'validation.json', 'review.json']) {
      assert(existsSync(join(dir, file)), `missing artifact ${file}`)
    }
    const read = await readDreamArtifacts(ctx.root, id)
    assertEqual(read.job.id, id)
    assertEqual(read.base.baseRevision, 2)
    assertEqual(read.review.status, 'pending')
    assertEqual(read.validation.ok, true)

    let pending = listPendingReviews(ctx.root)
    assertEqual(pending.length, 1)
    assertEqual(pending[0].id, id)
    assertEqual(pending[0].stage, 'integrate')
    assertEqual(pending[0].baseRevision, 3)
    assertEqual(pending[0].summary, 'two keys proposed')
    assertEqual(pending[0].ops.map((op) => op.index), [0, 1])
    assertEqual(pending[0].validation.ok, true)
    assertEqual(pending[0].review.status, 'pending')

    await writeReview(ctx.root, id, { ...review, status: 'accepted', pendingOpIndexes: [] })
    pending = listPendingReviews(ctx.root)
    assertEqual(pending.length, 0)
    assertEqual((await readDreamArtifacts(ctx.root, id)).review.status, 'accepted')
  } finally {
    await ctx.dispose()
  }
})

/* -------------------------------- lock --------------------------------- */

test('dream lock: exclusive acquire, renew, expiry/dead-pid stale detection, release', async () => {
  const ctx = await tempRepo()
  try {
    const now = 2_000_000
    const a = acquireDreamLock({ root: ctx.root, holder: 'A', ttlMs: 1000, now })
    assertEqual(a.acquired, true)
    assertEqual(a.owner.holder, 'A')
    assertEqual(a.path, join(ctx.root, 'locks', 'dream.lock'))
    assert(existsSync(join(a.path, 'owner.json')))

    const b = acquireDreamLock({ root: ctx.root, holder: 'B', ttlMs: 1000, now: now + 10 })
    assertEqual(b.acquired, false)
    assertEqual(b.owner.holder, 'A')

    assertEqual(renewDreamLock({ root: ctx.root, holder: 'B', ttlMs: 1000, now: now + 100 }), false)
    assertEqual(renewDreamLock({ root: ctx.root, holder: 'A', ttlMs: 1000, now: now + 500 }), true)
    assertEqual(inspectDreamLock(ctx.root, { now: now + 1000 }).held, true)
    assertEqual(inspectDreamLock(ctx.root, { now: now + 1500 }).held, false)
    assertEqual(inspectDreamLock(ctx.root, { now: now + 1500 }).stale, true)

    // expired lease can be stolen at now+1500 (renewed expiresAt = 1500)
    const c = acquireDreamLock({ root: ctx.root, holder: 'C', ttlMs: 5000, now: now + 1500 })
    assertEqual(c.acquired, true)
    assertEqual(c.owner.holder, 'C')
    releaseDreamLock({ root: ctx.root, holder: 'A' })
    assertEqual(inspectDreamLock(ctx.root, { now: now + 1500 }).held, true, 'non-owner release must be a no-op')
    releaseDreamLock({ root: ctx.root, holder: 'C' })
    assertEqual(inspectDreamLock(ctx.root, { now: now + 1500 }).held, false)
    assert(!existsSync(a.path))

    // a dead pid makes a non-expired owner stale
    const d = acquireDreamLock({ root: ctx.root, holder: 'D', ttlMs: 100_000, now: now + 2000 })
    assertEqual(d.acquired, true)
    const ownerFile = join(a.path, 'owner.json')
    const owner = JSON.parse(await readFile(ownerFile, 'utf8'))
    await writeFile(ownerFile, JSON.stringify({ ...owner, pid: 999_999, expiresAt: now + 1_000_000 }))
    assertEqual(inspectDreamLock(ctx.root, { now: now + 2001 }).held, false)
    const e = acquireDreamLock({ root: ctx.root, holder: 'E', ttlMs: 1000, now: now + 2002 })
    assertEqual(e.acquired, true)
    assertEqual(e.owner.holder, 'E')
    releaseDreamLock({ root: ctx.root, holder: 'E' })
  } finally {
    await ctx.dispose()
  }
})

test('dream lock: cross-process exclusion (child holds lock, parent gets busy)', async () => {
  const ctx = await tempRepo()
  let child
  try {
    const script = [
      `import { acquireDreamLock, releaseDreamLock } from ${JSON.stringify(QUEUE_URL)}`,
      `const root = ${JSON.stringify(ctx.root)}`,
      `const r = acquireDreamLock({ root, holder: 'child', ttlMs: 5000 })`,
      `console.log('ACQUIRED:' + r.acquired)`,
      `await new Promise((resolve) => setTimeout(resolve, 900))`,
      `releaseDreamLock({ root, holder: 'child' })`,
    ].join('\n')
    child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)))

    // Wait for the child's ACQUIRED line (printed right after the lock dir is
    // created) rather than only for the file: this avoids racing stdout
    // flushing against the parent's assertions under load.
    const deadline = Date.now() + 4000
    while (!stdout.includes('ACQUIRED:') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    assert(stdout.includes('ACQUIRED:true'), `child did not acquire lock: stdout=${stdout} stderr=${stderr}`)
    const lock = inspectDreamLock(ctx.root)
    assertEqual(lock.held, true)
    assertEqual(lock.owner.holder, 'child')
    const mine = acquireDreamLock({ root: ctx.root, holder: 'parent', ttlMs: 1000 })
    assertEqual(mine.acquired, false)
    assertEqual(mine.owner.holder, 'child')

    const code = await exited
    assertEqual(code, 0, `child exited ${code}: ${stderr}`)
    const after = acquireDreamLock({ root: ctx.root, holder: 'parent', ttlMs: 1000 })
    assertEqual(after.acquired, true)
    releaseDreamLock({ root: ctx.root, holder: 'parent' })
  } finally {
    if (child !== undefined && child.exitCode === null) child.kill()
    await ctx.dispose()
  }
})

/* ----------------------------- enqueue/artifacts ----------------------- */

test('enqueueJob: queued coordination row + initial job.json', async () => {
  const ctx = await tempRepo()
  try {
    const now = 1_700_000_000_000
    const job = await enqueueJob(ctx.repo, {
      kind: 'dream', stage: 'integrate', trigger: 'manual',
      payload: { stages: ['integrate'] }, maxAttempts: 2, now,
    })
    assert(/^dream_integrate_/.test(job.id), `unexpected job id ${job.id}`)
    assertEqual(job.status, 'queued')
    assertEqual(job.stage, 'integrate')
    assertEqual(job.baseRevision, 0)
    assertEqual(job.payload.trigger, 'manual')
    assertEqual(job.payload.stages, ['integrate'])
    assertEqual(job.maxAttempts, 2)
    // A queued job is pending work, not a live running blocker.
    assertEqual(ctx.repo.coordination.activeJobCount(), 0)
    assertEqual(ctx.repo.coordination.queuedJobCount(), 1)
    const stored = ctx.repo.coordination.getJob(job.id)
    assertEqual(stored.id, job.id)

    const artifacts = await readDreamArtifacts(ctx.root, job.id)
    assert(artifacts !== null, 'enqueueJob should create the dream directory')
    assertEqual(artifacts.job.id, job.id)
    assertEqual(artifacts.job.status, 'queued')
    assertEqual(artifacts.job.trigger, 'manual')
    assertEqual(artifacts.job.baseRevision, 0)
  } finally {
    await ctx.dispose()
  }
})

/* ------------------------------- scheduler ----------------------------- */

test('scheduler: idle threshold, one cycle per idle period; ordinary activity only delays idle; new captured L1 re-arms', async () => {
  const ctx = await tempRepo({ idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4, autoDream: true })
  try {
    const base = 1_000_000_000_000
    const clock = { t: base }
    await addDetail(ctx.repo, { content: 'User decided to use SQLite for the v3 control plane.', sessionId: 's1', now: base })
    const { scheduler, calls } = fakeScheduler(ctx.repo, ctx.config, clock)

    await scheduler.noteActivity({ at: base, kind: 'turn', sessionId: 's1' })
    let r = await scheduler.tick(base + 599_999)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'not-idle')
    assertEqual(calls.length, 0)

    r = await scheduler.tick(base + 600_000)
    assertEqual(r.ran, true, `expected idle cycle to run, got ${JSON.stringify(r.reason)}`)
    assertEqual(r.reason, 'completed')
    assertEqual(calls.length, 1)
    assertEqual(calls[0].trigger, 'idle')
    assertEqual(calls[0].stages, null)

    r = await scheduler.tick(base + 600_001)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'idle-period-used')
    assertEqual(calls.length, 1)

    // Ordinary activity pushes the idle clock out again, but it does NOT
    // re-arm an idle period that already ran a cycle: once idle again the
    // scheduler still reports idle-period-used (A6 / ADR-003).
    await scheduler.noteActivity({ at: base + 700_000, kind: 'turn', sessionId: 's1' })
    r = await scheduler.tick(base + 1_299_999)
    assertEqual(r.reason, 'not-idle')
    r = await scheduler.tick(base + 1_300_000)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'idle-period-used')
    assertEqual(calls.length, 1)

    // A NEW captured L1 (a detail created after the previous cycle) is the
    // automatic re-arm signal. The fake cycle never advanced the cursor, so
    // old material alone still does not count as fresh.
    await addDetail(ctx.repo, { content: 'User now prefers SQLite for the search index too.', sessionId: 's1', now: base + 1_400_000 })
    await scheduler.noteActivity({ at: base + 1_400_000, kind: 'turn', sessionId: 's1' })
    r = await scheduler.tick(base + 1_999_999)
    assertEqual(r.reason, 'not-idle')
    r = await scheduler.tick(base + 2_000_000)
    assertEqual(r.ran, true)
    assertEqual(r.reason, 'completed')
    assertEqual(calls.length, 2)

    // status reflects the same gates honestly.
    const st = await scheduler.status(base + 2_000_001)
    assertEqual(st.reason, 'idle-period-used')
    assertEqual(st.idle, true)
    assertEqual(st.cyclesToday, 0)
    assertEqual(st.autoDream, true)
    assertEqual(st.unprocessedDetails, 2)
    assertEqual(st.freshIdleSignal, false)
    assertEqual(st.freshDetailIds.length, 0)
  } finally {
    await ctx.dispose()
  }
})

test('scheduler: local agent, shared lease, active job, lock and autoDream gates', async () => {
  const ctx = await tempRepo({ idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4, autoDream: true })
  try {
    const base = 2_000_000_000_000
    const clock = { t: base }
    await addDetail(ctx.repo, { content: 'User prefers pnpm workspaces for plugin development.', sessionId: 's2', now: base })
    const { scheduler, calls } = fakeScheduler(ctx.repo, ctx.config, clock)
    await scheduler.noteActivity({ at: base, kind: 'turn', sessionId: 's2' })

    // local running/inbox agent guards even when the idle threshold has passed
    await scheduler.noteAgentStatus({ agentId: 'a1', status: 'running' })
    let r = await scheduler.tick(base + 600_000)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'local-agents-active')
    assertEqual(calls.length, 0)
    await scheduler.noteAgentStatus({ agentId: 'a1', status: 'idle' })

    // shared lease from another process (coordination.db)
    const lease = ctx.repo.coordination.acquireLease({ holder: 'other-process', kind: 'agent', ttlMs: 24 * 3600_000, now: base })
    r = await scheduler.tick(base + 600_000)
    assertEqual(r.reason, 'active-leases')
    ctx.repo.coordination.releaseLease(lease.id)

    // A queued job is pending work, not a blocker: the gate stays ready and
    // does not report active-jobs (tick() would let runCycle claim it).
    const queued = await enqueueJob(ctx.repo, { stage: 'integrate', trigger: 'manual', now: base })
    let st = await scheduler.status(base + 600_000)
    assertEqual(st.reason, 'ready', 'a queued job must not block auto scheduling')
    assertEqual(st.activeJobs, 0)
    assertEqual(st.queuedJobs, 1)
    ctx.repo.coordination.updateJob(queued.id, { status: 'skipped', updatedAt: base })

    // Only a LIVE running job blocks the auto gate. (The fake runCycle below
    // does not claim jobs, so this row is marked skipped before continuing.)
    const running = await enqueueJob(ctx.repo, { stage: 'integrate', trigger: 'manual', now: base })
    ctx.repo.coordination.updateJob(running.id, {
      status: 'running', workerId: `dream-runner:${process.pid}:live-worker`,
      leaseUntil: base + 24 * 3600_000, attempts: 1, updatedAt: base,
    })
    r = await scheduler.tick(base + 600_000)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'active-jobs')
    assertEqual(calls.length, 0)
    ctx.repo.coordination.updateJob(running.id, { status: 'skipped', updatedAt: base })

    // dream lock held by another worker
    acquireDreamLock({ root: ctx.root, holder: 'other-worker', ttlMs: 24 * 3600_000, now: base })
    r = await scheduler.tick(base + 600_000)
    assertEqual(r.reason, 'locked')
    releaseDreamLock({ root: ctx.root, holder: 'other-worker' })

    // localAgents constructor option (function returning {id,status}) is honored too
    const ext = fakeScheduler(ctx.repo, ctx.config, clock, { localAgents: () => [{ id: 'ext-1', status: 'inbox' }] })
    r = await ext.scheduler.tick(base + 600_000)
    assertEqual(r.reason, 'local-agents-active')
    assertEqual(ext.calls.length, 0)

    // every guard cleared -> one idle cycle runs
    r = await scheduler.tick(base + 600_000)
    assertEqual(r.ran, true)
    assertEqual(r.reason, 'completed')
    assertEqual(calls.length, 1)

    // autoDream=false disables the timer path
    scheduler.config = { ...scheduler.config, autoDream: false }
    r = await scheduler.tick(base + 5_000_000)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'auto-disabled')
  } finally {
    await ctx.dispose()
  }
})

test('scheduler: cooldown + daily cap block auto; manual trigger bypasses them; daily cap counts local day', async () => {
  const dayStart = startOfLocalDay(Date.now())
  const base = dayStart + 12 * 3600_000 // local noon today
  const clock = { t: base }
  const ctx = await tempRepo({ idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 2, autoDream: true })
  try {
    await addDetail(ctx.repo, { content: 'User runs the dsh web build on port 3080.', sessionId: 's3', now: base })
    const { scheduler, calls } = fakeScheduler(ctx.repo, ctx.config, clock)
    await scheduler.noteActivity({ at: base, kind: 'turn', sessionId: 's3' })

    // a cycle that finished 5s before the tick is inside the 60m cooldown
    const cid = ctx.repo.coordination.recordCycle({ trigger: 'idle', startedAt: base + 590_000 })
    ctx.repo.coordination.finishCycle(cid, { finishedAt: base + 595_000, outcome: 'completed' })
    let r = await scheduler.tick(base + 600_000)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'cooldown')
    assertEqual(calls.length, 0)
  } finally {
    await ctx.dispose()
  }

  const ctx2 = await tempRepo({ idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 2, autoDream: true })
  try {
    await addDetail(ctx2.repo, { content: 'User prefers direct, concise Chinese replies.', sessionId: 's4', now: base })
    const { scheduler, calls } = fakeScheduler(ctx2.repo, ctx2.config, clock)
    await scheduler.noteActivity({ at: base, kind: 'turn', sessionId: 's4' })
    // two cycles earlier today (same local day, well before cooldown window)
    for (const offset of [-7_200_000, -7_100_000]) {
      const id = ctx2.repo.coordination.recordCycle({ trigger: 'idle', startedAt: base + offset })
      ctx2.repo.coordination.finishCycle(id, { finishedAt: base + offset + 1000, outcome: 'completed' })
    }
    assertEqual(ctx2.repo.coordination.countCyclesSince(startOfLocalDay(base + 600_000)), 2)
    let r = await scheduler.tick(base + 600_000)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'daily-cap')
    assertEqual(calls.length, 0)

    // manual trigger: no idle / cooldown / cap check, still calls runCycle with trigger manual
    r = await scheduler.triggerManual({ stages: ['integrate'] })
    assertEqual(r.ok, true)
    assertEqual(r.status, 'completed')
    assertEqual(calls.length, 1)
    assertEqual(calls[0].trigger, 'manual')
    assertEqual(calls[0].stages, ['integrate'])

    const st = await scheduler.status(base + 600_000)
    assertEqual(st.cyclesToday, 2)
    assertEqual(st.maxCyclesPerDay, 2)
    assertEqual(st.reason, 'daily-cap')
    assert(st.cooldownUntil < base + 600_000, 'morning cycles are outside the cooldown window')
  } finally {
    await ctx2.dispose()
  }
})

test('scheduler: timers are unref-able and stop() clears them; timers:false arms nothing', async () => {
  const ctx = await tempRepo({ idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4, autoDream: true })
  try {
    const runCycle = async () => ({ ok: true, status: 'completed' })
    const scheduler = new DreamScheduler({ repo: ctx.repo, config: ctx.config, runCycle, now: () => 1_000_000, timers: true })
    scheduler.start()
    assert(scheduler.pollTimer !== null, 'poll timer should be armed')
    assert(scheduler.debounceTimer !== null, 'debounce timer should be armed')
    assertEqual(typeof scheduler.pollTimer.unref, 'function')
    assertEqual(typeof scheduler.debounceTimer.unref, 'function')
    scheduler.stop()
    assertEqual(scheduler.pollTimer, null)
    assertEqual(scheduler.debounceTimer, null)

    const noTimers = new DreamScheduler({ repo: ctx.repo, config: ctx.config, runCycle, now: () => 1_000_000, timers: false })
    noTimers.start()
    assertEqual(noTimers.pollTimer, null)
    assertEqual(noTimers.debounceTimer, null)
    await noTimers.noteActivity({ at: 1_000_000, kind: 'turn' })
    assertEqual(noTimers.debounceTimer, null)
    noTimers.stop()
    assertEqual(ctx.repo.coordination.activeJobCount(), 0)
  } finally {
    await ctx.dispose()
  }
})

/* ---------------------- stage input selection helpers ------------------ */

test('selectStageInputs/pendingDreamMaterial: cursor gating, primary-only L2, cross-context L3 gate', async () => {
  const { makeDetail, makeKey, makeExperience, computeContextKey } = await import('../src/schema/layers.js')
  const now = 1_700_000_000_000
  const d1 = makeDetail({ title: 'd1', kind: 'decision', content: 'Use SQLite for coordination.', quote: 'Use SQLite for coordination.', evidenceGrade: 'primary', source: { actor: 'user', sessionId: 's1', at: iso(now), seq: 1 } }, { revision: 1, now })
  const d2 = makeDetail({ title: 'd2', kind: 'decision', content: 'Prefer pnpm over npm.', quote: 'Prefer pnpm over npm.', evidenceGrade: 'primary', source: { actor: 'user', sessionId: 's2', at: iso(now), seq: 1 } }, { revision: 1, now })
  const cp = makeDetail({ title: 'cp', kind: 'checkpoint', content: 'Summary says use SQLite.', evidenceGrade: 'checkpoint', source: { actor: 'tool', sessionId: 's3', at: iso(now), seq: 1 } }, { revision: 1, now })
  const d3 = makeDetail({ title: 'd3', kind: 'decision', content: 'Run node --test for the test suite.', quote: 'Run node --test for the test suite.', evidenceGrade: 'primary', source: { actor: 'user', sessionId: 's3', at: iso(now), seq: 1 } }, { revision: 1, now })
  const kPrimary = makeKey({ title: 'k1', statement: 'Use SQLite for coordination.', kind: 'fact', derivedFrom: [d1.id] }, { revision: 1, now })
  const kCheckpoint = makeKey({ title: 'k2', statement: 'Summary says use SQLite.', kind: 'fact', derivedFrom: [cp.id] }, { revision: 1, now })
  const kPrimary2 = makeKey({ title: 'k3', statement: 'Prefer pnpm over npm.', kind: 'preference', derivedFrom: [d2.id] }, { revision: 1, now })
  const kPrimary3 = makeKey({ title: 'k4', statement: 'Run node --test for the test suite.', kind: 'fact', derivedFrom: [d3.id] }, { revision: 1, now })
  const e1 = makeExperience({ title: 'e1', situation: 's', insight: 'i', outcome: 'o', limits: 'l', context: { scopeKey: 'global', family: 'session:s1|session:s2' }, derivedFrom: [kPrimary.id, kPrimary2.id], status: 'active' }, { revision: 1, now })
  const store = {
    details: [d1, d2, cp, d3],
    keys: [
      { ...kPrimary, status: 'active' },
      { ...kCheckpoint, status: 'active', userAccepted: true },
      { ...kPrimary2, status: 'active' },
      { ...kPrimary3, status: 'active' },
    ],
    experiences: [e1],
    capabilities: [],
    suppressions: [],
  }
  const config = { batchSize: 50 }
  const emptyCursor = { processedDetailIds: [], processedKeyIds: [], processedExperienceIds: [] }

  const integ = selectStageInputs({ stage: 'integrate', store, cursor: emptyCursor, config })
  assertEqual(integ.none, false)
  assertEqual(integ.newDetails.length, 4)

  const distilled = selectStageInputs({ stage: 'distill', store, cursor: emptyCursor, config })
  assertEqual(distilled.none, false)
  assertEqual(distilled.newKeys.map((k) => k.id), [kPrimary.id, kPrimary2.id, kPrimary3.id], 'checkpoint-only key (even userAccepted) is not primary-rooted for distill input')
  assertEqual(distilled.counts.keys, 3)

  const genNoCross = selectStageInputs({ stage: 'generalize', store, cursor: emptyCursor, config })
  assertEqual(genNoCross.none, true)
  assertEqual(genNoCross.reason, 'no-cross-context')

  // second experience rooted in a different evidence source family => real cross-context basis
  const e2 = makeExperience({ title: 'e2', situation: 's', insight: 'i', outcome: 'o', limits: 'l', context: { scopeKey: 'global', family: 'session:s2|session:s3' }, derivedFrom: [kPrimary2.id, kPrimary3.id], status: 'active' }, { revision: 1, now })
  store.experiences.push(e2)
  const gen = selectStageInputs({ stage: 'generalize', store, cursor: emptyCursor, config })
  assertEqual(gen.none, false)
  assertEqual(gen.newExperiences.length, 2)
  assertEqual(gen.newExperiences.find((e) => e.id === e1.id).context.contextKey, computeContextKey('global', 'session:s1|session:s2'))
  assertEqual(gen.newExperiences.find((e) => e.id === e2.id).context.contextKey, computeContextKey('global', 'session:s2|session:s3'))

  const batch = selectStageInputs({ stage: 'integrate', store, cursor: emptyCursor, config: { batchSize: 2 } })
  assertEqual(batch.newDetails.length, 2)

  const processed = {
    processedDetailIds: [d1.id, d2.id, cp.id, d3.id],
    processedKeyIds: [kPrimary.id, kPrimary2.id, kPrimary3.id],
    processedExperienceIds: [e1.id, e2.id],
  }
  assertEqual(pendingDreamMaterial({ store, cursor: processed, config }).total, 0)
  assertEqual(selectStageInputs({ stage: 'integrate', store, cursor: processed, config }).none, true)
  assertEqual(selectStageInputs({ stage: 'distill', store, cursor: processed, config }).none, true)
  assertEqual(selectStageInputs({ stage: 'generalize', store, cursor: processed, config }).none, true)

  // maintain is always runnable when explicitly requested
  assertEqual(selectStageInputs({ stage: 'maintain', store, cursor: processed, config }).none, false)

  const material = pendingDreamMaterial({ store, cursor: { processedDetailIds: [d1.id, d2.id, cp.id, d3.id], processedKeyIds: [kPrimary.id, kPrimary2.id, kPrimary3.id], processedExperienceIds: [e1.id] }, config })
  assertEqual(material.counts, { details: 0, keys: 0, experiences: 1 })
  assert(material.signature.startsWith('e:'))
})

/* ======================================================================== */
/* runner.js — fake LLM client, cycle/accept/reject/rollback tests           */
/* ======================================================================== */

async function runnerModule() {
  return import('../src/dream/runner.js')
}

function patchText(stage, baseRevision, ops, summary = 'test patch') {
  return JSON.stringify({ schema: 'dsm.dream.patch/1', stage, baseRevision, summary, ops })
}

/** Minimal fake `client.complete`; handlers: {stage: async (options) => string|{text,usage}|Error}. */
function fakeClient(handlers = {}) {
  const calls = []
  const client = {
    async complete(options) {
      calls.push({ ...options })
      const handler = typeof handlers === 'function' ? handlers : handlers[options.stage]
      if (typeof handler !== 'function') throw new Error(`fake client has no handler for stage ${options.stage}`)
      const output = await handler(options, calls.length - 1)
      if (output instanceof Error) throw output
      if (typeof output === 'string') {
        return { text: output, usage: { inputTokens: 10, outputTokens: 5, cacheTokens: 0 }, provider: options.provider, model: options.model }
      }
      if (output && output.throwError !== undefined) throw output.throwError
      return {
        text: output?.text ?? '',
        usage: output?.usage ?? { inputTokens: 10, outputTokens: 5, cacheTokens: 0 },
        provider: options.provider,
        model: options.model,
      }
    },
  }
  return { client, calls }
}

const SEED_TWO_SPECS = [
  { content: 'User decided: use SQLite for the v3 coordination plane.', sessionId: 'sess-a' },
  { content: 'User prefers pnpm over npm for plugin dependencies.', sessionId: 'sess-b' },
]
const SEED_FOUR_SPECS = [
  ...SEED_TWO_SPECS,
  { content: 'User requires migration scripts to run before startup.', sessionId: 'sess-c' },
  { content: 'User keeps daily database backups in the vault.', sessionId: 'sess-d' },
]
async function seedDetails(repo, now, specs) {
  // One commit so the seeded base revision is 1 (subsequent stage commits 2,3,4).
  const { makeDetail } = await import('../src/schema/layers.js')
  const details = specs.map((spec) => makeDetail({
    title: spec.content.slice(0, 60),
    kind: 'decision',
    content: spec.content,
    quote: spec.content,
    evidenceGrade: 'primary',
    source: { actor: 'user', sessionId: spec.sessionId, at: iso(now), seq: 1 },
  }, { revision: 1, now }))
  const current = await repo.currentRevision()
  const result = await repo.commit((draft) => { draft.details.push(...details) }, {
    baseRevision: current, reason: 'test:seed-details', createdBy: 'operator', now,
  })
  return { a: details[0], b: details[1], c: details[2], d: details[3], revision: result.revision }
}
async function seedTwoDetails(repo, now) {
  return seedDetails(repo, now, SEED_TWO_SPECS)
}
async function seedFourDetails(repo, now) {
  return seedDetails(repo, now, SEED_FOUR_SPECS)
}

/** Stage handlers that read the real repo so IDs/tmpId mappings stay correct. */
function chainHandlers(repo, { singleContextCapability = false } = {}) {
  return {
    async integrate() {
      const { store, revision } = await repo.readCurrent()
      const d1 = store.details.find((detail) => detail.content.includes('SQLite'))
      const d2 = store.details.find((detail) => detail.content.includes('pnpm'))
      const d3 = store.details.find((detail) => detail.content.includes('migration scripts'))
      const d4 = store.details.find((detail) => detail.content.includes('daily database backups'))
      const ops = []
      if (d1 && !store.keys.some((key) => key.derivedFrom?.includes(d1.id))) {
        ops.push({
          op: 'create_key', tmpId: 'ck1', statement: 'The v3 coordination plane uses SQLite.', kind: 'fact',
          title: 'coordination uses SQLite', subjectKey: 'coordination-store', importance: 4,
          derivedFrom: [d1.id], tags: ['architecture'],
        })
      }
      if (d2 && !store.keys.some((key) => key.derivedFrom?.includes(d2.id))) {
        ops.push({
          op: 'create_key', tmpId: 'ck2', statement: 'Plugin dependencies use pnpm.', kind: 'preference',
          title: 'prefer pnpm', subjectKey: 'package-manager', importance: 3,
          derivedFrom: [d2.id], tags: ['tooling'],
        })
      }
      if (d3 && !store.keys.some((key) => key.derivedFrom?.includes(d3.id))) {
        ops.push({
          op: 'create_key', tmpId: 'ck3', statement: 'User requires migration scripts to run before startup.', kind: 'constraint',
          title: 'run migrations before startup', importance: 4,
          derivedFrom: [d3.id], tags: ['migration'],
        })
      }
      if (d4 && !store.keys.some((key) => key.derivedFrom?.includes(d4.id))) {
        ops.push({
          op: 'create_key', tmpId: 'ck4', statement: 'User keeps daily database backups in the vault.', kind: 'fact',
          title: 'daily database backups', importance: 3,
          derivedFrom: [d4.id], tags: ['backup'],
        })
      }
      return {
        text: patchText('integrate', revision, ops, ops.length > 0 ? 'propose keys from captured details' : 'nothing new to integrate'),
        usage: { inputTokens: 120, outputTokens: 30 },
      }
    },
    async distill() {
      const { store, revision } = await repo.readCurrent()
      const k1 = store.keys.find((key) => key.status === 'active' && key.statement.includes('SQLite'))
      const k2 = store.keys.find((key) => key.status === 'active' && key.statement.includes('pnpm'))
      const k3 = store.keys.find((key) => key.status === 'active' && key.statement.includes('migration scripts'))
      const k4 = store.keys.find((key) => key.status === 'active' && key.statement.includes('daily database backups'))
      const ops = []
      if (k1 && k2) {
        ops.push({
          op: 'create_experience', tmpId: 'ce1', title: 'v3 storage and package choices',
          situation: 'Designing the v3 memory store', insight: 'SQLite gives transactional control-plane writes while pnpm keeps plugin dependencies reproducible.',
          outcome: 'Both choices were adopted in the v3 plan.', action: 'Use SQLite for coordination and pnpm for dependencies.',
          limits: 'Applies to this repository only.', derivedFrom: [k1.id, k2.id], tags: ['dream'],
        })
      }
      if (k3 && k4) {
        ops.push({
          op: 'create_experience', tmpId: 'ce2', title: 'migration and backup discipline',
          situation: 'Preparing the v3 store for startup', insight: 'Migration scripts and daily backups keep the v3 store recoverable.',
          outcome: 'Startup migrations and daily backups were adopted.', action: 'Run migration scripts before startup and keep daily backups.',
          limits: 'Applies to local v3 stores only.', derivedFrom: [k3.id, k4.id], tags: ['dream'],
        })
      }
      return {
        text: patchText('distill', revision, ops, ops.length > 0 ? 'experiences from accepted keys' : 'nothing new to distill'),
        usage: { inputTokens: 140, outputTokens: 50 },
      }
    },
    async generalize() {
      const { store, revision } = await repo.readCurrent()
      const active = store.experiences.filter((experience) => experience.status === 'active')
      const e1 = active.find((experience) => experience.insight?.includes('SQLite'))
      const e2 = active.find((experience) => experience.insight?.toLowerCase().includes('migration scripts'))
      const ops = []
      if (e1 && (e2 || singleContextCapability)) {
        ops.push({
          op: 'create_capability', tmpId: 'cc1', title: 'Durable decisions need transactional storage',
          principle: 'Prefer transactional control planes for durable coordination state.',
          trigger: 'Choosing storage for shared plugin coordination.',
          guardrails: ['Never hold a write transaction across a model call.'],
          limits: 'For local single-host plugins.',
          procedure: ['Keep the control plane in SQLite.', 'Use pnpm for dependencies.'],
          derivedFrom: singleContextCapability ? [e1.id] : [e1.id, e2.id], tags: ['dream'],
        })
      }
      return {
        text: patchText('generalize', revision, ops, ops.length > 0 ? 'capability from real contexts' : 'nothing new to generalize'),
        usage: { inputTokens: 150, outputTokens: 60 },
      }
    },
  }
}

/* ------------------------------ model client --------------------------- */

test('createModelClient: adapts llm.stream via BlockAssembler, normalizes usage, surfaces errors', async () => {
  const { createModelClient } = await runnerModule()
  const observed = []
  class FakeAssembler {
    constructor() {
      this.usage = null
      this.finish = null
      this._blocks = []
    }
    push(chunk) {
      if (chunk.type === 'text' || chunk.type === 'reasoning') {
        let block = this._blocks.find((item) => item.type === chunk.type)
        if (block === undefined) { block = { type: chunk.type, text: '' }; this._blocks.push(block) }
        block.text += chunk.text
      }
      if (chunk.usage !== undefined) this.usage = chunk.usage
      if (chunk.finish !== undefined) this.finish = chunk.finish
    }
    blocks() { return this._blocks }
  }
  const llm = {
    BlockAssembler: FakeAssembler,
    async *stream(options) {
      observed.push(options)
      yield { type: 'text', text: '{"ok":' }
      yield { type: 'text', text: 'true}' }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 50, cacheWriteTokens: 10, totalTokens: 185 } }
      yield { type: 'finish', finish: { kind: 'stop' } }
    },
  }
  const client = createModelClient(llm)
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  const res = await client.complete({
    provider: 'p', model: 'm', reasoningEffort: 'high', system: 'sys', messages, maxTokens: 321,
    sessionId: 'sess-1', stage: 'integrate',
  })
  assertEqual(res.text, '{"ok":true}')
  assertEqual(res.usage, { inputTokens: 100, outputTokens: 25, cacheTokens: 60, totalTokens: 185 })
  assertEqual(res.provider, 'p')
  assertEqual(res.model, 'm')
  assertEqual(res.finish.kind, 'stop')
  assertEqual(observed.length, 1)
  assertEqual(observed[0].provider, 'p')
  assertEqual(observed[0].model, 'm')
  assertEqual(observed[0].system, 'sys')
  assertEqual(observed[0].messages, messages)
  assertEqual(observed[0].maxTokens, 321)
  assertEqual(observed[0].reasoningEffort, 'high')
  assertEqual(observed[0].sessionId, 'sess-1')

  const failing = {
    BlockAssembler: class extends FakeAssembler {},
    async *stream() {
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } }
      yield { type: 'finish', finish: { kind: 'error', failure: { message: 'upstream 500' } } }
    },
  }
  let err = null
  try {
    await createModelClient(failing).complete({ provider: 'p', model: 'm', system: 's', messages: [], maxTokens: 10 })
  } catch (error) { err = error }
  assert(err !== null && err.code === 'llm-failed', `expected llm-failed, got ${err?.code}`)

  let missing = null
  try {
    await createModelClient(null).complete({ provider: 'p', model: 'm', system: 's', messages: [], maxTokens: 10 })
  } catch (error) { missing = error }
  assert(missing !== null && missing.code === 'llm-unavailable', `expected llm-unavailable, got ${missing?.code}`)
})

/* ------------------------------- full chain ---------------------------- */

test('runner: full integrate→distill→generalize chain auto-applies in balanced; second cycle makes no model call', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model', memoryModelReasoningEffort: 'high',
    autoMode: 'balanced', idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4,
  })
  try {
    const { runDreamCycle } = await runnerModule()
    const now = 1_700_000_000_000
    const { a, b, c, d } = await seedFourDetails(ctx.repo, now)
    const { client, calls } = fakeClient(chainHandlers(ctx.repo))

    const result = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, trigger: 'manual', now: () => now })
    assertEqual(result.ok, true, `cycle failed: ${JSON.stringify(result)}`)
    assertEqual(result.status, 'completed')
    assertEqual(result.stages.map((item) => item.stage), ['integrate', 'distill', 'generalize'])
    assertEqual(result.stages.map((item) => item.status), ['applied', 'applied', 'applied'])
    assertEqual(calls.map((call) => call.stage), ['integrate', 'distill', 'generalize'])
    assertEqual(result.appliedRevisions, [2, 3, 4])
    assertEqual(result.pending, [])
    assertEqual(result.usage.inputTokens, 410)
    assertEqual(result.usage.outputTokens, 140)
    assertEqual(result.trigger, 'manual')
    assert(typeof result.cycleId === 'number', 'cycleId should be recorded')
    assertEqual(result.revision, 4)

    // host call options
    assertEqual(calls[0].provider, 'test-provider')
    assertEqual(calls[0].model, 'test-model')
    assertEqual(calls[0].reasoningEffort, 'high')
    assert(typeof calls[0].system === 'string' && calls[0].system.length > 100)
    assert(Array.isArray(calls[0].messages) && calls[0].messages.length === 1)
    assertEqual(calls[0].maxTokens, 24000)
    assertEqual(calls[0].stage, 'integrate')
    assertEqual(calls[1].stage, 'distill')
    assertEqual(calls[2].stage, 'generalize')

    // store state
    const current = await ctx.repo.readCurrent()
    assertEqual(current.revision, 4)
    const activeKeys = current.store.keys.filter((key) => key.status === 'active')
    assertEqual(activeKeys.length, 4)
    assertEqual(activeKeys.map((key) => key.derivedFrom.length).sort(), [1, 1, 1, 1])
    const activeExperiences = current.store.experiences.filter((experience) => experience.status === 'active')
    assertEqual(activeExperiences.length, 2)
    const activeCapabilities = current.store.capabilities.filter((capability) => capability.status === 'active')
    assertEqual(activeCapabilities.length, 1)
    assertEqual(activeCapabilities[0].derivedFrom.length, 2)
    assertEqual(activeCapabilities[0].validations.length, 0, 'model patches never add validations; cross-context evidence activates L4')
    assertEqual(activeCapabilities[0].generatedBy.kind, 'agent')
    assertEqual(activeCapabilities[0].createdRevision, 4)

    // cursor: all details, all keys, both experiences processed
    const cursor = ctx.repo.coordination.getDreamCursor()
    assertEqual([...cursor.processedDetailIds].sort(), [a.id, b.id, c.id, d.id].sort())
    assertEqual(cursor.processedKeyIds.length, 4)
    assertEqual(cursor.processedExperienceIds.length, 2)
    assertEqual(cursor.revision, 4)

    // per-stage artifacts + job rows
    for (const item of result.stages) {
      const artifact = await readDreamArtifacts(ctx.root, item.dreamId)
      assert(artifact !== null, `missing artifacts for ${item.stage}`)
      assertEqual(artifact.job.id, item.dreamId)
      assertEqual(artifact.job.status, 'applied')
      assertEqual(artifact.job.stage, item.stage)
      assertEqual(artifact.job.trigger, 'manual')
      assertEqual(artifact.job.revision, item.revision)
      assertEqual(artifact.review.status, 'applied')
      assertEqual(artifact.review.pendingOpIndexes.length, 0)
      assertEqual(artifact.review.originalBaseRevision, item.revision - 1)
      assertEqual(artifact.review.baseRevision, item.revision)
      assertEqual(artifact.patch.baseRevision, item.revision - 1)
      assertEqual(artifact.patch.stage, item.stage)
      assertEqual(artifact.validation.ok, true)
      assert(artifact.validation.ops.length >= 1)
      assert(artifact.validation.usage.inputTokens > 0)
      assert(Array.isArray(artifact.base.newDetailIds) || Array.isArray(artifact.base.newKeyIds))
      const job = ctx.repo.coordination.getJob(item.dreamId)
      assertEqual(job.status, 'applied')
      assertEqual(job.baseRevision, item.revision - 1)
    }
    assertEqual(listPendingReviews(ctx.root).length, 0)
    const lastCycle = ctx.repo.coordination.lastCycle()
    assertEqual(lastCycle.outcome, 'completed')
    assertEqual(lastCycle.trigger, 'manual')
    assertEqual(lastCycle.revision, 4)
    assertEqual(ctx.repo.coordination.activeJobCount(), 0)
    const used = ctx.repo.coordination.usageSince(startOfLocalDay(now))
    assertEqual(used.inputTokens, 410)
    assertEqual(used.outputTokens, 140)
    assertEqual(used.calls, 3)

    // cursor idempotency: no new L1/L2/L3 -> no model call, no new revision, no new job
    const second = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, trigger: 'manual', now: () => now })
    assertEqual(second.ok, true)
    assertEqual(second.status, 'skipped')
    assertEqual(second.stages.map((item) => item.status), ['skipped', 'skipped', 'skipped'])
    assertEqual(second.appliedRevisions, [])
    assertEqual(calls.length, 3)
    assertEqual((await ctx.repo.readCurrent()).revision, 4)
    assertEqual(ctx.repo.coordination.listJobs({ limit: 100 }).length, 3, 'cycle must not auto-enqueue jobs')
  } finally {
    await ctx.dispose()
  }
})

/* -------------------------- conservative + accept ---------------------- */

test('runner: conservative stops at the first pending stage; accepting lets later cycles continue to generalize', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model',
    autoMode: 'conservative', idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4,
  })
  try {
    const { runDreamCycle, acceptProposal } = await runnerModule()
    const now = 1_700_000_000_000
    const { a, b, c, d } = await seedFourDetails(ctx.repo, now)
    // The L4 op cites a single-context L3: the conservative accept is a pure
    // user confirmation and must flag the capability userAccepted.
    const { client, calls } = fakeClient(chainHandlers(ctx.repo, { singleContextCapability: true }))

    const r1 = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, now: () => now })
    assertEqual(r1.ok, true)
    assertEqual(r1.status, 'completed')
    assertEqual(r1.stages.length, 1, 'conservative must stop after the first pending stage')
    assertEqual(r1.stages[0].stage, 'integrate')
    assertEqual(r1.stages[0].status, 'awaiting_review')
    assertEqual(calls.map((call) => call.stage), ['integrate'])
    assertEqual(r1.appliedRevisions, [])
    assertEqual(r1.pending.length, 1)

    let current = await ctx.repo.readCurrent()
    assertEqual(current.revision, 1, 'pending ops must not change the store')
    assertEqual(current.store.keys.length, 0)
    let cursor = ctx.repo.coordination.getDreamCursor()
    // E5: inputs backing a pending review stay unprocessed until the user
    // resolves the review (accept marks them; a stale reject keeps them).
    assertEqual(cursor.processedDetailIds, [], 'pending op inputs are retained, not consumed')
    assertEqual(cursor.processedKeyIds.length, 0, 'pending keys are not marked for distill until accepted')

    let pending = listPendingReviews(ctx.root)
    assertEqual(pending.length, 1)
    assertEqual(pending[0].id, r1.stages[0].dreamId)
    assertEqual(pending[0].stage, 'integrate')
    assertEqual(pending[0].ops.length, 4)
    assertEqual(pending[0].baseRevision, 1)
    assertEqual(ctx.repo.coordination.getJob(r1.stages[0].dreamId).status, 'awaiting_review')

    const acc1 = await acceptProposal({ repo: ctx.repo, dreamId: r1.stages[0].dreamId, now: () => now })
    assertEqual(acc1.ok, true, JSON.stringify(acc1))
    assertEqual(acc1.status, 'accepted')
    assertEqual(acc1.revision, 2)
    current = await ctx.repo.readCurrent()
    assertEqual(current.store.keys.filter((key) => key.status === 'active').length, 4)
    cursor = ctx.repo.coordination.getDreamCursor()
    assertEqual([...cursor.processedDetailIds].sort(), [a.id, b.id, c.id, d.id].sort(), 'accepting the review marks its inputs processed')
    assertEqual(cursor.processedKeyIds.length, 0, 'accepted L2 stay unprocessed for distill')
    assertEqual(listPendingReviews(ctx.root).length, 0)

    // cycle 2: integrate skipped, distill runs (conservative pending), generalize not called
    const r2 = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, now: () => now })
    assertEqual(r2.status, 'completed')
    assertEqual(r2.stages.map((item) => `${item.stage}:${item.status}`), ['integrate:skipped', 'distill:awaiting_review'])
    assertEqual(calls.map((call) => call.stage), ['integrate', 'distill'])
    assertEqual(r2.appliedRevisions, [])
    cursor = ctx.repo.coordination.getDreamCursor()
    assertEqual(cursor.processedKeyIds.length, 0, 'pending L3 inputs stay unprocessed until accepted')
    assertEqual(cursor.processedExperienceIds.length, 0, 'pending L3 not marked for generalize until accepted')

    const acc2 = await acceptProposal({ repo: ctx.repo, dreamId: r2.stages[1].dreamId, now: () => now })
    assertEqual(acc2.ok, true, JSON.stringify(acc2))
    assertEqual(acc2.status, 'accepted')
    assertEqual(acc2.revision, 3)
    cursor = ctx.repo.coordination.getDreamCursor()
    assertEqual(cursor.processedKeyIds.length, 4, 'accepting the distill review marks its key inputs processed')
    current = await ctx.repo.readCurrent()
    assertEqual(current.store.experiences.filter((experience) => experience.status === 'active').length, 2)

    // cycle 3: generalize runs and is pending under conservative
    const r3 = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, now: () => now })
    assertEqual(r3.stages.map((item) => `${item.stage}:${item.status}`), ['integrate:skipped', 'distill:skipped', 'generalize:awaiting_review'])
    assertEqual(calls.map((call) => call.stage), ['integrate', 'distill', 'generalize'])
    const acc3 = await acceptProposal({ repo: ctx.repo, dreamId: r3.stages[2].dreamId, now: () => now })
    assertEqual(acc3.ok, true, JSON.stringify(acc3))
    assertEqual(acc3.status, 'accepted')
    assertEqual(acc3.revision, 4)
    current = await ctx.repo.readCurrent()
    const activeCaps = current.store.capabilities.filter((capability) => capability.status === 'active')
    assertEqual(activeCaps.length, 1)
    assertEqual(activeCaps[0].userAccepted, true, 'user-accepted single-context L4 must be flagged userAccepted')

    // cycle 4: nothing left -> skipped, no model call
    const r4 = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, now: () => now })
    assertEqual(r4.status, 'skipped')
    assertEqual(calls.length, 3)
  } finally {
    await ctx.dispose()
  }
})

/* ---------------------- partial accept / reject ------------------------ */

test('runner: partial accept keeps remaining ops pending; accepting the rest completes the proposal', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model', autoMode: 'conservative',
  })
  try {
    const { runDreamCycle, acceptProposal } = await runnerModule()
    const now = 1_700_000_000_000
    await seedTwoDetails(ctx.repo, now)
    const { client } = fakeClient(chainHandlers(ctx.repo))
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => now })
    const dreamId = run.stages[0].dreamId
    assertEqual(listPendingReviews(ctx.root).length, 1)

    // invalid subset index -> error, nothing changes
    const bad = await acceptProposal({ repo: ctx.repo, dreamId, opIndexes: [9] })
    assertEqual(bad.ok, false)
    assertEqual(bad.status, 'error')
    assertEqual((await ctx.repo.readCurrent()).revision, 1)

    const partial = await acceptProposal({ repo: ctx.repo, dreamId, opIndexes: [0], now: () => now })
    assertEqual(partial.ok, true, JSON.stringify(partial))
    assertEqual(partial.status, 'partial')
    assertEqual(partial.revision, 2)
    assertEqual(partial.appliedOpIndexes, [0])
    assertEqual(partial.remainingOpIndexes, [1])
    let current = await ctx.repo.readCurrent()
    assertEqual(current.store.keys.filter((key) => key.status === 'active').length, 1)
    let pending = listPendingReviews(ctx.root)
    assertEqual(pending.length, 1)
    assertEqual(pending[0].review.status, 'partial')
    assertEqual(pending[0].ops.map((op) => op.index), [1])
    assertEqual(pending[0].baseRevision, 2, 'partial accept re-bases the remaining ops on the new revision')
    assertEqual(ctx.repo.coordination.getJob(dreamId).status, 'awaiting_review')

    const rest = await acceptProposal({ repo: ctx.repo, dreamId, now: () => now })
    assertEqual(rest.ok, true, JSON.stringify(rest))
    assertEqual(rest.status, 'accepted')
    assertEqual(rest.revision, 3)
    current = await ctx.repo.readCurrent()
    assertEqual(current.store.keys.filter((key) => key.status === 'active').length, 2)
    assertEqual(listPendingReviews(ctx.root).length, 0)
    assertEqual(ctx.repo.coordination.getJob(dreamId).status, 'applied')

    // already accepted -> no longer pending
    const again = await acceptProposal({ repo: ctx.repo, dreamId, now: () => now })
    assertEqual(again.ok, false)
    assertEqual(again.status, 'error')
  } finally {
    await ctx.dispose()
  }
})

test('runner: reject marks the proposal rejected and never touches the store', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model', autoMode: 'conservative',
  })
  try {
    const { runDreamCycle, acceptProposal, rejectProposal } = await runnerModule()
    const now = 1_700_000_000_000
    await seedTwoDetails(ctx.repo, now)
    const { client } = fakeClient(chainHandlers(ctx.repo))
    const run = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => now })
    const dreamId = run.stages[0].dreamId
    const rejected = await rejectProposal({ repo: ctx.repo, dreamId, reason: 'not actually useful' })
    assertEqual(rejected.ok, true)
    assertEqual(rejected.status, 'rejected')
    assertEqual((await ctx.repo.readCurrent()).revision, 1)
    assertEqual(listPendingReviews(ctx.root).length, 0)
    const artifact = await readDreamArtifacts(ctx.root, dreamId)
    assertEqual(artifact.review.status, 'rejected')
    assertEqual(artifact.review.rejectReason, 'not actually useful')
    assertEqual(artifact.review.pendingOpIndexes.length, 0)
    assertEqual(artifact.job.status, 'rejected')
    assertEqual(ctx.repo.coordination.getJob(dreamId).status, 'rejected')
    // idempotent
    const again = await rejectProposal({ repo: ctx.repo, dreamId, reason: 'twice' })
    assertEqual(again.ok, true)
    assertEqual(again.status, 'rejected')
    // accepting a rejected proposal is refused
    const accept = await acceptProposal({ repo: ctx.repo, dreamId, now: () => now })
    assertEqual(accept.ok, false)
    assertEqual(accept.status, 'error')
    // missing dream
    const missing = await rejectProposal({ repo: ctx.repo, dreamId: 'dream_missing_000' })
    assertEqual(missing.ok, false)
    assertEqual(missing.status, 'missing')
  } finally {
    await ctx.dispose()
  }
})

/* ------------------------- stale + rollback ---------------------------- */

test('runner: stale accept is rejected after a later write; rollback creates a new revision and makes pending stale', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model',
    autoMode: 'balanced', idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4,
  })
  try {
    const { runDreamCycle, acceptProposal, rollbackDream } = await runnerModule()
    const now = 1_700_000_000_000
    await seedTwoDetails(ctx.repo, now)

    // stale: pending integrate proposal, then an unrelated write bumps the revision
    const conservativeConfig = { ...ctx.config, autoMode: 'conservative' }
    const { client, calls } = fakeClient(chainHandlers(ctx.repo))
    const pendingRun = await runDreamCycle({ repo: ctx.repo, config: conservativeConfig, client, stages: ['integrate'], now: () => now })
    const pendingId = pendingRun.stages[0].dreamId
    assertEqual(pendingRun.stages[0].status, 'awaiting_review')
    await addDetail(ctx.repo, { content: 'A later, unrelated detail was appended.', sessionId: 'sess-later', now })
    assertEqual((await ctx.repo.readCurrent()).revision, 2)
    const staleAccept = await acceptProposal({ repo: ctx.repo, dreamId: pendingId, now: () => now })
    assertEqual(staleAccept.ok, false)
    assertEqual(staleAccept.status, 'stale')
    assertEqual(staleAccept.expectedBaseRevision, 1)
    assertEqual(staleAccept.currentRevision, 2)
    assertEqual((await ctx.repo.readCurrent()).store.keys.length, 0, 'stale accept must not mutate the store')
    assertEqual(listPendingReviews(ctx.root).length, 1, 'stale proposal remains visible until rejected/rolled back')

    // fresh store for the rollback scenario
    const ctx2 = await tempRepo({
      memoryModelProvider: 'test-provider', memoryModelName: 'test-model',
      autoMode: 'balanced', idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4,
    })
    try {
      const { client: client2 } = fakeClient(chainHandlers(ctx2.repo))
      await seedTwoDetails(ctx2.repo, now)
      const r1 = await runDreamCycle({ repo: ctx2.repo, config: ctx2.config, client: client2, stages: ['integrate'], now: () => now })
      assertEqual(r1.appliedRevisions, [2])
      const convergeId = r1.stages[0].dreamId
      // a pending distill proposal based on revision 2
      const r2 = await runDreamCycle({
        repo: ctx2.repo, config: { ...ctx2.config, autoMode: 'conservative' }, client: client2,
        stages: ['distill'], now: () => now,
      })
      const pendingId2 = r2.stages[0].dreamId
      assertEqual(r2.stages[0].status, 'awaiting_review')
      assertEqual(r2.stages[0].revision, 2)

      const rolled = await rollbackDream({ repo: ctx2.repo, dreamId: convergeId, now: () => now })
      assertEqual(rolled.ok, true, JSON.stringify(rolled))
      assertEqual(rolled.rolledBackTo, 1)
      assertEqual(rolled.revision, 3, 'rollback must create a new revision number')
      let current = await ctx2.repo.readCurrent()
      assertEqual(current.revision, 3)
      assertEqual(current.store.keys.length, 0, 'integrate keys removed by rollback')
      assertEqual(current.store.experiences.length, 0)
      assertEqual(current.store.details.length, 2, 'rolled back to the seeded details')
      assertEqual(ctx2.repo.coordination.getJob(convergeId).status, 'rolled_back')

      // old pending proposal (baseRevision 2) is now stale
      const stale2 = await acceptProposal({ repo: ctx2.repo, dreamId: pendingId2, now: () => now })
      assertEqual(stale2.ok, false)
      assertEqual(stale2.status, 'stale')
      assertEqual(stale2.currentRevision, 3)

      // writing after rollback gets a fresh revision number and works
      const added = await addDetail(ctx2.repo, { content: 'Post-rollback write still works.', sessionId: 'sess-after', now })
      assertEqual(added.revision, 4)
      const missingRollback = await rollbackDream({ repo: ctx2.repo, dreamId: 'dream_missing_000', now: () => now })
      assertEqual(missingRollback.ok, false)
      assertEqual(missingRollback.status, 'missing')
    } finally {
      await ctx2.dispose()
    }
    assert(calls.length >= 1)
  } finally {
    await ctx.dispose()
  }
})

/* ----------------------- blocked / budget ------------------------------ */

test('runner: blocked_no_model (missing model or null client) and paused_budget never call the model', async () => {
  const { runDreamCycle } = await runnerModule()
  const now = Date.now()

  // (a) no memory model configured
  const ctxA = await tempRepo({ memoryModelProvider: '', memoryModelName: '', autoMode: 'balanced' })
  try {
    await addDetail(ctxA.repo, { content: 'Use SQLite for coordination.', sessionId: 's1', now })
    const { client, calls } = fakeClient({})
    const r = await runDreamCycle({ repo: ctxA.repo, config: ctxA.config, client, now: () => now })
    assertEqual(r.ok, false)
    assertEqual(r.status, 'blocked_no_model')
    assertEqual(r.error, 'blocked_no_model')
    assertEqual(calls.length, 0)
    assertEqual((await ctxA.repo.readCurrent()).revision, 1)
    assertEqual(ctxA.repo.coordination.countCyclesSince(startOfLocalDay(now)), 0, 'blocked run must not consume the daily cycle cap')
    assertEqual(ctxA.repo.coordination.activeJobCount(), 0)
  } finally {
    await ctxA.dispose()
  }

  // (b) model configured but host client is null
  const ctxB = await tempRepo({ memoryModelProvider: 'p', memoryModelName: 'm', autoMode: 'balanced' })
  try {
    await addDetail(ctxB.repo, { content: 'Use SQLite for coordination.', sessionId: 's1', now })
    const r = await runDreamCycle({ repo: ctxB.repo, config: ctxB.config, client: null, now: () => now })
    assertEqual(r.ok, false)
    assertEqual(r.status, 'blocked_no_model')
    assertEqual(r.error, 'client-unavailable')
    assertEqual((await ctxB.repo.readCurrent()).revision, 1)
  } finally {
    await ctxB.dispose()
  }

  // (c) daily input budget already exhausted
  const ctxC = await tempRepo({ memoryModelProvider: 'p', memoryModelName: 'm', autoMode: 'balanced', maxDailyInputTokens: 50 })
  try {
    await addDetail(ctxC.repo, { content: 'Use SQLite for coordination.', sessionId: 's1', now })
    ctxC.repo.coordination.addUsage({ at: now, stage: 'integrate', provider: 'p', model: 'm', inputTokens: 50, outputTokens: 1 })
    const { client, calls } = fakeClient({})
    const r = await runDreamCycle({ repo: ctxC.repo, config: ctxC.config, client, now: () => now })
    assertEqual(r.ok, false)
    assertEqual(r.status, 'paused_budget')
    assertEqual(r.error, 'daily-budget-exceeded')
    assertEqual(calls.length, 0)
    assertEqual((await ctxC.repo.readCurrent()).revision, 1)
    assertEqual(ctxC.repo.coordination.countCyclesSince(startOfLocalDay(now)), 0)
    assertEqual(ctxC.repo.coordination.usageSince(startOfLocalDay(now)).inputTokens, 50, 'paused run must not record extra usage')
  } finally {
    await ctxC.dispose()
  }
})

/* ------------------------- recovery of jobs ---------------------------- */

test('runner: startup recovery requeues a stale running job, uses its id as dreamId; exhausted attempts fail', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model',
    autoMode: 'balanced', idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4,
  })
  try {
    const { runDreamCycle } = await runnerModule()
    const now = 1_700_000_000_000
    await seedTwoDetails(ctx.repo, now)
    const coordination = ctx.repo.coordination
    const jobId = 'dream_integrate_recovery_0001'
    coordination.insertJob({
      id: jobId, kind: 'dream', stage: 'integrate', status: 'queued', baseRevision: 1,
      payload: { trigger: 'idle' }, maxAttempts: 3, now: now - 5000,
    })
    coordination.updateJob(jobId, { status: 'running', workerId: 'worker_999999', leaseUntil: now - 1000, attempts: 1, updatedAt: now - 5000 })

    const { client, calls } = fakeClient(chainHandlers(ctx.repo))
    const result = await runDreamCycle({
      repo: ctx.repo, config: ctx.config, client, trigger: 'idle', stages: ['integrate'], now: () => now,
    })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.stages.length, 1)
    assertEqual(result.stages[0].status, 'applied')
    assertEqual(result.stages[0].dreamId, jobId, 'claimed recovered job id must be the dreamId of the first executed stage')
    assertEqual(calls.length, 1)
    const job = coordination.getJob(jobId)
    assertEqual(job.status, 'applied')
    assertEqual(job.attempts, 2, 'claiming the recovered job increments attempts once')
    assertEqual(job.stage, 'integrate')
    const artifact = await readDreamArtifacts(ctx.root, jobId)
    assertEqual(artifact.job.id, jobId)
    assertEqual(artifact.job.status, 'applied')
    assertEqual(artifact.job.trigger, 'idle')
    assertEqual(coordination.listJobs({ limit: 10 }).length, 1, 'no extra job row for the claimed stage')
    assertEqual(result.appliedRevisions, [2])

    // Exhausted attempts: a stale running job at maxAttempts becomes failed and a
    // NEW job is created for the retried stage.
    const deadId = 'dream_integrate_dead_0001'
    coordination.insertJob({
      id: deadId, kind: 'dream', stage: 'integrate', status: 'queued', baseRevision: 2,
      payload: { trigger: 'manual' }, maxAttempts: 2, now: now - 6000,
    })
    coordination.updateJob(deadId, { status: 'running', workerId: 'worker_999999', leaseUntil: now - 2000, attempts: 2, updatedAt: now - 6000 })
    await addDetail(ctx.repo, { content: 'Another captured detail arrives after recovery.', sessionId: 'sess-new', now })
    const r2 = await runDreamCycle({
      repo: ctx.repo, config: ctx.config, client, trigger: 'manual', stages: ['integrate'], now: () => now,
    })
    assertEqual(r2.ok, true, JSON.stringify(r2))
    assertEqual(r2.stages[0].status, 'applied')
    assert(r2.stages[0].dreamId !== deadId, 'exhausted job must not be reused')
    assertEqual(coordination.getJob(deadId).status, 'failed')
    assertEqual(coordination.getJob(r2.stages[0].dreamId).status, 'applied')
    assertEqual(calls.length, 2)
  } finally {
    await ctx.dispose()
  }
})

/* ------------------------ lock / concurrency --------------------------- */

test('runner: two concurrent runDreamCycle calls are serialized by dream.lock (one busy, one completed)', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model',
    autoMode: 'balanced', idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4,
  })
  try {
    const { runDreamCycle } = await runnerModule()
    const now = 1_700_000_000_000
    await seedTwoDetails(ctx.repo, now)
    const handlers = chainHandlers(ctx.repo)
    const slowIntegrate = async (options, index) => {
      await new Promise((resolve) => setTimeout(resolve, 60))
      return handlers.integrate(options, index)
    }
    const { client, calls } = fakeClient({ ...handlers, integrate: slowIntegrate })
    const [first, second] = await Promise.all([
      runDreamCycle({ repo: ctx.repo, config: ctx.config, client, trigger: 'manual', stages: ['integrate'], now: () => now }),
      runDreamCycle({ repo: ctx.repo, config: ctx.config, client, trigger: 'manual', stages: ['integrate'], now: () => now }),
    ])
    const statuses = [first.status, second.status].sort()
    assertEqual(statuses, ['busy', 'completed'])
    const winner = first.status === 'completed' ? first : second
    const loser = first.status === 'busy' ? first : second
    assertEqual(winner.ok, true)
    assertEqual(winner.appliedRevisions, [2])
    assertEqual(loser.ok, false)
    assertEqual(loser.error, 'dream-lock-held')
    assertEqual(loser.stages, [])
    assertEqual(calls.length, 1, 'the busy runner must not call the model')
    assertEqual((await ctx.repo.readCurrent()).revision, 2)
    assertEqual(ctx.repo.coordination.activeJobCount(), 0)
    assertEqual(inspectDreamLock(ctx.root, { now: now + 1000 }).held, false, 'lock is released after the cycle')
    assertEqual(listPendingReviews(ctx.root).length, 0)
  } finally {
    await ctx.dispose()
  }
})

/* ---------------------- failure / cursor retry ------------------------- */

test('runner: LLM error, parse failure and validation failure leave the cursor untouched; a fixed retry applies', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model',
    autoMode: 'balanced', idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4,
  })
  try {
    const { runDreamCycle } = await runnerModule()
    const now = 1_700_000_000_000
    const { a, b } = await seedTwoDetails(ctx.repo, now)
    const handlers = chainHandlers(ctx.repo)
    let mode = 'throw'
    const calls = []
    const client = {
      async complete(options) {
        calls.push(options.stage)
        if (options.stage === 'integrate') {
          if (mode === 'throw') throw new Error('upstream timeout')
          if (mode === 'garbage') return { text: 'not json at all', usage: { inputTokens: 7, outputTokens: 3 } }
          if (mode === 'dangling') {
            const rev = (await ctx.repo.readCurrent()).revision
            return {
              text: patchText('integrate', rev, [{
                op: 'create_key', tmpId: 'bad1', statement: 'Dangling reference key.', kind: 'fact',
                derivedFrom: ['d_0000000_missing'],
              }]),
              usage: { inputTokens: 11, outputTokens: 4 },
            }
          }
        }
        const output = await handlers[options.stage](options)
        return { text: output.text, usage: output.usage, provider: options.provider, model: options.model }
      },
    }
    const run = () => runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => now })
    const cursor0 = () => ctx.repo.coordination.getDreamCursor()

    // 1) model throws
    let r = await run()
    assertEqual(r.status, 'error')
    assertEqual(r.ok, false)
    assertEqual(calls.length, 1)
    assertEqual(r.stages[0].status, 'failed')
    assertEqual(r.stages[0].error, 'llm-failed')
    assertEqual(cursor0().processedDetailIds.length, 0)
    assertEqual((await ctx.repo.readCurrent()).revision, 1)
    let jobs = ctx.repo.coordination.listJobs({ limit: 20 })
    assertEqual(jobs.length, 1)
    assertEqual(jobs[0].status, 'failed')

    // 2) unparsable output: usage is still recorded, artifacts keep a scrubbed summary
    mode = 'garbage'
    r = await run()
    assertEqual(r.status, 'error')
    assertEqual(r.stages[0].error, 'parse-failed')
    assertEqual(calls.length, 2)
    assertEqual(cursor0().processedDetailIds.length, 0)
    assertEqual((await ctx.repo.readCurrent()).revision, 1)
    const garbageId = r.stages[0].dreamId
    const garbageArt = await readDreamArtifacts(ctx.root, garbageId)
    assert(garbageArt !== null)
    assertEqual(garbageArt.job.status, 'failed')
    const garbageSummary = garbageArt.job.rawOutputSummary
    assertEqual(garbageSummary.redacted, true, 'raw model output is represented by metadata only')
    assertEqual(garbageSummary.length, 'not json at all'.length)
    assert(/^[0-9a-f]{64}$/.test(garbageSummary.sha256), 'raw output summary keeps a hash, not the text')
    assert(!JSON.stringify(garbageArt.job).includes('not json'), 'raw model output must not be persisted in artifacts')
    assertEqual(garbageArt.review, null)
    assertEqual(garbageArt.validation.ok, false)
    assertEqual(ctx.repo.coordination.usageSince(startOfLocalDay(now)).inputTokens, 7, 'tokens from a failed parse are still accounted')

    // 3) structurally fatal validation (dangling reference)
    mode = 'dangling'
    r = await run()
    assertEqual(r.status, 'error')
    assertEqual(r.stages[0].error, 'validation-failed')
    assertEqual(calls.length, 3)
    assertEqual(cursor0().processedDetailIds.length, 0)
    assertEqual((await ctx.repo.readCurrent()).revision, 1)
    const danglingArt = await readDreamArtifacts(ctx.root, r.stages[0].dreamId)
    assertEqual(danglingArt.job.status, 'failed')
    assertEqual(danglingArt.validation.ok, false)
    assertEqual(danglingArt.patch.stage, 'integrate')
    assert(danglingArt.validation.errors.some((error) => error.code === 'dangling-reference' || String(error.message).includes('not found') || String(error.message).includes('missing')), 'validation errors should explain the dangling ref')

    // 4) fixed handler: retry succeeds and advances the cursor
    mode = 'ok'
    r = await run()
    assertEqual(r.ok, true, JSON.stringify(r))
    assertEqual(r.status, 'completed')
    assertEqual(r.stages[0].status, 'applied')
    assertEqual(r.appliedRevisions, [2])
    assertEqual(calls.length, 4)
    assertEqual([...cursor0().processedDetailIds].sort(), [a.id, b.id].sort())
    jobs = ctx.repo.coordination.listJobs({ limit: 20 })
    assertEqual(jobs.filter((job) => job.status === 'applied').length, 1)
    assertEqual(jobs.filter((job) => job.status === 'failed').length, 3)
  } finally {
    await ctx.dispose()
  }
})

/* ------------------- scheduler with the real runner -------------------- */

test('runner + scheduler: long-running agent guard, cooldown, one cycle per idle period, fresh capture re-arms', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model',
    autoMode: 'balanced', idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4,
  })
  try {
    const { runDreamCycle } = await runnerModule()
    const base = 1_700_000_000_000
    const clock = { t: base }
    const { client, calls } = fakeClient(chainHandlers(ctx.repo))
    const scheduler = new DreamScheduler({
      repo: ctx.repo,
      config: ctx.config,
      runCycle: async ({ trigger, stages }) => runDreamCycle({
        repo: ctx.repo, config: ctx.config, client, trigger, stages, now: () => clock.t,
      }),
      now: () => clock.t,
      timers: false,
    })
    await seedFourDetails(ctx.repo, base)
    await scheduler.noteActivity({ at: base, kind: 'user', sessionId: 'sess-a' })

    let r = await scheduler.tick(base + 599_999)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'not-idle')

    // Long-running agent: no turn-stopping for > idle window, still not idle.
    await scheduler.noteAgentStatus({ agentId: 'agent-long', status: 'running' })
    r = await scheduler.tick(base + 600_000)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'local-agents-active')
    assertEqual(calls.length, 0)
    await scheduler.noteAgentStatus({ agentId: 'agent-long', status: 'idle' })

    r = await scheduler.tick(base + 600_000)
    assertEqual(r.ran, true, `expected auto cycle, got ${r.reason}`)
    assertEqual(r.reason, 'completed')
    assertEqual(r.result.trigger, 'idle')
    assertEqual(r.result.stages.map((item) => item.status), ['applied', 'applied', 'applied'])
    assertEqual(r.result.appliedRevisions, [2, 3, 4])
    assertEqual(calls.map((call) => call.stage), ['integrate', 'distill', 'generalize'])

    // New capture arrives during the cooldown window (no activity change).
    await addDetail(ctx.repo, { content: 'User now prefers SQLite for the search index too.', sessionId: 'sess-c', now: base + 600_000 })
    clock.t = base + 900_000
    r = await scheduler.tick(clock.t)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'cooldown')
    assertEqual(calls.length, 3)

    // After cooldown the fresh capture re-arms exactly one auto cycle.
    clock.t = base + 600_000 + 3_600_000 + 1000
    r = await scheduler.tick(clock.t)
    assertEqual(r.ran, true, `expected auto cycle after cooldown, got ${r.reason}`)
    assertEqual(r.reason, 'completed')
    assertEqual(r.result.stages.map((item) => `${item.stage}:${item.status}`), ['integrate:applied', 'distill:skipped', 'generalize:skipped'])
    assertEqual(calls.length, 4)

    // Same idle period: cooldown blocks an immediate second cycle, and once the
    // cooldown has elapsed there is still no new material -> no model call.
    const callsAfter = calls.length
    r = await scheduler.tick(clock.t + 1)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'cooldown')
    assertEqual(calls.length, callsAfter)
    r = await scheduler.tick(clock.t + 3_600_001)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'no-new-input')
    assertEqual(calls.length, callsAfter)
    assertEqual(ctx.repo.coordination.activeJobCount(), 0)
    assertEqual(inspectDreamLock(ctx.root, { now: clock.t + 3_600_001 }).held, false)

    const st = await scheduler.status(clock.t + 1)
    assertEqual(st.autoDream, true)
    assertEqual(st.running, false)
    assertEqual(st.cyclesToday, 2)
  } finally {
    await ctx.dispose()
  }
})

/* ---------------------- suppression / forget loop ---------------------- */

test('suppression: integrate selection and scheduler material ignore suppressed/tombstoned L1', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model',
    autoMode: 'balanced', idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4,
  })
  try {
    const { forgetObject } = await import('../src/lifecycle.js')
    const now = 1_700_000_000_000
    const { a, b } = await seedTwoDetails(ctx.repo, now)
    const forgot = await forgetObject(ctx.repo, { objectId: b.id, mode: 'suppress', reason: 'forget this one', now })
    assertEqual(forgot.ok, true)
    const { store } = await ctx.repo.readCurrent()
    const cursor = ctx.repo.coordination.getDreamCursor()
    const selection = selectStageInputs({ stage: 'integrate', store, cursor, config: ctx.config })
    assertEqual(selection.newDetails.map((detail) => detail.id), [a.id], 'suppressed/tombstoned detail must not be selected')
    const material = pendingDreamMaterial({ store, cursor, config: ctx.config })
    assertEqual(material.detailIds, [a.id])
    assertEqual(material.total, 1)

    // Suppressing the only remaining detail leaves no material and no auto trigger.
    const forgotA = await forgetObject(ctx.repo, { objectId: a.id, mode: 'suppress', reason: 'forget all', now })
    assertEqual(forgotA.ok, true)
    const store2 = (await ctx.repo.readCurrent()).store
    assertEqual(selectStageInputs({ stage: 'integrate', store: store2, cursor, config: ctx.config }).none, true)
    assertEqual(pendingDreamMaterial({ store: store2, cursor, config: ctx.config }).total, 0)
    const clock = { t: now + 600_000 }
    const { scheduler, calls } = fakeScheduler(ctx.repo, ctx.config, clock)
    await scheduler.noteActivity({ at: now, kind: 'turn' })
    const tick = await scheduler.tick(clock.t)
    assertEqual(tick.ran, false)
    assertEqual(tick.reason, 'no-new-input')
    assertEqual(calls.length, 0)
  } finally {
    await ctx.dispose()
  }
})

test('suppression: mixed L1 sends only the normal detail; all-suppressed ops complete as a no-op and advance cursor', async () => {
  // --- mixed input: one suppressed detail + one normal detail ---
  const ctx = await tempRepo({ memoryModelProvider: 'test-provider', memoryModelName: 'test-model', autoMode: 'balanced' })
  try {
    const { forgetObject } = await import('../src/lifecycle.js')
    const { runDreamCycle } = await runnerModule()
    const now = 1_700_000_000_000
    const { a, b } = await seedTwoDetails(ctx.repo, now)
    assertEqual((await forgetObject(ctx.repo, { objectId: b.id, mode: 'suppress', reason: 'forget pnpm', now })).ok, true)
    let seenPrompt = ''
    const { client, calls } = fakeClient({
      integrate: async (options) => {
        seenPrompt = options.messages.map((message) => (message.content ?? []).map((part) => part?.text ?? '').join('\n')).join('\n')
        const { revision } = await ctx.repo.readCurrent()
        return {
          text: patchText('integrate', revision, [{
            op: 'create_key', tmpId: 'ck1', statement: 'The v3 coordination plane uses SQLite.',
            kind: 'fact', derivedFrom: [a.id],
          }]),
          usage: { inputTokens: 20, outputTokens: 10 },
        }
      },
    })
    const result = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => now })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.stages[0].status, 'applied')
    assertEqual(calls.length, 1)
    assert(seenPrompt.includes('User decided: use SQLite'), 'normal detail should be in the prompt')
    assert(!seenPrompt.includes('User prefers pnpm over npm'), 'suppressed detail content must not reach the model')
    const artifact = await readDreamArtifacts(ctx.root, result.stages[0].dreamId)
    assertEqual(artifact.base.newDetailIds, [a.id])
    const current = await ctx.repo.readCurrent()
    const active = current.store.keys.filter((key) => key.status === 'active')
    assertEqual(active.length, 1)
    assertEqual(active[0].derivedFrom, [a.id])
    assert(!JSON.stringify(active[0]).includes('pnpm'), 'no suppressed content may be written')
  } finally {
    await ctx.dispose()
  }

  // --- all ops suppressed: no-op stage, cursor advances, no pending, no retry storm ---
  const ctx2 = await tempRepo({ memoryModelProvider: 'test-provider', memoryModelName: 'test-model', autoMode: 'balanced' })
  try {
    const { forgetObject } = await import('../src/lifecycle.js')
    const { runDreamCycle } = await runnerModule()
    const now = 1_700_000_000_000
    const { a, b } = await seedTwoDetails(ctx2.repo, now)
    assertEqual((await forgetObject(ctx2.repo, { objectId: b.id, mode: 'suppress', reason: 'forget pnpm', now })).ok, true)
    const { client, calls } = fakeClient({
      integrate: async () => {
        const { revision } = await ctx2.repo.readCurrent()
        return {
          text: patchText('integrate', revision, [
            { op: 'create_key', tmpId: 'bad1', statement: b.content, kind: 'fact', derivedFrom: [a.id] },
          ], 'suppressed only'),
          usage: { inputTokens: 15, outputTokens: 8 },
        }
      },
    })
    const r1 = await runDreamCycle({ repo: ctx2.repo, config: ctx2.config, client, stages: ['integrate'], now: () => now })
    assertEqual(r1.ok, true, JSON.stringify(r1))
    assertEqual(r1.status, 'completed')
    assertEqual(r1.stages[0].status, 'applied')
    assertEqual(r1.pending, [])
    assertEqual(r1.appliedRevisions, [])
    assertEqual(calls.length, 1)
    const current = await ctx2.repo.readCurrent()
    assertEqual(current.store.keys.length, 0, 'suppressed content must not create a key')
    const cursor = ctx2.repo.coordination.getDreamCursor()
    assertEqual(cursor.processedDetailIds, [a.id], 'input is consumed so the same evidence is not retried forever')
    assertEqual(listPendingReviews(ctx2.root).length, 0)
    const artifact = await readDreamArtifacts(ctx2.root, r1.stages[0].dreamId)
    assertEqual(artifact.job.status, 'applied')
    assertEqual(artifact.review.status, 'none')
    const suppressedErrors = (artifact.validation.errors ?? []).map((error) => error.code)
    const recordedRejection = suppressedErrors.some((code) => ['suppressed-content', 'suppressed'].includes(code)) ||
      (artifact.validation.suppressedRejectedOpIndexes ?? []).includes(0) ||
      (artifact.review.rejectedOpIndexes ?? []).includes(0)
    assert(recordedRejection, `expected a suppressed rejection recorded, got ${JSON.stringify({
      ok: artifact.validation.ok,
      errors: artifact.validation.errors,
      suppressedRejectedOpIndexes: artifact.validation.suppressedRejectedOpIndexes,
    })}`)
    // second cycle: nothing left, no model call, no infinite retry
    const r2 = await runDreamCycle({ repo: ctx2.repo, config: ctx2.config, client, stages: ['integrate'], now: () => now })
    assertEqual(r2.status, 'skipped')
    assertEqual(r2.stages[0].status, 'skipped')
    assertEqual(calls.length, 1)
  } finally {
    await ctx2.dispose()
  }
})

test('runner: output-aware split bounds the new items in one integrate call when the output budget is tight', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model',
    batchSize: 50, maxOutputTokensPerCall: 24000,
  })
  try {
    const { makeDetail } = await import('../src/schema/layers.js')
    const { runDreamCycle } = await runnerModule()
    const now = 1_700_000_000_000
    const details = []
    for (let i = 0; i < 25; i += 1) {
      const content = `detail-${i} ` + '证据材料'.repeat(700)
      details.push(makeDetail({
        title: `large detail ${i}`, kind: 'observation', content, quote: content, evidenceGrade: 'primary',
        source: { actor: 'user', sessionId: `s-${i}`, at: iso(now), seq: 1 },
      }, { revision: 1, now }))
    }
    const current = await ctx.repo.currentRevision()
    await ctx.repo.commit((draft) => { draft.details.push(...details) }, {
      baseRevision: current, reason: 'test:many-large-details', createdBy: 'operator', now,
    })

    const calls = []
    const client = {
      async complete(options) {
        calls.push({ ...options })
        const rev = await ctx.repo.currentRevision()
        return {
          text: patchText('integrate', rev, [], 'nothing new'),
          usage: { inputTokens: 500, outputTokens: 20, cacheTokens: 0 },
          provider: options.provider, model: options.model, finish: { kind: 'stop' },
        }
      },
    }
    const result = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => now })
    assertEqual(result.ok, true, `cycle failed: ${JSON.stringify(result)}`)
    assertEqual(calls.length, 1, 'one model call handles the split batch')
    const artifact = await readDreamArtifacts(ctx.root, result.stages[0].dreamId)
    const dispatched = artifact.base.newDetailIds
    assert(dispatched.length >= 2 && dispatched.length < details.length, `expected a split batch, got ${dispatched.length}/${details.length}`)
    assert(dispatched.length <= 18, `estimate should hold the batch near the 14.4k target, got ${dispatched.length} items`)

    // prompt and cursor agree with the split batch exactly (not the full 25)
    const sent = JSON.stringify(calls[0].messages)
    for (const detail of details) {
      assertEqual(sent.includes(detail.id), dispatched.includes(detail.id), `prompt/split mismatch for ${detail.id}`)
    }
    const cursor = ctx.repo.coordination.getDreamCursor()
    assertEqual(cursor.processedDetailIds, dispatched)
    assertEqual((await ctx.repo.readCurrent()).revision, 1, 'a no-op patch must not commit a revision')
  } finally {
    await ctx.dispose()
  }
})

test('runner: max-tokens truncation retries with half the new items and applies the retry', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model', autoMode: 'balanced', maxOutputTokensPerCall: 1000,
  })
  try {
    const { runDreamCycle } = await runnerModule()
    const now = 1_700_000_000_000
    const { a, b } = await seedTwoDetails(ctx.repo, now)
    const calls = []
    const client = {
      async complete(options) {
        calls.push({ ...options })
        if (calls.length === 1) {
          return {
            text: 'Let me analyze. First detail... (reasoning cut off before JSON)',
            usage: { inputTokens: 500, outputTokens: 1000, cacheTokens: 0 },
            provider: options.provider, model: options.model, finish: { kind: 'max-tokens' },
          }
        }
        const rev = await ctx.repo.currentRevision()
        return {
          text: patchText('integrate', rev, [], 'retry with half the batch'),
          usage: { inputTokens: 200, outputTokens: 15, cacheTokens: 0 },
          provider: options.provider, model: options.model, finish: { kind: 'stop' },
        }
      },
    }
    const result = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => now })
    assertEqual(result.ok, true, `cycle failed: ${JSON.stringify(result)}`)
    assertEqual(calls.length, 2, 'one max-tokens attempt + one halved retry')
    const artifact = await readDreamArtifacts(ctx.root, result.stages[0].dreamId)
    assertEqual(artifact.base.newDetailIds, [a.id], 'retry keeps half of the two new details')
    assertEqual(calls[1].maxTokens, 1000)
    assertEqual(result.usage.inputTokens, 700, 'usage of both attempts is accounted')
    assertEqual(result.usage.outputTokens, 1015)
    assertEqual(ctx.repo.coordination.getDreamCursor().processedDetailIds, [a.id], 'cursor advances only the retried batch')
    const secondPrompt = JSON.stringify(calls[1].messages)
    assert(secondPrompt.includes(a.id) && !secondPrompt.includes(b.id), 'retry prompt should contain only the kept detail')
    assertEqual(artifact.job.status, 'applied')
    assertEqual(artifact.job.error ?? null, null)
    assertEqual(artifact.validation.ok, true)
  } finally {
    await ctx.dispose()
  }
})

test('runner: persistent max-tokens truncation fails with output-truncated guidance after halving to one item', async () => {
  const ctx = await tempRepo({
    memoryModelProvider: 'test-provider', memoryModelName: 'test-model', autoMode: 'balanced', maxOutputTokensPerCall: 1000,
  })
  try {
    const { runDreamCycle } = await runnerModule()
    const now = 1_700_000_000_000
    await seedTwoDetails(ctx.repo, now)
    const calls = []
    const client = {
      async complete(options) {
        calls.push({ ...options })
        return {
          text: 'Let me analyze. Still reasoning when the cap hit.',
          usage: { inputTokens: 100, outputTokens: 1000, cacheTokens: 0 },
          provider: options.provider, model: options.model, finish: { kind: 'max-tokens' },
        }
      },
    }
    const result = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client, stages: ['integrate'], now: () => now })
    assertEqual(result.ok, false)
    assertEqual(result.status, 'error')
    assertEqual(result.stages[0].error, 'parse-failed')
    assertEqual(calls.length, 2, 'two attempts: 2 items, then 1 item (cannot halve further)')
    assert(result.stages[0].errors.includes('output-truncated'), `expected output-truncated in ${JSON.stringify(result.stages[0].errors)}`)
    const artifact = await readDreamArtifacts(ctx.root, result.stages[0].dreamId)
    assert(artifact.validation.errors.some((error) => error.code === 'output-truncated'), 'validation artifact should explain the truncation')
    const truncatedSummary = artifact.job.rawOutputSummary
    assertEqual(truncatedSummary.redacted, true)
    assertEqual(truncatedSummary.length, 'Let me analyze. Still reasoning when the cap hit.'.length)
    assert(/^[0-9a-f]{64}$/.test(truncatedSummary.sha256))
    assert(!JSON.stringify(artifact.job).includes('Let me analyze'), 'raw reasoning text is not persisted')
    assertEqual((await ctx.repo.readCurrent()).revision, 1, 'truncated parse must not commit')
    assertEqual(ctx.repo.coordination.getDreamCursor().processedDetailIds.length, 0, 'failed attempts keep the cursor')
  } finally {
    await ctx.dispose()
  }
})

test('scheduler: an actionable pending review blocks the idle auto cycle so it cannot make the review queue stale', async () => {
  const ctx = await tempRepo({ idleMinutes: 10, cooldownMinutes: 60, maxCyclesPerDay: 4, autoDream: true })
  try {
    const base = 1_000_000_000_000
    const clock = { t: base }
    await addDetail(ctx.repo, { content: 'User decided to use SQLite for the v3 control plane.', sessionId: 's1', now: base })
    const id = 'dream_integrate_pending_1'
    await writeDreamArtifacts({
      root: ctx.root, id,
      job: { id, kind: 'dream', stage: 'integrate', status: 'awaiting_review', baseRevision: 1 },
      base: { baseRevision: 1 },
      patch: { stage: 'integrate', baseRevision: 1, ops: [] },
      validation: { ok: true, ops: [] },
      review: { status: 'pending', stage: 'integrate', baseRevision: 1, createdAt: base, pendingOpIndexes: [0], ops: [] },
    })
    ctx.repo.coordination.insertJob({ id, kind: 'dream', stage: 'integrate', status: 'awaiting_review', baseRevision: 1, now: base })
    const { scheduler, calls } = fakeScheduler(ctx.repo, ctx.config, clock)
    const r = await scheduler.tick(base + 600_000)
    assertEqual(r.ran, false)
    assertEqual(r.reason, 'pending-review')
    assertEqual(calls.length, 0)

    // Once the user resolves the review (reject), the idle auto cycle may run again.
    const { rejectProposal } = await runnerModule()
    const rejected = await rejectProposal({ repo: ctx.repo, dreamId: id, now: base + 600_001 })
    assertEqual(rejected.ok, true)
    const r2 = await scheduler.tick(base + 600_002)
    assertEqual(r2.ran, true, `expected auto cycle after the review is resolved, got ${JSON.stringify(r2.reason)}`)
    assertEqual(calls.length, 1)
  } finally {
    await ctx.dispose()
  }
})
