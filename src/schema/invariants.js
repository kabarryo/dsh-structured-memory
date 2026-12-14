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
} from './layers.js'
import { findPrivateMarkers, normalizeMemoryText } from './privacy.js'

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
  const evidence = evidenceFor(store, 'experience', experience.id)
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
 * Cross-context check for L4.
 * Valid when either:
 *   (a) >=2 derived L3s from distinct contextKeys, or
 *   (b) >=1 derived L3 + >=1 successful migration validation on a contextKey
 *       different from that L3's own context;
 * and every derived L3 is rooted in primary evidence (not checkpoint-only,
 * not untrusted-only).
 */
export function checkCapabilityEvidence(store, capability) {
  const reasons = []
  const derived = (capability.derivedFrom ?? []).map((id) => getRecord(store, 'experience', id)).filter(Boolean)
  if (derived.length === 0) reasons.push({ code: 'capability-no-derived', message: 'capability must derive from at least one experience' })
  for (const l3 of derived) {
    const evidence = evidenceFor(store, 'experience', l3.id)
    if (evidence.primaryDetails.length === 0) {
      reasons.push({ code: 'l3-not-rooted-primary', message: `derived experience ${l3.id} is not rooted in primary evidence` })
    }
    if (evidence.untrustedOnly) {
      reasons.push({ code: 'l3-untrusted', message: `derived experience ${l3.id} only derives from untrusted evidence` })
    }
  }
  const derivedContexts = new Set(derived.map((l3) => l3.context?.contextKey).filter(Boolean))
  const validations = Array.isArray(capability.validations) ? capability.validations : []
  const successMigrations = validations.filter((validation) => {
    if (validation.outcome !== 'success') return false
    const l3 = getRecord(store, 'experience', validation.l3Id)
    if (l3 === null) return false
    return validation.contextKey !== (l3.context?.contextKey ?? null)
  })
  const crossContext = derivedContexts.size >= 2
  const migrated = derived.length >= 1 && successMigrations.length >= 1
  if (!crossContext && !migrated) {
    reasons.push({ code: 'capability-no-cross-context', message: 'capability needs L3s from >=2 contexts or a successful migration validation' })
  }
  return {
    ok: reasons.length === 0,
    reasons,
    derivedCount: derived.length,
    distinctContexts: derivedContexts.size,
    crossContext,
    migrated,
    hasSuccessMigration: migrated,
  }
}

export function computeCapabilityConfidence(store, capability) {
  const evidence = checkCapabilityEvidence(store, capability)
  const successes = (capability.validations ?? []).filter((validation) => validation.outcome === 'success').length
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
    const evidence = evidenceFor(store, 'key', key.id)
    if (evidence.details.length === 0) {
      pushError(errors, 'active-no-evidence', `active key ${key.id} has no resolvable evidence`, { id: key.id })
      continue
    }
    if (evidence.untrustedOnly && key.userAccepted !== true && key.migrationAccepted !== true) {
      pushError(errors, 'untrusted-active', `active key ${key.id} only derives from untrusted evidence`, { id: key.id })
    }
    if (evidence.primaryDetails.length === 0 && key.userAccepted !== true && key.migrationAccepted !== true) {
      pushError(errors, 'checkpoint-only-active', `active key ${key.id} has only checkpoint evidence and is not userAccepted/migrationAccepted`, { id: key.id })
    }
  }
  for (const experience of store.experiences) {
    if (experience.status !== 'active') continue
    activeCounts.experience++
    const derived = experience.derivedFrom ?? []
    if (derived.length < minL2) {
      pushError(errors, 'l3-insufficient-l2', `active experience ${experience.id} cites ${derived.length} L2 (< ${minL2})`, { id: experience.id })
    }
    const evidence = evidenceFor(store, 'experience', experience.id)
    if (evidence.primaryFamilies.length < 2) {
      pushError(errors, 'l3-insufficient-families', `active experience ${experience.id} has ${evidence.primaryFamilies.length} primary source families (< 2); checkpoint does not count as an independent source`, { id: experience.id })
    }
    if (evidence.untrustedOnly) {
      pushError(errors, 'untrusted-active', `active experience ${experience.id} only derives from untrusted evidence`, { id: experience.id })
    }
    // Keep the derived support projection honest (it is recomputable and read-only).
    if (experience.support !== undefined) {
      const expected = computeExperienceSupport(store, experience)
      const storedFamilies = [...(experience.support.families ?? [])].sort().join(',')
      const expectedFamilies = [...expected.families].sort().join(',')
      if (storedFamilies !== expectedFamilies || Number(experience.support.primaryDetailCount) !== expected.primaryDetailCount) {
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
      pushError(errors, reason.code, `active capability ${capability.id}: ${reason.message}`, { id: capability.id })
    }
    const evidence = evidenceFor(store, 'capability', capability.id)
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
