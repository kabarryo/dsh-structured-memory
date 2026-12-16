/**
 * dsh-structured-memory v4 plugin lifecycle, event wiring, Dream/Harvest integration,
 * and runtime handle (§3, §4, §5, §7).
 *
 * Works as a complete cross-session memory system even with ZERO `memoryModel` configured;
 * when the user configures `memoryModel`, enables sparse Auto Dream and optional Opt-in harvest.
 */

import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { buildConfigSchema, ensureConfig, unwrapVolatile } from './config.js'
import { Coordinator } from './store/coordinator.js'
import { ContextInjector } from './context/injector.js'
import { registerMemoryTools, isSubagentAgent } from './tools/memory-tools.js'
import { registerMemoryCommands } from './tools/commands.js'
import { registerMemorySkill } from './tools/skill.js'
import {
  createCompactionObserver, extractUserMessageText, harvestIdleTranscripts,
  isGenuineUserMessage, startupCatchUp,
} from './dream/harvest.js'
import { DreamScheduler } from './dream/scheduler.js'
import { applyPromotion, previewPromotion, runDreamConsolidation } from './dream/consolidate.js'
import { migrateLegacyToV4 } from './store/migrate.js'
import { registerMemoryBridge } from './ui/bridge.js'

export const MEMORY_CONTEXT_NAME = 'dsh-structured-memory'
export const MEMORY_CONTEXT_ORDER = 130
export const Config = buildConfigSchema(z)

/** Determine whether v4 engine should be mounted (default `'v4'`; `'legacy'` or `v4Enabled: false` falls back). */
export function shouldUseV4(rawConfig = {}) {
  const unwrapped = unwrapVolatile(rawConfig)
  if (!unwrapped || typeof unwrapped !== 'object') return true
  if (unwrapped.v4Enabled === false) return false
  if (unwrapped.engine === 'legacy') return false
  return true
}

/** Safe service lookup: in Cordis 4.2.0 never access undeclared `ctx[name]` (which throws). */
export function getService(ctx, name) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    const svc = ctx.get(name)
    if (svc !== undefined) return svc
    if (typeof ctx.inject === 'function') return undefined
  }
  return ctx[name]
}

/** Wrap DSH `ctx.llm.stream` into the uniform `{ complete(...) }` client interface. */
export function createDshLlmClient(ctx) {
  return {
    async complete({ provider, model, reasoningEffort, maxTokens, system, user }) {
      const llm = getService(ctx, 'llm')
      if (!llm || typeof llm.stream !== 'function') {
        throw new Error('DSH llm service unavailable')
      }
      const assembler = new BlockAssembler()
      const options = {
        provider,
        model,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        maxTokens,
        sessionId: `dsm-v4-${randomUUID()}`,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      }
      for await (const chunk of llm.stream(options)) assembler.push(chunk)
      if (assembler.finish?.kind === 'error') {
        throw new Error(assembler.finish.failure?.message || 'LLM request failed')
      }
      const blocks = assembler.blocks()
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim()
      const usage = assembler.usage ?? {}
      return {
        text,
        usage: {
          inputTokens: Number(usage.inputTokens ?? usage.promptTokens ?? 0),
          outputTokens: Number(usage.outputTokens ?? usage.completionTokens ?? 0),
          cachedTokens: Number(usage.cachedInputTokens ?? usage.cachedTokens ?? 0),
        },
      }
    },
  }
}

/**
 * Mount the v4 Markdown memory plugin on a DSH Cordis `ctx`.
 * Synchronous, non-blocking, and never throws into the host.
 */
export function applyV4(ctx, rawConfig = {}, opts = {}) {
  const config = ensureConfig(rawConfig)
  const coordinator = new Coordinator(config)
  const injector = new ContextInjector(coordinator, config)
  const llmClient = opts.llmClient ?? createDshLlmClient(ctx)
  const nowFn = opts.now ?? (() => Date.now())

  const currentTurns = new Map()
  const genuineUserTurns = new Map()
  const turnTracker = {
    recordUserTurn(sessionId, info) { if (sessionId) genuineUserTurns.set(sessionId, info) },
    clearTurn(sessionId) { if (sessionId) genuineUserTurns.delete(sessionId) },
    getGenuineUserTurn(sessionId) { return sessionId ? (genuineUserTurns.get(sessionId) ?? null) : null },
    hasGenuineUserTurn(sessionId) { return Boolean(sessionId && genuineUserTurns.has(sessionId)) },
  }

  const disposers = []
  const runtime = {
    version: '4.0.1',
    config,
    coordinator,
    injector,
    turnTracker,
    llmClient,
    compactionObserver: null,
    scheduler: null,
    health: { catchupUnavailable: false, errors: [] },
    dreamProgress: { running: false, phase: 'idle', detail: '', scope: '', scopeIndex: 0, scopeTotal: 0, episodes: 0, startedAt: 0, finishedAt: 0, ok: null, message: '' },
    runDreamNow: null,
    previewPromotion: (id, pOpts) => previewPromotion(coordinator, id, pOpts),
    applyPromotion: (id, pOpts) => applyPromotion(coordinator, id, pOpts),
    importLegacy: async (rawArgs = '') => {
      const confirmed = /(?:^|\s)--confirm(?:\s|$)/.test(` ${rawArgs}`)
      const fromMatch = /--from\s+(v2|v3)/i.exec(rawArgs)
      const from = fromMatch ? fromMatch[1].toLowerCase() : 'auto'
      const res = await migrateLegacyToV4({ coordinator, injector, config, from, dryRun: !confirmed })
      if (!res.ok) return { kind: 'error', text: `迁移失败：${res.reason}` }
      if (res.skipped) return { kind: 'success', text: `已导入过该版本（${res.source}，fingerprint=${res.fingerprint}），幂等跳过。` }
      if (res.dryRun) return { kind: 'success', text: `旧版迁移预览（${res.counts.source}，原目录 100% 只读不动）：${JSON.stringify(res.counts)}\n确认导入请执行：/memory import-legacy --from ${res.counts.source} --confirm` }
      return { kind: 'success', text: `已完成 ${res.source} 只读迁移（rev ${res.revision}）：${JSON.stringify(res.imported)}` }
    },
    ready: null,
    dispose: () => {
      try { runtime.scheduler?.dispose() } catch { /* ignore */ }
      while (disposers.length > 0) {
        const d = disposers.pop()
        try { d() } catch { /* ignore */ }
      }
      coordinator.close()
    },
  }

  // Compaction observer + sparse Auto Dream scheduler
  const compactionObserver = createCompactionObserver({ ctx, coordinator, injector })
  runtime.compactionObserver = compactionObserver

  const setDreamProgress = (patch) => { Object.assign(runtime.dreamProgress, patch) }
  const scheduler = new DreamScheduler({
    ctx,
    coordinator,
    config,
    now: nowFn,
    runDream: async ({ nowMs, projectSlug, all }) => {
      setDreamProgress({ running: true, phase: 'starting', detail: '正在扫描待整理的未合并素材…', scope: projectSlug || 'all', scopeIndex: 0, scopeTotal: 0, episodes: 0, startedAt: nowFn(), finishedAt: 0, ok: null, message: '' })
      try {
        const res = await runDreamConsolidation({
          coordinator, injector, config, llmClient: runtime.llmClient, projectSlug, all, nowMs,
          onProgress: (p) => setDreamProgress({ running: true, ...p }),
        })
        const ok = Boolean(res?.ok) && (res.runs ?? []).every((r) => r.ok)
        setDreamProgress({ running: false, phase: ok ? 'done' : 'error', ok, finishedAt: nowFn(), detail: ok ? 'Dream 整理已完成' : 'Dream 部分或全部失败' })
        return res
      } catch (err) {
        setDreamProgress({ running: false, phase: 'error', ok: false, finishedAt: nowFn(), detail: String(err?.message ?? err), message: String(err?.message ?? err) })
        throw err
      }
    },
    runHarvest: (nowMs) => harvestIdleTranscripts({
      ctx, coordinator, injector, config, llmClient: runtime.llmClient, now: nowMs,
    }),
  })
  runtime.scheduler = scheduler
  runtime.runDreamNow = async ({ all = false, projectSlug = '' } = {}) => {
    if (scheduler._running || runtime.dreamProgress.running) {
      return { kind: 'error', code: 'already_running', text: 'Dream 正在运行中，请等待当前整理完成。' }
    }
    const tick = await scheduler.tick({ force: true, all, projectSlug })
    if (!tick.ok || tick.skipped) {
      const text = `未能执行 Dream：${tick.reason}`
      if (tick.reason !== 'already_running' && tick.reason !== 'dream_lease_held') {
        setDreamProgress({ running: false, phase: 'error', ok: false, finishedAt: nowFn(), detail: text, message: text })
      }
      return { kind: 'error', code: tick.reason, text }
    }
    const runs = tick.result?.runs ?? []
    if (runs.length === 0) {
      const text = '没有待整理的未合并素材（0 pending episodes）。'
      setDreamProgress({ running: false, phase: 'done', ok: true, finishedAt: nowFn(), detail: text, message: text })
      return { kind: 'success', text }
    }
    const allOk = runs.every((r) => r.ok)
    const lines = runs.map((r) => (r.ok
      ? `- ${r.projectSlug || 'global'}: rev ${r.revision}, 整理 ${r.episodesConsolidated} 条, 冲突卡 ${r.conflictsCreated}, in=${r.usage.inputTokens}/out=${r.usage.outputTokens} — ${r.summary}`
      : `- ${r.projectSlug || 'global'}: FAILED (${r.error})`))
    const text = `Dream 整理${allOk ? '完成' : '结束（含失败项）'}：\n${lines.join('\n')}`
    setDreamProgress({ running: false, phase: allOk ? 'done' : 'error', ok: allOk, finishedAt: nowFn(), detail: allOk ? `已完成 ${runs.length} 个作用域的整理` : '部分作用域整理失败', message: text })
    return { kind: allOk ? 'success' : 'error', text }
  }

  // 1. Pre-warm memory scope pool + async startup catch-up (never blocks apply)
  runtime.ready = (async () => {
    try { await injector.warmAll({ limitProjects: 5 }) } catch (err) {
      runtime.health.errors.push(String(err?.message ?? err))
    }
    try {
      const catchup = await startupCatchUp({ ctx, coordinator, injector })
      if (catchup.unavailable) runtime.health.catchupUnavailable = true
    } catch (err) {
      runtime.health.errors.push(String(err?.message ?? err))
    }
  })()

  // 2. Register synchronous zero-IO `systemPrompt.context`
  if (ctx?.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    const d = ctx.systemPrompt.context({
      name: MEMORY_CONTEXT_NAME,
      order: MEMORY_CONTEXT_ORDER,
      interpolate: false,
      text: (context) => injector.getContextText(context),
    })
    if (typeof d === 'function') disposers.push(d)
  }

  // 3. Register 4 minimal tools (+ optional backward-compatible aliases)
  if (ctx?.tools && typeof ctx.tools.register === 'function') {
    disposers.push(registerMemoryTools({ ctx, coordinator, injector, config, turnTracker }))
  }

  // 4. Register slash commands (`/remember`, `/forget`, `/memory`, `/dream`)
  const mountCommands = (targetCtx) => {
    const d = registerMemoryCommands({ ctx: targetCtx, coordinator, injector, config, runtime })
    if (typeof d === 'function') {
      if (typeof targetCtx?.effect === 'function') targetCtx.effect(() => d, 'dsh-structured-memory: commands')
      else disposers.push(d)
    }
  }
  if (typeof ctx?.inject === 'function') {
    try { ctx.inject(['commands'], (cmdCtx) => { mountCommands(cmdCtx) }) } catch { /* optional */ }
  } else if (getService(ctx, 'commands')) {
    mountCommands(ctx)
  }

  // 5. Register on-demand `memory` Skill
  const mountSkill = (targetCtx) => {
    const res = registerMemorySkill(targetCtx)
    if (res.registered) {
      if (typeof targetCtx?.effect === 'function') targetCtx.effect(() => res.dispose, 'dsh-structured-memory: skill')
      else disposers.push(res.dispose)
    }
  }
  if (typeof ctx?.inject === 'function') {
    try { ctx.inject(['skills'], (skCtx) => { mountSkill(skCtx) }) } catch { /* optional */ }
  } else if (getService(ctx, 'skills')) {
    mountSkill(ctx)
  }

  // 5b. Register Loopback + CSRF HTTP Bridge (`/api/dsh-structured-memory-v4`)
  const mountBridge = (targetCtx) => {
    const d = registerMemoryBridge({ ctx: targetCtx, coordinator, injector, config, runtime })
    if (typeof d === 'function') {
      if (typeof targetCtx?.effect === 'function') targetCtx.effect(() => d, 'dsh-structured-memory: bridge')
      else disposers.push(d)
    }
  }
  if (typeof ctx?.inject === 'function') {
    try { ctx.inject(['webServer'], (webCtx) => { mountBridge(webCtx) }) } catch { /* optional */ }
  } else if (getService(ctx, 'webServer')) {
    mountBridge(ctx)
  }

  // 6. Synchronous lightweight event listeners (heavy work pushed to microtasks)
  if (typeof ctx?.on === 'function') {
    const offSession = ctx.on('session/event', (session, event) => {
      try {
        const sessionId = session?.id ?? ''
        const cwd = session?.header?.cwd ?? ''
        if (cwd) queueMicrotask(() => { injector.warmScope(cwd).catch(() => {}) })
        if (!event) return

        // Compaction observer (microtask-deferred capture)
        if (event.type?.startsWith('compaction/')) {
          compactionObserver.handleSessionEvent(session, event)
          return
        }
        if (event.type === 'turn/start') {
          currentTurns.set(sessionId, event.data?.turn ?? null)
          scheduler.noteActivity(event.time ?? nowFn())
          queueMicrotask(() => { injector.syncEpochAndWarm(cwd).catch(() => {}) })
        } else if (event.type === 'turn/end') {
          turnTracker.clearTurn(sessionId)
          scheduler.noteActivity(event.time ?? nowFn())
        } else if (isGenuineUserMessage(event)) {
          turnTracker.recordUserTurn(sessionId, {
            seq: event.seq ?? 0,
            time: event.time ?? nowFn(),
            turn: currentTurns.get(sessionId) ?? null,
          })
          scheduler.noteActivity(event.time ?? nowFn())
          queueMicrotask(() => { injector.syncEpochAndWarm(cwd).catch(() => {}) })
        }
      } catch (err) {
        runtime.health.errors.push(String(err?.message ?? err))
      }
    })
    if (typeof offSession === 'function') disposers.push(offSession)

    const offAgent = ctx.on('agent/status', (payload) => {
      try {
        const cwd = payload?.agent?.session?.header?.cwd ?? ''
        if (cwd) queueMicrotask(() => { injector.warmScope(cwd).catch(() => {}) })
        scheduler.noteAgentStatus(payload?.agent, payload?.status)
      } catch { /* ignore */ }
    })
    if (typeof offAgent === 'function') disposers.push(offAgent)

    const offTurnStop = ctx.on('agent/turn-stopping', () => {
      scheduler.noteActivity()
    })
    if (typeof offTurnStop === 'function') disposers.push(offTurnStop)
  }

  if (opts.startScheduler !== false) scheduler.start()

  if (typeof ctx?.effect === 'function') {
    try { ctx.effect(() => () => { runtime.dispose() }) } catch { /* ignore */ }
  }

  return runtime
}

export { isGenuineUserMessage, extractUserMessageText, isSubagentAgent }
