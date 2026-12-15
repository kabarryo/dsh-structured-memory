/**
 * Lifecycle: user feedback, forget/tombstone + suppression, privacy hard purge,
 * and read-only maintenance scanning.
 *
 * Design rules (plan §4.5, §4.6, §5.7):
 *   - feedback is an explicit USER action: it appends a primary L1 outcome /
 *     correction (source.actor = 'operator', quote = user's note or a default
 *     statement) and adjusts the target's verifiedAt/lastValidatedAt or
 *     contested/expired state. It NEVER auto-scores or bumps confidence.
 *   - forget is a tombstone + persistent suppression, never a physical delete.
 *     A suppression stores only normalized-text hashes + source references, so
 *     capture/dream can filter re-extraction via `isSuppressed` /
 *     `filterSuppressions` without ever keeping the forgotten text.
 *   - purge is the ONLY physical-delete path. It requires `confirm === true`,
 *     removes cascading objects, rewrites/removes every older generation that
 *     contains the text, removes index files / dream artifacts / backups /
 *     captures / quarantine residue, cleans coordination rows, keeps only a
 *     hash+count audit line, and never leaves the current store invalid.
 *   - maintenanceScan is read-only: reviewAfter due records and orphans are
 *     reported, never deleted or auto-expired.
 */

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { nowIso, clone } from './util.js'
import {
  hashNormalizedText, normalizeMemoryText, sha256Hex, stripPrivateSpans,
} from './schema/privacy.js'
import {
  LAYERS, LAYER_META, UPPER_LAYERS, canTransition, makeDetail, newId,
} from './schema/layers.js'
import {
  allRecords, findRecord, getRecord, rootDetailIds, validateStore,
  activationEvidenceForRecord, checkCapabilityEvidence, deriveContextFromDetails,
  deriveExperienceContext, isLiveUpperRecord, detailSourceFamily,
} from './schema/invariants.js'
import {
  listGenerationRevisions, removeGeneration, generationDirOf, readGeneration,
  indexDirOf, backupDirOf, dreamsDirOf, capturesDirOf, quarantineDirOf,
} from './store/generations.js'
import {
  isV2StorePresent, readV2Store, v2Fingerprint, V2_META_KEY, V2_FINGERPRINT_KEY,
} from './store/migration-v2.js'
import { extractForgetTargetPhrases } from './capture-intent.js'

const COLLECTIONS = Object.freeze({
  detail: 'details',
  key: 'keys',
  experience: 'experiences',
  capability: 'capabilities',
})

/**
 * Fields that carry memory prose (used for purge matching / suppression and
 * for reference/text closure between records). Metadata that can hold
 * user/artifact text is kept separate: a secret that only appears in tags,
 * file paths or external refs must still be findable by privacy purge and
 * hashed into a forget suppression, but generic shared tags must NOT make
 * purge cascade through unrelated healthy records.
 */
const CORE_TEXT_FIELDS = [
  'content', 'quote', 'statement', 'situation', 'insight', 'action', 'outcome',
  'limits', 'principle', 'trigger', 'procedure', 'guardrails',
]
const METADATA_TEXT_FIELDS = ['tags', 'files', 'externalRefs', 'subjectKey']
const TEXT_FIELDS = [...CORE_TEXT_FIELDS, ...METADATA_TEXT_FIELDS]

/**
 * Coordination-meta key holding the privacy epoch (a unique token).
 *
 * Every successful privacy write (forget suppress/archive, "don't remember"
 * suppression, purge) bumps this value inside the same transaction as the
 * generation commit (`repo.commit(..., { coordinationMeta })`). Runtime and
 * injection caches compare the stored epoch against their last-seen value and
 * drop pinned snapshots when it changes — including when another process
 * performed the forget/purge.
 */
export const PRIVACY_EPOCH_META_KEY = 'privacy_epoch'

/** New unique privacy-epoch token: timestamp + random suffix. */
export function makePrivacyEpoch(now = Date.now()) {
  return `${Number(now) || Date.now()}-${randomBytes(8).toString('hex')}`
}

export function privacyEpochMeta(now = Date.now()) {
  return { [PRIVACY_EPOCH_META_KEY]: makePrivacyEpoch(now) }
}

function lifecycleError(code, message, extra = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, extra)
  return error
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function truncate(text, max) {
  const chars = Array.from(String(text ?? ''))
  if (chars.length <= max) return chars.join('')
  return `${chars.slice(0, Math.max(1, max - 1)).join('')}…`
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// ===========================================================================
// suppression helpers (sync, pure — used by capture, dream validators/runner)
// ===========================================================================

function normalizeRef(ref) {
  if (!isPlainObject(ref)) return null
  const sessionId = typeof ref.sessionId === 'string' && ref.sessionId.length > 0 ? ref.sessionId : null
  const rawSeq = Number.isInteger(ref.seq) ? ref.seq : (Number.isInteger(ref.messageSeq) ? ref.messageSeq : null)
  if (sessionId === null && rawSeq === null) return null
  return { sessionId, seq: rawSeq }
}

function refsFromOptions(options) {
  if (!isPlainObject(options)) return []
  const refs = []
  if (Array.isArray(options.sourceRefs)) {
    for (const ref of options.sourceRefs) {
      const normalized = normalizeRef(ref)
      if (normalized !== null) refs.push(normalized)
    }
  }
  if (isPlainObject(options.source)) {
    const normalized = normalizeRef(options.source)
    if (normalized !== null) refs.push(normalized)
  }
  if (typeof options.sessionId === 'string' && options.sessionId.length > 0) {
    refs.push({ sessionId: options.sessionId, seq: Number.isInteger(options.seq) ? options.seq : (Number.isInteger(options.messageSeq) ? options.messageSeq : null) })
  } else if (Number.isInteger(options.seq)) {
    refs.push({ sessionId: null, seq: options.seq })
  }
  return refs
}

function candidateTexts(candidate) {
  const texts = []
  const add = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed.length > 0 && !texts.includes(trimmed)) texts.push(trimmed)
  }
  if (Array.isArray(candidate)) {
    for (const value of candidate) add(value)
    return texts
  }
  if (!isPlainObject(candidate)) return texts
  for (const key of ['text', 'content', 'statement', 'quote', 'title', ...TEXT_FIELDS]) add(candidate[key])
  return texts
}

function candidateRefs(candidate) {
  const refs = []
  if (!isPlainObject(candidate)) return refs
  if (Array.isArray(candidate.sourceRefs)) {
    for (const ref of candidate.sourceRefs) {
      const normalized = normalizeRef(ref)
      if (normalized !== null) refs.push(normalized)
    }
  }
  if (isPlainObject(candidate.source)) {
    const normalized = normalizeRef(candidate.source)
    if (normalized !== null) refs.push(normalized)
  }
  if (typeof candidate.sessionId === 'string' && candidate.sessionId.length > 0) {
    refs.push({ sessionId: candidate.sessionId, seq: Number.isInteger(candidate.seq) ? candidate.seq : (Number.isInteger(candidate.messageSeq) ? candidate.messageSeq : null) })
  } else if (Number.isInteger(candidate.seq)) {
    refs.push({ sessionId: null, seq: candidate.seq })
  }
  return refs
}

function refMatches(a, b) {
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

/**
 * Is this text / candidate suppressed by a stored user suppression?
 *
 * Tolerant signatures (all sync):
 *   isSuppressed(store, 'text', { subjectKey?, sourceRefs?, sessionId?, seq? })
 *   isSuppressed(store, { text|content|statement|quote, subjectKey?, sourceRefs?,
 *                         sessionId?, seq?, messageSeq? })
 *
 * A suppression hits when any of:
 *   - normalized-text hash equals `suppression.normalizedTextHash`
 *     (checked over text/content/statement/quote + experience/capability prose)
 *   - `subjectKey` equals `suppression.subjectKey`
 *   - a sourceRef ({sessionId, seq?}) matches one of `suppression.sourceRefs`
 *     (same session, and seq equal when both sides carry one)
 */
export function isSuppressed(store, textOrCandidate, options = {}) {
  const suppressions = Array.isArray(store?.suppressions) ? store.suppressions : []
  if (suppressions.length === 0) return false
  let texts = []
  let subjectKey = null
  let refs = []
  if (typeof textOrCandidate === 'string') {
    if (textOrCandidate.trim().length > 0) texts = [textOrCandidate]
    subjectKey = isPlainObject(options) && typeof options.subjectKey === 'string' ? options.subjectKey : null
    refs = refsFromOptions(options)
  } else if (isPlainObject(textOrCandidate)) {
    texts = candidateTexts(textOrCandidate)
    subjectKey = typeof textOrCandidate.subjectKey === 'string'
      ? textOrCandidate.subjectKey
      : (isPlainObject(options) && typeof options.subjectKey === 'string' ? options.subjectKey : null)
    refs = [...candidateRefs(textOrCandidate), ...refsFromOptions(options)]
  } else if (typeof textOrCandidate === 'number') {
    texts = [String(textOrCandidate)]
  }
  const normalizedSubject = typeof subjectKey === 'string' && subjectKey.length > 0 ? subjectKey : null
  const hashes = new Set()
  for (const text of texts) hashes.add(hashNormalizedText(text))
  for (const entry of suppressions) {
    if (!isPlainObject(entry)) continue
    if (typeof entry.normalizedTextHash === 'string' && hashes.has(entry.normalizedTextHash)) return true
    if (normalizedSubject !== null && typeof entry.subjectKey === 'string' && entry.subjectKey === normalizedSubject) return true
    if (refs.length > 0 && Array.isArray(entry.sourceRefs)) {
      const entryRefs = entry.sourceRefs.map(normalizeRef).filter((ref) => ref !== null)
      for (const ref of refs) {
        for (const entryRef of entryRefs) {
          if (refMatches(ref, entryRef)) return true
        }
      }
    }
  }
  return false
}

/**
 * Filter a candidate list (capture-extract candidates or dream proposal
 * candidates) through the store's suppressions. Pure; preserves order.
 * Strings or candidate objects are accepted; candidate objects may carry
 * `content|statement|text|quote`, `subjectKey`, `sourceRefs|source|sessionId|seq`.
 *
 * @template T
 * @param {object} store
 * @param {T[]} candidates
 * @returns {T[]} the candidates that are NOT suppressed
 */
export function filterSuppressions(store, candidates) {
  if (!Array.isArray(candidates)) return []
  return candidates.filter((candidate) => !isSuppressed(store, candidate))
}

/** Archived/tombstoned records must never be revived by capture or dream. */
export function isTombstoned(record) {
  if (record === null || record === undefined || typeof record !== 'object') return false
  return record.tombstoned === true || record.status === 'archived'
}

/**
 * IDs that default retrieval/injection must hide: explicitly tombstoned or
 * suppressed records, the forgotten target's root L1 evidence, and its derived
 * descendants. Healthy upper records that merely share a root detail with a
 * forgotten object stay visible: propagation from a suppressed (non-tombstoned)
 * detail only hides descendants created *after* that suppression (revival
 * attempts), not pre-existing siblings. Tombstoned records and hidden non-detail
 * records propagate to all their descendants. A plain dream-archived record
 * without a tombstone/suppression is NOT hidden here — default status filters
 * already exclude it and an explicit audit query may still inspect it.
 *
 * @param {object} store
 * @returns {Set<string>}
 */
export function hiddenRecordIds(store) {
  const source = store ?? {}
  const hidden = new Set()
  // id -> { layer, record, tombstoned, suppressedRevision }
  // suppressedRevision is the commit revision of the earliest suppression that
  // hides this detail (undefined when the detail is hidden only as root
  // evidence or by a legacy suppression without a recorded revision).
  const meta = new Map()
  const remember = (layer, record, { suppressedRevision = undefined, tombstoned = record?.tombstoned === true } = {}) => {
    if (hidden.has(record.id)) return false
    hidden.add(record.id)
    meta.set(record.id, { layer, record, tombstoned, suppressedRevision })
    return true
  }
  const suppressionInfoFor = (record) => {
    let legacy = false
    let min = Infinity
    for (const entry of source.suppressions ?? []) {
      if (!isPlainObject(entry)) continue
      if (!isSuppressed({ suppressions: [entry] }, record)) continue
      const revision = Number(entry.createdRevision)
      // Legacy suppressions predate createdRevision: they still hide their own
      // record but have no temporal information, so they do not propagate to
      // family members that may be healthy shared-root siblings.
      if (!Number.isFinite(revision)) { legacy = true; continue }
      if (revision < min) min = revision
    }
    return { legacy, min: Number.isFinite(min) ? min : undefined, matched: legacy || Number.isFinite(min) }
  }
  const suppressionRevisionFor = (record) => {
    const info = suppressionInfoFor(record)
    if (info.legacy) return undefined
    return info.min
  }

  const seeds = []
  for (const layer of LAYERS) {
    for (const record of source[COLLECTIONS[layer]] ?? []) {
      if (record === null || typeof record !== 'object' || typeof record.id !== 'string') continue
      if (record.tombstoned === true) {
        remember(layer, record, { suppressedRevision: undefined })
        seeds.push({ layer, record })
        continue
      }
      const suppressed = suppressionInfoFor(record)
      if (!suppressed.matched) continue
      // B2 revision floor: a dated suppression hides the record it was created
      // for and later revival attempts, not pre-existing records at/before the
      // suppression revision. Legacy suppressions (no createdRevision) still
      // hide the matching record itself, but never propagate.
      const ownRevision = Number(record.createdRevision)
      const hiddenByFloor = suppressed.legacy || !Number.isFinite(ownRevision) || (suppressed.min !== undefined && ownRevision > suppressed.min)
      if (!hiddenByFloor) continue
      remember(layer, record, { suppressedRevision: suppressed.legacy ? undefined : suppressed.min })
      seeds.push({ layer, record })
    }
  }

  // Should a child be hidden because its evidence includes hidden parentId?
  const propagatesTo = (parentId, child) => {
    const info = meta.get(parentId)
    if (info === undefined) return false
    // Hidden non-detail records (tombstoned or suppressed keys/experiences/
    // capabilities) and tombstoned details hide all descendants.
    if (info.layer !== 'detail' || info.tombstoned === true) return true
    // A detail hidden only as root evidence (not suppressed) does not
    // propagate to healthy siblings that share it. Legacy suppressions without
    // a recorded revision follow the same rule.
    if (info.suppressedRevision === undefined) return false
    // Suppressed root detail: only records created after the suppression are
    // treated as revival attempts; pre-existing healthy siblings stay visible.
    const childRevision = Number(child?.createdRevision)
    return Number.isFinite(childRevision) && childRevision > info.suppressedRevision
  }

  const hideDescendants = () => {
    let changed = true
    while (changed) {
      changed = false
      for (const key of source.keys ?? []) {
        if (hidden.has(key.id) || !Array.isArray(key.derivedFrom)) continue
        if (key.derivedFrom.some((id) => propagatesTo(id, key))) changed = remember('key', key) || changed
      }
      for (const experience of source.experiences ?? []) {
        if (hidden.has(experience.id) || !Array.isArray(experience.derivedFrom)) continue
        if (experience.derivedFrom.some((id) => propagatesTo(id, experience))) changed = remember('experience', experience) || changed
      }
      for (const capability of source.capabilities ?? []) {
        if (hidden.has(capability.id)) continue
        const viaDerived = (capability.derivedFrom ?? []).some((id) => propagatesTo(id, capability))
        const viaValidation = (capability.validations ?? []).some((validation) => propagatesTo(validation?.l3Id, capability))
        if (viaDerived || viaValidation) {
          changed = remember('capability', capability) || changed
        }
      }
    }
  }
  hideDescendants()
  // The forgotten target's root L1 evidence must not be returned either. For
  // records that were only archived as a dependency, leave their other
  // (unrelated) root evidence visible.
  let rootsAdded = false
  const hideRootDetail = (detail) => {
    if (detail === null || hidden.has(detail.id)) return
    // Root evidence is hidden even when shared, but it only propagates to
    // post-suppression revivals (or if it carries its own suppression).
    const suppressedRevision = isSuppressed(source, detail) ? suppressionRevisionFor(detail) : undefined
    if (remember('detail', detail, { suppressedRevision })) rootsAdded = true
  }
  for (const seed of seeds) {
    if (seed.layer === 'detail') continue
    const dependencyArchived = typeof seed.record.tombstoneReason === 'string' && seed.record.tombstoneReason.startsWith('forgotten-dependency:')
    if (!dependencyArchived) {
      for (const detailId of rootDetailIds(source, seed.layer, seed.record.id)) {
        hideRootDetail(getRecord(source, 'detail', detailId))
      }
    }
    // A capability's operator-validation evidence embeds the capability
    // principle. It must be hidden even when the capability was only archived
    // as a dependent of a forgotten L3 (where rootDetailIds of the dependent
    // are intentionally not expanded).
    if (seed.layer === 'capability') {
      for (const validation of Array.isArray(seed.record.validations) ? seed.record.validations : []) {
        const detailId = validation?.evidenceDetailId
        if (typeof detailId === 'string' && detailId.length > 0) hideRootDetail(getRecord(source, 'detail', detailId))
      }
    }
  }
  if (rootsAdded) hideDescendants()
  return hidden
}

// ===========================================================================
// feedback
// ===========================================================================

const FEEDBACK_RESULTS = Object.freeze({
  useful: { detailKind: 'outcome', label: '有用', defaultQuote: '用户反馈：这条记忆有用' },
  useless: { detailKind: 'outcome', label: '无用', defaultQuote: '用户反馈：这条记忆无用' },
  expired: { detailKind: 'correction', label: '已过期', defaultQuote: '用户反馈：这条记忆已过期' },
  corrected: { detailKind: 'correction', label: '需要纠正', defaultQuote: '用户反馈：这条记忆需要纠正' },
})

function targetSummary(record, layer) {
  if (layer === 'key') return record.statement
  if (layer === 'experience') return record.insight ?? record.situation
  if (layer === 'capability') return record.principle
  return record.content
}

function errorResult(error, fallbackCode) {
  const code = error?.code ?? fallbackCode
  const result = {
    ok: false,
    code,
    message: error instanceof Error ? error.message : String(error),
  }
  if (Array.isArray(error?.errors)) result.errors = error.errors
  return result
}

/**
 * Record an explicit user feedback action and adjust the target.
 *
 * result: useful | useless | expired | corrected
 *   - useful: L1 outcome (primary, operator quote); target gets
 *     verifiedAt (L2) / lastValidatedAt (L3/L4) = now; no score bump.
 *   - useless: L1 outcome; target -> contested (key: contested, experience/
 *     capability: contested), needsReview flagged.
 *   - expired: L1 correction; key -> expired, experience/capability -> contested.
 *   - corrected: L1 correction; target -> contested with review reason.
 * Never deletes or auto-scores.
 */
export async function feedback(repo, { objectId, result, note = '', sessionId = null, now = Date.now() } = {}) {
  const info = Object.prototype.hasOwnProperty.call(FEEDBACK_RESULTS, result) ? FEEDBACK_RESULTS[result] : null
  if (info === null) {
    return { ok: false, code: 'invalid-result', message: `result must be one of ${Object.keys(FEEDBACK_RESULTS).join('|')}` }
  }
  if (typeof objectId !== 'string' || objectId.length === 0) {
    return { ok: false, code: 'invalid-target', message: 'objectId is required' }
  }
  try {
    const current = await repo.readCurrent()
    const found = findRecord(current.store, objectId)
    if (found === null) {
      return { ok: false, code: 'not-found', message: `no memory object ${objectId}`, revision: current.revision }
    }
    if (found.layer === 'detail') {
      return { ok: false, code: 'invalid-target', message: 'feedback targets a key/experience/capability (L2-L4), not a raw L1 detail', revision: current.revision }
    }
    const nextRevision = current.revision + 1
    const detailId = newId('detail', { now })
    const iso = nowIso(now)
    let outcome = null

    const commit = await repo.commit((draft) => {
      const target = getRecord(draft, found.layer, objectId)
      if (target === null) throw lifecycleError('not-found', `no memory object ${objectId}`)
      const cleanNote = stripPrivateSpans(String(note ?? '')).text
      const summary = oneLine(targetSummary(target, found.layer)) || target.id
      const quote = cleanNote.length > 0 ? cleanNote : info.defaultQuote
      // ---- adjust target state; never delete, never auto-score ------------
      let newStatus = target.status
      target.lastFeedbackAt = iso
      if (result === 'useful') {
        // E6: `useful` only stamps verification. It never activates, upgrades,
        // resurrects or demotes anything downstream.
        if (found.layer === 'key') target.verifiedAt = iso
        else target.lastValidatedAt = iso
        target.lastFeedbackDetailId = detailId
      } else {
        let desired
        if (result === 'expired' && found.layer === 'key') desired = 'expired'
        else desired = 'contested'
        if (desired !== target.status && canTransition(found.layer, target.status, desired)) {
          target.status = desired
        } else if (result === 'expired' && found.layer === 'key' && canTransition(found.layer, target.status, 'archived')) {
          target.status = 'archived'
        }
        newStatus = target.status
        target.needsReview = true
        target.reviewReason = cleanNote.length > 0 ? cleanNote : info.defaultQuote
        target.reviewRequestedAt = iso
        target.degradedBy = { feedbackDetailId: detailId, result, at: iso }
        if (newStatus === 'expired') target.expiredAt = iso
      }

      // ---- E6: demotion propagates downstream along the derivedFrom closure --
      // A demoted lower record must not leave active upper dependents citing it
      // as evidence (activation only traverses live active lower layers). Every
      // active dependent — transitively, so key -> L3 -> L4 — becomes
      // `contested` with an audit reason; unrelated siblings stay untouched and
      // nothing is deleted. Protected records are demoted too (safety first):
      // unreviewed evidence must never keep supporting injection.
      const cascaded = []
      if (result !== 'useful' && target.status !== 'active') {
        const degradedBy = { feedbackDetailId: detailId, result, at: iso }
        const reviewReason = cleanNote.length > 0 ? cleanNote : info.defaultQuote
        const demoteUpper = (record, layer, depth, extra = {}) => {
          if (record === null || record.status !== 'active') return false
          if (!canTransition(layer, record.status, 'contested')) return false
          record.status = 'contested'
          record.needsReview = true
          record.reviewReason = reviewReason
          record.reviewRequestedAt = iso
          record.lastFeedbackAt = iso
          record.degradedBy = {
            ...degradedBy, cascade: true, cascadeDepth: depth,
            cascadeRootId: objectId, cascadeRootLayer: found.layer, ...extra,
          }
          return true
        }
        const demotedL3 = new Set()
        if (found.layer === 'key') {
          for (const experience of draft.experiences ?? []) {
            if (experience === null || experience.status !== 'active') continue
            const dependent = (experience.derivedFrom ?? []).some((keyId) => {
              const key = getRecord(draft, 'key', keyId)
              return key === null || key.status !== 'active'
            })
            if (!dependent) continue
            if (!demoteUpper(experience, 'experience', 1)) continue
            demotedL3.add(experience.id)
            cascaded.push({ id: experience.id, layer: 'experience', depth: 1 })
          }
        }
        for (const capability of draft.capabilities ?? []) {
          if (capability === null || capability.status !== 'active') continue
          const dependencyL3 = (capability.derivedFrom ?? []).find((experienceId) => {
            const experience = getRecord(draft, 'experience', experienceId)
            return experience === null || experience.status !== 'active'
          })
          const dependencyValidation = (capability.validations ?? []).find((validation) => {
            const experience = getRecord(draft, 'experience', validation?.l3Id)
            return experience === null || experience.status !== 'active'
          })
          if (dependencyL3 === undefined && dependencyValidation === undefined) continue
          const via = dependencyL3 ?? dependencyValidation?.l3Id ?? null
          const depth = demotedL3.size > 0 && via !== null && demotedL3.has(via) ? 2 : 1
          if (!demoteUpper(capability, 'capability', depth, { cascadeVia: via })) continue
          cascaded.push({ id: capability.id, layer: 'capability', depth })
        }
      }

      // ---- append the feedback L1 (after the cascade so it can be audited) --
      const cascadeText = cascaded.length > 0
        ? `。连带将 ${cascaded.length} 条下游记录标记为 contested 待复核（${cascaded.slice(0, 12).map((item) => item.id).join('、')}${cascaded.length > 12 ? ' 等' : ''}）`
        : ''
      let content = stripPrivateSpans(
        `用户反馈（${info.label}）：${quote}。目标 ${found.layer} ${objectId}：${truncate(summary, 300)}${cascadeText}`,
      ).text
      if (content.length === 0) content = `${info.label}：${quote}`

      const source = { actor: 'operator', at: iso }
      if (typeof sessionId === 'string' && sessionId.length > 0) source.sessionId = sessionId

      const fields = {
        title: truncate(`用户反馈（${info.label}）：${oneLine(summary) || objectId}`, 200),
        content,
        kind: info.detailKind,
        status: 'recorded',
        scope: isPlainObject(target.scope) ? { ...target.scope } : { level: 'global' },
        tags: ['feedback', result, `target:${found.layer}`],
        source,
        evidenceGrade: 'primary',
        quote,
        trust: 'trusted',
      }
      if (result === 'expired' || result === 'corrected') {
        const roots = [...rootDetailIds(draft, found.layer, objectId)]
        if (roots.length > 0) fields.corrects = roots
      }
      if (cascaded.length > 0) {
        // Audit trail: the appended L1 records exactly which records were
        // cascaded (unique ids, no duplicates) and from which root.
        fields.cascadedIds = cascaded.map((item) => item.id)
        fields.cascade = { rootId: objectId, rootLayer: found.layer, count: cascaded.length }
      }
      const detail = makeDetail(fields, {
        revision: nextRevision,
        now,
        id: detailId,
        generatedBy: { kind: 'operator', sessionId: typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null, dreamId: null },
      })
      if (fields.cascadedIds !== undefined) {
        detail.cascadedIds = [...fields.cascadedIds]
        detail.cascade = { ...fields.cascade }
      }
      draft.details.push(detail)
      outcome = { status: target.status, newStatus, cascaded }
    }, {
      baseRevision: current.revision,
      reason: `feedback:${result}`,
      createdBy: 'operator',
      now,
    })

    return {
      ok: true,
      revision: commit.revision,
      detailId,
      target: objectId,
      targetLayer: found.layer,
      newStatus: outcome?.newStatus ?? found.record.status,
      status: outcome?.status ?? found.record.status,
      cascaded: Array.isArray(outcome?.cascaded) ? outcome.cascaded.map((item) => item.id) : [],
    }
  } catch (error) {
    return errorResult(error, 'feedback-failed')
  }
}

/**
 * Operator-only L4 validation entry (E3).
 *
 * This is NOT a model tool and is not reachable through dream patches. It
 * records an operator-authored primary L1 detail in a real (different)
 * context, then appends a validation signed with `createdBy: 'operator'` that
 * points at that evidence detail and carries the plugin-computed contextKey.
 * The validator (`checkCapabilityEvidence` / `validateStore`) only counts
 * validations shaped like this; model-supplied `validations` are never
 * accepted by the patch schema and never activate an L4.
 *
 * A successful validation activates a candidate/expired/contested capability
 * when the same evidence predicate used by the dream validator passes
 * (all derived L3s active + primary-rooted + scope context distinct). A
 * failure validation appends evidence and demotes an active capability to
 * contested.
 *
 * @returns {Promise<{ok:boolean, revision?:number, capabilityId?:string, l3Id?:string, outcome?:string, validation?:object, evidenceDetailId?:string, status?:string, code?:string, message?:string}>}
 */
export async function recordCapabilityValidation(repo, {
  capabilityId,
  l3Id,
  outcome = 'success',
  note = '',
  sessionId = null,
  now = Date.now(),
} = {}) {
  if (outcome !== 'success' && outcome !== 'failure') {
    return { ok: false, code: 'invalid-outcome', message: 'outcome must be success|failure' }
  }
  if (typeof capabilityId !== 'string' || capabilityId.length === 0) {
    return { ok: false, code: 'invalid-target', message: 'capabilityId is required' }
  }
  if (typeof l3Id !== 'string' || l3Id.length === 0) {
    return { ok: false, code: 'invalid-target', message: 'l3Id is required' }
  }
  try {
    const current = await repo.readCurrent()
    const capability = getRecord(current.store, 'capability', capabilityId)
    if (capability === null) {
      return { ok: false, code: 'not-found', message: `no capability ${capabilityId}` }
    }
    if (!(capability.derivedFrom ?? []).includes(l3Id)) {
      return { ok: false, code: 'l3-not-derived', message: `${l3Id} is not in ${capabilityId}.derivedFrom` }
    }
    const l3 = getRecord(current.store, 'experience', l3Id)
    if (l3 === null) {
      return { ok: false, code: 'not-found', message: `no experience ${l3Id}` }
    }
    if (!isLiveUpperRecord(current.store, 'experience', l3)) {
      return { ok: false, code: 'l3-not-active', message: `experience ${l3Id} must be active before an operator validation can count` }
    }
    const l3Evidence = activationEvidenceForRecord(current.store, 'experience', l3)
    if (l3Evidence.primaryFamilies.length < 2 || l3Evidence.inactiveDerivedIds.length > 0 || l3Evidence.untrustedOnly) {
      return { ok: false, code: 'l3-not-rooted', message: `experience ${l3Id} is not rooted in live primary evidence from >=2 source families` }
    }
    const cleanNote = stripPrivateSpans(String(note ?? '')).text.trim()
    const at = nowIso(now)
    const label = outcome === 'success' ? '成功' : '失败'
    const baseSummary = oneLine(targetSummary(capability, 'capability'))
    let content = stripPrivateSpans(
      `操作员验证（${label}）：能力 ${capabilityId}「${baseSummary}」在独立情境中${outcome === 'success' ? '验证成功' : '验证失败'}${cleanNote.length > 0 ? `。备注：${cleanNote}` : '。'}`,
    ).text
    if (content.length > 4000) content = `${content.slice(0, 3999)}…`
    const detail = makeDetail({
      title: truncate(`操作员验证（${label}）：${baseSummary || capabilityId}`, 200),
      content,
      kind: outcome === 'success' ? 'outcome' : 'failure',
      scope: isPlainObject(capability.scope) ? { ...capability.scope } : { level: 'global' },
      tags: ['operator-validation', outcome, `capability:${capabilityId}`],
      source: {
        actor: 'operator',
        at,
        ...(typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : {}),
      },
      evidenceGrade: 'primary',
      quote: content,
      trust: 'trusted',
    }, {
      revision: current.revision + 1,
      now,
      generatedBy: { kind: 'operator', sessionId: typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null, dreamId: null },
    })
    if (!detail.source.sessionId) detail.source.sessionId = 'operator'
    const context = deriveContextFromDetails(current.store, [detail])
    const l3Context = deriveExperienceContext(current.store, l3)
    if (context.contextKey === l3Context.contextKey) {
      return {
        ok: false,
        code: 'validation-context-same',
        message: 'operator evidence is in the same plugin-derived context as the source L3; validate from a different session/context',
      }
    }
    // Independence is set-disjointness: when the L3 draws on sessions A and B,
    // an operator detail authored from session A (or a session string that
    // embeds A) is a constituent source, not a second situation.
    const operatorFamilies = new Set(context.family.split('|').filter((item) => item.length > 0))
    for (const family of l3Evidence.primaryFamilies) {
      if (operatorFamilies.has(family)) {
        return {
          ok: false,
          code: 'validation-context-overlap',
          message: `operator validation session (${context.family}) is already one of the source families of L3 ${l3Id} (${l3Evidence.primaryFamilies.join('|')}); validate from a genuinely independent session/context`,
        }
      }
    }
    for (const other of Array.isArray(capability.validations) ? capability.validations : []) {
      if (typeof other?.evidenceDetailId !== 'string' || other.evidenceDetailId.length === 0) continue
      const otherDetail = getRecord(current.store, 'detail', other.evidenceDetailId)
      if (otherDetail === null) continue
      const otherFamily = detailSourceFamily(otherDetail)
      if (operatorFamilies.has(otherFamily)) {
        return {
          ok: false,
          code: 'validation-context-reused',
          message: `operator validation session (${context.family}) was already used by another validation of ${capabilityId}; each validation must come from an independent session/context`,
        }
      }
    }
    const validation = {
      l3Id,
      contextKey: context.contextKey,
      outcome,
      createdBy: 'operator',
      evidenceDetailId: detail.id,
      createdAt: at,
    }
    if (cleanNote.length > 0) validation.note = cleanNote
    let resultingStatus = capability.status
    const commit = await repo.commit((draft) => {
      const target = getRecord(draft, 'capability', capabilityId)
      if (target === null) throw lifecycleError('not-found', `no capability ${capabilityId}`)
      draft.details.push(clone(detail))
      if (!Array.isArray(target.validations)) target.validations = []
      target.validations.push(clone(validation))
      target.lastValidatedAt = at
      if (outcome === 'success') {
        const check = checkCapabilityEvidence(draft, target)
        if ((target.status === 'candidate' || target.status === 'expired' || target.status === 'contested') && check.structuralOk && check.ok) {
          target.status = 'active'
        }
      } else if (target.status === 'active') {
        target.status = 'contested'
      }
      resultingStatus = target.status
    }, {
      baseRevision: current.revision,
      reason: `operator-validation:${outcome}`,
      createdBy: 'operator',
      now,
    })
    return {
      ok: true,
      revision: commit.revision,
      capabilityId,
      l3Id,
      outcome,
      validation,
      evidenceDetailId: detail.id,
      status: resultingStatus,
    }
  } catch (error) {
    return errorResult(error, 'operator-validation-failed')
  }
}

// ===========================================================================
// shared cascade / text / suppression helpers
// ===========================================================================

/** Recursively collect every string leaf of a text-bearing value. */
function addDeepTexts(value, add) {
  if (typeof value === 'string') { add(value); return }
  if (Array.isArray(value)) {
    for (const item of value) addDeepTexts(item, add)
    return
  }
  if (isPlainObject(value)) {
    for (const child of Object.values(value)) addDeepTexts(child, add)
  }
}

/** Texts of a record (no derived title). Metadata can be excluded for the
 * live-store text-closure step so shared tags do not purge healthy siblings. */
function collectTexts(record, { includeTitle = false, includeMetadata = true } = {}) {
  const values = []
  const add = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed.length > 0 && !values.includes(trimmed)) values.push(trimmed)
  }
  if (isPlainObject(record)) {
    for (const field of CORE_TEXT_FIELDS) addDeepTexts(record[field], add)
    if (includeMetadata) {
      for (const field of METADATA_TEXT_FIELDS) addDeepTexts(record[field], add)
      // Free-text secondary fields: correction quotes copied into source and
      // operator notes on validations. Enum/derived fields (scope.level,
      // profileSection, contextKey, actors) are deliberately excluded so a
      // purge cannot cascade via shared structural metadata.
      if (isPlainObject(record.source)) add(record.source.quote)
      if (Array.isArray(record.validations)) {
        for (const validation of record.validations) {
          if (isPlainObject(validation)) add(validation.note)
        }
      }
    }
    if (includeTitle) add(record.title)
  }
  return values
}

/** Untrimmed string leaves, used to derive exact sha256 hash needles. */
function collectRawTexts(record, { includeTitle = false, includeMetadata = true } = {}) {
  const values = []
  const add = (value) => {
    if (typeof value !== 'string' || value.length === 0) return
    if (!values.includes(value)) values.push(value)
  }
  if (isPlainObject(record)) {
    for (const field of CORE_TEXT_FIELDS) addDeepTexts(record[field], add)
    if (includeMetadata) {
      for (const field of METADATA_TEXT_FIELDS) addDeepTexts(record[field], add)
      if (isPlainObject(record.source)) add(record.source.quote)
      if (Array.isArray(record.validations)) {
        for (const validation of record.validations) if (isPlainObject(validation)) add(validation.note)
      }
    }
    if (includeTitle) add(record.title)
  }
  return values
}

function textMatches(haystack, needle) {
  const h = normalizeMemoryText(haystack)
  const n = normalizeMemoryText(needle)
  if (n.length === 0) return false
  if (n.length >= 4) return h.includes(n)
  return h === n
}

function collectSourceRefs(records) {
  const refs = []
  for (const record of records) {
    if (!isPlainObject(record) || record.layer !== 'detail') continue
    const source = isPlainObject(record.source) ? record.source : {}
    const ref = normalizeRef(source)
    if (ref === null) continue
    if (!refs.some((existing) => existing.sessionId === ref.sessionId && existing.seq === ref.seq)) refs.push(ref)
  }
  return refs
}

/**
 * Upper-layer objects that (transitively) depend on `objectId`:
 * detail -> keys -> experiences -> capabilities; key -> experiences ->
 * capabilities; experience -> capabilities (derivedFrom OR validations).
 */
function collectDependents(store, layer, id) {
  const dependents = { key: new Set(), experience: new Set(), capability: new Set() }
  const keys = store.keys ?? []
  const experiences = store.experiences ?? []
  const capabilities = store.capabilities ?? []
  if (layer === 'detail') {
    for (const key of keys) if ((key.derivedFrom ?? []).includes(id)) dependents.key.add(key.id)
    // A capability validation cites a dedicated operator L1 evidence detail.
    for (const capability of capabilities) {
      if ((capability.validations ?? []).some((validation) => validation?.evidenceDetailId === id)) dependents.capability.add(capability.id)
    }
  } else if (layer === 'key') {
    for (const experience of experiences) if ((experience.derivedFrom ?? []).includes(id)) dependents.experience.add(experience.id)
  } else if (layer === 'experience') {
    for (const capability of capabilities) {
      if ((capability.derivedFrom ?? []).includes(id)) dependents.capability.add(capability.id)
      if ((capability.validations ?? []).some((validation) => validation?.l3Id === id)) dependents.capability.add(capability.id)
    }
  }
  let changed = true
  while (changed) {
    changed = false
    for (const experience of experiences) {
      if (dependents.experience.has(experience.id)) continue
      if ((experience.derivedFrom ?? []).some((keyId) => dependents.key.has(keyId))) {
        dependents.experience.add(experience.id)
        changed = true
      }
    }
    for (const capability of capabilities) {
      if (dependents.capability.has(capability.id)) continue
      const viaDerived = (capability.derivedFrom ?? []).some((expId) => dependents.experience.has(expId))
      const viaValidation = (capability.validations ?? []).some((validation) => dependents.experience.has(validation?.l3Id))
      if (viaDerived || viaValidation) {
        dependents.capability.add(capability.id)
        changed = true
      }
    }
  }
  return dependents
}

function archiveDependents(store, layer, id, { now, reason, mode }) {
  const dependents = collectDependents(store, layer, id)
  const iso = nowIso(now)
  const archived = []
  const touch = (record, targetLayer) => {
    if (record === null || record === undefined) return
    if (record.status === 'archived') {
      if (record.tombstoned !== true) record.tombstoned = true
      return
    }
    if (canTransition(targetLayer, record.status, 'archived')) record.status = 'archived'
    record.tombstoned = true
    record.tombstonedAt = iso
    record.tombstoneReason = `forgotten-dependency:${id}`
    record.tombstoneMode = mode
    archived.push(record.id)
  }
  for (const keyId of dependents.key) touch(getRecord(store, 'key', keyId), 'key')
  for (const experienceId of dependents.experience) touch(getRecord(store, 'experience', experienceId), 'experience')
  for (const capabilityId of dependents.capability) touch(getRecord(store, 'capability', capabilityId), 'capability')
  return { archived, dependents }
}

// ===========================================================================
// forget (tombstone + optional suppression; never physical delete)
// ===========================================================================

/**
 * Forget an object without deleting anything.
 *
 * Default mode 'suppress' (the user-facing forget semantics): append
 * suppression entries built from hashNormalizedText(content/statement/quote/…),
 * the subjectKey and the root details' sourceRefs, then tombstone the object +
 * descendants so default retrieval/injection hide them and capture/dream cannot
 * recreate them.
 *
 * mode 'archive' is an explicit operator preserve mode: tombstone + archive
 * without writing suppressions (retrieval still hides tombstoned records, but
 * the preserved evidence is not blocked from later re-extraction).
 *
 * @returns {Promise<{ok: boolean, revision?: number, suppressed?: number, archived?: string[], suppressionIds?: string[], mode?: string}>}
 */
export async function forgetObject(repo, { objectId, mode = 'suppress', reason = '', now = Date.now() } = {}) {
  const normalizedMode = mode === 'tombstone' || mode === 'forget' ? 'suppress' : mode
  if (normalizedMode !== 'archive' && normalizedMode !== 'suppress') {
    return { ok: false, code: 'invalid-mode', message: "mode must be 'archive' or 'suppress'" }
  }
  if (typeof objectId !== 'string' || objectId.length === 0) {
    return { ok: false, code: 'invalid-target', message: 'objectId is required' }
  }
  try {
    const current = await repo.readCurrent()
    const found = findRecord(current.store, objectId)
    if (found === null) {
      return { ok: false, code: 'not-found', message: `no memory object ${objectId}`, revision: current.revision }
    }
    const iso = nowIso(now)
    const cleanReason = stripPrivateSpans(String(reason ?? '')).text
    let summary = null

    const commit = await repo.commit((draft) => {
      const target = getRecord(draft, found.layer, objectId)
      if (target === null) throw lifecycleError('not-found', `no memory object ${objectId}`)

      // ---- collect the set that is being tombstoned (target + descendants) --
      const dependents = collectDependents(draft, found.layer, objectId)
      const affectedRecords = [target]
      for (const keyId of dependents.key) { const record = getRecord(draft, 'key', keyId); if (record) affectedRecords.push(record) }
      for (const experienceId of dependents.experience) { const record = getRecord(draft, 'experience', experienceId); if (record) affectedRecords.push(record) }
      for (const capabilityId of dependents.capability) { const record = getRecord(draft, 'capability', capabilityId); if (record) affectedRecords.push(record) }

      const addedSuppressions = []
      if (normalizedMode === 'suppress') {
        // Suppress the object's own text, the texts of descendants that are
        // tombstoned with it, and the target's root L1 evidence. Do NOT hash
        // the roots of dependency-tombstoned descendants: those may be shared
        // with healthy records outside the forgotten branch.
        const rootDetails = []
        if (found.layer === 'detail') {
          if (!rootDetails.includes(target)) rootDetails.push(target)
        } else {
          for (const detailId of rootDetailIds(draft, found.layer, target.id)) {
            const detail = getRecord(draft, 'detail', detailId)
            if (detail !== null && !rootDetails.includes(detail)) rootDetails.push(detail)
          }
        }
        // Capabilities archived with the target (directly or as dependents)
        // carry operator-validation evidence L1 that embeds the capability
        // principle. Include those details as root evidence so their text is
        // suppressed too.
        for (const record of affectedRecords) {
          if (record?.layer !== 'capability') continue
          for (const validation of Array.isArray(record.validations) ? record.validations : []) {
            const detail = getRecord(draft, 'detail', validation?.evidenceDetailId)
            if (detail !== null && !rootDetails.includes(detail)) rootDetails.push(detail)
          }
        }
        const textRecords = [...affectedRecords]
        for (const detail of rootDetails) if (!textRecords.includes(detail)) textRecords.push(detail)
        const texts = []
        for (const record of textRecords) {
          for (const text of collectTexts(record)) if (!texts.includes(text)) texts.push(text)
        }
        const hashes = []
        for (const text of texts) {
          const hash = hashNormalizedText(text)
          if (!hashes.includes(hash)) hashes.push(hash)
        }
        const sourceRefs = collectSourceRefs(textRecords)
        const subjectKey = found.layer === 'key' && typeof target.subjectKey === 'string' && target.subjectKey.length > 0
          ? target.subjectKey
          : (affectedRecords.find((record) => record.layer === 'key' && typeof record.subjectKey === 'string' && record.subjectKey.length > 0)?.subjectKey ?? null)
        const scope = isPlainObject(target.scope) ? { ...target.scope } : { level: 'global' }
        const createdRevision = current.revision + 1
        for (const hash of hashes) {
          if (draft.suppressions.some((entry) => entry?.normalizedTextHash === hash)) continue
          const entry = {
            id: `sup_${randomBytes(8).toString('hex')}`,
            normalizedTextHash: hash,
            scope,
            createdAt: iso,
            createdRevision,
            createdBy: 'user',
            reason: 'forget',
          }
          if (subjectKey !== null) entry.subjectKey = subjectKey
          if (sourceRefs.length > 0) entry.sourceRefs = sourceRefs.map((ref) => ({ ...ref }))
          addedSuppressions.push(entry)
        }
        draft.suppressions.push(...addedSuppressions)
      }

      // ---- tombstone target -------------------------------------------------
      const archived = []
      if (found.layer === 'detail') {
        target.tombstoned = true
        target.tombstonedAt = iso
        target.tombstoneMode = normalizedMode
        if (cleanReason.length > 0) target.tombstoneReason = cleanReason
        archived.push(target.id)
      } else {
        if (target.status !== 'archived' && canTransition(found.layer, target.status, 'archived')) target.status = 'archived'
        target.tombstoned = true
        target.tombstonedAt = iso
        target.tombstoneMode = normalizedMode
        if (cleanReason.length > 0) target.tombstoneReason = cleanReason
        archived.push(target.id)
      }

      // ---- tombstone descendants -------------------------------------------
      const cascade = archiveDependents(draft, found.layer, objectId, { now, reason: cleanReason, mode: normalizedMode })
      for (const id of cascade.archived) if (!archived.includes(id)) archived.push(id)

      summary = {
        archived,
        added: addedSuppressions,
        newStatus: target.status,
        affectedCount: affectedRecords.length,
      }
    }, {
      baseRevision: current.revision,
      reason: `forget:${normalizedMode}`,
      createdBy: 'operator',
      allowDetailMutation: found.layer === 'detail',
      coordinationMeta: privacyEpochMeta(now),
      now,
    })

    return {
      ok: true,
      revision: commit.revision,
      target: objectId,
      targetLayer: found.layer,
      mode: normalizedMode,
      status: summary?.newStatus ?? found.record.status,
      newStatus: summary?.newStatus ?? found.record.status,
      archived: summary?.archived ?? [],
      suppressed: summary?.added?.length ?? 0,
      suppressionIds: (summary?.added ?? []).map((entry) => entry.id),
    }
  } catch (error) {
    return errorResult(error, 'forget-failed')
  }
}

/**
 * Handle a natural-language "不要记这个 / don't remember this" request.
 *
 * Tries (in order) to locate an existing object by explicit id, by matching
 * object text in the message (quoted / residual target phrase or the message
 * containing the object text), or by the current sourceRef ({sessionId, seq}).
 * A located object is forgotten with the default suppress semantics. When
 * nothing can be located, a hash/sourceRef-only suppression is committed so a
 * later capture-extract from this message cannot re-create the content.
 * Never stores the raw message and never mints a capture token.
 *
 * @returns {Promise<{ok:boolean, kind?:string, mode?:string, targetId?:string|null, match?:string, revision?:number, suppressed?:number, archived?:string[], suppressionIds?:string[], message?:string, code?:string}>}
 */
export async function forgetFromMessage(repo, { sessionId, text, seq = null, now = Date.now() } = {}) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return { ok: false, code: 'invalid-target', message: 'sessionId is required' }
  }
  const publicText = stripPrivateSpans(typeof text === 'string' ? text : '').text
  if (publicText.trim().length === 0) {
    return { ok: false, code: 'invalid-target', message: 'message has no public text to suppress' }
  }
  try {
    const current = await repo.readCurrent()
    const store = current.store
    const explicitIds = []
    for (const match of publicText.matchAll(/\b([dkec]_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*)\b/g)) {
      if (findRecord(store, match[1]) !== null && !explicitIds.includes(match[1])) explicitIds.push(match[1])
    }
    const phrases = extractForgetTargetPhrases(publicText)
    const normalizedMessage = normalizeMemoryText(publicText)

    // 1) explicit object id
    let target = null
    if (explicitIds.length > 0) target = { id: explicitIds[0], match: 'id' }

    // 2) text match: quoted target phrase, residual phrase, or an existing
    //    record whose full text is contained in the message.
    if (target === null) {
      const layerRank = { capability: 4, experience: 3, key: 2, detail: 1 }
      let best = null
      for (const layer of LAYERS) {
        for (const record of store[COLLECTIONS[layer]] ?? []) {
          if (record === null || typeof record !== 'object' || record.tombstoned === true) continue
          const texts = collectTexts(record, { includeTitle: true })
          if (typeof record.title === 'string' && !texts.includes(record.title)) texts.push(record.title)
          let matchedLength = 0
          for (const value of texts) {
            const normalizedValue = normalizeMemoryText(value)
            if (normalizedValue.length < 2) continue
            for (const phrase of phrases) {
              if (normalizeMemoryText(phrase).length >= 2 && textMatches(value, phrase)) {
                matchedLength = Math.max(matchedLength, normalizeMemoryText(phrase).length)
              }
            }
            if (normalizedValue.length >= 4 && normalizedMessage.includes(normalizedValue)) {
              matchedLength = Math.max(matchedLength, normalizedValue.length)
            }
          }
          if (matchedLength > 0) {
            const score = layerRank[layer] * 100000 + matchedLength
            if (best === null || score > best.score) best = { id: record.id, score }
          }
        }
      }
      if (best !== null) target = { id: best.id, match: 'text' }
    }

    // 3) current sourceRef ({sessionId, seq})
    if (target === null && Number.isInteger(seq)) {
      const detail = (store.details ?? []).find((item) => item?.source?.sessionId === sessionId && item?.source?.seq === seq && item.tombstoned !== true)
      if (detail !== undefined) target = { id: detail.id, match: 'sourceRef' }
    }

    if (target !== null) {
      const applied = await forgetObject(repo, {
        objectId: target.id,
        mode: 'suppress',
        reason: 'user asked not to remember this',
        now,
      })
      return { ...applied, kind: 'forget', match: target.match, targetId: target.id }
    }

    // Nothing located: commit a hash/sourceRef-only suppression for the target
    // phrase(s) and the message itself. No raw text is stored.
    const hashTexts = []
    const addHashText = (value) => {
      if (typeof value !== 'string') return
      const trimmed = value.trim()
      if (trimmed.length >= 2 && !hashTexts.includes(trimmed)) hashTexts.push(trimmed)
    }
    for (const phrase of phrases) addHashText(phrase)
    addHashText(publicText)
    const hashes = [...new Set(hashTexts.map((value) => hashNormalizedText(value)))]
    const sourceRefs = Number.isInteger(seq) ? [{ sessionId, seq }] : []
    const addedEntries = []
    const commit = await repo.commit((draft) => {
      if (!Array.isArray(draft.suppressions)) draft.suppressions = []
      for (const hash of hashes) {
        if (draft.suppressions.some((entry) => entry?.normalizedTextHash === hash)) continue
        const entry = {
          id: `sup_${randomBytes(8).toString('hex')}`,
          normalizedTextHash: hash,
          scope: { level: 'global' },
          createdAt: nowIso(now),
          createdRevision: current.revision + 1,
          createdBy: 'user',
          reason: 'forget-request',
        }
        if (sourceRefs.length > 0) entry.sourceRefs = sourceRefs.map((ref) => ({ ...ref }))
        draft.suppressions.push(entry)
        addedEntries.push(entry)
      }
    }, {
      baseRevision: current.revision,
      reason: 'forget:request',
      createdBy: 'operator',
      coordinationMeta: privacyEpochMeta(now),
      now,
    })
    return {
      ok: true,
      kind: 'forget',
      mode: 'suppress',
      targetId: null,
      match: 'sourceRef-or-hash',
      revision: commit.revision,
      suppressed: addedEntries.length,
      suppressionIds: addedEntries.map((entry) => entry.id),
      archived: [],
    }
  } catch (error) {
    return errorResult(error, 'forget-failed')
  }
}

/**
 * After a privacy purge rewrites the legacy v2 files, the fingerprint recorded
 * at migration time no longer matches — which would make `checkV2Dirty` report
 * a false "old v2 writer" dirty state and pause automatic dream. Since the
 * change was our own intentional scrub, refresh the recorded fingerprint /
 * file hashes to the scrubbed state (best effort; only when a migration record
 * exists). Future external v2 writes are still detected.
 */
async function refreshLegacyV2Fingerprint({ repo, memoryDir, now, revision }) {
  try {
    const dir = resolve(memoryDir)
    if (!isV2StorePresent(dir)) return false
    const v2 = await readV2Store(dir)
    const fingerprint = v2Fingerprint(v2)
    const meta = repo.coordination.getMeta(V2_META_KEY, null)
    if (meta === null || typeof meta !== 'object') return false
    repo.coordination.setMeta(V2_META_KEY, {
      ...meta,
      fingerprint,
      fileHashes: Object.fromEntries((v2.files ?? []).map((file) => [file.relativePath, file.sha256])),
      lastPurgedAt: now,
      lastPurgedRevision: revision,
    })
    repo.coordination.setMeta(V2_FINGERPRINT_KEY, fingerprint)
    return true
  } catch {
    return false
  }
}

// ===========================================================================
// privacy hard purge (the ONLY physical delete path)
// ===========================================================================

/**
 * Compute the full cascade plan for a purge on `store` (pure, does not mutate):
 *   - objectId: target + its root detail(s) + everything deriving from them
 *   - text / query: every record whose text contains the needle
 *   - fixed point: reference cascade + text closure from every removed record
 */
function computePurgePlan(store, { objectId, text, query }) {
  const removed = {
    detail: new Map(), key: new Map(), experience: new Map(), capability: new Map(),
  }
  const add = (layer, record) => {
    if (record === undefined || record === null || typeof record.id !== 'string') return false
    if (removed[layer].has(record.id)) return false
    removed[layer].set(record.id, record)
    return true
  }
  const needles = []
  const addNeedle = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed.length > 0 && !needles.includes(trimmed)) needles.push(trimmed)
  }
  addNeedle(text)
  addNeedle(query)

  let targetLayer = null
  if (typeof objectId === 'string' && objectId.length > 0) {
    const found = findRecord(store, objectId)
    if (found === null) return { error: { code: 'not-found', message: `no memory object ${objectId}` } }
    targetLayer = found.layer
    add(found.layer, found.record)
    if (found.layer !== 'detail') {
      for (const detailId of rootDetailIds(store, found.layer, objectId)) {
        const detail = getRecord(store, 'detail', detailId)
        if (detail !== null) add('detail', detail)
      }
    }
  } else if (needles.length > 0) {
    for (const layer of LAYERS) {
      for (const record of store[COLLECTIONS[layer]] ?? []) {
        if (collectTexts(record, { includeTitle: true }).some((value) => needles.some((needle) => textMatches(value, needle)))) {
          add(layer, record)
        }
      }
    }
  } else {
    return { error: { code: 'invalid-argument', message: 'purgeObject requires objectId, text or query' } }
  }

  if (removed.detail.size + removed.key.size + removed.experience.size + removed.capability.size === 0) {
    return { error: { code: 'not-found', message: 'no memory object matched the purge request' } }
  }

  // Fixed point: ref cascade (down the layers) + text closure from removed records.
  let changed = true
  while (changed) {
    changed = false
    for (const key of store.keys ?? []) {
      if (removed.key.has(key.id)) continue
      if ((key.derivedFrom ?? []).some((id) => removed.detail.has(id))) {
        if (add('key', key)) changed = true
      }
    }
    for (const experience of store.experiences ?? []) {
      if (removed.experience.has(experience.id)) continue
      if ((experience.derivedFrom ?? []).some((id) => removed.key.has(id))) {
        if (add('experience', experience)) changed = true
      }
    }
    for (const capability of store.capabilities ?? []) {
      if (removed.capability.has(capability.id)) continue
      const viaDerived = (capability.derivedFrom ?? []).some((id) => removed.experience.has(id))
      const viaValidation = (capability.validations ?? []).some((validation) => removed.experience.has(validation?.l3Id))
      const viaEvidence = (capability.validations ?? []).some((validation) => typeof validation?.evidenceDetailId === 'string' && removed.detail.has(validation.evidenceDetailId))
      if (viaDerived || viaValidation || viaEvidence) {
        if (add('capability', capability)) changed = true
      }
    }
    // Capability validations embed the principle in a dedicated operator L1
    // detail; removing the capability must remove that evidence too.
    for (const capability of removed.capability.values()) {
      for (const validation of Array.isArray(capability.validations) ? capability.validations : []) {
        const detailId = validation?.evidenceDetailId
        if (typeof detailId !== 'string' || detailId.length === 0) continue
        const detail = getRecord(store, 'detail', detailId)
        if (detail !== null && !removed.detail.has(detailId)) add('detail', detail)
      }
    }
    const texts = []
    for (const layer of LAYERS) {
      for (const record of removed[layer].values()) {
        for (const value of collectTexts(record, { includeTitle: true, includeMetadata: false })) {
          if (!texts.includes(value)) texts.push(value)
        }
      }
    }
    for (const layer of LAYERS) {
      for (const record of store[COLLECTIONS[layer]] ?? []) {
        if (removed[layer].has(record.id)) continue
        if (collectTexts(record, { includeTitle: true, includeMetadata: false }).some((value) => texts.some((needle) => textMatches(value, needle)))) {
          if (add(layer, record)) changed = true
        }
      }
    }
  }

  const allRemoved = []
  for (const layer of LAYERS) for (const record of removed[layer].values()) allRemoved.push(record)
  // Core prose always participates in closure/artifact cleanup. Metadata
  // values (tags/files/externalRefs/subjectKey) are included only when they
  // do not also occur on a surviving record: a secret that only lives in
  // metadata is erased everywhere, while a shared generic tag ("vault",
  // "legacy-v2", ...) cannot make purge delete healthy siblings or flag the
  // current generation as residue.
  const corePurgedTexts = []
  for (const record of allRemoved) {
    for (const value of collectTexts(record, { includeTitle: true, includeMetadata: false })) if (!corePurgedTexts.includes(value)) corePurgedTexts.push(value)
  }
  const survivingTexts = []
  for (const layer of LAYERS) {
    for (const record of store[COLLECTIONS[layer]] ?? []) {
      if (removed[layer].has(record.id)) continue
      for (const value of collectTexts(record, { includeTitle: true })) if (!survivingTexts.includes(value)) survivingTexts.push(value)
    }
  }
  const metadataTexts = []
  for (const record of allRemoved) {
    for (const value of collectTexts(record, { includeMetadata: true })) {
      if (corePurgedTexts.includes(value) || metadataTexts.includes(value)) continue
      if (survivingTexts.some((surviving) => textMatches(surviving, value) || textMatches(value, surviving))) continue
      metadataTexts.push(value)
    }
  }
  const purgedTexts = [...corePurgedTexts]
  for (const value of metadataTexts) if (!purgedTexts.includes(value)) purgedTexts.push(value)
  const coreHashTexts = []
  for (const record of allRemoved) {
    for (const value of collectTexts(record, { includeMetadata: false })) if (!coreHashTexts.includes(value)) coreHashTexts.push(value)
  }
  const hashTexts = [...coreHashTexts]
  for (const value of metadataTexts) if (!hashTexts.includes(value)) hashTexts.push(value)
  // Raw (untrimmed) text values are kept only to derive extra hash needles for
  // hash-only artifacts; they are never persisted.
  const rawHashTexts = []
  const addRawHashText = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) addRawHashText(item)
      return
    }
    if (isPlainObject(value)) {
      for (const child of Object.values(value)) addRawHashText(child)
      return
    }
    if (typeof value === 'string' && value.length >= 4 && !rawHashTexts.includes(value)) rawHashTexts.push(value)
  }
  for (const record of allRemoved) {
    for (const value of collectRawTexts(record, { includeTitle: true, includeMetadata: false })) addRawHashText(value)
  }
  for (const value of metadataTexts) addRawHashText(value)
  // An explicit text/query purge is itself a suppression target / residue needle.
  for (const needle of needles) {
    if (!purgedTexts.includes(needle)) purgedTexts.push(needle)
    if (!hashTexts.includes(needle)) hashTexts.push(needle)
    addRawHashText(needle)
  }
  const purgedHashes = [...new Set(hashTexts.map((value) => hashNormalizedText(value)))]
  const sourceRefs = collectSourceRefs(allRemoved)
  const subjectKeys = []
  for (const record of allRemoved) {
    if (record.layer === 'key' && typeof record.subjectKey === 'string' && record.subjectKey.length > 0 && !subjectKeys.includes(record.subjectKey)) subjectKeys.push(record.subjectKey)
  }
  const targetRecord = typeof objectId === 'string' ? getRecord(store, targetLayer ?? 'detail', objectId) : null
  const scope = targetRecord !== null && isPlainObject(targetRecord.scope)
    ? { ...targetRecord.scope }
    : { level: 'global' }
  const targetSessions = [...new Set(sourceRefs.map((ref) => ref.sessionId).filter((sid) => typeof sid === 'string' && sid.length > 0))]
  const legacyIds = []
  for (const record of allRemoved) {
    if (typeof record.legacyId === 'string' && record.legacyId.length > 0 && !legacyIds.includes(record.legacyId)) legacyIds.push(record.legacyId)
  }
  return {
    removed,
    targetLayer,
    purgedTexts,
    rawHashTexts,
    purgedHashes,
    hashTexts,
    coreHashTexts,
    sourceRefs,
    subjectKeys,
    scope,
    targetSessions,
    legacyIds,
  }
}

function repairReferences(store, removed) {
  const removedDetail = removed.detail
  const removedKey = removed.key
  const removedExperience = removed.experience
  for (const key of store.keys ?? []) {
    if (Array.isArray(key.derivedFrom)) key.derivedFrom = key.derivedFrom.filter((id) => !removedDetail.has(id))
    if (Array.isArray(key.mergedFrom)) {
      const next = key.mergedFrom.filter((id) => !removedKey.has(id))
      if (next.length > 0) key.mergedFrom = next
      else delete key.mergedFrom
    }
    if (Array.isArray(key.contradicts)) {
      const next = key.contradicts.filter((id) => !removedKey.has(id))
      if (next.length > 0) key.contradicts = next
      else delete key.contradicts
    }
    if (key.supersededBy !== undefined && removedKey.has(key.supersededBy)) delete key.supersededBy
  }
  for (const experience of store.experiences ?? []) {
    if (Array.isArray(experience.derivedFrom)) experience.derivedFrom = experience.derivedFrom.filter((id) => !removedKey.has(id))
  }
  for (const capability of store.capabilities ?? []) {
    if (Array.isArray(capability.derivedFrom)) capability.derivedFrom = capability.derivedFrom.filter((id) => !removedExperience.has(id))
    if (Array.isArray(capability.validations)) {
      capability.validations = capability.validations.filter((validation) => !removedExperience.has(validation?.l3Id))
    }
  }
  for (const detail of store.details ?? []) {
    if (Array.isArray(detail.corrects)) {
      const next = detail.corrects.filter((id) => !removedDetail.has(id))
      if (next.length > 0) detail.corrects = next
      else delete detail.corrects
    }
  }
}

// ---- filesystem helpers for purge cleanup ---------------------------------

async function walkFiles(dir, base = dir, out = []) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return out
    throw error
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await walkFiles(full, base, out)
    else if (entry.isFile()) out.push({ path: full, relative: full.slice(base.length + 1).split('\\').join('/') })
  }
  return out
}

function rawNeedlesFor(purgedTexts, removedIds) {
  const needles = []
  const add = (value) => {
    if (typeof value !== 'string' || value.length === 0) return
    if (!needles.includes(value)) needles.push(value)
  }
  for (const text of purgedTexts) {
    if (typeof text !== 'string' || normalizeMemoryText(text).length < 4) continue
    add(text)
    // Older dream artifacts truncated raw model output to the first 2000
    // chars (e.g. `rawOutputSummary = first2000 + '…'`). A full-text needle
    // would miss those, so also scan for long prefixes of every purged text.
    // A 120-char prefix catches shorter truncations / summaries of the same
    // text; both are still long enough to avoid incidental matches.
    for (const length of [2000, 120]) {
      if (text.length > length) add(text.slice(0, length))
    }
  }
  for (const id of removedIds) if (typeof id === 'string' && id.length > 0) add(id)
  return needles
}

function bufferHasAny(buffer, needles) {
  if (needles.length === 0) return false
  const raw = buffer.toString('utf8')
  for (const needle of needles) {
    if (buffer.includes(Buffer.from(needle, 'utf8'))) return true
    const escaped = JSON.stringify(needle).slice(1, -1)
    if (escaped.length > 0 && escaped !== needle && raw.includes(escaped)) return true
  }
  return false
}

/**
 * Hash-only artifacts (e.g. the new `rawOutputSummary.sha256` metadata on dream
 * artifacts, or token `messageHash`/`quoteHashes` rows) contain no raw text but
 * are still derived from the purged content. Match those 64-hex digests too.
 */
function bufferHasHash(buffer, hashes) {
  if (hashes === null || hashes === undefined || hashes.size === 0) return false
  const raw = buffer.toString('utf8')
  for (const hash of hashes) {
    if (typeof hash === 'string' && hash.length === 64 && raw.includes(hash)) return true
  }
  return false
}

async function pathContainsAnyHash(path, hashes) {
  let info
  try {
    info = await stat(path)
  } catch {
    return false
  }
  if (info.isDirectory()) {
    const files = await walkFiles(path)
    for (const file of files) {
      let buffer
      try { buffer = await readFile(file.path) } catch { continue }
      if (bufferHasHash(buffer, hashes)) return true
    }
    return false
  }
  if (info.isFile()) {
    try { return bufferHasHash(await readFile(path), hashes) } catch { return false }
  }
  return false
}

async function pathContainsAny(path, needles) {
  let info
  try {
    info = await stat(path)
  } catch {
    return false
  }
  if (info.isDirectory()) {
    const files = await walkFiles(path)
    for (const file of files) {
      let buffer
      try { buffer = await readFile(file.path) } catch { continue }
      if (bufferHasAny(buffer, needles)) return true
    }
    return false
  }
  if (info.isFile()) {
    try { return bufferHasAny(await readFile(path), needles) } catch { return false }
  }
  return false
}

function idWasRemoved(removedIds, id) {
  if (removedIds instanceof Set) return removedIds.has(id)
  if (removedIds === null || removedIds === undefined) return false
  return Boolean(removedIds.detail?.has(id) || removedIds.key?.has(id) || removedIds.experience?.has(id) || removedIds.capability?.has(id))
}

function storeHasAny(store, removedIds, purgedTexts) {
  for (const layer of LAYERS) {
    for (const record of store[COLLECTIONS[layer]] ?? []) {
      if (idWasRemoved(removedIds, record.id)) return true
      for (const value of collectTexts(record, { includeTitle: true, includeMetadata: false })) {
        if (purgedTexts.some((needle) => textMatches(value, needle))) return true
      }
    }
  }
  return false
}

async function removeEntryPath(path, root) {
  const relative = path.slice(root.length + 1).split('\\').join('/')
  try {
    await rm(path, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

/**
 * Clean every derived / historical artifact that may still contain purged text:
 * old generations, index files, dream artifacts, captures, quarantine, backups,
 * coordination rows, then sweep the root for any residue.
 */
async function cleanupPurgeArtifacts({ repo, root, removedIds, removedIdList, purgedTexts, rawHashTexts, purgedHashes, purgedSessionIds, currentRevision, now }) {
  const needles = rawNeedlesFor(purgedTexts, removedIdList)
  const hashNeedles = new Set((purgedHashes ?? []).filter((value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)))
  for (const text of purgedTexts) {
    if (typeof text !== 'string' || text.length < 4) continue
    hashNeedles.add(sha256Hex(text))
  }
  for (const text of rawHashTexts ?? []) {
    if (typeof text !== 'string' || text.length < 4) continue
    hashNeedles.add(sha256Hex(text))
  }
  const result = {
    generationsRemoved: [],
    generationsRewritten: 0,
    backupsRemoved: 0,
    backupNames: [],
    indexFilesRemoved: 0,
    dreamsRemoved: 0,
    dreamIds: [],
    capturesRemoved: 0,
    quarantineRemoved: 0,
    otherFilesRemoved: 0,
    coordination: { tokensRemoved: 0, jobsRemoved: 0, rowsRemoved: 0, compactionsCleared: 0 },
    residue: [],
  }

  // ---- 1. older generations containing the text or a removed record --------
  let revisions = []
  try { revisions = await listGenerationRevisions(root) } catch { revisions = [] }
  for (const revision of revisions) {
    if (Number(revision) === Number(currentRevision)) continue
    const dir = generationDirOf(root, revision)
    let affected = await pathContainsAny(dir, needles)
    if (!affected) {
      try {
        const loaded = await readGeneration(root, revision, { verify: false })
        affected = storeHasAny(loaded.store, removedIds, purgedTexts)
      } catch { /* unreadable old generation is handled by the raw check above */ }
    }
    if (affected) {
      try {
        await removeGeneration(root, revision)
        result.generationsRemoved.push(revision)
      } catch { /* best effort; leftover caught by the sweep */ }
    }
  }
  result.generationsRewritten = result.generationsRemoved.length

  // ---- 2. index files (all derived; rebuildable) ----------------------------
  const indexDir = indexDirOf(root)
  if (existsSync(indexDir)) {
    let entries = []
    try { entries = await readdir(indexDir, { withFileTypes: true }) } catch { entries = [] }
    for (const entry of entries) {
      if (entry.isFile()) {
        try {
          await rm(join(indexDir, entry.name), { force: true })
          result.indexFilesRemoved += 1
        } catch { /* best effort */ }
      }
    }
  }

  // ---- 3. dream artifacts, captures, quarantine ----------------------------
  for (const [dir, counter, idList] of [
    [dreamsDirOf(root), 'dreamsRemoved', 'dreamIds'],
    [capturesDirOf(root), 'capturesRemoved', null],
    [quarantineDirOf(root), 'quarantineRemoved', null],
  ]) {
    if (!existsSync(dir)) continue
    let entries = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { entries = [] }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (await pathContainsAny(full, needles) || await pathContainsAnyHash(full, hashNeedles)) {
        if (await removeEntryPath(full, root)) {
          result[counter] += 1
          if (idList !== null) result[idList].push(entry.name)
        } else {
          result.residue.push(entry.name)
        }
      }
    }
  }

  // ---- 4. backups (v3 backups + v2 migration backups) ----------------------
  const backupsDir = backupDirOf(root)
  if (existsSync(backupsDir)) {
    let entries = []
    try { entries = await readdir(backupsDir, { withFileTypes: true }) } catch { entries = [] }
    for (const entry of entries) {
      const full = join(backupsDir, entry.name)
      if (await pathContainsAny(full, needles)) {
        if (await removeEntryPath(full, root)) {
          result.backupsRemoved += 1
          result.backupNames.push(entry.name)
        } else {
          result.residue.push(entry.name)
        }
      }
    }
  }

  // ---- 5. coordination rows (tokens, jobs, cycles, ...) + VACUUM ------------
  const coordination = repo.coordination
  if (coordination !== null && coordination.db !== null && coordination.db !== undefined) {
    try {
      const db = coordination.db
      try { db.exec('PRAGMA secure_delete = ON') } catch { /* best effort */ }
      const removedDetailIds = [...(removedIds.details ?? removedIds.detail ?? [])]
      const removedAllIdList = removedIdList
      // compactions ledger: keep the row (prevents catch-up re-capture) but
      // drop the reference to a removed detail.
      for (const detailId of removedDetailIds) {
        try {
          const info = db.prepare('UPDATE compactions SET detailId = NULL WHERE detailId = ?').run(detailId)
          result.coordination.compactionsCleared += Number(info.changes ?? 0)
        } catch { /* table may not exist */ }
      }
      const tables = ['tokens', 'jobs', 'cycles', 'usage', 'activity', 'agent_leases', 'compactions', 'meta']
      for (const table of tables) {
        let rows = []
        try { rows = db.prepare(`SELECT rowid AS __rowid, * FROM ${table}`).all() } catch { continue }
        for (const row of rows) {
          const { __rowid, ...rest } = row
          const serialized = JSON.stringify(rest)
          let hit = false
          if (bufferHasAny(Buffer.from(serialized, 'utf8'), needles)) hit = true
          if (!hit && bufferHasHash(Buffer.from(serialized, 'utf8'), hashNeedles)) hit = true
          if (!hit && table === 'tokens' && typeof rest.sessionId === 'string' && purgedSessionIds.has(rest.sessionId)) hit = true
          if (hit) {
            try {
              db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(__rowid)
              result.coordination.rowsRemoved += 1
              if (table === 'tokens') result.coordination.tokensRemoved += 1
              if (table === 'jobs') result.coordination.jobsRemoved += 1
            } catch { /* best effort */ }
          }
        }
      }
      // SQLite keeps deleted bytes in free pages / WAL unless vacuumed.
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* busy is fine */ }
      try { db.exec('VACUUM') } catch { /* best effort */ }
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* best effort */ }
    } catch { /* best effort; residue sweep below reports anything left */ }
  }

  // ---- 6. final sweep: remove anything else that still contains the text ----
  const currentGenDir = generationDirOf(root, currentRevision)
  const auditDir = join(root, 'audit')
  const allFiles = await walkFiles(root)
  for (const file of allFiles) {
    const relative = file.relative
    if (relative.startsWith('audit/')) continue
    const nearAudit = file.path.startsWith(auditDir + '/')
    if (nearAudit) continue
    let buffer
    try { buffer = await readFile(file.path) } catch { continue }
    if (!bufferHasAny(buffer, needles)) continue
    // Current generation must never be deleted; record any (should be empty) residue.
    if (file.path === currentGenDir || file.path.startsWith(currentGenDir + '/')) {
      result.residue.push(relative)
      continue
    }
    const base = relative.split('/')[0]
    if (base === 'coordination.db' || relative.startsWith('coordination.db-')) {
      result.residue.push(relative)
      continue
    }
    if (base === 'generations' || base === 'backups' || base === 'dreams' || base === 'captures' || base === 'quarantine') {
      // Handled above; if something survived there, remove the top-level entry.
      const entry = join(root, base, relative.split('/')[1] ?? '')
      if (existsSync(entry)) {
        await removeEntryPath(entry, root)
        if (existsSync(entry)) result.residue.push(relative)
        else result.otherFilesRemoved += 1
      }
      continue
    }
    // Unknown cache/artifact file: safe to remove (everything outside the
    // current generation, coordination db and hash-only audit is rebuilt).
    try {
      await rm(file.path, { force: true })
      if (existsSync(file.path)) result.residue.push(relative)
      else result.otherFilesRemoved += 1
    } catch {
      result.residue.push(relative)
    }
  }

  // ---- 7. verify the committed current store is clean ----------------------
  try {
    const final = await repo.readCurrent()
    if (Number(final.revision) !== Number(currentRevision)) {
      // Another writer advanced current while purging; do not claim success.
      result.residue.push('<current-advanced-concurrently>')
    } else {
      const dirtyIds = new Set(removedIds.detail)
      for (const layer of ['key', 'experience', 'capability']) for (const id of removedIds[layer]) dirtyIds.add(id)
      if (storeHasAny(final.store, dirtyIds, purgedTexts)) result.residue.push('<current-store>')
    }
  } catch {
    result.residue.push('<current-unreadable>')
  }

  return result
}

// ===========================================================================
// legacy v2 directory scrubbing (privacy hard erase beyond the v3 root)
// ===========================================================================
//
// After a v2 -> v3 migration the old memory dir is kept read-only as a
// rollback copy. A privacy hard erase must cover it as well, otherwise the
// erased text would still sit in profile.json / sessions/*.json / backups.
// Only the canonical v2 data files + memory-backup snapshots are rewritten
// (entries dropped); the derived v2 search index (memory.db, rebuildable) and
// v2 export bundles (checksum would break) are removed when they contain the
// text. Unrelated entries/files survive. DSH session logs are never touched
// (they live outside memoryDir).

function atomicWriteJson(path, value) {
  const tmp = join(dirname(path), `.purge-${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
  return writeFile(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8').then(() => rename(tmp, path))
}

function makeLegacyMatcher({ texts = [], legacyIds = [] } = {}) {
  const needles = []
  const addNeedle = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed.length === 0) return
    if (!needles.includes(trimmed)) needles.push(trimmed)
    for (const line of trimmed.split(/\r?\n/)) {
      const part = line.trim()
      if (part.length >= 4 && !needles.includes(part)) needles.push(part)
    }
  }
  for (const text of texts) addNeedle(text)
  const ids = new Set()
  const globalIds = new Set()
  const profilePoints = new Map()
  const correctionIndexes = new Set()
  for (const legacyId of legacyIds) {
    if (typeof legacyId !== 'string' || legacyId.length === 0) continue
    ids.add(legacyId)
    let match
    if ((match = /^profile:([^:]+):(\d+)$/.exec(legacyId)) !== null) {
      const section = match[1]
      if (!profilePoints.has(section)) profilePoints.set(section, new Set())
      profilePoints.get(section).add(Number(match[2]))
    } else if ((match = /^global:(.+)$/.exec(legacyId)) !== null) {
      globalIds.add(match[1])
    } else if ((match = /^correction:(\d+):/.exec(legacyId)) !== null) {
      correctionIndexes.add(Number(match[1]))
    }
  }
  const hitString = (value) => {
    if (typeof value !== 'string') return false
    if (ids.has(value)) return true
    for (const needle of needles) if (textMatches(value, needle)) return true
    return false
  }
  const hitDeep = (value) => {
    if (typeof value === 'string') return hitString(value)
    if (Array.isArray(value)) return value.some((item) => hitDeep(item))
    if (isPlainObject(value)) return Object.values(value).some((item) => hitDeep(item))
    return false
  }
  const rawNeedles = needles.filter((needle) => normalizeMemoryText(needle).length >= 4)
  const scanNeedles = [...new Set([...rawNeedles, ...ids])]
  return { needles, ids, globalIds, profilePoints, correctionIndexes, hitString, hitDeep, scanNeedles }
}

function scrubLegacyArray(array, matcher, { correctionIndexes = null } = {}) {
  let removed = 0
  const kept = []
  for (let index = 0; index < array.length; index++) {
    const entry = array[index]
    if (correctionIndexes !== null && correctionIndexes.has(index)) {
      removed += 1
      continue
    }
    if (typeof entry === 'string') {
      if (matcher.hitString(entry)) { removed += 1; continue }
      kept.push(entry)
      continue
    }
    if (isPlainObject(entry)) {
      if (typeof entry.id === 'string' && matcher.globalIds.has(entry.id)) { removed += 1; continue }
      if (matcher.hitDeep(entry)) { removed += 1; continue }
      kept.push(entry)
      continue
    }
    if (Array.isArray(entry)) {
      const nested = scrubLegacyArray(entry, matcher)
      removed += nested.removed
      kept.push(nested.changed ? nested.value : entry)
      continue
    }
    kept.push(entry)
  }
  return { value: kept, removed, changed: removed > 0, drop: false }
}

function scrubLegacyProfile(parsed, matcher) {
  let removed = 0
  if (isPlainObject(parsed.sections)) {
    for (const [section, points] of Object.entries(parsed.sections)) {
      if (!Array.isArray(points)) continue
      const dropIndexes = matcher.profilePoints.get(section)
      const kept = []
      for (let index = 0; index < points.length; index++) {
        const point = points[index]
        const hit = (dropIndexes !== undefined && dropIndexes.has(index)) ||
          (typeof point === 'string' ? matcher.hitString(point) : isPlainObject(point) && matcher.hitDeep(point))
        if (hit) { removed += 1; continue }
        kept.push(point)
      }
      parsed.sections[section] = kept
    }
  }
  return { value: parsed, removed, changed: removed > 0, drop: false }
}

function scrubLegacySession(parsed, matcher) {
  let removed = 0
  let changed = false
  const original = Array.isArray(parsed.memories) ? parsed.memories : null
  const hadMemories = original !== null && original.length > 0
  if (original !== null) {
    const kept = []
    for (const memory of original) {
      if (!isPlainObject(memory)) { kept.push(memory); continue }
      const idHit = typeof memory.id === 'string' && matcher.ids.has(memory.id)
      if (idHit || matcher.hitDeep(memory)) { removed += 1; changed = true; continue }
      kept.push(memory)
    }
    parsed.memories = kept
  }
  for (const field of ['title', 'summary']) {
    if (typeof parsed[field] === 'string' && matcher.hitString(parsed[field])) {
      parsed[field] = null
      removed += 1
      changed = true
    }
  }
  return {
    value: parsed,
    removed,
    changed,
    drop: hadMemories && Array.isArray(parsed.memories) && parsed.memories.length === 0,
  }
}

function scrubLegacyDeep(value, matcher, state) {
  if (typeof value === 'string') {
    if (matcher.hitString(value)) { state.removed += 1; return null }
    return value
  }
  if (Array.isArray(value)) {
    const out = []
    for (const item of value) {
      const next = scrubLegacyDeep(item, matcher, state)
      if (next === null) continue
      out.push(next)
    }
    return out
  }
  if (isPlainObject(value)) {
    const out = {}
    let dropped = false
    for (const [key, child] of Object.entries(value)) {
      const next = scrubLegacyDeep(child, matcher, state)
      if (next === null) { dropped = true; continue }
      out[key] = next
    }
    if (dropped) state.changed = true
    return out
  }
  return value
}

function scrubLegacyJsonByShape(parsed, matcher) {
  if (Array.isArray(parsed)) return scrubLegacyArray(parsed, matcher)
  if (isPlainObject(parsed) && isPlainObject(parsed.sections)) return scrubLegacyProfile(parsed, matcher)
  if (isPlainObject(parsed) && Array.isArray(parsed.memories)) return scrubLegacySession(parsed, matcher)
  if (isPlainObject(parsed)) {
    if (!matcher.hitDeep(parsed)) return { value: parsed, removed: 0, changed: false, drop: false }
    const state = { removed: 0, changed: false }
    const value = scrubLegacyDeep(parsed, matcher, state)
    return { value, removed: state.removed, changed: state.changed || state.removed > 0, drop: false }
  }
  if (typeof parsed === 'string') {
    if (matcher.hitString(parsed)) return { value: '', removed: 1, changed: true, drop: false }
  }
  return { value: parsed, removed: 0, changed: false, drop: false }
}

async function scanLegacyResidue(dir, rootResolved, matcher) {
  const residue = []
  const files = await walkFiles(dir)
  for (const file of files) {
    if (file.path === rootResolved || file.path.startsWith(rootResolved + sep)) continue
    let buffer
    try { buffer = await readFile(file.path) } catch { continue }
    let hit = bufferHasAny(buffer, matcher.scanNeedles)
    if (!hit && /\.json$/i.test(file.path)) {
      try {
        const parsed = JSON.parse(buffer.toString('utf8'))
        hit = matcher.hitDeep(parsed)
      } catch { /* not json */ }
    }
    if (hit) residue.push(`legacy-v2:${relative(dir, file.path).split(sep).join('/')}`)
  }
  return residue
}

async function scrubLegacyV2({ memoryDir, root, texts = [], legacyIds = [] } = {}) {
  const summary = {
    skipped: true,
    reason: null,
    memoryDir: null,
    filesScanned: 0,
    filesRewritten: 0,
    entriesRemoved: 0,
    backupsRemoved: 0,
    backupsRewritten: 0,
    filesRemoved: 0,
    indexFilesRemoved: 0,
  }
  if (typeof memoryDir !== 'string' || memoryDir.trim().length === 0) {
    summary.reason = 'no-memory-dir'
    return { legacyV2: summary, residue: [] }
  }
  const dir = resolve(memoryDir)
  if (!existsSync(dir)) {
    summary.reason = 'memory-dir-missing'
    return { legacyV2: summary, residue: [] }
  }
  const rootResolved = resolve(root)
  if (dir === rootResolved || dir.startsWith(rootResolved + sep)) {
    summary.reason = 'memory-dir-inside-v3-root'
    return { legacyV2: summary, residue: [] }
  }
  summary.skipped = false
  summary.memoryDir = dir
  const matcher = makeLegacyMatcher({ texts, legacyIds })
  const allFiles = await walkFiles(dir)
  const rootPrefix = rootResolved + sep
  const files = allFiles.filter((file) => !(file.path === rootResolved || file.path.startsWith(rootPrefix)))
  summary.filesScanned = files.length
  if (matcher.needles.length === 0 && matcher.ids.size === 0) {
    return { legacyV2: summary, residue: [] }
  }

  for (const file of files) {
    const rel = relative(dir, file.path).split(sep).join('/')
    const isBackup = rel.startsWith('memory-backup/')
    const isDb = rel === 'memory.db' || rel.startsWith('memory.db-')
    const isTransfer = rel.startsWith('transfer/')
    let buffer
    try { buffer = await readFile(file.path) } catch { continue }
    let hit = bufferHasAny(buffer, matcher.scanNeedles)
    if (!hit && /\.json$/i.test(file.path)) {
      try {
        const parsed = JSON.parse(buffer.toString('utf8'))
        hit = matcher.hitDeep(parsed)
      } catch { /* not json */ }
    }
    if (!hit) continue

    // ---- derived v2 search index (rebuildable) -----------------------------
    // Drop the whole db + WAL/SHM/journal set: deleting only one companion
    // could leave the index in an inconsistent state.
    if (isDb) {
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const target = join(dir, `memory.db${suffix}`)
        if (!existsSync(target)) continue
        try { await rm(target, { force: true }); summary.indexFilesRemoved += 1 } catch { /* best effort */ }
      }
      continue
    }
    // ---- v2 export bundles: rewriting would break the checksum -> remove ---
    if (isTransfer) {
      try { await rm(file.path, { force: true }); summary.filesRemoved += 1 } catch { /* best effort */ }
      continue
    }
    // ---- memory-backup snapshots -------------------------------------------
    if (isBackup) {
      if (!/\.json$/i.test(file.path)) {
        try { await rm(file.path, { force: true }); summary.backupsRemoved += 1 } catch { /* best effort */ }
        continue
      }
      let parsed
      try { parsed = JSON.parse(buffer.toString('utf8')) } catch { parsed = undefined }
      if (parsed === undefined) {
        try { await rm(file.path, { force: true }); summary.backupsRemoved += 1 } catch { /* best effort */ }
        continue
      }
      const result = scrubLegacyJsonByShape(parsed, matcher)
      if (!result.changed) {
        // Raw hit without a structured match: remove the copy rather than leave text.
        try { await rm(file.path, { force: true }); summary.backupsRemoved += 1 } catch { /* best effort */ }
        continue
      }
      summary.entriesRemoved += result.removed
      if (result.drop) {
        try { await rm(file.path, { force: true }); summary.backupsRemoved += 1 } catch { /* best effort */ }
        continue
      }
      const serialized = JSON.stringify(result.value, null, 2) + '\n'
      if (bufferHasAny(Buffer.from(serialized, 'utf8'), matcher.scanNeedles) || matcher.hitDeep(result.value)) {
        try { await rm(file.path, { force: true }); summary.backupsRemoved += 1 } catch { /* best effort */ }
        continue
      }
      try { await atomicWriteJson(file.path, result.value); summary.backupsRewritten += 1 } catch { /* best effort */ }
      continue
    }
    // ---- canonical v2 JSON data files --------------------------------------
    if (!/\.json$/i.test(file.path)) continue // unknown non-JSON file: the residue scan reports it, never touched
    let parsed
    try { parsed = JSON.parse(buffer.toString('utf8')) } catch {
      try { await rm(file.path, { force: true }); summary.filesRemoved += 1 } catch { /* best effort */ }
      continue
    }
    let result
    if (rel === 'corrections-log.json' && Array.isArray(parsed)) {
      result = scrubLegacyArray(parsed, matcher, { correctionIndexes: matcher.correctionIndexes })
    } else if (rel === 'profile.json' || (isPlainObject(parsed) && isPlainObject(parsed.sections))) {
      result = scrubLegacyProfile(parsed, matcher)
    } else if (rel.startsWith('sessions/') && isPlainObject(parsed) && Array.isArray(parsed.memories)) {
      result = scrubLegacySession(parsed, matcher)
    } else if (Array.isArray(parsed) || isPlainObject(parsed)) {
      result = scrubLegacyJsonByShape(parsed, matcher)
    } else {
      continue
    }
    if (!result.changed) continue
    summary.entriesRemoved += result.removed
    if (result.drop) {
      try { await rm(file.path, { force: true }); summary.filesRemoved += 1 } catch { /* best effort */ }
      continue
    }
    const serialized = JSON.stringify(result.value, null, 2) + '\n'
    if (bufferHasAny(Buffer.from(serialized, 'utf8'), matcher.scanNeedles) || matcher.hitDeep(result.value)) {
      // Structure could not fully remove the text → drop the file (better than residue).
      try { await rm(file.path, { force: true }); summary.filesRemoved += 1 } catch { /* best effort */ }
      continue
    }
    try { await atomicWriteJson(file.path, result.value); summary.filesRewritten += 1 } catch { /* best effort */ }
  }

  const residue = await scanLegacyResidue(dir, rootResolved, matcher)
  return { legacyV2: summary, residue }
}

/**
 * Privacy hard delete. Requires `confirm === true` (otherwise returns
 * `{ok:false, code:'confirm-required'}` and writes nothing).
 *
 * Inputs (one of):
 *   - `objectId`: target object; removes the target + its root details + every
 *     object that references those details (cascade)
 *   - `text` / `query`: removes every record whose text contains the needle
 *     (normalized; substring for needles >= 4 chars, exact for shorter)
 *
 * Then: appends hash-only suppression entries so the erased content cannot be
 * re-captured, removes matching suppressions, drops references to removed
 * records from remaining records, deletes matching old generations, index
 * files, dream artifacts, captures, quarantine and backups, cleans coordination
 * rows + VACUUMs, writes a hash/count/time-only audit line and verifies the
 * current store is clean. Current revision never becomes invalid.
 *
 * @param {import('./store/repository.js').Repository} repo
 * @param {{objectId?: string, query?: string, text?: string, confirm?: boolean, now?: number, config?: object}} options
 */
export async function purgeObject(repo, { objectId, query, text, confirm = false, now = Date.now(), config = null } = {}) {
  if (confirm !== true) {
    let revision
    try { revision = await repo.currentRevision() } catch { /* ignore */ }
    return {
      ok: false,
      code: 'confirm-required',
      message: 'privacy purge is irreversible and requires explicit confirm:true',
      ...(revision !== undefined ? { revision } : {}),
    }
  }
  if (
    (typeof objectId !== 'string' || objectId.length === 0) &&
    (typeof text !== 'string' || text.trim().length === 0) &&
    (typeof query !== 'string' || query.trim().length === 0)
  ) {
    return { ok: false, code: 'invalid-argument', message: 'purgeObject requires objectId, text or query' }
  }

  try {
    const current = await repo.readCurrent()
    let planSummary = null

    const commit = await repo.commit((draft) => {
      let plan = computePurgePlan(draft, { objectId, query, text })
      // `/memory purge <text>` and older bridge/command callers may pass the
      // same value as both objectId and text. If it is not a known object id,
      // fall back to the text/query purge instead of failing with not-found.
      if (
        plan.error !== undefined && plan.error.code === 'not-found' &&
        typeof objectId === 'string' && objectId.length > 0 &&
        ((typeof text === 'string' && text.trim().length > 0) || (typeof query === 'string' && query.trim().length > 0))
      ) {
        plan = computePurgePlan(draft, { query, text })
      }
      if (plan.error !== undefined) throw lifecycleError(plan.error.code, plan.error.message)
      const { removed, purgedTexts, rawHashTexts, purgedHashes, hashTexts, coreHashTexts, subjectKeys, sourceRefs, scope, targetSessions } = plan
      // drop objects
      const removedIds = { details: [], keys: [], experiences: [], capabilities: [] }
      for (const layer of LAYERS) {
        const coll = COLLECTIONS[layer]
        const ids = removed[layer]
        if (ids.size === 0) continue
        removedIds[coll] = [...ids.keys()]
        draft[coll] = draft[coll].filter((record) => !ids.has(record.id))
      }
      repairReferences(draft, removed)

      // suppressions: drop entries whose hash matches purged text, then add a
      // hash-only suppression for each purged text (blocks re-capture).
      const hashSet = new Set(purgedHashes)
      let suppressionsRemoved = 0
      const kept = []
      for (const entry of draft.suppressions) {
        if (entry !== null && typeof entry === 'object' && typeof entry.normalizedTextHash === 'string' && hashSet.has(entry.normalizedTextHash)) {
          suppressionsRemoved += 1
          continue
        }
        kept.push(entry)
      }
      const added = []
      const createdRevision = current.revision + 1
      for (const hash of purgedHashes) {
        if (kept.some((entry) => entry?.normalizedTextHash === hash)) continue
        const entry = {
          id: `sup_${randomBytes(8).toString('hex')}`,
          normalizedTextHash: hash,
          scope: { ...scope },
          createdAt: nowIso(now),
          createdRevision,
          createdBy: 'user',
          reason: 'privacy-purge',
        }
        if (subjectKeys.length > 0) entry.subjectKey = subjectKeys[0]
        // Only source refs that identify one concrete message (seq present).
        // A session-only ref (e.g. the synthetic `legacy-profile` session of
        // migrated profile points) would suppress *every* detail in that
        // session, leaving healthy migrated keys without evidence.
        const specificSourceRefs = sourceRefs.filter((ref) => Number.isInteger(ref.seq))
        if (specificSourceRefs.length > 0) entry.sourceRefs = specificSourceRefs.map((ref) => ({ ...ref }))
        added.push(entry)
      }
      draft.suppressions = kept.concat(added)

      planSummary = {
        removedIds,
        counts: {
          details: removedIds.details.length,
          keys: removedIds.keys.length,
          experiences: removedIds.experiences.length,
          capabilities: removedIds.capabilities.length,
          suppressionsRemoved,
          suppressionsAdded: added.length,
          total: removedIds.details.length + removedIds.keys.length + removedIds.experiences.length + removedIds.capabilities.length,
        },
        purgedTexts,
        rawHashTexts,
        hashTexts,
        coreHashTexts,
        purgedHashes,
        targetSessions,
        legacyIds: plan.legacyIds ?? [],
      }
    }, {
      baseRevision: current.revision,
      reason: 'privacy:purge',
      createdBy: 'operator',
      allowDetailMutation: true,
      coordinationMeta: privacyEpochMeta(now),
      now,
    })

    const removedIdList = []
    for (const layer of LAYERS) for (const id of planSummary.removedIds[COLLECTIONS[layer]]) removedIdList.push(id)
    const removedIdSet = {
      detail: new Set(planSummary.removedIds.details),
      key: new Set(planSummary.removedIds.keys),
      experience: new Set(planSummary.removedIds.experiences),
      capability: new Set(planSummary.removedIds.capabilities),
    }
    const cleanup = await cleanupPurgeArtifacts({
      repo,
      root: repo.root,
      removedIds: removedIdSet,
      removedIdList,
      purgedTexts: planSummary.purgedTexts,
      rawHashTexts: planSummary.rawHashTexts,
      purgedHashes: planSummary.purgedHashes,
      purgedSessionIds: new Set(planSummary.targetSessions),
      currentRevision: commit.revision,
      now,
    })

    // Also scrub the legacy v2 memory dir kept for rollback (config.memoryDir):
    // profile/global/sessions/corrections/memory-backup snapshots + derived
    // index. Skipped gracefully when config.memoryDir is absent.
    // Legacy v2 dir: use core prose needles only. Metadata tags such as
    // "legacy" or "vault" are generic and must not erase unrelated v2 entries
    // whose session ids/titles merely contain that substring.
    const legacyTexts = [...(planSummary.coreHashTexts ?? planSummary.hashTexts)]
    if (typeof text === 'string' && text.trim().length > 0) legacyTexts.push(text)
    if (typeof query === 'string' && query.trim().length > 0) legacyTexts.push(query)
    const legacy = await scrubLegacyV2({
      memoryDir: isPlainObject(config) ? config.memoryDir : null,
      root: repo.root,
      texts: legacyTexts,
      legacyIds: planSummary.legacyIds ?? [],
    })
    if (legacy.residue.length > 0) cleanup.residue.push(...legacy.residue)
    const legacyChanged = legacy.legacyV2.skipped !== true && (
      legacy.legacyV2.filesRewritten + legacy.legacyV2.entriesRemoved + legacy.legacyV2.backupsRemoved +
      legacy.legacyV2.backupsRewritten + legacy.legacyV2.filesRemoved + legacy.legacyV2.indexFilesRemoved > 0
    )
    if (legacyChanged && isPlainObject(config) && typeof config.memoryDir === 'string') {
      await refreshLegacyV2Fingerprint({ repo, memoryDir: config.memoryDir, now, revision: commit.revision })
    }

    // hash/count/time-only audit line (NO content)
    let auditPath = null
    try {
      const auditDir = join(repo.root, 'audit')
      await mkdir(auditDir, { recursive: true })
      auditPath = join(auditDir, 'purge.jsonl')
      const line = {
        kind: 'privacy-purge',
        at: nowIso(now),
        revision: commit.revision,
        hashes: [...planSummary.purgedHashes].sort(),
        counts: planSummary.counts,
        backupsRemoved: cleanup.backupsRemoved,
        generationsRemoved: cleanup.generationsRemoved,
        indexFilesRemoved: cleanup.indexFilesRemoved,
        dreamsRemoved: cleanup.dreamsRemoved,
        legacyV2: {
          filesScanned: legacy.legacyV2.filesScanned,
          filesRewritten: legacy.legacyV2.filesRewritten,
          entriesRemoved: legacy.legacyV2.entriesRemoved,
          backupsRemoved: legacy.legacyV2.backupsRemoved,
          backupsRewritten: legacy.legacyV2.backupsRewritten,
          filesRemoved: legacy.legacyV2.filesRemoved,
          indexFilesRemoved: legacy.legacyV2.indexFilesRemoved,
        },
        residue: cleanup.residue.length,
      }
      await appendFile(auditPath, JSON.stringify(line) + '\n', 'utf8')
    } catch {
      auditPath = null
    }

    // final sanity: current store must still validate after cleanup
    let currentValid = true
    let validationErrors = []
    try {
      const final = await repo.readCurrent()
      const validation = validateStore(final.store, { config: repo.config })
      currentValid = validation.ok
      validationErrors = validation.errors ?? []
    } catch {
      currentValid = false
    }

    return {
      ok: cleanup.residue.length === 0 && currentValid,
      revision: commit.revision,
      removed: planSummary.counts,
      removedIds: planSummary.removedIds,
      hashes: [...planSummary.purgedHashes].sort(),
      backupsRemoved: cleanup.backupsRemoved,
      backupNames: cleanup.backupNames,
      generationsRewritten: cleanup.generationsRewritten,
      generationsRemoved: cleanup.generationsRemoved,
      indexFilesRemoved: cleanup.indexFilesRemoved,
      dreamsRemoved: cleanup.dreamsRemoved,
      dreamIds: cleanup.dreamIds,
      capturesRemoved: cleanup.capturesRemoved,
      quarantineRemoved: cleanup.quarantineRemoved,
      otherFilesRemoved: cleanup.otherFilesRemoved,
      coordination: cleanup.coordination,
      legacyV2: legacy.legacyV2,
      residue: cleanup.residue,
      auditPath,
      currentValid,
      ...(validationErrors.length > 0 ? { validationErrors } : {}),
    }
  } catch (error) {
    return errorResult(error, 'purge-failed')
  }
}

/**
 * Text-based privacy hard delete: erases every occurrence of `text` from all
 * four layers and all derived/historical artifacts. Requires confirm === true.
 */
export async function purgeText(repo, { text, confirm = false, now = Date.now(), config } = {}) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { ok: false, code: 'invalid-argument', message: 'purgeText requires a non-empty text' }
  }
  return purgeObject(repo, { text, confirm, now, config })
}

// ===========================================================================
// maintenance scan (read-only: report, never delete / never auto-expire)
// ===========================================================================

function isRootTombstoned(store, detailId) {
  const detail = getRecord(store, 'detail', detailId)
  return detail === null || isTombstoned(detail)
}

const TERMINAL_STATUSES = new Set(['archived', 'superseded', 'rejected'])

/**
 * Read-only maintenance scan:
 *   - reviewAfter <= now  -> expiredCandidateIds (NEVER auto-expires; the user
 *     must confirm via feedback)
 *   - orphans: upper records whose evidence chain is unusable (no derivedFrom,
 *     all dependencies inactive, or all root details tombstoned)
 *   - informational lists: unreferenced details, tombstoned details, contested
 *     records, needsReview flags, dangling references, active budget usage.
 *
 * Performs no commit, no writes and no deletes.
 *
 * @param {import('./store/repository.js').Repository} repo
 * @param {{now?: number, config?: object}} [options]
 */
export async function maintenanceScan(repo, { now = Date.now(), config = null } = {}) {
  const current = await repo.readCurrent()
  const store = current.store
  const cfg = config ?? repo.config ?? {}
  const validationCfg = cfg.validation ?? {}

  const expiredCandidates = []
  for (const layer of UPPER_LAYERS) {
    for (const record of store[COLLECTIONS[layer]] ?? []) {
      if (TERMINAL_STATUSES.has(record.status)) continue
      if (typeof record.reviewAfter !== 'string') continue
      const at = Date.parse(record.reviewAfter)
      if (Number.isFinite(at) && at <= now) {
        expiredCandidates.push({
          id: record.id,
          layer,
          status: record.status,
          reviewAfter: record.reviewAfter,
          overdueMs: now - at,
        })
      }
    }
  }
  expiredCandidates.sort((a, b) => b.overdueMs - a.overdueMs || a.id.localeCompare(b.id))
  const expiredCandidateIds = expiredCandidates.map((item) => item.id)

  const keyById = new Map((store.keys ?? []).map((record) => [record.id, record]))
  const experienceById = new Map((store.experiences ?? []).map((record) => [record.id, record]))
  const detailById = new Map((store.details ?? []).map((record) => [record.id, record]))
  const keyReferencedDetails = new Set()
  for (const key of store.keys ?? []) for (const id of key.derivedFrom ?? []) keyReferencedDetails.add(id)

  const orphans = []
  const danglingIds = []
  for (const layer of UPPER_LAYERS) {
    for (const record of store[COLLECTIONS[layer]] ?? []) {
      if (TERMINAL_STATUSES.has(record.status)) continue
      const derived = Array.isArray(record.derivedFrom) ? record.derivedFrom : []
      let reason = null
      if (layer === 'key') {
        if (derived.length === 0) reason = 'no-derived'
        else {
          const roots = [...rootDetailIds(store, 'key', record.id)]
          const missing = derived.filter((id) => !detailById.has(id))
          if (missing.length > 0) danglingIds.push({ id: record.id, layer, refs: missing })
          if (roots.length === 0 || roots.every((id) => isRootTombstoned(store, id))) reason = roots.length === 0 ? 'no-resolvable-root' : 'all-roots-tombstoned'
        }
      } else if (layer === 'experience') {
        if (derived.length === 0) reason = 'no-derived'
        else {
          const missing = derived.filter((id) => !keyById.has(id))
          if (missing.length > 0) danglingIds.push({ id: record.id, layer, refs: missing })
          const live = derived.filter((id) => {
            const key = keyById.get(id)
            return key !== undefined && !TERMINAL_STATUSES.has(key.status)
          })
          if (live.length === 0) reason = 'all-dependencies-inactive'
          else {
            const roots = [...rootDetailIds(store, 'experience', record.id)]
            if (roots.length === 0) reason = 'no-resolvable-root'
            else if (roots.every((id) => isRootTombstoned(store, id))) reason = 'all-roots-tombstoned'
          }
        }
      } else if (layer === 'capability') {
        if (derived.length === 0) reason = 'no-derived'
        else {
          const missing = derived.filter((id) => !experienceById.has(id))
          if (missing.length > 0) danglingIds.push({ id: record.id, layer, refs: missing })
          const live = derived.filter((id) => {
            const experience = experienceById.get(id)
            return experience !== undefined && !TERMINAL_STATUSES.has(experience.status)
          })
          if (live.length === 0) reason = 'all-dependencies-inactive'
          else {
            const roots = [...rootDetailIds(store, 'capability', record.id)]
            if (roots.length === 0) reason = 'no-resolvable-root'
            else if (roots.every((id) => isRootTombstoned(store, id))) reason = 'all-roots-tombstoned'
          }
        }
      }
      if (reason !== null) orphans.push({ id: record.id, layer, status: record.status, reason })
    }
  }
  orphans.sort((a, b) => a.layer.localeCompare(b.layer) || a.id.localeCompare(b.id))
  const orphanIds = orphans.map((item) => item.id)

  const unreferencedDetailIds = (store.details ?? [])
    .filter((detail) => !isTombstoned(detail) && !keyReferencedDetails.has(detail.id))
    .map((detail) => detail.id)
  const tombstonedDetailIds = (store.details ?? []).filter((detail) => detail.tombstoned === true).map((detail) => detail.id)
  const tombstonedIds = []
  const contestedIds = []
  const needsReviewIds = []
  for (const layer of UPPER_LAYERS) {
    for (const record of store[COLLECTIONS[layer]] ?? []) {
      if (record.tombstoned === true) tombstonedIds.push(record.id)
      if (record.status === 'contested') contestedIds.push(record.id)
      if (record.needsReview === true) needsReviewIds.push(record.id)
    }
  }

  const activeByLayer = { key: 0, experience: 0, capability: 0 }
  for (const layer of UPPER_LAYERS) {
    for (const record of store[COLLECTIONS[layer]] ?? []) if (record.status === 'active') activeByLayer[layer] += 1
  }
  const activeTotal = activeByLayer.key + activeByLayer.experience + activeByLayer.capability
  const maxActiveTotal = Number.isFinite(validationCfg.maxActiveTotal) ? validationCfg.maxActiveTotal : Infinity
  const maxActivePerLayer = Number.isFinite(validationCfg.maxActivePerLayer) ? validationCfg.maxActivePerLayer : Infinity
  const budgetExceeded = activeTotal > maxActiveTotal || UPPER_LAYERS.some((layer) => activeByLayer[layer] > maxActivePerLayer)

  return {
    ok: true,
    readOnly: true,
    revision: current.revision,
    scannedAt: nowIso(now),
    expiredCandidateIds,
    expiredCandidates,
    orphanIds,
    orphans,
    unreferencedDetailIds,
    tombstonedDetailIds,
    tombstonedIds,
    contestedIds,
    needsReviewIds,
    danglingIds,
    budget: {
      activeTotal,
      activeByLayer,
      maxActiveTotal: Number.isFinite(maxActiveTotal) ? maxActiveTotal : null,
      maxActivePerLayer: Number.isFinite(maxActivePerLayer) ? maxActivePerLayer : null,
      exceeded: budgetExceeded,
    },
    counts: {
      details: store.details?.length ?? 0,
      keys: store.keys?.length ?? 0,
      experiences: store.experiences?.length ?? 0,
      capabilities: store.capabilities?.length ?? 0,
      suppressions: store.suppressions?.length ?? 0,
    },
    reviewRecommended: expiredCandidateIds.length > 0 || orphanIds.length > 0,
  }
}

export {
  LAYERS as LIFECYCLE_LAYERS, UPPER_LAYERS as LIFECYCLE_UPPER_LAYERS,
  LAYER_META as LIFECYCLE_LAYER_META,
}
