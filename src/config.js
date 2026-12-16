/**
 * dsh-structured-memory v4 configuration.
 *
 * Pure zero-dependency normalization + Cordis volatile cell unwrapping so
 * store, privacy, injector, dream, and tests work identically inside and
 * outside DSH. No default memoryModel is ever invented.
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const ENGINES = Object.freeze(['v4', 'legacy'])
export const REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high'])

export const DEFAULT_CONFIG = Object.freeze({
  engine: 'v4',
  memoryDir: '',
  v4Root: '',
  // 10 KiB startup injection budget (UTF-8 bytes, §3.3)
  injectTotalBytes: 10240,
  injectWrapperBytes: 512,
  injectProjectBytes: 5632,
  injectGlobalBytes: 3584,
  injectRecentBytes: 512,
  retainSnapshots: 20,
  // Memory model (strictly user-selected; never defaulted)
  memoryModelProvider: '',
  memoryModel: '',
  memoryModelReasoningEffort: 'medium',
  // Auto Dream sparse scheduler (§5.3)
  autoDream: true,
  idleMinutes: 15,
  cooldownMinutes: 120,
  minPendingEpisodes: 5,
  minPendingCompactions: 2,
  maxHoursWithoutDream: 24,
  batchSize: 30,
  maxInputTokensPerCall: 60000,
  maxOutputTokensPerCall: 8000,
  maxDailyInputTokens: 300000,
  maxDailyOutputTokens: 100000,
  // Opt-in idle transcript harvest (§5.4, strictly false by default)
  harvestIdleTranscripts: false,
  harvestIdleMinutes: 30,
  maxHarvestsPerDay: 10,
  legacyToolAliases: true,
})

/** Fields marked `.volatile()` in the DSH Config schema (live-editable via settings.mutate). */
export const VOLATILE_FIELDS = Object.freeze([
  'autoDream', 'idleMinutes', 'cooldownMinutes',
  'memoryModelProvider', 'memoryModel', 'memoryModelReasoningEffort',
  'maxDailyInputTokens', 'maxDailyOutputTokens',
  'harvestIdleTranscripts', 'harvestIdleMinutes', 'maxHarvestsPerDay',
  'legacyToolAliases',
])

/** Unwrap Cordis/cosmokit volatile cells (`cell.get()`) recursively. */
export function unwrapVolatile(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value
  if (typeof value.get === 'function' && !(value instanceof Map) && !(value instanceof WeakMap)) {
    return unwrapVolatile(value.get())
  }
  if (Array.isArray(value)) return value.map(unwrapVolatile)
  const out = {}
  for (const [k, v] of Object.entries(value)) out[k] = unwrapVolatile(v)
  return out
}

const str = (v, fb = '') => { const u = unwrapVolatile(v); return typeof u === 'string' ? u.trim() : fb }
const bool = (v, fb) => { const u = unwrapVolatile(v); return typeof u === 'boolean' ? u : fb }
function num(v, fb, { min = 0, integer = false } = {}) {
  const u = unwrapVolatile(v)
  if (u === undefined || u === null || u === '') return fb
  const n = typeof u === 'number' ? u : Number(u)
  if (!Number.isFinite(n) || n < min) return fb
  return integer ? Math.floor(n) : n
}

/** Resolve memory root paths (`$DSH_HOME/memory/v4`; legacy v2/v3 remain untouched). */
export function resolveRoots(config = {}, env = process.env) {
  const rawMemoryDir = str(config.memoryDir, '')
  const stateDir = str(env?.DSH_HOME, '')
  const home = str(env?.HOME, '') || homedir()
  const memoryDir = rawMemoryDir
    ? resolve(rawMemoryDir)
    : (stateDir ? resolve(stateDir, 'memory') : resolve(home, '.dsh', 'memory'))
  const rawV4 = str(config.v4Root, '')
  const v4Root = rawV4 ? resolve(rawV4) : join(memoryDir, 'v4')
  return { memoryDir, v4Root, legacyV2Dir: memoryDir, legacyV3Dir: join(memoryDir, 'v3') }
}

/** Normalize raw host/Cordis config into canonical v4 structure. Idempotent. */
export function normalizeConfig(raw = {}, env = process.env) {
  const src = raw !== null && typeof raw === 'object' ? unwrapVolatile(raw) : {}
  const b = DEFAULT_CONFIG
  let engine = str(src.engine, b.engine)
  if (src.v4Enabled === false) engine = 'legacy'
  if (!ENGINES.includes(engine)) engine = b.engine

  const roots = resolveRoots({ memoryDir: src.memoryDir, v4Root: src.v4Root }, env)
  const totalBytes = num(src.injectTotalBytes ?? src.budgets?.totalBytes, b.injectTotalBytes, { min: 1024, integer: true })
  const wrapperBytes = Math.min(
    num(src.injectWrapperBytes ?? src.budgets?.wrapperBytes, b.injectWrapperBytes, { min: 128, integer: true }),
    Math.floor(totalBytes / 4),
  )

  const mmObj = src.memoryModel && typeof src.memoryModel === 'object' ? src.memoryModel : null
  const provider = str(src.memoryModelProvider ?? mmObj?.provider, '')
  const modelId = str(typeof src.memoryModel === 'string' ? src.memoryModel : mmObj?.model, '')
  const effortRaw = str(src.memoryModelReasoningEffort ?? mmObj?.reasoningEffort, b.memoryModelReasoningEffort)
  const reasoningEffort = REASONING_EFFORTS.includes(effortRaw) ? effortRaw : b.memoryModelReasoningEffort
  const memoryModel = provider && modelId ? { provider, model: modelId, reasoningEffort } : null

  return {
    _v4Normalized: true,
    engine,
    ...roots,
    budgets: {
      totalBytes,
      wrapperBytes,
      projectBytes: num(src.injectProjectBytes ?? src.budgets?.projectBytes, b.injectProjectBytes, { min: 256, integer: true }),
      globalBytes: num(src.injectGlobalBytes ?? src.budgets?.globalBytes, b.injectGlobalBytes, { min: 256, integer: true }),
      recentBytes: num(src.injectRecentBytes ?? src.budgets?.recentBytes, b.injectRecentBytes, { min: 0, integer: true }),
    },
    retainSnapshots: num(src.retainSnapshots, b.retainSnapshots, { min: 1, integer: true }),
    memoryModel,
    autoDream: bool(src.autoDream, b.autoDream),
    idleMinutes: num(src.idleMinutes, b.idleMinutes, { min: 0 }),
    cooldownMinutes: num(src.cooldownMinutes, b.cooldownMinutes, { min: 0 }),
    minPendingEpisodes: num(src.minPendingEpisodes, b.minPendingEpisodes, { min: 1, integer: true }),
    minPendingCompactions: num(src.minPendingCompactions, b.minPendingCompactions, { min: 1, integer: true }),
    maxHoursWithoutDream: num(src.maxHoursWithoutDream, b.maxHoursWithoutDream, { min: 1 }),
    batchSize: num(src.batchSize, b.batchSize, { min: 1, integer: true }),
    budget: {
      maxInputTokensPerCall: num(src.maxInputTokensPerCall ?? src.budget?.maxInputTokensPerCall, b.maxInputTokensPerCall, { min: 1000, integer: true }),
      maxOutputTokensPerCall: num(src.maxOutputTokensPerCall ?? src.budget?.maxOutputTokensPerCall, b.maxOutputTokensPerCall, { min: 512, integer: true }),
      maxDailyInputTokens: num(src.maxDailyInputTokens ?? src.budget?.maxDailyInputTokens, b.maxDailyInputTokens, { min: 0, integer: true }),
      maxDailyOutputTokens: num(src.maxDailyOutputTokens ?? src.budget?.maxDailyOutputTokens, b.maxDailyOutputTokens, { min: 0, integer: true }),
    },
    harvest: {
      enabled: bool(src.harvestIdleTranscripts ?? src.harvest?.enabled, b.harvestIdleTranscripts),
      idleMinutes: num(src.harvestIdleMinutes ?? src.harvest?.idleMinutes, b.harvestIdleMinutes, { min: 1 }),
      maxPerDay: num(src.maxHarvestsPerDay ?? src.harvest?.maxPerDay, b.maxHarvestsPerDay, { min: 0, integer: true }),
    },
    legacyToolAliases: bool(src.legacyToolAliases, b.legacyToolAliases),
  }
}

export function ensureConfig(config, env = process.env) {
  return config && typeof config === 'object' && config._v4Normalized === true
    ? config
    : normalizeConfig(config, env)
}

/** Return the user-selected memory model or blocked_no_model. Never fabricates a model. */
export function requireModel(config) {
  const cfg = ensureConfig(config)
  return cfg.memoryModel ? { ok: true, model: cfg.memoryModel } : { ok: false, code: 'blocked_no_model' }
}

/** Apply a single volatile setting change in place (preserving provider/model draft). */
export function applyConfigField(config, field, value) {
  if (!config || typeof config !== 'object') return config
  const v = unwrapVolatile(value)
  const draft = config._modelDraft ?? {
    provider: config.memoryModel?.provider ?? '',
    model: config.memoryModel?.model ?? '',
    reasoningEffort: config.memoryModel?.reasoningEffort ?? DEFAULT_CONFIG.memoryModelReasoningEffort,
  }
  const syncModel = () => {
    config._modelDraft = draft
    config.memoryModel = draft.provider && draft.model ? { ...draft } : null
  }
  switch (field) {
    case 'autoDream': config.autoDream = Boolean(v); break
    case 'idleMinutes': config.idleMinutes = num(v, config.idleMinutes, { min: 0 }); break
    case 'cooldownMinutes': config.cooldownMinutes = num(v, config.cooldownMinutes, { min: 0 }); break
    case 'memoryModelProvider': draft.provider = str(v, ''); syncModel(); break
    case 'memoryModel': draft.model = str(v, ''); syncModel(); break
    case 'memoryModelReasoningEffort':
      if (REASONING_EFFORTS.includes(str(v, ''))) { draft.reasoningEffort = str(v, ''); syncModel() }
      break
    case 'maxDailyInputTokens': config.budget.maxDailyInputTokens = num(v, config.budget.maxDailyInputTokens, { min: 0, integer: true }); break
    case 'maxDailyOutputTokens': config.budget.maxDailyOutputTokens = num(v, config.budget.maxDailyOutputTokens, { min: 0, integer: true }); break
    case 'harvestIdleTranscripts': config.harvest.enabled = Boolean(v); break
    case 'harvestIdleMinutes': config.harvest.idleMinutes = num(v, config.harvest.idleMinutes, { min: 1 }); break
    case 'maxHarvestsPerDay': config.harvest.maxPerDay = num(v, config.harvest.maxPerDay, { min: 0, integer: true }); break
    case 'legacyToolAliases': config.legacyToolAliases = Boolean(v); break
    default: break
  }
  return config
}

/** Build the DSH schemastery Config object (marking live-editable fields `.volatile()`). */
export function buildConfigSchema(z) {
  const b = DEFAULT_CONFIG
  return z.object({
    engine: z.string().default(b.engine),
    memoryDir: z.string().default(b.memoryDir),
    v4Root: z.string().default(b.v4Root),
    autoDream: z.boolean().default(b.autoDream).volatile(),
    idleMinutes: z.number().default(b.idleMinutes).volatile(),
    cooldownMinutes: z.number().default(b.cooldownMinutes).volatile(),
    memoryModelProvider: z.string().default(b.memoryModelProvider).volatile(),
    memoryModel: z.string().default(b.memoryModel).volatile(),
    memoryModelReasoningEffort: z.string().default(b.memoryModelReasoningEffort).volatile(),
    maxDailyInputTokens: z.number().default(b.maxDailyInputTokens).volatile(),
    maxDailyOutputTokens: z.number().default(b.maxDailyOutputTokens).volatile(),
    harvestIdleTranscripts: z.boolean().default(b.harvestIdleTranscripts).volatile(),
    harvestIdleMinutes: z.number().default(b.harvestIdleMinutes).volatile(),
    maxHarvestsPerDay: z.number().default(b.maxHarvestsPerDay).volatile(),
    legacyToolAliases: z.boolean().default(b.legacyToolAliases).volatile(),
  })
}
