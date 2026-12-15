/**
 * dsh-structured-memory v3 — DSH 0.3.0-rc.2 runtime adapter.
 *
 * This module is the only place that talks to DSH host events and services.
 * The verified API shapes are recorded in docs/v3/M0-runtime-verification.md.
 *
 * Design constraints (plan §1.1, §5.2; build contract section F):
 *   - `session/event` listeners run synchronously inside `Session.append()`;
 *     they only pair events in memory and schedule capture in a microtask.
 *     Compaction never waits for capture-extract.
 *   - A failed `compaction/end` (with `error`) never calls capture.
 *   - Only a genuine human `user/message` (`source.kind === 'user'`, appended,
 *     not a checkpoint/runtime-context/plugin injection) is user activity.
 *   - `agent/status`, `agent/turn-stopping`, and inbox notifications only note
 *     activity / maintain shared leases; no model calls, no memory writes.
 *   - `systemPrompt.context` text callbacks are synchronous and side-effect
 *     free: they return a cached, session-pinned snapshot and never throw.
 */

import { mergeScopeContexts, scopeSignature } from '../retrieval/inject.js'

const DEFAULT_LEASE_TTL_MS = 90_000
const DEFAULT_HEARTBEAT_MS = 30_000
const DEFAULT_MAX_PENDING = 256
const DEFAULT_PENDING_TTL_MS = 10 * 60_000
const DEFAULT_MAX_RECENT = 16
const DEFAULT_MAX_TURN_TRACK = 1024
const DEFAULT_CONTEXT_NAME = 'dsh-structured-memory'
const DEFAULT_CONTEXT_ORDER = 130
const REFRESH_COOLDOWN_MS = 2_000

/* ----------------------------------------------------------------------- */
/* small generic helpers                                                    */
/* ----------------------------------------------------------------------- */

function messageOf(error) {
  if (error === null || error === undefined) return null
  return error instanceof Error ? error.message : String(error)
}

function isThenable(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function'
}

function swallow(value) {
  if (isThenable(value)) {
    try { value.then(undefined, () => {}) } catch { /* ignore */ }
  }
  return value
}

function toDisposer(value) {
  if (typeof value === 'function') return value
  if (value !== null && typeof value === 'object' && typeof value.dispose === 'function') {
    return () => { try { value.dispose() } catch { /* ignore */ } }
  }
  return () => {}
}

function getService(ctx, name) {
  if (ctx === null || ctx === undefined) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value
    }
  } catch { /* service may not be active yet */ }
  try {
    const value = ctx[name]
    if (value !== undefined && value !== null) return value
  } catch { /* ignore */ }
  return undefined
}

/* ----------------------------------------------------------------------- */
/* pure event / message helpers (exported for tests and the M0 report)      */
/* ----------------------------------------------------------------------- */

/**
 * Flatten model-facing content blocks to plain text.
 * DSH 0.3.0-rc.2 `UserMessage.content` is `ContentBlock[]`; text blocks are
 * `{type:'text', text}`. Strings are accepted defensively for older fixtures.
 * @param {unknown} content
 * @returns {string}
 */
export function contentBlocksToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') {
      if (block.length > 0) parts.push(block)
    } else if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      if (block.text.length > 0) parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * Extract plain text from a `session/event` `user/message` event (or a bare
 * `UserMessage` value).
 * @param {unknown} eventOrMessage
 * @returns {string}
 */
export function extractUserMessageText(eventOrMessage) {
  if (eventOrMessage === null || typeof eventOrMessage !== 'object') return ''
  const message = eventOrMessage.type === 'user/message' ? eventOrMessage.data : eventOrMessage
  if (message === null || typeof message !== 'object') return ''
  return contentBlocksToText(message.content)
}

/**
 * Whether a session event is a genuine human prompt.
 *
 * DSH 0.3.0-rc.2 constructs direct prompts as `UserMessage` with
 * `source.kind === 'user'` (the browser path adds `rpcId`, but its kind is
 * still `'user'`). Synthetic user-role messages carry their own kinds:
 * `compact-checkpoint`, `runtime-context` (runtime context snapshots),
 * `plugin:*` (v2 fallback recall), schedule, goal, skill, and others. A
 * genuine prompt also enters the surface as `append`; checkpoint messages use
 * `{op:'replace'}`.
 * @param {unknown} event
 * @returns {boolean}
 */
export function isGenuineUserMessage(event) {
  if (event === null || typeof event !== 'object') return false
  if (event.type !== 'user/message') return false
  const data = event.data
  if (data === null || typeof data !== 'object') return false
  if (data.role !== 'user') return false
  const source = data.source
  if (source === null || typeof source !== 'object') return false
  if (source.kind !== 'user') return false
  const op = event.surfaceOp
  if (op !== undefined && op !== 'append') return false
  return true
}

function sessionIdOfSession(session) {
  if (typeof session === 'string') return session.length > 0 ? session : null
  if (session === null || typeof session !== 'object') return null
  for (const value of [session.id, session.sessionId, session.header?.id]) {
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

/**
 * Resolve the session id for one prompt-assembly context. `context.session.id`
 * is the authoritative DSH 0.3.0-rc.2 shape; `sessionIdOf` may override it.
 * @param {unknown} context
 * @param {((context: unknown) => string | null | undefined) | null} [sessionIdOf]
 * @returns {string | null}
 */
export function sessionIdOfContext(context, sessionIdOf = null) {
  if (context === null || context === undefined) return null
  if (typeof sessionIdOf === 'function') {
    try {
      const value = sessionIdOf(context)
      if (typeof value === 'string' && value.length > 0) return value
    } catch { /* fall through */ }
  }
  const fromSession = sessionIdOfSession(context.session)
  if (fromSession !== null) return fromSession
  if (typeof context.sessionId === 'string' && context.sessionId.length > 0) return context.sessionId
  if (typeof context.agent?.id === 'string' && context.agent.id.length > 0) return context.agent.id
  return null
}

function scopeCtxOfSession(session) {
  if (session === null || session === undefined) return null
  const cwd = session.header?.cwd ?? session.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) return null
  return { workspace: cwd, project: { root: cwd } }
}

function scopeCtxOfAgent(agent) {
  if (agent === null || agent === undefined) return null
  const cwd = agent.cwd ?? agent.session?.header?.cwd ?? agent.session?.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) return null
  return { workspace: cwd, project: { root: cwd } }
}

function inboxCountOf(agent) {
  if (agent === null || agent === undefined) return 0
  const inbox = agent.inbox
  if (inbox === null || inbox === undefined) return 0
  if (Array.isArray(inbox)) return inbox.length
  let count = 0
  if (Array.isArray(inbox.nextTurn)) count += inbox.nextTurn.length
  if (Array.isArray(inbox.nextStep)) count += inbox.nextStep.length
  if (typeof inbox.pending === 'number' && Number.isFinite(inbox.pending)) count = Math.max(count, inbox.pending)
  return count
}

function listAgents(ctx) {
  if (ctx === null || ctx === undefined) return []
  try {
    if (Array.isArray(ctx.agents)) return ctx.agents
  } catch { /* ignore */ }
  const service = getService(ctx, 'agents')
  if (Array.isArray(service)) return service
  try {
    if (service !== null && service !== undefined && typeof service.list === 'function') {
      const list = service.list()
      if (Array.isArray(list)) return list
    }
  } catch { /* ignore */ }
  try {
    const direct = ctx.agents
    if (Array.isArray(direct)) return direct
    if (direct !== null && direct !== undefined && typeof direct.list === 'function') {
      const list = direct.list()
      if (Array.isArray(list)) return list
    }
  } catch { /* ignore */ }
  return []
}

/**
 * Pure snapshot of one live agent's activity state.
 *
 * `Agent.status` in DSH 0.3.0-rc.2 is `'idle' | 'running'`; the inbox is
 * `agent.inbox.nextTurn` / `agent.inbox.nextStep`. Both running drivers and
 * pending inbox work guard idle dreaming.
 * @param {unknown} agent
 * @param {'idle'|'running'|undefined} [overrideStatus]
 * @returns {{id:string|null, sessionId:string|null, status:'running'|'inbox'|'idle',
 *   running:boolean, inboxPending:boolean, inboxCount:number, active:boolean}|null}
 */
export function agentStateOf(agent, overrideStatus = undefined) {
  if (agent === null || typeof agent !== 'object') return null
  const id = typeof agent.id === 'string' && agent.id.length > 0
    ? agent.id
    : (typeof agent.sessionId === 'string' && agent.sessionId.length > 0 ? agent.sessionId : sessionIdOfSession(agent))
  const sessionId = typeof agent.session?.id === 'string' && agent.session.id.length > 0
    ? agent.session.id
    : (typeof agent.sessionId === 'string' && agent.sessionId.length > 0 ? agent.sessionId : id)
  if (id === null && sessionId === null) return null
  const inboxCount = inboxCountOf(agent)
  const running = overrideStatus !== undefined ? overrideStatus === 'running' : agent.status === 'running'
  const inboxPending = !running && inboxCount > 0
  const status = running ? 'running' : (inboxPending ? 'inbox' : 'idle')
  return {
    id: id ?? sessionId,
    sessionId: sessionId ?? id,
    status,
    running,
    inboxPending,
    inboxCount,
    active: running || inboxPending,
  }
}

/**
 * Status summary over all live agents known to `ctx.agents.list()`.
 * @param {unknown} ctx
 * @returns {{agents: Array<object>, active: Array<object>, running: string[],
 *   inbox: string[], anyActive: boolean}}
 */
export function agentStatusOf(ctx) {
  const agents = []
  for (const agent of listAgents(ctx)) {
    const state = agentStateOf(agent, agent?.status)
    if (state !== null) agents.push(state)
  }
  const active = agents.filter((entry) => entry.active)
  return {
    agents,
    active,
    running: active.filter((entry) => entry.status === 'running').map((entry) => entry.id),
    inbox: active.filter((entry) => entry.status === 'inbox').map((entry) => entry.id),
    anyActive: active.length > 0,
  }
}

/**
 * Running and/or inbox-active agents in the current process, suitable as the
 * DreamScheduler `localAgents` guard and for startup reconciliation.
 * @param {unknown} ctx
 * @returns {Array<{id:string, sessionId:string, status:'running'|'inbox', running:boolean, inbox:number}>}
 */
export function collectRunningAgents(ctx) {
  return agentStatusOf(ctx).active.map((entry) => ({
    id: entry.id,
    sessionId: entry.sessionId,
    status: entry.status,
    running: entry.running,
    inbox: entry.inboxCount,
  }))
}

/* ----------------------------------------------------------------------- */
/* compaction event pairing (pure)                                          */
/* ----------------------------------------------------------------------- */

function copyRange(range) {
  if (range === null || typeof range !== 'object') return range ?? null
  const out = {}
  if (range.start !== undefined) out.start = range.start
  if (range.end !== undefined) out.end = range.end
  return out
}

/**
 * Build the compaction record the capture module consumes from one paired
 * lifecycle. `endedOk` is true only when `compaction/end` exists without an
 * `error` and a `compaction/summary` exists for the same compactionId.
 * @param {{sessionId?:string|null, startEvent?:object|null, summaryEvent?:object|null, endEvent?:object|null}} parts
 * @returns {object|null}
 */
export function buildCompactionRecord({ sessionId = null, startEvent = null, summaryEvent = null, endEvent = null } = {}) {
  if (endEvent === null || endEvent === undefined) return null
  const endData = endEvent.data ?? {}
  const summaryData = summaryEvent?.data ?? null
  if (summaryData === null && endEvent.data?.compactionId === undefined) return null
  const compactionId = summaryData?.compactionId ?? endData.compactionId ?? null
  if (typeof compactionId !== 'string' || compactionId.length === 0) return null
  const hasSummary = summaryData !== null
  const error = endData.error === undefined || endData.error === null || endData.error === ''
    ? null
    : String(endData.error)
  const endedOk = error === null
  const shadowedSeqs = Array.isArray(summaryData?.shadowedSeqs) ? [...summaryData.shadowedSeqs] : []
  const record = {
    compactionId,
    sessionId: sessionId ?? summaryEvent?.sessionId ?? endEvent?.sessionId ?? null,
    summary: hasSummary ? summaryData.summary : undefined,
    summarySeq: summaryEvent?.seq ?? null,
    shadowedSeqs,
    shadowedRange: copyRange(summaryData?.shadowedRange),
    shadowedTokenCount: summaryData?.shadowedTokenCount ?? null,
    provider: summaryData?.provider ?? null,
    model: summaryData?.model ?? null,
    summaryModel: summaryData?.model ?? summaryData?.summaryModel ?? null,
    maxTokens: summaryData?.maxTokens,
    usage: summaryData?.usage,
    endedOk: endedOk && hasSummary,
    error: error ?? undefined,
    startSeq: startEvent?.seq ?? null,
    ...(startEvent?.data?.sourceCommandId === undefined ? {} : { sourceCommandId: startEvent.data.sourceCommandId }),
    ...(startEvent?.data?.turn === undefined ? {} : { turn: startEvent.data.turn }),
  }
  if (!hasSummary) record.endedOk = false
  if (record.maxTokens === undefined) delete record.maxTokens
  if (record.usage === undefined) delete record.usage
  if (record.error === undefined) delete record.error
  return record
}

/**
 * Pair `compaction/start`, `compaction/summary`, and `compaction/end` events
 * by compactionId, in `compaction/end` order. Failed attempts are included
 * with `endedOk:false`; the capture path must filter them out.
 * @param {Array<object>} events full session events `{seq,type,time,data,...}`
 * @param {string|null} [sessionId]
 * @returns {Array<object>}
 */
export function pairCompactionEvents(events, sessionId = null) {
  if (!Array.isArray(events)) return []
  const open = new Map()
  const out = []
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const data = event.data ?? {}
    const compactionId = data.compactionId
    if (typeof compactionId !== 'string' || compactionId.length === 0) continue
    if (event.type === 'compaction/start') {
      const entry = open.get(compactionId) ?? {}
      entry.startEvent = event
      open.set(compactionId, entry)
    } else if (event.type === 'compaction/summary') {
      const entry = open.get(compactionId) ?? {}
      entry.summaryEvent = event
      open.set(compactionId, entry)
    } else if (event.type === 'compaction/end') {
      const entry = open.get(compactionId) ?? {}
      open.delete(compactionId)
      const record = buildCompactionRecord({
        sessionId: sessionId ?? entry.summaryEvent?.sessionId ?? event.sessionId ?? null,
        startEvent: entry.startEvent ?? null,
        summaryEvent: entry.summaryEvent ?? null,
        endEvent: event,
      })
      if (record !== null) out.push(record)
    }
  }
  return out
}

/**
 * Thin helper: the last successful compaction in a full event list, or null.
 * Used by catch-up/doctor code and tests. `session` may be a Session object
 * (its `.id` is used) or a session id string.
 * @param {unknown} session
 * @param {Array<object>} events
 * @returns {object|null}
 */
export function buildCompactionFromSessionEvents(session, events) {
  const sid = sessionIdOfSession(session)
  const pairs = pairCompactionEvents(events, sid)
  for (let index = pairs.length - 1; index >= 0; index -= 1) {
    const item = pairs[index]
    if (item.endedOk === true && item.summary !== undefined && item.summary !== null) return item
  }
  return null
}

/* ----------------------------------------------------------------------- */
/* collectSessionEvents: full live log for splitShadowedMessages            */
/* ----------------------------------------------------------------------- */

async function collectSessionEvents(ctx, session, sessionId) {
  try {
    if (session !== null && session !== undefined && typeof session.readEvents === 'function') {
      const events = await session.readEvents()
      if (Array.isArray(events)) return events
    }
  } catch { /* fall through */ }
  try {
    if (session !== null && session !== undefined && typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
    }
  } catch { /* fall through */ }
  try {
    const sessionQuery = getService(ctx, 'sessionQuery')
    if (sessionQuery !== null && sessionQuery !== undefined && typeof sessionQuery.readSession === 'function') {
      const snapshot = await sessionQuery.readSession(sessionId)
      if (Array.isArray(snapshot?.events)) return snapshot.events
    }
  } catch { /* fall through */ }
  return []
}

/* ----------------------------------------------------------------------- */
/* installSessionEventAdapter                                              */
/* ----------------------------------------------------------------------- */

/**
 * Install the DSH host event adapter.
 *
 * @param {object} options
 * @param {object} options.ctx Cordis root context (`on`, optional `get`, `agents`, `systemPrompt`)
 * @param {(() => object | Promise<object>) | object} [options.getRepo] repository provider
 * @param {(() => object | Promise<object>) | object} [options.getConfig] config provider
 * @param {object} [options.scheduler] DreamScheduler (noteActivity/noteAgentStatus/noteTurnStopping)
 * @param {(compaction:object, extra:object) => unknown} [options.onCompaction]
 *   async capture executor; receives the paired compaction and
 *   `{sessionId, session, events, shadowedMessages, notes, source:'live'}`.
 *   When omitted, the adapter dynamically imports `./compaction-capture.js`
 *   and calls `captureCompaction` (requires getRepo/getConfig); with neither
 *   it is a no-op and health records `unhandled`.
 * @param {(info:object) => unknown} [options.onUserMessage] genuine user message callback
 * @param {(info:object) => unknown} [options.onActivity] activity notification callback
 * @param {() => number} [options.now]
 * @param {object} [options.client] optional model client for the default capture path
 * @param {() => object | Promise<object>} [options.getClient]
 * @param {(sessionId:string) => unknown} [options.getNotes]
 * @param {number} [options.leaseTtlMs]
 * @param {number} [options.heartbeatMs]
 * @param {number} [options.maxPending]
 * @param {number} [options.pendingTtlMs]
 * @param {number} [options.maxRecent]
 * @returns {{dispose:()=>void, health:()=>object, resyncAgents:()=>Promise<Array<object>>, flush:()=>Promise<void>}}
 */
export function installSessionEventAdapter(options = {}) {
  const opts = options ?? {}
  const { ctx, scheduler } = opts
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const nowMs = () => {
    try {
      const value = Number(now())
      return Number.isFinite(value) ? value : Date.now()
    } catch { return Date.now() }
  }
  const leaseTtlMs = Number.isFinite(Number(opts.leaseTtlMs)) && Number(opts.leaseTtlMs) > 0
    ? Number(opts.leaseTtlMs)
    : DEFAULT_LEASE_TTL_MS
  const heartbeatMs = Number.isFinite(Number(opts.heartbeatMs)) && Number(opts.heartbeatMs) > 0
    ? Math.max(5, Number(opts.heartbeatMs))
    : DEFAULT_HEARTBEAT_MS
  const maxPending = Number.isFinite(Number(opts.maxPending)) && Number(opts.maxPending) > 0
    ? Number(opts.maxPending)
    : DEFAULT_MAX_PENDING
  const pendingTtlMs = Number.isFinite(Number(opts.pendingTtlMs)) && Number(opts.pendingTtlMs) > 0
    ? Number(opts.pendingTtlMs)
    : DEFAULT_PENDING_TTL_MS
  const maxRecent = Number.isFinite(Number(opts.maxRecent)) && Number(opts.maxRecent) > 0
    ? Number(opts.maxRecent)
    : DEFAULT_MAX_RECENT

  const state = {
    disposed: false,
    disposers: [],
    pending: new Set(),
    agentChains: new Map(),
    coordination: null,
    coordinationPromise: null,
    leases: new Map(),
    lastRepoError: null,
    lastLeaseError: null,
    lastSchedulerError: null,
    lastCaptureError: null,
    lastHandlerError: null,
    lastActivityError: null,
    lastEventAt: null,
    lastEventType: null,
    lastUserMessageAt: null,
    lastUserMessageSessionId: null,
    lastAgentStatus: null,
    lastTurnStoppingAt: null,
    lastCompactionId: null,
    lastCompactionSessionId: null,
    lastCompactionStatus: null,
    lastCompactionAt: null,
    lastCompactionFinishedAt: null,
    lastCompactionError: null,
    recent: [],
    pendingCompactions: new Map(), // sessionId -> Map<compactionId, {startEvent?, summaryEvent?, updatedAt}>
    turns: new Map(), // sessionId -> open turn number
    listenerErrors: [],
    capturesStarted: 0,
    capturesFinished: 0,
    compactionsSeen: 0,
    failedCompactionsSeen: 0,
    userMessagesSeen: 0,
  }

  /* ----------------------------- tracking ------------------------------ */

  function track(value) {
    if (!isThenable(value)) return Promise.resolve(value)
    const tracked = Promise.resolve(value).catch((error) => {
      state.lastAsyncError = messageOf(error)
    }).finally(() => {
      state.pending.delete(tracked)
    })
    state.pending.add(tracked)
    return tracked
  }

  async function flush() {
    for (let guard = 0; guard < 1000; guard += 1) {
      if (state.pending.size === 0) return
      await Promise.allSettled([...state.pending])
    }
  }

  /* --------------------- repository / coordination --------------------- */

  async function resolveRepo() {
    try {
      const value = typeof opts.getRepo === 'function' ? await opts.getRepo() : opts.getRepo
      return value ?? null
    } catch (error) {
      state.lastRepoError = messageOf(error)
      return null
    }
  }

  async function resolveConfig() {
    try {
      const value = typeof opts.getConfig === 'function' ? await opts.getConfig() : opts.getConfig
      return value ?? {}
    } catch { return {} }
  }

  state.coordinationPromise = (async () => {
    const repo = await resolveRepo()
    const coordination = repo?.coordination ?? null
    state.coordination = coordination
    return coordination
  })()
  track(state.coordinationPromise)

  /* ------------------------- scheduler / callbacks --------------------- */

  function callScheduler(method, args) {
    if (scheduler === null || scheduler === undefined) return
    let fn
    try { fn = scheduler[method] } catch { return }
    if (typeof fn !== 'function') return
    try {
      const result = fn.call(scheduler, args)
      if (isThenable(result)) swallow(result)
    } catch (error) {
      state.lastSchedulerError = messageOf(error)
    }
  }

  function callOnUserMessage(info) {
    if (typeof opts.onUserMessage !== 'function') return
    try {
      const result = opts.onUserMessage(info)
      if (isThenable(result)) {
        track(Promise.resolve(result).catch((error) => {
          state.lastHandlerError = messageOf(error)
        }))
      }
    } catch (error) {
      state.lastHandlerError = messageOf(error)
    }
  }

  function callOnActivity(info) {
    if (typeof opts.onActivity !== 'function') return
    try {
      const result = opts.onActivity(info)
      if (isThenable(result)) swallow(result)
    } catch (error) {
      state.lastActivityError = messageOf(error)
    }
  }

  /* ------------------------------ leases ------------------------------- */

  function enqueueAgentOp(agentId, task) {
    const previous = state.agentChains.get(agentId) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(task).catch((error) => {
      state.lastLeaseError = messageOf(error)
    })
    state.agentChains.set(agentId, run)
    track(run)
    // Drop the chain slot once this operation settles (the last one wins).
    Promise.resolve(run).finally(() => {
      if (state.agentChains.get(agentId) === run) state.agentChains.delete(agentId)
    }).catch(() => {})
    return run
  }

  function stopLeaseTimer(lease) {
    if (lease?.timer === undefined || lease?.timer === null) return
    try { clearInterval(lease.timer) } catch { /* ignore */ }
    try { lease.timer.unref?.() } catch { /* ignore */ }
  }

  function leaseHolder(agentId) {
    return `agent:${process.pid}:${agentId}`
  }

  function ensureLease(info) {
    const agentId = String(info?.id ?? info?.agentId ?? '')
    if (agentId.length === 0) return Promise.resolve()
    const sessionId = info?.sessionId ?? agentId
    return enqueueAgentOp(agentId, async () => {
      if (state.disposed) return
      const coordination = state.coordination ?? await state.coordinationPromise
      if (coordination === null || coordination === undefined || state.disposed) return
      const existing = state.leases.get(agentId)
      if (existing !== undefined) {
        try {
          coordination.renewLease(existing.leaseId, { ttlMs: leaseTtlMs })
          return
        } catch (error) {
          state.lastLeaseError = messageOf(error)
          stopLeaseTimer(existing)
          state.leases.delete(agentId)
        }
      }
      const holder = leaseHolder(agentId)
      let acquired
      try {
        acquired = coordination.acquireLease({
          holder,
          kind: 'agent',
          sessionId,
          ttlMs: leaseTtlMs,
        })
      } catch (error) {
        state.lastLeaseError = messageOf(error)
        return
      }
      if (acquired === null || acquired === undefined || typeof acquired.id !== 'string') return
      const lease = {
        agentId,
        sessionId,
        holder,
        leaseId: acquired.id,
        acquiredAt: acquired.acquiredAt ?? nowMs(),
        ttlMs: leaseTtlMs,
        timer: null,
      }
      lease.timer = setInterval(() => {
        if (state.disposed) return
        try {
          const current = state.coordination
          if (current !== null && current !== undefined) {
            current.renewLease(lease.leaseId, { ttlMs: leaseTtlMs })
          }
        } catch (error) {
          state.lastLeaseError = messageOf(error)
        }
      }, heartbeatMs)
      try { lease.timer.unref?.() } catch { /* ignore */ }
      state.leases.set(agentId, lease)
    })
  }

  function releaseLease(agentId, { silent = false } = {}) {
    const key = String(agentId)
    return enqueueAgentOp(key, async () => {
      const lease = state.leases.get(key)
      if (lease === undefined) return
      stopLeaseTimer(lease)
      state.leases.delete(key)
      try {
        const coordination = state.coordination ?? await state.coordinationPromise
        coordination?.releaseLease?.(lease.leaseId)
      } catch (error) {
        if (!silent) state.lastLeaseError = messageOf(error)
      }
    })
  }

  /* --------------------------- compaction pairing ---------------------- */

  function prunePending() {
    const cutoff = nowMs() - pendingTtlMs
    let total = 0
    for (const [sessionId, map] of [...state.pendingCompactions]) {
      for (const [compactionId, entry] of [...map]) {
        if (!Number.isFinite(entry.updatedAt) || entry.updatedAt < cutoff) map.delete(compactionId)
      }
      if (map.size === 0) state.pendingCompactions.delete(sessionId)
      else total += map.size
    }
    if (total <= maxPending) return
    // Bounded memory: evict the oldest records across all sessions.
    const flat = []
    for (const [sessionId, map] of state.pendingCompactions) {
      for (const [compactionId, entry] of map) flat.push({ sessionId, compactionId, updatedAt: entry.updatedAt })
    }
    flat.sort((left, right) => left.updatedAt - right.updatedAt)
    let excess = flat.length - maxPending
    for (const item of flat) {
      if (excess <= 0) break
      const map = state.pendingCompactions.get(item.sessionId)
      if (map?.delete(item.compactionId)) excess -= 1
      if (map !== undefined && map.size === 0) state.pendingCompactions.delete(item.sessionId)
    }
  }

  function pendingEntry(sessionId, compactionId) {
    let map = state.pendingCompactions.get(sessionId)
    if (map === undefined) {
      map = new Map()
      state.pendingCompactions.set(sessionId, map)
    }
    let entry = map.get(compactionId)
    if (entry === undefined) {
      entry = { updatedAt: nowMs() }
      map.set(compactionId, entry)
    }
    entry.updatedAt = nowMs()
    return entry
  }

  function takePendingEntry(sessionId, compactionId) {
    const map = state.pendingCompactions.get(sessionId)
    if (map === undefined) return null
    const entry = map.get(compactionId) ?? null
    map.delete(compactionId)
    if (map.size === 0) state.pendingCompactions.delete(sessionId)
    return entry
  }

  function pendingSummaryCount() {
    let count = 0
    for (const map of state.pendingCompactions.values()) {
      for (const entry of map.values()) if (entry.summaryEvent !== undefined) count += 1
    }
    return count
  }

  function pushRecent(record) {
    state.recent.push(record)
    while (state.recent.length > maxRecent) state.recent.shift()
    return record
  }

  function updateRecent(sessionId, compactionId, patch) {
    for (let index = state.recent.length - 1; index >= 0; index -= 1) {
      const entry = state.recent[index]
      if (entry.compactionId === compactionId && entry.sessionId === sessionId) {
        Object.assign(entry, patch)
        return entry
      }
    }
    return null
  }

  function setLastCompaction(record, patch) {
    if (record.compactionId !== state.lastCompactionId) return
    state.lastCompactionStatus = patch.status ?? state.lastCompactionStatus
    state.lastCompactionError = patch.error ?? null
    if (patch.finishedAt !== undefined) state.lastCompactionFinishedAt = patch.finishedAt
  }

  function recordFailedCompaction(sessionId, compaction) {
    state.failedCompactionsSeen += 1
    state.lastCompactionId = compaction.compactionId
    state.lastCompactionSessionId = sessionId
    state.lastCompactionStatus = compaction.error ? 'failed-compaction' : 'no-summary'
    state.lastCompactionError = compaction.error ?? (compaction.summary === undefined ? 'compaction/end succeeded without a summary' : null)
    state.lastCompactionAt = nowMs()
    state.lastCompactionFinishedAt = nowMs()
    pushRecent({
      sessionId,
      compactionId: compaction.compactionId,
      summarySeq: compaction.summarySeq ?? null,
      at: state.lastCompactionAt,
      status: state.lastCompactionStatus,
      error: state.lastCompactionError,
      finishedAt: state.lastCompactionFinishedAt,
    })
  }

  function scheduleCompactionCapture(compaction, session) {
    const capturedAt = nowMs()
    state.capturesStarted += 1
    state.lastCompactionId = compaction.compactionId
    state.lastCompactionSessionId = compaction.sessionId
    state.lastCompactionStatus = 'scheduled'
    state.lastCompactionError = null
    state.lastCompactionAt = capturedAt
    state.lastCompactionFinishedAt = null
    const recent = pushRecent({
      sessionId: compaction.sessionId,
      compactionId: compaction.compactionId,
      summarySeq: compaction.summarySeq ?? null,
      at: capturedAt,
      status: 'scheduled',
      error: null,
      finishedAt: null,
    })
    // Never run capture in the append call stack: the host must return from
    // compaction immediately. The microtask starts our async task only.
    const task = Promise.resolve().then(async () => {
      let result
      try {
        result = await executeCompactionCapture(compaction, session)
      } catch (error) {
        result = { ok: false, status: 'error', error: messageOf(error) }
      }
      const finishedAt = nowMs()
      const status = statusOfCaptureResult(result)
      const error = result !== null && typeof result === 'object' && typeof result.error === 'string' && result.error.length > 0
        ? result.error
        : (status === 'error' ? 'capture failed' : null)
      state.capturesFinished += 1
      state.lastCaptureError = status === 'error' ? error : null
      state.lastCompactionFinishedAt = finishedAt
      recent.status = status
      recent.error = error
      recent.finishedAt = finishedAt
      if (result !== null && typeof result === 'object') {
        if (Array.isArray(result.detailIds)) recent.detailIds = [...result.detailIds]
        if (result.revision !== undefined) recent.revision = result.revision
      }
      if (compaction.compactionId === state.lastCompactionId) {
        state.lastCompactionStatus = status
        state.lastCompactionError = error
      }
    })
    track(task)
  }

  function statusOfCaptureResult(result) {
    if (result === null || typeof result !== 'object') return 'captured'
    if (typeof result.status === 'string' && result.status.length > 0) return result.status
    if (result.ok === false) return 'error'
    if (result.ok === true) return 'captured'
    return 'captured'
  }

  async function prepareCaptureInfo(compaction, session) {
    const sessionId = compaction.sessionId
    const events = await collectSessionEvents(ctx, session, sessionId)
    let shadowedMessages = []
    if (events.length > 0 && Array.isArray(compaction.shadowedSeqs) && compaction.shadowedSeqs.length > 0) {
      try {
        const captureModule = await import('./compaction-capture.js')
        if (typeof captureModule.splitShadowedMessages === 'function') {
          shadowedMessages = captureModule.splitShadowedMessages(sessionId, events, compaction.shadowedSeqs) ?? []
        }
      } catch { /* capture module unavailable; pass no shadowed messages */ }
    }
    let notes = []
    if (typeof opts.getNotes === 'function') {
      try { notes = (await opts.getNotes(sessionId)) ?? [] } catch { notes = [] }
    }
    return {
      sessionId,
      session,
      events,
      shadowedMessages: Array.isArray(shadowedMessages) ? shadowedMessages : [],
      notes: Array.isArray(notes) ? notes : [],
      source: 'live',
    }
  }

  async function executeCompactionCapture(compaction, session) {
    const extra = await prepareCaptureInfo(compaction, session)
    if (typeof opts.onCompaction === 'function') {
      return await opts.onCompaction(compaction, extra)
    }
    // No injected executor: default to the capture module when we have a repo
    // or config to wire it; otherwise this adapter only observes (no-op).
    if (opts.getRepo === undefined && opts.getConfig === undefined) {
      return { ok: false, status: 'unhandled' }
    }
    const [repo, config] = await Promise.all([resolveRepo(), resolveConfig()])
    if (repo === null) return { ok: false, status: 'error', error: state.lastRepoError ?? 'repository unavailable' }
    let client = opts.client ?? null
    if (client === null && typeof opts.getClient === 'function') {
      try { client = (await opts.getClient()) ?? null } catch { client = null }
    }
    const captureModule = await import('./compaction-capture.js')
    if (typeof captureModule.captureCompaction !== 'function') {
      return { ok: false, status: 'error', error: 'capture module does not export captureCompaction' }
    }
    return await captureModule.captureCompaction({
      repo,
      config,
      client,
      compaction,
      shadowedMessages: extra.shadowedMessages,
      notes: extra.notes,
      now: nowMs(),
    })
  }

  function onCompactionEnd(sessionId, event, session) {
    const compactionId = event.data?.compactionId
    if (typeof compactionId !== 'string' || compactionId.length === 0) return
    state.compactionsSeen += 1
    const entry = takePendingEntry(sessionId, compactionId) ?? {}
    const compaction = buildCompactionRecord({
      sessionId,
      startEvent: entry.startEvent ?? null,
      summaryEvent: entry.summaryEvent ?? null,
      endEvent: event,
    })
    if (compaction === null) return
    if (compaction.error !== undefined && compaction.error !== null) {
      // Failed attempt: no capture, but keep the reason visible for doctor.
      compaction.endedOk = false
      recordFailedCompaction(sessionId, { ...compaction, error: compaction.error })
      return
    }
    if (compaction.summary === undefined || compaction.summary === null) {
      // The summary event may have been committed before this listener was
      // attached (plugin hot reload / late attach). Re-read the committed log
      // in a microtask and recover the pair if the summary is actually there.
      // Never report "no-summary" for a successful end until that check fails.
      track(Promise.resolve().then(async () => {
        let recovered = null
        try {
          const events = await collectSessionEvents(ctx, session, sessionId)
          recovered = pairCompactionEvents(events, sessionId)
            .find((item) => item.compactionId === compaction.compactionId) ?? null
        } catch { recovered = null }
        if (recovered !== null && recovered.endedOk === true
          && recovered.summary !== undefined && recovered.summary !== null) {
          scheduleCompactionCapture(recovered, session)
          return
        }
        recordFailedCompaction(sessionId, { ...compaction, endedOk: false })
      }))
      return
    }
    compaction.endedOk = true
    scheduleCompactionCapture(compaction, session)
  }

  /* --------------------------- turn tracking --------------------------- */

  function trackTurn(sessionId, event) {
    if (sessionId === null) return
    try {
      if (event.type === 'turn/start') {
        const turn = event.data?.turn
        if (Number.isFinite(Number(turn))) {
          state.turns.delete(sessionId)
          state.turns.set(sessionId, Number(turn))
          while (state.turns.size > DEFAULT_MAX_TURN_TRACK) {
            const oldest = state.turns.keys().next().value
            if (oldest === undefined) break
            state.turns.delete(oldest)
          }
        }
      } else if (event.type === 'turn/end') {
        state.turns.delete(sessionId)
      }
    } catch { /* ignore */ }
  }

  /* --------------------------- session/event --------------------------- */

  function onSessionEvent(session, event) {
    try {
      state.lastEventAt = nowMs()
      state.lastEventType = event?.type ?? null
      if (event === null || typeof event !== 'object' || typeof event.type !== 'string') return
      const sessionId = sessionIdOfSession(session) ?? (typeof event.sessionId === 'string' ? event.sessionId : null)
      trackTurn(sessionId, event)
      switch (event.type) {
        case 'compaction/start': {
          const compactionId = event.data?.compactionId
          if (sessionId === null || typeof compactionId !== 'string' || compactionId.length === 0) return
          const entry = pendingEntry(sessionId, compactionId)
          entry.startEvent = event
          prunePending()
          return
        }
        case 'compaction/summary': {
          const compactionId = event.data?.compactionId
          if (sessionId === null || typeof compactionId !== 'string' || compactionId.length === 0) return
          const entry = pendingEntry(sessionId, compactionId)
          entry.summaryEvent = event
          prunePending()
          return
        }
        case 'compaction/end': {
          if (sessionId === null) return
          onCompactionEnd(sessionId, event, session)
          prunePending()
          return
        }
        case 'user/message': {
          if (!isGenuineUserMessage(event)) return
          state.userMessagesSeen += 1
          state.lastUserMessageAt = nowMs()
          state.lastUserMessageSessionId = sessionId
          const at = Number.isFinite(Number(event.time)) ? Number(event.time) : nowMs()
          const text = extractUserMessageText(event)
          const scopeCtx = scopeCtxOfSession(session) ?? undefined
          const turn = sessionId !== null ? (state.turns.get(sessionId) ?? null) : null
          callScheduler('noteActivity', { at, kind: 'user', sessionId })
          callOnActivity({
            at,
            kind: 'user',
            sessionId,
            session,
            event,
            seq: event.seq ?? null,
            ...(scopeCtx === undefined ? {} : { scopeCtx }),
          })
          callOnUserMessage({
            sessionId,
            text,
            seq: event.seq ?? null,
            time: at,
            turn,
            event,
            session,
            ...(scopeCtx === undefined ? {} : { scopeCtx }),
          })
          return
        }
        default:
          return
      }
    } catch (error) {
      state.lastHandlerError = messageOf(error)
    }
  }

  /* --------------------------- agent events ---------------------------- */

  function agentMeta(agent) {
    const stateInfo = agentStateOf(agent, agent?.status)
    const id = stateInfo?.id ?? null
    const sessionId = stateInfo?.sessionId ?? id
    const scopeCtx = scopeCtxOfAgent(agent) ?? undefined
    return { stateInfo, id, sessionId, scopeCtx }
  }

  function applyAgentState(agent, overrideStatus, { notifyActivity = true } = {}) {
    const stateInfo = agentStateOf(agent, overrideStatus)
    if (stateInfo === null) return null
    const sessionId = stateInfo.sessionId
    const scopeCtx = scopeCtxOfAgent(agent) ?? undefined
    const at = nowMs()
    if (stateInfo.active) {
      callScheduler('noteAgentStatus', { agentId: stateInfo.id, status: stateInfo.status })
      if (notifyActivity) {
        callScheduler('noteActivity', { at, kind: 'agent', sessionId })
        callOnActivity({ at, kind: 'agent', sessionId, agent, status: stateInfo.status, ...(scopeCtx === undefined ? {} : { scopeCtx }) })
      }
      ensureLease({ id: stateInfo.id, sessionId })
    } else {
      callScheduler('noteAgentStatus', { agentId: stateInfo.id, status: 'idle' })
      if (notifyActivity) {
        callScheduler('noteActivity', { at, kind: 'agent', sessionId })
        callOnActivity({ at, kind: 'agent', sessionId, agent, status: 'idle', ...(scopeCtx === undefined ? {} : { scopeCtx }) })
      }
      releaseLease(stateInfo.id)
    }
    state.lastAgentStatus = { agentId: stateInfo.id, status: stateInfo.status, at }
    return stateInfo
  }

  function onAgentStatus(payload) {
    try {
      if (payload === null || typeof payload !== 'object') return
      const agent = payload.agent
      if (agent === null || agent === undefined) return
      const status = payload.status === 'running' ? 'running' : 'idle'
      applyAgentState(agent, status)
    } catch (error) {
      state.lastHandlerError = messageOf(error)
    }
  }

  function onAgentDisposed(payload) {
    try {
      const agent = payload?.agent
      const stateInfo = agentStateOf(agent, 'idle')
      const agentId = stateInfo?.id
      if (typeof agentId !== 'string') return
      callScheduler('noteAgentStatus', { agentId, status: 'idle' })
      releaseLease(agentId)
      state.lastAgentStatus = { agentId, status: 'idle', at: nowMs() }
    } catch (error) {
      state.lastHandlerError = messageOf(error)
    }
  }

  function onAgentInbox(payload) {
    try {
      const agent = payload?.agent
      if (agent === null || agent === undefined) return
      // Recompute from the live agent (status + inbox); do not invent a turn.
      applyAgentState(agent, agent.status)
    } catch (error) {
      state.lastHandlerError = messageOf(error)
    }
  }

  function onTurnStopping(payload) {
    try {
      if (payload === null || typeof payload !== 'object') return
      const agent = payload.agent ?? null
      const stateInfo = agentStateOf(agent, 'running')
      const sessionId = stateInfo?.sessionId ?? sessionIdOfSession(agent) ?? null
      const agentId = stateInfo?.id ?? sessionId
      const turn = Number.isFinite(Number(payload.turn)) ? Number(payload.turn) : null
      const at = nowMs()
      state.lastTurnStoppingAt = at
      callScheduler('noteActivity', { at, kind: 'turn-stopping', sessionId })
      if (agentId !== null && agentId !== undefined) callScheduler('noteTurnStopping', { agentId })
      const scopeCtx = scopeCtxOfAgent(agent) ?? undefined
      callOnActivity({
        at,
        kind: 'turn-stopping',
        sessionId,
        agent,
        ...(turn === null ? {} : { turn }),
        ...(scopeCtx === undefined ? {} : { scopeCtx }),
      })
      // Deliberately no lease changes, no capture, no model call, no writes.
    } catch (error) {
      state.lastHandlerError = messageOf(error)
    }
  }

  /* ----------------------------- listeners ----------------------------- */

  function addListener(name, handler) {
    if (ctx === null || ctx === undefined || typeof ctx.on !== 'function') return
    try {
      const result = ctx.on(name, handler)
      state.disposers.push(toDisposer(result))
    } catch (error) {
      state.listenerErrors.push({ name, error: messageOf(error) })
    }
  }

  addListener('session/event', onSessionEvent)
  addListener('agent/status', onAgentStatus)
  addListener('agent/turn-stopping', onTurnStopping)
  addListener('agent/disposed', onAgentDisposed)
  addListener('agent/inbox/inserted', onAgentInbox)
  addListener('agent/inbox/claimed', onAgentInbox)
  addListener('agent/inbox/discarded', onAgentInbox)

  /* ------------------------------- resync ------------------------------ */

  async function resyncAgents() {
    if (state.disposed) return []
    const states = []
    const list = listAgents(ctx)
    const known = new Set()
    const operations = []
    for (const agent of list) {
      const stateInfo = agentStateOf(agent, agent?.status)
      if (stateInfo === null) continue
      known.add(stateInfo.id)
      states.push(stateInfo)
      const scopeCtx = scopeCtxOfAgent(agent) ?? undefined
      if (stateInfo.active) {
        callScheduler('noteAgentStatus', { agentId: stateInfo.id, status: stateInfo.status })
        callScheduler('noteActivity', { at: nowMs(), kind: 'agent', sessionId: stateInfo.sessionId })
        callOnActivity({
          at: nowMs(),
          kind: 'agent',
          sessionId: stateInfo.sessionId,
          agent,
          status: stateInfo.status,
          ...(scopeCtx === undefined ? {} : { scopeCtx }),
        })
        operations.push(ensureLease({ id: stateInfo.id, sessionId: stateInfo.sessionId }))
      } else {
        if (state.leases.has(stateInfo.id)) operations.push(releaseLease(stateInfo.id))
        callScheduler('noteAgentStatus', { agentId: stateInfo.id, status: 'idle' })
      }
      state.lastAgentStatus = { agentId: stateInfo.id, status: stateInfo.status, at: nowMs() }
    }
    // Agents that were tracked before but are no longer in the registry.
    for (const agentId of [...state.leases.keys()]) {
      if (known.has(agentId)) continue
      operations.push(releaseLease(agentId))
      callScheduler('noteAgentStatus', { agentId, status: 'idle' })
    }
    if (operations.length > 0) await Promise.allSettled(operations)
    return states.filter((entry) => entry.active).map((entry) => ({
      id: entry.id,
      sessionId: entry.sessionId,
      status: entry.status,
      running: entry.running,
      inbox: entry.inboxCount,
    }))
  }

  /* ------------------------------- health ------------------------------ */

  function health() {
    return {
      installed: true,
      disposed: state.disposed,
      listeners: state.disposers.length,
      listenerErrors: state.listenerErrors.map((item) => ({ ...item })),
      lastEventAt: state.lastEventAt,
      lastEventType: state.lastEventType,
      lastHandlerError: state.lastHandlerError,
      lastUserMessageAt: state.lastUserMessageAt,
      lastUserMessageSessionId: state.lastUserMessageSessionId,
      lastAgentStatus: state.lastAgentStatus === null ? null : { ...state.lastAgentStatus },
      lastTurnStoppingAt: state.lastTurnStoppingAt,
      compactionsSeen: state.compactionsSeen,
      failedCompactionsSeen: state.failedCompactionsSeen,
      userMessagesSeen: state.userMessagesSeen,
      capturesStarted: state.capturesStarted,
      capturesFinished: state.capturesFinished,
      lastCompactionId: state.lastCompactionId,
      lastCompactionSessionId: state.lastCompactionSessionId,
      lastCompactionStatus: state.lastCompactionStatus,
      lastCompactionError: state.lastCompactionError,
      lastCompactionAt: state.lastCompactionAt,
      lastCompactionFinishedAt: state.lastCompactionFinishedAt,
      capturedAt: state.lastCompactionAt,
      finishedAt: state.lastCompactionFinishedAt,
      lastCaptureError: state.lastCaptureError,
      recentCompactions: state.recent.map((entry) => ({ ...entry })),
      pendingCompactions: pendingSummaryCount(),
      pendingLifecycle: [...state.pendingCompactions.values()].reduce((sum, map) => sum + map.size, 0),
      activeLeases: [...state.leases.values()].map((lease) => ({
        agentId: lease.agentId,
        sessionId: lease.sessionId,
        holder: lease.holder,
        leaseId: lease.leaseId,
        acquiredAt: lease.acquiredAt,
        ttlMs: lease.ttlMs,
      })),
      pendingTasks: state.pending.size,
      lastRepoError: state.lastRepoError,
      lastLeaseError: state.lastLeaseError,
      lastSchedulerError: state.lastSchedulerError,
      lastActivityError: state.lastActivityError,
    }
  }

  /* ------------------------------- dispose ----------------------------- */

  function dispose() {
    if (state.disposed) return
    state.disposed = true
    for (const disposer of state.disposers.splice(0)) {
      try { disposer() } catch { /* ignore */ }
    }
    // Release every held lease synchronously (the ledger is the shared guard:
    // a stale lease would block other processes' idle dreams until its TTL).
    for (const lease of state.leases.values()) {
      stopLeaseTimer(lease)
      try {
        const coordination = state.coordination
        if (coordination !== null && coordination !== undefined) coordination.releaseLease(lease.leaseId)
      } catch (error) {
        state.lastLeaseError = messageOf(error)
      }
    }
    state.leases.clear()
    state.pendingCompactions.clear()
    state.turns.clear()
    state.recent.splice(0)
    // If coordination was still resolving, enqueued lease operations check
    // `state.disposed` after their await, so no late acquire can leak.
  }

  // Reconcile existing live agents once on install. Fire-and-forget: install
  // itself is synchronous; leases land through tracked agent operations.
  try {
    if (listAgents(ctx).length > 0) {
      swallow(resyncAgents())
    }
  } catch { /* ignore */ }

  return { dispose, health, resyncAgents, flush }
}

/* ----------------------------------------------------------------------- */
/* registerSessionInjectionContext                                         */
/* ----------------------------------------------------------------------- */

function snapshotInfo(value) {
  if (typeof value === 'string') {
    return { text: value, revision: null, hasMetrics: false, valid: value.length > 0 }
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return { text: '', revision: null, hasMetrics: false, valid: false }
  }
  const text = typeof value.text === 'string' ? value.text : ''
  const revisionNumber = Number(value.revision)
  const revision = Number.isFinite(revisionNumber) ? revisionNumber : null
  const hasMetrics = value.metrics !== null && value.metrics !== undefined && typeof value.metrics === 'object'
  const hasText = 'text' in value && typeof value.text === 'string'
  const valid = text.length > 0 || hasMetrics || (hasText && revision !== null && revision > 0)
  return { text, revision, hasMetrics, valid }
}

/**
 * Register the synchronous `systemPrompt.context` memory provider.
 *
 * DSH 0.3.0-rc.2 calls `text(context)` synchronously during prompt assembly
 * and again during admission refresh; `context` is `{agent?, session?, scope?,
 * signal?, ...}` so the session id is `context.session.id`. The callback must
 * never throw, never await, and must return the same text for a pinned
 * revision (prefix stability). The first use of a session pins the snapshot
 * revision through `pins` when no pin exists yet. A missing/empty snapshot
 * starts an async `refreshSnapshot(sessionId, ...)` and returns '' for that
 * assembly; the cached snapshot is returned on the next call.
 *
 * @param {object} options
 * @param {object} options.ctx
 * @param {(() => object | Promise<object>) | object} [options.getRepo]
 * @param {(() => object | Promise<object>) | object} [options.getConfig]
 * @param {{get:(id:string)=>any, pin?:(id:string, revision:number)=>any}} [options.pins]
 * @param {(sessionId:string) => object | string | null | undefined} [options.getSnapshot]
 * @param {(sessionId:string, options?:object) => object | string | null | undefined | Promise<...>} [options.refreshSnapshot]
 * @param {(context:object) => string | null | undefined} [options.sessionIdOf]
 * @param {object} [options.runtime] lead runtime (optional): used only to
 *   detect its `snapshotCache` / `sessionContexts` for scope refinement.
 * @param {string} [options.name]
 * @param {number} [options.order]
 * @returns {{dispose:()=>void, health:()=>object}}
 */
export function registerSessionInjectionContext(options = {}) {
  const opts = options ?? {}
  const { ctx, pins } = opts
  const runtime = opts.runtime ?? null
  const name = typeof opts.name === 'string' && opts.name.length > 0 ? opts.name : DEFAULT_CONTEXT_NAME
  const order = Number.isFinite(Number(opts.order)) ? Number(opts.order) : DEFAULT_CONTEXT_ORDER

  const state = {
    disposed: false,
    disposer: null,
    snapshots: new Map(), // sessionId -> {revision, text, scopeSig, pinnedAt}
    refreshing: new Map(), // sessionId -> {task: Promise, epoch}
    lastAttempt: new Map(), // sessionId -> real ms
    lastContext: new Map(), // sessionId -> AssembleContext
    epoch: null, // last seen coordination privacy_epoch
    errors: [],
    errorsCount: 0,
    calls: 0,
    served: 0,
    pinAttempts: 0,
    refreshesStarted: 0,
    refreshesFinished: 0,
    lastError: null,
  }

  const nowMs = () => {
    try {
      const value = Number(typeof opts.now === 'function' ? opts.now() : Date.now())
      return Number.isFinite(value) ? value : Date.now()
    } catch { return Date.now() }
  }

  /**
   * Current privacy epoch: read from the runtime/coordination store on every
   * call so another process's forget/purge is noticed before the next
   * injection. Falls back to the last seen epoch when unavailable.
   */
  function currentEpoch() {
    try {
      const fromOpt = typeof opts.getPrivacyEpoch === 'function' ? opts.getPrivacyEpoch() : undefined
      if (typeof fromOpt === 'string' && fromOpt.length > 0) return fromOpt
      if (runtime !== null && runtime !== undefined && typeof runtime.getPrivacyEpoch === 'function') {
        const value = runtime.getPrivacyEpoch()
        if (typeof value === 'string' && value.length > 0) return value
      }
    } catch { /* ignore */ }
    return state.epoch
  }
  state.epoch = currentEpoch()

  function recordError(error) {
    state.errorsCount += 1
    state.lastError = messageOf(error)
    if (state.errors.length < 20) state.errors.push(state.lastError)
  }

  function readPin(sessionId) {
    if (pins === null || pins === undefined) return null
    try {
      if (typeof pins.get !== 'function') return null
      const value = pins.get(sessionId)
      if (value === null || value === undefined) return null
      const revision = Number(value.revision)
      return Number.isFinite(revision) ? { revision, raw: value } : null
    } catch { return null }
  }

  function pinIfNeeded(sessionId, revision) {
    if (!Number.isFinite(revision) || revision <= 0) return
    if (pins === null || pins === undefined || typeof pins.pin !== 'function') return
    try {
      let existing = null
      if (typeof pins.get === 'function') existing = pins.get(sessionId)
      if (existing === null || existing === undefined) {
        state.pinAttempts += 1
        pins.pin(sessionId, revision)
      }
    } catch (error) {
      recordError(error)
    }
  }

  function readSnapshot(sessionId) {
    if (typeof opts.getSnapshot !== 'function') return undefined
    try {
      return opts.getSnapshot(sessionId)
    } catch (error) {
      recordError(error)
      return undefined
    }
  }

  function runtimeCachedSnapshot(sessionId) {
    try {
      const cache = runtime?.snapshotCache
      if (cache !== null && cache !== undefined && typeof cache.get === 'function') {
        return cache.get(sessionId)
      }
    } catch { /* ignore */ }
    return undefined
  }

  function runtimeScopeSignature(sessionId, context) {
    if (runtime === null || runtime === undefined) return null
    try {
      let stored
      const contexts = runtime.sessionContexts
      if (contexts !== null && contexts !== undefined && typeof contexts.get === 'function') stored = contexts.get(sessionId)
      const sessionCwd = context?.session?.header?.cwd ?? context?.session?.cwd ?? context?.cwd ?? null
      const base = stored !== undefined && stored !== null ? stored : {}
      // The host's current cwd overrides the workspace/project root recorded
      // earlier: a session that cold-started without a cwd (or moved to another
      // workspace) must not keep serving the old scope forever.
      const local = typeof sessionCwd === 'string' && sessionCwd.length > 0
        ? mergeScopeContexts(base, { workspace: sessionCwd, project: { root: sessionCwd } })
        : base
      return scopeSignature(local)
    } catch { return null }
  }

  function needsSessionRefresh(sessionId) {
    try {
      const cache = runtime?.snapshotCache
      if (cache !== null && cache !== undefined && typeof cache.has === 'function') return !cache.has(sessionId)
    } catch { /* ignore */ }
    return false
  }

  function kickRefresh(sessionId, context, pinRevision = null, extra = {}) {
    if (state.disposed) return null
    const existing = state.refreshing.get(sessionId)
    if (existing !== undefined && existing.epoch === state.epoch) return existing.task
    if (typeof opts.refreshSnapshot !== 'function') return null
    const last = state.lastAttempt.get(sessionId)
    if (last !== undefined && Date.now() - last < REFRESH_COOLDOWN_MS && extra.noCooldown !== true) return null
    state.lastAttempt.set(sessionId, Date.now())
    state.lastContext.set(sessionId, context ?? null)
    state.refreshesStarted += 1
    const epochAtStart = state.epoch
    const task = (async () => {
      try {
        const refreshed = await opts.refreshSnapshot(sessionId, {
          forceRefresh: false,
          pinRevision,
          context,
          ...(extra.forceRepin === true ? { forceRepin: true } : {}),
          reason: extra.reason ?? 'systemPrompt.context-miss',
        })
        state.refreshesFinished += 1
        if (state.disposed) return
        // An epoch change while this refresh was in flight means the result may
        // be stale/privacy-unsafe: drop it and let the next text call refresh.
        if (state.epoch !== epochAtStart) return
        let info = snapshotInfo(refreshed)
        if (!info.valid) info = snapshotInfo(readSnapshot(sessionId))
        if (!info.valid) return
        const currentPin = readPin(sessionId)
        if (currentPin !== null && info.revision !== null && currentPin.revision !== info.revision) return
        const cached = state.snapshots.get(sessionId)
        const latestContext = state.lastContext.get(sessionId) ?? context
        const scopeSig = runtimeScopeSignature(sessionId, latestContext)
        state.snapshots.set(sessionId, {
          revision: info.revision,
          text: info.text,
          scopeSig,
          pinnedAt: cached?.pinnedAt ?? nowMs(),
        })
        pinIfNeeded(sessionId, info.revision)
      } catch (error) {
        recordError(error)
      } finally {
        const current = state.refreshing.get(sessionId)
        if (current !== undefined && current.task === task) state.refreshing.delete(sessionId)
      }
    })()
    state.refreshing.set(sessionId, { task, epoch: state.epoch })
    task.catch(() => {})
    return task
  }

  function text(context) {
    state.calls += 1
    try {
      if (state.disposed) return ''
      const sessionId = sessionIdOfContext(context, opts.sessionIdOf)
      if (sessionId === null) return ''
      state.lastContext.set(sessionId, context)

      // P4: a privacy write (forget/purge, local or cross-process) is the one
      // explicit exception to pin/prefix stability. Compare the stored epoch
      // before serving any cached text; on change drop all local snapshots,
      // bypass the refresh cooldown and force a repin to the current revision.
      try {
        if (runtime !== null && runtime !== undefined && typeof runtime.syncPrivacyEpoch === 'function') {
          runtime.syncPrivacyEpoch()
        }
      } catch { /* ignore */ }
      const epochNow = currentEpoch()
      let epochChanged = false
      if (epochNow !== state.epoch) {
        state.epoch = epochNow
        state.snapshots.clear()
        state.lastAttempt.clear()
        epochChanged = true
      }

      const pin = readPin(sessionId)
      const pinRevision = pin === null ? null : pin.revision
      const cached = state.snapshots.get(sessionId)
      const currentScopeSig = runtimeScopeSignature(sessionId, context)

      // Prefer the plugin's per-session cache when it is present and aligned
      // with the pin and the current scope: this lets an explicit /memory
      // refresh or a scoped recompute show up promptly.
      const runtimeSnap = runtimeCachedSnapshot(sessionId)
      const runtimeInfo = snapshotInfo(runtimeSnap)
      const runtimeScopeOk = runtimeSnap === null || runtimeSnap === undefined || typeof runtimeSnap !== 'object'
        || runtimeSnap.scopeSig === undefined || runtimeSnap.scopeSig === null
        || currentScopeSig === null || runtimeSnap.scopeSig === currentScopeSig
      if (!epochChanged && runtimeInfo.valid && runtimeScopeOk
        && (pinRevision === null || runtimeInfo.revision === null || runtimeInfo.revision === pinRevision)) {
        if (cached === undefined || cached.revision !== runtimeInfo.revision || cached.text !== runtimeInfo.text
          || (currentScopeSig !== null && cached.scopeSig !== currentScopeSig)) {
          state.snapshots.set(sessionId, {
            revision: runtimeInfo.revision,
            text: runtimeInfo.text,
            scopeSig: currentScopeSig,
            pinnedAt: cached?.pinnedAt ?? nowMs(),
          })
          pinIfNeeded(sessionId, runtimeInfo.revision)
        }
        state.served += 1
        return runtimeInfo.text
      }

      if (cached !== undefined && !epochChanged) {
        if (pinRevision !== null && cached.revision !== null && pinRevision !== cached.revision) {
          // The pin moved (explicit refresh): adopt an already-cached snapshot
          // for the new revision immediately when getSnapshot has it.
          const fresh = snapshotInfo(readSnapshot(sessionId))
          if (fresh.valid && fresh.revision === pinRevision) {
            state.snapshots.set(sessionId, {
              revision: fresh.revision,
              text: fresh.text,
              scopeSig: currentScopeSig,
              pinnedAt: nowMs(),
            })
            state.served += 1
            return fresh.text
          }
          kickRefresh(sessionId, context, pinRevision)
        } else if (currentScopeSig !== null && cached.scopeSig !== currentScopeSig) {
          // The scope changed: never keep serving old-scope text. Refresh with
          // the current scope and return '' for this assembly until it lands.
          kickRefresh(sessionId, context, pinRevision, { noCooldown: true, reason: 'scope-change' })
          return ''
        } else if (needsSessionRefresh(sessionId)) {
          kickRefresh(sessionId, context, pinRevision)
        }
        state.served += 1
        return cached.text
      }

      if (epochChanged) {
        // Do not adopt any pre-change snapshot/cache; rebuild on current rev.
        kickRefresh(sessionId, context, null, { forceRepin: true, reason: 'privacy-epoch-change' })
        return ''
      }

      const snapshot = readSnapshot(sessionId)
      const info = snapshotInfo(snapshot)
      if (info.valid) {
        if (pinRevision !== null && info.revision !== null && pinRevision !== info.revision) {
          kickRefresh(sessionId, context, pinRevision)
          return ''
        }
        const snapshotScopeOk = snapshot === null || typeof snapshot !== 'object'
          || snapshot.scopeSig === undefined || snapshot.scopeSig === null
          || currentScopeSig === null || snapshot.scopeSig === currentScopeSig
        if (!snapshotScopeOk) {
          kickRefresh(sessionId, context, pinRevision)
          return ''
        }
        state.snapshots.set(sessionId, {
          revision: info.revision,
          text: info.text,
          scopeSig: currentScopeSig,
          pinnedAt: nowMs(),
        })
        pinIfNeeded(sessionId, info.revision)
        if (needsSessionRefresh(sessionId)) kickRefresh(sessionId, context, pinRevision)
        state.served += 1
        return info.text
      }
      kickRefresh(sessionId, context, pinRevision)
      return ''
    } catch (error) {
      recordError(error)
      return ''
    }
  }

  function dispose() {
    if (state.disposed) return
    state.disposed = true
    try {
      if (typeof state.disposer === 'function') state.disposer()
    } catch (error) {
      recordError(error)
    }
    state.disposer = null
    state.snapshots.clear()
    state.lastContext.clear()
    state.refreshing.clear()
  }

  function health() {
    return {
      installed: state.disposer !== null && !state.disposed,
      disposed: state.disposed,
      name,
      order,
      calls: state.calls,
      served: state.served,
      pinAttempts: state.pinAttempts,
      refreshesStarted: state.refreshesStarted,
      refreshesFinished: state.refreshesFinished,
      cachedSessions: state.snapshots.size,
      refreshing: state.refreshing.size,
      epoch: state.epoch,
      errors: state.errorsCount,
      lastError: state.lastError,
    }
  }

  let systemPrompt = null
  try {
    systemPrompt = ctx?.systemPrompt ?? (typeof ctx?.get === 'function' ? ctx.get('systemPrompt') : undefined)
  } catch { systemPrompt = null }
  if (systemPrompt !== null && systemPrompt !== undefined && typeof systemPrompt.context === 'function') {
    try {
      state.disposer = toDisposer(systemPrompt.context({
        name,
        order,
        // Preserve literal memory text: do not expand `{{variable}}` spans.
        interpolate: false,
        text,
      }))
    } catch (error) {
      recordError(error)
      state.disposer = null
    }
  }

  return { dispose, health }
}

/* ----------------------------------------------------------------------- */
/* startupCatchUp                                                          */
/* ----------------------------------------------------------------------- */

/**
 * Startup recovery of compaction captures missed while the plugin was not
 * listening. Uses `ctx.get('sessionQuery')` (`listSessions` / `listEvents` /
 * `readSession`) or the `ctx.get('sessionPersistence')` fallback (`list` /
 * `open(id,'read')`). Only successful `compaction/end` transactions not yet in
 * the compaction ledger are captured; ordinary conversation is never touched.
 *
 * @param {object} options
 * @param {object} options.ctx
 * @param {(() => object | Promise<object>) | object} [options.getRepo]
 * @param {(() => object | Promise<object>) | object} [options.getConfig]
 * @param {object} [options.client]
 * @param {number | (() => number)} [options.now]
 * @param {(compaction:object, extra:object) => unknown} [options.onCompaction]
 * @param {Function} [options.catchUp] test seam; defaults to
 *   `catchUpCompactions` from `./compaction-capture.js`.
 * @returns {Promise<{recovered:number, scanned:number, unavailable:boolean, errors:Array, details:Array}>}
 */
export async function startupCatchUp(options = {}) {
  const opts = options ?? {}
  const { ctx } = opts
  const empty = (patch = {}) => ({
    recovered: 0,
    scanned: 0,
    unavailable: false,
    errors: [],
    details: [],
    ...patch,
  })
  let repo = null
  let config = {}
  let sessionQuery
  let sessionPersistence
  try {
    repo = typeof opts.getRepo === 'function' ? await opts.getRepo() : (opts.getRepo ?? null)
  } catch (error) {
    return empty({ unavailable: true, errors: [{ stage: 'repo', message: messageOf(error) }] })
  }
  if (repo === null || repo === undefined) {
    return empty({ unavailable: true, errors: [{ stage: 'repo', message: 'repository unavailable' }] })
  }
  try {
    config = (typeof opts.getConfig === 'function' ? await opts.getConfig() : opts.getConfig) ?? {}
  } catch { config = {} }
  try { sessionQuery = typeof ctx?.get === 'function' ? ctx.get('sessionQuery') : ctx?.sessionQuery } catch { sessionQuery = undefined }
  try { sessionPersistence = typeof ctx?.get === 'function' ? ctx.get('sessionPersistence') : ctx?.sessionPersistence } catch { sessionPersistence = undefined }
  if ((sessionQuery === undefined || sessionQuery === null) && (sessionPersistence === undefined || sessionPersistence === null)) {
    return empty({ unavailable: true, errors: [{ stage: 'services', message: 'sessionQuery and sessionPersistence are both unavailable' }] })
  }

  let catchUp = opts.catchUp
  if (typeof catchUp !== 'function') {
    try {
      const captureModule = await import('./compaction-capture.js')
      catchUp = captureModule.catchUpCompactions
    } catch (error) {
      return empty({ unavailable: true, errors: [{ stage: 'import', message: messageOf(error) }] })
    }
  }
  if (typeof catchUp !== 'function') {
    return empty({ unavailable: true, errors: [{ stage: 'import', message: 'compaction-capture does not export catchUpCompactions' }] })
  }

  let nowValue = opts.now
  if (typeof nowValue === 'function') {
    try { nowValue = nowValue() } catch { nowValue = Date.now() }
  }
  if (!Number.isFinite(Number(nowValue))) nowValue = Date.now()

  try {
    const result = await catchUp({
      repo,
      config,
      client: opts.client ?? null,
      sessionQuery: sessionQuery ?? null,
      sessionPersistence: sessionPersistence ?? null,
      now: Number(nowValue),
      ...(typeof opts.onCompaction === 'function' ? { onCompaction: opts.onCompaction } : {}),
    })
    return {
      recovered: Number(result?.recovered) || 0,
      scanned: Number(result?.scanned) || 0,
      unavailable: result?.unavailable === true,
      errors: Array.isArray(result?.errors) ? result.errors : [],
      details: Array.isArray(result?.details) ? result.details : [],
    }
  } catch (error) {
    return empty({
      unavailable: false,
      errors: [{ stage: 'catchup', message: messageOf(error) }],
    })
  }
}
