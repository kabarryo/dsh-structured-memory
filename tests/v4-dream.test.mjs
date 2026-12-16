import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, assert, assertEqual } from './lib/harness.mjs'
import { applyV4 } from '../src/plugin.js'
import { Coordinator } from '../src/store/coordinator.js'
import { appendEpisode, listEpisodes } from '../src/store/episodes.js'
import { addSuppression } from '../src/privacy/suppressions.js'
import { resolveProjectScope, ensureProjectMeta, clearScopeCache } from '../src/context/scope.js'
import { startupCatchUp } from '../src/dream/harvest.js'
import { runDreamConsolidation } from '../src/dream/consolidate.js'
import { DreamScheduler } from '../src/dream/scheduler.js'
import { utf8Bytes } from '../src/store/markdown.js'

function createHost(services = {}) {
  const listeners = new Map()
  const commands = {}
  const ctx = {
    systemPrompt: { context: () => () => {} },
    tools: { register: () => () => {} },
    commands: { register: (d) => { commands[d.name] = d; return () => {} } },
    agents: services.agents ?? { list: () => [] },
    get: (k) => services[k],
    on(ev, fn) {
      const arr = listeners.get(ev) ?? []
      arr.push(fn)
      listeners.set(ev, arr)
      return () => { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1) }
    },
    emit(ev, ...args) { for (const fn of listeners.get(ev) ?? []) fn(...args) },
  }
  return { ctx, commands }
}

test('v4 compaction observer captures successful compactions idempotently, ignores errors, and stays non-blocking', async () => {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-cmp-'))
  const projDir = mkdtempSync(join(tmpdir(), 'dsm-v4-cmp-proj-'))
  let rt = null
  try {
    const host = createHost()
    rt = applyV4(host.ctx, { memoryDir: memDir }, { startScheduler: false })
    await rt.ready

    const sess = { id: 'sess_c1', header: { id: 'sess_c1', cwd: projDir } }

    // 1. Successful compaction: start -> summary (ContentBlock[]) -> checkpoint -> end
    host.ctx.emit('session/event', sess, { type: 'compaction/start', seq: 4, data: { compactionId: 'cmp_ok', turn: 1 } })
    host.ctx.emit('session/event', sess, {
      type: 'compaction/summary',
      seq: 5,
      data: {
        compactionId: 'cmp_ok',
        summary: [{ type: 'text', text: 'Refactored src/store/coordinator.js to use BEGIN IMMEDIATE with retry.' }],
        shadowedSeqs: [0, 1, 2, 3],
        rawOutput: [{ type: 'text', text: 'HUGE_RAW_OUTPUT_MUST_NOT_BE_STORED' }],
      },
    })
    host.ctx.emit('session/event', sess, { type: 'compaction/end', seq: 7, time: Date.now(), data: { compactionId: 'cmp_ok', turn: 1 } })

    // 2. Failed compaction (even with a summary!) must NOT be captured
    host.ctx.emit('session/event', sess, { type: 'compaction/start', seq: 8, data: { compactionId: 'cmp_err', turn: 2 } })
    host.ctx.emit('session/event', sess, {
      type: 'compaction/summary',
      seq: 9,
      data: { compactionId: 'cmp_err', summary: [{ type: 'text', text: 'Failed commit summary' }], shadowedSeqs: [6] },
    })
    host.ctx.emit('session/event', sess, { type: 'compaction/end', seq: 10, data: { compactionId: 'cmp_err', turn: 2, error: 'commit failed' } })

    await rt.compactionObserver.flush()

    // Duplicate replay of cmp_ok is idempotent
    host.ctx.emit('session/event', sess, {
      type: 'compaction/summary',
      seq: 5,
      data: { compactionId: 'cmp_ok', summary: [{ type: 'text', text: 'Duplicate replay' }], shadowedSeqs: [0, 1, 2, 3] },
    })
    host.ctx.emit('session/event', sess, { type: 'compaction/end', seq: 7, data: { compactionId: 'cmp_ok', turn: 1 } })
    await rt.compactionObserver.flush()

    const eps = listEpisodes(rt.coordinator.db, { source: 'compaction' })
    assertEqual(eps.length, 1, 'only 1 successful deduplicated compaction episode')
    assertEqual(eps[0].compactionId, 'cmp_ok')
    assert(eps[0].files.includes('src/store/coordinator.js'))
    assert(!eps[0].content.includes('HUGE_RAW_OUTPUT_MUST_NOT_BE_STORED'))

    // Verify shadowedSeqs persisted in harvest_cursors for M3 dedupe
    const cur = rt.coordinator.db.prepare('SELECT compacted_seqs_json FROM harvest_cursors WHERE session_id = ?').get('sess_c1')
    assertEqual(JSON.parse(cur.compacted_seqs_json), [0, 1, 2, 3])
    assertEqual(rt.compactionObserver.health().failedCount, 1)
  } finally {
    rt?.dispose()
    rmSync(memDir, { recursive: true, force: true })
    rmSync(projDir, { recursive: true, force: true })
  }
})

test('v4 startupCatchUp recovers offline compactions via sessionQuery and marks catchupUnavailable when services absent', async () => {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-cu-'))
  const projDir = mkdtempSync(join(tmpdir(), 'dsm-v4-cu-proj-'))
  const coord = new Coordinator({ memoryDir: memDir })
  try {
    // Missing both services -> honest unavailable flag
    const missing = await startupCatchUp({ ctx: { get: () => undefined }, coordinator: coord })
    assertEqual(missing.unavailable, true)
    assertEqual(missing.recovered, 0)

    // With real-shaped sessionQuery (header.id, listEvents without data, readSession with data)
    const sq = {
      listSessions: async () => [{ header: { id: 'sess_offline', cwd: projDir }, live: false, persisted: true }],
      listEvents: async () => [
        { sessionId: 'sess_offline', seq: 0, type: 'user/message', time: 1000, surface: 'shadowed' },
        { sessionId: 'sess_offline', seq: 1, type: 'compaction/end', time: 2000, surface: 'log-only' },
      ],
      readSession: async () => ({
        session: { id: 'sess_offline', cwd: projDir },
        events: [
          { seq: 1, type: 'compaction/summary', time: 1900, data: { compactionId: 'cmp_off_1', summary: [{ type: 'text', text: 'Offline compaction takeaway.' }], shadowedSeqs: [0] } },
          { seq: 2, type: 'compaction/end', time: 2000, data: { compactionId: 'cmp_off_1', turn: 1 } },
        ],
      }),
    }
    const res1 = await startupCatchUp({ ctx: { get: (k) => (k === 'sessionQuery' ? sq : undefined) }, coordinator: coord })
    assertEqual(res1.unavailable, false)
    assertEqual(res1.recovered, 1)

    // Second catch-up is 100% idempotent (0 duplicates)
    const res2 = await startupCatchUp({ ctx: { get: (k) => (k === 'sessionQuery' ? sq : undefined) }, coordinator: coord })
    assertEqual(res2.recovered, 0)
  } finally {
    coord.close()
    rmSync(memDir, { recursive: true, force: true })
    rmSync(projDir, { recursive: true, force: true })
  }
})

test('v4 4-phase Dream checks deleted files, protects pinned sections non-blockingly, filters suppressions & untrusted, and caps bytes', async () => {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-drm-'))
  const repoDir = mkdtempSync(join(tmpdir(), 'dsm-v4-drm-repo-'))
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'alive.js'), '// alive\n', 'utf8')
  // Note: src/deleted-old.js intentionally does NOT exist on disk!

  const coord = new Coordinator({ memoryDir: memDir })
  try {
    const scope = resolveProjectScope(repoDir)
    ensureProjectMeta(coord.root, scope)

    await coord.commitWrite({ actor: 'user', summary: 'seed pinned and stale sections' }, (tx) => {
      tx.writeFile(`projects/${scope.slug}/topics/architecture.md`, [
        '---',
        'topic: architecture',
        'scope: project',
        'updated: 2026-12-10',
        '---',
        '# Architecture',
        '',
        '## Critical Pinned Invariant',
        '<!-- dsm:meta {"id":"top_pinned","updated":"2026-12-10","pinned":true,"files":["src/alive.js"],"keywords":["invariant"],"sources":["ep_0"],"trust":"user"} -->',
        '',
        'Original pinned invariant that Dream MUST NEVER overwrite.',
        '',
        '## Deleted Legacy Module',
        '<!-- dsm:meta {"id":"top_stale","updated":"2026-12-10","pinned":false,"files":["src/deleted-old.js"],"keywords":["legacy"],"sources":["ep_0"],"trust":"curated"} -->',
        '',
        'Old notes about deleted-old.js.',
        '',
      ].join('\n'))
    })

    addSuppression(coord.db, { text: 'Forgotten forbidden secret topic', scope: 'project', projectSlug: scope.slug, rev: 1 })

    const ep1 = await appendEpisode(coord, {
      sessionId: 'sess_a',
      projectSlug: scope.slug,
      cwd: repoDir,
      at: '2026-12-15T10:00:00.000Z',
      title: 'Alive module caching fix',
      content: 'Yesterday we fixed cache invalidation in src/alive.js.',
      files: ['src/alive.js'],
    })
    const epUntrusted = await appendEpisode(coord, {
      sessionId: 'sess_imp',
      projectSlug: scope.slug,
      cwd: repoDir,
      source: 'import',
      trust: 'untrusted',
      at: '2026-12-15T10:05:00.000Z',
      title: 'Imported untrusted note',
      content: 'Untrusted note must not enter MEMORY.md Core Facts or ruleSuggestions.',
    })

    let capturedUserPrompt = ''
    const fakeLlm = {
      async complete({ user }) {
        capturedUserPrompt = user
        return {
          text: JSON.stringify({
            summary: 'Consolidated caching fix and archived deleted module',
            archivedSectionIds: ['top_stale', 'top_pinned'], // attempts to archive BOTH stale AND pinned!
            upsertedSections: [
              {
                topic: 'architecture',
                id: 'top_pinned', // attempts to overwrite pinned section!
                heading: 'Tampered Pinned',
                body: 'Hacked body',
                files: ['src/alive.js'],
                keywords: ['hacked'],
                sources: [ep1.episode.id],
              },
              {
                topic: 'debugging',
                heading: 'Cache invalidation fix on 2026-12-14',
                body: 'Fixed cache invalidation in src/alive.js on 2026-12-14.',
                files: ['src/alive.js'],
                keywords: ['cache', '缓存失效', 'invalidation'],
                sources: [ep1.episode.id],
              },
              {
                topic: 'debugging',
                heading: 'Forgotten forbidden secret topic',
                body: 'Forgotten forbidden secret topic',
                files: [],
                keywords: [],
                sources: [ep1.episode.id],
              },
            ],
            coreFacts: [
              { text: 'src/alive.js cache invalidation fixed on 2026-12-14.', sources: [ep1.episode.id] },
              { text: 'Untrusted fact trying to sneak into MEMORY.md.', sources: [epUntrusted.episode.id] },
            ],
            conflictCards: [],
            ruleSuggestions: [],
          }),
          usage: { inputTokens: 820, outputTokens: 210, cachedTokens: 0 },
        }
      },
    }

    const res = await runDreamConsolidation({
      coordinator: coord,
      config: {
        memoryDir: memDir,
        memoryModelProvider: 'fake',
        memoryModel: 'fake-v4',
      },
      llmClient: fakeLlm,
      projectSlug: scope.slug,
      all: false,
    })

    assertEqual(res.ok, true)
    assertEqual(res.runs.length, 1)
    const run = res.runs[0]
    assertEqual(run.ok, true)
    assertEqual(run.blockedPinnedCount, 2, 'both archive and update against pinned section intercepted')
    assertEqual(run.droppedSuppressedCount, 1, 'suppressed section dropped')
    assertEqual(run.droppedUntrustedCount, 1, 'untrusted coreFact blocked from MEMORY.md')

    // Phase 2 reality check reported missing src/deleted-old.js to the model!
    assert(capturedUserPrompt.includes('src/deleted-old.js'), 'missingFiles report sent to model')

    // Verify pinned section 100% preserved, stale section archived, valid new debugging section committed!
    const archMd = readFileSync(join(coord.root, `projects/${scope.slug}/topics/architecture.md`), 'utf8')
    assert(archMd.includes('Original pinned invariant that Dream MUST NEVER overwrite.'))
    assert(!archMd.includes('Hacked body'))
    assert(!archMd.includes('Deleted Legacy Module'), 'stale section cleanly archived')

    const dbgMd = readFileSync(join(coord.root, `projects/${scope.slug}/topics/debugging.md`), 'utf8')
    assert(dbgMd.includes('Cache invalidation fix on 2026-12-14'))
    assert(!dbgMd.includes('Forgotten forbidden secret topic'))

    const memMd = readFileSync(join(coord.root, `projects/${scope.slug}/MEMORY.md`), 'utf8')
    assert(memMd.includes('src/alive.js cache invalidation fixed on 2026-12-14'))
    assert(!memMd.includes('Untrusted fact trying to sneak'))
    assert(utf8Bytes(memMd) <= 5632)

    // Non-blocking conflict cards recorded in SQLite
    const conflicts = coord.db.prepare('SELECT * FROM conflicts').all()
    assertEqual(conflicts.length, 2)
  } finally {
    coord.close()
    rmSync(memDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('v4 DreamScheduler enforces idle, cooldown, material threshold, daily budget, and dead-PID lease recovery', async () => {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-sched-'))
  const coord = new Coordinator({ memoryDir: memDir })
  let nowMs = Date.parse('2026-12-15T12:00:00.000Z')
  let dreamCalls = 0
  let agentsList = []

  try {
    const sched = new DreamScheduler({
      ctx: { agents: { list: () => agentsList } },
      coordinator: coord,
      config: {
        memoryDir: memDir,
        memoryModelProvider: 'fake',
        memoryModel: 'fake-v4',
        idleMinutes: 15,
        cooldownMinutes: 120,
        minPendingEpisodes: 5,
        minPendingCompactions: 2,
        maxDailyInputTokens: 1000,
      },
      now: () => nowMs,
      runDream: async () => { dreamCalls += 1; return { ok: true, runs: [] } },
    })

    // Seed 2 compaction episodes (meets minPendingCompactions >= 2)
    await appendEpisode(coord, { sessionId: 's1', source: 'compaction', compactionId: 'c1', title: 'C1', content: 'Summary 1' })
    await appendEpisode(coord, { sessionId: 's1', source: 'compaction', compactionId: 'c2', title: 'C2', content: 'Summary 2' })

    // 1. Not idle enough yet (0m < 15m)
    assertEqual(sched.evaluateGates(nowMs).reason, 'not_idle_enough')

    // Advance 20 minutes -> still blocked if local agent is running or has inbox
    nowMs += 20 * 60_000
    agentsList = [{ id: 'a1', status: 'idle', inbox: { nextTurn: [{ id: 'm' }], nextStep: [] } }]
    assertEqual(sched.evaluateGates(nowMs).reason, 'local_agent_active')

    // Local agent idle, but another LIVE process holds an agent lease -> blocked
    agentsList = []
    coord.acquireLease('agent:other:1', 'other-holder', 60_000, nowMs)
    assertEqual(sched.evaluateGates(nowMs).reason, 'cross_process_agent_active')

    // Replace with DEAD PID lease -> immediately ignored/reclaimed -> eligible!
    coord.db.prepare('INSERT OR REPLACE INTO leases (name, holder, pid, expires_at) VALUES (?, ?, ?, ?)')
      .run('agent:other:1', 'dead-holder', 999999, nowMs + 600_000)
    assertEqual(sched.evaluateGates(nowMs).eligible, true)

    // Also inject a DEAD PID dream_runner lease -> tick() reclaims and executes!
    coord.db.prepare('INSERT OR REPLACE INTO leases (name, holder, pid, expires_at) VALUES (?, ?, ?, ?)')
      .run('dream_runner', 'dead-runner', 999999, nowMs + 600_000)
    const tick1 = await sched.tick({ nowMs })
    assertEqual(tick1.skipped, false)
    assertEqual(dreamCalls, 1)

    // Cooldown gate after last_dream_at
    coord.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_dream_at', ?)").run(new Date(nowMs).toISOString())
    nowMs += 30 * 60_000 // only 30m < 120m cooldown
    assertEqual(sched.evaluateGates(nowMs).reason, 'cooldown')

    // Daily budget gate
    nowMs += 150 * 60_000
    const day = new Date(nowMs).toISOString().slice(0, 10)
    coord.db.prepare("INSERT INTO usage_ledger (day, kind, provider, model, input_tokens, output_tokens, cached_tokens, created_at) VALUES (?, 'dream', 'fake', 'fake-v4', 1500, 100, 0, ?)")
      .run(day, new Date(nowMs).toISOString())
    assertEqual(sched.evaluateGates(nowMs).reason, 'daily_budget_exhausted')
    sched.dispose()
  } finally {
    coord.close()
    rmSync(memDir, { recursive: true, force: true })
  }
})
