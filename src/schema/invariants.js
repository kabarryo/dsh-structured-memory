/**
 * Store-wide invariants and evidence accounting for the v3 four-layer model.
 *
 * These are deterministic rules (no model, no filesystem): every commit, every
 * dream validator and the doctor command run the same code. That is what makes
 * "rules decide whether promotion is allowed; the model only proposes" true.
 */

import {
  LAYERS, LAYER_META, UPPER_LAYERS, VALIDATION_OUTCOMES,
  validateRecord, isLayerId, isPrimaryDetail, err,
  computeContextKey, checkVerbatimGrounding, hasNegation, negationCount,
} from './layers.js'
import {
  findPrivateMarkers, normalizeMemoryText, hashNormalizedText,
} from './privacy.js'

export function emptyStore() {
  return { details: [], keys: [], experiences: [], capabilities: [], suppressions: [] }
}

const COLLECTION = Object.freeze({
  detail: 'details',
  key: 'keys',
  experience: 'experiences',
  capability: 'capabilities',
})

export function collectionOf(layer) {
  return COLLECTION[layer]
}

export function allRecords(store) {
  const out = []
  for (const layer of LAYERS) {
    for (const record of store[COLLECTION[layer]] ?? []) out.push({ layer, record })
  }
  return out
}

export function findRecord(store, id) {
  if (typeof id !== 'string') return null
  for (const layer of LAYERS) {
    const record = (store[COLLECTION[layer]] ?? []).find((item) => item.id === id)
    if (record !== undefined) return { layer, record }
  }
  return null
}

export function getRecord(store, layer, id) {
  return (store[COLLECTION[layer]] ?? []).find((item) => item.id === id) ?? null
}

/**
 * Source family for independent-evidence accounting.
 * Multiple compactions of one session, repeated summaries, and a summary that
 * parrots old memory all stay in the same `session:<id>` family. Migrated old
 * profile points all collapse into `legacy-profile`.
 */
export function detailSourceFamily(detail) {
  if (detail === null || detail === undefined) return 'unknown'
  if (detail.legacyProfile === true || detail.legacySourceFamily === 'legacy-profile') return 'legacy-profile'
  const source = detail.source ?? {}
  if (typeof source.sessionId === 'string' && source.sessionId.length > 0) return `session:${source.sessionId}`
  if (Array.isArray(detail.files) && detail.files.length > 0) {
    const file = detail.files[0]
    return `artifact:${String(file.path ?? '')}#${String(file.commit ?? detail.contentHash ?? '').slice(0, 16)}`
  }
  if (Array.isArray(detail.externalRefs) && detail.externalRefs.length > 0) {
    const ref = detail.externalRefs[0]
    const key = typeof ref === 'string' ? ref : (ref.url ?? ref.hash ?? ref.command ?? JSON.stringify(ref))
    return `artifact:${key}`
  }
  return `artifact:import#${String(detail.id ?? '')}`
}

// ---------------------------------------------------------------------------
// E1/E2: liveness, suppression, substantive support and the single
// "activation evidence" predicate shared by dream validators + validateStore.
// ---------------------------------------------------------------------------

const SUPPRESSION_TEXT_FIELDS = Object.freeze([
  'text', 'content', 'statement', 'quote', 'title', 'situation', 'insight',
  'action', 'outcome', 'limits', 'principle', 'trigger', 'procedure', 'guardrails',
])

function normalizeRefLike(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.length > 0 ? raw.sessionId : null
  const seq = Number.isInteger(raw.seq) ? raw.seq : (Number.isInteger(raw.messageSeq) ? raw.messageSeq : null)
  if (sessionId === null && seq === null) return null
  return { sessionId, seq }
}

function refsMatchLike(a, b) {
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

function recordRefs(record) {
  const refs = []
  if (record === null || typeof record !== 'object') return refs
  if (record.source !== undefined) {
    const ref = normalizeRefLike(record.source)
    if (ref !== null) refs.push(ref)
  }
  if (Array.isArray(record.sourceRefs)) {
    for (const raw of record.sourceRefs) {
      const ref = normalizeRefLike(raw)
      if (ref !== null) refs.push(ref)
    }
  }
  if (typeof record.sessionId === 'string' && record.sessionId.length > 0) {
    refs.push({
      sessionId: record.sessionId,
      seq: Number.isInteger(record.seq) ? record.seq : (Number.isInteger(record.messageSeq) ? record.messageSeq : null),
    })
  } else if (Number.isInteger(record.seq)) {
    refs.push({ sessionId: null, seq: record.seq })
  }
  return refs
}

function recordTexts(record) {
  const texts = []
  if (record === null || typeof record !== 'object') return texts
  for (const field of SUPPRESSION_TEXT_FIELDS) {
    const value = record[field]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length > 0) texts.push(trimmed)
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item.trim().length > 0) texts.push(item.trim())
      }
    }
  }
  return texts
}

/**
 * Pure suppression check (mirrors lifecycle.isSuppressed without importing
 * lifecycle.js, which imports this module): hash / subjectKey / sourceRefs.
 */
/** Revisions of all suppression entries matching a record (undefined when legacy/no revision). */
function matchingSuppressionRevisions(store, record) {
  const suppressions = Array.isArray(store?.suppressions) ? store.suppressions : []
  if (suppressions.length === 0 || record === null || typeof record !== 'object') return []
  const texts = recordTexts(record)
  const hashes = new Set(texts.map((text) => hashNormalizedText(text)))
  const subjectKey = typeof record.subjectKey === 'string' && record.subjectKey.length > 0 ? record.subjectKey : null
  const refs = recordRefs(record)
  const revisions = []
  for (const entry of suppressions) {
    if (entry === null || typeof entry !== 'object') continue
    let matched = false
    if (typeof entry.normalizedTextHash === 'string' && hashes.has(entry.normalizedTextHash)) matched = true
    if (subjectKey !== null && typeof entry.subjectKey === 'string' && entry.subjectKey === subjectKey) matched = true
    if (refs.length > 0 && Array.isArray(entry.sourceRefs)) {
      for (const raw of entry.sourceRefs) {
        const wanted = normalizeRefLike(raw)
        if (wanted === null) continue
        for (const have of refs) if (refsMatchLike(wanted, have)) matched = true
      }
    }
    if (matched) {
      const revision = Number(entry.createdRevision)
      revisions.push(Number.isFinite(revision) ? revision : undefined)
    }
  }
  return revisions
}

export function isSuppressedRecord(store, record) {
  const revisions = matchingSuppressionRevisions(store, record)
  if (revisions.length === 0) return false
  // B2 revision floor: a suppression hides the record it was created for and
  // any later revival attempt, but NOT pre-existing records at or before the
  // suppression revision. A suppression without createdRevision is legacy and
  // keeps its conservative "hides the matching record" behaviour; evidence
  // usability for shared-root siblings is handled separately by
  // isDetailUsableAsEvidence.
  const recordRevision = Number(record?.createdRevision)
  if (!Number.isFinite(recordRevision)) return true
  return revisions.some((revision) => !Number.isFinite(revision) || recordRevision > revision)
}

/** A live detail is recorded/corrected, not tombstoned and not suppressed. */
export function isLiveDetailRecord(store, detail) {
  if (detail === null || detail === undefined || typeof detail !== 'object') return false
  if (detail.tombstoned === true || detail.status === 'archived') return false
  return !isSuppressedRecord(store, detail)
}

/**
 * E1 + B2 shared-root semantics: a suppression created after a record was
 * written (or a legacy suppression without a revision) hides the suppressed
 * detail itself but does NOT strip it from the evidence of pre-existing
 * siblings; only revival attempts created after the suppression lose it.
 */
export function isDetailUsableAsEvidence(store, detail, recordRevision) {
  if (detail === null || detail === undefined || typeof detail !== 'object') return false
  if (detail.tombstoned === true || detail.status === 'archived') return false
  const revisions = matchingSuppressionRevisions(store, detail)
  if (revisions.length === 0) return true
  if (!Number.isFinite(recordRevision)) return false
  return revisions.some((revision) => !Number.isFinite(revision) || recordRevision <= revision)
}

/** A live upper-layer record is active, not tombstoned and not suppressed. */
export function isLiveUpperRecord(store, layer, record) {
  if (record === null || record === undefined || typeof record !== 'object') return false
  if (layer !== 'detail' && record.status !== 'active') return false
  if (record.tombstoned === true || record.status === 'archived') return false
  return !isSuppressedRecord(store, record)
}

/**
 * Eligible primary evidence: primary + non-untrusted + live + qualified
 * locator. Captured records carrying a `grounding` marker must also prove
 * verbatim content/quote grounding; legacy captured primaries (existing live
 * data) have no marker and stay grandfathered.
 */
export function isEligiblePrimaryDetail(store, detail, recordRevision) {
  if (!isDetailUsableAsEvidence(store, detail, recordRevision)) return false
  if (detail.evidenceGrade !== 'primary') return false
  if (detail.trust === 'untrusted') return false
  if (!isPrimaryDetail(detail)) return false
  if (detail.source?.compactionId !== undefined && detail.grounding !== undefined) {
    if (detail.grounding?.kind !== 'verbatim') return false
    if (detail.grounding.quoteHash !== hashNormalizedText(detail.quote ?? '')) return false
    if (!checkVerbatimGrounding(detail.content, detail.quote).ok) return false
  }
  return true
}

const ASCII_STOPWORDS = new Set([
  'the', 'and', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'to', 'of',
  'in', 'on', 'at', 'for', 'with', 'a', 'an', 'this', 'that', 'these', 'those',
  'it', 'its', 'as', 'by', 'or', 'from', 'but', 'not', 'no', 'yes', 'user', 'users',
  'agent', 'assistant', 'you', 'your', 'i', 'we', 'our', 'they', 'their', 'has',
  'have', 'had', 'do', 'does', 'did', 'will', 'would', 'should', 'could', 'can',
  'may', 'might', 'so', 'if', 'then', 'than', 'there', 'here', 'about', 'into',
  'over', 'after', 'before', 'under', 'again', 'also', 'just', 'only', 'very',
  'more', 'most', 'some', 'any', 'all', 'each', 'every', 'such', 'own', 'same',
  'too', 'now', 'when', 'where', 'which', 'who', 'whom', 'what', 'how', 'why',
])

const CJK_STOPWORDS = new Set([
  '用户', '这个', '那个', '这些', '那些', '我们', '你们', '他们', '她们', '它们',
  '以及', '或者', '但是', '不过', '因为', '所以', '如果', '那么', '就是', '还是',
  '可以', '需要', '应该', '已经', '没有', '一个', '一种', '一些', '什么', '怎么',
  '怎样', '为什么', '这样', '那样', '这里', '那里', '时候', '进行', '通过', '对于',
  '关于', '并且', '而且', '还有', '然后', '其实', '已经', '自己', '大家',
])

/**
 * Polarity guards for substantive support. A statement that negates (or
 * un-negates) evidence is NOT supported by it even when every other token
 * overlaps: "The backup password is not 123456" cannot support "The backup
 * password is 123456". `not`/`no` are English stopwords, and Chinese 不/没 are
 * bigram fragments, so without this check the unit-overlap fallback would see
 * ~100% coverage for the opposite claim.
 *
 * Polarity is counted (negation markers on each side must match) rather than
 * reduced to a boolean, so dropping one of two negations cannot masquerade as
 * the same polarity. The shared helpers live in schema/layers.js so tracing
 * grounding and evidence support use the same word lists.
 */
function negationMismatch(statement, evidence) {
  return negationCount(statement) !== negationCount(evidence)
}

// Clause/sentence boundaries used for polarity-scope matching. Colons are
// deliberately NOT boundaries: "Note: do not ..." / "请记住：不要 ..." are a
// single assertion whose negation sits on the right of the label. Commas are
// boundaries so "Store plaintext passwords in backups, prohibit weak
// passwords" cannot borrow the negation from its second clause, and English
// sentence punctuation is matched only before whitespace/end (decimal points
// and "3.14" stay intact).
const POLARITY_CLAUSE_BOUNDARY = /[。；，、！？,;\n]|[.!?](?=\s|$)/

function polarityClauses(normalizedText) {
  return String(normalizedText ?? '')
    .split(POLARITY_CLAUSE_BOUNDARY)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

function sharedUnitCount(left, right) {
  let shared = 0
  for (const unit of left) if (right.has(unit)) shared += 1
  return shared
}

/**
 * Polarity is a per-clause property, not a per-text total. Counting total
 * negation markers let a statement add an unrelated prohibition to balance an
 * evidence prohibition: 禁止在备份中使用明文密码 supported 在备份中使用明文密码，
 * 禁止使用弱口令 (1 marker each). Here every statement clause must find at
 * least one evidence clause that (a) has the same number of negation markers
 * (so double negation 不是不喜欢 != 不喜欢 and an exact prohibition self-match)
 * and (b) is actually about the same content (containment or >=2 shared
 * meaningful units, or >=1 when the clause is a short list item). A clause
 * whose polarity has no matching evidence clause rejects the whole statement;
 * it never silently counts as covered.
 *
 * This check is additive to the total-count guard and the coverage thresholds
 * below: both must pass, which keeps the earlier negation-only rejection while
 * closing the clause-scope bypass.
 */
function polarityScopeMatches(statement, evidence) {
  const statementClauses = polarityClauses(statement)
  const evidenceClauses = polarityClauses(evidence)
  if (statementClauses.length === 0 || evidenceClauses.length === 0) return false
  const evidenceInfo = evidenceClauses.map((clause) => ({
    clause,
    negations: negationCount(clause),
    units: meaningfulUnits(clause),
  }))
  for (const clause of statementClauses) {
    const negations = negationCount(clause)
    const units = meaningfulUnits(clause)
    const samePolarity = evidenceInfo.filter((item) => item.negations === negations)
    if (samePolarity.length === 0) return false
    const matched = samePolarity.some((item) => {
      if (clause.length >= 2 && item.clause.includes(clause)) return true
      if (item.clause.length >= 2 && clause.includes(item.clause)) return true
      const shared = sharedUnitCount(units, item.units)
      if (shared === 0) return false
      return units.size <= 2 || shared >= 2
    })
    if (!matched) return false
  }
  return true
}

/** Meaningful (stopword-filtered) ASCII tokens + CJK bigrams of a text. */
export function meaningfulUnits(text) {
  const units = new Set()
  const lower = String(text ?? '').toLowerCase()
  const ascii = lower.match(/[a-z0-9][a-z0-9_'-]*/g) ?? []
  for (const token of ascii) {
    if (token.length >= 2 && !ASCII_STOPWORDS.has(token)) units.add(token)
  }
  const runs = lower.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) ?? []
  for (const run of runs) {
    const chars = Array.from(run)
    for (let i = 0; i + 1 < chars.length; i++) {
      const bigram = `${chars[i]}${chars[i + 1]}`
      if (!CJK_STOPWORDS.has(bigram)) units.add(bigram)
    }
  }
  return units
}

/**
 * Substantive support threshold.
 *   - Full containment only counts when the EVIDENCE contains the whole
 *     statement (evidence ⊇ statement). The reverse (statement ⊇ evidence) is
 *     deliberately NOT full support: a short verbatim captured fragment
 *     ("the backup policy") must not turn a padded statement ("the backup
 *     policy deletes all user data every night") into active memory.
 *   - Otherwise require >=2 shared meaningful units, strictly more than half
 *     of the statement's units covered, and enough evidence coverage: when the
 *     statement is only barely covered (<75%) the evidence must itself be at
 *     least half covered by the statement, so long unrelated filler cannot
 *     wash a short claim through.
 *   - A polarity mismatch (negation present on one side only) is never
 *     support, even for exact containment.
 * A single shared stopword or one CJK bigram ("用户", "the") never qualifies.
 */
export function textSubstantivelySupports(statementText, evidenceText) {
  const statement = normalizeMemoryText(statementText)
  const evidence = normalizeMemoryText(evidenceText)
  if (statement.length === 0 || evidence.length === 0) return false
  if (negationMismatch(statement, evidence)) return false
  if (!polarityScopeMatches(statement, evidence)) return false
  const statementUnits = meaningfulUnits(statement)
  const evidenceUnits = meaningfulUnits(evidence)
  if (statementUnits.size < 2 || evidenceUnits.size < 2) return false
  if (statement.length >= 2 && evidence.includes(statement)) return true
  let overlap = 0
  for (const unit of statementUnits) if (evidenceUnits.has(unit)) overlap += 1
  if (overlap < 2) return false
  const statementCoverage = overlap / statementUnits.size
  if (statementCoverage <= 0.5) return false
  let evidenceOverlap = 0
  for (const unit of evidenceUnits) if (statementUnits.has(unit)) evidenceOverlap += 1
  const evidenceCoverage = evidenceOverlap / evidenceUnits.size
  if (evidenceCoverage <= 0.5 && statementCoverage < 0.75) return false
  return true
}

function detailEvidenceTexts(detail) {
  const texts = []
  if (typeof detail?.content === 'string' && detail.content.trim().length > 0) texts.push(detail.content)
  if (typeof detail?.quote === 'string' && detail.quote.trim().length > 0 && detail.quote !== detail.content) texts.push(detail.quote)
  return texts
}

/**
 * Statement support against a list of cited detail ids.
 *   - `any`: at least one live cited detail substantively supports the text
 *     (any grade/trust) — this is the fatal "zero lexical grounding" gate.
 *   - `primarySupporting`: live, eligible primary details that substantively
 *     support the text — this is what may auto-activate L2.
 */
export function statementSupport(store, statement, detailIds, { recordRevision } = {}) {
  const ids = uniqIds(detailIds)
  const cited = ids.map((id) => getRecord(store, 'detail', id)).filter(Boolean)
  const liveDetails = cited.filter((detail) => isDetailUsableAsEvidence(store, detail, recordRevision))
  const primaryCandidates = liveDetails.filter((detail) => isEligiblePrimaryDetail(store, detail, recordRevision))
  const supports = (detail) => detailEvidenceTexts(detail).some((text) => textSubstantivelySupports(statement, text))
  const primarySupporting = primaryCandidates.filter(supports)
  const any = liveDetails.some(supports)
  const inactiveDetailIds = ids.filter((id) => {
    const detail = getRecord(store, 'detail', id)
    return detail === null || !isDetailUsableAsEvidence(store, detail, recordRevision)
  })
  return {
    any,
    primarySupporting,
    primaryCandidates,
    liveDetails,
    citedDetails: cited,
    inactiveDetailIds,
  }
}

function uniqIds(list) {
  const out = []
  for (const item of list ?? []) if (typeof item === 'string' && !out.includes(item)) out.push(item)
  return out
}

function uniqSorted(list) {
  return [...new Set(list.filter((item) => typeof item === 'string' && item.length > 0))].sort()
}

function contextFromDetails(details) {
  const families = uniqSorted(details.map(detailSourceFamily))
  const family = families.length > 0 ? families.join('|') : 'unrooted'
  // E3: context identity derives ONLY from source-verifiable fields. A
  // detail's `scope` is model-chosen at capture time (and an L4 capability's
  // scope is model/user-chosen), so including it let two groups with the same
  // session families manufacture distinct contextKeys simply by claiming
  // `global` vs `workspace:/totally/claimed`. L1 has no host-verified
  // workspace in its source, so scope is fixed here; distinct contexts can
  // only come from distinct evidence source families.
  const scopeKey = 'global'
  return { scopeKey, family, contextKey: computeContextKey(scopeKey, family) }
}

/** Deterministic context for an operator validation from its evidence detail. */
export function deriveContextFromDetails(store, details) {
  const live = (details ?? []).filter((detail) => detail !== null && detail !== undefined)
  return contextFromDetails(live)
}

function emptyActivationEvidence() {
  return {
    detailIds: [],
    details: [],
    primaryDetails: [],
    primaryDetailIds: [],
    families: [],
    primaryFamilies: [],
    checkpointOnly: true,
    untrustedOnly: false,
    anyPrimaryDetails: 0,
    derivedCount: 0,
    liveDerivedCount: 0,
    rootedDerivedCount: 0,
    inactiveDerivedIds: [],
    unrootedDerivedIds: [],
    distinctContexts: [],
  }
}

/**
 * Live root details reachable from a record regardless of intermediate
 * statuses. Used ONLY for the trust classification (`untrustedOnly`) and
 * audit display; activation counting still uses the live-active walk below.
 */
function rawRootDetailList(store, layer, record) {
  const out = new Map()
  const addDetails = (detailIds) => {
    for (const detailId of detailIds ?? []) {
      const detail = getRecord(store, 'detail', detailId)
      if (detail !== null && isLiveDetailRecord(store, detail) && !out.has(detail.id)) out.set(detail.id, detail)
    }
  }
  if (layer === 'key') {
    addDetails(record?.derivedFrom)
  } else if (layer === 'experience') {
    for (const keyId of record?.derivedFrom ?? []) {
      const key = getRecord(store, 'key', keyId)
      if (key !== null) addDetails(key.derivedFrom)
    }
  } else if (layer === 'capability') {
    for (const experienceId of record?.derivedFrom ?? []) {
      const experience = getRecord(store, 'experience', experienceId)
      if (experience === null) continue
      for (const keyId of experience.derivedFrom ?? []) {
        const key = getRecord(store, 'key', keyId)
        if (key !== null) addDetails(key.derivedFrom)
      }
    }
  }
  return [...out.values()]
}

/**
 * The single activation-evidence predicate (E1). It walks ONLY live lower
 * records (active L2 keys for an L3; active primary-rooted L3s for an L4) and
 * counts only live, non-suppressed primary non-untrusted details that really
 * support the lower statement. `evidenceFor` remains the display/audit view.
 */
function effectiveRevision(ownRevision, floorRevision) {
  const own = Number(ownRevision)
  const floor = Number(floorRevision)
  if (Number.isFinite(own) && Number.isFinite(floor)) return Math.max(own, floor)
  if (Number.isFinite(floor)) return floor
  return own
}

export function activationEvidenceForRecord(store, layer, record, floorRevisionArg) {
  if (record === null || record === undefined || typeof record !== 'object') return emptyActivationEvidence()
  if (layer === 'key') {
    // E1 + suppression: a record created after a suppression may not count a
    // suppressed detail as evidence, even when an intermediate pre-existing
    // sibling record is still allowed to (B2 shared-root semantics). The
    // effective revision is inherited from the upper record being evaluated.
    const recordRevision = effectiveRevision(record.createdRevision, floorRevisionArg)
    const support = statementSupport(store, record.statement ?? '', record.derivedFrom ?? [], { recordRevision })
    const details = support.liveDetails
    const primaryDetails = support.primarySupporting
    return {
      ...emptyActivationEvidence(),
      detailIds: details.map((detail) => detail.id),
      details,
      primaryDetails,
      primaryDetailIds: primaryDetails.map((detail) => detail.id),
      families: uniqSorted(details.map(detailSourceFamily)),
      primaryFamilies: uniqSorted(primaryDetails.map(detailSourceFamily)),
      checkpointOnly: primaryDetails.length === 0,
      untrustedOnly: details.length > 0 && details.every((detail) => detail.trust === 'untrusted'),
      anyPrimaryDetails: support.primaryCandidates.length,
      derivedCount: uniqIds(record.derivedFrom).length,
      liveDerivedCount: details.length,
      rootedDerivedCount: primaryDetails.length > 0 ? 1 : 0,
      inactiveDerivedIds: support.inactiveDetailIds,
    }
  }
  if (layer === 'experience') {
    const floorRevision = effectiveRevision(record.createdRevision, floorRevisionArg)
    const derivedIds = uniqIds(record.derivedFrom)
    const keyRecords = derivedIds.map((id) => getRecord(store, 'key', id)).filter(Boolean)
    const liveKeys = keyRecords.filter((key) => isLiveUpperRecord(store, 'key', key))
    const liveKeyIds = new Set(liveKeys.map((key) => key.id))
    const detailMap = new Map()
    const primaryMap = new Map()
    const unrootedDerivedIds = []
    for (const key of liveKeys) {
      const ev = activationEvidenceForRecord(store, 'key', key, floorRevision)
      for (const detail of ev.details) if (!detailMap.has(detail.id)) detailMap.set(detail.id, detail)
      for (const detail of ev.primaryDetails) if (!primaryMap.has(detail.id)) primaryMap.set(detail.id, detail)
      if (ev.primaryDetails.length === 0) unrootedDerivedIds.push(key.id)
    }
    const details = [...detailMap.values()]
    const primaryDetails = [...primaryMap.values()]
    const rawDetails = rawRootDetailList(store, 'experience', record)
    const untrustedOnly = rawDetails.length > 0 && rawDetails.every((detail) => detail.trust === 'untrusted')
    return {
      ...emptyActivationEvidence(),
      detailIds: details.map((detail) => detail.id),
      details,
      primaryDetails,
      primaryDetailIds: primaryDetails.map((detail) => detail.id),
      families: uniqSorted(details.map(detailSourceFamily)),
      primaryFamilies: uniqSorted(primaryDetails.map(detailSourceFamily)),
      checkpointOnly: primaryDetails.length === 0,
      untrustedOnly,
      anyPrimaryDetails: details.filter((detail) => isEligiblePrimaryDetail(store, detail)).length,
      derivedCount: derivedIds.length,
      liveDerivedCount: liveKeys.length,
      rootedDerivedCount: liveKeys.length - unrootedDerivedIds.length,
      inactiveDerivedIds: derivedIds.filter((id) => !liveKeyIds.has(id)),
      unrootedDerivedIds,
    }
  }
  if (layer === 'capability') {
    const floorRevision = effectiveRevision(record.createdRevision, floorRevisionArg)
    const derivedIds = uniqIds(record.derivedFrom)
    const expRecords = derivedIds.map((id) => getRecord(store, 'experience', id)).filter(Boolean)
    const liveExps = expRecords.filter((experience) => isLiveUpperRecord(store, 'experience', experience))
    const evMap = new Map()
    const detailMap = new Map()
    const primaryMap = new Map()
    const rootedExps = []
    for (const experience of liveExps) {
      const ev = activationEvidenceForRecord(store, 'experience', experience, floorRevision)
      evMap.set(experience.id, ev)
      for (const detail of ev.details) if (!detailMap.has(detail.id)) detailMap.set(detail.id, detail)
      for (const detail of ev.primaryDetails) if (!primaryMap.has(detail.id)) primaryMap.set(detail.id, detail)
      const rooted = ev.primaryFamilies.length >= 2 && ev.inactiveDerivedIds.length === 0 && ev.liveDerivedCount >= 2 && !ev.untrustedOnly
      if (rooted) rootedExps.push(experience)
    }
    const details = [...detailMap.values()]
    const primaryDetails = [...primaryMap.values()]
    const rawDetails = rawRootDetailList(store, 'capability', record)
    const untrustedOnly = rawDetails.length > 0 && rawDetails.every((detail) => detail.trust === 'untrusted')
    const distinctContexts = uniqSorted(rootedExps.map((experience) => deriveExperienceContext(store, experience).contextKey))
    const liveExpIds = new Set(liveExps.map((experience) => experience.id))
    const rootedIds = new Set(rootedExps.map((experience) => experience.id))
    return {
      ...emptyActivationEvidence(),
      detailIds: details.map((detail) => detail.id),
      details,
      primaryDetails,
      primaryDetailIds: primaryDetails.map((detail) => detail.id),
      families: uniqSorted(details.map(detailSourceFamily)),
      primaryFamilies: uniqSorted(primaryDetails.map(detailSourceFamily)),
      checkpointOnly: primaryDetails.length === 0,
      untrustedOnly,
      anyPrimaryDetails: details.filter((detail) => isEligiblePrimaryDetail(store, detail)).length,
      derivedCount: derivedIds.length,
      liveDerivedCount: liveExps.length,
      rootedDerivedCount: rootedExps.length,
      inactiveDerivedIds: derivedIds.filter((id) => !liveExpIds.has(id)),
      unrootedDerivedIds: liveExps.filter((experience) => !rootedIds.has(experience.id)).map((experience) => experience.id),
      distinctContexts,
    }
  }
  return emptyActivationEvidence()
}

export function activationEvidence(store, layer, id) {
  const record = getRecord(store, layer, id)
  if (record === null) return emptyActivationEvidence()
  return activationEvidenceForRecord(store, layer, record)
}

/**
 * Plugin-computed L3 context (E3): derived from the host-verifiable source
 * families + scopes of the supporting primary L1 details, never from
 * model-chosen `context.family` / `context.scopeKey`.
 */
export function deriveExperienceContext(store, experience) {
  const ev = activationEvidenceForRecord(store, 'experience', experience)
  let details = ev.primaryDetails
  if (ev.primaryFamilies.length === 0 || details.length === 0) {
    const fallback = []
    for (const keyId of experience?.derivedFrom ?? []) {
      const key = getRecord(store, 'key', keyId)
      if (key === null) continue
      for (const detailId of key.derivedFrom ?? []) {
        const detail = getRecord(store, 'detail', detailId)
        if (detail !== null && isLiveDetailRecord(store, detail)) fallback.push(detail)
      }
    }
    details = fallback
  }
  return contextFromDetails(details)
}

/** Detail ids reachable from an upper-layer record by walking adjacent layers. */
export function rootDetailIds(store, layer, id, seen = new Set()) {
  const out = new Set()
  if (layer === 'detail') {
    if (getRecord(store, 'detail', id) !== null) out.add(id)
    return out
  }
  const record = getRecord(store, layer, id)
  if (record === null) return out
  const key = `${layer}:${id}`
  if (seen.has(key)) return out
  seen.add(key)
  if (layer === 'key') {
    for (const detailId of record.derivedFrom ?? []) {
      if (getRecord(store, 'detail', detailId) !== null) out.add(detailId)
    }
    return out
  }
  const childLayer = layer === 'experience' ? 'key' : 'experience'
  for (const childId of record.derivedFrom ?? []) {
    for (const detailId of rootDetailIds(store, childLayer, childId, seen)) out.add(detailId)
  }
  // An operator validation embeds the capability principle in a dedicated
  // operator L1 detail. That detail is root evidence for the capability even
  // though it is referenced via validations[] rather than derivedFrom.
  if (layer === 'capability') {
    for (const validation of Array.isArray(record.validations) ? record.validations : []) {
      const detailId = validation?.evidenceDetailId
      if (typeof detailId === 'string' && detailId.length > 0 && getRecord(store, 'detail', detailId) !== null) out.add(detailId)
    }
  }
  return out
}

/**
 * Evidence projection for any upper-layer record.
 * @returns {{
 *   detailIds: string[], details: object[], primaryDetails: object[],
 *   families: string[], primaryFamilies: string[], checkpointOnly: boolean,
 *   untrustedOnly: boolean, sampleCounts: Record<string, number>
 * }}
 */
export function evidenceFor(store, layer, id) {
  const details = []
  for (const detailId of rootDetailIds(store, layer, id)) {
    const detail = getRecord(store, 'detail', detailId)
    if (detail !== null) details.push(detail)
  }
  const primaryDetails = details.filter((detail) => isPrimaryDetail(detail))
  const families = [...new Set(details.map(detailSourceFamily))].sort()
  const primaryFamilies = [...new Set(primaryDetails.map(detailSourceFamily))].sort()
  const sampleCounts = {}
  for (const detail of details) {
    const family = detailSourceFamily(detail)
    sampleCounts[family] = (sampleCounts[family] ?? 0) + 1
  }
  return {
    detailIds: details.map((detail) => detail.id),
    details,
    primaryDetails,
    families,
    primaryFamilies,
    checkpointOnly: primaryDetails.length === 0,
    untrustedOnly: details.length > 0 && details.every((detail) => detail.trust === 'untrusted'),
    sampleCounts,
  }
}

/** Read-only support projection stored on L3 records. */
export function computeExperienceSupport(store, experience) {
  const evidence = activationEvidenceForRecord(store, 'experience', experience)
  return {
    l2Ids: [...(experience.derivedFrom ?? [])],
    detailCount: evidence.details.length,
    primaryDetailCount: evidence.primaryDetails.length,
    families: evidence.families,
    primaryFamilies: evidence.primaryFamilies,
    sourceCount: evidence.primaryFamilies.length,
    checkpointOnly: evidence.checkpointOnly,
  }
}

export function confidenceFromSupport(primaryFamilies, derivedCount = 2) {
  if (primaryFamilies >= 2 && derivedCount >= 2) return 'high'
  if (primaryFamilies >= 1) return 'medium'
  return 'low'
}

export function computeExperienceConfidence(store, experience) {
  const support = computeExperienceSupport(store, experience)
  return confidenceFromSupport(support.primaryFamilies.length, (experience.derivedFrom ?? []).length)
}

/**
 * A signed operator validation counts only when:
 *   - createdBy === 'operator' (model proposals never qualify),
 *   - outcome is success/failure, l3Id is an experience in derivedFrom,
 *   - contextKey is the plugin-derived context of a real operator L1 detail
 *     referenced by evidenceDetailId (never an arbitrary/model string),
 *   - that evidence detail is a live, operator-authored primary detail,
 *   - the validation context differs from the source L3's own context.
 * Returns `{valid, reason?}`.
 */
export function checkOperatorValidation(store, capability, validation) {
  if (validation === null || typeof validation !== 'object') return { valid: false, reason: 'not-an-object' }
  if (validation.createdBy !== 'operator') return { valid: false, reason: 'not-operator-signed' }
  if (validation.outcome !== 'success' && validation.outcome !== 'failure') return { valid: false, reason: 'invalid-outcome' }
  if (typeof validation.contextKey !== 'string' || validation.contextKey.length === 0) return { valid: false, reason: 'missing-context' }
  if (!(capability.derivedFrom ?? []).includes(validation.l3Id)) return { valid: false, reason: 'l3-not-derived' }
  const l3 = getRecord(store, 'experience', validation.l3Id)
  if (l3 === null) return { valid: false, reason: 'l3-missing' }
  if (!isLiveUpperRecord(store, 'experience', l3)) return { valid: false, reason: 'l3-not-active' }
  const l3Evidence = activationEvidenceForRecord(store, 'experience', l3, capability.createdRevision)
  if (l3Evidence.primaryFamilies.length < 2 || l3Evidence.inactiveDerivedIds.length > 0 || l3Evidence.untrustedOnly) {
    return { valid: false, reason: 'l3-not-primary-rooted' }
  }
  if (typeof validation.evidenceDetailId !== 'string' || validation.evidenceDetailId.length === 0) {
    return { valid: false, reason: 'missing-evidence-detail' }
  }
  const evidenceDetail = getRecord(store, 'detail', validation.evidenceDetailId)
  if (evidenceDetail === null) return { valid: false, reason: 'evidence-detail-missing' }
  if (!isEligiblePrimaryDetail(store, evidenceDetail)) return { valid: false, reason: 'evidence-detail-not-primary' }
  if (evidenceDetail.source?.actor !== 'operator') return { valid: false, reason: 'evidence-not-operator-authored' }
  const derivedContext = deriveContextFromDetails(store, [evidenceDetail])
  if (derivedContext.contextKey !== validation.contextKey) return { valid: false, reason: 'context-not-derived-from-evidence' }
  const evidenceFamilies = new Set(derivedContext.family.split('|').filter((item) => item.length > 0))
  // Independence is a set-disjointness property, not equality of the combined
  // contextKey: when the L3 draws on sessions A and B, an operator detail from
  // session A (a constituent source) is not an independent situation.
  for (const family of l3Evidence.primaryFamilies) {
    if (evidenceFamilies.has(family)) return { valid: false, reason: 'validation-context-overlap' }
  }
  for (const other of Array.isArray(capability.validations) ? capability.validations : []) {
    if (other === validation) continue
    if (typeof other?.evidenceDetailId !== 'string' || other.evidenceDetailId.length === 0) continue
    if (other.evidenceDetailId === validation.evidenceDetailId) return { valid: false, reason: 'validation-context-reused' }
    const otherDetail = getRecord(store, 'detail', other.evidenceDetailId)
    if (otherDetail === null) continue
    const otherFamily = detailSourceFamily(otherDetail)
    if (evidenceFamilies.has(otherFamily)) return { valid: false, reason: 'validation-context-reused' }
  }
  const l3Context = deriveExperienceContext(store, l3)
  if (derivedContext.contextKey === l3Context.contextKey) return { valid: false, reason: 'validation-context-same' }
  return { valid: true }
}

/**
 * Cross-context check for L4.
 * Activation basis requires either:
 *   (a) >=2 derived L3s that are live, active, primary-rooted and have
 *       >=2 distinct plugin-derived contextKeys; or
 *   (b) >=1 signed operator success validation for an active primary-rooted
 *       derived L3, grounded in an operator L1 detail with a different
 *       plugin-derived context.
 * Every derived L3 must be live + active + primary-rooted; model-supplied
 * validations are never counted.
 */
export function checkCapabilityEvidence(store, capability) {
  const reasons = []
  const derivedIds = uniqIds(capability.derivedFrom)
  const derived = derivedIds.map((id) => getRecord(store, 'experience', id))
  if (derived.length === 0 || derived.every((record) => record === null)) {
    reasons.push({ code: 'capability-no-derived', message: 'capability must derive from at least one experience' })
  }
  const rootedContexts = []
  let rootedDerived = 0
  let liveDerived = 0
  for (let i = 0; i < derivedIds.length; i++) {
    const l3 = derived[i]
    if (l3 === null) continue
    const evidence = activationEvidenceForRecord(store, 'experience', l3, capability.createdRevision)
    const active = isLiveUpperRecord(store, 'experience', l3)
    if (active) liveDerived += 1
    const untrustedL3 = l3.trust === 'untrusted' || evidence.untrustedOnly
    if (untrustedL3) {
      reasons.push({ code: 'l3-untrusted', message: `derived experience ${l3.id} only derives from untrusted evidence` })
    }
    if (!active) {
      reasons.push({ code: 'l3-not-active', message: `derived experience ${l3.id} is not live active` })
    }
    if (evidence.inactiveDerivedIds.length > 0) {
      reasons.push({ code: 'l3-inactive-source', message: `derived experience ${l3.id} still cites non-active/expired L2 keys` })
    }
    if (evidence.primaryFamilies.length < 2) {
      reasons.push({ code: 'l3-not-rooted-primary', message: `derived experience ${l3.id} is not rooted in primary evidence` })
    }
    if (active && evidence.primaryFamilies.length >= 2 && evidence.inactiveDerivedIds.length === 0 && evidence.liveDerivedCount >= 2 && !untrustedL3) {
      rootedDerived += 1
      rootedContexts.push(deriveExperienceContext(store, l3).contextKey)
    }
  }
  const derivedContexts = new Set(rootedContexts)
  const validations = Array.isArray(capability.validations) ? capability.validations : []
  const validOperatorValidations = []
  for (const validation of validations) {
    const check = checkOperatorValidation(store, capability, validation)
    if (check.valid) validOperatorValidations.push(validation)
  }
  const successMigrations = validOperatorValidations.filter((validation) => validation.outcome === 'success')
  const crossContext = derivedContexts.size >= 2
  const migrated = successMigrations.length >= 1
  if (!crossContext && !migrated) {
    reasons.push({ code: 'capability-no-cross-context', message: 'capability needs >=2 active primary-rooted derived L3s from distinct contexts or an operator-signed successful validation' })
  }
  const structuralOk = derivedIds.length > 0 &&
    rootedDerived === derivedIds.length &&
    liveDerived === derivedIds.length &&
    !reasons.some((item) => item.code === 'l3-untrusted' || item.code === 'l3-not-active' || item.code === 'l3-inactive-source' || item.code === 'l3-not-rooted-primary')
  // Explicit user acceptance is a manual activation basis, but only for a
  // structurally sound capability (all derived L3 live+active+primary-rooted).
  const manualOk = structuralOk && capability.userAccepted === true
  return {
    ok: structuralOk && (crossContext || migrated),
    reasons,
    structuralOk,
    derivedCount: derived.length,
    liveDerivedCount: liveDerived,
    rootedDerivedCount: rootedDerived,
    distinctContexts: derivedContexts.size,
    crossContext,
    migrated,
    hasSuccessMigration: migrated,
    operatorValidationCount: validOperatorValidations.length,
    manualOk,
  }
}

export function computeCapabilityConfidence(store, capability) {
  const evidence = checkCapabilityEvidence(store, capability)
  if (evidence.hasSuccessMigration && evidence.distinctContexts >= 2) return 'high'
  if (evidence.hasSuccessMigration || evidence.distinctContexts >= 2) return 'medium'
  return 'low'
}

function normalizeStatement(text) {
  return normalizeMemoryText(text)
}

function pushError(errors, code, message, extra) {
  errors.push(err(code, message, extra))
}

/**
 * Validate a whole store against the v3 schema + core invariants.
 * @param {object} store
 * @param {{config?: object, allowDetailStatusChange?: boolean, referenceStore?: object}} [options]
 * @returns {{ok: boolean, errors: object[], warnings: object[]}}
 */
export function validateStore(store, options = {}) {
  const errors = []
  const warnings = []
  const config = options.config ?? {}
  const validationConfig = config.validation ?? { minL2Sources: 2, maxActiveTotal: Infinity, maxActivePerLayer: Infinity }
  const minL2 = Number.isFinite(validationConfig.minL2Sources) ? validationConfig.minL2Sources : 2

  if (store === null || typeof store !== 'object') {
    return { ok: false, errors: [err('schema', 'store must be an object')], warnings }
  }
  for (const layer of LAYERS) {
    if (!Array.isArray(store[COLLECTION[layer]])) {
      pushError(errors, 'schema', `store.${COLLECTION[layer]} must be an array`)
    }
  }
  if (!Array.isArray(store.suppressions)) pushError(errors, 'schema', 'store.suppressions must be an array')
  if (errors.length > 0) return { ok: false, errors, warnings }

  const ids = new Map()
  const byLayer = Object.fromEntries(LAYERS.map((layer) => [layer, new Map()]))
  for (const layer of LAYERS) {
    for (const record of store[COLLECTION[layer]]) {
      if (record === null || typeof record !== 'object') continue
      if (typeof record.id === 'string') {
        if (ids.has(record.id)) pushError(errors, 'duplicate-id', `duplicate id ${record.id}`, { id: record.id })
        ids.set(record.id, layer)
        byLayer[layer].set(record.id, record)
      }
      const recordErrors = validateRecord(layer, record)
      for (const recordError of recordErrors) errors.push({ ...recordError, layer, id: record?.id })
      if (layer !== 'detail' && record.status === 'active' && (record.derivedFrom ?? []).length === 0) {
        pushError(errors, 'active-no-evidence', `active ${layer} ${record.id} has no derivedFrom`, { id: record.id })
      }
    }
  }

  // ---- reference integrity + layer adjacency ----
  const refCheck = (layer, record, field, expectedLayer) => {
    if (field === 'validations') return
    for (const refId of record[field] ?? []) {
      if (!isLayerId(expectedLayer, refId)) {
        pushError(errors, 'layer-adjacency', `${layer} ${record.id}.${field} references ${refId}; only ${expectedLayer} ids are allowed`, { id: record.id })
        continue
      }
      if (!byLayer[expectedLayer].has(refId)) {
        pushError(errors, 'dangling-reference', `${layer} ${record.id}.${field} references missing ${expectedLayer} ${refId}`, { id: record.id, ref: refId })
      }
    }
  }
  for (const key of store.keys) {
    refCheck('key', key, 'derivedFrom', 'detail')
    refCheck('key', key, 'mergedFrom', 'key')
    refCheck('key', key, 'contradicts', 'key')
    if (key.supersededBy !== undefined) {
      if (!byLayer.key.has(key.supersededBy)) pushError(errors, 'dangling-reference', `key ${key.id}.supersededBy references missing ${key.supersededBy}`, { id: key.id })
    }
    if ((key.mergedFrom ?? []).includes(key.id)) pushError(errors, 'self-merge', `key ${key.id} cannot merge itself`, { id: key.id })
  }
  for (const experience of store.experiences) {
    refCheck('experience', experience, 'derivedFrom', 'key')
    // derivedFrom count threshold is enforced for active records; candidates may be partial during drafting,
    // but a dream proposal must still cite the minimum (validator enforces that before writing).
  }
  for (const capability of store.capabilities) {
    refCheck('capability', capability, 'derivedFrom', 'experience')
    for (let i = 0; i < (capability.validations ?? []).length; i++) {
      const validation = capability.validations[i]
      if (!byLayer.experience.has(validation.l3Id)) {
        pushError(errors, 'dangling-reference', `capability ${capability.id}.validations[${i}] references missing experience ${validation.l3Id}`, { id: capability.id })
      }
      if (!VALIDATION_OUTCOMES.includes(validation.outcome)) {
        pushError(errors, 'schema', `capability ${capability.id}.validations[${i}] has invalid outcome`, { id: capability.id })
      }
      if (typeof validation.evidenceDetailId === 'string' && !byLayer.detail.has(validation.evidenceDetailId)) {
        pushError(errors, 'dangling-reference', `capability ${capability.id}.validations[${i}] references missing detail ${validation.evidenceDetailId}`, { id: capability.id })
      }
    }
  }
  for (const detail of store.details) {
    for (const correctedId of detail.corrects ?? []) {
      if (!byLayer.detail.has(correctedId)) pushError(errors, 'dangling-reference', `detail ${detail.id}.corrects references missing detail ${correctedId}`, { id: detail.id })
    }
  }

  // ---- active evidence thresholds ----
  const activeCounts = { key: 0, experience: 0, capability: 0 }
  for (const key of store.keys) {
    if (key.status !== 'active') continue
    activeCounts.key++
    const evidence = activationEvidenceForRecord(store, 'key', key)
    const accepted = key.userAccepted === true || key.migrationAccepted === true
    if (evidence.details.length === 0) {
      pushError(errors, 'active-no-evidence', `active key ${key.id} has no resolvable evidence`, { id: key.id })
      continue
    }
    if (evidence.untrustedOnly && !accepted) {
      pushError(errors, 'untrusted-active', `active key ${key.id} only derives from untrusted evidence`, { id: key.id })
    }
    if (evidence.primaryDetails.length === 0 && !accepted) {
      if (evidence.anyPrimaryDetails > 0) {
        pushError(errors, 'key-primary-evidence-not-supporting', `active key ${key.id} has primary detail(s) that do not substantively support its statement`, { id: key.id })
      } else {
        pushError(errors, 'checkpoint-only-active', `active key ${key.id} has only checkpoint evidence and is not userAccepted/migrationAccepted`, { id: key.id })
      }
    }
  }
  for (const experience of store.experiences) {
    if (experience.status !== 'active') continue
    activeCounts.experience++
    // Count DISTINCT derived key ids, matching the dream validators (which
    // dedupe derivedFrom before applying minL2Sources). Duplicated ids must
    // not let an active L3 pretend to have two L2 sources.
    const derived = uniqIds(experience.derivedFrom)
    if (derived.length < minL2) {
      pushError(errors, 'l3-insufficient-l2', `active experience ${experience.id} cites ${derived.length} distinct L2 (< ${minL2})`, { id: experience.id })
    }
    const evidence = activationEvidenceForRecord(store, 'experience', experience)
    if (evidence.liveDerivedCount < minL2) {
      pushError(errors, 'l3-insufficient-live-l2', `active experience ${experience.id} has ${evidence.liveDerivedCount} live derived L2 (< ${minL2})`, { id: experience.id })
    }
    if (evidence.inactiveDerivedIds.length > 0) {
      pushError(errors, 'l3-inactive-source', `active experience ${experience.id} cites non-active or missing L2 keys: ${evidence.inactiveDerivedIds.join(', ')}`, { id: experience.id })
    }
    if (evidence.primaryFamilies.length < 2) {
      pushError(errors, 'l3-insufficient-families', `active experience ${experience.id} has ${evidence.primaryFamilies.length} primary source families (< 2); checkpoint does not count as an independent source`, { id: experience.id })
    }
    if (evidence.untrustedOnly) {
      pushError(errors, 'untrusted-active', `active experience ${experience.id} only derives from untrusted evidence`, { id: experience.id })
    }
    const derivedContext = deriveExperienceContext(store, experience)
    if (experience.context?.contextKey !== derivedContext.contextKey || experience.context?.family !== derivedContext.family || (experience.context?.scopeKey ?? 'global') !== derivedContext.scopeKey) {
      // Older/hand-built stores may carry a display context. L4 cross-context
      // decisions never trust `context` (deriveExperienceContext recomputes it
      // from primary evidence), so this is visible as a warning only.
      warnings.push(err('l3-context-not-derived', `experience ${experience.id} context differs from the plugin-derived evidence context (${derivedContext.family}); activation uses the derived context`, { id: experience.id }))
    }
    // Keep the derived support projection honest (it is recomputable and read-only).
    if (experience.support !== undefined) {
      const expected = computeExperienceSupport(store, experience)
      const storedSupport = experience.support
      const storedFamilies = [...(storedSupport.families ?? [])].sort().join(',')
      const expectedFamilies = [...expected.families].sort().join(',')
      const storedPrimaryFamilies = storedSupport.primaryFamilies === undefined
        ? null
        : [...storedSupport.primaryFamilies].sort().join(',')
      const expectedPrimaryFamilies = [...expected.primaryFamilies].sort().join(',')
      const projectionMismatch = storedFamilies !== expectedFamilies
        || Number(storedSupport.primaryDetailCount) !== expected.primaryDetailCount
        || (storedPrimaryFamilies !== null && storedPrimaryFamilies !== expectedPrimaryFamilies)
        || (storedSupport.detailCount !== undefined && Number(storedSupport.detailCount) !== expected.detailCount)
        || (storedSupport.sourceCount !== undefined && Number(storedSupport.sourceCount) !== expected.sourceCount)
        || (storedSupport.checkpointOnly !== undefined && storedSupport.checkpointOnly !== expected.checkpointOnly)
      if (projectionMismatch) {
        pushError(errors, 'support-projection-mismatch', `experience ${experience.id}.support is out of date`, { id: experience.id })
      }
    }
    if (experience.confidence !== undefined && experience.confidence !== computeExperienceConfidence(store, experience)) {
      warnings.push(err('confidence-projection-mismatch', `experience ${experience.id}.confidence does not match computed confidence`, { id: experience.id }))
    }
  }
  for (const capability of store.capabilities) {
    if (capability.status !== 'active') continue
    activeCounts.capability++
    const check = checkCapabilityEvidence(store, capability)
    for (const reason of check.reasons) {
      if (reason.code === 'capability-no-cross-context' && check.manualOk) continue
      pushError(errors, reason.code, `active capability ${capability.id}: ${reason.message}`, { id: capability.id })
    }
    for (let i = 0; i < (capability.validations ?? []).length; i++) {
      const validation = capability.validations[i]
      const origin = checkOperatorValidation(store, capability, validation)
      if (!origin.valid) {
        pushError(errors, 'capability-unverified-validation', `active capability ${capability.id}.validations[${i}] is not a valid operator-signed evidence-backed validation (${origin.reason})`, { id: capability.id })
      }
    }
    const evidence = activationEvidenceForRecord(store, 'capability', capability)
    if (evidence.untrustedOnly) {
      pushError(errors, 'untrusted-active', `active capability ${capability.id} only derives from untrusted evidence`, { id: capability.id })
    }
    if (capability.confidence !== undefined && capability.confidence !== computeCapabilityConfidence(store, capability)) {
      warnings.push(err('confidence-projection-mismatch', `capability ${capability.id}.confidence does not match computed confidence`, { id: capability.id }))
    }
  }

  // ---- active conflict rules ----
  const activeKeys = store.keys.filter((key) => key.status === 'active')
  const bySubject = new Map()
  for (const key of activeKeys) {
    if (typeof key.subjectKey !== 'string' || key.subjectKey.length === 0) continue
    if (!bySubject.has(key.subjectKey)) bySubject.set(key.subjectKey, [])
    bySubject.get(key.subjectKey).push(key)
  }
  for (const [subjectKey, keys] of bySubject) {
    if (keys.length < 2) continue
    const statements = new Set(keys.map((key) => normalizeStatement(key.statement)))
    if (statements.size > 1) {
      pushError(errors, 'active-conflict', `active keys share subjectKey "${subjectKey}" with different statements: ${keys.map((key) => key.id).join(', ')}`, { ids: keys.map((key) => key.id) })
    }
  }
  const activeKeyIds = new Set(activeKeys.map((key) => key.id))
  for (const key of activeKeys) {
    for (const otherId of key.contradicts ?? []) {
      if (activeKeyIds.has(otherId)) {
        pushError(errors, 'active-conflict', `active key ${key.id} contradicts active key ${otherId}`, { ids: [key.id, otherId] })
      }
    }
  }

  // ---- budgets / quantity caps ----
  const maxActiveTotal = Number.isFinite(validationConfig.maxActiveTotal) ? validationConfig.maxActiveTotal : Infinity
  const maxActivePerLayer = Number.isFinite(validationConfig.maxActivePerLayer) ? validationConfig.maxActivePerLayer : Infinity
  const totalActive = activeCounts.key + activeCounts.experience + activeCounts.capability
  if (totalActive > maxActiveTotal) {
    pushError(errors, 'active-budget-exceeded', `active records ${totalActive} exceed maxActiveTotal ${maxActiveTotal}`)
  }
  for (const layer of UPPER_LAYERS) {
    if (activeCounts[layer] > maxActivePerLayer) {
      pushError(errors, 'active-budget-exceeded', `active ${layer} records ${activeCounts[layer]} exceed maxActivePerLayer ${maxActivePerLayer}`)
    }
  }

  // ---- privacy ----
  for (const markerPath of findPrivateMarkers(store)) {
    pushError(errors, 'private-leak', `<private> marker found at ${markerPath}`)
  }

  // ---- suppressions shape ----
  for (let i = 0; i < store.suppressions.length; i++) {
    const suppression = store.suppressions[i]
    if (suppression === null || typeof suppression !== 'object') {
      pushError(errors, 'schema', `suppressions[${i}] must be an object`)
      continue
    }
    if (typeof suppression.id !== 'string' || suppression.id.length === 0) pushError(errors, 'schema', `suppressions[${i}].id is required`)
    if (typeof suppression.normalizedTextHash !== 'string' || !/^[0-9a-f]{64}$/.test(suppression.normalizedTextHash)) {
      pushError(errors, 'schema', `suppressions[${i}].normalizedTextHash must be a sha256 hex digest`)
    }
    if (typeof suppression.createdAt !== 'string') pushError(errors, 'schema', `suppressions[${i}].createdAt is required`)
    if (suppression.createdBy !== 'user') pushError(errors, 'suppression-origin', `suppressions[${i}].createdBy must be "user"`)
  }

  return { ok: errors.length === 0, errors, warnings }
}

/** Convenience guard used by validators / repository before committing. */
export function assertValidStore(store, options) {
  const result = validateStore(store, options)
  if (!result.ok) {
    const error = new Error(`store invariant violation: ${result.errors.map((item) => item.code).join(', ')}`)
    error.code = 'invariant-violation'
    error.details = result.errors
    throw error
  }
  return result
}

/**
 * Safe repair for stores written by pre-B3-A code (or hand-edited legacy
 * stores) whose active upper-layer records no longer satisfy the current
 * evidence rules.
 *
 * Policy (never silently keep invalid active records, never auto-promote):
 *   - strip capability validations that do not satisfy the operator-signed
 *     evidence predicate (model-proposed / ungrounded legacy validations);
 *   - demote active L3/L4/L2 records that fail the activation evidence
 *     predicate to `candidate` with candidateReason `legacy-evidence-repair`
 *     (clearing userAccepted flags, which were accepted under the old rules);
 *   - recompute read-only support/confidence projections;
 *   - return changed=false unless the WHOLE store then validates cleanly.
 * Non-evidence problems (schema, dangling refs, conflicts, privacy) are left
 * untouched so a genuinely corrupt store still fails loudly. The caller
 * (Repository commit/rollback) only uses the result when `ok && changed`.
 */
export function repairLegacyStore(store, options = {}) {
  const config = options.config ?? {}
  const validationConfig = config.validation ?? {}
  const minL2 = Number.isFinite(validationConfig.minL2Sources) ? validationConfig.minL2Sources : 2
  const before = validateStore(store, { config })
  if (before.ok) return { ok: true, changed: false, store, errors: [], beforeErrors: [], report: null }
  if (store === null || typeof store !== 'object' || Array.isArray(store)) {
    return { ok: false, changed: false, store, errors: before.errors, beforeErrors: before.errors, report: null }
  }
  let repaired
  try {
    repaired = JSON.parse(JSON.stringify(store))
  } catch {
    return { ok: false, changed: false, store, errors: before.errors, beforeErrors: before.errors, report: null }
  }
  for (const key of ['details', 'keys', 'experiences', 'capabilities', 'suppressions']) {
    if (!Array.isArray(repaired[key])) repaired[key] = []
  }
  const report = {
    demotedKeys: [],
    demotedExperiences: [],
    demotedCapabilities: [],
    strippedValidations: [],
    repairedAt: new Date(Number.isFinite(options.now) ? options.now : Date.now()).toISOString(),
    beforeErrorCodes: [...new Set(before.errors.map((item) => item.code))].sort(),
  }
  const demote = (layer, record, reason) => {
    const previousStatus = record.status
    record.status = 'candidate'
    record.candidateReason = 'legacy-evidence-repair'
    record.legacyEvidenceRepair = {
      at: report.repairedAt,
      layer,
      previousStatus,
      reason,
    }
    delete record.userAccepted
    delete record.acceptedBy
    delete record.acceptedAt
  }
  const stripInvalidValidations = () => {
    let stripped = 0
    for (const capability of repaired.capabilities) {
      if (!Array.isArray(capability.validations)) continue
      const kept = []
      for (const validation of capability.validations) {
        if (checkOperatorValidation(repaired, capability, validation).valid) {
          kept.push(validation)
        } else {
          stripped += 1
          report.strippedValidations.push({
            capabilityId: capability.id,
            l3Id: validation?.l3Id ?? null,
            outcome: validation?.outcome ?? null,
            createdBy: validation?.createdBy ?? null,
          })
        }
      }
      if (kept.length !== capability.validations.length) capability.validations = kept
    }
    return stripped
  }

  // 1) Legacy/model validations are never evidence: remove them before
  //    evaluating whether an active capability can stay active.
  stripInvalidValidations()

  // 2) Active L3 that fails the current evidence predicate is demoted.
  for (const experience of repaired.experiences) {
    if (experience?.status !== 'active') continue
    const derived = uniqIds(experience.derivedFrom)
    const evidence = activationEvidenceForRecord(repaired, 'experience', experience)
    const reason = derived.length < minL2
      ? 'insufficient-l2'
      : evidence.inactiveDerivedIds.length > 0
        ? 'inactive-source'
        : evidence.primaryFamilies.length < 2
          ? 'insufficient-primary-families'
          : evidence.untrustedOnly
            ? 'untrusted-only'
            : (evidence.liveDerivedCount < minL2 ? 'insufficient-live-l2' : null)
    if (reason !== null) {
      demote('experience', experience, reason)
      report.demotedExperiences.push(experience.id)
    }
  }

  // 3) Experience demotions can invalidate operator validations that pointed
  //    at them; strip again before judging L4.
  stripInvalidValidations()

  // 4) Active L4 that fails checkCapabilityEvidence (and is not manually
  //    acceptable under the structural rules) is demoted.
  for (const capability of repaired.capabilities) {
    if (capability?.status !== 'active') continue
    const check = checkCapabilityEvidence(repaired, capability)
    if (check.ok || check.manualOk) continue
    demote('capability', capability, 'l4-evidence-failed')
    report.demotedCapabilities.push(capability.id)
  }

  // 5) Active L2 that fails the current support predicate is demoted.
  for (const key of repaired.keys) {
    if (key?.status !== 'active') continue
    const evidence = activationEvidenceForRecord(repaired, 'key', key)
    const accepted = key.userAccepted === true || key.migrationAccepted === true
    const bad = evidence.details.length === 0
      || (evidence.untrustedOnly && !accepted)
      || (evidence.primaryDetails.length === 0 && !accepted)
    if (!bad) continue
    demote('key', key, evidence.details.length === 0
      ? 'no-resolvable-evidence'
      : evidence.untrustedOnly ? 'untrusted-only' : 'primary-evidence-not-supporting')
    report.demotedKeys.push(key.id)
  }

  // 6) Recompute read-only projections so they match the repaired evidence.
  for (const experience of repaired.experiences) {
    if (experience === null || typeof experience !== 'object') continue
    try {
      if (experience.support !== undefined) experience.support = computeExperienceSupport(repaired, experience)
      if (experience.confidence !== undefined) experience.confidence = computeExperienceConfidence(repaired, experience)
    } catch { /* leave the record; validation below reports any real mismatch */ }
  }
  for (const capability of repaired.capabilities) {
    if (capability === null || typeof capability !== 'object') continue
    try {
      if (capability.confidence !== undefined) capability.confidence = computeCapabilityConfidence(repaired, capability)
    } catch { /* ignore */ }
  }

  const after = validateStore(repaired, { config })
  const changed = before.errors.length > 0 && after.ok
  const demotedCount = report.demotedKeys.length + report.demotedExperiences.length
    + report.demotedCapabilities.length + report.strippedValidations.length
  if (!after.ok || demotedCount === 0) {
    return { ok: false, changed: false, store, errors: after.errors, beforeErrors: before.errors, report }
  }
  report.changed = changed
  return { ok: after.ok, changed, store: after.ok ? repaired : store, errors: after.errors, beforeErrors: before.errors, report }
}

/** Is a detail's status change (recorded -> corrected) the only allowed L1 edit? */
export function isAllowedDetailEdit(before, after) {
  const allowedKeys = new Set(Object.keys(before))
  for (const key of allowedKeys) {
    if (key === 'status') continue
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) return false
  }
  for (const key of Object.keys(after)) {
    if (!allowedKeys.has(key)) return false
  }
  return before.status === 'recorded' && after.status === 'corrected'
}

export { LAYER_META, LAYERS, UPPER_LAYERS }
