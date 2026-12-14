/**
 * dsh-structured-memory v3 configuration.
 *
 * Everything here is plain data + pure normalisation so the store, dream runner
 * and tests can run without the DSH host. The host-facing schemastery Config
 * object lives in `src/plugin.js` (and is re-exported by `index.js`).
 *
 * Defaults are the values frozen by the v3 plan (docs/plans/
 * 2026-12-14-four-layer-memory-v3.md §4.4, §5.2, §5.6, §9):
 *   - 12 KiB injection budget: 1 KiB reserve + 2/2/7 KiB layer caps, with
 *     1/1/2 KiB floors and empty-layer borrowing;
 *   - default auto mode `balanced`; idle threshold 10 min, cooldown 60 min,
 *     at most 4 automatic cycles per day, batch size 50;
 *   - memory provider/model is ALWAYS chosen by the user: no default model,
 *     and the current session model is never borrowed.
 */

import { resolve, join } from 'node:path'
import { homedir } from 'node:os'

export const AUTO_MODES = ['conservative', 'balanced', 'autonomous']

export const DEFAULT_CONFIG = Object.freeze({
  // ---- injection budget (bytes, UTF-8) ----
  injectTotalBytes: 12288,
  injectReserveBytes: 1024,
  injectCapabilityBytes: 2048,
  injectExperienceBytes: 2048,
  injectKeyBytes: 7168,
  injectCapabilityFloorBytes: 1024,
  injectExperienceFloorBytes: 1024,
  injectKeyFloorBytes: 2048,

  // ---- autonomy / scheduling ----
  autoMode: 'balanced',
  autoDream: true,
  idleMinutes: 10,
  cooldownMinutes: 60,
  maxCyclesPerDay: 4,
  batchSize: 50,
  retainGenerations: 20,
  backupRetainDays: 7,

  // ---- memory model (never defaulted; provider + model are user choices) ----
  memoryModelProvider: '',
  memoryModel: '',
  memoryModelReasoningEffort: 'high',
  captureModelProvider: '',
  captureModel: '',
  captureModelReasoningEffort: '',

  // ---- capture (compaction / explicit remember) ----
  captureEnabled: true,
  maxShadowedMessages: 80,
  maxInputChars: 160000,

  // ---- per-call / per-day token budgets ----
  maxInputTokensPerCall: 80000,
  // Measured on deepseek-official/deepseek-flash (reasoning: high) integrating
  // 50 legacy details: 8000 output tokens were consumed by reasoning before any
  // JSON was emitted (parse-failed). 24k gives the JSON patch room; the runner
  // also splits batches by estimated output need and retries with half items.
  maxOutputTokensPerCall: 24000,
  maxDailyInputTokens: 400000,
  maxDailyOutputTokens: 160000,

  // ---- validation / store bounds ----
  minL2Sources: 2,
  maxActiveTotal: 500,
  maxActivePerLayer: 300,
  maxRecordChars: 8000,

  // ---- paths ----
  memoryDir: '',
  v3Root: '',
})

function num(value, fallback, { min = 0, integer = false } = {}) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n < min) return fallback
  return integer ? Math.floor(n) : n
}

function str(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * Resolve config paths. `$DSH_HOME` IS the DSH state directory, so the default
 * memory root is `$DSH_HOME/memory` (never `$DSH_HOME/.dsh/memory`), matching
 * the v2.3 path fix.
 */
export function resolveRoots(config = {}, env = process.env) {
  const rawMemoryDir = str(config.memoryDir, '')
  const stateDir = str(env.DSH_HOME, '')
  const home = str(env.HOME, '') || homedir()
  const memoryDir = rawMemoryDir.length > 0
    ? resolve(rawMemoryDir)
    : (stateDir.length > 0 ? resolve(stateDir, 'memory') : resolve(home, '.dsh', 'memory'))
  const rawV3 = str(config.v3Root, '')
  const root = rawV3.length > 0 ? resolve(rawV3) : join(memoryDir, 'v3')
  return { memoryDir, root }
}

/**
 * Normalise a host config object (flat fields collected from the v2 Config plus
 * the v3 fields) into the canonical nested shape used by the whole v3 code.
 * Accepts either the flat v2/v3 keys or an already-normalised object, so the
 * function is idempotent.
 */
export function normalizeConfig(raw = {}, env = process.env) {
  const src = raw !== null && typeof raw === 'object' ? raw : {}
  const base = { ...DEFAULT_CONFIG }
  const pick = (key) => (src[key] !== undefined ? src[key] : base[key])

  const memoryModel = {
    provider: str(src.memoryModelProvider ?? (src.memoryModel && typeof src.memoryModel === 'object' ? src.memoryModel.provider : '')),
    model: str(src.memoryModelName ?? (src.memoryModel && typeof src.memoryModel === 'object' ? src.memoryModel.model : '')),
    reasoningEffort: str(src.memoryModelReasoningEffort, ''),
  }
  // `memoryModel` as a plain string is the v2-style field name for the model id.
  if (typeof src.memoryModel === 'string' && src.memoryModel.length > 0) memoryModel.model = src.memoryModel
  if (memoryModel.provider.length === 0 || memoryModel.model.length === 0) {
    memoryModel.provider = ''
    memoryModel.model = ''
  } else if (memoryModel.reasoningEffort.length === 0) {
    memoryModel.reasoningEffort = 'high'
  }

  const captureModel = {
    provider: str(src.captureModelProvider, ''),
    model: str(src.captureModel, ''),
    reasoningEffort: str(src.captureModelReasoningEffort, ''),
  }
  if (captureModel.provider.length === 0 || captureModel.model.length === 0) {
    captureModel.provider = ''
    captureModel.model = ''
  } else if (captureModel.reasoningEffort.length === 0) {
    captureModel.reasoningEffort = memoryModel.reasoningEffort || 'high'
  }

  const autoModeRaw = str(src.autoMode, base.autoMode)
  const autoMode = AUTO_MODES.includes(autoModeRaw) ? autoModeRaw : base.autoMode

  const totalBytes = num(src.injectTotalBytes, base.injectTotalBytes, { min: 1024, integer: true })
  const reserveBytes = Math.min(
    num(src.injectReserveBytes, base.injectReserveBytes, { min: 0, integer: true }),
    Math.max(0, totalBytes - 1024),
  )
  const caps = {
    capability: num(src.injectCapabilityBytes, base.injectCapabilityBytes, { min: 0, integer: true }),
    experience: num(src.injectExperienceBytes, base.injectExperienceBytes, { min: 0, integer: true }),
    key: num(src.injectKeyBytes, base.injectKeyBytes, { min: 0, integer: true }),
  }
  const floors = {
    capability: num(src.injectCapabilityFloorBytes, base.injectCapabilityFloorBytes, { min: 0, integer: true }),
    experience: num(src.injectExperienceFloorBytes, base.injectExperienceFloorBytes, { min: 0, integer: true }),
    key: num(src.injectKeyFloorBytes, base.injectKeyFloorBytes, { min: 0, integer: true }),
  }
  // Invariant: floor <= cap for every layer.
  for (const layer of ['capability', 'experience', 'key']) floors[layer] = Math.min(floors[layer], caps[layer])

  const { memoryDir, root } = resolveRoots(
    { memoryDir: str(src.memoryDir, ''), v3Root: str(src.v3Root, '') },
    env,
  )

  return {
    memoryDir,
    root,
    budgets: { totalBytes, reserveBytes, caps, floors },
    autoMode,
    autoDream: bool(src.autoDream, base.autoDream),
    idleMinutes: num(src.idleMinutes, base.idleMinutes, { min: 0 }),
    cooldownMinutes: num(src.cooldownMinutes, base.cooldownMinutes, { min: 0 }),
    maxCyclesPerDay: num(src.maxCyclesPerDay, base.maxCyclesPerDay, { min: 0, integer: true }),
    batchSize: Math.max(1, num(src.batchSize, base.batchSize, { min: 1, integer: true })),
    retainGenerations: Math.max(1, num(src.retainGenerations, base.retainGenerations, { min: 1, integer: true })),
    backupRetainDays: num(src.backupRetainDays, base.backupRetainDays, { min: 0 }),
    memoryModel: memoryModel.provider.length > 0 && memoryModel.model.length > 0 ? memoryModel : null,
    captureModel: captureModel.provider.length > 0 && captureModel.model.length > 0 ? captureModel : null,
    capture: {
      enabled: bool(src.captureEnabled, base.captureEnabled),
      maxShadowedMessages: Math.max(1, num(src.maxShadowedMessages, base.maxShadowedMessages, { min: 1, integer: true })),
      maxInputChars: Math.max(1000, num(src.maxInputChars, base.maxInputChars, { min: 1000, integer: true })),
    },
    budget: {
      maxInputTokensPerCall: num(src.maxInputTokensPerCall, base.maxInputTokensPerCall, { min: 1, integer: true }),
      maxOutputTokensPerCall: num(src.maxOutputTokensPerCall, base.maxOutputTokensPerCall, { min: 1, integer: true }),
      maxDailyInputTokens: num(src.maxDailyInputTokens, base.maxDailyInputTokens, { min: 0, integer: true }),
      maxDailyOutputTokens: num(src.maxDailyOutputTokens, base.maxDailyOutputTokens, { min: 0, integer: true }),
    },
    validation: {
      minL2Sources: Math.max(2, num(src.minL2Sources, base.minL2Sources, { min: 2, integer: true })),
      maxActiveTotal: Math.max(1, num(src.maxActiveTotal, base.maxActiveTotal, { min: 1, integer: true })),
      maxActivePerLayer: Math.max(1, num(src.maxActivePerLayer, base.maxActivePerLayer, { min: 1, integer: true })),
      maxRecordChars: Math.max(100, num(src.maxRecordChars, base.maxRecordChars, { min: 100, integer: true })),
    },
  }
}

/** Accept either a raw host config or an already-normalised config object. */
export function ensureConfig(config, env = process.env) {
  if (
    config !== null && typeof config === 'object' &&
    config.budgets !== undefined && config.validation !== undefined && config.capture !== undefined &&
    typeof config.root === 'string' && config.root.length > 0 &&
    config.memoryModel !== undefined && config.budget !== undefined
  ) {
    return config
  }
  return normalizeConfig(config, env)
}

/** The model used for dream stages (integrate/distill/generalize/maintain). */
export function dreamModelOf(config) {
  return config.memoryModel ?? null
}

/** The model used for capture-extract: explicit capture model, else memory model. */
export function captureModelOf(config) {
  return config.captureModel ?? config.memoryModel ?? null
}

/**
 * Quantify the user's selected model pair, or return a stable reason why the
 * stage cannot run. Never invents a provider/model.
 */
export function requireModel(config, stage = 'dream') {
  const model = stage === 'capture' ? captureModelOf(config) : dreamModelOf(config)
  if (model === null) return { ok: false, code: 'blocked_no_model' }
  return { ok: true, model }
}

/**
 * Apply one flat host-config field to a normalised config object in place.
 * Used by the bridge after `settings.mutate` so a running plugin sees the new
 * value even when the host does not re-apply config (hot reload may lag).
 * Unknown fields are ignored; values are assumed pre-validated by the bridge.
 */
export function applyConfigField(config, field, value) {
  if (config === null || typeof config !== 'object') return config
  const numeric = () => {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  const int = (min = 0) => {
    const n = numeric()
    return n !== null && Number.isInteger(n) && n >= min ? n : null
  }
  const setIf = (fn) => { const v = fn(); if (v !== null) return v; return null }
  // Provider/model are a pair saved as two independent volatile fields. Keep a
  // draft so saving "provider" before "model" (or model before provider) does
  // not discard the other half: config.memoryModel is only materialised when
  // both halves are non-empty.
  const modelDraft = (which, existing, defaultEffort) => {
    const key = which === 'memory' ? '_memoryModelDraft' : '_captureModelDraft'
    if (config[key] === undefined) {
      config[key] = existing !== null && existing !== undefined
        ? { provider: existing.provider ?? '', model: existing.model ?? '', reasoningEffort: existing.reasoningEffort || defaultEffort }
        : { provider: '', model: '', reasoningEffort: defaultEffort }
    }
    return config[key]
  }
  const syncModelDraft = (which, draft) => {
    if (which === 'memory') {
      config.memoryModel = draft.provider.length > 0 && draft.model.length > 0
        ? { provider: draft.provider, model: draft.model, reasoningEffort: draft.reasoningEffort || 'high' }
        : null
      return
    }
    config.captureModel = draft.provider.length > 0 && draft.model.length > 0
      ? { provider: draft.provider, model: draft.model, reasoningEffort: draft.reasoningEffort || (config.memoryModel?.reasoningEffort || 'high') }
      : null
  }
  switch (field) {
    case 'autoMode': {
      if (AUTO_MODES.includes(value)) config.autoMode = value
      break
    }
    case 'autoDream': config.autoDream = Boolean(value); break
    case 'idleMinutes': { const v = setIf(() => numeric()); if (v !== null) config.idleMinutes = v; break }
    case 'cooldownMinutes': { const v = setIf(() => numeric()); if (v !== null) config.cooldownMinutes = v; break }
    case 'maxCyclesPerDay': { const v = setIf(() => int(0)); if (v !== null) config.maxCyclesPerDay = v; break }
    case 'batchSize': { const v = setIf(() => int(1)); if (v !== null) config.batchSize = v; break }
    case 'retainGenerations': { const v = setIf(() => int(1)); if (v !== null) config.retainGenerations = v; break }
    case 'backupRetainDays': { const v = setIf(() => numeric()); if (v !== null) config.backupRetainDays = v; break }
    case 'injectTotalBytes': { const v = setIf(() => int(1024)); if (v !== null) config.budgets.totalBytes = v; break }
    case 'injectReserveBytes': { const v = setIf(() => int(0)); if (v !== null) config.budgets.reserveBytes = v; break }
    case 'injectCapabilityBytes': { const v = setIf(() => int(0)); if (v !== null) config.budgets.caps.capability = v; break }
    case 'injectExperienceBytes': { const v = setIf(() => int(0)); if (v !== null) config.budgets.caps.experience = v; break }
    case 'injectKeyBytes': { const v = setIf(() => int(0)); if (v !== null) config.budgets.caps.key = v; break }
    case 'injectCapabilityFloorBytes': { const v = setIf(() => int(0)); if (v !== null) config.budgets.floors.capability = Math.min(v, config.budgets.caps.capability); break }
    case 'injectExperienceFloorBytes': { const v = setIf(() => int(0)); if (v !== null) config.budgets.floors.experience = Math.min(v, config.budgets.caps.experience); break }
    case 'injectKeyFloorBytes': { const v = setIf(() => int(0)); if (v !== null) config.budgets.floors.key = Math.min(v, config.budgets.caps.key); break }
    case 'memoryModelProvider': {
      const provider = String(value ?? '').trim()
      const draft = modelDraft('memory', config.memoryModel, 'high')
      draft.provider = provider
      if (provider.length === 0) draft.model = ''
      syncModelDraft('memory', draft)
      break
    }
    case 'memoryModel': {
      const model = String(value ?? '').trim()
      const draft = modelDraft('memory', config.memoryModel, 'high')
      draft.model = model
      syncModelDraft('memory', draft)
      break
    }
    case 'memoryModelReasoningEffort': {
      const effort = String(value ?? '').trim() || 'high'
      const draft = modelDraft('memory', config.memoryModel, 'high')
      draft.reasoningEffort = effort
      syncModelDraft('memory', draft)
      break
    }
    case 'captureModelProvider': {
      const provider = String(value ?? '').trim()
      const draft = modelDraft('capture', config.captureModel, config.memoryModel?.reasoningEffort || 'high')
      draft.provider = provider
      if (provider.length === 0) draft.model = ''
      syncModelDraft('capture', draft)
      break
    }
    case 'captureModel': {
      const model = String(value ?? '').trim()
      const draft = modelDraft('capture', config.captureModel, config.memoryModel?.reasoningEffort || 'high')
      draft.model = model
      syncModelDraft('capture', draft)
      break
    }
    case 'captureModelReasoningEffort': {
      const effort = String(value ?? '').trim() || 'high'
      const draft = modelDraft('capture', config.captureModel, config.memoryModel?.reasoningEffort || 'high')
      draft.reasoningEffort = effort
      syncModelDraft('capture', draft)
      break
    }
    case 'captureEnabled': config.capture.enabled = Boolean(value); break
    case 'maxShadowedMessages': { const v = setIf(() => int(1)); if (v !== null) config.capture.maxShadowedMessages = v; break }
    case 'maxInputChars': { const v = setIf(() => int(1000)); if (v !== null) config.capture.maxInputChars = v; break }
    case 'maxInputTokensPerCall': { const v = setIf(() => int(1)); if (v !== null) config.budget.maxInputTokensPerCall = v; break }
    case 'maxOutputTokensPerCall': { const v = setIf(() => int(1)); if (v !== null) config.budget.maxOutputTokensPerCall = v; break }
    case 'maxDailyInputTokens': { const v = setIf(() => int(0)); if (v !== null) config.budget.maxDailyInputTokens = v; break }
    case 'maxDailyOutputTokens': { const v = setIf(() => int(0)); if (v !== null) config.budget.maxDailyOutputTokens = v; break }
    case 'minL2Sources': { const v = setIf(() => int(2)); if (v !== null) config.validation.minL2Sources = v; break }
    case 'maxActiveTotal': { const v = setIf(() => int(1)); if (v !== null) config.validation.maxActiveTotal = v; break }
    case 'maxActivePerLayer': { const v = setIf(() => int(1)); if (v !== null) config.validation.maxActivePerLayer = v; break }
    case 'maxRecordChars': { const v = setIf(() => int(100)); if (v !== null) config.validation.maxRecordChars = v; break }
    default: break
  }
  return config
}
