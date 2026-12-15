/**
 * dsh-structured-memory v3 plugin entry.
 *
 * Responsibilities (plan §4.3): register the v3 tool surface, layered runtime
 * context injection, /dream + /memory commands, the loopback bridge used by the
 * plugin page, and the DSH event adapter (compaction capture + idle clock).
 *
 * The v2 implementation remains available for rollback in `legacy/v2.js`; the
 * root `index.js` dispatches between v2 and v3 based on config / store state.
 * v3 is never activated on top of an unmigrated v2 store: if v2 data exists and
 * no v3 generation exists yet, `shouldUseV3` returns false so the host keeps
 * using v2 until the operator runs the migration.
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { normalizeConfig, ensureConfig, resolveRoots, requireModel, applyConfigField } from './config.js'
import { openRepository } from './store/repository.js'
import {
  createPinRegistry, composeInjectionFromStore, estimateInjectionTokens,
  normalizeScopeContext, mergeScopeContexts, scopeSignature,
} from './retrieval/inject.js'
import { recallMemory, getMemory } from './retrieval/expand.js'
import { DreamScheduler, listPendingReviews, readDreamArtifacts, inspectDreamLock } from './dream/queue.js'
import { runDreamCycle, acceptProposal, rejectProposal, rollbackDream, createModelClient } from './dream/runner.js'
import { setupV3Tools, writeRememberEntry } from './tools.js'
import { installBridge } from './adapters/bridge.js'
import { installSessionEventAdapter, registerSessionInjectionContext, startupCatchUp, collectRunningAgents } from './adapters/dsh-events.js'
import { captureCompaction, retryPendingCaptures, CAPTURE_JOB_KIND } from './adapters/compaction-capture.js'
import { detectExplicitMemoryRequest, detectForgetRequest, issueCaptureIntentToken } from './capture-intent.js'
import { migrateV2Store, checkV2Dirty, isV2StorePresent } from './store/migration-v2.js'
import {
  feedback as recordFeedback, forgetObject, forgetFromMessage, purgeObject, purgeText, maintenanceScan,
  PRIVACY_EPOCH_META_KEY,
} from './lifecycle.js'
import { createCommandHandlers, sessionIdOfAgent, scopeContextOfAgent } from './commands.js'
import { registerMemorySkill } from './skill.js'
import { startOfLocalDay, nowIso } from './util.js'
import { validateStore } from './schema/invariants.js'

export const name = 'dsh-structured-memory'
export const inject = ['agents', 'tools', 'systemPrompt']

/**
 * Host-facing Config schema. It carries the legacy v2 fields too so an
 * existing profile's cordis.patch.yml keeps validating after the v3 switch.
 */
export const Config = z.object({
  // ---- v3 store / migration ----
  v3Enabled: z.boolean(),
  autoMigrate: z.boolean(),
  memoryDir: z.string(),
  v3Root: z.string(),
  // ---- injection budget ----
  // Fields the page may write through `settings.mutate` MUST be `.volatile()`:
  // DSH refuses to write a non-volatile config field ("is not volatile").
  // They resolve to live cosmokit cells on the raw config; unwrapConfigCells()
  // reads their `.get()` at apply time and runtime.applyConfigField() keeps the
  // normalised runtime config in sync after each bridge save.
  injectTotalBytes: z.number().step(1).min(1024).volatile(),
  injectReserveBytes: z.number().step(1).min(0).volatile(),
  injectCapabilityBytes: z.number().step(1).min(0).volatile(),
  injectExperienceBytes: z.number().step(1).min(0).volatile(),
  injectKeyBytes: z.number().step(1).min(0).volatile(),
  injectCapabilityFloorBytes: z.number().step(1).min(0).volatile(),
  injectExperienceFloorBytes: z.number().step(1).min(0).volatile(),
  injectKeyFloorBytes: z.number().step(1).min(0).volatile(),
  // ---- autonomy / scheduling ----
  autoMode: z.string().volatile(),
  autoDream: z.boolean().volatile(),
  idleMinutes: z.number().min(0).volatile(),
  cooldownMinutes: z.number().min(0).volatile(),
  maxCyclesPerDay: z.number().step(1).min(0).volatile(),
  batchSize: z.number().step(1).min(1).volatile(),
  retainGenerations: z.number().step(1).min(1).volatile(),
  backupRetainDays: z.number().min(0).volatile(),
  // ---- user-chosen memory model (never defaulted) ----
  memoryModelProvider: z.string().volatile(),
  memoryModel: z.string().volatile(),
  memoryModelReasoningEffort: z.string().volatile(),
  captureModelProvider: z.string().volatile(),
  captureModel: z.string().volatile(),
  captureModelReasoningEffort: z.string().volatile(),
  // ---- capture ----
  captureEnabled: z.boolean().volatile(),
  maxShadowedMessages: z.number().step(1).min(1).volatile(),
  maxInputChars: z.number().step(1).min(1000).volatile(),
  // ---- budgets ----
  maxInputTokensPerCall: z.number().step(1).min(1).volatile(),
  maxOutputTokensPerCall: z.number().step(1).min(1).volatile(),
  maxDailyInputTokens: z.number().step(1).min(0).volatile(),
  maxDailyOutputTokens: z.number().step(1).min(0).volatile(),
  // ---- validation ----
  minL2Sources: z.number().step(1).min(2).volatile(),
  maxActiveTotal: z.number().step(1).min(1).volatile(),
  maxActivePerLayer: z.number().step(1).min(1).volatile(),
  maxRecordChars: z.number().step(1).min(100).volatile(),
  subagentMemoryReadOnly: z.boolean(),
  // ---- legacy v2 fields kept for existing profile patches ----
  maxMemoriesPerSession: z.number(),
  injectLimit: z.number().step(1).min(1).volatile(),
  maxInjectBytes: z.number().step(1).min(1).volatile(),
  maxProfilePoints: z.number(),
  autoBackupMin: z.number(),
  migration: z.boolean(),
  saveRequireEvidence: z.boolean(),
  inheritForkMemory: z.boolean(),
  consolidationProvider: z.string().volatile(),
  consolidationModel: z.string().volatile(),
  consolidationReasoningEffort: z.string().volatile(),
  consolidationMaxTokens: z.number(),
})

function unwrapCell(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function' && !Array.isArray(value)) {
    try {
      return value.get()
    } catch {
      return value
    }
  }
  return value
}

function unwrapConfigCells(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const out = {}
  for (const [key, value] of Object.entries(source)) out[key] = unwrapCell(value)
  return out
}

// ---------------------------------------------------------------------------
// Store presence / mode dispatch (used by the root entry)
// ---------------------------------------------------------------------------

export function v3StorePresent(rawConfig = {}, env = process.env) {
  try {
    const config = ensureConfig(unwrapConfigCells(rawConfig), env)
    const db = join(config.root, 'coordination.db')
    if (!existsSync(db)) return false
    if (!existsSync(join(config.root, 'generations'))) return false
    return readdirSync(join(config.root, 'generations')).some((item) => /^\d{6}$/.test(item))
  } catch {
    return false
  }
}

export function v2DataPresent(rawConfig = {}, env = process.env) {
  try {
    const config = ensureConfig(unwrapConfigCells(rawConfig), env)
    const memoryDir = config.memoryDir
    if (existsSync(join(memoryDir, 'profile.json')) || existsSync(join(memoryDir, 'global.json'))) return true
    const sessionsDir = join(memoryDir, 'sessions')
    if (existsSync(sessionsDir)) {
      try {
        return readdirSync(sessionsDir).some((item) => item.endsWith('.json'))
      } catch { return false }
    }
    return false
  } catch {
    return false
  }
}

/**
 * Decide whether the root entry should mount v3 or the v2 rollback:
 *  - `v3Enabled === false` → always v2.
 *  - `v3Enabled === true` → always v3. If v2 data has not been migrated yet,
 *    the v3 panel shows a migration wizard/status (the v2 files stay untouched
 *    and the operator confirms the migration from the panel or `/memory`).
 *    Explicitly opting into v3 must actually mount v3 — otherwise the operator
 *    sets v3Enabled, restarts, and still sees the old v2 panel with no way in.
 *  - unset → v3 only when a migrated v3 store already exists; otherwise v2
 *    (this keeps legacy hosts and the 109 v2 contract tests on v2).
 */
export function shouldUseV3(rawConfig = {}, env = process.env) {
  try {
    const raw = rawConfig !== null && typeof rawConfig === 'object' ? rawConfig : {}
    const enabled = raw.v3Enabled
    if (enabled === false) return false
    if (enabled === true) return true
    return v3StorePresent(raw, env)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

function sessionIdFromContext(context) {
  if (context === null || context === undefined) return null
  const session = context.session
  if (session !== null && session !== undefined) {
    if (typeof session.id === 'string' && session.id.length > 0) return session.id
    if (typeof session.sessionId === 'string' && session.sessionId.length > 0) return session.sessionId
    if (typeof session.header?.id === 'string' && session.header.id.length > 0) return session.header.id
  }
  if (typeof context.sessionId === 'string' && context.sessionId.length > 0) return context.sessionId
  if (typeof context.agent?.id === 'string') return context.agent.id
  return null
}

/**
 * Persisted capture-job/ledger health for doctor/health (A7). Reads only the
 * coordination database and the current store snapshot, so failure reasons,
 * pending/failed counts and legacy `capture_pending` jobs stay visible after a
 * restart even when the in-memory `lastCompaction` is gone.
 */
function summarizeCaptureHealth({ coordination, store, now = Date.now() } = {}) {
  const emptyCounts = { total: 0, captured: 0, pending: 0, capturePending: 0, retryPending: 0, failed: 0, legacyPending: 0 }
  const empty = {
    ok: true,
    ...emptyCounts,
    counts: { ...emptyCounts },
    checkpointOnly: 0,
    nullDetailLedger: 0,
    ledger: { total: 0, checkpointOnly: 0, nullDetail: 0 },
    lastError: null,
    lastErrorReason: null,
    lastErrorAt: null,
    lastErrorJobId: null,
    lastErrorSessionId: null,
    lastErrorCompactionId: null,
    lastIssue: null,
    pendingJobs: [],
    failedJobs: [],
    legacyPendingJobs: [],
    updatedAt: now,
  }
  if (coordination === null || coordination === undefined || typeof coordination.listJobs !== 'function') return empty
  let jobs = []
  try {
    jobs = coordination.listJobs({ kind: CAPTURE_JOB_KIND, limit: 100000 })
  } catch {
    return empty
  }
  let ledgerRows = []
  try {
    if (typeof coordination.listAllCompactions === 'function') ledgerRows = coordination.listAllCompactions()
  } catch { ledgerRows = [] }
  const detailsById = new Map((Array.isArray(store?.details) ? store.details : []).map((detail) => [detail.id, detail]))
  const summaries = jobs.map((job) => {
    const payload = job?.payload !== null && job?.payload !== undefined && typeof job.payload === 'object' ? job.payload : {}
    const hasRetryInputs = payload.retryInputs !== null && payload.retryInputs !== undefined
    const error = job?.error !== null && job?.error !== undefined
      ? String(job.error)
      : (payload.lastError !== null && payload.lastError !== undefined ? String(payload.lastError) : null)
    const reason = payload.lastFallbackReason ?? payload.reason ?? null
    return {
      jobId: job.id,
      sessionId: payload.sessionId ?? null,
      compactionId: payload.compactionId ?? null,
      status: job.status,
      attempts: Number(job.attempts) || 0,
      maxAttempts: Number(job.maxAttempts) || 0,
      error,
      reason,
      hasRetryInputs,
      legacy: job.status === 'capture_pending' && !hasRetryInputs,
      nextRunAt: payload.nextRunAt ?? null,
      updatedAt: job.updatedAt ?? job.createdAt ?? null,
      createdAt: job.createdAt ?? null,
    }
  })
  const byStatus = (status) => summaries.filter((item) => item.status === status)
  const pendingJobs = summaries.filter((item) => item.status === 'capture_pending' || item.status === 'retry_pending')
  const failedJobs = byStatus('failed')
  const legacyPendingJobs = summaries.filter((item) => item.legacy === true)
  const issueCandidates = summaries.filter((item) => item.error !== null || item.reason !== null
    || item.status === 'failed' || item.status === 'retry_pending' || item.status === 'capture_pending')
  issueCandidates.sort((left, right) => Number(right.updatedAt ?? 0) - Number(left.updatedAt ?? 0))
  const latestIssue = issueCandidates.find((item) => item.error !== null) ?? issueCandidates[0] ?? null
  let checkpointOnly = 0
  let nullDetailLedger = 0
  for (const row of ledgerRows) {
    if (row.detailId === null || row.detailId === undefined) {
      nullDetailLedger += 1
      continue
    }
    const detail = detailsById.get(row.detailId)
    if (detail !== undefined && detail.evidenceGrade === 'checkpoint') checkpointOnly += 1
  }
  const counts = {
    total: summaries.length,
    captured: byStatus('captured').length,
    pending: pendingJobs.length,
    capturePending: byStatus('capture_pending').length,
    retryPending: byStatus('retry_pending').length,
    failed: failedJobs.length,
    legacyPending: legacyPendingJobs.length,
  }
  const trim = (list) => list.slice(0, 20)
  return {
    ok: counts.failed === 0,
    ...counts,
    counts,
    pendingCount: counts.pending,
    failedCount: counts.failed,
    capturePendingCount: counts.capturePending,
    legacyCapturePending: counts.legacyPending,
    checkpointOnly,
    nullDetailLedger,
    ledger: { total: ledgerRows.length, checkpointOnly, nullDetail: nullDetailLedger },
    lastError: latestIssue?.error ?? null,
    lastErrorReason: latestIssue?.reason ?? null,
    lastReason: latestIssue?.reason ?? null,
    lastErrorAt: latestIssue?.updatedAt ?? null,
    lastErrorJobId: latestIssue?.jobId ?? null,
    lastErrorSessionId: latestIssue?.sessionId ?? null,
    lastErrorCompactionId: latestIssue?.compactionId ?? null,
    lastErrorJob: latestIssue,
    lastFailure: latestIssue,
    lastIssue: latestIssue,
    pendingJobs: trim(pendingJobs),
    failedJobs: trim(failedJobs),
    legacyPendingJobs: trim(legacyPendingJobs),
    updatedAt: now,
  }
}

/**
 * Create the runtime facade shared by tools, bridge, commands and the event
 * adapter. All privileged state lives here; the modules themselves are pure.
 */
export function createRuntime(ctx, rawConfig = {}) {
  const config = ensureConfig(unwrapConfigCells(rawConfig))
  const runtime = {
    ctx,
    config,
    now: () => Date.now(),
    repo: null,
    pins: createPinRegistry({ now: () => Date.now() }),
    notes: null,
    scheduler: null,
    modelClient: null,
    lastCompaction: null,
    catchup: null,
    health: { coordinator: 'ok', catchupUnavailable: false, initError: null, backup: { status: 'idle', error: null, revision: null, at: null }, capture: null },
    pendingCapture: new Map(),
    sessionContexts: new Map(),
    snapshotCache: new Map(),
    scopeRefresh: new Map(),
    privacyEpoch: null,
    latest: { revision: 0, text: '', metrics: null },
    backupsOnStartup: false,
    startupBackup: null,
    initError: null,
    lastSessionId: null,
    lastForget: null,
  }

  runtime.scopeContextOf = (agent) => {
    if (typeof agent === 'string' && agent.length > 0) {
      runtime.lastSessionId = agent
      const stored = runtime.sessionContexts.get(agent)
      if (stored !== undefined) return stored
    }
    const scopeSessionId = sessionIdOfAgent(agent)
    if (typeof scopeSessionId === 'string' && scopeSessionId.length > 0) runtime.lastSessionId = scopeSessionId
    return scopeContextOfAgent(agent)
  }
  runtime.sessionIdOf = (agent) => sessionIdOfAgent(agent)
  runtime.currentSessionId = () => runtime.lastSessionId

  runtime.getNotes = (sessionId) => {
    if (runtime.notes !== null && typeof runtime.notes.get === 'function') {
      try {
        const notes = runtime.notes.get(sessionId)
        if (Array.isArray(notes)) return notes.map((note) => (typeof note === 'string' ? note : String(note?.content ?? ''))).filter((text) => text.length > 0)
      } catch { /* fall through to our own map */ }
    }
    return []
  }
  runtime.clearNotes = (sessionId) => {
    if (runtime.notes !== null && typeof runtime.notes.clear === 'function') {
      try { runtime.notes.clear(sessionId) } catch { /* ignore */ }
    }
  }

  runtime.getModelClient = () => {
    if (runtime.modelClient !== null) return runtime.modelClient
    let llm
    try {
      llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
    } catch { llm = undefined }
    if (llm === undefined || llm === null) return null
    try {
      runtime.modelClient = createModelClient(llm, { now: runtime.now })
      return runtime.modelClient
    } catch {
      return null
    }
  }

  runtime.modelInfo = () => {
    const memoryModel = config.memoryModel
    if (memoryModel === null) return null
    return {
      provider: memoryModel.provider,
      model: memoryModel.model,
      reasoningEffort: memoryModel.reasoningEffort || 'high',
      captureProvider: (config.captureModel ?? memoryModel).provider,
      captureModel: (config.captureModel ?? memoryModel).model,
      captureReasoningEffort: (config.captureModel ?? memoryModel).reasoningEffort || 'high',
      captureSelected: config.captureModel !== null,
    }
  }

  /** Bridge calls this after a successful settings.mutate so live reads see the new value. */
  runtime.applyConfigField = (field, value) => {
    applyConfigField(config, field, value)
    return runtime.config
  }

  async function computeSnapshot(revision, store, scopeCtx = {}) {
    const composed = composeInjectionFromStore(store, { revision, config, scopeCtx })
    return { revision, text: composed.text, metrics: composed.metrics, blocks: composed.blocks }
  }

  runtime.computeInjectionFor = async (sessionId, scopeCtx = {}) => {
    await runtime.ensureReady()
    const current = await runtime.repo.readCurrent()
    const composed = composeInjectionFromStore(current.store, { revision: current.revision, config, scopeCtx })
    const pin = sessionId === null || sessionId === undefined ? null : runtime.pins.get(sessionId)
    return {
      sessionId: sessionId ?? null,
      revision: current.revision,
      pinnedRevision: pin?.revision ?? null,
      newerThanPin: pin !== null && current.revision > pin.revision,
      metrics: composed.metrics,
      text: composed.text,
    }
  }

  runtime.latestSnapshot = () => runnerLatestSnapshot(runtime)

  // ---- privacy epoch (P4) -------------------------------------------------
  // Every forget/purge commit writes a unique `privacy_epoch` token into the
  // coordination meta in the same transaction as the generation. It is read
  // from SQLite on demand, so a forget/purge performed by another runtime /
  // process is visible to this runtime before the next injection assembly.
  runtime.getPrivacyEpoch = () => {
    try {
      const coordination = runtime.repo?.coordination
      if (coordination !== null && coordination !== undefined && typeof coordination.getMeta === 'function') {
        const value = coordination.getMeta(PRIVACY_EPOCH_META_KEY, null)
        if (typeof value === 'string' && value.length > 0) return value
        return null
      }
    } catch { /* fall back to the in-memory epoch */ }
    return runtime.privacyEpoch ?? null
  }

  runtime.invalidateSnapshotCaches = () => {
    try { runtime.snapshotCache.clear() } catch { /* ignore */ }
    try { runtime.pins.clearAll() } catch { /* ignore */ }
    // The latest fallback snapshot (sessionId null / overview) must not keep
    // serving forgotten text either; the next refreshSnapshot recomputes it.
    try { runtime.latest = { revision: runtime.latest?.revision ?? 0, text: '', metrics: null } } catch { /* ignore */ }
  }

  /**
   * Drop cached pinned snapshots when the stored privacy epoch changed. A
   * privacy write is the explicit exception to pin/prefix stability: every
   * session is re-pinned to the current (clean) revision on its next injection.
   */
  runtime.syncPrivacyEpoch = () => {
    const epoch = runtime.getPrivacyEpoch()
    if (epoch === runtime.privacyEpoch) return false
    runtime.privacyEpoch = epoch
    runtime.invalidateSnapshotCaches()
    return true
  }

  function effectiveSessionScope(sessionId, scopeCtx = null) {
    const stored = typeof sessionId === 'string' && sessionId.length > 0
      ? runtime.sessionContexts.get(sessionId)
      : undefined
    if (scopeCtx !== null && scopeCtx !== undefined && typeof scopeCtx === 'object') {
      return mergeScopeContexts(stored, scopeCtx)
    }
    return normalizeScopeContext(stored)
  }

  function rememberScope(sessionId, scopeCtx) {
    try { runtime.sessionContexts.set(sessionId, scopeCtx) } catch { /* ignore */ }
  }

  runtime.getSnapshot = (sessionId) => {
    // With a session id the ONLY valid source is the session's own snapshot
    // cache: falling back to `runtime.latest` served stale/unpinned text (F9).
    if (sessionId === null || sessionId === undefined) return runnerLatestSnapshot(runtime)
    try { runtime.syncPrivacyEpoch() } catch { /* ignore */ }
    return runtime.snapshotCache.get(sessionId) ?? null
  }

  runtime.setSessionScope = (sessionId, scopeCtx) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false
    if (scopeCtx === null || scopeCtx === undefined || typeof scopeCtx !== 'object') return false
    const next = normalizeScopeContext(scopeCtx)
    const previous = runtime.sessionContexts.get(sessionId)
    if (previous !== undefined && scopeSignature(previous) === scopeSignature(next)) return false
    runtime.sessionContexts.set(sessionId, next)
    // Invalidate the cached snapshot (at any revision) so the old-scope text is
    // never served again; the pin revision itself stays stable.
    runtime.snapshotCache.delete(sessionId)
    // Trigger a scoped refresh; the next text assembly sees scoped items
    // without a manual /memory refresh.
    const task = runtime.ensureSessionSnapshot(sessionId, next).catch(() => {})
    runtime.scopeRefresh.set(sessionId, task)
    task.finally(() => {
      if (runtime.scopeRefresh.get(sessionId) === task) runtime.scopeRefresh.delete(sessionId)
    }).catch(() => {})
    return true
  }

  runtime.ensureSessionSnapshot = async (sessionId, scopeCtx = null) => {
    await runtime.ensureReady()
    try { runtime.syncPrivacyEpoch() } catch { /* ignore */ }
    if (typeof sessionId === 'string' && sessionId.length > 0) runtime.lastSessionId = sessionId
    const effectiveCtx = effectiveSessionScope(sessionId, scopeCtx)
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      const stored = runtime.sessionContexts.get(sessionId)
      if (stored === undefined || scopeSignature(stored) !== scopeSignature(effectiveCtx)) {
        rememberScope(sessionId, effectiveCtx)
      }
    }
    const current = await runtime.repo.readCurrent()
    let pin = runtime.pins.get(sessionId)
    if (pin === null) {
      runtime.pins.pin(sessionId, current.revision)
      pin = runtime.pins.get(sessionId)
    }
    let store = current.store
    let revision = current.revision
    if (pin !== null && pin.revision !== current.revision) {
      try {
        const loaded = await runtime.repo.readRevision(pin.revision)
        store = loaded.store
        revision = pin.revision
      } catch {
        // The pinned generation was pruned/removed: repin to the current revision.
        runtime.pins.refresh(sessionId, current.revision)
        pin = runtime.pins.get(sessionId)
        revision = current.revision
        store = current.store
      }
    }
    const sig = scopeSignature(effectiveCtx)
    const cached = runtime.snapshotCache.get(sessionId)
    if (cached !== undefined && cached !== null && cached.revision === revision && cached.scopeSig === sig) {
      return cached
    }
    const snapshot = await computeSnapshot(revision, store, effectiveCtx)
    snapshot.scopeSig = sig
    snapshot.scopeCtx = effectiveCtx
    runtime.snapshotCache.set(sessionId, snapshot)
    return snapshot
  }

  runtime.refreshSnapshot = async (sessionId = null, options = {}) => {
    await runtime.ensureReady()
    try { runtime.syncPrivacyEpoch() } catch { /* ignore */ }
    const opts = options !== null && typeof options === 'object' ? options : {}
    if (sessionId !== null && sessionId !== undefined) {
      const context = opts.context
      const cwd = context?.session?.header?.cwd ?? context?.session?.cwd
        ?? context?.cwd ?? context?.agent?.cwd ?? null
      const stored = runtime.sessionContexts.get(sessionId)
      let effective = normalizeScopeContext(stored)
      if (typeof cwd === 'string' && cwd.length > 0) {
        // The host's current cwd wins over the stored workspace/project root:
        // cold sessions that gain a cwd later, and sessions whose workspace
        // changes mid-flight, must recompute at the same pin revision instead
        // of serving the stale scope forever.
        effective = mergeScopeContexts(effective, { workspace: cwd, project: { root: cwd } })
      }
      if (opts.scopeCtx !== null && opts.scopeCtx !== undefined && typeof opts.scopeCtx === 'object') {
        effective = mergeScopeContexts(effective, opts.scopeCtx)
      }
      if (stored === undefined || scopeSignature(stored) !== scopeSignature(effective)) rememberScope(sessionId, effective)
      if (opts.forceRepin === true) {
        // Privacy epoch / explicit repin: drop the old pin so the session is
        // pinned to the current revision (clean after forget/purge).
        try { runtime.pins.clear(sessionId) } catch { /* ignore */ }
      } else if (Number.isInteger(opts.pinRevision) && runtime.pins.get(sessionId) === null) {
        runtime.pins.pin(sessionId, opts.pinRevision)
      }
      return runtime.ensureSessionSnapshot(sessionId, effective)
    }
    const current = await runtime.repo.readCurrent()
    const latestCtx = normalizeScopeContext(opts.scopeCtx ?? {})
    const snap = await computeSnapshot(current.revision, current.store, latestCtx)
    snap.scopeSig = scopeSignature(latestCtx)
    snap.scopeCtx = latestCtx
    runtime.latest = snap
    return snap
  }

  runtime.refreshSession = async (sessionId, scopeCtx = null) => {
    await runtime.ensureReady()
    try { runtime.syncPrivacyEpoch() } catch { /* ignore */ }
    if (typeof sessionId === 'string' && sessionId.length > 0) runtime.lastSessionId = sessionId
    const current = await runtime.repo.readCurrent()
    const effectiveCtx = effectiveSessionScope(sessionId, scopeCtx)
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      const stored = runtime.sessionContexts.get(sessionId)
      if (stored === undefined || scopeSignature(stored) !== scopeSignature(effectiveCtx)) rememberScope(sessionId, effectiveCtx)
    }
    runtime.pins.refresh(sessionId, current.revision)
    const snapshot = await runtime.ensureSessionSnapshot(sessionId, effectiveCtx)
    return { sessionId, revision: snapshot.revision, metrics: snapshot.metrics, scopeSig: snapshot.scopeSig }
  }

  runtime.ensureReady = async () => {
    if (runtime.readyPromise === undefined) runtime.readyPromise = initialize()
    return runtime.readyPromise
  }

  runtime.runCycle = async ({ trigger = 'manual', stages = null } = {}) => {
    await runtime.ensureReady()
    if (trigger === 'idle') {
      const dirty = await runtime.v2Dirty()
      if (dirty?.dirty === true) {
        return { ok: false, status: 'paused_v2_dirty', stages: [], error: 'v2-dirty-after-cutover' }
      }
    }
    const client = runtime.getModelClient()
    const result = await runDreamCycle({ repo: runtime.repo, config, client, trigger, stages, now: runtime.now(), sessionId: null })
    try { await runtime.refreshSnapshot() } catch { /* snapshot refresh is best effort */ }
    return result
  }

  runtime.acceptProposal = async ({ dreamId, opIndexes = null } = {}) => {
    await runtime.ensureReady()
    const result = await acceptProposal({ repo: runtime.repo, dreamId, opIndexes, now: runtime.now() })
    if (result.ok === true) {
      try { await runtime.refreshSnapshot() } catch { /* best effort */ }
    }
    return result
  }

  runtime.rejectProposal = async ({ dreamId, reason = '' } = {}) => {
    await runtime.ensureReady()
    return rejectProposal({ repo: runtime.repo, dreamId, reason, now: runtime.now() })
  }

  runtime.rollbackDream = async ({ dreamId } = {}) => {
    await runtime.ensureReady()
    const result = await rollbackDream({ repo: runtime.repo, dreamId, now: runtime.now() })
    if (result.ok === true) {
      try { await runtime.refreshSnapshot() } catch { /* best effort */ }
    }
    return result
  }

  runtime.rollbackRevision = async (revision) => {
    await runtime.ensureReady()
    const result = await runtime.repo.rollback(revision, { reason: `manual rollback to revision ${revision}`, now: runtime.now() })
    try { await runtime.refreshSnapshot() } catch { /* best effort */ }
    return { ok: true, status: 'rolled-back', revision: result.revision, noop: result.noop === true }
  }

  runtime.v2Dirty = async () => {
    try {
      await runtime.ensureReady()
      return await checkV2Dirty({ memoryDir: config.memoryDir, root: config.root, now: runtime.now() })
    } catch (error) {
      return { dirty: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Migration overview for the page: is a v2 store present, how much is in
   * it, has it been migrated, and has v2 been written since the cutover?
   */
  runtime.migrationStatus = async () => {
    try {
      await runtime.ensureReady()
      let v2Present = false
      let v2Counts = null
      try {
        v2Present = v2DataPresent(runtime.config)
        if (v2Present) {
          const migration = await import('./store/migration-v2.js')
          const v2 = await migration.readV2Store(runtime.config.memoryDir)
          v2Counts = migration.v2Counts(v2)
        }
      } catch { /* v2 inspection is optional */ }
      let migrated = false
      try { migrated = runtime.repo.coordination.getMeta('v2_migration', null) !== null } catch { /* ignore */ }
      let dirty = false
      let changedFiles = []
      try {
        const checked = await checkV2Dirty({ memoryDir: runtime.config.memoryDir, root: runtime.config.root, config, now: runtime.now() })
        dirty = checked?.dirty === true
        changedFiles = Array.isArray(checked?.changedFiles) ? checked.changedFiles : []
      } catch { /* not migrated yet */ }
      let revision = 0
      try { revision = await runtime.repo.currentRevision() } catch { revision = 0 }
      return { v2Present, v2Counts, migrated, dirty, changedFiles, v3Empty: revision === 0, revision }
    } catch {
      return { v2Present: false, v2Counts: null, migrated: false, dirty: false, changedFiles: [], v3Empty: false, revision: 0 }
    }
  }

  /** Last few committed generations as a compact timeline for the overview. */
  runtime.recentRevisions = async (limit = 8) => {
    try {
      await runtime.ensureReady()
      const revisions = await runtime.repo.listRevisions()
      const out = []
      for (const revision of revisions.slice(-Math.max(1, limit)).reverse()) {
        try {
          const manifest = JSON.parse(await readFile(join(config.root, 'generations', String(revision).padStart(6, '0'), 'manifest.json'), 'utf8'))
          out.push({
            revision: manifest.revision,
            parent: manifest.parent ?? null,
            reason: typeof manifest.reason === 'string' ? manifest.reason : null,
            revertedTo: manifest.revertedTo ?? null,
            createdAt: manifest.createdAt ?? null,
            counts: manifest.counts ?? null,
          })
        } catch { /* skip unreadable manifest */ }
      }
      return out
    } catch {
      return []
    }
  }

  runtime.inspectStatus = async () => {
    await runtime.ensureReady()
    const current = await runtime.repo.readCurrent()
    const counts = {
      details: current.store.details.length,
      keys: current.store.keys.length,
      experiences: current.store.experiences.length,
      capabilities: current.store.capabilities.length,
      suppressions: current.store.suppressions.length,
    }
    const active = {
      keys: current.store.keys.filter((item) => item.status === 'active').length,
      experiences: current.store.experiences.filter((item) => item.status === 'active').length,
      capabilities: current.store.capabilities.filter((item) => item.status === 'active').length,
    }
    const cursor = runtime.repo.coordination.getDreamCursor()
    const processedDetails = new Set(cursor.processedDetailIds ?? [])
    const processedKeys = new Set(cursor.processedKeyIds ?? [])
    const processedExperiences = new Set(cursor.processedExperienceIds ?? [])
    const unprocessedDetails = current.store.details.filter((item) => !processedDetails.has(item.id)).length
    const unprocessedKeys = current.store.keys.filter((item) => item.status === 'active' && !processedKeys.has(item.id)).length
    const unprocessedExperiences = current.store.experiences.filter((item) => item.status === 'active' && !processedExperiences.has(item.id)).length
    const lastCycle = runtime.repo.coordination.lastCycle()
    const usageToday = runtime.repo.coordination.usageSince(startOfLocalDay(runtime.now()))
    const lock = inspectDreamLock(config.root, { now: runtime.now() })
    const dirtyV2 = await runtime.v2Dirty()
    const migration = await runtime.migrationStatus()
    const recentRevisions = await runtime.recentRevisions(8)
    const snapshot = await runtime.refreshSnapshot()
    const capture = summarizeCaptureHealth({ coordination: runtime.repo.coordination, store: current.store, now: runtime.now() })
    runtime.health.capture = capture
    return {
      revision: current.revision,
      counts,
      active,
      unprocessedDetails,
      unprocessedKeys,
      unprocessedExperiences,
      lastCycle,
      usageToday,
      lock,
      dirtyV2,
      migration,
      recentRevisions,
      injection: { metrics: snapshot.metrics, text: snapshot.text },
      model: runtime.modelInfo(),
      transfer: null,
      capture,
      health: { ...runtime.health, capture },
    }
  }

  /** Persisted capture job/ledger health (A7, survives restart). */
  runtime.captureHealth = async () => {
    await runtime.ensureReady()
    let store = null
    try { store = (await runtime.repo.readCurrent()).store } catch { /* best effort */ }
    const capture = summarizeCaptureHealth({ coordination: runtime.repo?.coordination, store, now: runtime.now() })
    runtime.health.capture = capture
    return capture
  }

  runtime.doctor = async () => {
    await runtime.ensureReady()
    let current
    try {
      current = await runtime.repo.readCurrent()
    } catch (error) {
      return { ok: false, code: error?.code ?? 'read-failed', message: error instanceof Error ? error.message : String(error) }
    }
    const invariants = validateStore(current.store, { config })
    let index = { ok: true, errors: [] }
    if (current.revision > 0) {
      try {
        const { verifyIndex, ensureIndexFor } = await import('./retrieval/search.js')
        // Doctor is a health check, not a write: a missing/derived index is
        // rebuildable, so make sure it exists before verifying it.
        if (typeof ensureIndexFor === 'function') {
          await ensureIndexFor({ root: config.root, revision: current.revision, store: current.store, manifest: current.manifest })
        }
        index = await verifyIndex({ root: config.root, revision: current.revision, store: current.store })
      } catch (error) {
        index = { ok: false, errors: [{ code: 'index-check-failed', message: error instanceof Error ? error.message : String(error) }] }
      }
    }
    const dirtyV2 = await runtime.v2Dirty()
    const pending = await listPendingReviews(config.root)
    const lock = inspectDreamLock(config.root, { now: runtime.now() })
    let backups = []
    try { backups = (await runtime.repo.listBackups()).slice(0, 5).map((item) => ({ name: item.name, revision: item.revision, createdAt: item.createdAt })) } catch { /* ignore */ }
    const backup = runtime.health.backup ?? { status: 'idle', error: null, revision: null, at: null }
    const capture = summarizeCaptureHealth({ coordination: runtime.repo.coordination, store: current.store, now: runtime.now() })
    runtime.health.capture = capture
    return {
      ok: invariants.ok && index.ok !== false && backup.status !== 'error',
      node: process.version,
      revision: current.revision,
      counts: current.manifest?.counts ?? null,
      invariants: { ok: invariants.ok, errors: invariants.errors, warnings: invariants.warnings },
      index: { ok: index.ok, errors: index.errors },
      coordinator: 'ok',
      model: runtime.modelInfo(),
      autoMode: config.autoMode,
      dirtyV2,
      catchup: runtime.health.catchupUnavailable === true ? { unavailable: true } : runtime.catchup,
      lastCompaction: runtime.lastCompaction,
      lock,
      pendingReviews: pending.map((item) => item.id),
      backups,
      backupsOnStartup: runtime.backupsOnStartup,
      backup: { ...backup },
      capture,
      captures: capture,
      health: { ...runtime.health, capture },
    }
  }

  runtime.feedback = async ({ objectId, result, note = '', sessionId = null } = {}) => {
    await runtime.ensureReady()
    const applied = await recordFeedback(runtime.repo, { objectId, result, note, sessionId, now: runtime.now() })
    if (applied.ok === true) {
      try { await runtime.refreshSnapshot() } catch { /* best effort */ }
    }
    return applied
  }

  runtime.forget = async ({ objectId, mode = 'suppress', reason = '' } = {}) => {
    await runtime.ensureReady()
    const applied = await forgetObject(runtime.repo, { objectId, mode, reason, now: runtime.now() })
    if (applied.ok === true) {
      // Forget/archive bumps the privacy epoch in the same commit; drop the
      // pinned snapshot caches immediately (adapter detects the change too).
      try { runtime.syncPrivacyEpoch() } catch { /* ignore */ }
      try { await runtime.refreshSnapshot() } catch { /* best effort */ }
    }
    return applied
  }

  runtime.purge = async ({ objectId = null, text = null, confirm = false } = {}) => {
    await runtime.ensureReady()
    let applied
    const hasObjectId = typeof objectId === 'string' && objectId.length > 0
    const hasText = typeof text === 'string' && text.trim().length > 0
    if (hasText && !hasObjectId) {
      applied = await purgeText(runtime.repo, { text, confirm, now: runtime.now(), config })
    } else {
      applied = await purgeObject(runtime.repo, { objectId, text, confirm, now: runtime.now(), config })
      // A caller that passes both (older `/memory purge <text>` / bridge code)
      // gets a text purge when the objectId is not a known object.
      if (applied?.ok === false && applied?.code === 'not-found' && hasText) {
        applied = await purgeText(runtime.repo, { text, confirm, now: runtime.now(), config })
      }
    }
    if (applied.ok === true) {
      try { runtime.syncPrivacyEpoch() } catch { /* ignore */ }
      try { await runtime.refreshSnapshot() } catch { /* best effort */ }
    }
    return applied
  }

  /**
   * Shared direct remember write (U1): `/remember`, the page "记住此条" button
   * and the bridge remember action all land here. Writes one primary L1 as a
   * user/operator record without requiring a captureRequestId.
   */
  runtime.rememberDirect = async (input = {}) => {
    await runtime.ensureReady()
    const body = input !== null && typeof input === 'object' ? input : {}
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim().length > 0
      ? body.sessionId.trim()
      : null
    let scopeCtx = body.scopeCtx
    if (scopeCtx === null || scopeCtx === undefined || typeof scopeCtx !== 'object') {
      scopeCtx = sessionId !== null
        ? (runtime.sessionContexts.get(sessionId) ?? runtime.scopeContextOf(sessionId))
        : {}
    }
    if (sessionId !== null) runtime.lastSessionId = sessionId
    const result = await writeRememberEntry({
      repo: runtime.repo,
      input: { ...body, sessionId, scopeCtx: scopeCtx ?? {} },
      now: runtime.now(),
      reason: typeof body.reason === 'string' && body.reason.length > 0 ? body.reason : 'ui:remember',
      createdBy: 'operator',
    })
    // L1 is not injected, so pinned text is unchanged; only the latest/overview
    // snapshot needs its revision refreshed.
    try { await runtime.refreshSnapshot() } catch { /* best effort */ }
    return result
  }

  runtime.maintenance = async () => {
    await runtime.ensureReady()
    return maintenanceScan(runtime.repo, { now: runtime.now(), config })
  }

  runtime.maintenanceScan = async ({ now = runtime.now() } = {}) => {
    await runtime.ensureReady()
    return maintenanceScan(runtime.repo, { now, config })
  }

  runtime.migrateV2 = async (options = {}) => {
    await runtime.ensureReady()
    const result = await migrateV2Store({
      memoryDir: config.memoryDir,
      root: config.root,
      config,
      now: runtime.now(),
      reimport: options?.reimport === true,
    })
    if (result.ok === true && result.migrated === true) {
      try { await runtime.refreshSnapshot() } catch { /* best effort */ }
    }
    return result
  }

  /** Export the four layers (format 2) to <memoryDir>/transfer/<name>.json. */
  runtime.exportToTransfer = async () => {
    await runtime.ensureReady()
    const transfer = await import('./transfer.js')
    const { mkdir } = await import('node:fs/promises')
    const dir = join(config.memoryDir, 'transfer')
    await mkdir(dir, { recursive: true })
    const stamp = new Date(runtime.now()).toISOString().replace(/[:.]/g, '-')
    const file = join(dir, `dsh-structured-memory-v3-${stamp}.json`)
    const result = await transfer.exportToFile(runtime.repo, file, { includeInactive: true, now: runtime.now(), pluginVersion: '3.0.0' })
    return { ...result, file }
  }

  /** Preview or apply an exported bundle read from a local JSON file. */
  runtime.importFromFile = async (file, { confirm = false, trust = 'untrusted' } = {}) => {
    await runtime.ensureReady()
    const { readFile } = await import('node:fs/promises')
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      return { ok: false, code: 'read-failed', message: error instanceof Error ? error.message : String(error) }
    }
    const transfer = await import('./transfer.js')
    const v3 = transfer.parseExportBundle(text)
    let result
    if (v3.ok) {
      result = await transfer.importBundle(runtime.repo, v3.bundle, { trust, dryRun: !confirm, now: runtime.now() })
    } else {
      const v2 = transfer.parseV2ExportBundle(text)
      if (!v2.ok) return { ok: false, code: v3.code ?? 'invalid-export', message: v3.message ?? 'invalid export bundle', errors: v3.errors ?? [] }
      result = await transfer.importV2Bundle(runtime.repo, v2.bundle, { trust, dryRun: !confirm, now: runtime.now() })
    }
    if (confirm && result.ok === true) {
      try { await runtime.refreshSnapshot() } catch { /* best effort */ }
    }
    return result
  }

  runtime.recall = async ({ query, sessionId = null, scopeCtx = {} } = {}) => {
    await runtime.ensureReady()
    return recallMemory(runtime.repo, { query, ...(sessionId === null ? {} : { sessionId }) }, scopeCtx)
  }

  runtime.get = async (id) => {
    await runtime.ensureReady()
    return getMemory(runtime.repo, id)
  }

  runtime.captureContextText = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return ''
    const pending = runtime.pendingCapture.get(sessionId)
    if (pending === undefined) return ''
    const now = runtime.now()
    if (pending.expiresAt <= now) {
      runtime.pendingCapture.delete(sessionId)
      return ''
    }
    const row = runtime.repo?.getCaptureRequest(pending.id)
    if (row !== null && row !== undefined && row.usedAt !== null && row.usedAt !== undefined) {
      runtime.pendingCapture.delete(sessionId)
      return ''
    }
    return [
      '<memory_capture_request>',
      `用户在本会话明确要求记住或纠正某事。如需写入长期记忆，调用 remember 一次并带上 captureRequestId="${pending.id}"，同时给出与用户原消息一致的 quote 或 messageSeq。`,
      '只保存用户明确要求的那部分内容；不要用这个请求保存其他信息。',
      '</memory_capture_request>',
    ].join('\n')
  }

  runtime.handleUserMessage = async ({ sessionId, text, seq = null, turn = null }) => {
    await runtime.ensureReady()
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    runtime.lastSessionId = sessionId
    const rawText = typeof text === 'string' ? text : String(text ?? '')
    // Natural-language "不要记这个 / don't remember this": never mint a token;
    // try to suppress the referenced object or the current sourceRef instead.
    if (detectForgetRequest(rawText).matched) {
      try {
        const applied = await forgetFromMessage(runtime.repo, {
          sessionId,
          text: rawText,
          seq: Number.isInteger(seq) ? seq : null,
          now: runtime.now(),
        })
        runtime.lastForget = { ...applied, sessionId, at: runtime.now() }
        if (applied?.ok === true) {
          const pending = runtime.pendingCapture.get(sessionId)
          if (pending !== undefined && (pending.seq === null || pending.seq === undefined || pending.seq === seq)) {
            runtime.pendingCapture.delete(sessionId)
          }
          try { runtime.syncPrivacyEpoch() } catch { /* ignore */ }
          try { await runtime.refreshSnapshot() } catch { /* best effort */ }
        }
        return applied
      } catch {
        return null
      }
    }
    const intent = detectExplicitMemoryRequest(rawText)
    if (!intent.matched) return null
    try {
      const issued = await issueCaptureIntentToken(runtime.repo, {
        sessionId,
        text: rawText,
        seq,
        turn,
        kind: 'remember',
        ttlMs: 15 * 60 * 1000,
      })
      if (issued === null) return null
      runtime.pendingCapture.set(sessionId, { id: issued.id, expiresAt: issued.expiresAt, seq, at: runtime.now() })
      const row = runtime.repo.getCaptureRequest(issued.id)
      return row === null || row === undefined
        ? { id: issued.id, expiresAt: issued.expiresAt, kind: 'remember', sessionId, messageSeq: seq, turn }
        : { ...row, strong: issued.strong, phrase: issued.phrase }
    } catch {
      return null
    }
  }

  runtime.onCompaction = async (compaction, extra = {}) => {
    await runtime.ensureReady()
    const sessionId = compaction?.sessionId
    if (typeof sessionId === 'string' && sessionId.length > 0) runtime.lastSessionId = sessionId
    const notes = Array.isArray(extra.notes) && extra.notes.length > 0
      ? extra.notes
      : (typeof sessionId === 'string' ? runtime.getNotes(sessionId) : [])
    let result
    try {
      result = await captureCompaction({
        repo: runtime.repo,
        config,
        client: runtime.getModelClient(),
        compaction,
        shadowedMessages: Array.isArray(extra.shadowedMessages) ? extra.shadowedMessages : [],
        notes,
        now: runtime.now(),
      })
    } catch (error) {
      result = { ok: false, status: 'error', detailIds: [], error: error instanceof Error ? error.message : String(error) }
    }
    runtime.lastCompaction = {
      compactionId: compaction?.compactionId ?? null,
      sessionId: sessionId ?? null,
      at: runtime.now(),
      status: result.status,
      detailIds: result.detailIds ?? [],
      revision: result.revision ?? null,
      error: result.error ?? null,
    }
    if (result.ok === true && result.status === 'captured' && typeof sessionId === 'string') runtime.clearNotes(sessionId)
    try { await runtime.refreshSnapshot() } catch { /* best effort */ }
    try {
      const current = await runtime.repo.readCurrent()
      runtime.health.capture = summarizeCaptureHealth({ coordination: runtime.repo.coordination, store: current.store, now: runtime.now() })
    } catch { /* best effort */ }
    return result
  }

  /**
   * C2 operator backfill: retry capture_pending / checkpoint-only compactions.
   * Dry-run by default (returns the list with retryable/reason/estimate); pass
   * `{confirm:true}` to write. Exposed for a future `/memory backfill-captures`
   * command or bridge action; it never runs automatically from dream/scheduler.
   */
  runtime.backfillCaptures = async (options = {}) => {
    await runtime.ensureReady()
    const opts = options !== null && typeof options === 'object' ? options : {}
    const result = await retryPendingCaptures({
      ...opts,
      repo: runtime.repo,
      config: opts.config ?? config,
      client: opts.client !== undefined ? opts.client : runtime.getModelClient(),
      now: opts.now !== undefined ? opts.now : runtime.now(),
    })
    if (result.ok === true && result.captured > 0) {
      try { await runtime.refreshSnapshot() } catch { /* best effort */ }
    }
    try {
      const current = await runtime.repo.readCurrent()
      runtime.health.capture = summarizeCaptureHealth({ coordination: runtime.repo.coordination, store: current.store, now: runtime.now() })
    } catch { /* best effort */ }
    return result
  }
  runtime.retryPendingCaptures = runtime.backfillCaptures

  async function initialize() {
    try {
      const repo = await openRepository({ config, now: runtime.now })
      runtime.repo = repo
      try { runtime.privacyEpoch = runtime.getPrivacyEpoch() } catch { runtime.privacyEpoch = null }
      runtime.health.coordinator = 'ok'
    } catch (error) {
      runtime.health.coordinator = error?.code === 'coordinator-unavailable' ? 'coordinator-unavailable' : 'error'
      runtime.health.initError = error instanceof Error ? error.message : String(error)
      runtime.initError = runtime.health.initError
      throw error
    }

    // Optional daily backup on startup. The backup itself is never awaited here
    // (initialize must not block on it); the tracked promise plus
    // runtime.health.backup make success/failure observable via runtime.doctor().
    const startupRevision = runtime.repo.coordination.getCurrent().revision
    runtime.health.backup = { status: 'pending', error: null, revision: startupRevision, at: runtime.now() }
    runtime.startupBackup = (async () => {
      try {
        const backups = await runtime.repo.listBackups()
        const latest = backups[0]
        const latestAt = Date.parse(latest?.createdAt ?? '')
        const stale = latest === undefined || !Number.isFinite(latestAt) || runtime.now() - latestAt > 24 * 60 * 60 * 1000
        if (!stale || startupRevision <= 0) {
          runtime.health.backup = { status: 'idle', error: null, revision: startupRevision, at: runtime.now(), skipped: true }
          return { ok: true, skipped: true, revision: startupRevision }
        }
        const created = await runtime.repo.backup({ label: 'auto', now: runtime.now() })
        // Only a completed, validated backup counts as a startup backup.
        runtime.backupsOnStartup = true
        runtime.health.backup = { status: 'ok', error: null, revision: created?.meta?.revision ?? startupRevision, at: runtime.now(), dir: created?.dir ?? null }
        return { ok: true, ...created }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        runtime.health.backup = { status: 'error', error: message, code: error?.code ?? null, revision: startupRevision, at: runtime.now() }
        try { console.error('[dsh-structured-memory] startup backup failed:', message) } catch { /* ignore */ }
        return { ok: false, error: message, revision: startupRevision }
      }
    })()

    // Compute the initial snapshot directly (refreshSnapshot awaits
    // ensureReady, which would deadlock inside initialize).
    try {
      const current = await runtime.repo.readCurrent()
      runtime.latest = await computeSnapshot(current.revision, current.store, {})
      runtime.health.capture = summarizeCaptureHealth({ coordination: runtime.repo.coordination, store: current.store, now: runtime.now() })
    } catch { /* keep empty snapshot */ }

    runtime.scheduler = new DreamScheduler({
      repo: runtime.repo,
      config,
      runCycle: (options) => runtime.runCycle(options),
      now: runtime.now,
      localAgents: () => collectRunningAgents(ctx),
    })

    runtime.ready = true
    return runtime.repo
  }

  return runtime
}

function runnerLatestSnapshot(runtime) {
  return runtime.latest ?? { revision: 0, text: '', metrics: null }
}

// ---------------------------------------------------------------------------
// Host wiring
// ---------------------------------------------------------------------------

function setupV3Commands(ctx, runtime) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.effect(() => {
      const handlers = createCommandHandlers(runtime)
      const disposers = []
      try {
        disposers.push(commandCtx.commands.register({
          definitionId: 'dsh-structured-memory-dream',
          name: 'dream',
          description: '记忆梦境：status | now [integrate|distill|generalize|maintain] | review <id> | apply <id> | reject <id> | rollback <id>',
          input: { hint: 'status | now [stage] | review <id> | apply <id> [ops] | reject <id> [reason] | rollback <id>' },
          handler: (invocation) => handlers.dream(invocation),
        }))
        disposers.push(commandCtx.commands.register({
          definitionId: 'dsh-structured-memory-memory',
          name: 'memory',
          description: '结构化记忆：status | recall <关键词> | get <id> | refresh | feedback | forget | purge --confirm | migrate --confirm | doctor',
          input: { hint: 'status | recall <q> | get <id> | refresh | feedback <id> <result> | forget <id> | purge <text> --confirm | migrate --confirm | doctor' },
          handler: (invocation) => handlers.memory(invocation),
        }))
        disposers.push(commandCtx.commands.register({
          definitionId: 'dsh-structured-memory-remember',
          name: 'remember',
          description: '手动记住：/remember <文本> [--global|--workspace|--project]。直接写入一条 primary L1（用户来源、剥离 <private>，不需要模型 token）；默认写入当前会话 workspace 范围，没有会话 cwd 时写 global。',
          input: { hint: '<文本> [--global|--workspace|--project]' },
          handler: (invocation) => handlers.remember(invocation),
        }))
      } catch (error) {
        try { console.error('[dsh-structured-memory] v3 command registration failed:', error) } catch { /* ignore */ }
      }
      return () => {
        for (const dispose of disposers) {
          try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ }
        }
      }
      }, 'dsh-structured-memory: /dream, /memory and /remember commands')
  })
}

function setupCaptureContext(ctx, runtime) {
  if (ctx.systemPrompt === undefined || ctx.systemPrompt === null || typeof ctx.systemPrompt.context !== 'function') {
    return () => {}
  }
  try {
    return ctx.systemPrompt.context({
      name: 'dsh-structured-memory-capture',
      order: 131,
      text: (context) => {
        try {
          const sessionId = sessionIdFromContext(context)
          return runtime.captureContextText(sessionId)
        } catch {
          return ''
        }
      },
    })
  } catch {
    return () => {}
  }
}

/**
 * Mount the v3 plugin. Registers tools/commands immediately (they await the
 * async repository init inside execute/handler); event wiring and the bridge
 * are installed once the runtime is ready. Failures never crash the host: they
 * surface through doctor/health and are logged.
 */
export function apply(ctx, rawConfig = {}) {
  let runtime
  try {
    runtime = createRuntime(ctx, rawConfig)
  } catch (error) {
    try { console.error('[dsh-structured-memory] v3 runtime creation failed:', error) } catch { /* ignore */ }
    return
  }
  runtime.ctx = ctx

  // Skill + commands + capture context can register synchronously.
  try { registerMemorySkill(ctx) } catch { /* ignore */ }
  setupV3Commands(ctx, runtime)
  setupCaptureContext(ctx, runtime)

  // Tools registration is synchronous; each execute awaits getRepo().
  try {
    setupV3Tools({
      ctx,
      getRepo: async () => runtime.ensureReady(),
      getConfig: () => runtime.config,
      getRuntime: () => runtime,
    })
  } catch (error) {
    try { console.error('[dsh-structured-memory] v3 tool registration failed:', error) } catch { /* ignore */ }
  }

  // Async initialisation: repository, bridge, event adapter, startup catch-up.
  const ready = runtime.ensureReady().then(async () => {
    try {
      installBridge({
        ctx,
        getRepo: async () => runtime.ensureReady(),
        getConfig: () => runtime.config,
        getRuntime: () => runtime,
      })
    } catch (error) {
      try { console.error('[dsh-structured-memory] v3 bridge install failed:', error) } catch { /* ignore */ }
    }

    try {
      const adapter = installSessionEventAdapter({
        ctx,
        getRepo: async () => runtime.ensureReady(),
        getConfig: () => runtime.config,
        scheduler: runtime.scheduler,
        getNotes: (sessionId) => runtime.getNotes(sessionId),
        getClient: () => runtime.getModelClient(),
        client: null,
        onCompaction: (compaction, extra) => runtime.onCompaction(compaction, extra),
        onUserMessage: (info) => runtime.handleUserMessage(info),
        onActivity: (info) => {
          if (typeof info?.sessionId === 'string' && info.sessionId.length > 0) runtime.lastSessionId = info.sessionId
          if (info?.sessionId && info?.scopeCtx) runtime.setSessionScope(info.sessionId, info.scopeCtx)
        },
        now: runtime.now,
      })
      runtime.eventAdapter = adapter
    } catch (error) {
      try { console.error('[dsh-structured-memory] v3 event adapter install failed:', error) } catch { /* ignore */ }
    }

    try {
      const injection = registerSessionInjectionContext({
        ctx,
        getRepo: async () => runtime.ensureReady(),
        getConfig: () => runtime.config,
        pins: runtime.pins,
        getSnapshot: (sessionId) => runtime.getSnapshot(sessionId),
        refreshSnapshot: (sessionId, options) => runtime.refreshSnapshot(sessionId, options),
        sessionIdOf: (context) => sessionIdFromContext(context),
        runtime,
      })
      runtime.injectionContext = injection
    } catch (error) {
      try { console.error('[dsh-structured-memory] v3 injection context install failed:', error) } catch { /* ignore */ }
    }

    try {
      const result = await startupCatchUp({
        ctx,
        getRepo: async () => runtime.ensureReady(),
        getConfig: () => runtime.config,
        client: runtime.getModelClient(),
        now: runtime.now,
        onCompaction: (compaction, extra) => runtime.onCompaction(compaction, extra),
      })
      runtime.catchup = result
      runtime.health.catchupUnavailable = result?.unavailable === true
    } catch (error) {
      runtime.catchup = { unavailable: true, error: error instanceof Error ? error.message : String(error) }
      runtime.health.catchupUnavailable = true
    }

    try {
      runtime.scheduler.start()
    } catch { /* ignore */ }
  }).catch((error) => {
    runtime.initError = error instanceof Error ? error.message : String(error)
    try { console.error('[dsh-structured-memory] v3 init failed:', runtime.initError) } catch { /* ignore */ }
  })
  // Keep a handle for diagnostics / tests; never let the promise reject unhandled.
  runtime.initialized = ready

  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => {
        try { runtime.scheduler?.stop() } catch { /* ignore */ }
        try { runtime.eventAdapter?.dispose?.() } catch { /* ignore */ }
        try { runtime.injectionContext?.dispose?.() } catch { /* ignore */ }
        try { runtime.repo?.close?.() } catch { /* ignore */ }
      }, 'dsh-structured-memory: v3 lifecycle')
    } catch { /* ignore */ }
  }
  return runtime
}

/** Minimal note holder used when tools.js has not created one yet. */
export function createNotesHolder() {
  const store = new Map()
  return {
    get(sessionId) {
      return store.get(String(sessionId ?? '')) ?? []
    },
    add(sessionId, content) {
      const key = String(sessionId ?? '')
      const list = store.get(key) ?? []
      list.push(String(content ?? ''))
      while (list.length > 50) list.shift()
      store.set(key, list)
    },
    clear(sessionId) {
      store.delete(String(sessionId ?? ''))
    },
  }
}

function createNotesHolderFromRuntime(runtime) {
  return createNotesHolder()
}

/**
 * When the host is still on the v2 rollback (v3Enabled true but an unmigrated
 * v2 store exists), the v3 plugin entry is NOT mounted — so `/memory migrate`
 * from the v3 entry would be unreachable and the operator would be stuck.
 * Register a tiny `/memory` command in that fallback state: status + migrate.
 * After a successful migration the next DSH start auto-detects the v3 store
 * and switches to v3.
 *
 * @returns {boolean} whether the helper command was registered
 */
export function installV2MigrationHelper(ctx, rawConfig = {}) {
  try {
    if (ctx === undefined || ctx === null || typeof ctx.inject !== 'function') return false
    const raw = rawConfig !== null && typeof rawConfig === 'object' ? rawConfig : {}
    if (raw.v3Enabled === false) return false
    if (!v2DataPresent(raw) || v3StorePresent(raw)) return false
    let config
    try {
      config = ensureConfig(unwrapConfigCells(raw))
    } catch {
      return false
    }
    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.effect(() => {
        let dispose = () => {}
        try {
          dispose = commandCtx.commands.register({
            definitionId: 'dsh-structured-memory-migrate-v3',
            name: 'memory',
            description: 'v2 兼容模式：/memory migrate --confirm 把 v2 记忆迁移到 v3（先退出所有其他 DSH 实例，迁移后重启 DSH 启用 v3）；/memory status 查看状态',
            input: { hint: 'migrate [--confirm] | status' },
            handler: async (invocation) => {
              const arg = String(invocation?.rawInput ?? '').trim().toLowerCase()
              if (arg === 'status' || arg.length === 0) {
                return {
                  kind: 'success',
                  text: '当前运行在 v2 兼容模式：检测到尚未迁移到 v3 的 v2 记忆数据。运行 /memory migrate --confirm 迁移（会先备份 v2 数据并创建 v3 修订）；迁移完成后重启 DSH 即自动启用 v3。',
                }
              }
              if (!arg.startsWith('migrate')) {
                return { kind: 'error', text: 'v3 尚未启用：当前仅支持 /memory migrate --confirm 与 /memory status。迁移完成后重启 DSH 启用 v3（四层记忆与 v3 页面）。' }
              }
              if (!arg.includes('--confirm')) {
                return { kind: 'error', text: 'v2 → v3 迁移会先备份 v2 文件并创建 v3 修订，不会改写 v2 数据。请先退出所有其他共享 ~/.dsh 的 DSH 实例，然后运行 /memory migrate --confirm。' }
              }
              const result = await migrateV2Store({ memoryDir: config.memoryDir, root: config.root, config, now: Date.now() })
              if (result?.ok !== true) {
                return { kind: 'error', text: `迁移失败（current 未切换，v2 仍可用）：${result?.message ?? result?.code ?? 'error'}` }
              }
              if (result.migrated === false) {
                return { kind: 'success', text: `未重复迁移：${result.reason ?? 'v3 存储已存在'}。重启 DSH 后自动启用 v3。` }
              }
              return {
                kind: 'success',
                text: `v2 → v3 迁移完成：修订 ${result.revision} · 备份 ${result.backupDir ?? '—'} · ${JSON.stringify(result.counts ?? {})}。当前进程仍运行 v2；请重启 DSH，重启后将自动启用 v3 四层记忆与 v3 页面（v2 文件保留为只读副本）。`,
              }
            },
          })
        } catch (error) {
          try { console.error('[dsh-structured-memory] v2 migration helper registration failed:', error) } catch { /* ignore */ }
        }
        return () => { try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ } }
      }, 'dsh-structured-memory: v2→v3 migration helper command')
    })
    return true
  } catch {
    return false
  }
}

export { recallMemory, getMemory, readDreamArtifacts, listPendingReviews, estimateInjectionTokens, nowIso }
