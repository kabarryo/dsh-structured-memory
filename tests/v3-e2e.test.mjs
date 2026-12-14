/**
 * v3 end-to-end integration tests (plan §8.2): fake LLM + simulated clock on a
 * temporary store. Covers the full capture → idle dream → balanced auto apply →
 * review/accept path with zero user confirmation for L2/L3, the conservative
 * stage-by-stage accept path, stale proposal rejection, and model/budget/patch
 * failure handling.
 */

import { test, assert, assertEqual } from './lib/harness.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import { makeDetail } from '../src/schema/layers.js'
import { captureCompaction } from '../src/adapters/compaction-capture.js'
import { runDreamCycle, acceptProposal } from '../src/dream/runner.js'
import { DreamScheduler } from '../src/dream/queue.js'
import { recallMemory } from '../src/retrieval/expand.js'
import { composeInjectionFromStore } from '../src/retrieval/inject.js'
import { startOfLocalDay } from '../src/util.js'

const BASE = 1_800_000_000_000

async function tempRepo(overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-e2e-'))
  const config = normalizeConfig({
    memoryDir: dir,
    v3Root: join(dir, 'v3'),
    memoryModelProvider: 'test-provider',
    memoryModel: 'test-model',
    memoryModelReasoningEffort: 'high',
    autoMode: 'balanced',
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

async function seedDetails(repo, items) {
  let result
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    result = await repo.commit((draft, ctx) => {
      draft.details.push(makeDetail({
        title: item.content.slice(0, 60),
        content: item.content,
        kind: item.kind ?? 'decision',
        quote: item.content,
        evidenceGrade: 'primary',
        source: { actor: 'user', sessionId: item.sessionId, seq: item.seq ?? 1, at: new Date(BASE + i * 1000).toISOString() },
        scope: { level: 'global' },
        tags: ['e2e'],
      }, { now: ctx.now, generatedBy: { kind: 'agent', sessionId: item.sessionId, dreamId: null } }))
    }, { reason: 'seed-detail', now: BASE + i * 1000 })
  }
  return result
}

/** A state-driven fake LLM: capture, integrate, distill, generalize. */
function makeFakeClient(repo, { onCall, patchOverride } = {}) {
  const calls = []
  const client = {
    calls,
    async complete(req) {
      calls.push(req.stage ?? 'unknown')
      if (onCall) {
        const custom = await onCall(req)
        if (custom !== undefined) return custom
      }
      if (req.stage === 'capture') {
        if (req.sessionId === 's1') {
          return { text: JSON.stringify({ schema: 'dsm.capture.extract/1', candidates: [
            { tmpId: 'c1', kind: 'decision', content: '端口固定为 3080', title: '端口固定为 3080', quote: '端口固定为 3080', messageSeq: 1, scope: { level: 'global' } },
          ] }), usage: { inputTokens: 80, outputTokens: 30 } }
        }
        return { text: JSON.stringify({ schema: 'dsm.capture.extract/1', candidates: [
          { tmpId: 'c1', kind: 'observation', content: '日志目录是 /var/log/dsm', title: '日志目录是 /var/log/dsm', quote: '日志目录是 /var/log/dsm', messageSeq: 3, scope: { level: 'global' } },
        ] }), usage: { inputTokens: 80, outputTokens: 30 } }
      }
      const cur = await repo.readCurrent()
      const st = cur.store
      if (req.stage === 'integrate') {
        if (patchOverride?.integrate) return patchOverride.integrate(cur)
        const d1 = st.details.find((d) => d.content.includes('3080'))
        const d2 = st.details.find((d) => d.content.includes('日志目录'))
        if (!d1 || !d2) throw new Error('fake integrate: missing primary seed details')
        return { text: JSON.stringify({ schema: 'dsm.dream.patch/1', stage: 'integrate', baseRevision: cur.revision, summary: '提取关键信息', ops: [
          { op: 'create_key', tmpId: 'n1', statement: '端口固定为 3080', kind: 'decision', importance: 4, derivedFrom: [d1.id] },
          { op: 'create_key', tmpId: 'n2', statement: '日志目录是 /var/log/dsm', kind: 'fact', importance: 3, derivedFrom: [d2.id] },
        ] }), usage: { inputTokens: 120, outputTokens: 60 } }
      }
      if (req.stage === 'distill') {
        if (patchOverride?.distill) return patchOverride.distill(cur)
        const k1 = st.keys.find((k) => k.statement.includes('3080'))
        const k2 = st.keys.find((k) => k.statement.includes('日志目录'))
        if (!k1 || !k2) throw new Error('fake distill: missing active keys')
        return { text: JSON.stringify({ schema: 'dsm.dream.patch/1', stage: 'distill', baseRevision: cur.revision, summary: '两条情境经验', ops: [
          { op: 'create_experience', tmpId: 'e1', situation: '本地部署服务时', insight: '端口 3080 与日志目录 /var/log/dsm 应一起固定', action: '启动前检查端口与日志目录', outcome: '两次会话均验证成功', limits: '仅适用于本机', context: { scopeKey: 'global', family: 'deployment' }, derivedFrom: [k1.id, k2.id] },
          { op: 'create_experience', tmpId: 'e2', situation: '排查本地服务日志时', insight: '端口 3080 的服务日志位于 /var/log/dsm', action: '先查 /var/log/dsm', outcome: '定位成功', limits: '仅适用于本机', context: { scopeKey: 'global', family: 'local-service' }, derivedFrom: [k1.id, k2.id] },
        ] }), usage: { inputTokens: 150, outputTokens: 90 } }
      }
      if (req.stage === 'generalize') {
        if (patchOverride?.generalize) return patchOverride.generalize(cur)
        const es = st.experiences.filter((e) => e.status === 'active')
        if (es.length < 2) throw new Error(`fake generalize: need 2 active experiences, got ${es.length}`)
        return { text: JSON.stringify({ schema: 'dsm.dream.patch/1', stage: 'generalize', baseRevision: cur.revision, summary: '跨情境原则', ops: [
          { op: 'create_capability', tmpId: 'c1', principle: '本地服务启动前同时核对端口与日志目录', procedure: ['读取配置确认端口', '确认日志目录可写'], trigger: '部署或排查本地服务时', guardrails: ['不得跳过日志目录权限检查'], limits: '仅适用于本机环境', derivedFrom: es.map((e) => e.id) },
        ] }), usage: { inputTokens: 180, outputTokens: 120 } }
      }
      throw new Error(`fake client: unexpected stage ${req.stage}`)
    },
  }
  return client
}

async function captureTwoSessions(ctx, client, clockAt = BASE) {
  const compactions = [
    { sessionId: 's1', compactionId: 'c-s1', endedOk: true, summary: '会话一摘要：端口固定为 3080', summarySeq: 10, shadowedSeqs: [1, 2], shadowedRange: { start: 1, end: 2 }, summaryModel: 'summarizer-x', provider: 'test-provider' },
    { sessionId: 's2', compactionId: 'c-s2', endedOk: true, summary: '会话二摘要：日志目录是 /var/log/dsm', summarySeq: 12, shadowedSeqs: [3, 4], shadowedRange: { start: 3, end: 4 }, summaryModel: 'summarizer-x', provider: 'test-provider' },
  ]
  const shadowed = {
    s1: [{ seq: 1, role: 'user', text: '记住：端口固定为 3080，以后都这样', source: { kind: 'user' } }, { seq: 2, role: 'assistant', text: '好的' }],
    s2: [{ seq: 3, role: 'user', text: '记住：日志目录是 /var/log/dsm', source: { kind: 'user' } }, { seq: 4, role: 'assistant', text: '收到' }],
  }
  const results = []
  for (const compaction of compactions) {
    results.push(await captureCompaction({
      repo: ctx.repo, config: ctx.config, client, compaction,
      shadowedMessages: shadowed[compaction.sessionId], notes: [], now: clockAt,
    }))
  }
  return results
}

test('v3 e2e: capture → idle dream (balanced) auto-applies L2/L3 with zero user actions, L4 review → accept → recall + injection', async () => {
  const ctx = await tempRepo({ idleMinutes: 0.01, cooldownMinutes: 1, maxCyclesPerDay: 4 })
  const clock = { t: BASE }
  try {
    const client = makeFakeClient(ctx.repo)
    const captures = await captureTwoSessions(ctx, client, clock.t)
    assertEqual(captures.map((r) => r.status).join(','), 'captured,captured')
    let cur = await ctx.repo.readCurrent()
    assertEqual(cur.store.details.length, 2)
    assert(cur.store.details.every((d) => d.evidenceGrade === 'primary'))
    assert(cur.store.details.every((d) => d.source.compactionId === 'c-s1' || d.source.compactionId === 'c-s2'))
    const detailSnapshot = JSON.stringify(cur.store.details)

    const scheduler = new DreamScheduler({
      repo: ctx.repo,
      config: ctx.config,
      runCycle: (opts) => runDreamCycle({ repo: ctx.repo, config: ctx.config, client, trigger: opts.trigger, stages: opts.stages, now: () => clock.t }),
      now: () => clock.t,
      timers: false,
    })

    // before the idle threshold: nothing runs, no model call
    await scheduler.noteActivity({ at: clock.t, kind: 'user', sessionId: 's1' })
    clock.t += 500 // idle threshold is 0.01 * 60000 = 600ms
    let tick = await scheduler.tick(clock.t)
    assertEqual(tick.ran, false)
    assertEqual(tick.reason, 'not-idle')
    assertEqual(client.calls.filter((s) => s !== 'capture').length, 0)

    // after the idle threshold: one automatic cycle chains integrate → distill → generalize
    clock.t = BASE + 601
    tick = await scheduler.tick(clock.t)
    assertEqual(tick.ran, true)
    const result = tick.result
    assertEqual(result.status, 'completed')
    const statuses = Object.fromEntries(result.stages.map((s) => [s.stage, s.status]))
    assertEqual(statuses.integrate, 'applied')
    assertEqual(statuses.distill, 'applied')
    assertEqual(statuses.generalize, 'awaiting_review')
    assertEqual(result.pending.length, 1)
    assertEqual(client.calls.filter((s) => s !== 'capture').join(','), 'integrate,distill,generalize')

    cur = await ctx.repo.readCurrent()
    assertEqual(cur.store.keys.filter((k) => k.status === 'active').length, 2)
    assertEqual(cur.store.experiences.filter((e) => e.status === 'active').length, 2)
    assertEqual(cur.store.capabilities.length, 0, 'unvalidated L4 must not auto-apply in balanced')
    // L1 untouched by dream
    assertEqual(JSON.stringify(cur.store.details), detailSnapshot)
    // user only reviewed the L4 proposal; L2/L3 required zero confirmation
    assertEqual(result.stages.filter((s) => s.status === 'applied').length, 2)

    // one idle period → one cycle; cooldown/no-new-input blocks another
    clock.t += 1000
    const again = await scheduler.tick(clock.t)
    assertEqual(again.ran, false)
    assert(client.calls.filter((s) => s !== 'capture').length === 3)

    // accept the L4 proposal explicitly → active with userAccepted
    const accepted = await acceptProposal({ repo: ctx.repo, dreamId: result.pending[0], now: clock.t })
    assertEqual(accepted.ok, true)
    assertEqual(accepted.status, 'accepted')
    cur = await ctx.repo.readCurrent()
    assertEqual(cur.store.capabilities.length, 1)
    assertEqual(cur.store.capabilities[0].status, 'active')
    assertEqual(cur.store.capabilities[0].userAccepted, true)

    // after cooldown the accepted L4 must NOT trigger a self-perpetuating cycle
    clock.t = (cur.manifest ? cur.revision : 0) + BASE + 2 * 60 * 1000 + 1000
    const later = await scheduler.tick(clock.t)
    assertEqual(later.ran, false)
    assert(later.reason === 'no-new-input' || later.reason === 'cooldown' || later.reason === 'idle-period-used', `unexpected reason ${later.reason}`)
    assertEqual(client.calls.filter((s) => s !== 'capture').length, 3)

    // recall reads the latest revision and finds all layers
    const rec = await recallMemory(ctx.repo, { query: '端口 3080' }, {})
    assert(rec.total >= 3, `expected >=3 hits, got ${rec.total}`)
    assert(rec.items.some((item) => item.layer === 'capability'))
    assert(rec.items.some((item) => item.layer === 'experience'))
    assert(rec.items.some((item) => item.layer === 'key'))

    // injection: layers shown with real counts, within the 12 KiB budget
    const inj = composeInjectionFromStore(cur.store, { revision: cur.revision, config: ctx.config, scopeCtx: {} })
    assert(Buffer.byteLength(inj.text) <= ctx.config.budgets.totalBytes)
    assert(inj.text.includes('<memory_data'))
    assert(inj.text.includes('本地服务启动前同时核对端口与日志目录'))
    const shown = Object.fromEntries(inj.metrics.layers.map((layer) => [layer.layer, layer]))
    assertEqual(shown.capability.shown, 1)
    assertEqual(shown.capability.total, 1)
    assertEqual(shown.experience.shown, 2)
    assertEqual(shown.key.shown, 2)

    // cycles recorded: one auto cycle, usage recorded
    const lastCycle = ctx.repo.coordination.lastCycle()
    assertEqual(lastCycle.trigger, 'idle')
    assertEqual(lastCycle.outcome, 'completed')
    assert(ctx.repo.coordination.usageSince(startOfLocalDay(clock.t)).inputTokens > 0)
  } finally {
    await ctx.dispose()
  }
})

test('v3 e2e: conservative stops at each pending stage; accept continues; stale accept is refused after a new write', async () => {
  const ctx = await tempRepo({ autoMode: 'conservative', idleMinutes: 0.01, cooldownMinutes: 0 })
  const clock = { t: BASE }
  try {
    await seedDetails(ctx.repo, [
      { sessionId: 's1', content: '端口固定为 3080' },
      { sessionId: 's2', content: '日志目录是 /var/log/dsm', kind: 'observation' },
    ])
    const client = makeFakeClient(ctx.repo)
    const run = () => runDreamCycle({ repo: ctx.repo, config: ctx.config, client, trigger: 'manual', now: () => clock.t })

    // stage 1: integrate held for review (conservative never auto-active)
    let r = await run()
    assertEqual(r.status, 'completed')
    assertEqual(r.stages.find((s) => s.stage === 'integrate').status, 'awaiting_review')
    assertEqual(r.pending.length, 1)
    let cur = await ctx.repo.readCurrent()
    assertEqual(cur.store.keys.length, 0, 'nothing is applied before accept')
    let acc = await acceptProposal({ repo: ctx.repo, dreamId: r.pending[0], now: clock.t })
    assertEqual(acc.status, 'accepted')
    cur = await ctx.repo.readCurrent()
    assertEqual(cur.store.keys.filter((k) => k.status === 'active').length, 2)

    // stage 2: distill runs next cycle; still review-only
    r = await run()
    assertEqual(r.stages.find((s) => s.stage === 'integrate').status, 'skipped')
    assertEqual(r.stages.find((s) => s.stage === 'distill').status, 'awaiting_review')
    acc = await acceptProposal({ repo: ctx.repo, dreamId: r.pending[0], now: clock.t })
    assertEqual(acc.status, 'accepted')
    cur = await ctx.repo.readCurrent()
    assertEqual(cur.store.experiences.filter((e) => e.status === 'active').length, 2)

    // stage 3: generalize runs; still review-only
    r = await run()
    assertEqual(r.stages.find((s) => s.stage === 'generalize').status, 'awaiting_review')
    acc = await acceptProposal({ repo: ctx.repo, dreamId: r.pending[0], now: clock.t })
    assertEqual(acc.status, 'accepted')
    cur = await ctx.repo.readCurrent()
    assertEqual(cur.store.capabilities.filter((c) => c.status === 'active').length, 1)

    // nothing left → cycle skipped without any model call
    const callsBefore = client.calls.length
    r = await run()
    assertEqual(r.status, 'skipped')
    assertEqual(client.calls.length, callsBefore)

    // stale accept: new L1 → integrate proposal pending; then another write bumps revision
    const addDetail = async (content, sessionId, now) => {
      const c = await ctx.repo.readCurrent()
      await ctx.repo.commit((draft, cctx) => {
        draft.details.push(makeDetail({
          title: content.slice(0, 50), content, kind: 'decision', quote: content, evidenceGrade: 'primary',
          source: { actor: 'user', sessionId, seq: 5, at: new Date(now).toISOString() },
          scope: { level: 'global' }, tags: ['stale-test'],
        }, { revision: c.revision + 1, now: cctx.now, generatedBy: { kind: 'agent', sessionId, dreamId: null } }))
      }, { reason: 'stale-test', now })
    }
    clock.t += 1000
    await addDetail('补充一：备份目录是 /Volumes/backup', 's3', clock.t)
    r = await run()
    const pendingIntegrate = r.pending
    assert(pendingIntegrate.length === 1, 'expected a pending integrate proposal')
    clock.t += 1000
    await addDetail('补充二：不要把备份目录写进当前仓库', 's4', clock.t)
    const beforeAccept = await ctx.repo.readCurrent()
    const stale = await acceptProposal({ repo: ctx.repo, dreamId: pendingIntegrate[0], now: clock.t })
    assertEqual(stale.ok, false)
    assertEqual(stale.status, 'stale')
    const afterAccept = await ctx.repo.readCurrent()
    assertEqual(afterAccept.revision, beforeAccept.revision)
    assertEqual(afterAccept.store.keys.filter((k) => k.status === 'active').length, 2, 'stale proposal must not change the store')
  } finally {
    await ctx.dispose()
  }
})

test('v3 e2e: missing model, over-budget usage and invalid model output do not write or advance the cursor', async () => {
  const noModel = await tempRepo({ memoryModelProvider: '', memoryModel: '' })
  try {
    await seedDetails(noModel.repo, [{ sessionId: 's1', content: '端口固定为 3080' }, { sessionId: 's2', content: '日志目录是 /var/log/dsm', kind: 'observation' }])
    const client = makeFakeClient(noModel.repo)
    const result = await runDreamCycle({ repo: noModel.repo, config: noModel.config, client, trigger: 'manual' })
    assertEqual(result.status, 'blocked_no_model')
    assertEqual(result.ok, false)
    assertEqual(client.calls.length, 0, 'blocked_no_model must not call the model')
    assertEqual((await noModel.repo.readCurrent()).revision, 2)
  } finally {
    await noModel.dispose()
  }

  const ctx = await tempRepo({})
  const clock = { t: BASE }
  try {
    await seedDetails(ctx.repo, [{ sessionId: 's1', content: '端口固定为 3080' }, { sessionId: 's2', content: '日志目录是 /var/log/dsm', kind: 'observation' }])
    // invalid model output (not JSON) → patch rejected, store + cursor unchanged
    const badClient = { calls: [], async complete() { this.calls.push('bad'); return { text: 'this is not json at all', usage: { inputTokens: 5, outputTokens: 5 } } } }
    const failed = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client: badClient, trigger: 'manual', now: () => clock.t })
    assertEqual(failed.ok, false)
    assertEqual(failed.stages[0].stage, 'integrate')
    assert(failed.stages[0].status === 'failed')
    assertEqual((await ctx.repo.readCurrent()).revision, 2)
    const cursor = ctx.repo.coordination.getDreamCursor()
    assertEqual(cursor.processedDetailIds.length, 0, 'failed patch must not mark L1 as processed')

    // a good patch afterwards succeeds without re-capturing anything
    const good = makeFakeClient(ctx.repo)
    const ok = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client: good, trigger: 'manual', stages: ['integrate'], now: () => clock.t })
    assertEqual(good.calls.join(','), 'integrate')
    assertEqual(ok.stages[0].status, 'applied')
    assertEqual((await ctx.repo.readCurrent()).store.keys.filter((k) => k.status === 'active').length, 2)

    // daily budget exhausted → paused_budget, no model call, no write
    const callsBefore = good.calls.length
    ctx.repo.coordination.addUsage({ at: clock.t, stage: 'integrate', inputTokens: ctx.config.budget.maxDailyInputTokens + 1, outputTokens: 0, dreamId: null })
    const paused = await runDreamCycle({ repo: ctx.repo, config: ctx.config, client: good, trigger: 'manual', now: () => clock.t })
    assertEqual(paused.status, 'paused_budget')
    assertEqual(good.calls.length, callsBefore)
  } finally {
    await ctx.dispose()
  }
})
