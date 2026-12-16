/**
 * Sparse Auto Dream scheduler: global idle gate, cross-process agent & runner
 * leases (with dead-PID reclamation), batch thresholds, and daily token budget (§5.3).
 */

import { randomBytes } from 'node:crypto'
import { ensureConfig, requireModel } from '../config.js'
import { listEpisodes } from '../store/episodes.js'

const AGENT_LEASE_TTL_MS = 90_000
const AGENT_HEARTBEAT_MS = 30_000
const DREAM_LEASE_TTL_MS = 5 * 60_000

/** Inspect a live DSH `Agent` for running or inbox-pending activity. */
export function agentStateOf(agent, overrideStatus) {
  if (!agent || typeof agent !== 'object') return null
  const id = agent.id ?? agent.session?.id ?? ''
  if (!id) return null
  const rawStatus = overrideStatus ?? agent.status ?? 'idle'
  const nextTurn = Array.isArray(agent.inbox?.nextTurn) ? agent.inbox.nextTurn.length : 0
  const nextStep = Array.isArray(agent.inbox?.nextStep) ? agent.inbox.nextStep.length : 0
  const inboxCount = nextTurn + nextStep
  const running = rawStatus === 'running'
  const active = running || inboxCount > 0
  return { id, status: running ? 'running' : (inboxCount > 0 ? 'inbox' : 'idle'), running, inboxCount, active }
}

export function collectActiveAgents(ctx) {
  const list = typeof ctx?.agents?.list === 'function' ? ctx.agents.list() : []
  const out = []
  for (const ag of list ?? []) {
    const st = agentStateOf(ag)
    if (st?.active) out.push(st)
  }
  return out
}

export class DreamScheduler {
  constructor({ ctx, coordinator, config, runDream, runHarvest = null, now = () => Date.now() }) {
    this.ctx = ctx
    this.coordinator = coordinator
    this.config = ensureConfig(config)
    this.runDream = runDream
    this.runHarvest = runHarvest
    this.now = now
    this.holderId = `dream:${process.pid}:${randomBytes(3).toString('hex')}`
    this.lastActivityAt = now()
    this.activeAgentLeases = new Map() // agentId -> leaseName
    this._tickTimer = null
    this._heartbeatTimer = null
    this._running = false
  }

  noteActivity(atMs = this.now()) {
    const ts = Number(atMs)
    if (Number.isFinite(ts) && ts > this.lastActivityAt) this.lastActivityAt = ts
  }

  /** Sync an agent's running/inbox status into cross-process `leases`. */
  noteAgentStatus(agent, overrideStatus, nowMs = this.now()) {
    const st = agentStateOf(agent, overrideStatus)
    if (!st) return
    this.noteActivity(nowMs)
    const leaseName = `agent:${process.pid}:${st.id}`
    if (st.active) {
      this.coordinator.acquireLease(leaseName, this.holderId, AGENT_LEASE_TTL_MS, nowMs)
      this.activeAgentLeases.set(st.id, leaseName)
    } else if (this.activeAgentLeases.has(st.id)) {
      this.coordinator.releaseLease(this.activeAgentLeases.get(st.id), this.holderId)
      this.activeAgentLeases.delete(st.id)
    }
  }

  /** Reconcile all live agents from `ctx.agents.list()`. */
  resyncAgents(nowMs = this.now()) {
    const active = collectActiveAgents(this.ctx)
    const activeIds = new Set(active.map((a) => a.id))
    for (const a of active) {
      const leaseName = `agent:${process.pid}:${a.id}`
      this.coordinator.acquireLease(leaseName, this.holderId, AGENT_LEASE_TTL_MS, nowMs)
      this.activeAgentLeases.set(a.id, leaseName)
    }
    for (const [id, leaseName] of [...this.activeAgentLeases.entries()]) {
      if (!activeIds.has(id)) {
        this.coordinator.releaseLease(leaseName, this.holderId)
        this.activeAgentLeases.delete(id)
      }
    }
    return active.length
  }

  _todayUsage(nowMs = this.now()) {
    const day = new Date(nowMs).toISOString().slice(0, 10)
    const row = this.coordinator.db.prepare(`
      SELECT COALESCE(SUM(input_tokens), 0) AS inp, COALESCE(SUM(output_tokens), 0) AS outp
      FROM usage_ledger WHERE day = ?
    `).get(day)
    return { day, inputTokens: row?.inp ?? 0, outputTokens: row?.outp ?? 0 }
  }

  /** Evaluate all 4 sparse Auto Dream trigger gates (§5.3). */
  evaluateGates(nowMs = this.now()) {
    const cfg = this.config
    if (!cfg.autoDream) return { eligible: false, reason: 'auto_dream_disabled' }

    const modelCheck = requireModel(cfg)
    if (!modelCheck.ok) return { eligible: false, reason: 'blocked_no_model' }

    // Gate 2: global idle (no local active agents, idle >= idleMinutes, no cross-process agent leases)
    const localActive = collectActiveAgents(this.ctx)
    if (localActive.length > 0) return { eligible: false, reason: 'local_agent_active', activeCount: localActive.length }
    if (this.coordinator.hasActiveLease('agent', { now: nowMs })) {
      return { eligible: false, reason: 'cross_process_agent_active' }
    }
    const idleMs = nowMs - this.lastActivityAt
    const requiredIdleMs = cfg.idleMinutes * 60_000
    if (idleMs < requiredIdleMs) {
      return { eligible: false, reason: 'not_idle_enough', idleMs, requiredIdleMs }
    }

    // Gate 3: cooldown & daily token budget
    const lastDreamIso = this.coordinator.getMeta('last_dream_at', '')
    const lastDreamMs = lastDreamIso ? Date.parse(lastDreamIso) : 0
    if (Number.isFinite(lastDreamMs) && lastDreamMs > 0) {
      const sinceMs = nowMs - lastDreamMs
      const cooldownMs = cfg.cooldownMinutes * 60_000
      if (sinceMs < cooldownMs) {
        return { eligible: false, reason: 'cooldown', sinceMs, cooldownMs }
      }
    }

    const usage = this._todayUsage(nowMs)
    if (
      (cfg.budget.maxDailyInputTokens > 0 && usage.inputTokens >= cfg.budget.maxDailyInputTokens)
      || (cfg.budget.maxDailyOutputTokens > 0 && usage.outputTokens >= cfg.budget.maxDailyOutputTokens)
    ) {
      return { eligible: false, reason: 'daily_budget_exhausted', usage }
    }

    // Gate 4: pending material threshold
    const pending = listEpisodes(this.coordinator.db, { unconsolidatedOnly: true, limit: 500 })
    const pendingCompactions = pending.filter((e) => e.source === 'compaction').length
    const hoursSinceDream = lastDreamMs > 0 ? (nowMs - lastDreamMs) / 3_600_000 : Infinity

    const meetsCount = pending.length >= cfg.minPendingEpisodes
    const meetsCompaction = pendingCompactions >= cfg.minPendingCompactions
    const meetsAge = pending.length >= 1 && hoursSinceDream >= cfg.maxHoursWithoutDream
    if (!meetsCount && !meetsCompaction && !meetsAge) {
      return {
        eligible: false,
        reason: 'below_material_threshold',
        pendingEpisodes: pending.length,
        pendingCompactions,
      }
    }

    return {
      eligible: true,
      reason: 'ready',
      pendingEpisodes: pending.length,
      pendingCompactions,
      usage,
    }
  }

  /** Run one scheduler check cycle (respects gates unless `force: true`). */
  async tick({ nowMs = this.now(), force = false, projectSlug = '', all = false } = {}) {
    if (this._running) return { ok: false, skipped: true, reason: 'already_running' }

    if (!force) {
      // Optional Opt-in idle harvest runs only when enabled & globally idle
      if (this.config.harvest.enabled && typeof this.runHarvest === 'function') {
        const localActive = collectActiveAgents(this.ctx)
        if (localActive.length === 0 && !this.coordinator.hasActiveLease('agent', { now: nowMs })) {
          try { await this.runHarvest(nowMs) } catch { /* isolated */ }
        }
      }
      const gate = this.evaluateGates(nowMs)
      if (!gate.eligible) return { ok: true, skipped: true, ...gate }
    } else {
      const modelCheck = requireModel(this.config)
      if (!modelCheck.ok) return { ok: false, skipped: true, reason: 'blocked_no_model' }
    }

    const lease = this.coordinator.acquireLease('dream_runner', this.holderId, DREAM_LEASE_TTL_MS, nowMs)
    if (!lease.acquired) {
      return { ok: true, skipped: true, reason: 'dream_lease_held', holder: lease.holder }
    }

    this._running = true
    try {
      const result = await this.runDream({ nowMs, projectSlug, all, force })
      return { ok: true, skipped: false, result }
    } finally {
      this._running = false
      try { this.coordinator.releaseLease('dream_runner', this.holderId) } catch { /* ignore */ }
    }
  }

  start(pollIntervalMs = 60_000) {
    if (this._tickTimer) return
    this._tickTimer = setInterval(() => { this.tick().catch(() => {}) }, pollIntervalMs)
    this._tickTimer.unref?.()
    this._heartbeatTimer = setInterval(() => {
      const nowMs = this.now()
      for (const leaseName of this.activeAgentLeases.values()) {
        try { this.coordinator.acquireLease(leaseName, this.holderId, AGENT_LEASE_TTL_MS, nowMs) } catch { /* ignore */ }
      }
    }, AGENT_HEARTBEAT_MS)
    this._heartbeatTimer.unref?.()
  }

  dispose() {
    if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null }
    if (this._heartbeatTimer) { clearInterval(this._heartbeatTimer); this._heartbeatTimer = null }
    for (const leaseName of this.activeAgentLeases.values()) {
      try { this.coordinator.releaseLease(leaseName, this.holderId) } catch { /* ignore */ }
    }
    this.activeAgentLeases.clear()
    try { this.coordinator.releaseLease('dream_runner', this.holderId) } catch { /* ignore */ }
  }
}
