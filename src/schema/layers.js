/**
 * v3 four-layer memory schema: constants, record factories, status machines and
 * per-record validation.
 *
 * Layers (code values are stable):
 *   detail     L1 详细情报   d_   details.jsonl      (append-only evidence)
 *   key        L2 关键信息   k_   keys.json
 *   experience L3 持续经验   e_   experiences.json
 *   capability L4 泛化能力   c_   capabilities.json
 *
 * The pure validation functions in this module never touch the filesystem, so
 * the same code validates live commits, imports, migration output and dream
 * proposals.
 */

import { randomBytes } from 'node:crypto'
import { sha256Hex, hasPrivateMarker, hashNormalizedText, normalizeMemoryText } from './privacy.js'
import { nowIso, toMillis } from '../util.js'

export const SCHEMA_VERSION = 3

export const LAYERS = ['detail', 'key', 'experience', 'capability']
export const UPPER_LAYERS = ['key', 'experience', 'capability']

export const LAYER_META = Object.freeze({
  detail: {
    layer: 'detail', chinese: '详细情报', collection: 'details', file: 'details.jsonl', prefix: 'd_',
    statuses: ['recorded', 'corrected'],
  },
  key: {
    layer: 'key', chinese: '关键信息', collection: 'keys', file: 'keys.json', prefix: 'k_',
    statuses: ['candidate', 'active', 'contested', 'superseded', 'expired', 'rejected', 'archived'],
  },
  experience: {
    layer: 'experience', chinese: '持续经验', collection: 'experiences', file: 'experiences.json', prefix: 'e_',
    statuses: ['candidate', 'active', 'contested', 'superseded', 'expired', 'rejected', 'archived'],
  },
  capability: {
    layer: 'capability', chinese: '泛化能力', collection: 'capabilities', file: 'capabilities.json', prefix: 'c_',
    statuses: ['candidate', 'active', 'contested', 'superseded', 'expired', 'rejected', 'archived'],
  },
})

export const COLLECTIONS = Object.freeze({
  detail: 'details',
  key: 'keys',
  experience: 'experiences',
  capability: 'capabilities',
})

export const DETAIL_KINDS = [
  'observation', 'decision', 'constraint', 'failure', 'outcome', 'correction', 'artifact', 'operator-note', 'checkpoint',
]
export const KEY_KINDS = ['fact', 'preference', 'decision', 'constraint', 'state', 'profile']
export const PROFILE_SECTIONS = ['identity', 'work', 'personal', 'technical', 'style']
export const SCOPE_LEVELS = ['global', 'workspace', 'project', 'unscoped']
export const TRUST_LEVELS = ['trusted', 'standard', 'untrusted']
export const EVIDENCE_GRADES = ['primary', 'checkpoint']
export const SOURCE_ACTORS = ['user', 'agent', 'tool', 'operator', 'import']
export const VALIDATION_OUTCOMES = ['success', 'failure']
export const CONFIDENCE_LEVELS = ['low', 'medium', 'high']
export const VALIDATION_MODES = ['conservative', 'balanced', 'autonomous']

/**
 * Minimal meaningful length (normalized characters) for a verbatim-captured
 * primary L1 record. Short interjections ("好的", "ok") can never be the sole
 * support of a primary detail.
 */
export const MIN_VERBATIM_CHARS = 6

// ---------------------------------------------------------------------------
// Polarity detection (shared by evidence support and grounding checks)
// ---------------------------------------------------------------------------

const NON_NEGATING_CJK = [
  '非常', '特别', '区别', '别人', '别的', '类别', '级别', '性别', '识别', '分别',
  '告别', '个别', '辨别', '鉴别', '派别', '送别', '道别', '辞别', '惜别',
  '未来', '无线', '无论', '无比', '无数', '无疑', '非但', '除非', '是非', '是否',
  '不错', '不仅', '不过', '不少', '不断', '不停', '不禁', '不由得', '不可避免',
]
const CJK_NEGATION_CHARS = /[不没非勿别未无]/
// Multi-character negatives that do not contain a CJK_NEGATION_CHARS character.
// Phrase matching is deliberately conservative (err toward detecting negation)
// so an affirmative statement cannot be supported by prohibitive evidence.
const CJK_NEGATION_PHRASES = [
  '禁止', '严禁', '禁用', '拒绝', '避免', '取消', '杜绝', '停用', '切勿',
  '莫要', '莫想', '休要', '休想', '甭想', '甭要',
  '防止', '阻止', '抵制', '制止', '劝阻', '抗拒', '反对', '摒弃', '规避', '谢绝',
]
const EN_NEGATION_WORDS = new Set([
  'not', 'no', 'never', 'none', 'nobody', 'nothing', 'nowhere', 'neither', 'nor',
  'cannot', 'without', 'impossible', 'unable', 'disallow', 'disallows', 'disallowed',
  'disallowing', 'forbid', 'forbids', 'forbidden', 'forbidding', 'forbade',
  'avoid', 'avoids', 'avoided', 'avoiding', 'refuse', 'refuses', 'refused', 'refusing',
  'deny', 'denies', 'denied', 'denying',
  'prohibit', 'prohibits', 'prohibited', 'prohibiting', 'ban', 'bans', 'banned',
  'banning', 'prevent', 'prevents', 'prevented', 'preventing', 'stop', 'stops',
  'stopped', 'stopping', 'reject', 'rejects', 'rejected', 'rejecting', 'decline',
  'declines', 'declined', 'declining', 'exclude', 'excludes', 'excluded', 'excluding',
  'block', 'blocks', 'blocked', 'blocking',
])
// Hyphenated/compound prohibitions the ASCII word scan would otherwise split
// into two non-matching tokens ("non-use" -> "non" + "use").
const EN_NEGATION_PATTERNS = [
  /\bnon[- ]?(?:use|using|usage)\b/g,
]

function maskedCjkText(normalizedText) {
  let masked = String(normalizedText ?? '')
  for (const compound of NON_NEGATING_CJK) {
    if (masked.includes(compound)) masked = masked.split(compound).join(' ')
  }
  return masked
}

/**
 * Number of negation markers in a normalized text. Used both as a boolean
 * (`> 0`) for support polarity and as a count/parity for grounding: dropping
 * one of two negations ("不是不喜欢..." -> "不喜欢...") is still a polarity
 * change even though both sides contain a negation.
 */
export function negationCount(normalizedText) {
  const text = String(normalizedText ?? '')
  let count = 0
  const words = text.match(/[a-z]+(?:['’][a-z]+)?/g) ?? []
  for (const word of words) {
    if (word.endsWith("n't") || word.endsWith('n’t') || EN_NEGATION_WORDS.has(word)) count += 1
  }
  for (const pattern of EN_NEGATION_PATTERNS) {
    const matches = text.match(pattern)
    if (matches !== null) count += matches.length
  }
  const masked = maskedCjkText(text)
  for (const phrase of CJK_NEGATION_PHRASES) {
    let from = 0
    while (true) {
      const at = masked.indexOf(phrase, from)
      if (at < 0) break
      count += 1
      from = at + phrase.length
    }
  }
  const chars = masked.match(new RegExp(CJK_NEGATION_CHARS.source, 'g')) ?? []
  count += chars.length
  return count
}

export function hasNegation(normalizedText) {
  return negationCount(normalizedText) > 0
}

const CLAUSE_DELIMITER = /[，,、:：。！？!?；;\n]/

/**
 * The smallest quote span (aligned to sentence/clause boundaries) that covers
 * `content`. Grounding content may not drop a negation that is present in its
 * covering clause: "请记住：我不喜欢吃辣的食物" cannot authorise
 * "喜欢吃辣的食物" even though the latter is a character substring.
 */
export function coveringClauseFor(quote, content) {
  const q = normalizeMemoryText(quote)
  const c = normalizeMemoryText(content)
  if (c.length === 0) return ''
  const at = q.indexOf(c)
  if (at < 0) return ''
  let left = at
  if (left > 0 && !CLAUSE_DELIMITER.test(q[left - 1])) {
    while (left > 0 && !CLAUSE_DELIMITER.test(q[left - 1])) left -= 1
  }
  let right = at + c.length
  if (right < q.length && !CLAUSE_DELIMITER.test(q[right])) {
    while (right < q.length && !CLAUSE_DELIMITER.test(q[right])) right += 1
  }
  return q.slice(left, right).trim()
}

function stripGroundingPunctuation(text) {
  return String(text ?? '').replace(new RegExp('[\\s\\p{P}\\p{S}]+', 'gu'), '')
}

/**
 * True when `content` has the same number of negation markers as the smallest
 * quote clause/window that covers it. Punctuation/whitespace differences are
 * ignored when locating the window, mirroring the quote containment test.
 */
export function groundingPolarityOk(content, quote) {
  const contentNorm = normalizeMemoryText(content)
  const quoteNorm = normalizeMemoryText(quote)
  if (contentNorm.length === 0 || quoteNorm.length === 0) return true
  if (quoteNorm.includes(contentNorm)) {
    const covering = coveringClauseFor(quoteNorm, contentNorm)
    if (covering.length > 0) return negationCount(contentNorm) === negationCount(covering)
  }
  const contentForm = stripGroundingPunctuation(contentNorm)
  if (contentForm.length === 0) return true
  const clauses = quoteNorm.split(CLAUSE_DELIMITER).map((part) => part.trim()).filter((part) => part.length > 0)
  if (clauses.length === 0) return negationCount(contentNorm) === negationCount(quoteNorm)
  const candidates = []
  for (let start = 0; start < clauses.length; start += 1) {
    let acc = ''
    for (let end = start; end < clauses.length; end += 1) {
      acc = end === start ? clauses[end] : `${acc} ${clauses[end]}`
      if (stripGroundingPunctuation(acc).includes(contentForm)) {
        candidates.push(acc)
        break
      }
    }
  }
  if (candidates.length === 0) return negationCount(contentNorm) === negationCount(quoteNorm)
  const windowText = candidates.reduce((best, item) => (item.length < best.length ? item : best), candidates[0])
  return negationCount(contentNorm) === negationCount(windowText)
}

/**
 * The strongest mechanical E2 rule: captured primary `content` must be a
 * normalized contiguous substring of the matched source message, and the
 * verified `quote` must cover it (quote includes content). The content must
 * also preserve the polarity of the clause it was taken from (a fragment may
 * not drop a negation). Returns `{ok, reason?}`; used by capture and by
 * `validateDetail` for records that carry the `grounding` marker.
 */
export function checkVerbatimGrounding(content, quote) {
  const normalizedContent = normalizeMemoryText(content)
  const normalizedQuote = normalizeMemoryText(quote)
  if (normalizedContent.length === 0) return { ok: false, reason: 'empty-content' }
  if (normalizedContent.length < MIN_VERBATIM_CHARS) return { ok: false, reason: 'content-too-short' }
  if (normalizedQuote.length === 0) return { ok: false, reason: 'empty-quote' }
  if (normalizedQuote.length < normalizedContent.length || !normalizedQuote.includes(normalizedContent)) {
    return { ok: false, reason: 'quote-does-not-cover-content' }
  }
  if (!groundingPolarityOk(normalizedContent, normalizedQuote)) {
    return { ok: false, reason: 'polarity-mismatch' }
  }
  return { ok: true }
}

/** Allowed status transitions per layer. */
const UPPER_TRANSITIONS = {
  candidate: ['active', 'contested', 'rejected', 'archived'],
  active: ['contested', 'superseded', 'expired', 'archived'],
  contested: ['active', 'superseded', 'expired', 'rejected', 'archived'],
  expired: ['active', 'archived', 'superseded'],
  superseded: ['archived'],
  rejected: ['archived'],
  archived: ['active', 'candidate'],
}

export const TRANSITIONS = Object.freeze({
  detail: {
    recorded: ['corrected'],
    corrected: [],
  },
  key: UPPER_TRANSITIONS,
  experience: UPPER_TRANSITIONS,
  capability: UPPER_TRANSITIONS,
})

// ---------------------------------------------------------------------------
// IDs
// ---------------------------------------------------------------------------

export function newId(layer, { now = Date.now(), random = randomBytes(6).toString('hex') } = {}) {
  const meta = LAYER_META[layer]
  if (meta === undefined) throw new Error(`unknown layer: ${layer}`)
  return `${meta.prefix}${Number(now).toString(36)}_${random}`
}

export function layerOfId(id) {
  if (typeof id !== 'string') return null
  for (const layer of LAYERS) if (id.startsWith(LAYER_META[layer].prefix)) return layer
  return null
}

export function isLayerId(layer, id) {
  return typeof id === 'string' && id.startsWith(LAYER_META[layer].prefix)
}

// ---------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------

function trimPath(value) {
  if (typeof value !== 'string') return ''
  let out = value.trim().replace(/\\/g, '/')
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
  return out
}

/**
 * Normalise a scope. Returns `{level}` or `{level, path, remote?}`.
 * Throws on malformed input; callers that parse untrusted patches wrap it.
 */
export function normalizeScope(raw, { defaultLevel = 'global' } = {}) {
  if (raw === undefined || raw === null) return { level: defaultLevel }
  if (typeof raw === 'string') {
    if (!SCOPE_LEVELS.includes(raw)) throw new Error(`unknown scope level: ${raw}`)
    return { level: raw }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('scope must be an object or level string')
  const level = typeof raw.level === 'string' && SCOPE_LEVELS.includes(raw.level) ? raw.level : defaultLevel
  const scope = { level }
  const path = trimPath(raw.path ?? raw.repoRoot ?? '')
  if (path.length > 0) scope.path = path
  const remote = typeof raw.remote === 'string' ? raw.remote.trim() : ''
  if (remote.length > 0) scope.remote = remote
  return scope
}

export function scopeKeyOf(scope) {
  if (scope === null || scope === undefined) return 'global'
  const level = scope.level ?? 'global'
  if (level === 'global') return 'global'
  if (level === 'unscoped') return 'unscoped'
  const path = trimPath(scope.path ?? '')
  return path.length > 0 ? `${level}:${path}` : level
}

/**
 * Does a record scope match the current session context under the default
 * retrieval policy? global always matches; workspace/project match when the
 * path (or remote for project) matches; `unscoped` never matches by default.
 * @param {object} scope
 * @param {{workspace?: string, project?: {root?: string, remote?: string}|string}} ctx
 */
export function scopeMatches(scope, ctx = {}) {
  const normalized = scope ?? { level: 'global' }
  switch (normalized.level) {
    case 'global':
      return true
    case 'unscoped':
      return false
    case 'workspace': {
      const workspace = trimPath(ctx.workspace ?? '')
      return workspace.length > 0 && trimPath(normalized.path ?? '') === workspace
    }
    case 'project': {
      const project = ctx.project
      if (project === undefined || project === null) return false
      const root = trimPath(typeof project === 'string' ? project : project.root ?? '')
      const remote = typeof project === 'object' && project !== null ? String(project.remote ?? '').trim() : ''
      if (root.length > 0 && trimPath(normalized.path ?? '') === root) return true
      if (remote.length > 0 && normalized.remote === remote) return true
      return false
    }
    default:
      return false
  }
}

// ---------------------------------------------------------------------------
// Envelope + per-layer validation
// ---------------------------------------------------------------------------

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/
const isIso = (value) => typeof value === 'string' && ISO_RE.test(value) && Number.isFinite(Date.parse(value))

export function err(code, message, extra = {}) {
  return { code, message, ...extra }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function validateFiles(files, errors, where = 'files') {
  if (files === undefined) return
  if (!Array.isArray(files)) {
    errors.push(err('schema', `${where} must be an array`))
    return
  }
  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    if (!isPlainObject(file) || !isNonEmptyString(file.path)) {
      errors.push(err('schema', `${where}[${i}].path is required`))
      continue
    }
    if (file.action !== undefined && file.action !== 'read' && file.action !== 'modified') {
      errors.push(err('schema', `${where}[${i}].action must be read|modified`))
    }
  }
}

export function validateExternalRefs(refs, errors, where = 'externalRefs') {
  if (refs === undefined) return
  if (!Array.isArray(refs)) {
    errors.push(err('schema', `${where} must be an array`))
    return
  }
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i]
    if (typeof ref !== 'string' && !isPlainObject(ref)) {
      errors.push(err('schema', `${where}[${i}] must be a string or object`))
    }
  }
}

export function validateEnvelope(record, layer, errors) {
  if (!isPlainObject(record)) {
    errors.push(err('schema', 'record must be an object'))
    return
  }
  const meta = LAYER_META[layer]
  if (record.layer !== layer) errors.push(err('schema', `layer must be "${layer}"`))
  if (record.schemaVersion !== SCHEMA_VERSION) errors.push(err('schema', `schemaVersion must be ${SCHEMA_VERSION}`))
  if (!isLayerId(layer, record.id)) errors.push(err('id', `id must start with "${meta.prefix}"`))
  if (!isNonEmptyString(record.title)) errors.push(err('schema', 'title is required'))
  else if (record.title.length > 240) errors.push(err('schema', 'title is longer than 240 chars'))
  if (!isPlainObject(record.scope)) {
    errors.push(err('schema', 'scope is required'))
  } else {
    try {
      const normalized = normalizeScope(record.scope)
      if (normalized.level !== record.scope.level) errors.push(err('scope', 'invalid scope level'))
    } catch (error) {
      errors.push(err('scope', String(error.message ?? error)))
    }
  }
  if (!Array.isArray(record.tags) || record.tags.some((tag) => typeof tag !== 'string')) {
    errors.push(err('schema', 'tags must be an array of strings'))
  }
  if (!meta.statuses.includes(record.status)) {
    errors.push(err('status', `invalid status "${record.status}" for layer ${layer}`))
  }
  if (!isIso(record.createdAt)) errors.push(err('schema', 'createdAt must be an ISO timestamp'))
  if (!Number.isInteger(record.createdRevision) || record.createdRevision < 0) {
    errors.push(err('schema', 'createdRevision must be a non-negative integer'))
  }
  if (!Array.isArray(record.derivedFrom)) errors.push(err('schema', 'derivedFrom must be an array'))
  if (!isPlainObject(record.generatedBy)) {
    errors.push(err('schema', 'generatedBy must be an object'))
  } else if (record.generatedBy.kind !== 'agent' && record.generatedBy.kind !== 'operator' && record.generatedBy.kind !== 'import' && record.generatedBy.kind !== 'migration') {
    errors.push(err('schema', 'generatedBy.kind must be agent|operator|import|migration'))
  }
  if (!TRUST_LEVELS.includes(record.trust)) errors.push(err('trust', `invalid trust "${record.trust}"`))
}

/**
 * Primary evidence must be *provable* from a locator: the model cannot declare
 * assistant text / notes / checkpoints primary just by writing it down.
 */
export function isPrimaryDetail(detail) {
  if (!isPlainObject(detail) || detail.evidenceGrade !== 'primary') return false
  const source = detail.source ?? {}
  if (source.actor === 'user' || source.actor === 'operator') {
    return isNonEmptyString(detail.quote) || isNonEmptyString(source.messageId) || Number.isInteger(source.seq)
  }
  if (source.actor === 'tool') {
    return isNonEmptyString(detail.quote) ||
      (Array.isArray(detail.externalRefs) && detail.externalRefs.length > 0) ||
      (Array.isArray(detail.files) && detail.files.length > 0) ||
      isNonEmptyString(source.toolCallId) ||
      isNonEmptyString(source.messageId)
  }
  // agent / import can NEVER create primary evidence.
  return false
}

export function validateDetail(record, errors) {
  validateEnvelope(record, 'detail', errors)
  if (!DETAIL_KINDS.includes(record.kind)) errors.push(err('schema', `invalid detail kind "${record.kind}"`))
  if (!isNonEmptyString(record.content)) errors.push(err('schema', 'content is required'))
  else if (record.content.length > 200000) errors.push(err('schema', 'content is too long'))
  if (!isPlainObject(record.source)) {
    errors.push(err('source', 'source is required'))
  } else {
    if (!SOURCE_ACTORS.includes(record.source.actor)) errors.push(err('source', 'source.actor is invalid'))
    if (record.source.sessionId !== undefined && typeof record.source.sessionId !== 'string') {
      errors.push(err('source', 'source.sessionId must be a string'))
    }
  }
  if (!EVIDENCE_GRADES.includes(record.evidenceGrade)) {
    errors.push(err('evidence', 'evidenceGrade must be primary|checkpoint'))
  }
  if (record.evidenceGrade === 'primary' && !isPrimaryDetail(record)) {
    errors.push(err('primary-unqualified', 'primary evidence needs a verifiable user quote/messageRef or tool/artifact locator; assistant/import/checkpoint text is never primary'))
  }
  if (record.evidenceGrade === 'primary' && record.source?.actor === 'agent') {
    errors.push(err('primary-unqualified', 'assistant-authored text is never primary evidence'))
  }
  if (record.contentHash !== undefined && typeof record.contentHash === 'string') {
    if (record.contentHash !== sha256Hex(record.content ?? '')) {
      errors.push(err('content-hash', 'contentHash does not match content'))
    }
  } else {
    errors.push(err('schema', 'contentHash is required'))
  }
  if (record.quote !== undefined && typeof record.quote !== 'string') errors.push(err('schema', 'quote must be a string'))
  if (record.grounding !== undefined) {
    if (!isPlainObject(record.grounding)) {
      errors.push(err('grounding', 'grounding must be an object'))
    } else if (record.evidenceGrade !== 'primary') {
      errors.push(err('grounding', 'only primary details may carry a grounding marker'))
    } else {
      if (record.grounding.kind !== 'verbatim') errors.push(err('grounding', 'grounding.kind must be "verbatim"'))
      if (typeof record.grounding.quoteHash !== 'string' || record.grounding.quoteHash !== hashNormalizedText(record.quote ?? '')) {
        errors.push(err('grounding', 'grounding.quoteHash must equal sha256(normalize(quote))'))
      }
      const groundingCheck = checkVerbatimGrounding(record.content, record.quote)
      if (!groundingCheck.ok) {
        errors.push(err('grounding', `captured primary content is not verbatim-grounded: ${groundingCheck.reason}`))
      }
    }
  }
  validateFiles(record.files, errors)
  validateExternalRefs(record.externalRefs, errors)
  if (record.corrects !== undefined) {
    if (!Array.isArray(record.corrects) || record.corrects.some((id) => !isLayerId('detail', id))) {
      errors.push(err('schema', 'corrects must be an array of detail ids'))
    }
  }
  if (record.source?.compactionId !== undefined) {
    // Compaction capture stores locators/summary — never rawOutput. Verified
    // user/tool quotes extracted from shadowed messages may still be primary;
    // checkpoint is required for summary-derived records (enforced by
    // isPrimaryDetail: actor agent/import is never primary).
    if (!Number.isInteger(record.source.summarySeq)) errors.push(err('compaction', 'compaction capture requires source.summarySeq'))
    if (!Array.isArray(record.source.shadowedSeqs)) errors.push(err('compaction', 'compaction capture requires source.shadowedSeqs'))
    if (typeof record.source.summaryModel !== 'string' || record.source.summaryModel.length === 0) {
      errors.push(err('compaction', 'compaction capture requires source.summaryModel'))
    }
    if (record.source.verbatim !== false) errors.push(err('compaction', 'compaction capture requires source.verbatim === false'))
    if (record.rawOutput !== undefined) errors.push(err('compaction', 'compaction capture must not store rawOutput'))
  }
  if (record.derivedFrom.length > 0) errors.push(err('layer-adjacency', 'detail records cannot have derivedFrom'))
  if (record.status === 'corrected' && (!Array.isArray(record.corrects) || record.corrects.length === 0)) {
    // a corrected detail must point at the newer correction through `correctedBy` or be referenced by a newer detail
    // (kept as warning-level in invariants; do not hard-fail here)
  }
}

export function validateKey(record, errors) {
  validateEnvelope(record, 'key', errors)
  if (!isNonEmptyString(record.statement)) errors.push(err('schema', 'statement is required'))
  else if (record.statement.length > 4000) errors.push(err('schema', 'statement is too long'))
  if (!KEY_KINDS.includes(record.kind)) errors.push(err('schema', `invalid key kind "${record.kind}"`))
  if (record.kind === 'profile' && !PROFILE_SECTIONS.includes(record.profileSection)) {
    errors.push(err('schema', 'profile keys require profileSection identity|work|personal|technical|style'))
  }
  if (record.profileSection !== undefined && !PROFILE_SECTIONS.includes(record.profileSection)) {
    errors.push(err('schema', 'invalid profileSection'))
  }
  if (!Number.isInteger(record.importance) || record.importance < 1 || record.importance > 5) {
    errors.push(err('schema', 'importance must be an integer 1..5'))
  }
  if (record.subjectKey !== undefined && !isNonEmptyString(record.subjectKey)) {
    errors.push(err('schema', 'subjectKey must be a non-empty string when present'))
  }
  for (const field of ['contradicts', 'mergedFrom']) {
    if (record[field] !== undefined && (!Array.isArray(record[field]) || record[field].some((id) => !isLayerId('key', id)))) {
      errors.push(err('schema', `${field} must be an array of key ids`))
    }
  }
  if (record.supersededBy !== undefined && !isLayerId('key', record.supersededBy)) {
    errors.push(err('schema', 'supersededBy must be a key id'))
  }
  for (const field of ['pin', 'userAccepted', 'migrationAccepted', 'legacyComposite']) {
    if (record[field] !== undefined && typeof record[field] !== 'boolean') errors.push(err('schema', `${field} must be boolean`))
  }
  if (record.acceptedBy !== undefined && !(record.acceptedBy === 'user' || record.acceptedBy === 'operator')) {
    errors.push(err('schema', 'acceptedBy must be "user" or "operator"'))
  }
  if (record.acceptedAt !== undefined && !isIso(record.acceptedAt)) errors.push(err('schema', 'acceptedAt must be an ISO timestamp'))
  for (const field of ['validFrom', 'verifiedAt', 'reviewAfter']) {
    if (record[field] !== undefined && !isIso(record[field])) errors.push(err('schema', `${field} must be an ISO timestamp`))
  }
  if (!Array.isArray(record.derivedFrom) || record.derivedFrom.length === 0) {
    errors.push(err('derived-from', 'key requires at least one derivedFrom detail id'))
  } else if (record.derivedFrom.some((id) => !isLayerId('detail', id))) {
    errors.push(err('layer-adjacency', 'key derivedFrom must only reference detail (L1) ids'))
  }
}

export function computeContextKey(scopeKey, family) {
  return sha256Hex(`${String(scopeKey ?? 'global')}\u0000${String(family ?? '')}`)
}

export function normalizeContext(raw, { defaultScopeKey = 'global' } = {}) {
  const input = raw ?? {}
  const scopeKey = isNonEmptyString(input.scopeKey) ? input.scopeKey.trim() : defaultScopeKey
  const family = isNonEmptyString(input.family) ? input.family.trim().toLowerCase().replace(/\s+/g, '-') : ''
  if (family.length === 0) throw new Error('context.family is required')
  return { scopeKey, family, contextKey: computeContextKey(scopeKey, family) }
}

export function validateExperience(record, errors) {
  validateEnvelope(record, 'experience', errors)
  for (const field of ['situation', 'insight', 'outcome', 'limits']) {
    if (!isNonEmptyString(record[field])) errors.push(err('schema', `experience.${field} is required`))
  }
  if (record.action !== undefined && typeof record.action !== 'string') errors.push(err('schema', 'experience.action must be a string'))
  if (!isPlainObject(record.context)) {
    errors.push(err('schema', 'experience.context is required'))
  } else {
    try {
      const expected = computeContextKey(record.context.scopeKey, record.context.family)
      if (!isNonEmptyString(record.context.scopeKey) || !isNonEmptyString(record.context.family)) {
        errors.push(err('context', 'context.scopeKey and context.family are required'))
      } else if (record.context.contextKey !== expected) {
        errors.push(err('context', 'context.contextKey must equal sha256(scopeKey + "\\0" + family); it is computed by the plugin'))
      }
    } catch (error) {
      errors.push(err('context', String(error.message ?? error)))
    }
  }
  if (!Array.isArray(record.derivedFrom) || record.derivedFrom.length === 0) {
    errors.push(err('derived-from', 'experience requires derivedFrom key ids'))
  } else if (record.derivedFrom.some((id) => !isLayerId('key', id))) {
    errors.push(err('layer-adjacency', 'experience derivedFrom must only reference key (L2) ids'))
  }
  if (record.support !== undefined && !isPlainObject(record.support)) errors.push(err('schema', 'support must be an object'))
  if (record.confidence !== undefined && !CONFIDENCE_LEVELS.includes(record.confidence)) {
    errors.push(err('schema', 'confidence must be low|medium|high'))
  }
  if (record.userAccepted !== undefined && typeof record.userAccepted !== 'boolean') {
    errors.push(err('schema', 'userAccepted must be boolean'))
  }
  if (record.pin !== undefined && typeof record.pin !== 'boolean') errors.push(err('schema', 'pin must be boolean'))
  if (record.acceptedBy !== undefined && !(record.acceptedBy === 'user' || record.acceptedBy === 'operator')) {
    errors.push(err('schema', 'acceptedBy must be "user" or "operator"'))
  }
  if (record.acceptedAt !== undefined && !isIso(record.acceptedAt)) errors.push(err('schema', 'acceptedAt must be an ISO timestamp'))
}

export function validateCapability(record, errors) {
  validateEnvelope(record, 'capability', errors)
  for (const field of ['principle', 'trigger', 'limits']) {
    if (!isNonEmptyString(record[field])) errors.push(err('schema', `capability.${field} is required`))
  }
  if (record.procedure !== undefined && (!Array.isArray(record.procedure) || record.procedure.some((step) => !isNonEmptyString(step)))) {
    errors.push(err('schema', 'capability.procedure must be an array of non-empty strings'))
  }
  if (record.guardrails !== undefined) {
    const ok = isNonEmptyString(record.guardrails) ||
      (Array.isArray(record.guardrails) && record.guardrails.length > 0 && record.guardrails.every((item) => isNonEmptyString(item)))
    if (!ok) errors.push(err('schema', 'capability.guardrails must be a string or non-empty array of strings'))
  } else {
    errors.push(err('schema', 'capability.guardrails is required'))
  }
  if (!Array.isArray(record.derivedFrom) || record.derivedFrom.length === 0) {
    errors.push(err('derived-from', 'capability requires derivedFrom experience ids'))
  } else if (record.derivedFrom.some((id) => !isLayerId('experience', id))) {
    errors.push(err('layer-adjacency', 'capability derivedFrom must only reference experience (L3) ids'))
  }
  if (!Array.isArray(record.validations)) {
    errors.push(err('schema', 'capability.validations must be an array'))
  } else {
    for (let i = 0; i < record.validations.length; i++) {
      const validation = record.validations[i]
      if (!isPlainObject(validation)) {
        errors.push(err('schema', `validations[${i}] must be an object`))
        continue
      }
      if (!isLayerId('experience', validation.l3Id)) errors.push(err('schema', `validations[${i}].l3Id must be an experience id`))
      if (!isNonEmptyString(validation.contextKey)) errors.push(err('schema', `validations[${i}].contextKey is required`))
      if (!VALIDATION_OUTCOMES.includes(validation.outcome)) errors.push(err('schema', `validations[${i}].outcome must be success|failure`))
      if (validation.createdBy !== undefined && validation.createdBy !== 'operator') {
        errors.push(err('validation-origin', `validations[${i}].createdBy must be "operator" when present; model proposals never count as L4 evidence`))
      }
      if (validation.createdBy === 'operator') {
        if (!isNonEmptyString(validation.evidenceDetailId) || !isLayerId('detail', validation.evidenceDetailId)) {
          errors.push(err('schema', `validations[${i}].evidenceDetailId must be an operator L1 detail id`))
        }
        if (validation.createdAt !== undefined && !isIso(validation.createdAt)) {
          errors.push(err('schema', `validations[${i}].createdAt must be an ISO timestamp`))
        }
      }
    }
  }
  if (record.confidence !== undefined && !CONFIDENCE_LEVELS.includes(record.confidence)) {
    errors.push(err('schema', 'confidence must be low|medium|high'))
  }
  if (record.userAccepted !== undefined && typeof record.userAccepted !== 'boolean') {
    errors.push(err('schema', 'userAccepted must be boolean'))
  }
  if (record.pin !== undefined && typeof record.pin !== 'boolean') errors.push(err('schema', 'pin must be boolean'))
  if (record.acceptedBy !== undefined && !(record.acceptedBy === 'user' || record.acceptedBy === 'operator')) {
    errors.push(err('schema', 'acceptedBy must be "user" or "operator"'))
  }
  if (record.acceptedAt !== undefined && !isIso(record.acceptedAt)) errors.push(err('schema', 'acceptedAt must be an ISO timestamp'))
  if (record.lastValidatedAt !== undefined && !isIso(record.lastValidatedAt)) {
    errors.push(err('schema', 'lastValidatedAt must be an ISO timestamp'))
  }
}

export function validateRecord(layer, record) {
  const errors = []
  if (layer === 'detail') validateDetail(record, errors)
  else if (layer === 'key') validateKey(record, errors)
  else if (layer === 'experience') validateExperience(record, errors)
  else if (layer === 'capability') validateCapability(record, errors)
  else errors.push(err('schema', `unknown layer ${layer}`))
  if (errors.length === 0) {
    for (const markerPath of findPrivateMarkersInRecord(record)) {
      errors.push(err('private-leak', `<private> marker found at ${markerPath}`))
    }
  }
  return errors
}

function findPrivateMarkersInRecord(record) {
  const found = []
  const visit = (value, path) => {
    if (typeof value === 'string') {
      if (hasPrivateMarker(value)) found.push(path)
    } else if (Array.isArray(value)) value.forEach((item, index) => visit(item, `${path}[${index}]`))
    else if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) visit(child, `${path}.${key}`)
    }
  }
  visit(record, '$')
  return found
}

// ---------------------------------------------------------------------------
// status machine helpers
// ---------------------------------------------------------------------------

export function canTransition(layer, from, to) {
  if (from === to) return true
  const table = TRANSITIONS[layer]
  return table !== undefined && Array.isArray(table[from]) && table[from].includes(to)
}

/**
 * A record is protected when an operator pinned it, the user explicitly
 * accepted it, or it was imported/migrated as trusted. Protected records may
 * never have their semantic content silently rewritten or be automatically
 * demoted/superseded by a dream: such ops always go to human review, and only
 * an explicit user acceptance may accept them. `pin` stays an operator/fixture
 * capability — dream model ops cannot set it.
 */
export function isProtectedRecord(record) {
  return record?.pin === true || record?.userAccepted === true || record?.trust === 'trusted'
}

export function assertTransition(layer, from, to) {
  if (!canTransition(layer, from, to)) {
    throw new Error(`invalid ${layer} transition ${from} -> ${to}`)
  }
}

// ---------------------------------------------------------------------------
// record factories
// ---------------------------------------------------------------------------

export function baseEnvelope(layer, fields, { revision = 1, now = Date.now(), id, generatedBy } = {}) {
  const at = nowIso(now)
  return {
    id: id ?? newId(layer, { now }),
    layer,
    schemaVersion: SCHEMA_VERSION,
    title: fields.title,
    scope: normalizeScope(fields.scope),
    tags: Array.isArray(fields.tags) ? [...new Set(fields.tags.map(String))] : [],
    status: fields.status,
    createdAt: at,
    createdRevision: revision,
    derivedFrom: Array.isArray(fields.derivedFrom) ? [...fields.derivedFrom] : [],
    generatedBy: generatedBy ?? { kind: 'operator', sessionId: null, dreamId: null },
    trust: fields.trust ?? 'standard',
  }
}

export function makeDetail(fields, opts = {}) {
  const content = String(fields.content ?? '')
  const record = {
    ...baseEnvelope('detail', { ...fields, status: fields.status ?? 'recorded', derivedFrom: [] }, opts),
    kind: fields.kind ?? 'observation',
    content,
    source: fields.source ?? { actor: fields.actor ?? 'operator', at: nowIso(opts.now ?? Date.now()) },
    contentHash: fields.contentHash ?? sha256Hex(content),
    evidenceGrade: fields.evidenceGrade ?? 'checkpoint',
  }
  if (fields.quote !== undefined) record.quote = fields.quote
  if (fields.files !== undefined) record.files = fields.files
  if (fields.externalRefs !== undefined) record.externalRefs = fields.externalRefs
  if (fields.corrects !== undefined) record.corrects = fields.corrects
  for (const extra of ['legacyId', 'legacySummary', 'legacyProfile', 'legacySourceFamily']) {
    if (fields[extra] !== undefined) record[extra] = fields[extra]
  }
  if (fields.grounding !== undefined) record.grounding = fields.grounding
  return record
}

export function makeKey(fields, opts = {}) {
  const record = {
    ...baseEnvelope('key', fields, opts),
    statement: fields.statement,
    kind: fields.kind ?? 'fact',
    importance: fields.importance ?? 3,
  }
  if (fields.profileSection !== undefined) record.profileSection = fields.profileSection
  if (fields.subjectKey !== undefined) record.subjectKey = fields.subjectKey
  if (fields.validFrom !== undefined) record.validFrom = fields.validFrom
  if (fields.verifiedAt !== undefined) record.verifiedAt = fields.verifiedAt
  if (fields.reviewAfter !== undefined) record.reviewAfter = fields.reviewAfter
  if (fields.contradicts !== undefined) record.contradicts = fields.contradicts
  if (fields.supersededBy !== undefined) record.supersededBy = fields.supersededBy
  if (fields.mergedFrom !== undefined) record.mergedFrom = fields.mergedFrom
  if (fields.pin !== undefined) record.pin = fields.pin
  if (fields.userAccepted !== undefined) record.userAccepted = fields.userAccepted
  if (fields.migrationAccepted !== undefined) record.migrationAccepted = fields.migrationAccepted
  if (fields.legacyComposite !== undefined) record.legacyComposite = fields.legacyComposite
  if (fields.legacyId !== undefined) record.legacyId = fields.legacyId
  return record
}

export function makeExperience(fields, opts = {}) {
  const context = fields.context.contextKey !== undefined
    ? fields.context
    : normalizeContext(fields.context, { defaultScopeKey: fields.scope?.path ?? 'global' })
  const record = {
    ...baseEnvelope('experience', fields, opts),
    situation: fields.situation,
    insight: fields.insight,
    outcome: fields.outcome,
    limits: fields.limits,
    context,
  }
  if (fields.action !== undefined) record.action = fields.action
  if (fields.support !== undefined) record.support = fields.support
  if (fields.confidence !== undefined) record.confidence = fields.confidence
  if (fields.pin !== undefined) record.pin = fields.pin
  if (fields.userAccepted !== undefined) record.userAccepted = fields.userAccepted
  if (fields.acceptedBy !== undefined) record.acceptedBy = fields.acceptedBy
  if (fields.acceptedAt !== undefined) record.acceptedAt = fields.acceptedAt
  if (fields.candidateReason !== undefined) record.candidateReason = fields.candidateReason
  if (fields.legacyId !== undefined) record.legacyId = fields.legacyId
  return record
}

export function makeCapability(fields, opts = {}) {
  const record = {
    ...baseEnvelope('capability', fields, opts),
    principle: fields.principle,
    trigger: fields.trigger,
    limits: fields.limits,
    guardrails: fields.guardrails,
    validations: Array.isArray(fields.validations) ? fields.validations : [],
  }
  if (fields.procedure !== undefined) record.procedure = fields.procedure
  if (fields.confidence !== undefined) record.confidence = fields.confidence
  if (fields.lastValidatedAt !== undefined) record.lastValidatedAt = fields.lastValidatedAt
  if (fields.pin !== undefined) record.pin = fields.pin
  if (fields.userAccepted !== undefined) record.userAccepted = fields.userAccepted
  if (fields.acceptedBy !== undefined) record.acceptedBy = fields.acceptedBy
  if (fields.acceptedAt !== undefined) record.acceptedAt = fields.acceptedAt
  if (fields.candidateReason !== undefined) record.candidateReason = fields.candidateReason
  if (fields.legacyId !== undefined) record.legacyId = fields.legacyId
  return record
}

export function isActive(record) {
  return record !== undefined && record !== null && record.status === 'active'
}

export function isArchived(record) {
  return record !== undefined && record !== null && record.status === 'archived'
}

export function isoAt(ms) {
  return nowIso(ms)
}
