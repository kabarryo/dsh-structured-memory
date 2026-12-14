/**
 * Runtime adapter tests (docs/v3/BUILD-CONTRACT.md section F).
 *
 * These tests are independent of the live DSH host and of the capture module:
 * a fake Cordis context dispatches the exact 0.3.0-rc.2 event payloads, the
 * scheduler is a call-recording fake, and compaction capture is injected.
 * Shared leases use the real Coordination SQLite ledger in a temp directory.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, assert, assertEqual } from './lib/harness.mjs'
import { Coordination } from '../src/store/coordination.js'
import { openRepository } from '../src/store/repository.js'
import {
  installSessionEventAdapter,
  collectRunningAgents,
  agentStatusOf,
  agentStateOf,
  registerSessionInjectionContext,
  startupCatchUp,
  isGenuineUserMessage,
  extractUserMessageText,
  pairCompactionEvents,
  buildCompactionFromSessionEvents,
  contentBlocksToText,
} from '../src/adapters/dsh-events.js'

/* ------------------------------- test helpers ---------------------------- */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, { timeout = 1500, interval = 2 } = {}) {
  const started = Date.now()
  while (true) {
    if (await predicate()) return
    if (Date.now() - started > timeout) throw new Error('waitFor timed out')
    await sleep(interval)
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** Minimal Cordis-like context: `.on` registration, `.emit` dispatch, `.get`. */
function makeCtx(services = {}) {
  const handlers = new Map()
  const removed = []
  const ctx = {
    on(name, fn) {
      const entry = { fn, removed: false }
      const list = handlers.get(name) ?? []
      list.push(entry)
      handlers.set(name, list)
      return () => {
        if (entry.removed) return
        entry.removed = true
        removed.push(name)
        const current = handlers.get(name) ?? []
        const index = current.indexOf(entry)
        if (index >= 0) current.splice(index, 1)
      }
    },
    emit(name, ...args) {
      for (const entry of [...(handlers.get(name) ?? [])]) entry.fn(...args)
    },
    get(name) {
      return services[name]
    },
    ...services,
  }
  return {
    ctx,
    emit: (name, ...args) => ctx.emit(name, ...args),
    handlers,
    removed,
    listenerCount: () => [...handlers.values()].reduce((sum, list) => sum + list.length, 0),
  }
}

function makeScheduler() {
  const calls = { noteActivity: [], noteAgentStatus: [], noteTurnStopping: [] }
  return {
    calls,
    noteActivity(args) { calls.noteActivity.push(args) },
    noteAgentStatus(args) { calls.noteAgentStatus.push(args) },
    noteTurnStopping(args) { calls.noteTurnStopping.push(args) },
  }
}

function makeSession(sessionId, { cwd } = {}) {
  const session = {
    id: sessionId,
    header: { id: sessionId, ...(cwd === undefined ? {} : { cwd }) },
    events: [],
    async readEvents() { return session.events },
    _seq: 0,
    _time: 1_700_000_000_000,
  }
  return session
}

function nextEvent(session, type, data, extra = {}) {
  const seq = session._seq
  session._seq += 1
  return { type, seq, time: session._time + seq, data, ...extra }
}

function emitTo(emit, session, event) {
  session.events.push(event)
  emit('session/event', session, event)
}

function startEvent(session, compactionId, turn = 1) {
  return nextEvent(session, 'compaction/start', { compactionId, turn })
}

function summaryEvent(session, compactionId, summary, { shadowedSeqs = [1, 2, 3], provider = 'deepseek', model = 'deepseek-v4-flash', usage = { inputTokens: 10, outputTokens: 5 } } = {}) {
  return nextEvent(session, 'compaction/summary', {
    compactionId,
    summary: Array.isArray(summary) ? summary : [{ type: 'text', text: summary }],
    shadowedRange: { start: 1, end: 3 },
    shadowedSeqs,
    shadowedTokenCount: 123,
    provider,
    model,
    usage,
  })
}

function checkpointEvent(session, compactionId, summary, { sourceEventSeqs = [] } = {}) {
  return nextEvent(session, 'user/message', {
    id: `checkpoint-${compactionId}`,
    role: 'user',
    content: [{ type: 'text', text: `<compacted-summary>${summary}</compacted-summary>` }],
    source: { kind: 'compact-checkpoint', compactionId },
  }, {
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 },
    sourceEventSeqs,
  })
}

function endEvent(session, compactionId, error = undefined, turn = 1) {
  return nextEvent(session, 'compaction/end', {
    compactionId,
    turn,
    ...(error === undefined ? {} : { error }),
  })
}

/** Emit the exact successful DSH compaction event order (start, summary, checkpoint, end). */
function emitCompactionFlow({ emit, session, compactionId, summary = 'RESULT', error = undefined, omitSummary = false, shadowedSeqs = [1, 2, 3] }) {
  const start = startEvent(session, compactionId)
  emitTo(emit, session, start)
  let summaryEventValue = null
  if (!omitSummary) {
    summaryEventValue = summaryEvent(session, compactionId, summary, { shadowedSeqs })
    emitTo(emit, session, summaryEventValue)
    emitTo(emit, session, checkpointEvent(session, compactionId, summary, {
      sourceEventSeqs: [start.seq, summaryEventValue.seq, ...shadowedSeqs],
    }))
  }
  const end = endEvent(session, compactionId, error)
  emitTo(emit, session, end)
  return { start, summaryEvent: summaryEventValue, end }
}

function genuineUserEvent(session, text, { source = { kind: 'user' }, extra = {} } = {}) {
  return nextEvent(session, 'user/message', {
    id: `user-${session._seq}`,
    role: 'user',
    content: Array.isArray(text) ? text : [{ type: 'text', text }],
    source,
  }, { surfaceOp: 'append', ...extra })
}

async function withTempCoordination(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-events-'))
  const coordination = new Coordination(join(dir, 'coordination.db'))
  coordination.open()
  try {
    return await fn(coordination, dir)
  } finally {
    try { coordination.close() } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true })
  }
}

/* ------------------------------- compaction ------------------------------ */

test('v3 dsh-events: successful compaction schedules capture in a microtask without blocking', async () => {
  const { ctx, emit } = makeCtx()
  const scheduler = makeScheduler()
  let clock = 1_800_000_000_000
  const gate = deferred()
  const calls = []
  const adapter = installSessionEventAdapter({
    ctx,
    scheduler,
    now: () => clock,
    onCompaction: (compaction, extra) => {
      calls.push({ compaction, extra })
      return gate.promise
    },
  })
  const session = makeSession('s1')

  const flow = emitCompactionFlow({ emit, session, compactionId: 'cmp-1', summary: 'CHECKPOINT BODY' })

  // Handler returned synchronously: capture has not started during Session.append.
  assertEqual(calls.length, 0, 'capture must not run synchronously inside session/event')
  const h0 = adapter.health()
  assertEqual(h0.lastCompactionId, 'cmp-1')
  assertEqual(h0.lastCompactionStatus, 'scheduled')
  assertEqual(h0.lastCompactionSessionId, 's1')
  assertEqual(h0.pendingCompactions, 0, 'end consumes the pending pair')
  assertEqual(h0.pendingLifecycle, 0)
  assertEqual(h0.failedCompactionsSeen, 0)

  await waitFor(() => calls.length === 1)
  const { compaction, extra } = calls[0]
  assertEqual(compaction.compactionId, 'cmp-1')
  assertEqual(compaction.sessionId, 's1')
  assertEqual(compaction.summary, [{ type: 'text', text: 'CHECKPOINT BODY' }])
  assertEqual(compaction.summarySeq, flow.summaryEvent.seq)
  assertEqual(compaction.shadowedSeqs, [1, 2, 3])
  assertEqual(compaction.shadowedRange, { start: 1, end: 3 })
  assertEqual(compaction.shadowedTokenCount, 123)
  assertEqual(compaction.provider, 'deepseek')
  assertEqual(compaction.model, 'deepseek-v4-flash')
  assertEqual(compaction.summaryModel, 'deepseek-v4-flash')
  assertEqual(compaction.usage, { inputTokens: 10, outputTokens: 5 })
  assertEqual(compaction.endedOk, true)
  assert(compaction.error === undefined, 'successful compaction has no error')
  assertEqual(extra.sessionId, 's1')
  assert(Array.isArray(extra.shadowedMessages), 'extra.shadowedMessages is always an array')
  assert(Array.isArray(extra.events) && extra.events.length === 4, 'extra carries the full live event list')

  // The host handler is not waiting for capture: flush is still pending while
  // the injected capture promise is unresolved.
  const race = await Promise.race([
    adapter.flush().then(() => 'done'),
    new Promise((resolve) => { setTimeout(() => resolve('pending'), 25) }),
  ])
  assertEqual(race, 'pending', 'unresolved capture must not resolve flush')

  clock += 500
  gate.resolve({ ok: true, status: 'captured', detailIds: ['dt-1'], revision: 3 })
  await adapter.flush()

  const h1 = adapter.health()
  assertEqual(h1.lastCompactionStatus, 'captured')
  assertEqual(h1.lastCompactionError, null)
  assertEqual(h1.capturesStarted, 1)
  assertEqual(h1.capturesFinished, 1)
  assertEqual(h1.lastCompactionFinishedAt, clock)
  assertEqual(h1.recentCompactions.length, 1)
  assertEqual(h1.recentCompactions[0].status, 'captured')
  assertEqual(h1.recentCompactions[0].detailIds, ['dt-1'])
  assertEqual(h1.recentCompactions[0].revision, 3)
  adapter.dispose()
})

test('v3 dsh-events: failed compaction/end and missing summary are never captured', async () => {
  const { ctx, emit } = makeCtx()
  const scheduler = makeScheduler()
  const calls = []
  const adapter = installSessionEventAdapter({
    ctx,
    scheduler,
    now: () => 1_800_000_000_000,
    onCompaction: (compaction) => { calls.push(compaction); return { ok: true, status: 'captured' } },
  })
  const session = makeSession('s-fail')

  // (a) summary committed, but compaction/end carries an error.
  emitCompactionFlow({ emit, session, compactionId: 'cmp-err', summary: 'MUST NOT CAPTURE', error: 'summarization failed' })
  // (b) summarization failed before any summary event.
  emitCompactionFlow({ emit, session, compactionId: 'cmp-err2', omitSummary: true, error: 'llm timeout' })
  // (c) a successful end with no summary is not a capturable transaction either.
  emitCompactionFlow({ emit, session, compactionId: 'cmp-nosum', omitSummary: true })

  await adapter.flush()
  await sleep(10)
  assertEqual(calls.length, 0, 'failed/incomplete compactions must not invoke capture')

  const h = adapter.health()
  assertEqual(h.failedCompactionsSeen, 3)
  assertEqual(h.lastCompactionId, 'cmp-nosum')
  assertEqual(h.lastCompactionStatus, 'no-summary')
  assert(h.lastCompactionError !== null, 'no-summary reason is visible')
  assertEqual(h.recentCompactions.length, 3)
  assertEqual(h.recentCompactions[0].status, 'failed-compaction')
  assertEqual(h.recentCompactions[0].error, 'summarization failed')
  assertEqual(h.recentCompactions[1].error, 'llm timeout')
  assertEqual(h.pendingLifecycle, 0)
  adapter.dispose()
})

test('v3 dsh-events: compaction pairing is per session and per compactionId, with out-of-order ends', async () => {
  const { ctx, emit } = makeCtx()
  const scheduler = makeScheduler()
  const captured = []
  const adapter = installSessionEventAdapter({
    ctx,
    scheduler,
    onCompaction: async (compaction) => {
      captured.push(compaction)
      return { ok: true, status: 'captured' }
    },
  })
  const a = makeSession('session-A')
  const b = makeSession('session-B')

  // Interleave two sessions: B's summary ends first; A's summary must survive.
  emitTo(emit, a, startEvent(a, 'a1'))
  emitTo(emit, a, summaryEvent(a, 'a1', 'summary-a1'))
  emitTo(emit, b, startEvent(b, 'b1'))
  emitTo(emit, b, summaryEvent(b, 'b1', 'summary-b1'))
  emitTo(emit, b, endEvent(b, 'b1'))
  emitTo(emit, a, endEvent(a, 'a1'))

  // Same session, two compactions: ids, not arrival order, select the summary.
  emitTo(emit, a, startEvent(a, 'a2'))
  emitTo(emit, a, summaryEvent(a, 'a2', 'summary-a2'))
  emitTo(emit, a, startEvent(a, 'a3'))
  emitTo(emit, a, summaryEvent(a, 'a3', 'summary-a3'))
  emitTo(emit, a, endEvent(a, 'a3'))
  emitTo(emit, a, endEvent(a, 'a2'))

  // A failed attempt for one session does not consume another session's pair.
  emitTo(emit, a, startEvent(a, 'a4'))
  emitTo(emit, a, summaryEvent(a, 'a4', 'summary-a4'))
  emitTo(emit, b, startEvent(b, 'b4'))
  emitTo(emit, b, summaryEvent(b, 'b4', 'summary-b4'))
  emitTo(emit, b, endEvent(b, 'b4', 'boom'))
  emitTo(emit, a, endEvent(a, 'a4'))

  await waitFor(() => captured.length === 5)
  await adapter.flush()
  const byId = new Map(captured.map((item) => [item.compactionId, item]))
  assertEqual(byId.get('a1')?.sessionId, 'session-A')
  assertEqual(byId.get('a1')?.summary[0].text, 'summary-a1')
  assertEqual(byId.get('b1')?.sessionId, 'session-B')
  assertEqual(byId.get('b1')?.summary[0].text, 'summary-b1')
  assertEqual(byId.get('a2')?.summary[0].text, 'summary-a2')
  assertEqual(byId.get('a3')?.summary[0].text, 'summary-a3')
  assertEqual(byId.get('a4')?.summary[0].text, 'summary-a4')
  assert(!byId.has('b4'), 'failed b4 must never be captured')
  const h = adapter.health()
  assertEqual(h.pendingLifecycle, 0)
  assertEqual(h.failedCompactionsSeen, 1)
  assertEqual(h.capturesStarted, 5)
  adapter.dispose()
})

test('v3 dsh-events: capture failure and throwing executors stay visible but never break the adapter', async () => {
  const { ctx, emit } = makeCtx()
  const scheduler = makeScheduler()
  let mode = 'result-error'
  const adapter = installSessionEventAdapter({
    ctx,
    scheduler,
    now: () => 1_810_000_000_000,
    onCompaction: () => {
      if (mode === 'throw') throw new Error('executor exploded')
      return { ok: false, status: 'error', error: 'model exploded' }
    },
  })
  const session = makeSession('s-errors')
  emitCompactionFlow({ emit, session, compactionId: 'cmp-e1' })
  await adapter.flush()
  let h = adapter.health()
  assertEqual(h.lastCompactionStatus, 'error')
  assertEqual(h.lastCaptureError, 'model exploded')
  assertEqual(h.recentCompactions[0].error, 'model exploded')

  mode = 'throw'
  emitCompactionFlow({ emit, session, compactionId: 'cmp-e2' })
  await adapter.flush()
  h = adapter.health()
  assertEqual(h.lastCompactionId, 'cmp-e2')
  assertEqual(h.lastCompactionStatus, 'error')
  assertEqual(h.lastCaptureError, 'executor exploded')
  assertEqual(h.capturesFinished, 2)
  adapter.dispose()
})

test('v3 dsh-events: compaction capture defaults to a safe no-op when no executor is configured', async () => {
  const { ctx, emit } = makeCtx()
  const scheduler = makeScheduler()
  const adapter = installSessionEventAdapter({ ctx, scheduler, now: () => 1_820_000_000_000 })
  const session = makeSession('s-default')
  emitCompactionFlow({ emit, session, compactionId: 'cmp-default' })
  await adapter.flush()
  const h = adapter.health()
  assertEqual(h.capturesStarted, 1)
  assertEqual(h.capturesFinished, 1)
  assertEqual(h.lastCompactionStatus, 'unhandled')
  assertEqual(h.lastCaptureError, null)
  adapter.dispose()
})

test('v3 dsh-events: a listener attached after summary still recovers the pair from the committed log at end', async () => {
  // Simulate a plugin hot reload between compaction/summary and compaction/end:
  // the in-memory pending map is empty, but the summary is already durable.
  const { ctx, emit } = makeCtx()
  const session = makeSession('s-late')
  const start = startEvent(session, 'cmp-late')
  emitTo(emit, session, start)
  const summary = summaryEvent(session, 'cmp-late', 'LATE SUMMARY')
  emitTo(emit, session, summary)
  emitTo(emit, session, checkpointEvent(session, 'cmp-late', 'LATE SUMMARY', { sourceEventSeqs: [start.seq, summary.seq] }))

  const captured = []
  const scheduler = makeScheduler()
  const adapter = installSessionEventAdapter({
    ctx,
    scheduler,
    onCompaction: async (compaction) => {
      captured.push(compaction)
      return { ok: true, status: 'captured' }
    },
  })
  const end = endEvent(session, 'cmp-late')
  emitTo(emit, session, end)
  await adapter.flush()
  await waitFor(() => captured.length === 1)
  assertEqual(captured[0].compactionId, 'cmp-late')
  assertEqual(captured[0].sessionId, 's-late')
  assertEqual(captured[0].summary, [{ type: 'text', text: 'LATE SUMMARY' }])
  assertEqual(captured[0].summarySeq, summary.seq)
  assertEqual(adapter.health().lastCompactionStatus, 'captured')
  assertEqual(adapter.health().failedCompactionsSeen, 0)
  adapter.dispose()
})

/* --------------------------- pure event helpers -------------------------- */

test('v3 dsh-events: isGenuineUserMessage accepts only appended kind:user messages', () => {
  const base = {
    type: 'user/message',
    seq: 1,
    time: 10,
    surfaceOp: 'append',
    data: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } },
  }
  assertEqual(isGenuineUserMessage(base), true)
  assertEqual(isGenuineUserMessage({ ...base, data: { ...base.data, source: { kind: 'user', rpcId: 'rpc-1', clientTimeZone: 'Asia/Shanghai' } } }), true)

  const notGenuine = [
    { ...base, data: { ...base.data, source: { kind: 'compact-checkpoint', compactionId: 'c1' } } },
    { ...base, data: { ...base.data, source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'dsh-structured-memory', text: 'x' }] } } },
    { ...base, data: { ...base.data, source: { kind: 'plugin:dsh-structured-memory', form: 'recall' } } },
    { ...base, data: { ...base.data, source: { kind: 'schedule' } } },
    { ...base, data: { ...base.data, source: { kind: 'user' } }, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } },
    { ...base, data: { ...base.data, source: undefined } },
    { ...base, data: { ...base.data, role: 'assistant' } },
    { ...base, type: 'assistant/message' },
    { ...base, type: 'tool/result' },
    null,
  ]
  for (const event of notGenuine) assertEqual(isGenuineUserMessage(event), false)

  assertEqual(extractUserMessageText(base), 'hello')
  const multi = {
    ...base,
    data: {
      ...base.data,
      content: [{ type: 'text', text: 'line one' }, { type: 'image', attachmentId: 'a' }, { type: 'text', text: 'line two' }],
    },
  }
  assertEqual(extractUserMessageText(multi), 'line one\nline two')
  assertEqual(extractUserMessageText(base.data), 'hello')
  assertEqual(extractUserMessageText({ ...base, data: { ...base.data, content: 'plain string' } }), 'plain string')
  assertEqual(contentBlocksToText([{ type: 'text', text: 'x' }, 'y']), 'x\ny')
  assertEqual(contentBlocksToText(null), '')
})

test('v3 dsh-events: pairCompactionEvents / buildCompactionFromSessionEvents select only successful pairs', () => {
  const session = makeSession('s-pure')
  const events = []
  const push = (event) => { events.push(event); return event }
  push(startEvent(session, 'c1'))
  push(summaryEvent(session, 'c1', 'first'))
  push(checkpointEvent(session, 'c1', 'first'))
  push(endEvent(session, 'c1'))
  push(startEvent(session, 'c2'))
  push(summaryEvent(session, 'c2', 'failed'))
  push(endEvent(session, 'c2', 'nope'))
  const s3 = summaryEvent(session, 'c3', [{ type: 'text', text: 'third' }])
  push(startEvent(session, 'c3'))
  push(s3)
  push(endEvent(session, 'c3'))
  push(startEvent(session, 'c4'))
  push(summaryEvent(session, 'c4', 'no end yet'))

  const pairs = pairCompactionEvents(events, 's-pure')
  assertEqual(pairs.map((item) => item.compactionId), ['c1', 'c2', 'c3'])
  assertEqual(pairs.map((item) => item.endedOk), [true, false, true])
  assertEqual(pairs[1].error, 'nope')
  assertEqual(pairs[0].summarySeq, 1)
  assertEqual(pairs[2].summary, [{ type: 'text', text: 'third' }])
  assertEqual(pairs[0].sessionId, 's-pure')

  const lastSuccess = buildCompactionFromSessionEvents(session, events)
  assertEqual(lastSuccess?.compactionId, 'c3')
  assertEqual(buildCompactionFromSessionEvents('s-pure', events)?.compactionId, 'c3')
  assertEqual(buildCompactionFromSessionEvents(session, events.slice(4, 7)), null, 'only a failed pair yields null')
  assertEqual(buildCompactionFromSessionEvents(session, []), null)
  // An end with no matching summary is recorded as failed/endedOk:false.
  const noSummary = pairCompactionEvents([{ seq: 0, type: 'compaction/end', data: { compactionId: 'lonely' } }], 's-pure')
  assertEqual(noSummary.length, 1)
  assertEqual(noSummary[0].endedOk, false)
})

/* ------------------------------ user activity ---------------------------- */

test('v3 dsh-events: only genuine user messages notify scheduler and onUserMessage', async () => {
  const { ctx, emit } = makeCtx()
  const scheduler = makeScheduler()
  const userMessages = []
  const activities = []
  const adapter = installSessionEventAdapter({
    ctx,
    scheduler,
    now: () => 1_830_000_000_000,
    onUserMessage: (info) => { userMessages.push(info) },
    onActivity: (info) => { activities.push(info) },
  })
  const session = makeSession('s-user', { cwd: '/tmp/ws' })
  emitTo(emit, session, nextEvent(session, 'turn/start', { turn: 3 }))

  // Synthetic user-role messages: checkpoint, runtime context, plugin recall.
  const checkpoint = checkpointEvent(session, 'c-cp', 'checkpoint text', { sourceEventSeqs: [0, 1] })
  emitTo(emit, session, checkpoint)
  emitTo(emit, session, nextEvent(session, 'user/message', {
    id: 'rc-1', role: 'user', content: [{ type: 'text', text: '<system-reminder>context</system-reminder>' }],
    source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'dsh-structured-memory', text: 'mem' }] },
  }, { surfaceOp: 'append' }))
  emitTo(emit, session, nextEvent(session, 'user/message', {
    id: 'recall-1', role: 'user', content: [{ type: 'text', text: 'remembered text' }],
    source: { kind: 'plugin:dsh-structured-memory', form: 'recall' },
  }, { surfaceOp: 'append' }))

  assertEqual(scheduler.calls.noteActivity.length, 0, 'injected messages are not user activity')
  assertEqual(userMessages.length, 0)
  assertEqual(activities.length, 0)

  const real = genuineUserEvent(session, '请记住：以后用中文回答')
  real.time = 12_345
  emitTo(emit, session, real)

  assertEqual(scheduler.calls.noteActivity.length, 1)
  assertEqual(scheduler.calls.noteActivity[0], { at: 12_345, kind: 'user', sessionId: 's-user' })
  assertEqual(userMessages.length, 1)
  assertEqual(userMessages[0].sessionId, 's-user')
  assertEqual(userMessages[0].text, '请记住：以后用中文回答')
  assertEqual(userMessages[0].seq, real.seq)
  assertEqual(userMessages[0].turn, 3)
  assertEqual(userMessages[0].time, 12_345)
  assertEqual(userMessages[0].event, real)
  assertEqual(activities.length, 1)
  assertEqual(activities[0].kind, 'user')
  assertEqual(activities[0].sessionId, 's-user')
  assertEqual(activities[0].scopeCtx, { workspace: '/tmp/ws', project: { root: '/tmp/ws' } })
  assertEqual(adapter.health().userMessagesSeen, 1)

  // After turn/end there is no open turn: the next genuine message gets turn null.
  emitTo(emit, session, nextEvent(session, 'turn/end', { turn: 3, reason: { kind: 'completed' } }))
  emitTo(emit, session, genuineUserEvent(session, 'second message'))
  await adapter.flush()
  assertEqual(userMessages.length, 2)
  assertEqual(userMessages[1].turn, null)
  assertEqual(userMessages[1].text, 'second message')
  assertEqual(scheduler.calls.noteActivity.length, 2)
  adapter.dispose()
})

/* --------------------------------- agents -------------------------------- */

test('v3 dsh-events: agent/status running acquires a shared lease and idle releases it', async () => {
  await withTempCoordination(async (coordination) => {
    const agent = {
      id: 'agent-1',
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      session: { id: 'agent-1', header: { id: 'agent-1', cwd: '/tmp/ws' } },
    }
    const { ctx, emit } = makeCtx({ agents: { list: () => [agent] } })
    const scheduler = makeScheduler()
    const activities = []
    let clock = 1_840_000_000_000
    const adapter = installSessionEventAdapter({
      ctx,
      scheduler,
      getRepo: () => ({ coordination }),
      onActivity: (info) => { activities.push(info) },
      now: () => clock,
    })
    await adapter.flush()
    assertEqual(coordination.activeLeases({ kind: 'agent' }).length, 0, 'idle agent holds no lease')

    scheduler.calls.noteActivity.length = 0
    scheduler.calls.noteAgentStatus.length = 0
    agent.status = 'running'
    emit('agent/status', { agent, status: 'running' })
    await adapter.flush()

    const leases = coordination.activeLeases({ kind: 'agent' })
    assertEqual(leases.length, 1)
    assertEqual(leases[0].holder, `agent:${process.pid}:agent-1`)
    assertEqual(leases[0].kind, 'agent')
    assertEqual(leases[0].sessionId, 'agent-1')
    assert(leases[0].expiresAt > leases[0].acquiredAt)
    assertEqual(scheduler.calls.noteAgentStatus, [{ agentId: 'agent-1', status: 'running' }])
    assertEqual(scheduler.calls.noteActivity, [{ at: clock, kind: 'agent', sessionId: 'agent-1' }])
    assert(activities.some((entry) => entry.kind === 'agent' && entry.sessionId === 'agent-1' && entry.status === 'running'))
    assertEqual(adapter.health().activeLeases.length, 1)

    // Waking input may leave status idle while the inbox still holds work: the
    // adapter treats that as active and keeps the agent lease.
    agent.status = 'idle'
    agent.inbox.nextTurn = [{ id: 'queued-1' }]
    clock += 10
    emit('agent/status', { agent, status: 'idle' })
    await adapter.flush()
    assertEqual(coordination.activeLeases({ kind: 'agent' }).length, 1, 'inbox-active agent keeps its lease')
    assertEqual(scheduler.calls.noteAgentStatus.at(-1), { agentId: 'agent-1', status: 'inbox' })

    agent.inbox.nextTurn = []
    clock += 10
    emit('agent/status', { agent, status: 'idle' })
    await adapter.flush()
    assertEqual(coordination.activeLeases({ kind: 'agent' }).length, 0)
    assertEqual(scheduler.calls.noteAgentStatus.at(-1), { agentId: 'agent-1', status: 'idle' })
    assertEqual(adapter.health().activeLeases.length, 0)
    adapter.dispose()
  })
})

test('v3 dsh-events: running-agent lease is renewed by the unref heartbeat', async () => {
  await withTempCoordination(async (coordination) => {
    const agent = {
      id: 'agent-hb',
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      session: { id: 'agent-hb', header: { id: 'agent-hb' } },
    }
    const { ctx, emit } = makeCtx({ agents: { list: () => [agent] } })
    const scheduler = makeScheduler()
    const adapter = installSessionEventAdapter({
      ctx,
      scheduler,
      getRepo: () => ({ coordination }),
      leaseTtlMs: 1000,
      heartbeatMs: 40,
    })
    agent.status = 'running'
    emit('agent/status', { agent, status: 'running' })
    await adapter.flush()
    const first = coordination.activeLeases({ kind: 'agent' })[0]
    assert(first !== undefined)
    // Wait long enough for at least one heartbeat, then evaluate expiry at a
    // future instant just past the original TTL. Without renewal the lease
    // (acquiredAt + ttl) would already be expired there.
    await sleep(160)
    const renewed = coordination.activeLeases({ kind: 'agent', now: first.acquiredAt + 1100 })
    assertEqual(renewed.length, 1, 'heartbeat must extend the lease past its original TTL')
    assert(renewed[0].expiresAt > first.expiresAt, 'expiresAt must move forward')

    agent.status = 'idle'
    emit('agent/status', { agent, status: 'idle' })
    await adapter.flush()
    assertEqual(coordination.activeLeases({ kind: 'agent' }).length, 0)
    adapter.dispose()
  })
})

test('v3 dsh-events: resyncAgents reconciles running/inbox agents on install and releases departed ones', async () => {
  await withTempCoordination(async (coordination) => {
    const makeAgent = (id, status, inbox = []) => ({
      id,
      status,
      inbox: { nextTurn: inbox, nextStep: [] },
      session: { id, header: { id, cwd: '/tmp/ws' } },
    })
    let agents = [makeAgent('r1', 'running'), makeAgent('i1', 'idle', [{ id: 'pending' }]), makeAgent('z1', 'idle')]
    const { ctx } = makeCtx({ agents: { list: () => agents } })
    const scheduler = makeScheduler()
    const adapter = installSessionEventAdapter({
      ctx,
      scheduler,
      getRepo: () => ({ coordination }),
      now: () => 1_850_000_000_000,
    })
    await adapter.flush()

    const leased = coordination.activeLeases({ kind: 'agent' }).map((lease) => lease.sessionId).sort()
    assertEqual(leased, ['i1', 'r1'], 'running and inbox-active agents get leases; idle z1 does not')
    const running = collectRunningAgents(ctx)
    assertEqual(running.map((item) => item.id), ['r1', 'i1'])
    assertEqual(running.map((item) => item.status), ['running', 'inbox'])
    assertEqual(running.map((item) => item.inbox), [0, 1])
    const summary = agentStatusOf(ctx)
    assertEqual(summary.anyActive, true)
    assertEqual(summary.running, ['r1'])
    assertEqual(summary.inbox, ['i1'])
    assertEqual(agentStateOf({ id: 'x', status: 'running' })?.status, 'running')
    assertEqual(agentStateOf({ id: 'x', status: 'idle', inbox: [{ id: 'm' }] })?.status, 'inbox')
    assertEqual(agentStateOf({ id: 'x', status: 'idle' })?.active, false)

    assert(scheduler.calls.noteAgentStatus.some((call) => call.agentId === 'r1' && call.status === 'running'))
    assert(scheduler.calls.noteAgentStatus.some((call) => call.agentId === 'i1' && call.status === 'inbox'))
    assert(scheduler.calls.noteAgentStatus.some((call) => call.agentId === 'z1' && call.status === 'idle'))

    const resynced = await adapter.resyncAgents()
    assertEqual(resynced.map((item) => item.id), ['r1', 'i1'])

    // r1 stops and is removed, i1's inbox drains, z1 is already idle.
    agents = [makeAgent('i1', 'idle')]
    await adapter.resyncAgents()
    await adapter.flush()
    assertEqual(coordination.activeLeases({ kind: 'agent' }).length, 0)
    assertEqual(collectRunningAgents(ctx).length, 0)
    assertEqual(agentStatusOf(ctx).anyActive, false)
    assert(scheduler.calls.noteAgentStatus.some((call) => call.agentId === 'r1' && call.status === 'idle'))
    assertEqual(scheduler.calls.noteAgentStatus.at(-1), { agentId: 'r1', status: 'idle' })
    adapter.dispose()
  })
})

test('v3 dsh-events: agent/turn-stopping only notes activity (no leases, no model work)', async () => {
  const stuck = deferred()
  const scheduler = makeScheduler()
  scheduler.noteActivity = (args) => { scheduler.calls.noteActivity.push(args); return stuck.promise }
  const activities = []
  const userMessages = []
  const compactions = []
  const { ctx, emit } = makeCtx()
  const adapter = installSessionEventAdapter({
    ctx,
    scheduler,
    now: () => 222,
    onActivity: (info) => { activities.push(info) },
    onUserMessage: (info) => { userMessages.push(info) },
    onCompaction: (compaction) => { compactions.push(compaction) },
  })
  const agent = { id: 'ts-1', status: 'running', session: { id: 'ts-1', header: { id: 'ts-1', cwd: '/tmp/ws' } } }
  const returned = emit('agent/turn-stopping', { agent, turn: 7, signal: {} })
  assert(returned === undefined, 'turn-stopping handler is synchronous and returns void')
  assertEqual(scheduler.calls.noteActivity, [{ at: 222, kind: 'turn-stopping', sessionId: 'ts-1' }])
  assertEqual(scheduler.calls.noteTurnStopping, [{ agentId: 'ts-1' }])
  assertEqual(scheduler.calls.noteAgentStatus.length, 0)
  assertEqual(activities.length, 1)
  assertEqual(activities[0].kind, 'turn-stopping')
  assertEqual(activities[0].turn, 7)
  assertEqual(activities[0].scopeCtx, { workspace: '/tmp/ws', project: { root: '/tmp/ws' } })
  assertEqual(userMessages.length, 0)
  assertEqual(compactions.length, 0)
  assertEqual(adapter.health().activeLeases.length, 0)
  assertEqual(adapter.health().failedCompactionsSeen, 0)
  adapter.dispose()
})

/* ----------------------- systemPrompt.context injection ------------------ */

function makeSystemPrompt() {
  const state = { definition: null, disposed: false }
  const systemPrompt = {
    context(definition) {
      state.definition = definition
      return () => { state.disposed = true }
    },
  }
  return { systemPrompt, state }
}

function makePins() {
  const store = new Map()
  const calls = []
  return {
    store,
    calls,
    get(sessionId) { return store.get(sessionId) ?? null },
    pin(sessionId, revision) { calls.push({ sessionId, revision }); store.set(sessionId, { revision, pinnedAt: Date.now() }) },
    refresh(sessionId, revision) { calls.push({ sessionId, revision }); store.set(sessionId, { revision, pinnedAt: Date.now() }) },
    clear(sessionId) { store.delete(sessionId) },
    clearAll() { store.clear() },
  }
}

test('v3 dsh-events: systemPrompt.context returns the cached snapshot and pins the first revision', async () => {
  const { systemPrompt, state } = makeSystemPrompt()
  const { ctx } = makeCtx({ systemPrompt })
  const pins = makePins()
  const snapshots = new Map([['s1', { revision: 7, text: 'MEMORY-S1', metrics: { totalBytes: 9 } }]])
  const refreshCalls = []
  const injection = registerSessionInjectionContext({
    ctx,
    pins,
    getSnapshot: (sessionId) => snapshots.get(sessionId) ?? null,
    refreshSnapshot: async (sessionId) => {
      refreshCalls.push(sessionId)
      const snapshot = snapshots.get(sessionId) ?? { revision: 3, text: `REFRESHED-${sessionId}`, metrics: { totalBytes: 9 } }
      snapshots.set(sessionId, snapshot)
      return snapshot
    },
    sessionIdOf: (context) => context?.session?.id ?? null,
  })
  assert(state.definition !== null, 'systemPrompt.context registered')
  assertEqual(state.definition.name, 'dsh-structured-memory')
  assertEqual(state.definition.order, 130)
  assertEqual(state.definition.interpolate, false)
  assertEqual(typeof state.definition.text, 'function')
  assertEqual(injection.health().installed, true)

  // Cached snapshot is returned synchronously; first use pins its revision.
  assertEqual(state.definition.text({ session: { id: 's1' } }), 'MEMORY-S1')
  assertEqual(pins.get('s1')?.revision, 7)
  assertEqual(pins.calls.length, 1)
  assertEqual(state.definition.text({ session: { id: 's1' } }), 'MEMORY-S1')
  assertEqual(pins.calls.length, 1, 'later calls do not repin')
  assertEqual(refreshCalls.length, 0)

  // Missing session is ignored: no snapshot lookup, no pin, no refresh.
  assertEqual(state.definition.text({}), '')
  assertEqual(state.definition.text(null), '')
  assertEqual(pins.calls.length, 1)

  // No memory (empty text with real metrics) still pins the revision and returns ''.
  snapshots.set('s2', { revision: 2, text: '', metrics: { totalBytes: 0 } })
  assertEqual(state.definition.text({ session: { id: 's2' } }), '')
  assertEqual(pins.get('s2')?.revision, 2)

  // Cold session: returns '' for this assembly, refreshes asynchronously, then serves.
  assertEqual(state.definition.text({ session: { id: 's3' } }), '')
  assertEqual(refreshCalls.includes('s3'), true)
  await waitFor(() => state.definition.text({ session: { id: 's3' } }) === 'REFRESHED-s3')
  assertEqual(pins.get('s3')?.revision, 3)
  assertEqual(injection.health().refreshesFinished >= 1, true)

  injection.dispose()
  assertEqual(state.disposed, true)
  assertEqual(state.definition.text({ session: { id: 's1' } }), '', 'disposed provider returns empty text')
})

test('v3 dsh-events: systemPrompt.context follows pin refresh and never throws', async () => {
  const { systemPrompt, state } = makeSystemPrompt()
  const { ctx } = makeCtx({ systemPrompt })
  const pins = makePins()
  const snapshots = new Map([['s1', { revision: 1, text: 'OLD', metrics: { totalBytes: 3 } }]])
  let refreshCalls = 0
  const injection = registerSessionInjectionContext({
    ctx,
    pins,
    getSnapshot: (sessionId) => snapshots.get(sessionId) ?? null,
    refreshSnapshot: async (sessionId) => { refreshCalls += 1; return snapshots.get(sessionId) },
    sessionIdOf: (context) => context?.session?.id ?? null,
  })
  assertEqual(state.definition.text({ session: { id: 's1' } }), 'OLD')
  assertEqual(pins.get('s1')?.revision, 1)
  // Explicit refresh moves the pin and the plugin has the new snapshot cached.
  pins.refresh('s1', 2)
  snapshots.set('s1', { revision: 2, text: 'NEW', metrics: { totalBytes: 3 } })
  assertEqual(state.definition.text({ session: { id: 's1' } }), 'NEW')
  assertEqual(pins.get('s1')?.revision, 2)
  assertEqual(refreshCalls, 0, 'an aligned cached snapshot needs no async refresh')
  injection.dispose()

  // getSnapshot throws, refresh rejects, pin throws: every call still returns ''.
  const second = makeSystemPrompt()
  const { ctx: ctx2 } = makeCtx({ systemPrompt: second.systemPrompt })
  const badPins = {
    get: () => null,
    pin: () => { throw new Error('pin store broken') },
  }
  const broken = registerSessionInjectionContext({
    ctx: ctx2,
    pins: badPins,
    getSnapshot: () => { throw new Error('snapshot exploded') },
    refreshSnapshot: async () => { throw new Error('refresh exploded') },
    sessionIdOf: (context) => context?.session?.id ?? null,
  })
  assertEqual(second.state.definition.text({ session: { id: 's1' } }), '')
  await sleep(10)
  assertEqual(second.state.definition.text({ session: { id: 's1' } }), '')
  assert(broken.health().errors >= 1)
  broken.dispose()

  // No systemPrompt service: safe no-op registration.
  const { ctx: bareCtx } = makeCtx()
  const bare = registerSessionInjectionContext({
    ctx: bareCtx,
    pins: makePins(),
    getSnapshot: () => null,
    refreshSnapshot: async () => null,
  })
  assertEqual(bare.health().installed, false)
  bare.dispose()
})

/* --------------------------------- startup ------------------------------- */

test('v3 dsh-events: startupCatchUp forwards services, client, now and onCompaction to catchUpCompactions', async () => {
  const sessionQuery = { listSessions: async () => [] }
  const sessionPersistence = { list: async () => [] }
  const { ctx } = makeCtx({ sessionQuery, sessionPersistence })
  const calls = []
  const fakeCatchUp = async (args) => {
    calls.push(args)
    return {
      recovered: 2,
      scanned: 5,
      unavailable: false,
      errors: [],
      details: [{ sessionId: 's1', compactionId: 'c1', status: 'captured' }, { sessionId: 's2', compactionId: 'c2', status: 'captured' }],
    }
  }
  const onCompaction = () => ({ ok: true, status: 'captured' })
  const repo = { id: 'repo' }
  const config = { memoryDir: '/tmp/memory' }
  const client = { complete: async () => ({ text: 'x' }) }
  const result = await startupCatchUp({
    ctx,
    getRepo: () => repo,
    getConfig: () => config,
    client,
    now: () => 12_345,
    onCompaction,
    catchUp: fakeCatchUp,
  })
  assertEqual(result.recovered, 2)
  assertEqual(result.scanned, 5)
  assertEqual(result.unavailable, false)
  assertEqual(result.details.length, 2)
  assertEqual(calls.length, 1)
  const args = calls[0]
  assertEqual(args.repo, repo)
  assertEqual(args.config, config)
  assertEqual(args.client, client)
  assertEqual(args.sessionQuery, sessionQuery)
  assertEqual(args.sessionPersistence, sessionPersistence)
  assertEqual(args.now, 12_345)
  assertEqual(args.onCompaction, onCompaction)
})

test('v3 dsh-events: startupCatchUp reports unavailable without services and errors without throwing', async () => {
  const fakeCatchUp = async () => ({ recovered: 0, scanned: 0, unavailable: false, errors: [], details: [] })
  // Both services missing: catch-up must report unavailable rather than pretend.
  const { ctx: bareCtx } = makeCtx()
  const unavailable = await startupCatchUp({
    ctx: bareCtx,
    getRepo: () => ({ id: 'repo' }),
    getConfig: () => ({}),
    catchUp: fakeCatchUp,
  })
  assertEqual(unavailable.unavailable, true)
  assertEqual(unavailable.recovered, 0)
  assertEqual(unavailable.scanned, 0)
  assert(Array.isArray(unavailable.errors))
  assert(Array.isArray(unavailable.details))

  // sessionPersistence alone is enough to attempt catch-up.
  const persistence = { list: async () => [] }
  const { ctx: persistenceCtx } = makeCtx({ sessionPersistence: persistence })
  const fallback = await startupCatchUp({
    ctx: persistenceCtx,
    getRepo: () => ({ id: 'repo' }),
    getConfig: () => ({}),
    catchUp: async (args) => {
      assertEqual(args.sessionQuery, null)
      assertEqual(args.sessionPersistence, persistence)
      return { recovered: 1, scanned: 2, unavailable: false, errors: [], details: [{ compactionId: 'c1' }] }
    },
  })
  assertEqual(fallback.recovered, 1)
  assertEqual(fallback.unavailable, false)

  // A catchUp implementation that throws is contained in errors.
  const throwCtx = makeCtx({ sessionQuery: { listSessions: async () => [] } }).ctx
  const failed = await startupCatchUp({
    ctx: throwCtx,
    getRepo: () => ({ id: 'repo' }),
    getConfig: () => ({}),
    catchUp: async () => { throw new Error('catchup exploded') },
  })
  assertEqual(failed.recovered, 0)
  assertEqual(failed.unavailable, false)
  assertEqual(failed.errors.length, 1)
  assertEqual(failed.errors[0].message, 'catchup exploded')

  // Repository failure also reports unavailable/error instead of throwing.
  const repoFailed = await startupCatchUp({
    ctx: makeCtx({ sessionQuery: {} }).ctx,
    getRepo: async () => { throw new Error('no repo') },
    getConfig: () => ({}),
    catchUp: fakeCatchUp,
  })
  assertEqual(repoFailed.unavailable, true)
  assert(repoFailed.errors.length === 1)
})

/* ------------------- real capture module integration --------------------- */

test('v3 dsh-events: live compaction shape is accepted by the real capture module', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-events-live-'))
  let repo = null
  let adapter = null
  try {
    const config = { memoryDir: dir }
    repo = await openRepository({ config, root: dir })
    const { ctx, emit } = makeCtx()
    adapter = installSessionEventAdapter({
      ctx,
      getRepo: () => repo,
      getConfig: () => config,
      now: () => 1_700_000_000_000,
      onCompaction: async (compaction, extra) => {
        const { captureCompaction } = await import('../src/adapters/compaction-capture.js')
        return captureCompaction({
          repo,
          config,
          client: null,
          compaction,
          shadowedMessages: extra.shadowedMessages,
          notes: [],
          now: 1_700_000_000_000,
        })
      },
    })
    const session = makeSession('s-live-real', { cwd: '/tmp/ws' })
    emitTo(emit, session, genuineUserEvent(session, 'Please remember: use SQLite for coordination'))
    emitTo(emit, session, nextEvent(session, 'assistant/message', {
      turn: 1, step: 1,
      message: {
        id: 'assistant-1', role: 'assistant',
        content: [{ type: 'text', text: 'Noted.' }],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4-flash' },
      },
      stream: [],
    }))
    emitCompactionFlow({ emit, session, compactionId: 'cmp-live-real', summary: 'Decision: use SQLite for coordination', shadowedSeqs: [0, 1] })
    await adapter.flush()

    const health = adapter.health()
    assertEqual(health.lastCompactionStatus, 'checkpoint', 'no memory model -> checkpoint fallback')
    assertEqual(health.lastCaptureError, null)
    assertEqual(health.recentCompactions[0].detailIds.length, 1)
    const current = await repo.readCurrent()
    assertEqual(current.store.details.length, 1)
    assertEqual(current.store.details[0].source?.compactionId, 'cmp-live-real')
    assertEqual(current.store.details[0].evidenceGrade, 'checkpoint')
    assertEqual(repo.coordination.hasCompaction('s-live-real', 'cmp-live-real'), true)
  } finally {
    try { adapter?.dispose() } catch { /* ignore */ }
    try { repo?.close() } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true })
  }
})

test('v3 dsh-events: startupCatchUp with the real capture module recovers a missed successful compaction', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-events-catchup-'))
  let repo = null
  try {
    const config = { memoryDir: dir }
    repo = await openRepository({ config, root: dir })
    const events = [
      { seq: 0, time: 1_700_000_000_000, type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'we chose SQLite' }], source: { kind: 'user' } }, surfaceOp: 'append' },
      { seq: 1, time: 1_700_000_000_001, type: 'compaction/start', data: { compactionId: 'cmp-catch-real', turn: null } },
      { seq: 2, time: 1_700_000_000_002, type: 'compaction/summary', data: { compactionId: 'cmp-catch-real', summary: [{ type: 'text', text: 'Catch-up summary body' }], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 10, provider: 'deepseek', model: 'deepseek-v4-flash' } },
      { seq: 3, time: 1_700_000_000_003, type: 'compaction/end', data: { compactionId: 'cmp-catch-real', turn: null } },
    ]
    const sessionQuery = {
      async listSessions() { return [{ header: { id: 's-catch-real' }, live: false, persisted: true }] },
      async listEvents(sessionId) {
        return events.map((event) => ({ sessionId, seq: event.seq, type: event.type, time: event.time, surface: 'log-only' }))
      },
      async readSession() { return { session: { id: 's-catch-real' }, inheritedEventCount: 0, events } },
    }
    const { ctx } = makeCtx({ sessionQuery })
    const seen = []
    const result = await startupCatchUp({
      ctx,
      getRepo: () => repo,
      getConfig: () => config,
      client: null,
      now: () => 1_700_000_000_000,
      onCompaction: async (compaction, extra) => {
        seen.push({ compaction, extra })
        const { captureCompaction } = await import('../src/adapters/compaction-capture.js')
        return captureCompaction({
          repo,
          config,
          client: null,
          compaction,
          shadowedMessages: extra.shadowedMessages,
          notes: [],
          now: 1_700_000_000_000,
        })
      },
    })
    assertEqual(result.unavailable, false)
    assertEqual(result.recovered, 1)
    assertEqual(result.errors.length, 0)
    assertEqual(result.details.length, 1)
    assertEqual(result.details[0].compactionId, 'cmp-catch-real')
    assertEqual(seen.length, 1)
    assertEqual(seen[0].compaction.sessionId, 's-catch-real')
    assertEqual(seen[0].extra.source, 'catchup')
    assert(Array.isArray(seen[0].extra.shadowedMessages))
    const current = await repo.readCurrent()
    assertEqual(current.store.details.length, 1)
    assertEqual(current.store.details[0].source?.compactionId, 'cmp-catch-real')
    assertEqual(repo.coordination.hasCompaction('s-catch-real', 'cmp-catch-real'), true)
  } finally {
    try { repo?.close() } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true })
  }
})

/* --------------------------------- dispose ------------------------------- */

test('v3 dsh-events: dispose removes every listener, releases leases and is idempotent', async () => {
  await withTempCoordination(async (coordination) => {
    const agent = {
      id: 'agent-dispose',
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      session: { id: 'agent-dispose', header: { id: 'agent-dispose' } },
    }
    const { ctx, emit, listenerCount } = makeCtx({ agents: { list: () => [agent] } })
    const scheduler = makeScheduler()
    const adapter = installSessionEventAdapter({ ctx, scheduler, getRepo: () => ({ coordination }) })
    assert(listenerCount() >= 3, 'session/event, agent/status, agent/turn-stopping listeners registered')
    assertEqual(listenerCount(), 7)
    agent.status = 'running'
    emit('agent/status', { agent, status: 'running' })
    await adapter.flush()
    assertEqual(coordination.activeLeases({ kind: 'agent' }).length, 1)

    adapter.dispose()
    assertEqual(listenerCount(), 0, 'every ctx.on disposer was called')
    assertEqual(coordination.activeLeases({ kind: 'agent' }).length, 0, 'held leases are released on dispose')
    const health = adapter.health()
    assertEqual(health.disposed, true)
    assertEqual(health.activeLeases.length, 0)
    assertEqual(health.listeners, 0)

    // Events after dispose are no-ops (no listeners left, no calls).
    const before = scheduler.calls.noteAgentStatus.length
    emit('agent/status', { agent, status: 'idle' })
    emit('session/event', makeSession('s-after'), genuineUserEvent(makeSession('s-after'), 'ignored'))
    await sleep(5)
    assertEqual(scheduler.calls.noteAgentStatus.length, before)
    adapter.dispose() // idempotent
    assertEqual(adapter.health().disposed, true)
  })
})
