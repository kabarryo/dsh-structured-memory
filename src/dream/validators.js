/**
 * Deterministic dream-patch validator + replay helper.
 *
 * `validateDreamPatch` is the ONLY place that decides whether a model-proposed
 * patch may change the store. No model output is trusted: every op is checked
 * against the store (references, transitions, evidence thresholds, source
 * families, conflicts, anchors, primitive semantic support, privacy, budgets)
 * and simulated; `applyValidatedPatch` replays the recorded plan only.
 *
 * Conventions:
 *   - op decisions: 'accept' (auto-applicable), 'review' (held for a human),
 *     'reject' (fatal: any reject makes the whole patch ok:false).
 *   - `appliedStore`   = draft simulation with ALL non-reject ops applied
 *                        (accept ops final; review ops in their draft/candidate
 *                        form). Not what the runner commits.
 *   - `acceptOnlyStore`= simulation with only decision='accept' ops. Equal to
 *                        applyValidatedPatch(store, validation).store.
 *   - each op entry carries `effects: {accept: [...], review: [...]}` — a
 *     JSON-serializable replay plan used by applyValidatedPatch.
 */

import { ensureConfig } from '../config.js'
import { clone, nowIso, toMillis } from '../util.js'
import {
  KEY_KINDS, PROFILE_SECTIONS, LAYER_META, canTransition, isLayerId,
  normalizeScope, normalizeContext, scopeKeyOf, makeKey, makeExperience,
  makeCapability, newId, isPrimaryDetail, layerOfId, isProtectedRecord,
} from '../schema/layers.js'
import {
  getRecord, evidenceFor, checkCapabilityEvidence, detailSourceFamily,
  validateStore, computeExperienceSupport, computeExperienceConfidence,
  computeCapabilityConfidence, activationEvidenceForRecord, deriveExperienceContext,
  statementSupport, isLiveUpperRecord,
} from '../schema/invariants.js'
import { findPrivateMarkers, hashNormalizedText, normalizeMemoryText } from '../schema/privacy.js'
import { validatePatchShape, STAGE_OPS, DREAM_STAGES, PATCH_SCHEMA } from './patch.js'

export const VALIDATOR_VERSION = 'v3.1'

const COLLECTION = Object.freeze({ key: 'keys', experience: 'experiences', capability: 'capabilities' })
const L3_TEXT_FIELDS = Object.freeze(['situation', 'insight', 'outcome', 'action', 'limits'])
const L4_TEXT_FIELDS = Object.freeze(['principle', 'trigger', 'guardrails', 'limits', 'procedure'])
const ALL_TEXT_LAYERS = Object.freeze(['key', 'experience', 'capability'])

// ---------------------------------------------------------------------------
// tiny helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function uniqStrings(list) {
  const out = []
  for (const item of list ?? []) {
    if (typeof item === 'string' && !out.includes(item)) out.push(item)
  }
  return out
}

function opError(errors, opIndex, code, message, extra = {}) {
  errors.push({ code, message, opIndex, ...extra })
}

function addReason(reasons, reason) {
  if (!reasons.includes(reason)) reasons.push(reason)
}

function emptyCreated() {
  return { keys: [], experiences: [], capabilities: [], map: {} }
}

function truncateTitle(text, max = 120) {
  const chars = Array.from(String(text ?? '').trim().replace(/\s+/g, ' '))
  if (chars.length === 0) return '未命名记录'
  if (chars.length <= max) return chars.join('')
  return `${chars.slice(0, max - 1).join('')}…`
}

function defaultTitle(candidates) {
  for (const candidate of candidates) {
    if (isNonEmptyString(candidate)) return truncateTitle(candidate)
  }
  return '未命名记录'
}

function joinTextFields(record, fields) {
  const parts = []
  for (const field of fields) {
    const value = record?.[field]
    if (typeof value === 'string') parts.push(value)
    else if (Array.isArray(value)) parts.push(value.map((item) => String(item)).join('\n'))
  }
  return parts.join('\n')
}

function normalizeScopeSafe(ctx, i, raw) {
  try {
    return normalizeScope(raw)
  } catch (error) {
    opError(ctx.errors, i, 'scope', `ops[${i}].scope is invalid: ${String(error?.message ?? error)}`)
    return null
  }
}

// ---------------------------------------------------------------------------
// semantic support (E2 substantive threshold, shared with invariants.js)
// ---------------------------------------------------------------------------

/**
 * Fatal-gate check: does ANY live cited L1 detail substantively support the
 * statement? (Checkpoint/untrusted details may satisfy this lexical gate but
 * never count as activation evidence; see keyEvidence below.)
 */
function statementSupported(statement, detailIds, store) {
  return statementSupport(store, statement, detailIds).any
}

/** Activation evidence for an L2 candidate/update (supporting primary only). */
function keyEvidence(store, { statement, derivedFrom, createdRevision }) {
  return activationEvidenceForRecord(store, 'key', { statement, derivedFrom, createdRevision })
}

// ---------------------------------------------------------------------------
// anchor preservation (URL / path / version / number / hash / command)
// ---------------------------------------------------------------------------

const ANCHOR_REGEXES = [
  /https?:\/\/[^\s<>"'`)\]]+/gi,                                   // URL
  /\b(?:sha256:|sha1:|md5:)[0-9a-f]{8,64}\b/gi,                     // prefixed hash
  /\b[0-9a-f]{7,64}\b/gi,                                           // bare hash
  /\bv\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.]+)?\b/gi,                    // v3 / v2.3.1
  /\b\d+\.\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.]+)?\b/g,                 // 0.3.0-rc.2
  /(?:~|\.{1,2})?\/[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+/g,       // /abs/path
  /\b[A-Za-z]:\\[^\s,，。；;]+/g,                                    // C:\path
  /\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*\b/g,  // relative/path
  /\b[A-Za-z0-9_-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|jsonl|md|yml|yaml|py|sh|txt|css|html|sql|db|log|toml|lock)\b/gi,
  /\b(?:npm|pnpm|yarn|npx)\s+(?:run\s+)?[A-Za-z0-9_./:@=+-]+/g,      // package-manager command
  /\b(?:git|node|python3?|bash|sh|dsh|curl)\s+[A-Za-z0-9_./:@=+-]+/g, // other commands
  /`([^`\n]+)`/g,                                                    // inline code / command
  /(?<![A-Za-z0-9_])\d+(?:\.\d+)?(?![A-Za-z0-9_])/g,                 // standalone numbers
]

/**
 * Extract the "must not silently drop" anchors from a piece of text.
 * Deterministic, regex-only; returns unique raw tokens.
 */
export function extractAnchors(text) {
  const source = String(text ?? '')
  const found = new Set()
  for (const regex of ANCHOR_REGEXES) {
    regex.lastIndex = 0
    let match
    while ((match = regex.exec(source)) !== null) {
      let token = match.length > 1 && match[1] !== undefined ? match[1] : match[0]
      token = token.trim().replace(/[.,;:!?。，；：！？]+$/u, '')
      if (token.length === 0) continue
      // skip bare pure-digit hashes (numbers are anchored separately)
      if (regex.source.includes('[0-9a-f]{7,64}') && /^\d+$/.test(token)) continue
      if (token.length >= 2) found.add(token)
    }
  }
  return [...found]
}

/** Anchors present in oldText but absent from newText (case-insensitive containment). */
export function missingAnchors(oldText, newText) {
  const oldAnchors = extractAnchors(oldText)
  if (oldAnchors.length === 0) return []
  const haystack = String(newText ?? '').toLowerCase()
  return oldAnchors.filter((anchor) => !haystack.includes(anchor.toLowerCase()))
}

// ---------------------------------------------------------------------------
// evidence helpers
// ---------------------------------------------------------------------------

function newestPrimaryMillis(evidence) {
  let max = -Infinity
  for (const detail of evidence?.primaryDetails ?? []) {
    const ms = toMillis(detail.source?.at ?? detail.createdAt)
    if (ms !== null && ms > max) max = ms
  }
  return max
}

function l3Evidence(store, record) {
  return activationEvidenceForRecord(store, 'experience', record)
}

function capabilityEvidence(store, record) {
  return activationEvidenceForRecord(store, 'capability', record)
}

/**
 * E4: semantic content fields per layer. A protected record (pin /
 * userAccepted / trust trusted) may not have these changed without human
 * review; metadata, evidence additions and no-op writes are not semantic.
 */
const SEMANTIC_FIELDS = Object.freeze({
  key: ['statement', 'title', 'kind', 'subjectKey', 'profileSection'],
  experience: ['situation', 'insight', 'outcome', 'limits', 'action', 'title'],
  capability: ['principle', 'trigger', 'guardrails', 'limits', 'procedure', 'title'],
})

function sameFieldValue(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false
    return a.length === b.length && a.every((item, index) => item === b[index])
  }
  return a === b
}

/** True when `updates` would actually change a semantic content field of `target`. */
function semanticChange(target, updates, layer) {
  const fields = SEMANTIC_FIELDS[layer] ?? []
  return fields.some((field) => updates[field] !== undefined && !sameFieldValue(updates[field], target[field]))
}

/**
 * E4/P1-A: flag written on a record an explicit operator acceptance left (or
 * turned) active. Every accepted op that produces an active record must carry
 * it — otherwise the accepted record is not `isProtectedRecord` and a later
 * model update would be auto-applied.
 */
function userAcceptedFields(ctx) {
  return { userAccepted: true, acceptedBy: 'operator', acceptedAt: nowIso(ctx.now) }
}

/**
 * Apply the acceptance flags to an effect field map / record when (and only
 * when) an explicit user acceptance produces an ACTIVE record. Inert
 * candidates and contested drafts never carry the flags: they are not
 * injectable and must not become protection anchors.
 */
function markAccepted(ctx, target, status) {
  if (ctx.userAccept === true && status === 'active') Object.assign(target, userAcceptedFields(ctx))
  return target
}

/**
 * E6/P1-C: fields that turn a demoted record back into a clean active one.
 * A reactivation must not leave feedback/candidate/cascade metadata behind.
 */
function reactivationFields(ctx, { previousStatus, reason, evidenceAdded = [], previousCandidateReason } = {}) {
  const at = nowIso(ctx.now)
  return {
    status: 'active',
    lastValidatedAt: at,
    reactivatedAt: at,
    reactivation: {
      at,
      reason,
      previousStatus,
      evidenceAdded: [...evidenceAdded],
      ...(previousCandidateReason !== undefined ? { previousCandidateReason } : {}),
    },
    needsReview: undefined,
    reviewReason: undefined,
    reviewRequestedAt: undefined,
    candidateReason: undefined,
    degradedBy: undefined,
    expiredAt: undefined,
  }
}

/**
 * P1-C: an accepted op that only stores an inert candidate (under-evidenced
 * L3/L4) is NOT acceptable: a user acceptance can never activate it, so the
 * review must not offer it. Used by the runner's acceptability analysis and by
 * acceptProposal for legacy artifacts.
 */
export function isInertCandidateOp(entry) {
  if (entry === null || entry === undefined || typeof entry !== 'object') return false
  if (entry.decision !== 'accept') return false
  if (entry.changes?.autoCandidate === true || entry.changes?.create?.autoCandidate === true) return true
  return entry.status === 'candidate' && entry.targetId !== undefined
}

/**
 * Decide whether superseding each old record may be auto-accepted:
 * new side must have newer primary evidence, old must not be protected, and
 * anchors in the old text must be preserved (or a reason given).
 */
function supersedeGate(ctx, { layer, oldRecords, newEvidence, reason, userAccept, oldTextOf, newText }) {
  const allowed = []
  const blocked = []
  for (const old of oldRecords) {
    if (userAccept) { allowed.push(old); continue }
    if (isProtectedRecord(old)) { blocked.push({ old, reason: 'protected-supersede' }); continue }
    const oldEv = layer === 'key'
      ? keyEvidence(ctx.store, old)
      : activationEvidenceForRecord(ctx.store, layer, old)
    const newer = (newEvidence?.primaryDetails?.length ?? 0) > 0 && newestPrimaryMillis(newEvidence) > newestPrimaryMillis(oldEv)
    if (!newer) { blocked.push({ old, reason: 'supersede-not-newer' }); continue }
    if (newText !== undefined && oldTextOf !== undefined) {
      const dropped = missingAnchors(oldTextOf(old), newText)
      if (dropped.length > 0 && !isNonEmptyString(reason)) { blocked.push({ old, reason: 'anchor-review' }); continue }
    }
    allowed.push(old)
  }
  return { allowed, blocked }
}

function findDuplicateKey(store, normalizedStatement) {
  const rank = { active: 0, candidate: 1, contested: 2 }
  const matches = store.keys.filter((key) => rank[key.status] !== undefined && normalizeMemoryText(key.statement) === normalizedStatement)
  matches.sort((a, b) => rank[a.status] - rank[b.status])
  return matches[0] ?? null
}

function findDuplicateExperience(store, contextKey, normalizedInsight) {
  const rank = { active: 0, candidate: 1, contested: 2 }
  const matches = store.experiences.filter((experience) =>
    rank[experience.status] !== undefined &&
    experience.context?.contextKey === contextKey &&
    normalizeMemoryText(experience.insight) === normalizedInsight)
  matches.sort((a, b) => rank[a.status] - rank[b.status])
  return matches[0] ?? null
}

/**
 * P1-C: the live lower-layer subset of a derivedFrom list. A demoted lower
 * record never counts as activation evidence, so a reactivation evaluates (and
 * rewrites) only the refs that still count.
 */
function liveKeyRefs(store, ids) {
  return uniqStrings(ids ?? []).filter((id) => isLiveUpperRecord(store, 'key', getRecord(store, 'key', id)))
}

function liveExperienceRefs(store, ids) {
  return uniqStrings(ids ?? []).filter((id) => isLiveUpperRecord(store, 'experience', getRecord(store, 'experience', id)))
}

function checkRefs(ctx, i, field, ids, layer) {
  let ok = true
  for (const id of ids) {
    if (!isLayerId(layer, id)) {
      opError(ctx.errors, i, 'layer-adjacency', `ops[${i}].${field} references "${id}"; only ${layer} ids are allowed`, { field, ref: id })
      ok = false
      continue
    }
    if (getRecord(ctx.store, layer, id) === null) {
      opError(ctx.errors, i, 'dangling-reference', `ops[${i}].${field} references missing ${layer} "${id}"`, { field, ref: id })
      ok = false
    }
  }
  return ok
}

// ---------------------------------------------------------------------------
// forget / suppression gate (plan §4.6): non-fatal soft rejects
// ---------------------------------------------------------------------------

const SUPPRESSION_TEXT_FIELDS = Object.freeze([
  'statement', 'title', 'situation', 'insight', 'action', 'outcome', 'limits',
  'principle', 'trigger', 'guardrails', 'procedure', 'content', 'quote',
])

function normalizeRefLike(raw) {
  if (!isPlainObject(raw)) return null
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.length > 0 ? raw.sessionId : null
  const seq = Number.isInteger(raw.seq) ? raw.seq : (Number.isInteger(raw.messageSeq) ? raw.messageSeq : null)
  if (sessionId === null && seq === null) return null
  return { sessionId, seq }
}

function refsMatch(a, b) {
  if (a.sessionId !== null && b.sessionId !== null) {
    if (a.sessionId !== b.sessionId) return false
    if (a.seq !== null && b.seq !== null) return a.seq === b.seq
    return true
  }
  if (a.sessionId === null && b.sessionId === null) {
    return a.seq !== null && b.seq !== null && a.seq === b.seq
  }
  return false
}

function pushRecordSuppressionMaterial(record, texts, refs) {
  if (!isPlainObject(record)) return
  for (const field of SUPPRESSION_TEXT_FIELDS) {
    const value = record[field]
    if (typeof value === 'string' && value.trim().length > 0) texts.push(value.trim())
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string' && item.trim().length > 0) texts.push(item.trim())
    }
  }
  if (isPlainObject(record.source)) {
    const ref = normalizeRefLike(record.source)
    if (ref !== null) refs.push(ref)
  }
  if (Array.isArray(record.sourceRefs)) {
    for (const item of record.sourceRefs) {
      const ref = normalizeRefLike(item)
      if (ref !== null) refs.push(ref)
    }
  }
}

/** Tombstoned or archived records are dead: never evidence for new objects, never revived. */
function isDeadRecord(record) {
  return record !== null && record !== undefined && (record.tombstoned === true || record.status === 'archived')
}

/** Statuses from which an update/merge/activation must not resurrect a record. */
function isRevivalBlocked(record) {
  return record !== null && record !== undefined &&
    (record.tombstoned === true || ['archived', 'expired', 'rejected'].includes(record.status))
}

function opTargetLayer(opName, opDef) {
  switch (opName) {
    case 'merge_key': return 'key'
    case 'update_key': return 'key'
    case 'update_experience': return 'experience'
    case 'update_capability': return 'capability'
    case 'transition_key': return 'key'
    case 'transition_experience': return 'experience'
    case 'transition_capability': return 'capability'
    default: return opDef.layer ?? null
  }
}

/**
 * Gather everything a suppression could match for this op: the op's own text
 * fields, the texts + sourceRefs of every cited record (derivedFrom / target /
 * from / validation l3Ids), and their recursively rooted L1 details.
 */
function collectSuppressionMaterial(ctx, opName, opDef) {
  const texts = []
  const refs = []
  let subjectKey = typeof opDef.subjectKey === 'string' && opDef.subjectKey.trim().length > 0 ? opDef.subjectKey.trim() : null
  const addPlain = (record) => pushRecordSuppressionMaterial(record, texts, refs)
  const addCited = (ids, { includeRoots = true } = {}) => {
    for (const id of ids ?? []) {
      if (typeof id !== 'string') continue
      const layer = layerOfId(id)
      if (layer === null) continue
      const record = getRecord(ctx.store, layer, id)
      if (record === null) continue
      addPlain(record)
      if (includeRoots && layer !== 'detail') {
        try {
          for (const detail of evidenceFor(ctx.store, layer, id).details ?? []) addPlain(detail)
        } catch { /* ignore */ }
      }
    }
  }
  addPlain(opDef)
  addCited(opDef.derivedFrom)
  if (opName === 'merge_key') {
    addCited([opDef.target])
    addCited(opDef.from)
    const target = getRecord(ctx.store, 'key', opDef.target)
    if (subjectKey === null && target?.subjectKey) subjectKey = target.subjectKey
  } else if (opName === 'update_key' || opName === 'update_experience' || opName === 'update_capability') {
    addCited([opDef.id])
    const layer = opTargetLayer(opName, opDef)
    const target = layer !== null ? getRecord(ctx.store, layer, opDef.id) : null
    if (subjectKey === null && target?.subjectKey) subjectKey = target.subjectKey
    for (const validation of opDef.validations ?? []) addCited([validation?.l3Id])
  } else if (opName.startsWith('transition_')) {
    addCited([opDef.id])
    const layer = opTargetLayer(opName, opDef)
    const target = layer !== null ? getRecord(ctx.store, layer, opDef.id) : null
    if (subjectKey === null && target?.subjectKey) subjectKey = target.subjectKey
  } else if (opName === 'create_capability') {
    for (const validation of opDef.validations ?? []) addCited([validation?.l3Id])
  }
  return { texts: [...new Set(texts)], refs, subjectKey }
}

function matchesSuppression(store, { texts, refs, subjectKey }) {
  const suppressions = Array.isArray(store?.suppressions) ? store.suppressions : []
  if (suppressions.length === 0) return false
  const hashes = new Set()
  for (const text of texts) if (typeof text === 'string' && text.trim().length > 0) hashes.add(hashNormalizedText(text))
  for (const suppression of suppressions) {
    if (!isPlainObject(suppression)) continue
    if (typeof suppression.normalizedTextHash === 'string' && hashes.has(suppression.normalizedTextHash)) return true
    if (typeof subjectKey === 'string' && subjectKey.length > 0 && suppression.subjectKey === subjectKey) return true
    if (refs.length > 0 && Array.isArray(suppression.sourceRefs)) {
      for (const raw of suppression.sourceRefs) {
        const wanted = normalizeRefLike(raw)
        if (wanted === null) continue
        for (const have of refs) if (refsMatch(wanted, have)) return true
      }
    }
  }
  return false
}

/** Non-fatal reject helper: the rest of the patch may still apply, ok stays true. */
function softReject(ctx, i, reason = 'suppressed', extra = {}) {
  ctx.warnings.push({ code: 'suppressed-op', opIndex: i, match: reason })
  return { decision: 'reject', reasons: [reason], ...extra }
}

/**
 * Returns true when the op would recreate suppressed content (hash, subjectKey
 * or sourceRef match). A hit pushes the `suppressed-op` warning; the handler
 * must then return `{decision:'reject', reasons:['suppressed']}` — NOT an
 * error. userAccept never bypasses this gate.
 */
function checkSuppressionGate(ctx, i, opName, opDef) {
  let material
  try {
    material = collectSuppressionMaterial(ctx, opName, opDef)
  } catch { return false }
  if (!matchesSuppression(ctx.store, material)) return false
  ctx.warnings.push({ code: 'suppressed-op', opIndex: i, match: 'suppression' })
  return true
}

/**
 * E3: L3 context is computed by the plugin from the supporting primary L1
 * evidence (source families + scopes). Any model-supplied `context` is
 * ignored; it can never manufacture a second situation/context.
 */
function buildDerivedContext(store, derivedFrom) {
  return deriveExperienceContext(store, { derivedFrom })
}

// ---------------------------------------------------------------------------
// read-only projections (support / confidence / lastValidatedAt)
// ---------------------------------------------------------------------------

/**
 * Recompute the read-only projections that validateStore cross-checks:
 *   - every experience: support = computeExperienceSupport(store, record),
 *     confidence = computeExperienceConfidence(store, record);
 *   - every capability: confidence = computeCapabilityConfidence(store, record);
 *   - capabilities touched by this patch get lastValidatedAt = now when they
 *     carry a successful migration validation or were explicitly userAccepted.
 * Untouched records are refreshed too, so evidence changes made by this patch
 * (e.g. update_key appending a detail) never leave a stale projection behind.
 */
function finalizeProjections(store, now, touched) {
  for (const record of store.experiences) {
    // touched records get projections; untouched records are only repaired when
    // they already carry one (so unrelated fixtures / old records are not rewritten)
    if (!(touched.has(record.id) || record.support !== undefined || record.confidence !== undefined)) continue
    try {
      record.support = computeExperienceSupport(store, record)
      record.confidence = computeExperienceConfidence(store, record)
    } catch { /* leave the record as-is; validateStore reports real problems */ }
  }
  for (const record of store.capabilities) {
    if (touched.has(record.id) || record.confidence !== undefined) {
      try {
        record.confidence = computeCapabilityConfidence(store, record)
      } catch { /* ignore */ }
    }
    if (touched.has(record.id)) {
      try {
        const check = checkCapabilityEvidence(store, record)
        if (check.hasSuccessMigration || record.userAccepted === true) record.lastValidatedAt = nowIso(now)
      } catch { /* ignore */ }
    }
  }
}

function copyProjectionFields(collection, target, live) {
  if (collection === 'experiences') {
    target.support = clone(live.support)
    target.confidence = live.confidence
  } else if (collection === 'capabilities') {
    target.confidence = live.confidence
    if (live.lastValidatedAt !== undefined) target.lastValidatedAt = live.lastValidatedAt
  }
}

/** Copy final projections into the recorded effects so replay reproduces them. */
function syncEffectProjections(opsEntries, store) {
  const live = {
    experiences: new Map(store.experiences.map((record) => [record.id, record])),
    capabilities: new Map(store.capabilities.map((record) => [record.id, record])),
  }
  for (const entry of opsEntries) {
    for (const key of ['accept', 'review']) {
      for (const effect of entry.effects?.[key] ?? []) {
        if (effect.kind === 'append') {
          const record = live[effect.collection]?.get(effect.record?.id)
          if (record !== undefined) copyProjectionFields(effect.collection, effect.record, record)
        } else if (effect.kind === 'set') {
          const record = live[effect.collection]?.get(effect.id)
          if (record !== undefined) copyProjectionFields(effect.collection, effect.fields, record)
        }
      }
    }
  }
}

/** Recompute support/confidence on a replayed store (lastValidatedAt is carried by effects). */
function refreshReplayProjections(store, touched) {
  for (const record of store.experiences) {
    if (!(touched.has(record.id) || record.support !== undefined || record.confidence !== undefined)) continue
    try {
      record.support = computeExperienceSupport(store, record)
      record.confidence = computeExperienceConfidence(store, record)
    } catch { /* ignore */ }
  }
  for (const record of store.capabilities) {
    if (!(touched.has(record.id) || record.confidence !== undefined)) continue
    try {
      record.confidence = computeCapabilityConfidence(store, record)
    } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// effect application
// ---------------------------------------------------------------------------

function applyEffectList(store, effects, created) {
  for (const effect of effects ?? []) {
    if (effect.kind === 'append') {
      const record = clone(effect.record)
      const collection = effect.collection
      if (!Array.isArray(store[collection])) store[collection] = []
      if (store[collection].some((item) => item.id === record.id)) {
        throw new Error(`apply effect: duplicate id ${record.id}`)
      }
      store[collection].push(record)
      if (created && isNonEmptyString(effect.tmpId)) {
        created.map[effect.tmpId] = record.id
        const bucket = created[collection]
        if (Array.isArray(bucket)) bucket.push({ tmpId: effect.tmpId, id: record.id })
      }
    } else if (effect.kind === 'set') {
      const collection = effect.collection
      const record = (store[collection] ?? []).find((item) => item.id === effect.id)
      if (record === undefined) throw new Error(`apply effect: missing ${collection} record ${effect.id}`)
      Object.assign(record, clone(effect.fields))
    } else if (effect.kind === 'alias') {
      if (created) created.map[effect.tmpId] = effect.id
    } else {
      throw new Error(`apply effect: unknown kind ${String(effect.kind)}`)
    }
  }
}

// ---------------------------------------------------------------------------
// per-op handlers
// ---------------------------------------------------------------------------

function opCreateKey(ctx, i, opDef) {
  const { userAccept, errors } = ctx
  const tmpId = opDef.tmpId
  const derivedFrom = uniqStrings(opDef.derivedFrom)
  const rawSupersedes = uniqStrings(opDef.supersedes ?? [])
  const rawContradicts = uniqStrings(opDef.contradicts ?? [])
  let ok = checkRefs(ctx, i, 'derivedFrom', derivedFrom, 'detail')
  ok = checkRefs(ctx, i, 'supersedes', rawSupersedes, 'key') && ok
  ok = checkRefs(ctx, i, 'contradicts', rawContradicts, 'key') && ok
  if (!ok) return { decision: 'reject', tmpId }
  if (derivedFrom.some((id) => isDeadRecord(getRecord(ctx.store, 'detail', id)))) return softReject(ctx, i, 'suppressed', { tmpId })
  if (checkSuppressionGate(ctx, i, 'create_key', opDef)) return { decision: 'reject', reasons: ['suppressed'], tmpId }
  // E4 (F5): `pin` is operator/UI-only. A model op may not create a pinned
  // record; the offending op is rejected (audit-visible) and never applied.
  if (opDef.pin === true) {
    ctx.warnings.push({
      code: 'pin-not-writable',
      opIndex: i,
      message: 'create_key cannot set pin: pin is an operator-only capability',
    })
    return { decision: 'reject', reasons: ['pin-not-writable'], tmpId }
  }
  // refs to dead (tombstoned/archived) old keys are ignored and never changed
  const supersedes = rawSupersedes.filter((id) => !isDeadRecord(getRecord(ctx.store, 'key', id)))
  const contradicts = rawContradicts.filter((id) => !isDeadRecord(getRecord(ctx.store, 'key', id)))
  const statement = String(opDef.statement).trim()
  if (!statementSupported(statement, derivedFrom, ctx.store)) {
    opError(errors, i, 'unsupported-statement', `ops[${i}].statement has zero lexical overlap with the cited L1 details (${derivedFrom.join(', ')})`, { tmpId })
    return { decision: 'reject', tmpId }
  }
  const normalized = normalizeMemoryText(statement)
  const dup = findDuplicateKey(ctx.store, normalized)
  if (dup !== null) {
    const merged = uniqStrings([...(dup.derivedFrom ?? []), ...derivedFrom])
    const added = derivedFrom.filter((id) => !(dup.derivedFrom ?? []).includes(id))
    const fields = { derivedFrom: merged }
    if (added.length === 0) {
      ctx.warnings.push({ code: 'duplicate-no-new-evidence', message: `duplicate create_key for ${dup.id} added no new derivedFrom`, opIndex: i })
    } else if (dup.status !== 'active') {
      // P1-C: a contested/candidate key that receives genuinely new primary
      // support is reactivated instead of silently staying inert forever. A
      // demotion cannot be undone by re-citing old evidence: the new detail
      // must be primary AND substantively support the statement.
      const mergedEvidence = keyEvidence(ctx.store, {
        statement: dup.statement, derivedFrom: merged, createdRevision: dup.createdRevision,
      })
      const addedPrimary = mergedEvidence.primaryDetailIds.some((id) => added.includes(id))
      const reactivatable = mergedEvidence.details.length > 0 &&
        mergedEvidence.primaryDetails.length > 0 &&
        !mergedEvidence.untrustedOnly &&
        addedPrimary
      if (reactivatable) {
        Object.assign(fields, reactivationFields(ctx, {
          previousStatus: dup.status,
          reason: 'new-primary-evidence',
          evidenceAdded: added,
          previousCandidateReason: dup.candidateReason,
        }))
      }
    }
    markAccepted(ctx, fields, fields.status ?? dup.status)
    const effects = [
      { kind: 'set', collection: 'keys', id: dup.id, fields },
      { kind: 'alias', tmpId, id: dup.id },
    ]
    return {
      decision: 'accept',
      reasons: [],
      targetId: dup.id,
      tmpId,
      status: fields.status ?? dup.status,
      changes: {
        dedupedInto: dup.id,
        addDerivedFrom: added,
        reactivated: fields.status === 'active' && dup.status !== 'active',
      },
      effects: { accept: effects, review: effects },
    }
  }
  const oldKeys = supersedes.map((id) => getRecord(ctx.store, 'key', id))
  let bad = false
  for (const old of oldKeys) {
    if (!canTransition('key', old.status, 'superseded')) {
      opError(errors, i, 'invalid-transition', `ops[${i}].supersedes: key ${old.id} cannot transition ${old.status} -> superseded`, { ref: old.id })
      bad = true
    }
  }
  if (bad) return { decision: 'reject', tmpId }

  const supersedeSet = new Set(supersedes)
  const conflictMap = new Map()
  for (const cid of contradicts) {
    const old = getRecord(ctx.store, 'key', cid)
    if (old.status === 'active' && !supersedeSet.has(cid)) conflictMap.set(cid, old)
  }
  if (isNonEmptyString(opDef.subjectKey)) {
    for (const old of ctx.store.keys) {
      if (old.status !== 'active' || supersedeSet.has(old.id)) continue
      if (old.subjectKey === opDef.subjectKey && normalizeMemoryText(old.statement) !== normalized) conflictMap.set(old.id, old)
    }
  }

  const ev = keyEvidence(ctx.store, { statement, derivedFrom, createdRevision: ctx.createdRevision })
  const primaryOk = ev.primaryDetails.length > 0
  const untrusted = ev.untrustedOnly
  const eligible = primaryOk && !untrusted
  const gate = supersedeGate(ctx, {
    layer: 'key',
    oldRecords: oldKeys,
    newEvidence: ev,
    reason: opDef.reason,
    userAccept,
    oldTextOf: (old) => `${old.statement ?? ''}\n${old.title ?? ''}`,
    newText: `${statement}\n${opDef.title ?? ''}`,
  })

  const reasons = []
  let decision = 'accept'
  let finalStatus = eligible ? 'active' : 'candidate'
  let draftStatus = finalStatus
  let finalUserAccepted = false
  if (!eligible) {
    decision = 'review'
    addReason(reasons, untrusted
      ? 'untrusted-evidence'
      : (ev.anyPrimaryDetails > 0 ? 'primary-evidence-not-supporting' : 'checkpoint-only-evidence'))
  }
  if (gate.blocked.length > 0) {
    decision = 'review'
    for (const blocked of gate.blocked) addReason(reasons, blocked.reason)
    if (draftStatus === 'active') draftStatus = 'candidate'
  }
  if (conflictMap.size > 0 && !userAccept) {
    decision = 'review'
    addReason(reasons, 'unresolved-conflict')
    draftStatus = 'contested'
  }
  if (userAccept) {
    decision = 'accept'
    reasons.length = 0
    finalStatus = 'active'
    draftStatus = 'active'
    // P1-A: every accepted create that becomes active records the acceptance,
    // not only the under-evidenced ones.
    finalUserAccepted = finalStatus === 'active'
  }

  const recordId = allocId(ctx, 'key')
  const scope = normalizeScopeSafe(ctx, i, opDef.scope ?? { level: 'global' })
  if (scope === null) return { decision: 'reject', tmpId }
  const tags = uniqStrings(opDef.tags ?? [])
  const title = isNonEmptyString(opDef.title) ? opDef.title.trim() : defaultTitle([statement])
  const baseFields = (status, accepted, contradictsList) => {
    const fields = {
      title,
      scope,
      tags,
      status,
      statement,
      derivedFrom,
      kind: opDef.kind,
      importance: opDef.importance ?? 3,
      subjectKey: opDef.subjectKey,
      profileSection: opDef.profileSection,
      contradicts: contradictsList,
      trust: untrusted ? 'untrusted' : 'standard',
    }
    const record = makeKey(fields, { id: recordId, revision: ctx.createdRevision, now: ctx.now, generatedBy: ctx.generatedBy })
    if (accepted) Object.assign(record, userAcceptedFields(ctx))
    return record
  }
  const draftContradicts = uniqStrings([
    ...contradicts,
    ...gate.blocked.map((blocked) => blocked.old.id),
    ...conflictMap.keys(),
  ])
  const finalRecord = baseFields(finalStatus, finalUserAccepted, contradicts)
  const draftRecord = baseFields(draftStatus, false, draftContradicts)

  const acceptEffects = [{ kind: 'append', collection: 'keys', record: finalRecord, tmpId }]
  const supersedeInAccept = uniqStrings([...oldKeys.map((old) => old.id), ...conflictMap.keys()])
  for (const oldId of supersedeInAccept) {
    acceptEffects.push({ kind: 'set', collection: 'keys', id: oldId, fields: { status: 'superseded', supersededBy: recordId } })
  }
  const reviewEffects = [{ kind: 'append', collection: 'keys', record: draftRecord, tmpId }]
  if (decision !== 'accept') {
    for (const old of gate.allowed) {
      reviewEffects.push({ kind: 'set', collection: 'keys', id: old.id, fields: { status: 'superseded', supersededBy: recordId } })
    }
  }

  return {
    decision,
    reasons,
    targetId: recordId,
    tmpId,
    status: decision === 'accept' ? finalStatus : draftStatus,
    changes: {
      create: { collection: 'keys', id: recordId, tmpId, status: finalStatus, userAccepted: finalUserAccepted || undefined },
      superseded: decision === 'accept' ? supersedeInAccept : gate.allowed.map((old) => old.id),
      draftStatus,
      contradicts: draftContradicts,
    },
    effects: { accept: acceptEffects, review: decision === 'accept' ? acceptEffects : reviewEffects },
  }
}

function opUpdateKey(ctx, i, opDef) {
  const { userAccept, errors } = ctx
  const target = getRecord(ctx.store, 'key', opDef.id)
  if (target === null) {
    opError(errors, i, 'dangling-reference', `ops[${i}].id references missing key ${opDef.id}`)
    return { decision: 'reject' }
  }
  if (isRevivalBlocked(target)) return softReject(ctx, i, 'suppressed')
  if (checkSuppressionGate(ctx, i, 'update_key', opDef)) return { decision: 'reject', reasons: ['suppressed'] }
  const updates = {}
  if (opDef.statement !== undefined) updates.statement = String(opDef.statement).trim()
  if (opDef.title !== undefined) updates.title = String(opDef.title).trim()
  if (opDef.tags !== undefined) updates.tags = uniqStrings(opDef.tags)
  if (opDef.subjectKey !== undefined) updates.subjectKey = String(opDef.subjectKey).trim()
  if (opDef.importance !== undefined) updates.importance = opDef.importance
  if (opDef.kind !== undefined) updates.kind = opDef.kind
  if (opDef.profileSection !== undefined) updates.profileSection = opDef.profileSection
  let derivedFrom = uniqStrings(target.derivedFrom ?? [])
  if (opDef.derivedFrom !== undefined) {
    const refs = uniqStrings(opDef.derivedFrom)
    if (!checkRefs(ctx, i, 'derivedFrom', refs, 'detail')) return { decision: 'reject' }
    if (refs.some((id) => isDeadRecord(getRecord(ctx.store, 'detail', id)))) return softReject(ctx, i, 'suppressed')
    derivedFrom = uniqStrings([...derivedFrom, ...refs])
  }
  const kind = updates.kind ?? target.kind
  const profileSection = updates.profileSection ?? target.profileSection
  if (kind === 'profile' && !PROFILE_SECTIONS.includes(profileSection)) {
    opError(errors, i, 'profile-section-required', `ops[${i}]: profile keys require profileSection`)
    return { decision: 'reject' }
  }
  if (updates.statement !== undefined && !statementSupported(updates.statement, derivedFrom, ctx.store)) {
    opError(errors, i, 'unsupported-statement', `ops[${i}].statement has zero lexical overlap with the cited/retained L1 details`)
    return { decision: 'reject' }
  }
  const updated = { ...clone(target), ...updates, derivedFrom }

  const conflictMap = new Map()
  if (target.status === 'active' && isNonEmptyString(updated.subjectKey)) {
    for (const old of ctx.store.keys) {
      if (old.id === target.id || old.status !== 'active') continue
      if (old.subjectKey === updated.subjectKey && normalizeMemoryText(old.statement) !== normalizeMemoryText(updated.statement)) conflictMap.set(old.id, old)
    }
  }
  const ev = keyEvidence(ctx.store, { statement: updated.statement, derivedFrom, createdRevision: target.createdRevision })
  const targetAccepted = target.userAccepted === true || target.migrationAccepted === true
  const activeOkNoUser = (ev.primaryDetails.length > 0 || targetAccepted) && (!ev.untrustedOnly || targetAccepted)

  const reasons = []
  let decision = 'accept'
  let draftStatus = target.status
  if (target.status === 'active' && !activeOkNoUser) {
    decision = 'review'
    addReason(reasons, ev.untrustedOnly
      ? 'untrusted-evidence'
      : (targetAccepted ? 'checkpoint-only-evidence' : (ev.anyPrimaryDetails > 0 ? 'primary-evidence-not-supporting' : 'checkpoint-only-evidence')))
    draftStatus = 'candidate'
  }
  if (target.status === 'active' && conflictMap.size > 0 && !userAccept) {
    decision = 'review'
    addReason(reasons, 'unresolved-conflict')
    draftStatus = 'contested'
  }
  const anchorDropped = updates.statement !== undefined ? missingAnchors(target.statement ?? '', updates.statement) : []
  if (anchorDropped.length > 0 && !isNonEmptyString(opDef.reason) && !userAccept) {
    decision = 'review'
    addReason(reasons, 'anchor-review')
  }
  // E4 (F5) + P2: a protected record may never have its semantic content,
  // its scope, or its evidence-graph applicability rewritten automatically.
  // Only explicit user acceptance confirms such an update.
  const targetProtected = isProtectedRecord(target)
  const derivedAdded = derivedFrom.filter((id) => !(target.derivedFrom ?? []).includes(id))
  const scopeChanged = updates.scope !== undefined && !sameFieldValue(updates.scope, target.scope)
  if (targetProtected && !userAccept &&
      (semanticChange(target, updates, 'key') || scopeChanged || derivedAdded.length > 0)) {
    decision = 'review'
    addReason(reasons, 'protected-update')
  }
  if (userAccept) {
    decision = 'accept'
    reasons.length = 0
  }
  const finalFields = { ...updates, derivedFrom }
  if (target.status === 'active') {
    if (userAccept) {
      finalFields.status = 'active'
    } else if (!activeOkNoUser) {
      finalFields.status = 'candidate'
    } else if (conflictMap.size > 0) {
      finalFields.status = 'active'
    }
  }
  // P1-A: any accepted update that leaves the record active records the
  // operator's acceptance (not only evidence-deficient / protected targets).
  markAccepted(ctx, finalFields, finalFields.status ?? target.status)
  const reviewFields = { ...updates, derivedFrom }
  if (target.status === 'active') reviewFields.status = draftStatus

  const acceptEffects = [{ kind: 'set', collection: 'keys', id: target.id, fields: finalFields }]
  for (const oldId of conflictMap.keys()) {
    acceptEffects.push({ kind: 'set', collection: 'keys', id: oldId, fields: { status: 'superseded', supersededBy: target.id } })
  }
  const reviewEffects = decision === 'accept'
    ? acceptEffects
    : [{ kind: 'set', collection: 'keys', id: target.id, fields: reviewFields }]
  const finalStatus = finalFields.status ?? target.status
  const reviewStatus = reviewFields.status ?? target.status
  return {
    decision,
    reasons,
    targetId: target.id,
    ...(targetProtected ? { protectedTarget: true } : {}),
    status: decision === 'accept' ? finalStatus : reviewStatus,
    changes: {
      update: {
        id: target.id,
        fields: Object.keys(updates),
        derivedFromAdded: derivedAdded,
        scopeChanged,
        anchorsDropped: anchorDropped,
        protectedTarget: targetProtected,
      },
      superseded: decision === 'accept' ? [...conflictMap.keys()] : [],
    },
    effects: { accept: acceptEffects, review: decision === 'accept' ? acceptEffects : reviewEffects },
  }
}

function opMergeKey(ctx, i, opDef) {
  const { userAccept, errors } = ctx
  const target = getRecord(ctx.store, 'key', opDef.target)
  if (target === null) {
    opError(errors, i, 'dangling-reference', `ops[${i}].target references missing key ${opDef.target}`)
    return { decision: 'reject' }
  }
  if (isRevivalBlocked(target)) return softReject(ctx, i, 'suppressed')
  const rawFromIds = uniqStrings(opDef.from)
  if (rawFromIds.length === 0) {
    opError(errors, i, 'missing-field', `ops[${i}].from must not be empty`)
    return { decision: 'reject' }
  }
  let ok = checkRefs(ctx, i, 'from', rawFromIds, 'key')
  if (rawFromIds.includes(target.id)) {
    opError(errors, i, 'self-merge', `ops[${i}].from cannot include target ${target.id}`)
    ok = false
  }
  const extraDerived = uniqStrings(opDef.derivedFrom ?? [])
  ok = checkRefs(ctx, i, 'derivedFrom', extraDerived, 'detail') && ok
  if (!ok) return { decision: 'reject' }
  // dead from keys are ignored (never merged or changed); if nothing live remains, soft-reject
  const fromIds = rawFromIds.filter((id) => !isRevivalBlocked(getRecord(ctx.store, 'key', id)))
  if (fromIds.length === 0 || extraDerived.some((id) => isDeadRecord(getRecord(ctx.store, 'detail', id)))) {
    return softReject(ctx, i, 'suppressed')
  }
  if (checkSuppressionGate(ctx, i, 'merge_key', opDef)) return { decision: 'reject', reasons: ['suppressed'] }
  const fromKeys = fromIds.map((id) => getRecord(ctx.store, 'key', id))
  const protectedFrom = fromKeys.filter((key) => isProtectedRecord(key))
  const targetText = `${target.statement ?? ''}\n${target.title ?? ''}`
  const dropped = []
  for (const from of fromKeys) dropped.push(...missingAnchors(from.statement ?? '', targetText))
  const reasons = []
  let decision = 'accept'
  const targetProtected = isProtectedRecord(target)
  if (protectedFrom.length > 0 && !userAccept) {
    decision = 'review'
    addReason(reasons, 'protected-supersede')
  }
  // P2: merging rewrites the target's evidence graph (derivedFrom/tags/
  // mergedFrom) and supersedes the source keys; a protected target requires
  // explicit confirmation just like a protected content update.
  if (targetProtected && !userAccept) {
    decision = 'review'
    addReason(reasons, 'protected-update')
  }
  if (dropped.length > 0 && !isNonEmptyString(opDef.reason) && !userAccept) {
    decision = 'review'
    addReason(reasons, 'anchor-review')
  }
  const mergedDerived = uniqStrings([
    ...(target.derivedFrom ?? []),
    ...fromKeys.flatMap((key) => key.derivedFrom ?? []),
    ...extraDerived,
  ])
  const mergedTags = uniqStrings([...(target.tags ?? []), ...fromKeys.flatMap((key) => key.tags ?? [])])
  const mergedFrom = uniqStrings([...(target.mergedFrom ?? []), ...fromIds])
  const targetFields = { derivedFrom: mergedDerived, tags: mergedTags, mergedFrom }
  // P1-A: an accepted merge into an active target records the operator's
  // acceptance on the target so later model updates go through review.
  markAccepted(ctx, targetFields, target.status)
  const effects = [
    { kind: 'set', collection: 'keys', id: target.id, fields: targetFields },
    ...fromIds.map((id) => ({ kind: 'set', collection: 'keys', id, fields: { status: 'superseded', supersededBy: target.id } })),
  ]
  return {
    decision,
    reasons,
    targetId: target.id,
    ...(protectedFrom.length > 0 || targetProtected ? { protectedTarget: true } : {}),
    status: target.status,
    changes: {
      merge: { target: target.id, from: fromIds, mergedFrom, derivedFrom: extraDerived, tags: mergedTags, anchorsDropped: dropped },
    },
    effects: { accept: effects, review: effects },
  }
}

function opCreateExperience(ctx, i, opDef) {
  const { userAccept, config, errors } = ctx
  const tmpId = opDef.tmpId
  const derivedFrom = uniqStrings(opDef.derivedFrom)
  const rawSupersedes = uniqStrings(opDef.supersedes ?? [])
  let ok = checkRefs(ctx, i, 'derivedFrom', derivedFrom, 'key')
  ok = checkRefs(ctx, i, 'supersedes', rawSupersedes, 'experience') && ok
  if (!ok) return { decision: 'reject', tmpId }
  if (derivedFrom.some((id) => isDeadRecord(getRecord(ctx.store, 'key', id)))) return softReject(ctx, i, 'suppressed', { tmpId })
  if (checkSuppressionGate(ctx, i, 'create_experience', opDef)) return { decision: 'reject', reasons: ['suppressed'], tmpId }
  const supersedes = rawSupersedes.filter((id) => !isDeadRecord(getRecord(ctx.store, 'experience', id)))
  const minL2 = config.validation.minL2Sources
  if (derivedFrom.length < minL2) {
    opError(errors, i, 'l3-insufficient-l2', `ops[${i}].derivedFrom cites ${derivedFrom.length} distinct keys; at least ${minL2} are required`, { tmpId })
    return { decision: 'reject', tmpId }
  }
  const scope = normalizeScopeSafe(ctx, i, opDef.scope ?? { level: 'global' })
  if (scope === null) return { decision: 'reject', tmpId }
  const context = buildDerivedContext(ctx.store, derivedFrom)
  const situation = String(opDef.situation).trim()
  const insight = String(opDef.insight).trim()
  const outcome = String(opDef.outcome).trim()
  const limits = String(opDef.limits).trim()
  const action = typeof opDef.action === 'string' ? opDef.action.trim() : undefined
  const title = isNonEmptyString(opDef.title) ? opDef.title.trim() : defaultTitle([insight, situation])
  const tags = uniqStrings(opDef.tags ?? [])

  const oldRecords = supersedes.map((id) => getRecord(ctx.store, 'experience', id))
  let bad = false
  for (const old of oldRecords) {
    if (!canTransition('experience', old.status, 'superseded')) {
      opError(errors, i, 'invalid-transition', `ops[${i}].supersedes: experience ${old.id} cannot transition ${old.status} -> superseded`, { ref: old.id })
      bad = true
    }
  }
  if (bad) return { decision: 'reject', tmpId }

  const dup = findDuplicateExperience(ctx.store, context.contextKey, normalizeMemoryText(insight))
  if (dup !== null) {
    const merged = uniqStrings([...(dup.derivedFrom ?? []), ...derivedFrom])
    const added = derivedFrom.filter((id) => !(dup.derivedFrom ?? []).includes(id))
    let fields = { derivedFrom: merged }
    let promoted = false
    let promotedDerivedFrom = []
    if (added.length === 0) {
      ctx.warnings.push({ code: 'duplicate-no-new-evidence', message: `duplicate create_experience for ${dup.id} added no new derivedFrom`, opIndex: i })
    } else if (dup.status !== 'active') {
      // P1-C: a contested/candidate L3 is reactivated when new evidence makes
      // it activatable again. Demoted lower keys that no longer count are
      // dropped from derivedFrom so the active invariant holds; the new
      // evidence must itself include a live primary-rooted key.
      const liveMerged = liveKeyRefs(ctx.store, merged)
      const probe = { ...clone(dup), derivedFrom: liveMerged }
      const mergedEvidence = l3Evidence(ctx.store, probe)
      const addedLivePrimary = added.some((id) => {
        const key = getRecord(ctx.store, 'key', id)
        return key !== null && isLiveUpperRecord(ctx.store, 'key', key) &&
          activationEvidenceForRecord(ctx.store, 'key', key).primaryDetails.length > 0
      })
      const activatable = liveMerged.length >= config.validation.minL2Sources &&
        mergedEvidence.liveDerivedCount >= config.validation.minL2Sources &&
        mergedEvidence.primaryFamilies.length >= 2 &&
        mergedEvidence.inactiveDerivedIds.length === 0 &&
        !mergedEvidence.untrustedOnly &&
        addedLivePrimary
      if (activatable) {
        promotedDerivedFrom = liveMerged
        fields = {
          derivedFrom: liveMerged,
          context: buildDerivedContext(ctx.store, liveMerged),
          ...reactivationFields(ctx, {
            previousStatus: dup.status,
            reason: 'new-primary-evidence',
            evidenceAdded: added,
            previousCandidateReason: dup.candidateReason,
          }),
        }
        promoted = true
      }
    }
    markAccepted(ctx, fields, promoted ? 'active' : dup.status)
    const effects = [
      { kind: 'set', collection: 'experiences', id: dup.id, fields },
      { kind: 'alias', tmpId, id: dup.id },
    ]
    return {
      decision: 'accept',
      reasons: [],
      targetId: dup.id,
      tmpId,
      status: promoted ? 'active' : dup.status,
      changes: {
        dedupedInto: dup.id,
        addDerivedFrom: added,
        droppedInactiveDerivedFrom: promoted ? (dup.derivedFrom ?? []).filter((id) => !promotedDerivedFrom.includes(id)) : [],
        reactivated: promoted,
      },
      effects: { accept: effects, review: effects },
    }
  }

  const recordId = allocId(ctx, 'experience')
  const makeRecordWith = (status, trust) => makeExperience({
    title, scope, tags, status, derivedFrom, situation, insight, outcome, limits, action, context, trust,
  }, { id: recordId, revision: ctx.createdRevision, now: ctx.now, generatedBy: ctx.generatedBy })
  const probe = makeRecordWith('candidate', 'standard')
  const ev = l3Evidence(ctx.store, probe)
  const eligible = derivedFrom.length >= minL2 && ev.primaryFamilies.length >= 2 && !ev.untrustedOnly && ev.inactiveDerivedIds.length === 0
  const gate = supersedeGate(ctx, {
    layer: 'experience',
    oldRecords,
    newEvidence: ev,
    reason: undefined,
    userAccept,
    oldTextOf: (old) => joinTextFields(old, L3_TEXT_FIELDS),
    newText: joinTextFields({ situation, insight, outcome, action, limits }, L3_TEXT_FIELDS),
  })
  const reasons = []
  let decision = 'accept'
 // it does waive supersede/anchor reviews when the L3 itself is eligible.
  // E4/A8: user confirmation can NEVER make an under-evidenced L3 active
  // (store invariant). Evidence insufficiency alone therefore must not open a
  // pending review — that created the `nothing-acceptable` dead end. The
  // candidate is stored directly and flagged `candidateReason`; candidates are
  // inert (never injected, never evidence).
  if (!eligible) {
    addReason(reasons, ev.untrustedOnly ? 'untrusted-evidence' : 'low-confidence')
    if (ev.inactiveDerivedIds.length > 0) addReason(reasons, 'l3-inactive-source')
  }
  if (gate.blocked.length > 0) {
    // Only an eligible L3 can supersede older records, so only then does a
    // blocked supersede/anchor gate need explicit user confirmation. An
    // under-evidenced candidate supersedes nothing; keep the reasons for audit.
    if (eligible) decision = 'review'
    for (const blocked of gate.blocked) addReason(reasons, blocked.reason)
  }
  if (userAccept && eligible) {
    decision = 'accept'
    reasons.length = 0
  }
  const finalStatus = eligible ? 'active' : 'candidate'
  const reviewStatus = eligible && decision === 'review' ? 'candidate' : finalStatus
  const userAccepted = finalStatus === 'active' && ctx.userAccept === true && decision === 'accept'
  const trust = ev.untrustedOnly ? 'untrusted' : 'standard'
  const withAcceptance = (record, accepted, candidate) => {
    if (accepted) Object.assign(record, userAcceptedFields(ctx))
    if (candidate) record.candidateReason = ev.untrustedOnly ? 'untrusted-evidence' : 'insufficient-evidence'
    return record
  }
  const finalRecord = withAcceptance(makeRecordWith(finalStatus, trust), userAccepted, !eligible)
  const draftRecord = withAcceptance(makeRecordWith(reviewStatus, trust), false, !eligible)

  const acceptEffects = [{ kind: 'append', collection: 'experiences', record: finalRecord, tmpId }]
  const supersedeInAccept = decision !== 'accept'
    ? gate.allowed
    : (finalStatus === 'active' ? oldRecords : [])
  for (const old of supersedeInAccept) {
    acceptEffects.push({ kind: 'set', collection: 'experiences', id: old.id, fields: { status: 'superseded', supersededBy: recordId } })
  }
  const reviewEffects = [{ kind: 'append', collection: 'experiences', record: draftRecord, tmpId }]
  if (decision !== 'accept') {
    for (const old of gate.allowed) {
      reviewEffects.push({ kind: 'set', collection: 'experiences', id: old.id, fields: { status: 'superseded', supersededBy: recordId } })
    }
  }

  return {
    decision,
    reasons,
    targetId: recordId,
    tmpId,
    status: decision === 'accept' ? finalStatus : reviewStatus,
    changes: {
      create: { collection: 'experiences', id: recordId, tmpId, status: finalStatus, contextKey: context.contextKey },
      primaryFamilies: ev.primaryFamilies,
      superseded: decision === 'accept' ? supersedeInAccept.map((old) => old.id) : gate.allowed.map((old) => old.id),
      draftStatus: reviewStatus,
      autoCandidate: finalStatus === 'candidate' && decision === 'accept',
    },
    effects: { accept: acceptEffects, review: decision === 'accept' ? acceptEffects : reviewEffects },
  }
}

function opUpdateExperience(ctx, i, opDef) {
  const { userAccept, config, errors } = ctx
  const target = getRecord(ctx.store, 'experience', opDef.id)
  if (target === null) {
    opError(errors, i, 'dangling-reference', `ops[${i}].id references missing experience ${opDef.id}`)
    return { decision: 'reject' }
  }
  if (isRevivalBlocked(target)) return softReject(ctx, i, 'suppressed')
  if (checkSuppressionGate(ctx, i, 'update_experience', opDef)) return { decision: 'reject', reasons: ['suppressed'] }
  const updates = {}
  for (const field of ['situation', 'insight', 'outcome', 'limits']) {
    if (opDef[field] !== undefined) updates[field] = String(opDef[field]).trim()
  }
  if (opDef.action !== undefined) updates.action = String(opDef.action).trim()
  if (opDef.title !== undefined) updates.title = String(opDef.title).trim()
  if (opDef.scope !== undefined) {
    const scope = normalizeScopeSafe(ctx, i, opDef.scope)
    if (scope === null) return { decision: 'reject' }
    updates.scope = scope
  }
  if (opDef.tags !== undefined) updates.tags = uniqStrings(opDef.tags)
  let derivedFrom = uniqStrings(target.derivedFrom ?? [])
  if (opDef.derivedFrom !== undefined) {
    const refs = uniqStrings(opDef.derivedFrom)
    if (!checkRefs(ctx, i, 'derivedFrom', refs, 'key')) return { decision: 'reject' }
    if (refs.some((id) => isDeadRecord(getRecord(ctx.store, 'key', id)))) return softReject(ctx, i, 'suppressed')
    derivedFrom = uniqStrings([...derivedFrom, ...refs])
  }
  // E3: model-supplied context updates are ignored; context is derived from
  // the (possibly extended) supporting primary evidence.
  const context = buildDerivedContext(ctx.store, derivedFrom)
  const updated = { ...clone(target), ...updates, derivedFrom, context }

  const normalizedInsight = normalizeMemoryText(updated.insight ?? '')
  const dup = ctx.store.experiences.find((experience) =>
    experience.id !== target.id &&
    ['active', 'candidate', 'contested'].includes(experience.status) &&
    experience.context?.contextKey === context.contextKey &&
    normalizeMemoryText(experience.insight) === normalizedInsight)
  const ev = l3Evidence(ctx.store, updated)
  const evidenceOk = derivedFrom.length >= config.validation.minL2Sources && ev.primaryFamilies.length >= 2 && !ev.untrustedOnly && ev.inactiveDerivedIds.length === 0

  const reasons = []
  let decision = 'accept'
  if (target.status === 'active' && !evidenceOk) {
    // E4/A8: no user action can activate an under-evidenced L3, and silently
    // demoting a live record on a model rewrite is unsafe. Reject this op (the
    // active record stays untouched) instead of opening an un-acceptable review.
    ctx.warnings.push({
      code: 'l3-evidence-regression',
      opIndex: i,
      message: `ops[${i}] would demote active experience ${target.id}: activation evidence is no longer satisfied`,
    })
    return { decision: 'reject', reasons: ['l3-evidence-regression'], targetId: target.id }
  }
  if (dup !== undefined && !userAccept) {
    decision = 'review'
    addReason(reasons, 'duplicate-experience')
  }
  const anchorDropped = missingAnchors(joinTextFields(target, L3_TEXT_FIELDS), joinTextFields(updated, L3_TEXT_FIELDS))
  if (anchorDropped.length > 0 && !isNonEmptyString(opDef.reason) && !userAccept) {
    decision = 'review'
    addReason(reasons, 'anchor-review')
  }
  // E4 (F5) + P2: protected records may not have their semantic content,
  // scope or evidence-graph applicability rewritten automatically; only
  // explicit user acceptance may accept the review.
  const targetProtected = isProtectedRecord(target)
  const derivedAdded = derivedFrom.filter((id) => !(target.derivedFrom ?? []).includes(id))
  const scopeChanged = updates.scope !== undefined && !sameFieldValue(updates.scope, target.scope)
  const contextChanged = context.contextKey !== target.context?.contextKey
  if (targetProtected && !userAccept &&
      (semanticChange(target, updates, 'experience') || scopeChanged || contextChanged || derivedAdded.length > 0)) {
    decision = 'review'
    addReason(reasons, 'protected-update')
  }
  if (userAccept) {
    decision = 'accept'
    reasons.length = 0
  }
  const finalFields = { ...updates, derivedFrom, context }
  // P1-A: accepted updates that leave the record active record the operator
  // acceptance so a later model rewrite goes through review.
  markAccepted(ctx, finalFields, target.status)
  const effects = [{ kind: 'set', collection: 'experiences', id: target.id, fields: finalFields }]
  const finalStatus = finalFields.status ?? target.status
  return {
    decision,
    reasons,
    targetId: target.id,
    ...(targetProtected ? { protectedTarget: true } : {}),
    status: finalStatus,
    changes: {
      update: {
        id: target.id,
        fields: Object.keys(updates),
        derivedFromAdded: derivedAdded,
        contextChanged,
        scopeChanged,
        anchorsDropped: anchorDropped,
        duplicateOf: dup?.id,
        protectedTarget: targetProtected,
      },
    },
    effects: { accept: effects, review: decision === 'accept' ? effects : effects },
  }
}

function opCreateCapability(ctx, i, opDef) {
  const { userAccept, errors } = ctx
  const tmpId = opDef.tmpId
  const derivedFrom = uniqStrings(opDef.derivedFrom)
  const rawSupersedes = uniqStrings(opDef.supersedes ?? [])
  let ok = checkRefs(ctx, i, 'derivedFrom', derivedFrom, 'experience')
  // supersedes on a capability targets OLD CAPABILITIES (the patch schema
  // validates it against OP_TARGET_LAYER 'capability'). Using the experience
  // layer here previously made the gate compare L4 evidence against L3
  // evidence and transitioned the wrong collection.
  ok = checkRefs(ctx, i, 'supersedes', rawSupersedes, 'capability') && ok
  if (!ok) return { decision: 'reject', tmpId }
  if (derivedFrom.some((id) => isDeadRecord(getRecord(ctx.store, 'experience', id)))) return softReject(ctx, i, 'suppressed', { tmpId })
  if (checkSuppressionGate(ctx, i, 'create_capability', opDef)) return { decision: 'reject', reasons: ['suppressed'], tmpId }
  const supersedes = rawSupersedes.filter((id) => !isDeadRecord(getRecord(ctx.store, 'capability', id)))
  // E3: model-supplied validations never exist on a new capability. Only the
  // plugin/operator validation helper may append operator-signed validations.
  const validations = []
  const oldRecords = supersedes.map((id) => getRecord(ctx.store, 'capability', id))
  let bad = false
  for (const old of oldRecords) {
    if (!canTransition('capability', old.status, 'superseded')) {
      opError(errors, i, 'invalid-transition', `ops[${i}].supersedes: capability ${old.id} cannot transition ${old.status} -> superseded`, { ref: old.id })
      bad = true
    }
  }
  if (bad) return { decision: 'reject', tmpId }
  const scope = normalizeScopeSafe(ctx, i, opDef.scope ?? { level: 'global' })
  if (scope === null) return { decision: 'reject', tmpId }

  const recordId = allocId(ctx, 'capability')
  const title = isNonEmptyString(opDef.title) ? opDef.title.trim() : defaultTitle([opDef.principle, opDef.trigger])
  const tags = uniqStrings(opDef.tags ?? [])
  const baseInput = {
    title, scope, tags, derivedFrom,
    principle: String(opDef.principle).trim(),
    trigger: String(opDef.trigger).trim(),
    guardrails: Array.isArray(opDef.guardrails) ? opDef.guardrails.map((item) => String(item).trim()) : String(opDef.guardrails).trim(),
    limits: String(opDef.limits).trim(),
    validations,
    procedure: Array.isArray(opDef.procedure) ? opDef.procedure.map((item) => String(item).trim()) : undefined,
  }
  const makeRecordWith = (status, trust, accepted) => {
    const record = makeCapability({ ...baseInput, status, trust }, { id: recordId, revision: ctx.createdRevision, now: ctx.now, generatedBy: ctx.generatedBy })
    if (accepted) Object.assign(record, userAcceptedFields(ctx))
    return record
  }
  const probe = makeRecordWith('candidate', 'standard', false)
  const check = checkCapabilityEvidence(ctx.store, probe)
  const ev = capabilityEvidence(ctx.store, probe)
  const untrusted = ev.untrustedOnly || check.reasons.some((item) => item.code === 'l3-untrusted')
  const autoOk = check.ok && !ev.untrustedOnly
  const gate = supersedeGate(ctx, {
    layer: 'capability',
    oldRecords,
    newEvidence: ev,
    reason: undefined,
    userAccept,
    oldTextOf: (old) => joinTextFields(old, L4_TEXT_FIELDS),
    newText: joinTextFields(baseInput, L4_TEXT_FIELDS),
  })
  const reasons = []
  let decision = 'accept'
  const canUserActivate = userAccept && check.structuralOk && !ev.untrustedOnly
  if (!check.structuralOk) {
    // E4/A8: no user action can activate a structurally invalid L4, so evidence
    // insufficiency alone must not open an un-acceptable pending review. The
    // inert candidate is stored directly and flagged `candidateReason`.
    addReason(reasons, untrusted ? 'untrusted-evidence' : 'l4-insufficient-evidence')
  } else if (!autoOk) {
    decision = 'review'
    addReason(reasons, 'l4-no-cross-context')
  }
  if (gate.blocked.length > 0) {
    if (check.structuralOk) decision = 'review'
    for (const blocked of gate.blocked) addReason(reasons, blocked.reason)
  }
  if (canUserActivate) {
    decision = 'accept'
    reasons.length = 0
  }
  const finalStatus = (autoOk || canUserActivate) ? 'active' : 'candidate'
  const reviewStatus = decision === 'accept' ? finalStatus : 'candidate'
  // P1-A: any accepted L4 that ends up active records the acceptance (also
  // when it was already autoOk and the user confirmed it in review).
  const finalUserAccepted = userAccept === true && decision === 'accept' && finalStatus === 'active'
  const trust = untrusted ? 'untrusted' : 'standard'
  const withAcceptance = (record, accepted, candidate) => {
    if (accepted) Object.assign(record, userAcceptedFields(ctx))
    if (candidate) record.candidateReason = untrusted ? 'untrusted-evidence' : 'insufficient-evidence'
    return record
  }
  const finalRecord = withAcceptance(makeRecordWith(finalStatus, trust, false), finalUserAccepted, !check.structuralOk)
  const draftRecord = withAcceptance(makeRecordWith(reviewStatus, trust, false), false, !check.structuralOk)

  const acceptEffects = [{ kind: 'append', collection: 'capabilities', record: finalRecord, tmpId }]
  const supersedeInAccept = decision !== 'accept'
    ? gate.allowed
    : (finalStatus === 'active' ? oldRecords : [])
  for (const old of supersedeInAccept) {
    acceptEffects.push({ kind: 'set', collection: 'capabilities', id: old.id, fields: { status: 'superseded', supersededBy: recordId } })
  }
  const reviewEffects = [{ kind: 'append', collection: 'capabilities', record: draftRecord, tmpId }]
  if (decision !== 'accept') {
    for (const old of gate.allowed) {
      reviewEffects.push({ kind: 'set', collection: 'capabilities', id: old.id, fields: { status: 'superseded', supersededBy: recordId } })
    }
  }
  return {
    decision,
    reasons,
    targetId: recordId,
    tmpId,
    status: decision === 'accept' ? finalStatus : reviewStatus,
    changes: {
      create: {
        collection: 'capabilities', id: recordId, tmpId, status: finalStatus,
        userAccepted: finalUserAccepted || undefined,
        distinctContexts: check.distinctContexts,
        migrated: check.migrated,
        autoCandidate: finalStatus === 'candidate' && decision === 'accept',
      },
      superseded: decision === 'accept' ? supersedeInAccept.map((old) => old.id) : gate.allowed.map((old) => old.id),
      draftStatus: reviewStatus,
    },
    effects: { accept: acceptEffects, review: decision === 'accept' ? acceptEffects : reviewEffects },
  }
}

function opUpdateCapability(ctx, i, opDef) {
  const { userAccept, errors } = ctx
  const target = getRecord(ctx.store, 'capability', opDef.id)
  if (target === null) {
    opError(errors, i, 'dangling-reference', `ops[${i}].id references missing capability ${opDef.id}`)
    return { decision: 'reject' }
  }
  if (isRevivalBlocked(target)) return softReject(ctx, i, 'suppressed')
  if (checkSuppressionGate(ctx, i, 'update_capability', opDef)) return { decision: 'reject', reasons: ['suppressed'] }
  const updates = {}
  if (opDef.principle !== undefined) updates.principle = String(opDef.principle).trim()
  if (opDef.trigger !== undefined) updates.trigger = String(opDef.trigger).trim()
  if (opDef.limits !== undefined) updates.limits = String(opDef.limits).trim()
  if (opDef.guardrails !== undefined) {
    updates.guardrails = Array.isArray(opDef.guardrails) ? opDef.guardrails.map((item) => String(item).trim()) : String(opDef.guardrails).trim()
  }
  if (opDef.procedure !== undefined) updates.procedure = opDef.procedure.map((item) => String(item).trim())
  if (opDef.title !== undefined) updates.title = String(opDef.title).trim()
  if (opDef.scope !== undefined) {
    const scope = normalizeScopeSafe(ctx, i, opDef.scope)
    if (scope === null) return { decision: 'reject' }
    updates.scope = scope
  }
  if (opDef.tags !== undefined) updates.tags = uniqStrings(opDef.tags)
  let derivedFrom = uniqStrings(target.derivedFrom ?? [])
  if (opDef.derivedFrom !== undefined) {
    const refs = uniqStrings(opDef.derivedFrom)
    if (!checkRefs(ctx, i, 'derivedFrom', refs, 'experience')) return { decision: 'reject' }
    if (refs.some((id) => isDeadRecord(getRecord(ctx.store, 'experience', id)))) return softReject(ctx, i, 'suppressed')
    derivedFrom = uniqStrings([...derivedFrom, ...refs])
  }
  // E3: update_capability never adds/changes validations; existing operator
  // validations are preserved untouched. A candidate cannot be promoted by
  // rewriting validation data (transition uses the same evidence predicate).
  const validations = [...(target.validations ?? [])]
  const updated = { ...clone(target), ...updates, derivedFrom, validations }
  const check = checkCapabilityEvidence(ctx.store, updated)
  const ev = capabilityEvidence(ctx.store, updated)
  const untrusted = ev.untrustedOnly || check.reasons.some((item) => item.code === 'l3-untrusted')
  const activeOk = (check.ok || check.manualOk) && !ev.untrustedOnly

  const reasons = []
  let decision = 'accept'
  if (target.status === 'active' && !activeOk) {
    // E4/A8: an active L4 whose evidence no longer passes the activation
    // predicate cannot be fixed by user confirmation, and demoting a live
    // record on a model rewrite is unsafe. Reject; the record stays as-is.
    ctx.warnings.push({
      code: 'l4-evidence-regression',
      opIndex: i,
      message: `ops[${i}] would demote active capability ${target.id}: activation evidence is no longer satisfied`,
    })
    return { decision: 'reject', reasons: ['l4-evidence-regression'], targetId: target.id }
  }
  const anchorDropped = missingAnchors(joinTextFields(target, L4_TEXT_FIELDS), joinTextFields(updated, L4_TEXT_FIELDS))
  if (anchorDropped.length > 0 && !isNonEmptyString(opDef.reason) && !userAccept) {
    decision = 'review'
    addReason(reasons, 'anchor-review')
  }
  // E4 (F5) + P2: protected records are never rewritten automatically,
  // including scope and evidence-graph applicability changes.
  const targetProtected = isProtectedRecord(target)
  const derivedAdded = derivedFrom.filter((id) => !(target.derivedFrom ?? []).includes(id))
  const scopeChanged = updates.scope !== undefined && !sameFieldValue(updates.scope, target.scope)
  if (targetProtected && !userAccept &&
      (semanticChange(target, updates, 'capability') || scopeChanged || derivedAdded.length > 0)) {
    decision = 'review'
    addReason(reasons, 'protected-update')
  }
  if (userAccept) {
    decision = 'accept'
    reasons.length = 0
  }
  const finalFields = { ...updates, derivedFrom, validations }
  markAccepted(ctx, finalFields, target.status)
  const effects = [{ kind: 'set', collection: 'capabilities', id: target.id, fields: finalFields }]
  return {
    decision,
    reasons,
    targetId: target.id,
    ...(targetProtected ? { protectedTarget: true } : {}),
    status: finalFields.status ?? target.status,
    changes: {
      update: {
        id: target.id,
        fields: Object.keys(updates),
        derivedFromAdded: derivedAdded,
        scopeChanged,
        validationsAdded: 0,
        anchorsDropped: anchorDropped,
        protectedTarget: targetProtected,
      },
    },
    effects: { accept: effects, review: effects },
  }
}

function opTransition(ctx, i, opDef, layer) {
  const { userAccept, config, errors } = ctx
  const collection = COLLECTION[layer]
  const target = getRecord(ctx.store, layer, opDef.id)
  if (target === null) {
    opError(errors, i, 'dangling-reference', `ops[${i}].id references missing ${layer} ${opDef.id}`)
    return { decision: 'reject' }
  }
  const to = opDef.to
  const statuses = LAYER_META[layer].statuses
  if (!statuses.includes(to)) {
    opError(errors, i, 'invalid-status', `ops[${i}].to "${String(to)}" is not a valid ${layer} status (${statuses.join('|')})`)
    return { decision: 'reject' }
  }
  if (isDeadRecord(target) || (to === 'active' && isRevivalBlocked(target))) return softReject(ctx, i, 'suppressed')
  if (checkSuppressionGate(ctx, i, `transition_${layer}`, opDef)) return { decision: 'reject', reasons: ['suppressed'] }
  const reason = typeof opDef.reason === 'string' ? opDef.reason.trim() : ''
  if (reason.length === 0) {
    opError(errors, i, 'reason-required', `ops[${i}].reason is required`)
    return { decision: 'reject' }
  }
  if (to === 'superseded') {
    if (!isNonEmptyString(opDef.by)) {
      opError(errors, i, 'by-required', `ops[${i}].by is required when to is "superseded"`)
      return { decision: 'reject' }
    }
    const byRecord = getRecord(ctx.store, layer, opDef.by)
    if (byRecord === null) {
      opError(errors, i, 'dangling-reference', `ops[${i}].by references missing ${layer} ${opDef.by}`)
      return { decision: 'reject' }
    }
    if (isRevivalBlocked(byRecord)) return softReject(ctx, i, 'suppressed')
    if (opDef.by === target.id) {
      opError(errors, i, 'invalid-by', `ops[${i}].by cannot be the record itself`)
      return { decision: 'reject' }
    }
  } else if (opDef.by !== undefined) {
    opError(errors, i, 'invalid-by', `ops[${i}].by is only allowed when to is "superseded"`)
    return { decision: 'reject' }
  }
  if (!canTransition(layer, target.status, to)) {
    opError(errors, i, 'invalid-transition', `ops[${i}]: ${layer} ${target.id} cannot transition ${target.status} -> ${to}`, { ref: target.id })
    return { decision: 'reject' }
  }

  const protectedRec = isProtectedRecord(target)
  const demoting = to !== 'active' && to !== target.status
  const reasons = []
  let decision = 'accept'
  if (protectedRec && demoting && !userAccept) {
    decision = 'review'
    addReason(reasons, to === 'superseded' ? 'protected-supersede' : 'protected-demotion')
  }
  let acceptStatus = to
  let draftStatus = to
  let acceptUserAccepted = false
  // P1-C: activating a demoted record evaluates only the refs that still count
  // (live active lower layers). Demoted refs are dropped from derivedFrom so
  // the active-store invariant holds after the transition.
  let activateDerivedFrom = null
  let activateContext = null
  if (to === 'active' && target.status !== 'active') {
    if (layer === 'key') {
      const ev = keyEvidence(ctx.store, target)
      const accepted = target.userAccepted === true || target.migrationAccepted === true
      const okNoUser = (!ev.untrustedOnly || accepted) && (ev.primaryDetails.length > 0 || accepted)
      if (!okNoUser) {
        if (userAccept) {
          acceptUserAccepted = true
        } else {
          decision = 'review'
          addReason(reasons, ev.untrustedOnly
            ? 'untrusted-evidence'
            : (ev.anyPrimaryDetails > 0 ? 'primary-evidence-not-supporting' : 'checkpoint-only-evidence'))
          acceptStatus = target.status
          draftStatus = target.status
        }
      }
    } else if (layer === 'experience') {
      const liveDerived = liveKeyRefs(ctx.store, target.derivedFrom)
      const ev = l3Evidence(ctx.store, { ...clone(target), derivedFrom: liveDerived })
      const ok = liveDerived.length >= config.validation.minL2Sources && ev.primaryFamilies.length >= 2 && !ev.untrustedOnly && ev.inactiveDerivedIds.length === 0
      if (!ok) {
        // E4/A8: no user action can activate an under-evidenced L3, so this is
        // a rejected op (clear audit) instead of an un-acceptable pending review.
        const rejectReasons = [ev.untrustedOnly ? 'untrusted-evidence' : 'insufficient-evidence']
        if (ev.inactiveDerivedIds.length > 0) rejectReasons.push('l3-inactive-source')
        ctx.warnings.push({
          code: 'insufficient-evidence',
          opIndex: i,
          message: `ops[${i}] cannot activate experience ${target.id}: ${rejectReasons.join(', ')}`,
        })
        return { decision: 'reject', reasons: rejectReasons, targetId: target.id }
      }
      if (liveDerived.length !== (target.derivedFrom ?? []).length) activateDerivedFrom = liveDerived
      activateContext = buildDerivedContext(ctx.store, liveDerived)
    } else if (layer === 'capability') {
      const liveDerived = liveExperienceRefs(ctx.store, target.derivedFrom)
      const probe = { ...clone(target), derivedFrom: liveDerived }
      const check = checkCapabilityEvidence(ctx.store, probe)
      const ev = capabilityEvidence(ctx.store, probe)
      const untrusted = ev.untrustedOnly || check.reasons.some((item) => item.code === 'l3-untrusted')
      const structuralOk = check.structuralOk && !ev.untrustedOnly
      if (!structuralOk) {
        // E4/A8: structurally invalid L4 activation cannot be user-accepted.
        const rejectReasons = [untrusted ? 'untrusted-evidence' : 'l4-insufficient-evidence']
        ctx.warnings.push({
          code: 'l4-insufficient-evidence',
          opIndex: i,
          message: `ops[${i}] cannot activate capability ${target.id}: ${rejectReasons.join(', ')}`,
        })
        return { decision: 'reject', reasons: rejectReasons, targetId: target.id }
      }
      if (liveDerived.length !== (target.derivedFrom ?? []).length) activateDerivedFrom = liveDerived
      if (!check.ok) {
        if (userAccept) {
          acceptUserAccepted = true
        } else {
          decision = 'review'
          addReason(reasons, 'l4-no-cross-context')
          acceptStatus = 'active'
          draftStatus = target.status
        }
      }
    }
  }
  if (userAccept) {
    decision = 'accept'
    reasons.length = 0
  }
  const acceptFields = { status: acceptStatus }
  if (acceptStatus === 'superseded') acceptFields.supersededBy = opDef.by
  if (acceptUserAccepted && acceptStatus === 'active') acceptFields.userAccepted = true
  // E6/P1-C: an activation must not keep candidate/feedback/cascade metadata.
  if (target.status !== 'active' && acceptStatus === 'active') {
    Object.assign(acceptFields, reactivationFields(ctx, {
      previousStatus: target.status,
      reason: reason || 'transition',
    }))
    if (activateDerivedFrom !== null) acceptFields.derivedFrom = activateDerivedFrom
    if (activateContext !== null) acceptFields.context = activateContext
  }
  // E4: accepting a transition to active is an explicit user acceptance and is
  // persisted on every layer so `isProtectedRecord` keeps protecting it.
  if (ctx.userAccept === true && acceptStatus === 'active' && target.status !== 'active') {
    Object.assign(acceptFields, userAcceptedFields(ctx))
  }
  const draftFields = { status: draftStatus }
  if (draftStatus === 'superseded') draftFields.supersededBy = opDef.by
  const acceptEffects = [{ kind: 'set', collection, id: target.id, fields: acceptFields }]
  const reviewEffects = [{ kind: 'set', collection, id: target.id, fields: draftFields }]
  return {
    decision,
    reasons,
    targetId: target.id,
    ...(protectedRec ? { protectedTarget: true } : {}),
    status: decision === 'accept' ? acceptStatus : draftStatus,
    changes: {
      transition: { id: target.id, layer, from: target.status, to: acceptStatus, supersededBy: opDef.by },
      reviewTo: draftStatus,
      reason,
      protectedTarget: protectedRec,
    },
    effects: { accept: acceptEffects, review: decision === 'accept' ? acceptEffects : reviewEffects },
  }
}

function opFlagReview(ctx, i, opDef) {
  const { errors } = ctx
  const target = getRecord(ctx.store, opDef.layer, opDef.id)
  if (target === null) {
    opError(errors, i, 'dangling-reference', `ops[${i}].id references missing ${opDef.layer} ${opDef.id}`)
    return { decision: 'reject' }
  }
  if (!isNonEmptyString(opDef.reason)) {
    opError(errors, i, 'reason-required', `ops[${i}].reason is required`)
    return { decision: 'reject' }
  }
  return {
    decision: 'review',
    reasons: ['flagged-for-review'],
    targetId: opDef.id,
    ...(isProtectedRecord(target) ? { protectedTarget: true } : {}),
    status: target.status,
    changes: { flagReview: { id: opDef.id, layer: opDef.layer, reason: opDef.reason.trim() } },
    effects: { accept: [], review: [] },
  }
}

function allocId(ctx, layer) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const id = newId(layer, { now: ctx.now })
    if (!ctx.usedIds.has(id)) {
      ctx.usedIds.add(id)
      return id
    }
  }
  const fallback = `${LAYER_META[layer].prefix}${Number(ctx.now).toString(36)}_${ctx.usedIds.size}`
  ctx.usedIds.add(fallback)
  return fallback
}

function processOp(ctx, i, opDef, opName) {
  switch (opName) {
    case 'create_key': return opCreateKey(ctx, i, opDef)
    case 'update_key': return opUpdateKey(ctx, i, opDef)
    case 'merge_key': return opMergeKey(ctx, i, opDef)
    case 'transition_key': return opTransition(ctx, i, opDef, 'key')
    case 'create_experience': return opCreateExperience(ctx, i, opDef)
    case 'update_experience': return opUpdateExperience(ctx, i, opDef)
    case 'transition_experience': return opTransition(ctx, i, opDef, 'experience')
    case 'create_capability': return opCreateCapability(ctx, i, opDef)
    case 'update_capability': return opUpdateCapability(ctx, i, opDef)
    case 'transition_capability': return opTransition(ctx, i, opDef, 'capability')
    case 'flag_review': return opFlagReview(ctx, i, opDef)
    default:
      opError(ctx.errors, i, 'unknown-op', `unknown op "${String(opName)}"`)
      return { decision: 'reject' }
  }
}

// ---------------------------------------------------------------------------
// validateDreamPatch
// ---------------------------------------------------------------------------

function normalizeStoreInput(store) {
  const base = clone(store !== null && typeof store === 'object' ? store : {})
  for (const key of ['details', 'keys', 'experiences', 'capabilities', 'suppressions']) {
    if (!Array.isArray(base[key])) base[key] = []
  }
  return base
}

/**
 * Validate a dream patch against the current store and simulate its effects.
 *
 * @param {object} input
 * @param {object} input.store          current store
 * @param {number} [input.revision]     current revision (must equal patch.baseRevision if both present)
 * @param {object} input.patch          parsed patch envelope
 * @param {string} input.stage          dream stage
 * @param {object} input.config         plugin config (raw or normalized)
 * @param {number} [input.now]
 * @param {boolean} [input.userAccept]  explicit user acceptance relaxes evidence/review gates
 * @param {number[]|null} [input.opIndexes] restrict validation to these patch op indexes
 * @param {string|null} [input.dreamId]
 */
export function validateDreamPatch({
  store,
  revision,
  patch,
  stage,
  config,
  now = Date.now(),
  userAccept = false,
  opIndexes = null,
  dreamId = null,
} = {}) {
  const cfg = ensureConfig(config ?? {})
  const baseStore = normalizeStoreInput(store)
  const failResult = (errors, ops = [], extra = {}) => ({
    ok: false,
    errors,
    warnings: extra.warnings ?? [],
    ops,
    appliedStore: clone(baseStore),
    acceptOnlyStore: clone(baseStore),
    created: emptyCreated(),
    review: extra.review ?? [],
    userAccept: userAccept === true,
    policy: { mode: 'validator' },
  })

  // ---- 1. shape ----
  const shape = validatePatchShape(patch, { stage, baseRevision: revision })
  if (!shape.ok) {
    const ops = Array.isArray(patch?.ops)
      ? patch.ops.map((opDef, index) => ({
        index,
        op: typeof opDef?.op === 'string' ? opDef.op : null,
        kind: typeof opDef?.op === 'string' ? opDef.op : null,
        opDef: isPlainObject(opDef) ? clone(opDef) : opDef,
        decision: 'reject',
        reasons: ['patch-rejected'],
        effects: { accept: [], review: [] },
      }))
      : []
    return failResult(shape.errors, ops)
  }
  if (typeof stage !== 'string' || !STAGE_OPS[stage]) {
    return failResult([{ code: 'unknown-stage', message: `unknown dream stage: ${String(stage)}` }])
  }

  // ---- 2. privacy: <private> anywhere in the patch is fatal ----
  const privatePaths = findPrivateMarkers(patch)
  if (privatePaths.length > 0) {
    const errors = privatePaths.map((path) => ({ code: 'private-leak', message: `<private> marker found at ${path}`, path }))
    const ops = patch.ops.map((opDef, index) => ({
      index, op: opDef.op, kind: opDef.op, opDef: clone(opDef), decision: 'reject', reasons: ['private-leak'],
      effects: { accept: [], review: [] },
    }))
    return failResult(errors, ops)
  }

  // ---- 3. select ops ----
  const allIndexes = patch.ops.map((_, index) => index)
  let selectedIndexes = allIndexes
  const warnings = []
  if (opIndexes !== null && opIndexes !== undefined) {
    const picked = new Set()
    for (const raw of Array.isArray(opIndexes) ? opIndexes : [opIndexes]) {
      if (Number.isInteger(raw) && raw >= 0 && raw < patch.ops.length) picked.add(raw)
      else warnings.push({ code: 'op-index-ignored', message: `ignored invalid op index ${String(raw)}` })
    }
    selectedIndexes = allIndexes.filter((index) => picked.has(index))
  }

  // ---- 4. simulation state ----
  const simStore = clone(baseStore)
  const acceptStore = clone(baseStore)
  const createdSim = emptyCreated()
  const errors = []
  const opsEntries = []
  const reviewEntries = []
  const usedIds = new Set()
  for (const collection of ['details', 'keys', 'experiences', 'capabilities']) {
    for (const record of baseStore[collection]) if (typeof record?.id === 'string') usedIds.add(record.id)
  }
  const ctx = {
    store: simStore,
    config: cfg,
    now,
    userAccept: userAccept === true,
    revision: Number.isInteger(revision) ? revision : 0,
    createdRevision: (Number.isInteger(revision) ? revision : 0) + 1,
    dreamId: dreamId ?? null,
    generatedBy: {
      kind: 'agent',
      sessionId: null,
      dreamId: dreamId ?? null,
      validatorVersion: VALIDATOR_VERSION,
    },
    errors,
    warnings,
    usedIds,
  }

  // ---- 5. process ops sequentially ----
  for (const i of selectedIndexes) {
    const opDef = patch.ops[i]
    const opName = opDef.op
    const errStart = errors.length
    let result = null
    try {
      result = processOp(ctx, i, opDef, opName)
    } catch (error) {
      opError(errors, i, 'validator-error', `internal validator error while processing ops[${i}]: ${String(error?.message ?? error)}`)
      result = null
    }
    if (errors.length > errStart || result === null || result.decision === 'reject') {
      const codes = [...new Set(errors.slice(errStart).map((item) => item.code))]
      if (result?.reasons !== undefined && Array.isArray(result.reasons)) {
        for (const reason of result.reasons) if (!codes.includes(reason)) codes.push(reason)
      }
      if (codes.length === 0) codes.push('rejected')
      opsEntries.push({
        index: i,
        op: opName,
        kind: opName,
        opDef: clone(opDef),
        decision: 'reject',
        reasons: codes,
        ...(result?.tmpId !== undefined ? { tmpId: result.tmpId } : {}),
        ...(result?.protectedTarget === true ? { protectedTarget: true } : {}),
        ...(result?.changes !== undefined ? { changes: result.changes } : {}),
        effects: { accept: [], review: [] },
      })
      continue
    }
    const entry = {
      index: i,
      op: opName,
      kind: opName,
      opDef: clone(opDef),
      decision: result.decision,
      reasons: [...(result.reasons ?? [])],
      ...(result.targetId !== undefined ? { targetId: result.targetId } : {}),
      ...(result.protectedTarget === true ? { protectedTarget: true } : {}),
      ...(result.tmpId !== undefined ? { tmpId: result.tmpId } : {}),
      ...(result.status !== undefined ? { status: result.status } : {}),
      changes: result.changes ?? null,
      effects: result.effects,
    }
    if (result.decision === 'accept') {
      const simSnapshot = clone(simStore)
      try {
        applyEffectList(simStore, result.effects.accept, createdSim)
      } catch (error) {
        opError(errors, i, 'apply-failed', `cannot simulate ops[${i}]: ${String(error?.message ?? error)}`)
        // roll back simulation state
        for (const key of ['details', 'keys', 'experiences', 'capabilities']) simStore[key] = simSnapshot[key]
        opsEntries.push({ ...entry, decision: 'reject', reasons: ['apply-failed'], effects: { accept: [], review: [] } })
        continue
      }
      try {
        applyEffectList(acceptStore, result.effects.accept, null)
      } catch (error) {
        opError(errors, i, 'accept-only-inconsistent', `ops[${i}] cannot be applied without held review ops: ${String(error?.message ?? error)}`)
      }
    } else {
      // review: apply the draft (candidate/contested) effects to the simulation only
      const simSnapshot = clone(simStore)
      try {
        applyEffectList(simStore, result.effects.review, createdSim)
      } catch (error) {
        opError(errors, i, 'apply-failed', `cannot simulate draft ops[${i}]: ${String(error?.message ?? error)}`)
        for (const key of ['details', 'keys', 'experiences', 'capabilities']) simStore[key] = simSnapshot[key]
        opsEntries.push({ ...entry, decision: 'reject', reasons: ['apply-failed'], effects: { accept: [], review: [] } })
        continue
      }
    }
    opsEntries.push(entry)
    if (result.decision === 'review') {
      reviewEntries.push({ opIndex: i, op: opName, opDef: clone(opDef), reasons: [...entry.reasons] })
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      warnings,
      ops: opsEntries,
      appliedStore: clone(baseStore),
      acceptOnlyStore: clone(baseStore),
      created: emptyCreated(),
      review: reviewEntries,
      userAccept: userAccept === true,
      policy: { mode: 'validator' },
    }
  }

  // ---- 6. refresh read-only projections on both simulations ----
  const touchedAll = new Set()
  const touchedAccepted = new Set()
  for (const entry of opsEntries) {
    if (entry.decision === 'accept') {
      for (const effect of entry.effects?.accept ?? []) {
        const id = effect.kind === 'append' ? effect.record?.id : effect.kind === 'set' ? effect.id : undefined
        if (id !== undefined) { touchedAll.add(id); touchedAccepted.add(id) }
      }
    } else if (entry.decision === 'review') {
      for (const effect of entry.effects?.review ?? []) {
        const id = effect.kind === 'append' ? effect.record?.id : effect.kind === 'set' ? effect.id : undefined
        if (id !== undefined) touchedAll.add(id)
      }
    }
  }
  finalizeProjections(simStore, now, touchedAll)
  finalizeProjections(acceptStore, now, touchedAccepted)
  syncEffectProjections(opsEntries, simStore)

  // ---- 7. both simulations must satisfy the full store invariants ----
  const appliedCheck = validateStore(simStore, { config: cfg })
  const acceptCheck = validateStore(acceptStore, { config: cfg })
  if (!appliedCheck.ok || !acceptCheck.ok) {
    const storeErrors = []
    for (const item of appliedCheck.errors) storeErrors.push({ ...item, source: 'applied-store' })
    for (const item of acceptCheck.errors) storeErrors.push({ ...item, source: 'accept-only-store' })
    return {
      ok: false,
      errors: storeErrors,
      warnings: [...warnings, ...appliedCheck.warnings, ...acceptCheck.warnings],
      ops: opsEntries,
      appliedStore: clone(baseStore),
      acceptOnlyStore: clone(baseStore),
      created: emptyCreated(),
      review: reviewEntries,
      userAccept: userAccept === true,
      policy: { mode: 'validator' },
    }
  }

  return {
    ok: true,
    errors: [],
    warnings: [...warnings, ...appliedCheck.warnings, ...acceptCheck.warnings],
    ops: opsEntries,
    appliedStore: simStore,
    acceptOnlyStore: acceptStore,
    created: createdSim,
    review: reviewEntries,
    userAccept: userAccept === true,
    policy: { mode: 'validator' },
  }
}

// ---------------------------------------------------------------------------
// deterministic replay
// ---------------------------------------------------------------------------

/**
 * Replay the effects plan recorded by validateDreamPatch.
 *
 *   - default (opIndexes == null): apply every op with decision === 'accept'.
 *   - explicit opIndexes: apply every non-reject op at those indexes (the
 *     accept-proposal flow re-validates with userAccept:true first, so those
 *     decisions are 'accept'); still-review ops contribute their draft effects.
 *   - decision === 'reject' ops are never applied.
 *
 * Must be called with the same store the validation was computed against (a
 * fresh validation on the then-current store for acceptProposal). Throws an
 * Error with code 'apply-mismatch' when the store no longer matches the plan.
 *
 * @returns {{store: object, created: {keys: Array, experiences: Array, capabilities: Array, map: object}, appliedOpIndexes: number[], skippedOpIndexes: number[]}}
 */
export function applyValidatedPatch(store, validation, { opIndexes = null, now, config, userAccept = false } = {}) {
  if (validation === null || typeof validation !== 'object' || !Array.isArray(validation.ops)) {
    throw new Error('applyValidatedPatch: validation must be a validateDreamPatch result')
  }
  const result = normalizeStoreInput(store)
  const created = emptyCreated()
  const selected = opIndexes === null || opIndexes === undefined
    ? null
    : new Set((Array.isArray(opIndexes) ? opIndexes : [opIndexes]).filter((index) => Number.isInteger(index)))
  const entries = [...validation.ops].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  const appliedOpIndexes = []
  const skippedOpIndexes = []
  const touchedReplay = new Set()
  for (const entry of entries) {
    const index = entry.index
    if (entry.decision === 'reject') {
      skippedOpIndexes.push(index)
      continue
    }
    if (selected === null) {
      if (entry.decision !== 'accept') {
        skippedOpIndexes.push(index)
        continue
      }
    } else if (!selected.has(index)) {
      skippedOpIndexes.push(index)
      continue
    }
    let effects
    if (selected !== null) {
      // explicit user selection: use the "accepted" plan for non-reject ops
      effects = entry.effects?.accept ?? entry.effects?.review ?? []
    } else {
      effects = entry.effects?.accept ?? []
    }
    // E4/F5 defense in depth: `pin` is operator-only. A forged/stale plan may
    // not replay a pinned record (or a pin flag write) into the store.
    for (const effect of effects ?? []) {
      const pinned = effect?.kind === 'append' ? effect.record?.pin === true : effect?.fields?.pin === true
      if (pinned) {
        const wrapped = new Error(`applyValidatedPatch: ops[${index}] would write pin, which is an operator-only capability`)
        wrapped.code = 'apply-mismatch'
        throw wrapped
      }
    }
    try {
      applyEffectList(result, effects, created)
    } catch (error) {
      const wrapped = new Error(`applyValidatedPatch: ${String(error?.message ?? error)}`)
      wrapped.code = 'apply-mismatch'
      throw wrapped
    }
    for (const effect of effects ?? []) {
      const id = effect.kind === 'append' ? effect.record?.id : effect.kind === 'set' ? effect.id : undefined
      if (id !== undefined) touchedReplay.add(id)
    }
    appliedOpIndexes.push(index)
  }
  refreshReplayProjections(result, touchedReplay)
  return { store: result, created, appliedOpIndexes, skippedOpIndexes }
}
