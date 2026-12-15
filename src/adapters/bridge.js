/**
 * dsh-structured-memory v3 — loopback HTTP bridge for the plugin page.
 *
 * Security model (plan §4.5, BUILD-CONTRACT §G):
 *   - loopback sockets only (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`);
 *   - `Host` must be a loopback host with optional port (DNS-rebinding guard);
 *   - `Origin`, when present, must equal the request host (same-origin);
 *   - `Sec-Fetch-Site`, when present, must be `same-origin` or `none`;
 *   - POST must be `application/json` (CSRF simple-request guard);
 *   - every non-bootstrap call must send `x-dsh-memory-csrf` equal to the
 *     per-install token stored in `<root>/bridge-token` (0600, 32 hex chars,
 *     random, never logged, never in the URL);
 *   - `GET ?view=bootstrap` returns that token only to a same-origin loopback
 *     request (a browser navigation / same-origin fetch). The bootstrap
 *     response is the ONLY place the token appears.
 *
 * Routes:  GET  ?view=bootstrap|overview|list|get|dreams|review|settings|doctor
 *          POST ?action=remember|dream.run|review.accept|review.reject|feedback|
 *               forget|purge|refresh|settings.save|rollback|migration.run|
 *               maintenance.scan|export|import.preview|import|
 *               captures.backfill|capabilities.validate
 *               (action may also be in the JSON body)
 *
 * All responses are JSON: `{ok:true, ...}` or `{ok:false, code, message, errors?}`.
 * Error text is `<private>`-scrubbed. The bridge never logs.
 */

import {
  existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, statSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { ensureConfig, AUTO_MODES } from '../config.js'
import {
  activationEvidenceForRecord, checkCapabilityEvidence, deriveExperienceContext, isLiveUpperRecord,
} from '../schema/invariants.js'
import { selectStageInputs } from '../dream/queue.js'
import { stripPrivateSpans, scrubValue } from '../schema/privacy.js'
import { startOfLocalDay, nowIso } from '../util.js'
import { writeRememberEntry } from '../tools.js'
import { reviewMetaOf, loadReviewDiff } from '../review-view.js'

export const STORE_BRIDGE_PATH = '/api/dsh-structured-memory-v3'
export const BRIDGE_CSRF_HEADER = 'x-dsh-memory-csrf'
export const BRIDGE_TOKEN_FILE = 'bridge-token'
export const BRIDGE_BODY_MAX_BYTES = 1024 * 1024
export const DREAM_STAGES = ['integrate', 'distill', 'generalize', 'maintain']

/**
 * Evidence-gate diagnostics for the dashboard: why L3/L4 are (not) forming.
 * Pure function over a store snapshot + config (exported for tests).
 *
 * This is the HONEST view: every number below is computed with the same
 * predicate the dream validator / store invariants use, never from fields a
 * model wrote:
 *
 *   - L2: only live active keys with eligible primary roots count
 *     (`activationEvidenceForRecord`); checkpoint-only / untrusted /
 *     suppressed roots are reported separately and never unlock distill.
 *   - L3: only live active experiences that the generalize predicate accepts
 *     (>=2 primary source families, no inactive derived keys, >=2 live derived
 *     keys, not untrusted-only) count as eligible.
 *   - Contexts: the PLUGIN-DERIVED context of each eligible L3
 *     (`deriveExperienceContext`) — the stored model-chosen
 *     `context.contextKey` is deliberately ignored, so two L3s that merely
 *     claim different stored contexts count as one context.
 *   - L4: only operator-signed validations that the validator accepts count
 *     (`checkCapabilityEvidence().operatorValidationCount`); model-supplied
 *     `validations` never do.
 *   - `gate.*.willRun` comes from `selectStageInputs` (the real scheduler /
 *     runner gate) with a fresh (empty) cursor, i.e. "would the stage have
 *     valid input if a cycle ran now?".
 */
export function buildEvidenceDiagnostics(store, config = {}) {
  const safeStore = store !== null && store !== undefined && typeof store === 'object' ? store : {}
  const details = Array.isArray(safeStore.details) ? safeStore.details : []
  const keys = Array.isArray(safeStore.keys) ? safeStore.keys : []
  const experiences = Array.isArray(safeStore.experiences) ? safeStore.experiences : []
  const capabilities = Array.isArray(safeStore.capabilities) ? safeStore.capabilities : []
  let primary = 0
  let checkpoint = 0
  for (const detail of details) {
    if (detail?.evidenceGrade === 'primary') primary += 1
    else checkpoint += 1
  }

  // L2 gate: live active keys rooted in eligible primary evidence.
  const activeKeyRecords = keys.filter((key) => {
    try { return isLiveUpperRecord(safeStore, 'key', key) } catch { return false }
  })
  let primaryRooted = 0
  let checkpointOnly = 0
  const familySet = new Set()
  for (const key of activeKeyRecords) {
    let ev = null
    try { ev = activationEvidenceForRecord(safeStore, 'key', key) } catch { ev = null }
    const fams = Array.isArray(ev?.primaryFamilies) ? ev.primaryFamilies : []
    if (fams.length > 0) {
      primaryRooted += 1
      for (const fam of fams) familySet.add(fam)
    } else checkpointOnly += 1
  }
  const primaryFamilies = [...familySet].sort()
  const minFamilies = Math.max(2, Number(config?.validation?.minL2Sources) || 2)

  // L3 gate: live active, primary-rooted experiences + derived contexts.
  let activeExperiences = 0
  let eligibleExperiences = 0
  const derivedContextSet = new Set()
  for (const experience of experiences) {
    let live = false
    try { live = isLiveUpperRecord(safeStore, 'experience', experience) } catch { live = false }
    if (!live) continue
    activeExperiences += 1
    let ev = null
    try { ev = activationEvidenceForRecord(safeStore, 'experience', experience) } catch { ev = null }
    if (ev === null) continue
    const rooted = ev.primaryFamilies.length >= 2 &&
      ev.inactiveDerivedIds.length === 0 &&
      ev.untrustedOnly !== true &&
      ev.liveDerivedCount >= 2
    if (!rooted) continue
    let contextKey = null
    try { contextKey = deriveExperienceContext(safeStore, experience).contextKey } catch { contextKey = null }
    if (typeof contextKey !== 'string' || contextKey.length === 0) continue
    eligibleExperiences += 1
    derivedContextSet.add(contextKey)
  }
  const derivedContextKeys = [...derivedContextSet].sort()
  const experienceContexts = derivedContextKeys.length

  // L4 gate: operator-verified validations only.
  let operatorValidations = 0
  let operatorSuccessBasis = false
  for (const capability of capabilities) {
    let check = null
    try { check = checkCapabilityEvidence(safeStore, capability) } catch { check = null }
    if (check === null) continue
    operatorValidations += Number(check.operatorValidationCount) || 0
    if (check.hasSuccessMigration === true) operatorSuccessBasis = true
  }
  let activeCapabilities = 0
  for (const capability of capabilities) {
    try { if (isLiveUpperRecord(safeStore, 'capability', capability)) activeCapabilities += 1 } catch { /* ignore */ }
  }

  // The real stage gates. The empty cursor answers "if a cycle ran now", not
  // "is a dream already queued for these ids".
  const freshCursor = { processedDetailIds: [], processedKeyIds: [], processedExperienceIds: [] }
  let distillSelection = null
  let generalizeSelection = null
  try { distillSelection = selectStageInputs({ stage: 'distill', store: safeStore, cursor: freshCursor, config }) } catch { distillSelection = null }
  try { generalizeSelection = selectStageInputs({ stage: 'generalize', store: safeStore, cursor: freshCursor, config }) } catch { generalizeSelection = null }

  const distillWillRun = distillSelection !== null && distillSelection.none !== true
  const distillCanActivate = primaryFamilies.length >= minFamilies
  const distillReason = distillCanActivate
    ? 'ready'
    : (primaryRooted === 0 ? 'no-primary-evidence' : 'single-family')

  const generalizeWillRun = generalizeSelection !== null && generalizeSelection.none !== true
  // A capability created from these L3s can only activate with >=2 distinct
  // plugin-derived contexts (or its own operator-signed validation, which the
  // model cannot write). An existing capability's validation unlocks the stage
  // gate but does not transfer to a new capability.
  const generalizeCanActivate = generalizeWillRun && experienceContexts >= 2
  const generalizeReason = generalizeWillRun
    ? (generalizeCanActivate ? 'ready' : 'operator-validation-basis')
    : (eligibleExperiences === 0 ? 'no-new-experiences' : 'no-cross-context')

  let hint = 'ready'
  if (primary === 0) hint = 'primary-missing'
  else if (primaryFamilies.length < minFamilies) hint = 'single-family'
  else if (eligibleExperiences === 0) hint = activeExperiences === 0 ? 'no-experiences' : 'experiences-not-rooted'
  else if (generalizeCanActivate) hint = activeCapabilities === 0 ? 'ready-for-capability' : 'ready'
  else if (generalizeWillRun) hint = 'operator-validation-basis'
  else hint = 'single-context'

  return {
    details: { primary, checkpoint },
    activeKeys: { total: activeKeyRecords.length, primaryRooted, checkpointOnly, primaryFamilies },
    activeExperiences,
    eligibleExperiences,
    activeCapabilities,
    experienceContexts,
    derivedContextKeys,
    operatorValidations,
    operatorSuccessBasis,
    minFamilies,
    gate: {
      distill: { willRun: distillWillRun, canActivate: distillCanActivate, reason: distillReason },
      generalize: {
        willRun: generalizeWillRun,
        canActivate: generalizeCanActivate,
        reason: generalizeReason,
        basis: { contexts: experienceContexts, operatorValidation: operatorSuccessBasis, eligibleExperiences },
      },
    },
    hint,
  }
}

const FEEDBACK_RESULTS = ['useful', 'useless', 'expired', 'corrected']
const ALLOWED_SETTINGS = Object.freeze({
  injectTotalBytes: { kind: 'int', min: 2048, max: 262144 },
  injectReserveBytes: { kind: 'int', min: 0, max: 65536 },
  injectCapabilityBytes: { kind: 'int', min: 0, max: 65536 },
  injectExperienceBytes: { kind: 'int', min: 0, max: 65536 },
  injectKeyBytes: { kind: 'int', min: 0, max: 65536 },
  injectCapabilityFloorBytes: { kind: 'int', min: 0, max: 65536 },
  injectExperienceFloorBytes: { kind: 'int', min: 0, max: 65536 },
  injectKeyFloorBytes: { kind: 'int', min: 0, max: 65536 },
  autoMode: { kind: 'enum', values: AUTO_MODES },
  autoDream: { kind: 'bool' },
  idleMinutes: { kind: 'number', min: 0, max: 10080 },
  cooldownMinutes: { kind: 'number', min: 0, max: 10080 },
  maxCyclesPerDay: { kind: 'int', min: 0, max: 200 },
  batchSize: { kind: 'int', min: 1, max: 2000 },
  retainGenerations: { kind: 'int', min: 1, max: 1000 },
  backupRetainDays: { kind: 'number', min: 0, max: 3650 },
  memoryModelProvider: { kind: 'string', max: 200 },
  memoryModel: { kind: 'string', max: 200 },
  memoryModelReasoningEffort: { kind: 'string', max: 60 },
  captureModelProvider: { kind: 'string', max: 200 },
  captureModel: { kind: 'string', max: 200 },
  captureModelReasoningEffort: { kind: 'string', max: 60 },
  captureEnabled: { kind: 'bool' },
  maxShadowedMessages: { kind: 'int', min: 1, max: 1000 },
  maxInputChars: { kind: 'int', min: 1000, max: 1000000 },
  maxInputTokensPerCall: { kind: 'int', min: 1, max: 10000000 },
  maxOutputTokensPerCall: { kind: 'int', min: 1, max: 1000000 },
  maxDailyInputTokens: { kind: 'int', min: 0, max: 1000000000 },
  maxDailyOutputTokens: { kind: 'int', min: 0, max: 100000000 },
  minL2Sources: { kind: 'int', min: 2, max: 10 },
  maxActiveTotal: { kind: 'int', min: 1, max: 100000 },
  maxActivePerLayer: { kind: 'int', min: 1, max: 100000 },
  maxRecordChars: { kind: 'int', min: 100, max: 100000 },
})

// ---------------------------------------------------------------------------
// low-level helpers exported for unit tests
// ---------------------------------------------------------------------------

/** True for a loopback socket peer address. */
export function isLoopbackRequest(req) {
  const address = req?.socket?.remoteAddress ?? req?.connection?.remoteAddress
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Write a JSON response with no-store / no-referrer headers. */
export function sendBridgeJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  })
  res.end(payload)
}

/**
 * Read + parse a JSON request body. Returns `undefined` on malformed JSON or
 * when the payload exceeds `maxBytes` (same convention as the v2 bridge).
 */
export async function readBridgeBody(req, { maxBytes = BRIDGE_BODY_MAX_BYTES, allowEmpty = false } = {}) {
  const chunks = []
  let size = 0
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > maxBytes) return undefined
      chunks.push(buf)
    }
  } catch {
    return undefined
  }
  // An empty body is malformed unless the caller explicitly allows it (the
  // POST router does: action may come from `?action=` and need no payload).
  if (size === 0) return allowEmpty ? {} : undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

function getHeader(req, name) {
  const headers = req?.headers
  if (headers === null || headers === undefined) return undefined
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return value === null ? undefined : value
  }
  const lower = String(name).toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue
    const value = headers[key]
    return Array.isArray(value) ? value[0] : value
  }
  return undefined
}

const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i

/** Parse a Host header; returns `{hostname, port}` only for loopback hosts. */
export function parseLoopbackHost(hostHeader) {
  if (typeof hostHeader !== 'string') return null
  const raw = hostHeader.trim()
  if (raw.length === 0) return null
  const match = LOOPBACK_HOST_RE.exec(raw)
  if (match === null) return null
  const hostname = match[1].toLowerCase()
  let port = null
  if (match[2] !== undefined) {
    port = Number(match[2])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  }
  return { hostname, port }
}

function hostnameKey(hostname) {
  return String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
}

function defaultPortOf(protocol) {
  return protocol === 'https:' ? 443 : 80
}

/** Same-origin check: Origin (if present) must match the Host header. */
function originMatchesHost(req, hostInfo) {
  const origin = getHeader(req, 'origin')
  if (origin === undefined || origin === null || origin === '') return true
  if (typeof origin !== 'string') return false
  if (origin.trim() === 'null') return false
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  // This bridge is a plain-HTTP loopback server; an https Origin (or any other
  // scheme) is a different origin even when host:port match.
  if (url.protocol !== 'http:') return false
  const originPort = url.port.length > 0 ? Number(url.port) : defaultPortOf(url.protocol)
  const hostPort = hostInfo.port === null ? defaultPortOf(url.protocol) : hostInfo.port
  return hostnameKey(url.hostname) === hostnameKey(hostInfo.hostname) && originPort === hostPort
}

/** Fetch-Site check: only same-origin / none (or absent) are allowed. */
function fetchSiteAllowed(req) {
  const site = getHeader(req, 'sec-fetch-site')
  if (site === undefined || site === null || site === '') return true
  if (typeof site !== 'string') return false
  const value = site.trim().toLowerCase()
  return value === 'same-origin' || value === 'none'
}

function contentTypeIsJson(req) {
  const raw = getHeader(req, 'content-type')
  if (typeof raw !== 'string') return false
  const mediaType = raw.split(';')[0].trim().toLowerCase()
  return mediaType === 'application/json'
}

function tokenEquals(supplied, expected) {
  if (typeof supplied !== 'string' || typeof expected !== 'string' || expected.length === 0) return false
  const a = Buffer.from(supplied, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

function isBootstrapRequest(req) {
  if (String(req?.method ?? 'GET').toUpperCase() !== 'GET') return false
  try {
    const url = new URL(req?.url ?? '/', 'http://127.0.0.1')
    return url.searchParams.get('view') === 'bootstrap'
  } catch {
    return false
  }
}

/**
 * Authorize one bridge request. Pure/synchronous; does not touch the store.
 *
 * @param {object} req request-like object with `method`, `url`, `headers`, `socket`
 * @param {{token?: string, now?: number}} options
 * @returns {{ok:true}|{ok:false, status:number, code:string, message:string}}
 */
export function checkBridgeAuth(req, { token, now } = {}) {
  void now
  const deny = (status, code, message) => ({ ok: false, status, code, message })
  if (!isLoopbackRequest(req)) return deny(403, 'loopback-only', 'loopback requests only')
  const hostInfo = parseLoopbackHost(getHeader(req, 'host'))
  if (hostInfo === null) return deny(403, 'invalid-host', 'Host must be a loopback host (127.0.0.1, localhost or [::1]) with an optional port')
  if (!originMatchesHost(req, hostInfo)) return deny(403, 'cross-origin', 'Origin does not match this bridge host')
  if (!fetchSiteAllowed(req)) return deny(403, 'cross-origin', 'Sec-Fetch-Site must be same-origin or none')
  const method = String(req?.method ?? 'GET').toUpperCase()
  if (method === 'POST' && !contentTypeIsJson(req)) {
    return deny(400, 'content-type-required', 'POST requests must use Content-Type: application/json')
  }
  if (isBootstrapRequest(req)) return { ok: true }
  const supplied = getHeader(req, BRIDGE_CSRF_HEADER)
  if (typeof supplied !== 'string' || supplied.length === 0) {
    return deny(403, 'csrf-missing', `missing ${BRIDGE_CSRF_HEADER} header`)
  }
  if (typeof token !== 'string' || token.length === 0) {
    return deny(403, 'csrf-unavailable', 'bridge token is unavailable')
  }
  if (!tokenEquals(supplied, token)) return deny(403, 'csrf-invalid', 'invalid CSRF token')
  return { ok: true }
}

// ---------------------------------------------------------------------------
// per-install bridge token, 0600 file `<root>/bridge-token`
// ---------------------------------------------------------------------------

/** @type {Map<string, string>} */
const tokenCache = new Map()

function tokenFileOf(root) {
  return join(resolve(String(root)), BRIDGE_TOKEN_FILE)
}

/**
 * Read or create the per-install bridge token. Random 32 hex chars (128 bits),
 * stored in `<root>/bridge-token` with mode 0600; cached per root in-process.
 * Synchronous so both `bootstrapToken(root)` and `await bootstrapToken(root)`
 * work for callers.
 *
 * @returns {string}
 */
export function bootstrapToken(root, { now } = {}) {
  void now
  if (typeof root !== 'string' || root.trim().length === 0) throw new Error('bootstrapToken: root is required')
  const file = tokenFileOf(root)
  const cached = tokenCache.get(file)
  if (typeof cached === 'string' && cached.length > 0) return cached
  mkdirSync(resolve(String(root)), { recursive: true, mode: 0o700 })
  let existing = ''
  try {
    if (existsSync(file)) existing = readFileSync(file, 'utf8').trim()
  } catch {
    existing = ''
  }
  let token = existing
  if (!/^[0-9a-f]{16,128}$/i.test(token)) {
    token = randomBytes(16).toString('hex')
    writeFileSync(file, `${token}\n`, { encoding: 'utf8', mode: 0o600, flag: 'w' })
  }
  // The token file is a secret: always (re)assert owner-only permissions.
  try {
    if ((statSync(file).mode & 0o777) !== 0o600) chmodSync(file, 0o600)
  } catch { /* best effort */ }
  tokenCache.set(file, token)
  return token
}

/** Drop the in-process token cache (tests / token rotation). */
export function resetBridgeTokenCache() {
  tokenCache.clear()
}

// ---------------------------------------------------------------------------
// error mapping
// ---------------------------------------------------------------------------

function scrubMessage(value) {
  return stripPrivateSpans(String(value ?? '')).text
}

function httpError(status, code, message, extra = {}) {
  const error = new Error(message)
  error.name = 'BridgeError'
  error.status = status
  error.code = code
  error.extra = extra
  return error
}

function statusForError(error) {
  const explicit = Number(error?.status)
  if (Number.isInteger(explicit) && explicit >= 400 && explicit <= 599) return explicit
  const code = error?.code
  if (code === 'not-user-request') return 403
  if (code === 'stale-revision') return 409
  if (code === 'invariant-violation' || code === 'schema' || code === 'invalid-input' || code === 'confirm-required'
    || code === 'invalid-value' || code === 'unknown-field' || code === 'unknown-action' || code === 'unknown-view'
    || code === 'content-empty' || code === 'content-too-long' || code === 'invalid-scope' || code === 'missing-id' || code === 'session-required'
    || code === 'invalid-stage' || code === 'invalid-mode' || code === 'invalid-result' || code === 'invalid-cursor') return 400
  if (code === 'not-found' || code === 'no-such-dream' || code === 'no-such-object') return 404
  if (code === 'v3-not-empty') return 409
  return 500
}

function sendBridgeError(res, error) {
  const status = statusForError(error)
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : (status === 500 ? 'internal' : 'error')
  const message = scrubMessage(error?.message ?? error ?? 'internal error') || 'internal error'
  const body = { ok: false, code, message }
  if (error?.errors !== undefined) {
    try {
      body.errors = scrubValue(error.errors)
    } catch { /* omit unscannable errors */ }
  }
  if (error?.extra !== undefined && error.extra !== null && typeof error.extra === 'object' && !Array.isArray(error.extra)) {
    for (const [key, value] of Object.entries(error.extra)) {
      if (key === 'token' || key === 'message' || key === 'code') continue
      try { body[key] = scrubValue(value) } catch { /* skip */ }
    }
  }
  sendBridgeJson(res, status, body)
}

// ---------------------------------------------------------------------------
// request / body parsing helpers
// ---------------------------------------------------------------------------

function parseJsonParam(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed) } catch { return raw }
  }
  return raw
}

function parseIntParam(raw, { min = 0, max = Number.MAX_SAFE_INTEGER, fallback = null } = {}) {
  if (raw === null || raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw httpError(400, 'invalid-cursor', `expected an integer, got ${JSON.stringify(String(raw)).slice(0, 60)}`)
  }
  if (value < min || value > max) throw httpError(400, 'invalid-cursor', `integer out of range ${min}..${max}`)
  return value
}

function nonEmptyString(value, max = 500) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().slice(0, max) : null
}

function requireString(body, field, { max = 500 } = {}) {
  const value = nonEmptyString(body?.[field], max)
  if (value === null) throw httpError(400, 'invalid-input', `${field} is required`)
  return value
}

function validateStages(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(',') : [raw])
  const out = []
  for (const item of list) {
    const stage = String(item ?? '').trim().toLowerCase()
    if (stage.length === 0) continue
    if (!DREAM_STAGES.includes(stage)) {
      throw httpError(400, 'invalid-stage', `unknown dream stage "${stage}" (expected ${DREAM_STAGES.join('|')})`)
    }
    if (!out.includes(stage)) out.push(stage)
  }
  return out.length === 0 ? null : out
}

function publicConfig(config) {
  const budgets = config.budgets ?? {}
  const caps = budgets.caps ?? {}
  const floors = budgets.floors ?? {}
  const memoryModel = config.memoryModel ?? null
  const captureModel = config.captureModel ?? null
  const capture = config.capture ?? {}
  const budget = config.budget ?? {}
  const validation = config.validation ?? {}
  // Flat keys are what the settings form edits; nested groups stay available
  // for diagnostics. NOTE: the flat `memoryModel`/`captureModel` are model-id
  // strings ('' when unselected); the nested pairs live under
  // `memoryModelConfig`/`captureModelConfig` to avoid colliding with them.
  return {
    root: config.root ?? null,
    memoryDir: config.memoryDir ?? null,
    budgets: config.budgets ?? null,
    autoMode: config.autoMode,
    autoDream: config.autoDream,
    idleMinutes: config.idleMinutes,
    cooldownMinutes: config.cooldownMinutes,
    maxCyclesPerDay: config.maxCyclesPerDay,
    batchSize: config.batchSize,
    retainGenerations: config.retainGenerations,
    backupRetainDays: config.backupRetainDays,
    // ---- flat budget fields ----
    injectTotalBytes: budgets.totalBytes ?? null,
    injectReserveBytes: budgets.reserveBytes ?? null,
    injectCapabilityBytes: caps.capability ?? null,
    injectExperienceBytes: caps.experience ?? null,
    injectKeyBytes: caps.key ?? null,
    injectCapabilityFloorBytes: floors.capability ?? null,
    injectExperienceFloorBytes: floors.experience ?? null,
    injectKeyFloorBytes: floors.key ?? null,
    // ---- flat model fields (explicit user choice; '' when unselected) ----
    // Drafts hold a half-saved provider/model pair (one field saved before the
    // other); expose them so the form keeps the user's selection between saves.
    memoryModelProvider: memoryModel?.provider ?? config._memoryModelDraft?.provider ?? '',
    memoryModel: memoryModel?.model ?? config._memoryModelDraft?.model ?? '',
    memoryModelReasoningEffort: memoryModel?.reasoningEffort ?? config._memoryModelDraft?.reasoningEffort ?? '',
    captureModelProvider: captureModel?.provider ?? config._captureModelDraft?.provider ?? '',
    captureModel: captureModel?.model ?? config._captureModelDraft?.model ?? '',
    captureModelReasoningEffort: captureModel?.reasoningEffort ?? config._captureModelDraft?.reasoningEffort ?? '',
    // ---- flat capture/budget/threshold fields ----
    captureEnabled: capture.enabled !== false,
    maxShadowedMessages: capture.maxShadowedMessages ?? null,
    maxInputChars: capture.maxInputChars ?? null,
    maxInputTokensPerCall: budget.maxInputTokensPerCall ?? null,
    maxOutputTokensPerCall: budget.maxOutputTokensPerCall ?? null,
    maxDailyInputTokens: budget.maxDailyInputTokens ?? null,
    maxDailyOutputTokens: budget.maxDailyOutputTokens ?? null,
    minL2Sources: validation.minL2Sources ?? null,
    maxActiveTotal: validation.maxActiveTotal ?? null,
    maxActivePerLayer: validation.maxActivePerLayer ?? null,
    maxRecordChars: validation.maxRecordChars ?? null,
    // ---- nested groups kept for diagnostics ----
    memoryModelConfig: memoryModel !== null ? { ...memoryModel } : null,
    captureModelConfig: captureModel !== null ? { ...captureModel } : null,
    capture: config.capture ?? null,
    budget: config.budget ?? null,
    validation: config.validation ?? null,
  }
}

function validateSettingValue(field, value) {
  const spec = ALLOWED_SETTINGS[field]
  if (spec === undefined) {
    throw httpError(400, 'unknown-field', `setting "${field}" is not writable through the page; allowed: ${Object.keys(ALLOWED_SETTINGS).join(', ')}`)
  }
  if (spec.kind === 'bool') {
    if (typeof value !== 'boolean') throw httpError(400, 'invalid-value', `${field} must be a boolean`)
    return value
  }
  if (spec.kind === 'enum') {
    if (typeof value !== 'string' || !spec.values.includes(value)) {
      throw httpError(400, 'invalid-value', `${field} must be one of ${spec.values.join(' | ')}`)
    }
    return value
  }
  if (spec.kind === 'int' || spec.kind === 'number') {
    const number = typeof value === 'number' ? value : Number(value)
    if (typeof value === 'string' && value.trim() === '') throw httpError(400, 'invalid-value', `${field} must be a number`)
    if (!Number.isFinite(number)) throw httpError(400, 'invalid-value', `${field} must be a number`)
    if (spec.kind === 'int' && !Number.isInteger(number)) throw httpError(400, 'invalid-value', `${field} must be an integer`)
    if (number < spec.min || number > spec.max) throw httpError(400, 'invalid-value', `${field} must be between ${spec.min} and ${spec.max}`)
    return number
  }
  if (spec.kind === 'string') {
    if (typeof value !== 'string') throw httpError(400, 'invalid-value', `${field} must be a string`)
    const trimmed = value.trim()
    if (trimmed.length > spec.max) throw httpError(400, 'invalid-value', `${field} is too long (max ${spec.max})`)
    // Model provider/model are explicit user choices. Empty clears the
    // selection; the bridge never invents or defaults a provider/model pair.
    return trimmed
  }
  throw httpError(400, 'invalid-value', `unsupported setting type for ${field}`)
}

// ---------------------------------------------------------------------------
// module access helpers (dynamic imports so missing/in-progress modules
// degrade to a structured error instead of crashing the plugin)
// ---------------------------------------------------------------------------

async function importQueue() {
  try {
    return await import('../dream/queue.js')
  } catch {
    return null
  }
}

async function importLifecycle() {
  try {
    return await import('../lifecycle.js')
  } catch {
    return null
  }
}

async function importMigration() {
  try {
    return await import('../store/migration-v2.js')
  } catch {
    return null
  }
}

async function importRetrievalSearch() {
  try {
    return await import('../retrieval/search.js')
  } catch {
    return null
  }
}

async function importRetrievalExpand() {
  try {
    return await import('../retrieval/expand.js')
  } catch {
    return null
  }
}

async function importTransfer() {
  try {
    return await import('../transfer.js')
  } catch {
    return null
  }
}

async function importRetrievalInject() {
  try {
    return await import('../retrieval/inject.js')
  } catch {
    return null
  }
}

async function importRunner() {
  try {
    return await import('../dream/runner.js')
  } catch {
    return null
  }
}

async function callMaybe(fn, fallback) {
  if (typeof fn !== 'function') return fallback
  return await fn()
}

// ---------------------------------------------------------------------------
// handler factory
// ---------------------------------------------------------------------------

/**
 * Create the raw HTTP handler. Exposed separately from `installBridge` so tests
 * and `createBridgeHandler` can drive it without a Cordis webServer.
 *
 * @param {object} options
 * @param {() => Promise<object>|object} options.getRepo
 * @param {() => Promise<object>|object} options.getConfig
 * @param {() => Promise<object>|object} options.getRuntime
 * @param {object} [options.webCtx] Cordis web context (for llm/settings services)
 * @param {string} [options.name] plugin name for settings.mutate
 * @param {() => number} [options.now]
 */
export function createBridgeHandler({ getRepo, getConfig, getRuntime, webCtx = null, name = 'dsh-structured-memory', now = () => Date.now() } = {}) {
  const getService = (key) => {
    if (webCtx === null || webCtx === undefined || typeof webCtx.get !== 'function') return undefined
    try {
      return webCtx.get(key)
    } catch {
      return undefined
    }
  }

  async function readState() {
    const rawConfig = typeof getConfig === 'function' ? await getConfig() : getConfig
    const config = ensureConfig(rawConfig ?? {})
    const repo = typeof getRepo === 'function' ? await getRepo() : getRepo
    if (repo === null || repo === undefined) throw httpError(503, 'store-unavailable', 'v3 memory store is not ready')
    const runtime = (typeof getRuntime === 'function' ? await getRuntime() : getRuntime) ?? {}
    return { config, repo, runtime }
  }

  function scopeCtxFrom(runtime, { sessionId, query, body }) {
    const ctx = {}
    if (sessionId !== null && sessionId !== undefined) {
      if (typeof runtime?.scopeContextOf === 'function') {
        try {
          const resolved = runtime.scopeContextOf(sessionId)
          if (resolved !== null && typeof resolved === 'object') Object.assign(ctx, resolved)
        } catch { /* optional */ }
      }
    }
    // An explicit body/query cwd wins over the session's stored context.
    const cwd = nonEmptyString(body?.cwd ?? query?.get?.('cwd') ?? body?.workspace ?? query?.get?.('workspace') ?? null, 500)
    if (cwd !== null) {
      ctx.workspace = cwd
      ctx.project = { ...(ctx.project ?? {}), root: cwd }
    }
    return ctx
  }

  /**
   * Scope context for a direct remember write (R2): body.scopeCtx / explicit
   * cwd / workspace, then the session's stored context. Used to fill the
   * path/remote of `workspace` / `project` scopes; an unresolved scope is
   * rejected by the shared writer instead of being stored unmatchable.
   */
  function rememberScopeCtxFrom(runtime, { sessionId, body }) {
    const ctx = {}
    if (sessionId !== null && sessionId !== undefined) {
      let stored
      try {
        if (runtime?.sessionContexts !== null && runtime?.sessionContexts !== undefined
          && typeof runtime.sessionContexts.get === 'function') {
          stored = runtime.sessionContexts.get(sessionId)
        }
      } catch { stored = undefined }
      if (stored === undefined && typeof runtime?.scopeContextOf === 'function') {
        try { stored = runtime.scopeContextOf(sessionId) } catch { stored = undefined }
      }
      if (stored !== null && stored !== undefined && typeof stored === 'object') {
        if (typeof stored.workspace === 'string' && stored.workspace.trim().length > 0) ctx.workspace = stored.workspace.trim()
        if (stored.project !== null && stored.project !== undefined && typeof stored.project === 'object') {
          const project = {}
          if (typeof stored.project.root === 'string' && stored.project.root.trim().length > 0) project.root = stored.project.root.trim()
          if (typeof stored.project.remote === 'string' && stored.project.remote.trim().length > 0) project.remote = stored.project.remote.trim()
          if (Object.keys(project).length > 0) ctx.project = project
        }
      }
    }
    const bodyCtx = body?.scopeCtx
    if (bodyCtx !== null && bodyCtx !== undefined && typeof bodyCtx === 'object' && !Array.isArray(bodyCtx)) {
      if (typeof bodyCtx.workspace === 'string' && bodyCtx.workspace.trim().length > 0) ctx.workspace = bodyCtx.workspace.trim()
      if (bodyCtx.project !== null && bodyCtx.project !== undefined) {
        if (typeof bodyCtx.project === 'string' && bodyCtx.project.trim().length > 0) {
          ctx.project = { ...(ctx.project ?? {}), root: bodyCtx.project.trim() }
        } else if (typeof bodyCtx.project === 'object') {
          const project = { ...(ctx.project ?? {}) }
          if (typeof bodyCtx.project.root === 'string' && bodyCtx.project.root.trim().length > 0) project.root = bodyCtx.project.root.trim()
          if (typeof bodyCtx.project.remote === 'string' && bodyCtx.project.remote.trim().length > 0) project.remote = bodyCtx.project.remote.trim()
          if (Object.keys(project).length > 0) ctx.project = project
        }
      }
    }
    const cwd = nonEmptyString(body?.cwd ?? body?.workspace, 500)
    if (cwd !== null) {
      ctx.workspace = cwd
      ctx.project = { ...(ctx.project ?? {}), root: cwd }
    }
    return ctx
  }

  /** Session id for a view: explicit query/body param, else runtime.currentSessionId(). */
  async function resolveSessionId(runtime, url) {
    const fromQuery = nonEmptyString(url.searchParams.get('sessionId') ?? url.searchParams.get('session'), 200)
    if (fromQuery !== null) return fromQuery
    try {
      if (typeof runtime?.currentSessionId === 'function') {
        const current = await runtime.currentSessionId()
        const value = typeof current === 'string' ? current : (current?.sessionId ?? current?.id ?? null)
        const sid = nonEmptyString(value, 200)
        if (sid !== null) return sid
      }
    } catch { /* optional */ }
    return null
  }

  function pinInfo(runtime, sessionId) {
    const pins = runtime?.pins
    let pinnedRevision = null
    if (pins !== undefined && pins !== null && typeof pins.get === 'function' && typeof sessionId === 'string' && sessionId.length > 0) {
      try {
        const pin = pins.get(sessionId)
        if (pin !== null && pin !== undefined && Number.isFinite(Number(pin.revision))) pinnedRevision = Number(pin.revision)
      } catch { /* advisory */ }
    }
    return pinnedRevision
  }

  function annotatePin(runtime, sessionId, revision) {
    const pinnedRevision = pinInfo(runtime, sessionId)
    const newerThanPin = pinnedRevision !== null && Number.isFinite(Number(revision)) && Number(revision) > pinnedRevision
    return { pinnedRevision, newerThanPin }
  }

  // ------------------------------------------------------------------ views

  /** Scope level summary only (never raw workspace/project paths). */
  function scopeSummaryOf(scopeCtx) {
    if (scopeCtx === null || scopeCtx === undefined || typeof scopeCtx !== 'object') {
      return { levels: ['global'], summary: 'global' }
    }
    const levels = ['global']
    if (typeof scopeCtx.workspace === 'string' && scopeCtx.workspace.length > 0) levels.push('workspace')
    const project = scopeCtx.project
    const hasProject = typeof project === 'string'
      ? project.length > 0
      : (project !== null && project !== undefined && typeof project === 'object' &&
        ((typeof project.root === 'string' && project.root.length > 0) || (typeof project.remote === 'string' && project.remote.length > 0)))
    if (hasProject) levels.push('project')
    return { levels, summary: levels.join(' + ') }
  }

  function finiteRevision(value) {
    if (value === null || value === undefined || value === '') return null
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }

  /**
   * U2 injection honesty. A session's actual injected content is its CACHED
   * snapshot (`runtime.getSnapshot`, cache-only — never `runtime.latest`). Only
   * when that cache exists do we label the card "pinned"; otherwise the text
   * below is an explicitly unpinned live preview of the current revision.
   */
  async function computeInjection({ runtime, repo, config, sessionId, scopeCtx }) {
    let currentRevision = null
    try { currentRevision = await repo.currentRevision() } catch { currentRevision = null }
    let pinRevision = sessionId !== null ? pinInfo(runtime, sessionId) : null

    if (sessionId !== null && typeof runtime?.getSnapshot === 'function') {
      let cached = null
      try { cached = runtime.getSnapshot(sessionId) } catch { cached = null }
      if (cached !== null && cached !== undefined) {
        const revision = finiteRevision(cached.revision)
        let snapshotScope = cached.scopeCtx ?? cached.scope ?? null
        if (snapshotScope === null && runtime.sessionContexts !== undefined && typeof runtime.sessionContexts.get === 'function') {
          try { snapshotScope = runtime.sessionContexts.get(sessionId) ?? null } catch { snapshotScope = null }
        }
        const scope = scopeSummaryOf(snapshotScope ?? scopeCtx)
        return {
          sessionId,
          mode: 'session-snapshot',
          pinned: true,
          pinnedRevision: revision,
          pinRevision: pinRevision !== null ? pinRevision : revision,
          revision,
          currentRevision,
          newerThanPin: revision !== null && currentRevision !== null && revision < currentRevision,
          scope,
          sessionSnapshot: { available: true, sessionId, revision, scope },
          metrics: cached.metrics ?? null,
          text: typeof cached.text === 'string' ? cached.text : '',
        }
      }
    }

    // No cached session snapshot: live preview only. Never call this pinned.
    let preview = null
    let mode = 'live-composed'
    if (sessionId === null && typeof runtime?.latestSnapshot === 'function') {
      try {
        preview = await runtime.latestSnapshot()
        if (preview !== null && preview !== undefined) mode = 'latest-snapshot'
      } catch { preview = null }
    }
    if ((preview === null || preview === undefined) && sessionId !== null && typeof runtime?.computeInjectionFor === 'function') {
      try {
        preview = await runtime.computeInjectionFor(sessionId, scopeCtx)
        if (preview !== null && preview !== undefined) mode = 'live-preview'
      } catch { preview = null }
    }
    if ((preview === null || preview === undefined) && typeof runtime?.latestSnapshot === 'function') {
      try {
        preview = await runtime.latestSnapshot(sessionId ?? undefined)
        if (preview !== null && preview !== undefined) mode = sessionId === null ? 'latest-snapshot' : 'live-preview'
      } catch { preview = null }
    }
    if (preview === null || preview === undefined) {
      try {
        const current = await repo.readCurrent()
        const inject = await importRetrievalInject()
        if (inject !== null && typeof inject.composeInjectionFromStore === 'function') {
          preview = inject.composeInjectionFromStore(current.store, { revision: current.revision, config, scopeCtx })
          mode = 'live-composed'
        }
      } catch { /* best effort */ }
    }
    const base = preview?.snapshot ?? preview ?? {}
    let revision = finiteRevision(base.revision)
    if (revision === null) revision = currentRevision
    const previewPin = finiteRevision(base.pinnedRevision) ?? finiteRevision(base.pinned?.revision)
    if (pinRevision === null && sessionId !== null) pinRevision = previewPin
    const previewScope = base.scopeCtx ?? base.scope ?? null
    let storedScope = null
    if (sessionId !== null && runtime.sessionContexts !== undefined && typeof runtime.sessionContexts.get === 'function') {
      try { storedScope = runtime.sessionContexts.get(sessionId) ?? null } catch { storedScope = null }
    }
    const scope = scopeSummaryOf(storedScope ?? previewScope ?? scopeCtx)
    return {
      sessionId: sessionId ?? null,
      mode,
      pinned: false,
      pinnedRevision: null,
      pinRevision: sessionId !== null ? pinRevision : null,
      revision,
      currentRevision,
      newerThanPin: pinRevision !== null && currentRevision !== null && currentRevision > pinRevision,
      scope,
      sessionSnapshot: { available: false, sessionId: sessionId ?? null, revision: null, scope: null },
      metrics: base.metrics ?? preview?.metrics ?? null,
      text: typeof base.text === 'string' ? base.text : '',
    }
  }

  async function loadPendingReviews(root) {
    const queue = await importQueue()
    if (queue === null || typeof queue.listPendingReviews !== 'function') return []
    try {
      const list = await queue.listPendingReviews(root)
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  function summarizeReview(item) {
    const ops = Array.isArray(item?.ops) ? item.ops : (Array.isArray(item?.patch?.ops) ? item.patch.ops : [])
    return {
      id: item?.id ?? null,
      stage: item?.stage ?? item?.patch?.stage ?? item?.review?.stage ?? null,
      baseRevision: item?.baseRevision ?? item?.review?.baseRevision ?? item?.patch?.baseRevision ?? null,
      createdAt: item?.createdAt ?? item?.review?.createdAt ?? null,
      summary: typeof item?.summary === 'string' ? item.summary : (typeof item?.patch?.summary === 'string' ? item.patch.summary : ''),
      opCount: ops.length,
      status: item?.status ?? item?.review?.status ?? 'pending',
      acceptableOpCount: Array.isArray(item?.acceptableOpIndexes)
        ? item.acceptableOpIndexes.length
        : (Array.isArray(item?.review?.acceptableOpIndexes) ? item.review.acceptableOpIndexes.length : null),
      notAcceptableOpIndexes: Array.isArray(item?.notAcceptableOpIndexes)
        ? item.notAcceptableOpIndexes
        : (Array.isArray(item?.review?.notAcceptableOpIndexes) ? item.review.notAcceptableOpIndexes : []),
    }
  }

  function modelInfoOf(runtime, config, raw) {
    const fallback = {
      selected: config.memoryModel !== null && config.memoryModel !== undefined,
      provider: config.memoryModel?.provider ?? '',
      model: config.memoryModel?.model ?? '',
      reasoningEffort: config.memoryModel?.reasoningEffort ?? '',
      captureSelected: config.captureModel !== null && config.captureModel !== undefined,
      captureProvider: config.captureModel?.provider ?? '',
      captureModel: config.captureModel?.model ?? '',
      captureReasoningEffort: config.captureModel?.reasoningEffort ?? '',
    }
    if (raw === null || raw === undefined || typeof raw !== 'object') return fallback
    if ('selected' in raw && 'provider' in raw) {
      return {
        selected: raw.selected === true,
        provider: raw.provider ?? '',
        model: raw.model ?? '',
        reasoningEffort: raw.reasoningEffort ?? '',
        captureSelected: raw.captureSelected ?? fallback.captureSelected,
        captureProvider: raw.captureProvider ?? fallback.captureProvider,
        captureModel: raw.captureModel ?? fallback.captureModel,
        captureReasoningEffort: raw.captureReasoningEffort ?? fallback.captureReasoningEffort,
      }
    }
    // runtime.modelInfo() returns the selected dream model shape (or null):
    // {provider, model, reasoningEffort, captureProvider, captureModel,
    //  captureReasoningEffort, captureSelected}.
    const hasPair = typeof raw.provider === 'string' && raw.provider.length > 0 && typeof raw.model === 'string' && raw.model.length > 0
    const captureProvider = typeof raw.captureProvider === 'string' && raw.captureProvider.length > 0
      ? raw.captureProvider
      : fallback.captureProvider
    const captureModel = typeof raw.captureModel === 'string' && raw.captureModel.length > 0
      ? raw.captureModel
      : fallback.captureModel
    return {
      ...fallback,
      selected: hasPair || fallback.selected,
      provider: hasPair ? raw.provider : fallback.provider,
      model: hasPair ? raw.model : fallback.model,
      reasoningEffort: raw.reasoningEffort ?? fallback.reasoningEffort,
      captureSelected: raw.captureSelected ?? (captureProvider.length > 0 && captureModel.length > 0),
      captureProvider,
      captureModel,
      captureReasoningEffort: raw.captureReasoningEffort ?? fallback.captureReasoningEffort,
    }
  }

  function lastCompactionOf(repo, sessionId) {
    try {
      const db = repo.coordination?.db
      if (db !== undefined && db !== null && typeof db.prepare === 'function') {
        const row = sessionId !== null && sessionId !== undefined
          ? db.prepare('SELECT * FROM compactions WHERE sessionId = ? ORDER BY capturedAt DESC LIMIT 1').get(sessionId)
          : db.prepare('SELECT * FROM compactions ORDER BY capturedAt DESC LIMIT 1').get()
        return row ?? null
      }
    } catch { /* fall through */ }
    try {
      if (sessionId !== null && sessionId !== undefined) {
        const rows = repo.coordination.listCompactions(sessionId)
        return rows.at(-1) ?? null
      }
    } catch { /* ignore */ }
    return null
  }

  async function handleOverview({ config, repo, runtime, url }) {
    const sessionId = await resolveSessionId(runtime, url)
    const scopeCtx = scopeCtxFrom(runtime, { sessionId, query: url.searchParams, body: null })
    const current = await repo.readCurrent()
    const store = current.store
    const statuses = ['recorded', 'corrected']
    const upperStatuses = ['candidate', 'active', 'contested', 'superseded', 'expired', 'rejected', 'archived']
    const statusCounts = {
      detail: Object.fromEntries(statuses.map((status) => [status, 0])),
      key: Object.fromEntries(upperStatuses.map((status) => [status, 0])),
      experience: Object.fromEntries(upperStatuses.map((status) => [status, 0])),
      capability: Object.fromEntries(upperStatuses.map((status) => [status, 0])),
    }
    const countIn = (records, layer) => {
      for (const record of records ?? []) {
        const status = String(record?.status ?? '')
        if (statusCounts[layer][status] !== undefined) statusCounts[layer][status] += 1
      }
    }
    countIn(store.details, 'detail')
    countIn(store.keys, 'key')
    countIn(store.experiences, 'experience')
    countIn(store.capabilities, 'capability')
    const activeCounts = {
      keys: (store.keys ?? []).filter((record) => record.status === 'active').length,
      experiences: (store.experiences ?? []).filter((record) => record.status === 'active').length,
      capabilities: (store.capabilities ?? []).filter((record) => record.status === 'active').length,
    }
    const counts = {
      details: (store.details ?? []).length,
      keys: (store.keys ?? []).length,
      experiences: (store.experiences ?? []).length,
      capabilities: (store.capabilities ?? []).length,
      suppressions: (store.suppressions ?? []).length,
    }

    const nowMs = Number(now())
    const coord = repo.coordination
    const cyclesTodayCount = (() => { try { return coord.countCyclesSince(startOfLocalDay(nowMs)) } catch { return 0 } })()
    const pending = await loadPendingReviews(config.root)
    const pendingSummaries = pending.map(summarizeReview)

    let status = null
    try {
      if (typeof runtime.inspectStatus === 'function') status = await runtime.inspectStatus()
    } catch { status = null }
    const dirtyV2 = status?.dirtyV2 ?? status?.v2Dirty ?? null
    const lock = status?.lock ?? null

    const issues = []
    if (dirtyV2 !== null && dirtyV2 !== undefined && dirtyV2.dirty === true) {
      issues.push({ code: 'v2-dirty-after-cutover', message: 'v2 memory store was written after cutover; automatic dream is paused' })
    }
    if (Array.isArray(status?.health?.issues)) {
      for (const issue of status.health.issues) issues.push(issue)
    }
    if (status === null) {
      issues.push({ code: 'status-unavailable', message: 'runtime status is unavailable' })
    }
    const runtimeHealth = runtime.health ?? null
    const catchupUnavailable = runtimeHealth?.catchupUnavailable === true || status?.catchupUnavailable === true
    const migration = status?.migration ?? null
    if (migration?.v2Present === true && migration?.v3Empty === true && migration?.migrated !== true) {
      issues.push({ code: 'v2-unmigrated', message: '检测到尚未迁移到 v3 的 v2 记忆数据；请先完成迁移' })
    }
    if (runtimeHealth?.initError) {
      issues.push({ code: 'init-error', message: scrubMessage(runtimeHealth.initError) })
    }
    if (runtimeHealth?.coordinator !== undefined && runtimeHealth.coordinator !== 'ok' && runtimeHealth.coordinator !== true) {
      issues.push({ code: String(runtimeHealth.coordinator), message: `coordinator status: ${String(runtimeHealth.coordinator)}` })
    }
    const health = {
      ok: issues.length === 0,
      issues,
      coordinator: runtimeHealth?.coordinator !== undefined ? runtimeHealth.coordinator : 'ok',
      revision: current.revision,
      lock,
      dirtyV2,
      catchupUnavailable,
      initError: runtimeHealth?.initError ?? null,
      modelSelected: config.memoryModel !== null && config.memoryModel !== undefined,
      captureEnabled: config.capture?.enabled !== false,
    }

    const ledgerLast = lastCompactionOf(repo, sessionId)
    const runtimeLast = runtime.lastCompaction ?? null
    const usableRuntimeLast = runtimeLast !== null && runtimeLast !== undefined
      && (sessionId === null || runtimeLast.sessionId === sessionId) ? runtimeLast : null
    let lastCompaction = null
    if (ledgerLast !== null || usableRuntimeLast !== null) {
      lastCompaction = { ...(ledgerLast ?? {}), ...(usableRuntimeLast ?? {}) }
    }
    let catchup = status?.catchup ?? status?.catchUp ?? status?.catchupStatus
      ?? runtime.catchupStatus ?? runtime.catchup ?? status?.health?.catchup ?? null
    if (catchup === null && catchupUnavailable) catchup = { unavailable: true }

    let rawModelInfo = null
    try {
      if (typeof runtime.modelInfo === 'function') rawModelInfo = await runtime.modelInfo()
    } catch { rawModelInfo = null }
    const model = modelInfoOf(runtime, config, rawModelInfo)

    const injection = await computeInjection({ runtime, repo, config, sessionId, scopeCtx })
    const cyclesToday = { count: cyclesTodayCount, max: config.maxCyclesPerDay }
    const recentRevisions = Array.isArray(status?.recentRevisions) ? status.recentRevisions : []

    return {
      ok: true,
      revision: current.revision,
      generatedAt: nowIso(nowMs),
      counts,
      statusCounts,
      activeCounts,
      injection,
      health,
      lastCompaction,
      catchup,
      model,
      autoMode: config.autoMode,
      autoDream: config.autoDream,
      cyclesToday,
      pendingReviewCount: pendingSummaries.length,
      pendingReviews: pendingSummaries.map((item) => item.id),
      evidence: buildEvidenceDiagnostics(store, config),
      migration,
      recentRevisions,
    }
  }

  async function handleList({ repo, runtime, url }) {
    const searchModule = await importRetrievalSearch()
    if (searchModule === null || typeof searchModule.search !== 'function') {
      throw httpError(503, 'retrieval-unavailable', 'retrieval search module is unavailable')
    }
    const explicitSessionId = nonEmptyString(url.searchParams.get('sessionId') ?? url.searchParams.get('session'), 200)
    const sessionId = explicitSessionId ?? await resolveSessionId(runtime, url)
    const scopeCtx = scopeCtxFrom(runtime, { sessionId, query: url.searchParams, body: null })

    const layersRaw = url.searchParams.get('layers') ?? url.searchParams.get('layer')
    const layers = layersRaw === null || layersRaw === ''
      ? null
      : layersRaw.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
    const params = {}
    const query = nonEmptyString(url.searchParams.get('q') ?? url.searchParams.get('query'), 2000)
    if (query !== null) params.query = query
    if (layers !== null && layers.length > 0) params.layers = layers
    const scopeRaw = parseJsonParam(url.searchParams.get('scope'), null)
    // The operator page lists every scope by default (there is no agent cwd
    // on the bridge); an explicit `scope=default` still applies the agent
    // default policy.
    params.scope = scopeRaw !== null && scopeRaw !== '' ? scopeRaw : 'all'
    const statusRaw = url.searchParams.get('status')
    if (statusRaw !== null && statusRaw !== '') {
      if (statusRaw === 'all' || statusRaw === 'default') params.status = statusRaw
      else if (statusRaw.includes(',')) params.status = statusRaw.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
      else params.status = statusRaw
    } else {
      // The page lists all layers and statuses (including candidates) by default.
      params.status = 'all'
    }
    if (explicitSessionId !== null) params.sessionId = explicitSessionId
    const tag = nonEmptyString(url.searchParams.get('tag'), 100)
    if (tag !== null) params.tag = tag
    const kind = nonEmptyString(url.searchParams.get('kind'), 100)
    if (kind !== null) params.kind = kind
    const limit = parseIntParam(url.searchParams.get('limit'), { min: 1, max: 100, fallback: 20 })
    params.limit = limit
    const cursor = parseIntParam(url.searchParams.get('cursor'), { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 })
    params.cursor = cursor

    let result
    try {
      result = await searchModule.search(repo, params, scopeCtx)
    } catch (error) {
      if (error !== null && typeof error === 'object' && typeof error.code === 'string') throw error
      throw httpError(500, 'search-failed', error instanceof Error ? error.message : String(error))
    }
    // Enrich the search cards with display metadata from the current store so
    // the page can render status/importance/evidence badges without N+1 `get`
    // calls. Search's own item contract stays untouched.
    const recordById = new Map()
    try {
      const current = await repo.readCurrent()
      for (const collection of ['details', 'keys', 'experiences', 'capabilities']) {
        for (const record of current.store[collection] ?? []) {
          if (record !== null && typeof record === 'object' && typeof record.id === 'string') recordById.set(record.id, record)
        }
      }
    } catch { /* enrichment is best effort */ }
    const items = (Array.isArray(result?.items) ? result.items : []).map((item) => {
      const record = recordById.get(item.id) ?? null
      return {
        ...item,
        summary: item.summary ?? item.snippet ?? '',
        createdAt: record?.createdAt ?? null,
        importance: Number.isInteger(record?.importance) ? record.importance : null,
        evidenceGrade: record?.evidenceGrade ?? null,
        profileSection: record?.profileSection ?? null,
        confidence: record?.confidence ?? null,
        level: record?.level ?? null,
        subjectKey: record?.subjectKey ?? null,
        pin: record?.pin === true,
        userAccepted: record?.userAccepted === true,
        migrationAccepted: record?.migrationAccepted === true,
        derivedFromCount: Array.isArray(record?.derivedFrom) ? record.derivedFrom.length : 0,
        validationsCount: Array.isArray(record?.validations) ? record.validations.length : null,
        verifiedAt: record?.verifiedAt ?? record?.lastValidatedAt ?? null,
        sessionId: record?.layer === 'detail' ? (record?.source?.sessionId ?? null) : null,
        sourceActor: record?.layer === 'detail' ? (record?.source?.actor ?? null) : null,
      }
    })
    return {
      ok: true,
      revision: result?.revision ?? null,
      items,
      total: result?.total ?? items.length,
      nextCursor: result?.nextCursor ?? null,
      indexRebuilt: result?.indexRebuilt === true,
      filter: result?.filter ?? null,
    }
  }

  async function handleGet({ repo, runtime, url }) {
    const expandModule = await importRetrievalExpand()
    if (expandModule === null || typeof expandModule.getMemory !== 'function') {
      throw httpError(503, 'retrieval-unavailable', 'retrieval expand module is unavailable')
    }
    const id = nonEmptyString(url.searchParams.get('id'), 200)
    if (id === null) throw httpError(400, 'missing-id', 'id is required')
    const expanded = await expandModule.getMemory(repo, id)
    if (expanded === null || expanded === undefined || expanded.found !== true) {
      throw httpError(404, 'not-found', `no memory object ${id}`)
    }
    const sessionId = await resolveSessionId(runtime, url)
    const pin = annotatePin(runtime, sessionId, expanded.revision)
    return { ok: true, found: true, ...expanded, pinnedRevision: pin.pinnedRevision, newerThanPin: pin.newerThanPin }
  }

  async function handleDreams({ config, repo, runtime, url }) {
    const nowMs = Number(now())
    const coord = repo.coordination
    const limit = parseIntParam(url.searchParams.get('limit'), { min: 1, max: 200, fallback: 50 })
    let jobs = []
    try { jobs = coord.listJobs({ limit }) } catch { jobs = [] }
    const pending = await loadPendingReviews(config.root)
    const pendingSummaries = pending.map(summarizeReview)
    let lastCycle = null
    let today = 0
    let usageToday = null
    try { lastCycle = coord.lastCycle() } catch { lastCycle = null }
    try { today = coord.countCyclesSince(startOfLocalDay(nowMs)) } catch { today = 0 }
    try { usageToday = coord.usageSince(startOfLocalDay(nowMs)) } catch { usageToday = null }
    let currentRevision = null
    try { currentRevision = await repo.currentRevision() } catch { currentRevision = null }
    let lock = null
    const queue = await importQueue()
    if (queue !== null && typeof queue.inspectDreamLock === 'function') {
      try { lock = await queue.inspectDreamLock(config.root, { now: nowMs }) } catch { lock = null }
    }
    return {
      ok: true,
      jobs,
      pendingReviews: pendingSummaries.map((item) => ({
        ...item,
        stale: currentRevision !== null && item.baseRevision !== null && item.baseRevision !== undefined &&
          Number(item.baseRevision) !== Number(currentRevision),
      })),
      currentRevision,
      cycles: { today, last: lastCycle, usageToday },
      lock,
    }
  }

  async function handleReview({ config, repo, url }) {
    const id = nonEmptyString(url.searchParams.get('id'), 200)
    if (id === null) throw httpError(400, 'missing-id', 'id is required')
    const queue = await importQueue()
    if (queue === null || typeof queue.readDreamArtifacts !== 'function') {
      throw httpError(503, 'dream-queue-unavailable', 'dream queue module is unavailable')
    }
    const artifact = await queue.readDreamArtifacts(config.root, id)
    if (artifact === null || artifact === undefined) throw httpError(404, 'not-found', `no dream ${id}`)
    const review = artifact.review ?? null
    const reviewBase = review?.baseRevision ?? artifact.patch?.baseRevision ?? null
    let currentRevision = null
    try { if (repo !== undefined && repo !== null && typeof repo.currentRevision === 'function') currentRevision = await repo.currentRevision() } catch { currentRevision = null }
    const pendingOpIndexes = Array.isArray(review?.pendingOpIndexes)
      ? review.pendingOpIndexes
      : ((Array.isArray(review?.ops) ? review.ops : []).filter((op) => op?.decision === 'review').map((op) => op.index))
    const stale = (review?.status === 'pending' || review?.status === 'partial') &&
      reviewBase !== null && reviewBase !== undefined &&
      currentRevision !== null && Number(reviewBase) !== Number(currentRevision)
    // E4: tell the page which pending ops an explicit accept would actually
    // apply. Older artifacts without the field are treated as fully acceptable.
    let acceptableOpIndexes = null
    let notAcceptableOpIndexes = []
    try {
      if (queue !== null && typeof queue.pendingOpAcceptability === 'function') {
        const acceptability = queue.pendingOpAcceptability(review)
        acceptableOpIndexes = acceptability.acceptableOpIndexes
        notAcceptableOpIndexes = acceptability.notAcceptableOpIndexes
      }
    } catch { /* fall back to "all pending acceptable" */ }
    if (acceptableOpIndexes === null) acceptableOpIndexes = [...pendingOpIndexes]
    // U2: usage/model live on artifact.job / artifact.validation (the 5-field
    // dream patch never carries them). Surface them explicitly so the page and
    // `/dream review` consume the same production-shape values.
    const meta = reviewMetaOf(artifact)
    let diff = null
    try { diff = await loadReviewDiff(artifact, repo) } catch { diff = null }
    return {
      ok: true,
      id,
      artifact,
      currentRevision,
      stale,
      pendingOpIndexes,
      acceptableOpIndexes,
      notAcceptableOpIndexes,
      usage: meta.usage,
      model: meta.model,
      provider: meta.provider,
      reasoningEffort: meta.reasoningEffort,
      diff,
    }
  }

  async function buildCatalog(url) {
    const llm = getService('llm')
    if (llm === undefined || llm === null || typeof llm.listModels !== 'function') {
      return { ok: false, code: 'llm-unavailable', message: 'llm 服务不可用', providers: [], models: [] }
    }
    let providers = []
    try {
      providers = (typeof llm.listProviders === 'function' ? llm.listProviders() : [])
        .map((entry) => ({ id: entry.id, name: entry.name ?? entry.id }))
    } catch {
      providers = []
    }
    const provider = nonEmptyString(url.searchParams.get('provider'), 200)
    if (provider === null) return { ok: true, providers, models: [] }
    let models = []
    try {
      models = await llm.listModels(provider)
    } catch (error) {
      return { ok: false, code: 'catalog-failed', message: `catalog-failed: ${error instanceof Error ? error.message : String(error)}`, providers }
    }
    const rows = []
    for (const model of models ?? []) {
      let efforts = []
      let defaultEffort = null
      try {
        if (typeof llm.resolveModelInfo === 'function') {
          const info = await llm.resolveModelInfo(provider, model.id)
          const reasoning = info?.reasoning
          if (reasoning !== undefined && Array.isArray(reasoning.efforts)) {
            efforts = reasoning.efforts.map((effort) => ({ id: effort.id, name: effort.name ?? effort.id }))
          }
          defaultEffort = reasoning?.defaultEffort ?? null
        }
      } catch { /* a model whose metadata cannot be read still appears */ }
      rows.push({ id: model.id, name: model.name ?? model.id, efforts, defaultEffort })
    }
    rows.sort((a, b) => String(a.id).localeCompare(String(b.id)))
    return { ok: true, providers, provider, models: rows }
  }

  async function handleSettings({ config, url }) {
    const catalog = await buildCatalog(url)
    const result = { ok: true, config: publicConfig(config), catalog }
    if (catalog.ok !== true) {
      result.errors = [{ code: catalog.code ?? 'catalog-failed', message: catalog.message ?? 'model catalog unavailable' }]
    }
    return result
  }

  async function fallbackDoctor({ config, repo, sessionId = null }) {
    const report = { ok: true, revision: null, sessionId, checks: {}, errors: [] }
    let current
    try {
      current = await repo.readCurrent()
      report.revision = current.revision
    } catch (error) {
      report.ok = false
      report.errors.push({ code: error?.code ?? 'read-failed', message: scrubMessage(error?.message ?? error) })
      return report
    }
    // Invariants on the current store.
    try {
      const invariants = await import('../schema/invariants.js')
      const result = invariants.validateStore(current.store, { config })
      report.checks.invariants = { ok: result.ok === true, errors: scrubValue(result.errors ?? []) }
      if (result.ok !== true) report.ok = false
    } catch (error) {
      report.checks.invariants = { ok: false, errors: [{ code: 'unavailable', message: scrubMessage(error?.message ?? error) }] }
      report.ok = false
    }
    // Search index verification.
    try {
      const searchModule = await importRetrievalSearch()
      if (searchModule !== null && typeof searchModule.verifyIndex === 'function') {
        const verify = await searchModule.verifyIndex({ root: config.root, revision: current.revision, store: current.store })
        report.checks.index = { ok: verify.ok === true, errors: scrubValue(verify.errors ?? []) }
        if (verify.ok !== true) report.ok = false
      } else {
        report.checks.index = { ok: false, errors: [{ code: 'unavailable', message: 'verifyIndex unavailable' }] }
      }
    } catch (error) {
      report.checks.index = { ok: false, errors: [{ code: 'index-verify-failed', message: scrubMessage(error?.message ?? error) }] }
      report.ok = false
    }
    // v2 dirty-after-cutover.
    try {
      const migration = await importMigration()
      if (migration !== null && typeof migration.checkV2Dirty === 'function') {
        const dirty = await migration.checkV2Dirty({ memoryDir: config.memoryDir, root: config.root, config, now: Number(now()) })
        report.checks.v2Dirty = scrubValue(dirty)
        if (dirty?.dirty === true) report.ok = false
      }
    } catch (error) {
      report.checks.v2Dirty = { unavailable: true, message: scrubMessage(error?.message ?? error) }
    }
    // Coordinator / lock / catchup diagnostics.
    try {
      const queue = await importQueue()
      if (queue !== null && typeof queue.inspectDreamLock === 'function') {
        report.checks.lock = await queue.inspectDreamLock(config.root, { now: Number(now()) })
      }
      if (queue !== null && typeof queue.listPendingReviews === 'function') {
        const pending = await queue.listPendingReviews(config.root)
        report.checks.pendingReviews = Array.isArray(pending) ? pending.length : 0
      }
    } catch (error) {
      report.checks.dream = { unavailable: true, message: scrubMessage(error?.message ?? error) }
    }
    try {
      report.checks.coordinator = {
        ok: true,
        revision: current.revision,
        generation: current.generation,
        activeJobs: repo.coordination.activeJobCount(),
        activeLeases: repo.coordination.activeLeases({ now: Number(now()) }).length,
      }
    } catch (error) {
      report.checks.coordinator = { ok: false, message: scrubMessage(error?.message ?? error) }
      report.ok = false
    }
    return report
  }

  async function handleDoctor({ config, repo, runtime, url }) {
    const sessionId = await resolveSessionId(runtime, url)
    if (runtime !== null && runtime !== undefined && typeof runtime.doctor === 'function') {
      const report = await runtime.doctor()
      const withSession = report !== null && typeof report === 'object'
        ? { ...report, ...(report.sessionId === undefined && sessionId !== null ? { sessionId } : {}) }
        : report
      return { ok: true, report: withSession }
    }
    const report = await fallbackDoctor({ config, repo, sessionId })
    return { ok: true, report }
  }

  // ----------------------------------------------------------------- actions

  async function actionRemember({ repo, runtime, body }) {
    const sessionId = nonEmptyString(body?.sessionId, 200)
    const scopeCtx = rememberScopeCtxFrom(runtime, { sessionId, body })
    const input = {
      content: body?.content,
      quote: body?.quote,
      kind: body?.kind ?? body?.category,
      scope: body?.scope,
      scopeCtx,
      tags: body?.tags,
      files: body?.files,
      title: body?.title,
      sessionId,
    }
    // U1: the real runtime owns the single shared direct-write implementation
    // (also used by `/remember`). Fake runtimes in tests fall back to the same
    // shared writer so both paths scrub/fill scope identically.
    if (typeof runtime?.rememberDirect === 'function') {
      return await runtime.rememberDirect(input)
    }
    const result = await writeRememberEntry({
      repo,
      input,
      now: Number(now()),
      reason: 'ui:remember',
      createdBy: 'operator',
    })
    // L1 is not injected, so the snapshot text is unchanged; still let the
    // runtime recompute its latest revision cache when it exposes that hook.
    try { if (typeof runtime?.refreshSnapshot === 'function') await runtime.refreshSnapshot() } catch { /* best effort */ }
    return result
  }

  async function actionDreamRun({ runtime, body }) {
    const stages = validateStages(body?.stages)
    if (typeof runtime?.runCycle !== 'function') {
      throw httpError(503, 'dream-unavailable', 'dream runner is unavailable')
    }
    const result = await runtime.runCycle({ trigger: 'manual', stages })
    if (result === null || result === undefined) throw httpError(500, 'dream-no-result', 'dream cycle returned no result')
    // A failed cycle is still a 200 JSON result ({ok:false, status, error,
    // stages:[{error, errors}]}); surface the failing stage and its error codes
    // in `message`/`errors` so the page shows why dream.run failed instead of a
    // generic "dream.run failed".
    if (result.ok === false) {
      const failedStage = Array.isArray(result.stages)
        ? (result.stages.find((stage) => stage?.status === 'failed') ?? result.stages[0] ?? null)
        : null
      const raw = Array.isArray(failedStage?.errors) ? failedStage.errors : (Array.isArray(result.errors) ? result.errors : [])
      const errors = raw.map((item) => (item !== null && typeof item === 'object'
        ? { code: item.code ?? 'error', message: item.message ?? item.code ?? '' }
        : { code: String(item), message: String(item) }))
      const codes = [...new Set(errors.map((item) => item.code).filter(Boolean))]
      const where = failedStage?.stage ? ` ${failedStage.stage}` : ''
      return {
        ...result,
        code: result.code ?? result.error ?? 'dream-failed',
        message: `dream${where} failed: ${result.error ?? 'error'}${codes.length > 0 ? ' (' + codes.join(', ') + ')' : ''}`,
        ...(errors.length > 0 ? { errors } : {}),
      }
    }
    return result
  }

  /**
   * Turn raw proposal lifecycle failures (`{ok:false,status,errors:[code]}`)
   * into an actionable `code` + `message`; the page shows `message` plus the
   * error details. Successful results pass through untouched.
   */
  function enrichReviewFailure(result, action) {
    if (result === null || result === undefined || result.ok !== false) return result
    const raw = Array.isArray(result.errors) ? result.errors : []
    const codes = raw.map((item) => (item !== null && typeof item === 'object'
      ? (item.code ?? item.message ?? '')
      : String(item))).filter(Boolean)
    const status = result.status ?? 'error'
    let message
    if (status === 'stale') {
      message = `复核已过期：提案基于修订 ${result.expectedBaseRevision ?? '?'}，当前已是修订 ${result.currentRevision ?? '?'}；接受会基于已变化的记忆库被拒绝。请刷新后重新运行梦境，或拒绝这条提案`
    } else if (codes.some((code) => code.startsWith('op-index-not-pending'))) {
      message = '所选操作中有已经自动应用/已处理/不在待复核集合里的条目；请只选择「待人工确认」的条目，或点「全部接受」'
    } else if (status === 'missing' || codes.includes('review-not-found')) {
      message = '找不到这条复核提案（可能已被清理）'
    } else if (codes.includes('review-not-pending')) {
      message = '这条复核提案已经处理过，无需再次操作'
    } else if (codes.includes('no-pending-ops')) {
      message = '这条复核现在没有待确认的操作'
    } else if (codes.includes('insufficient-evidence')) {
      message = '证据不足，不可激活：所选操作在用户确认下仍然无法应用（证据门槛未满足）。请「拒绝并关闭」这条复核，等有新的 primary 证据后再运行梦境；接受按钮不应用于此类条目'
    } else if (codes.includes('unacceptable-op-indexes')) {
      message = '所选操作不可接受：这条复核里的待确认条目无法通过用户确认应用（例如只是标记复核，或结构性证据不足）。请「拒绝并关闭」这条复核'
    } else {
      message = `复核${action === 'accept' ? '接受' : '拒绝'}失败：${codes[0] ?? status}`
    }
    return { ...result, code: result.code ?? codes[0] ?? status, message, ...(raw.length > 0 ? { errors: raw } : {}) }
  }

  async function actionReviewAccept({ repo, runtime, body }) {
    const id = requireString(body, 'id', { max: 200 })
    let opIndexes = null
    if (body?.opIndexes !== undefined && body?.opIndexes !== null) {
      if (!Array.isArray(body.opIndexes)) throw httpError(400, 'invalid-input', 'opIndexes must be an array of non-negative integers')
      opIndexes = body.opIndexes.map((item) => Number(item))
      if (opIndexes.some((item) => !Number.isInteger(item) || item < 0)) {
        throw httpError(400, 'invalid-input', 'opIndexes must be an array of non-negative integers')
      }
      if (opIndexes.length === 0) opIndexes = null
    }
    let result
    if (typeof runtime?.acceptProposal === 'function') {
      result = await runtime.acceptProposal({ dreamId: id, opIndexes })
    } else {
      const runner = await importRunner()
      if (runner === null || typeof runner.acceptProposal !== 'function') throw httpError(503, 'dream-runner-unavailable', 'dream runner is unavailable')
      result = await runner.acceptProposal({ repo, dreamId: id, opIndexes })
    }
    if (result === null || result === undefined) throw httpError(500, 'dream-no-result', 'acceptProposal returned no result')
    return enrichReviewFailure({ ...result, ...(result.id === undefined ? { id } : {}) }, 'accept')
  }

  async function actionReviewReject({ repo, runtime, body }) {
    const id = requireString(body, 'id', { max: 200 })
    const reason = typeof body?.reason === 'string' ? stripPrivateSpans(body.reason).text.trim().slice(0, 2000) : ''
    let result
    if (typeof runtime?.rejectProposal === 'function') {
      result = await runtime.rejectProposal({ dreamId: id, reason })
    } else {
      const runner = await importRunner()
      if (runner === null || typeof runner.rejectProposal !== 'function') throw httpError(503, 'dream-runner-unavailable', 'dream runner is unavailable')
      result = await runner.rejectProposal({ repo, dreamId: id, reason })
    }
    if (result === null || result === undefined) throw httpError(500, 'dream-no-result', 'rejectProposal returned no result')
    return enrichReviewFailure({ ...result, ...(result.id === undefined ? { id } : {}) }, 'reject')
  }

  async function actionFeedback({ repo, runtime, body }) {
    const objectId = requireString(body, 'objectId', { max: 200 })
    const result = typeof body?.result === 'string' ? body.result.trim().toLowerCase() : ''
    if (!FEEDBACK_RESULTS.includes(result)) {
      throw httpError(400, 'invalid-result', `result must be one of ${FEEDBACK_RESULTS.join(' | ')}`)
    }
    const note = typeof body?.note === 'string' ? stripPrivateSpans(body.note).text.slice(0, 2000) : ''
    const sessionId = nonEmptyString(body?.sessionId, 200)
    let outcome
    if (typeof runtime?.feedback === 'function') {
      outcome = await runtime.feedback({ objectId, result, note, sessionId })
    } else {
      const lifecycle = await importLifecycle()
      if (lifecycle === null || typeof lifecycle.feedback !== 'function') throw httpError(503, 'lifecycle-unavailable', 'lifecycle module is unavailable')
      outcome = await lifecycle.feedback(repo, { objectId, result, note, sessionId })
    }
    if (outcome === null || outcome === undefined) throw httpError(500, 'feedback-no-result', 'feedback returned no result')
    return { ok: true, ...outcome }
  }

  async function actionForget({ repo, runtime, body }) {
    const objectId = requireString(body, 'objectId', { max: 200 })
    const modeRaw = typeof body?.mode === 'string' && body.mode.trim().length > 0 ? body.mode.trim().toLowerCase() : 'suppress'
    if (modeRaw !== 'archive' && modeRaw !== 'suppress') {
      throw httpError(400, 'invalid-mode', 'mode must be "suppress" (default) or "archive" (explicit preserve)')
    }
    const reason = typeof body?.reason === 'string' ? stripPrivateSpans(body.reason).text.trim().slice(0, 2000) : ''
    let outcome
    if (typeof runtime?.forget === 'function') {
      outcome = await runtime.forget({ objectId, mode: modeRaw, reason })
    } else {
      const lifecycle = await importLifecycle()
      if (lifecycle === null || typeof lifecycle.forgetObject !== 'function') throw httpError(503, 'lifecycle-unavailable', 'lifecycle module is unavailable')
      outcome = await lifecycle.forgetObject(repo, { objectId, mode: modeRaw, reason })
    }
    if (outcome === null || outcome === undefined) throw httpError(500, 'forget-no-result', 'forget returned no result')
    return { ok: true, ...outcome }
  }

  async function actionPurge({ repo, runtime, body }) {
    if (body?.confirm !== true) {
      throw httpError(400, 'confirm-required', 'privacy purge is irreversible and requires confirm: true; this deletes the content from all layers, index, dream artifacts and backups (not DSH session logs)')
    }
    const objectId = nonEmptyString(body?.objectId, 200)
    const text = nonEmptyString(body?.text, 20000)
    if (objectId === null && text === null) {
      throw httpError(400, 'invalid-input', 'purge needs objectId or text')
    }
    const payload = { confirm: true }
    if (objectId !== null) payload.objectId = objectId
    if (text !== null) payload.text = text
    let outcome
    if (typeof runtime?.purge === 'function') {
      outcome = await runtime.purge(payload)
    } else {
      const lifecycle = await importLifecycle()
      if (lifecycle === null) throw httpError(503, 'lifecycle-unavailable', 'lifecycle module is unavailable')
      if (typeof lifecycle.purgeObject !== 'function') throw httpError(503, 'lifecycle-unavailable', 'lifecycle.purgeObject is unavailable')
      outcome = await lifecycle.purgeObject(repo, payload)
    }
    if (outcome === null || outcome === undefined) throw httpError(500, 'purge-no-result', 'purge returned no result')
    return { ok: true, ...outcome }
  }

  async function actionRefresh({ config, repo, runtime, body, url }) {
    let sessionId = nonEmptyString(body?.sessionId, 200) ?? nonEmptyString(url.searchParams.get('sessionId'), 200)
    if (sessionId === null && typeof runtime?.currentSessionId === 'function') {
      try {
        const current = await runtime.currentSessionId()
        const value = typeof current === 'string' ? current : (current?.sessionId ?? current?.id ?? null)
        sessionId = nonEmptyString(value, 200)
      } catch { /* optional */ }
    }
    if (sessionId === null) throw httpError(400, 'session-required', 'sessionId is required to refresh a session pin')
    // R1: resolve the scope (body cwd/workspace/sessionId, or the session's
    // stored context) BEFORE refreshing, and pass it through to refreshSession.
    const scopeCtx = scopeCtxFrom(runtime, { sessionId, query: url.searchParams, body })
    let result = null
    if (typeof runtime?.refreshSession === 'function') {
      result = await runtime.refreshSession(sessionId, scopeCtx)
    } else {
      const revision = await repo.currentRevision()
      const pins = runtime?.pins
      if (pins !== undefined && pins !== null && typeof pins.refresh === 'function') pins.refresh(sessionId, revision)
      else if (pins !== undefined && pins !== null && typeof pins.pin === 'function') pins.pin(sessionId, revision)
      result = { revision }
    }
    const revision = Number.isFinite(Number(result?.revision)) ? Number(result.revision) : await repo.currentRevision()
    const pinnedRevision = pinInfo(runtime, sessionId) ?? revision
    const snapshot = await computeInjection({ runtime, repo, config, sessionId, scopeCtx })
    return {
      ok: true,
      sessionId,
      revision,
      pinnedRevision,
      ...(result !== null && typeof result === 'object' ? result : {}),
      snapshot,
    }
  }

  async function actionSettingsSave({ runtime, body }) {
    const field = typeof body?.field === 'string' ? body.field.trim() : ''
    if (field.length === 0) throw httpError(400, 'unknown-field', 'field is required')
    if (!(field in ALLOWED_SETTINGS)) {
      throw httpError(400, 'unknown-field', `setting "${field}" is not writable through the page`)
    }
    if (!('value' in (body ?? {}))) throw httpError(400, 'invalid-value', 'value is required')
    const value = validateSettingValue(field, body.value)
    const settings = getService('settings')
    if (settings === undefined || settings === null || typeof settings.mutate !== 'function') {
      throw httpError(503, 'settings-unavailable', 'the settings service is unavailable; edit cordis.patch.yml instead')
    }
    try {
      await settings.mutate(name, [{ op: 'set', path: [field], value }])
    } catch (error) {
      throw httpError(500, 'settings-write-refused', `config write refused: ${error instanceof Error ? error.message : String(error)}`)
    }
    // Keep the running normalised config in sync even if the host does not
    // re-apply the plugin after settings.mutate (all runtime closures share the
    // same config object).
    try { if (typeof runtime?.applyConfigField === 'function') runtime.applyConfigField(field, value) } catch { /* best effort */ }
    let fresh = null
    try {
      const rawConfig = typeof getConfig === 'function' ? await getConfig() : getConfig
      fresh = ensureConfig(rawConfig ?? {})
    } catch { fresh = null }
    return { ok: true, field, value, config: fresh !== null ? publicConfig(fresh) : null }
  }

  async function actionRollback({ repo, runtime, body }) {
    const dreamId = nonEmptyString(body?.dreamId, 200)
    if (dreamId !== null) {
      let result
      if (typeof runtime?.rollbackDream === 'function') {
        result = await runtime.rollbackDream({ dreamId })
      } else {
        const runner = await importRunner()
        if (runner === null || typeof runner.rollbackDream !== 'function') throw httpError(503, 'dream-runner-unavailable', 'dream runner is unavailable')
        result = await runner.rollbackDream({ repo, dreamId, now: Number(now()) })
      }
      if (result === null || result === undefined) throw httpError(500, 'rollback-no-result', 'rollbackDream returned no result')
      return { ...result, dreamId }
    }
    if (body?.revision !== undefined && body?.revision !== null && body?.revision !== '') {
      const revision = Number(body.revision)
      if (!Number.isInteger(revision) || revision < 0) throw httpError(400, 'invalid-input', 'revision must be a non-negative integer')
      const reason = typeof body?.reason === 'string' ? stripPrivateSpans(body.reason).text.trim().slice(0, 2000) : ''
      if (typeof runtime?.rollbackRevision === 'function') {
        const result = await runtime.rollbackRevision(revision)
        return {
          ok: result?.ok !== false,
          ...(result !== null && typeof result === 'object' ? result : {}),
          revertedTo: revision,
          changed: result?.changed !== false,
          noop: result?.noop === true,
        }
      }
      const result = await repo.rollback(revision, { reason: reason.length > 0 ? reason : `ui rollback to revision ${revision}`, createdBy: 'operator' })
      return {
        ok: true,
        revision: result.revision,
        changed: result.changed !== false,
        noop: result.noop === true,
        revertedTo: revision,
      }
    }
    throw httpError(400, 'invalid-input', 'rollback needs dreamId or revision')
  }

  async function actionMigrationRun({ config, repo, runtime, body }) {
    if (body?.confirm !== true) {
      throw httpError(400, 'confirm-required', 'v2 → v3 migration requires confirm: true after stopping all DSH instances')
    }
    const migration = await importMigration()
    if (migration === null) throw httpError(503, 'migration-unavailable', 'migration module is unavailable')
    const reimport = body?.reimport === true

    // Reimport: v2 files were written after cutover (v2-dirty-after-cutover).
    // Only allowed when checkV2Dirty reports dirty; appends the delta to the
    // existing v3 store (never replaces it), still with an automatic backup.
    if (reimport) {
      let dirtyInfo = null
      if (typeof migration.checkV2Dirty === 'function') {
        dirtyInfo = await migration.checkV2Dirty({ memoryDir: config.memoryDir, root: config.root, config, now: Number(now()) })
      }
      if (dirtyInfo === null || dirtyInfo === undefined || dirtyInfo.dirty !== true) {
        throw httpError(409, 'v2-not-dirty', 'the v2 store has no changes since migration; nothing to reimport')
      }
      let outcome
      if (typeof runtime?.migrateV2 === 'function') {
        outcome = await runtime.migrateV2({ reimport: true })
      } else if (typeof migration.migrateV2Store === 'function') {
        outcome = await migration.migrateV2Store({ memoryDir: config.memoryDir, root: config.root, config, now: Number(now()), reimport: true })
      } else {
        throw httpError(503, 'migration-unavailable', 'migration.migrateV2Store is unavailable')
      }
      if (outcome === null || outcome === undefined) throw httpError(500, 'migration-no-result', 'migration returned no result')
      return { ok: true, reimport: true, dirty: scrubValue(dirtyInfo), ...outcome }
    }

    // Normal migration: only on an empty v3 store with v2 data present.
    const current = await repo.readCurrent()
    const store = current.store
    const nonEmpty = (store.details?.length ?? 0) + (store.keys?.length ?? 0) + (store.experiences?.length ?? 0) + (store.capabilities?.length ?? 0) > 0
    if (current.revision > 0 && nonEmpty) {
      throw httpError(409, 'v3-not-empty', 'the v3 store already has committed data; migration only runs on an empty v3 store')
    }
    if (typeof migration.isV2StorePresent === 'function') {
      let present = false
      try { present = await migration.isV2StorePresent(config.memoryDir) } catch { present = false }
      if (present !== true) throw httpError(400, 'v2-not-found', `no v2 memory store found at ${config.memoryDir}`)
    }
    let outcome
    if (typeof runtime?.migrateV2 === 'function') {
      outcome = await runtime.migrateV2()
    } else if (typeof migration.migrateV2Store === 'function') {
      outcome = await migration.migrateV2Store({ memoryDir: config.memoryDir, root: config.root, config, now: Number(now()) })
    } else {
      throw httpError(503, 'migration-unavailable', 'migration.migrateV2Store is unavailable')
    }
    if (outcome === null || outcome === undefined) throw httpError(500, 'migration-no-result', 'migration returned no result')
    return { ok: true, ...outcome }
  }

  // ------------------------------------------------------------ export / import

  /**
   * Parse a v3 or v2 export bundle. Throws 400 invalid-input when `text` is
   * missing and 400 invalid-export when neither format validates (including a
   * tampered checksum). Never writes.
   */
  async function parseTransferInput({ text }) {
    if (text === undefined || text === null || text === '') {
      throw httpError(400, 'invalid-input', 'text is required (bundle JSON string or bundle object)')
    }
    const transfer = await importTransfer()
    if (transfer === null) throw httpError(503, 'transfer-unavailable', 'transfer module is unavailable')
    let v3 = null
    try {
      v3 = typeof transfer.parseExportBundle === 'function' ? transfer.parseExportBundle(text) : null
    } catch { v3 = null }
    if (v3 !== null && v3.ok === true) {
      return { transfer, version: 3, format: v3.format ?? 2, bundle: v3.bundle }
    }
    let v2 = null
    try {
      v2 = typeof transfer.parseV2ExportBundle === 'function' ? transfer.parseV2ExportBundle(text) : null
    } catch { v2 = null }
    if (v2 !== null && v2.ok === true) {
      return { transfer, version: 2, format: v2.format ?? 1, bundle: v2.bundle }
    }
    const errors = [
      ...(Array.isArray(v3?.errors) ? v3.errors : []),
      ...(Array.isArray(v2?.errors) ? v2.errors : []),
    ]
    const primary = (v3 !== null && v3.ok === false && typeof v3.code === 'string' && v3.code !== 'wrong-format' && v3.code !== 'unparsable' && v3.code !== 'malformed')
      ? v3
      : (v2 !== null && v2.ok === false && typeof v2.code === 'string' && v2.code !== 'wrong-format' && v2.code !== 'unparsable' && v2.code !== 'malformed'
        ? v2
        : (v3 ?? v2))
    const message = scrubMessage(primary?.message ?? 'not a valid dsh-structured-memory export bundle')
    throw httpError(400, 'invalid-export', message, { errors: scrubValue(errors.slice(0, 20)) })
  }

  async function actionExport({ repo, body }) {
    const transfer = await importTransfer()
    if (transfer === null || typeof transfer.exportBundle !== 'function') {
      throw httpError(503, 'transfer-unavailable', 'transfer module is unavailable')
    }
    const includeInactive = body?.includeInactive !== false
    const nowMs = Number(now())
    let bundle
    try {
      bundle = await transfer.exportBundle(repo, { includeInactive, now: nowMs, pluginVersion: '3.0.0' })
    } catch (error) {
      throw httpError(500, 'export-failed', error instanceof Error ? error.message : String(error))
    }
    const ts = new Date(nowMs).toISOString().replace(/[:.]/g, '-')
    return {
      ok: true,
      format: bundle?.format ?? 2,
      filename: `dsh-structured-memory-v3-export-${ts}.json`,
      bundle,
      checksum: bundle?.checksum ?? null,
      revision: bundle?.revision ?? null,
      size: Buffer.byteLength(JSON.stringify(bundle), 'utf8'),
    }
  }

  async function actionImportPreview({ repo, body }) {
    const parsed = await parseTransferInput({ text: body?.text })
    const nowMs = Number(now())
    let preview
    if (parsed.version === 3) {
      preview = await parsed.transfer.importBundle(repo, parsed.bundle, { trust: 'untrusted', dryRun: true, now: nowMs })
    } else {
      preview = await parsed.transfer.importV2Bundle(repo, parsed.bundle, { trust: 'untrusted', dryRun: true, now: nowMs })
    }
    if (preview === null || preview === undefined) throw httpError(500, 'import-preview-no-result', 'import preview returned no result')
    if (preview.ok !== true) {
      throw httpError(400, preview.code ?? 'invalid-export', scrubMessage(preview.message ?? 'bundle cannot be imported'), { errors: scrubValue(preview.errors ?? []) })
    }
    return { ok: true, format: parsed.format, preview }
  }

  async function actionImport({ repo, body }) {
    if (body?.confirm !== true) {
      throw httpError(400, 'confirm-required', 'importing a bundle writes candidates into the store and requires confirm: true')
    }
    const parsed = await parseTransferInput({ text: body?.text })
    const transfer = parsed.transfer
    const requested = typeof body?.trust === 'string' ? body.trust : 'untrusted'
    const trust = typeof transfer.clampImportTrust === 'function'
      ? transfer.clampImportTrust(requested)
      : (requested === 'standard' ? 'standard' : 'untrusted')
    const nowMs = Number(now())
    let result
    if (parsed.version === 3) {
      result = await transfer.importBundle(repo, parsed.bundle, { trust, dryRun: false, now: nowMs })
    } else {
      result = await transfer.importV2Bundle(repo, parsed.bundle, { trust, dryRun: false, now: nowMs })
    }
    if (result === null || result === undefined) throw httpError(500, 'import-no-result', 'import returned no result')
    if (result.ok !== true) {
      throw httpError(400, result.code ?? 'invalid-export', scrubMessage(result.message ?? 'bundle cannot be imported'), { errors: scrubValue(result.errors ?? []) })
    }
    return { ok: true, format: parsed.format, trust, ...result }
  }

  async function actionMaintenanceScan({ config, repo, runtime, body }) {
    void body
    let outcome
    if (typeof runtime?.maintenanceScan === 'function') {
      outcome = await runtime.maintenanceScan({ now: Number(now()) })
    } else if (typeof runtime?.maintenance === 'function') {
      outcome = await runtime.maintenance()
    } else {
      const lifecycle = await importLifecycle()
      if (lifecycle === null || typeof lifecycle.maintenanceScan !== 'function') {
        throw httpError(503, 'lifecycle-unavailable', 'lifecycle.maintenanceScan is unavailable')
      }
      outcome = await lifecycle.maintenanceScan(repo, { now: Number(now()), config })
    }
    if (outcome === null || outcome === undefined) throw httpError(500, 'maintenance-no-result', 'maintenance scan returned no result')
    return { ok: true, ...outcome }
  }

  // ------------------------------------------------ operator entries (B4-C2 / E3)

  /**
   * POST captures.backfill — operator backfill of compactions whose
   * capture-extract never produced primary L1 (capture_pending / checkpoint
   * fallback). Dry-run unless `confirm: true`; the bridge itself never sets the
   * flag, so a UI click can preview first.
   */
  async function actionCapturesBackfill({ runtime, body }) {
    const fn = typeof runtime?.backfillCaptures === 'function'
      ? runtime.backfillCaptures
      : (typeof runtime?.retryPendingCaptures === 'function' ? runtime.retryPendingCaptures : null)
    if (fn === null) throw httpError(503, 'backfill-unavailable', 'runtime.backfillCaptures is unavailable')
    const options = { confirm: body?.confirm === true }
    const limitRaw = body?.limit
    if (limitRaw !== undefined && limitRaw !== null) {
      const limit = Number(limitRaw)
      if (!Number.isInteger(limit) || limit <= 0) throw httpError(400, 'invalid-limit', 'limit must be a positive integer')
      options.limit = limit
    }
    const idsRaw = body?.ids !== undefined && body?.ids !== null ? body.ids : body?.id
    if (idsRaw !== undefined && idsRaw !== null && idsRaw !== '') {
      const list = Array.isArray(idsRaw) ? idsRaw : [idsRaw]
      const ids = list.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0)
      if (ids.length === 0) throw httpError(400, 'invalid-id', 'id must be a jobId or compactionId')
      options.ids = ids
    }
    if (body?.dryRun === true) options.dryRun = true
    const outcome = await fn.call(runtime, options)
    if (outcome === null || outcome === undefined || typeof outcome !== 'object') {
      throw httpError(500, 'backfill-no-result', 'backfillCaptures returned no result')
    }
    if (outcome.ok !== true) {
      throw httpError(400, outcome.code ?? 'backfill-failed', scrubMessage(outcome.error ?? outcome.message ?? 'backfill failed'))
    }
    return { ok: true, ...scrubValue(outcome) }
  }

  /**
   * POST capabilities.validate — operator-signed L4 validation (E3). This is
   * the only non-command path; it is NOT a model tool and the model can never
   * write the signed validation itself (see `checkOperatorValidation`).
   */
  async function actionCapabilityValidate({ repo, runtime, body }) {
    const capabilityId = requireString(body, 'capabilityId', { max: 200 })
    const l3Id = requireString(body, 'l3Id', { max: 200 })
    const outcome = typeof body?.outcome === 'string' ? body.outcome.trim().toLowerCase() : ''
    if (outcome !== 'success' && outcome !== 'failure') {
      throw httpError(400, 'invalid-outcome', 'outcome must be "success" or "failure"')
    }
    const note = typeof body?.note === 'string' ? stripPrivateSpans(body.note).text.slice(0, 2000) : ''
    const sessionId = nonEmptyString(body?.sessionId, 200)
    let result
    if (typeof runtime?.recordCapabilityValidation === 'function') {
      result = await runtime.recordCapabilityValidation({ capabilityId, l3Id, outcome, note, sessionId })
    } else {
      const lifecycle = await importLifecycle()
      if (lifecycle === null || typeof lifecycle.recordCapabilityValidation !== 'function') {
        throw httpError(503, 'lifecycle-unavailable', 'lifecycle.recordCapabilityValidation is unavailable')
      }
      result = await lifecycle.recordCapabilityValidation(repo, {
        capabilityId, l3Id, outcome, note, sessionId, now: Number(now()),
      })
    }
    if (result === null || result === undefined || typeof result !== 'object') {
      throw httpError(500, 'operator-validation-no-result', 'recordCapabilityValidation returned no result')
    }
    if (result.ok !== true) {
      const status = result.code === 'not-found' ? 404 : 400
      throw httpError(status, result.code ?? 'operator-validation-failed', scrubMessage(result.message ?? 'operator validation failed'), { capabilityId, l3Id })
    }
    return { ok: true, ...scrubValue(result) }
  }

  // ------------------------------------------------------------------ router

  async function routeGet(req, res, url) {
    const view = url.searchParams.get('view') ?? ''
    if (view === 'bootstrap') {
      const state = await readState()
      const token = bootstrapToken(state.config.root, { now: Number(now()) })
      sendBridgeJson(res, 200, { ok: true, token })
      return
    }
    const state = await readState()
    switch (view) {
      case 'overview':
        sendBridgeJson(res, 200, await handleOverview({ ...state, url }))
        return
      case 'list':
        sendBridgeJson(res, 200, await handleList({ ...state, url }))
        return
      case 'get':
        sendBridgeJson(res, 200, await handleGet({ ...state, url }))
        return
      case 'dreams':
        sendBridgeJson(res, 200, await handleDreams({ ...state, url }))
        return
      case 'review':
        sendBridgeJson(res, 200, await handleReview({ ...state, url }))
        return
      case 'settings':
        sendBridgeJson(res, 200, await handleSettings({ ...state, url }))
        return
      case 'doctor':
        sendBridgeJson(res, 200, await handleDoctor({ ...state, url }))
        return
      default:
        throw httpError(400, 'unknown-view', `unknown view "${view}"`)
    }
  }

  const ACTIONS = new Set([
    'remember', 'dream.run', 'review.accept', 'review.reject', 'feedback', 'forget', 'purge',
    'refresh', 'settings.save', 'rollback', 'migration.run', 'maintenance.scan',
    'export', 'import.preview', 'import',
    'captures.backfill', 'capabilities.validate',
  ])

  async function routePost(req, res, url) {
    let body
    try {
      body = await readBridgeBody(req, { allowEmpty: true })
    } catch {
      body = undefined
    }
    if (body === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw httpError(400, 'malformed-body', 'expected a JSON object body')
    }
    const state = await readState()
    const bodyAction = typeof body.action === 'string' && body.action.trim().length > 0 ? body.action.trim() : null
    const queryAction = nonEmptyString(url.searchParams.get('action') ?? url.searchParams.get('op'), 100)
    const action = bodyAction ?? queryAction ?? ''
    if (!ACTIONS.has(action)) {
      throw httpError(400, 'unknown-action', `unknown action "${action}" (allowed: ${[...ACTIONS].join(', ')})`)
    }
    switch (action) {
      case 'remember':
        sendBridgeJson(res, 200, await actionRemember({ ...state, body }))
        return
      case 'dream.run':
        sendBridgeJson(res, 200, await actionDreamRun({ ...state, body }))
        return
      case 'review.accept':
        sendBridgeJson(res, 200, await actionReviewAccept({ ...state, body }))
        return
      case 'review.reject':
        sendBridgeJson(res, 200, await actionReviewReject({ ...state, body }))
        return
      case 'feedback':
        sendBridgeJson(res, 200, await actionFeedback({ ...state, body }))
        return
      case 'forget':
        sendBridgeJson(res, 200, await actionForget({ ...state, body }))
        return
      case 'purge':
        sendBridgeJson(res, 200, await actionPurge({ ...state, body }))
        return
      case 'refresh':
        sendBridgeJson(res, 200, await actionRefresh({ ...state, body, url }))
        return
      case 'settings.save':
        sendBridgeJson(res, 200, await actionSettingsSave({ ...state, body }))
        return
      case 'rollback':
        sendBridgeJson(res, 200, await actionRollback({ ...state, body }))
        return
      case 'migration.run':
        sendBridgeJson(res, 200, await actionMigrationRun({ ...state, body }))
        return
      case 'maintenance.scan':
        sendBridgeJson(res, 200, await actionMaintenanceScan({ ...state, body }))
        return
      case 'export':
        sendBridgeJson(res, 200, await actionExport({ ...state, body }))
        return
      case 'import.preview':
        sendBridgeJson(res, 200, await actionImportPreview({ ...state, body }))
        return
      case 'import':
        sendBridgeJson(res, 200, await actionImport({ ...state, body }))
        return
      case 'captures.backfill':
        sendBridgeJson(res, 200, await actionCapturesBackfill({ ...state, body }))
        return
      case 'capabilities.validate':
        sendBridgeJson(res, 200, await actionCapabilityValidate({ ...state, body }))
        return
      default:
        throw httpError(400, 'unknown-action', `unknown action "${action}"`)
    }
  }

  const handler = async (req, res) => {
    try {
      const config = ensureConfig((typeof getConfig === 'function' ? await getConfig() : getConfig) ?? {})
      const token = bootstrapToken(config.root, { now: Number(now()) })
      const auth = checkBridgeAuth(req, { token, now: Number(now()) })
      if (auth.ok !== true) {
        sendBridgeJson(res, auth.status, { ok: false, code: auth.code, message: auth.message })
        return
      }
      const url = new URL(req?.url ?? '/', 'http://127.0.0.1')
      const method = String(req?.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        // Bootstrap only needs the token file + config; it must work before the
        // store is ready (the page needs the token to call any other view).
        if (url.searchParams.get('view') === 'bootstrap') {
          sendBridgeJson(res, 200, { ok: true, token })
          return
        }
        await routeGet(req, res, url)
        return
      }
      if (method === 'POST') {
        await routePost(req, res, url)
        return
      }
      sendBridgeJson(res, 405, { ok: false, code: 'method-not-allowed', message: `method not allowed: ${method}` })
    } catch (error) {
      sendBridgeError(res, error)
    }
  }

  return handler
}

// ---------------------------------------------------------------------------
// installBridge — Cordis registration
// ---------------------------------------------------------------------------

/**
 * Register the v3 bridge on the host web server.
 *
 * @param {object} options
 * @param {object} options.ctx plugin context (`ctx.inject(['webServer'], ...)`)
 * @param {() => Promise<object>|object} options.getRepo
 * @param {() => Promise<object>|object} options.getConfig
 * @param {() => Promise<object>|object} options.getRuntime
 * @param {string} [options.name] plugin name used for settings.mutate
 * @param {() => number} [options.now]
 * @returns {{dispose: () => void}}
 */
export function installBridge({ ctx, getRepo, getConfig, getRuntime, name = 'dsh-structured-memory', now = () => Date.now() } = {}) {
  let disposed = false
  let disposeRoute = null
  if (ctx === undefined || ctx === null || typeof ctx.inject !== 'function') {
    return { dispose() { disposed = true } }
  }
  try {
    ctx.inject(['webServer'], (webCtx) => {
      if (disposed) return
      const handler = createBridgeHandler({ getRepo, getConfig, getRuntime, webCtx, name, now })
      const owned = webCtx.effect(() => webCtx.webServer.register({
        kind: 'exact',
        path: STORE_BRIDGE_PATH,
        handler,
      }))
      if (typeof owned === 'function') disposeRoute = owned
      else if (owned !== null && owned !== undefined && typeof owned.dispose === 'function') disposeRoute = () => owned.dispose()
    })
  } catch { /* host without webServer: bridge simply not mounted */ }
  return {
    dispose() {
      if (disposed) return
      disposed = true
      try { if (typeof disposeRoute === 'function') disposeRoute() } catch { /* ignore */ }
      disposeRoute = null
    },
  }
}

export default installBridge
