/**
 * v3 export / import (format 2) plus v2 export (format 1) compatibility.
 *
 * Bundle shape (format 2):
 *   {
 *     kind: 'dsh-structured-memory-export',
 *     format: 2,
 *     version, exportedAt, revision, counts,
 *     payload: { details, keys, experiences, capabilities },   // four layers ONLY
 *     checksum: sha256(stableStringify(payload)),
 *   }
 *
 * The checksum only proves the package was not truncated/edited — it does NOT
 * authenticate the source. Anything imported is therefore untrusted by default:
 *   - effective trust = min(original trust, requested trust, 'standard')
 *   - every imported L1 becomes `checkpoint` with source.actor 'import'
 *   - every imported upper-layer object becomes `candidate` with pin,
 *     userAccepted and migrationAccepted cleared
 *   - all IDs are remapped fresh; the original ID is preserved in `legacyId`
 *     and every reference (derivedFrom/validations/mergedFrom/contradicts/
 *     supersededBy/corrects) is remapped or dropped when its target was not
 *     imported
 *   - no imported object can be an active L4 (all capabilities are candidates)
 *
 * Runtime state (current pointer, capture tokens, suppressions, activity,
 * usage) is never exported or imported. Import into a non-empty store appends
 * new records; it never replaces existing ones.
 */

import { writeFile } from 'node:fs/promises'
import { nowIso, sha256, stableStringify, clone, compactObject } from './util.js'
import {
  SCHEMA_VERSION, LAYERS, TRUST_LEVELS, newId, validateRecord, isLayerId,
  UPPER_LAYERS,
} from './schema/layers.js'
import { emptyStore, rootDetailIds } from './schema/invariants.js'
import { mapV2ToV3, v2Counts } from './store/migration-v2.js'

export const EXPORT_KIND = 'dsh-structured-memory-export'
export const EXPORT_FORMAT = 2
export const V2_EXPORT_FORMAT = 1

const COLLECTIONS = Object.freeze({
  detail: 'details',
  key: 'keys',
  experience: 'experiences',
  capability: 'capabilities',
})
const UPPER_COLLECTIONS = UPPER_LAYERS.map((layer) => COLLECTIONS[layer])
const PAYLOAD_KEYS = ['details', 'keys', 'experiences', 'capabilities']

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

function cloneLayer(records) {
  return (Array.isArray(records) ? records : []).map((record) => compactObject(clone(record)))
}

function bundleChecksum(payload) {
  return sha256(stableStringify(payload))
}

function fail(code, message, extra = {}) {
  return {
    ok: false,
    code,
    message,
    errors: [{ code, message, ...extra }],
    ...extra,
  }
}

function v2Checksum(payload) {
  return `sha256:${sha256(stableStringify(payload))}`
}

function payloadShapeErrors(payload) {
  const errors = []
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    errors.push({ code: 'malformed', message: 'bundle.payload must be an object with the four layer arrays' })
    return errors
  }
  for (const key of PAYLOAD_KEYS) {
    if (!Array.isArray(payload[key])) errors.push({ code: 'malformed', message: `bundle.payload.${key} must be an array` })
  }
  return errors
}

function buildV3Bundle({ payload, revision, now = Date.now(), pluginVersion = '3.0.0' }) {
  const clean = {
    details: cloneLayer(payload.details),
    keys: cloneLayer(payload.keys),
    experiences: cloneLayer(payload.experiences),
    capabilities: cloneLayer(payload.capabilities),
  }
  return {
    kind: EXPORT_KIND,
    format: EXPORT_FORMAT,
    version: pluginVersion,
    exportedAt: nowIso(now),
    revision: Number.isInteger(revision) ? revision : 0,
    counts: {
      details: clean.details.length,
      keys: clean.keys.length,
      experiences: clean.experiences.length,
      capabilities: clean.capabilities.length,
    },
    payload: clean,
    checksum: bundleChecksum(clean),
  }
}

export function defaultImportCounts() {
  return { details: 0, keys: 0, experiences: 0, capabilities: 0, skipped: 0 }
}

// ---------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------

/**
 * Build the format-2 export bundle from the current revision.
 *
 * @param {import('./store/repository.js').Repository} repo
 * @param {{includeInactive?: boolean, now?: number, pluginVersion?: string}} [options]
 * @returns {Promise<object>} bundle
 */
export async function exportBundle(repo, { includeInactive = true, now = Date.now(), pluginVersion = '3.0.0' } = {}) {
  const current = await repo.readCurrent()
  const store = current.store

  if (includeInactive) {
    return buildV3Bundle({
      payload: {
        details: store.details ?? [],
        keys: store.keys ?? [],
        experiences: store.experiences ?? [],
        capabilities: store.capabilities ?? [],
      },
      revision: current.revision,
      now,
      pluginVersion,
    })
  }

  // Active view: only active upper objects plus the L1 roots they depend on.
  const keys = (store.keys ?? []).filter((record) => record.status === 'active')
  const experiences = (store.experiences ?? []).filter((record) => record.status === 'active')
  const capabilities = (store.capabilities ?? []).filter((record) => record.status === 'active')
  const detailIds = new Set()
  for (const record of keys) for (const id of rootDetailIds(store, 'key', record.id)) detailIds.add(id)
  for (const record of experiences) for (const id of rootDetailIds(store, 'experience', record.id)) detailIds.add(id)
  for (const record of capabilities) for (const id of rootDetailIds(store, 'capability', record.id)) detailIds.add(id)
  // Operator-signed validations are grounded in an operator L1 detail: keep
  // that evidence in the active view too so the imported validation can still
  // reference a real detail (never a dangling id).
  for (const record of capabilities) {
    for (const validation of Array.isArray(record.validations) ? record.validations : []) {
      if (typeof validation?.evidenceDetailId === 'string') detailIds.add(validation.evidenceDetailId)
    }
  }
  const details = (store.details ?? []).filter((record) => detailIds.has(record.id))
  return buildV3Bundle({
    payload: { details, keys, experiences, capabilities },
    revision: current.revision,
    now,
    pluginVersion,
  })
}

/**
 * Write a format-2 bundle to `path` (the caller is responsible for confining
 * the path). Returns the bundle (plus its path).
 */
export async function exportToFile(repo, path, options = {}) {
  const bundle = await exportBundle(repo, options)
  await writeFile(path, JSON.stringify(bundle, null, 2) + '\n', 'utf8')
  return { ok: true, path, bundle, checksum: bundle.checksum, counts: bundle.counts, revision: bundle.revision }
}

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

/**
 * Parse + verify a v3 (format 2) export bundle. Structural only: records are
 * validated by `importBundle` before anything is written.
 *
 * @returns {{ok: boolean, bundle?: object, format?: number, errors: object[], code?: string, message?: string}}
 */
export function parseExportBundle(text) {
  let parsed
  try {
    parsed = typeof text === 'string' ? JSON.parse(text) : text
  } catch (error) {
    return fail('unparsable', `bundle is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('malformed', 'bundle top level must be an object')
  }
  if (parsed.kind !== EXPORT_KIND) {
    return { ...fail('wrong-kind', `bundle.kind must be "${EXPORT_KIND}"`), format: parsed.format }
  }
  if (parsed.format === V2_EXPORT_FORMAT) {
    return { ...fail('wrong-format', 'bundle is a v2 export (format 1); use parseV2ExportBundle / importV2Bundle'), format: V2_EXPORT_FORMAT }
  }
  if (parsed.format !== EXPORT_FORMAT) {
    return { ...fail('wrong-format', `bundle.format must be ${EXPORT_FORMAT} (got ${String(parsed.format)})`), format: parsed.format }
  }
  const shapeErrors = payloadShapeErrors(parsed.payload)
  if (shapeErrors.length > 0) {
    return { ok: false, format: parsed.format, errors: shapeErrors, code: shapeErrors[0].code, message: shapeErrors[0].message }
  }
  const expected = bundleChecksum(parsed.payload)
  if (typeof parsed.checksum !== 'string' || parsed.checksum !== expected) {
    return {
      ...fail('checksum-mismatch', 'bundle checksum does not match its payload: the file is truncated or was modified'),
      format: parsed.format,
    }
  }
  return { ok: true, bundle: parsed, format: parsed.format, errors: [] }
}

/**
 * Parse + verify a v2 export bundle (format 1, produced by v2.22
 * `buildExportBundle`). Sync; never trusts the file.
 *
 * @returns {{ok: boolean, bundle?: object, format?: number, errors: object[], code?: string, message?: string}}
 */
export function parseV2ExportBundle(text) {
  let parsed
  try {
    parsed = typeof text === 'string' ? JSON.parse(text) : text
  } catch (error) {
    return fail('unparsable', `bundle is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('malformed', 'bundle top level must be an object')
  }
  if (parsed.kind !== EXPORT_KIND) return fail('wrong-kind', `bundle.kind must be "${EXPORT_KIND}"`)
  if (parsed.format === EXPORT_FORMAT) {
    return { ...fail('wrong-format', 'bundle is a v3 export (format 2); use parseExportBundle / importBundle'), format: EXPORT_FORMAT }
  }
  if (parsed.format !== V2_EXPORT_FORMAT) {
    return { ...fail('wrong-format', `bundle.format must be 1 for a v2 export (got ${String(parsed.format)})`), format: parsed.format }
  }
  if (typeof parsed.checksum !== 'string') return fail('checksum-mismatch', 'v2 bundle has no checksum')
  const { checksum, ...payload } = parsed
  if (checksum !== v2Checksum(payload)) {
    return { ...fail('checksum-mismatch', 'v2 bundle checksum does not match its payload: the file is truncated or was modified'), format: 1 }
  }
  const errors = []
  if (!Array.isArray(parsed.global)) errors.push({ code: 'malformed', message: 'v2 bundle.global must be an array' })
  if (!Array.isArray(parsed.sessions)) errors.push({ code: 'malformed', message: 'v2 bundle.sessions must be an array' })
  if (parsed.profile !== null && parsed.profile !== undefined) {
    if (typeof parsed.profile !== 'object' || Array.isArray(parsed.profile)) {
      errors.push({ code: 'malformed', message: 'v2 bundle.profile must be an object or null' })
    } else if (parsed.profile.sections !== undefined && (parsed.profile.sections === null || typeof parsed.profile.sections !== 'object' || Array.isArray(parsed.profile.sections))) {
      errors.push({ code: 'malformed', message: 'v2 bundle.profile.sections must be an object' })
    }
  }
  if (Array.isArray(parsed.sessions)) {
    for (let i = 0; i < parsed.sessions.length; i++) {
      const session = parsed.sessions[i]
      if (session === null || typeof session !== 'object' || Array.isArray(session)) {
        errors.push({ code: 'malformed', message: `v2 bundle.sessions[${i}] must be an object` })
        continue
      }
      if (typeof session.sessionId !== 'string' || session.sessionId.length === 0) {
        errors.push({ code: 'malformed', message: `v2 bundle.sessions[${i}].sessionId is required` })
      }
      if (session.memories !== undefined && !Array.isArray(session.memories)) {
        errors.push({ code: 'malformed', message: `v2 bundle.sessions[${i}].memories must be an array` })
      }
    }
  }
  if (errors.length > 0) {
    return { ok: false, format: 1, errors, code: errors[0].code, message: errors[0].message }
  }
  return { ok: true, bundle: parsed, format: 1, errors: [] }
}

// ---------------------------------------------------------------------------
// trust handling
// ---------------------------------------------------------------------------

const TRUST_RANK = Object.freeze({ untrusted: 0, standard: 1, trusted: 2 })

/** An import can never grant `trusted`; request > standard is clamped. */
export function clampImportTrust(requested) {
  if (requested === 'trusted') return 'standard'
  if (requested === 'standard') return 'standard'
  return 'untrusted'
}

function lowerTrust(original, clampedRequested) {
  const orig = TRUST_LEVELS.includes(original) ? original : 'untrusted'
  return TRUST_RANK[orig] <= TRUST_RANK[clampedRequested] ? orig : clampedRequested
}

// ---------------------------------------------------------------------------
// import
// ---------------------------------------------------------------------------

function recordRefs(record) {
  const refs = []
  if (record?.derivedFrom !== undefined) refs.push(['derivedFrom', record.derivedFrom])
  return refs
}

function remapRefs(ids, layer, idMap) {
  if (!Array.isArray(ids)) return []
  const out = []
  for (const id of ids) {
    const mapped = idMap[layer].get(id)
    if (mapped !== undefined && !out.includes(mapped)) out.push(mapped)
  }
  return out
}

function collectExistingIds(store) {
  const ids = new Set()
  for (const key of ['details', 'keys', 'experiences', 'capabilities']) {
    for (const record of store[key] ?? []) if (typeof record?.id === 'string') ids.add(record.id)
  }
  for (const suppression of store.suppressions ?? []) if (typeof suppression?.id === 'string') ids.add(suppression.id)
  return ids
}

/**
 * Import a format-2 bundle into the repository. Does not overwrite or delete
 * anything; new records are appended in one commit (CAS baseRevision=current).
 *
 * @param {import('./store/repository.js').Repository} repo
 * @param {object|string} bundleOrText
 * @param {{trust?: 'untrusted'|'standard'|'trusted', now?: number, dryRun?: boolean}} [options]
 * @returns {Promise<{ok: boolean, dryRun: boolean, imported: object, revision?: number, errors?: object[], code?: string}>}
 */
export async function importBundle(repo, bundleOrText, { trust = 'untrusted', now = Date.now(), dryRun = false } = {}) {
  let bundle = bundleOrText
  if (typeof bundleOrText === 'string') {
    const parsed = parseExportBundle(bundleOrText)
    if (!parsed.ok) {
      return { ok: false, dryRun, imported: defaultImportCounts(), errors: parsed.errors, code: parsed.code, message: parsed.message }
    }
    bundle = parsed.bundle
  }
  if (bundle === null || typeof bundle !== 'object' || Array.isArray(bundle)) {
    return { ok: false, dryRun, imported: defaultImportCounts(), errors: [{ code: 'malformed', message: 'bundle must be an object' }], code: 'malformed' }
  }
  if (bundle.kind !== EXPORT_KIND) {
    return { ok: false, dryRun, imported: defaultImportCounts(), errors: [{ code: 'wrong-kind', message: `bundle.kind must be "${EXPORT_KIND}"` }], code: 'wrong-kind' }
  }
  if (bundle.format !== EXPORT_FORMAT) {
    return {
      ok: false,
      dryRun,
      imported: defaultImportCounts(),
      errors: [{ code: 'wrong-format', message: `bundle.format must be ${EXPORT_FORMAT}; use importV2Bundle for a v2 format-1 bundle` }],
      code: 'wrong-format',
    }
  }
  // Always re-verify the checksum on the object we are about to import: the
  // caller may have received the bundle from a different code path.
  const payload = bundle.payload
  const shapeErrors = payloadShapeErrors(payload)
  if (shapeErrors.length > 0) {
    return { ok: false, dryRun, imported: defaultImportCounts(), errors: shapeErrors, code: 'malformed' }
  }
  const expectedChecksum = bundleChecksum(payload)
  if (typeof bundle.checksum !== 'string' || bundle.checksum !== expectedChecksum) {
    return {
      ok: false,
      dryRun,
      imported: defaultImportCounts(),
      errors: [{ code: 'checksum-mismatch', message: 'bundle checksum does not match its payload; refusing to import' }],
      code: 'checksum-mismatch',
    }
  }

  // ---- validate every source record before remapping/repair ----------------
  const input = {
    detail: payload.details,
    key: payload.keys,
    experience: payload.experiences,
    capability: payload.capabilities,
  }
  const errors = []
  const seenIds = new Set()
  for (const layer of LAYERS) {
    for (const record of input[layer]) {
      if (record === null || typeof record !== 'object' || Array.isArray(record)) {
        errors.push({ code: 'malformed', layer, message: `${layer} record must be an object` })
        continue
      }
      if (typeof record.id !== 'string' || record.id.length === 0) {
        errors.push({ code: 'schema', layer, message: `${layer} record has no id` })
        continue
      }
      if (seenIds.has(record.id)) errors.push({ code: 'duplicate-id', layer, id: record.id, message: `duplicate id ${record.id} in bundle` })
      seenIds.add(record.id)
      const recordErrors = validateRecord(layer, record)
      for (const recordError of recordErrors) errors.push({ ...recordError, layer, id: record.id })
    }
  }
  if (errors.length > 0) {
    return {
      ok: false,
      dryRun,
      imported: defaultImportCounts(),
      errors,
      code: 'invalid-bundle',
      message: `bundle has ${errors.length} invalid record(s): ${errors.slice(0, 3).map((item) => item.message).join('; ')}`,
    }
  }

  // ---- allocate fresh IDs for every imported record ------------------------
  const current = await repo.readCurrent()
  const nextRevision = current.revision + 1
  const usedIds = collectExistingIds(current.store)
  const idMap = { detail: new Map(), key: new Map(), experience: new Map(), capability: new Map() }
  const nextIdFor = (layer, oldId) => {
    let fresh = newId(layer, { now })
    let guard = 0
    while (usedIds.has(fresh)) {
      fresh = newId(layer, { now })
      guard += 1
      if (guard > 1000) throw new Error('unable to allocate a fresh record id')
    }
    usedIds.add(fresh)
    idMap[layer].set(oldId, fresh)
    return fresh
  }
  for (const layer of LAYERS) for (const record of input[layer]) nextIdFor(layer, record.id)

  const requestedTrust = clampImportTrust(trust)
  const skippedByLayer = { detail: 0, key: 0, experience: 0, capability: 0 }
  const out = { details: [], keys: [], experiences: [], capabilities: [] }

  const effectiveTrust = (record) => lowerTrust(record.trust, requestedTrust)
  const legacyIdOf = (record) => (typeof record.legacyId === 'string' && record.legacyId.length > 0 ? record.legacyId : record.id)

  // ---- L1 details: checkpoint + actor import; original id kept in legacyId --
  for (const record of input.detail) {
    const fresh = idMap.detail.get(record.id)
    const source = { ...(record.source ?? {}), actor: 'import' }
    const detail = {
      ...clone(record),
      id: fresh,
      layer: 'detail',
      schemaVersion: SCHEMA_VERSION,
      derivedFrom: [],
      evidenceGrade: 'checkpoint',
      source,
      trust: effectiveTrust(record),
      createdRevision: nextRevision,
      legacyId: legacyIdOf(record),
    }
    // P1-4: imported L1 is always downgraded to checkpoint, and a grounding
    // marker is only legal on primary details. Drop primary-only markers so a
    // store containing grounded captured primaries round-trips through
    // export -> import and still passes validateStore.
    delete detail.grounding
    // corrects -> remap; drop references to details that are not in the bundle
    if (Array.isArray(record.corrects)) {
      const mapped = remapRefs(record.corrects, 'detail', idMap)
      if (mapped.length > 0) detail.corrects = mapped
      else delete detail.corrects
    }
    out.details.push(compactObject(detail))
  }

  // ---- L2 keys: candidate, flags cleared, refs remapped --------------------
  for (const record of input.key) {
    const fresh = idMap.key.get(record.id)
    const derivedFrom = remapRefs(record.derivedFrom, 'detail', idMap)
    if (derivedFrom.length === 0) {
      skippedByLayer.key += 1
      idMap.key.delete(record.id)
      continue
    }
    const key = {
      ...clone(record),
      id: fresh,
      layer: 'key',
      schemaVersion: SCHEMA_VERSION,
      status: 'candidate',
      derivedFrom,
      trust: effectiveTrust(record),
      createdRevision: nextRevision,
      legacyId: legacyIdOf(record),
    }
    delete key.pin
    delete key.userAccepted
    delete key.migrationAccepted
    delete key.acceptedBy
    delete key.acceptedAt
    if (record.mergedFrom !== undefined) {
      const mapped = remapRefs(record.mergedFrom, 'key', idMap).filter((id) => id !== fresh)
      if (mapped.length > 0) key.mergedFrom = mapped
      else delete key.mergedFrom
    }
    if (record.contradicts !== undefined) {
      const mapped = remapRefs(record.contradicts, 'key', idMap).filter((id) => id !== fresh)
      if (mapped.length > 0) key.contradicts = mapped
      else delete key.contradicts
    }
    if (record.supersededBy !== undefined) {
      const mapped = idMap.key.get(record.supersededBy)
      if (mapped !== undefined && mapped !== fresh) key.supersededBy = mapped
      else delete key.supersededBy
    }
    out.keys.push(compactObject(key))
  }

  // Keys may reference each other (mergedFrom / contradicts / supersededBy).
  // A later key can be skipped above, so drop any ref to a non-imported key now
  // (otherwise the final store would carry a dangling reference).
  const liveKeyIds = new Set(out.keys.map((key) => key.id))
  for (const key of out.keys) {
    if (Array.isArray(key.mergedFrom)) {
      const next = key.mergedFrom.filter((id) => liveKeyIds.has(id) && id !== key.id)
      if (next.length > 0) key.mergedFrom = next
      else delete key.mergedFrom
    }
    if (Array.isArray(key.contradicts)) {
      const next = key.contradicts.filter((id) => liveKeyIds.has(id) && id !== key.id)
      if (next.length > 0) key.contradicts = next
      else delete key.contradicts
    }
    if (key.supersededBy !== undefined && !liveKeyIds.has(key.supersededBy)) delete key.supersededBy
  }

  // ---- L3 experiences: candidate; refs to skipped keys are dropped ---------
  for (const record of input.experience) {
    const fresh = idMap.experience.get(record.id)
    const derivedFrom = remapRefs(record.derivedFrom, 'key', idMap)
    if (derivedFrom.length === 0) {
      skippedByLayer.experience += 1
      idMap.experience.delete(record.id)
      continue
    }
    const experience = {
      ...clone(record),
      id: fresh,
      layer: 'experience',
      schemaVersion: SCHEMA_VERSION,
      status: 'candidate',
      derivedFrom,
      trust: effectiveTrust(record),
      createdRevision: nextRevision,
      legacyId: legacyIdOf(record),
    }
    delete experience.pin
    delete experience.userAccepted
    delete experience.migrationAccepted
    delete experience.acceptedBy
    delete experience.acceptedAt
    delete experience.candidateReason
    // `support` is a projection of the old store's evidence graph; it is
    // recomputed by the validator when this candidate is later promoted.
    delete experience.support
    out.experiences.push(compactObject(experience))
  }

  // ---- L4 capabilities: candidate (never active on import) -----------------
  for (const record of input.capability) {
    const fresh = idMap.capability.get(record.id)
    const derivedFrom = remapRefs(record.derivedFrom, 'experience', idMap)
    if (derivedFrom.length === 0) {
      skippedByLayer.capability += 1
      idMap.capability.delete(record.id)
      continue
    }
    const validations = []
    for (const validation of Array.isArray(record.validations) ? record.validations : []) {
      const mappedL3 = idMap.experience.get(validation.l3Id)
      if (mappedL3 === undefined) continue
      const mappedEvidence = typeof validation.evidenceDetailId === 'string' ? idMap.detail.get(validation.evidenceDetailId) : undefined
      // An operator validation without its grounded evidence detail cannot be
      // replayed/verified after import; drop it instead of dangling.
      if (validation.createdBy === 'operator' && mappedEvidence === undefined) continue
      validations.push({
        ...clone(validation),
        l3Id: mappedL3,
        ...(mappedEvidence !== undefined ? { evidenceDetailId: mappedEvidence } : {}),
      })
    }
    const capability = {
      ...clone(record),
      id: fresh,
      layer: 'capability',
      schemaVersion: SCHEMA_VERSION,
      status: 'candidate',
      derivedFrom,
      validations,
      trust: effectiveTrust(record),
      createdRevision: nextRevision,
      legacyId: legacyIdOf(record),
    }
    delete capability.pin
    delete capability.userAccepted
    delete capability.migrationAccepted
    delete capability.acceptedBy
    delete capability.acceptedAt
    delete capability.candidateReason
    out.capabilities.push(compactObject(capability))
  }

  const imported = {
    details: out.details.length,
    keys: out.keys.length,
    experiences: out.experiences.length,
    capabilities: out.capabilities.length,
    skipped: skippedByLayer.detail + skippedByLayer.key + skippedByLayer.experience + skippedByLayer.capability,
    skippedByLayer: {
      details: skippedByLayer.detail,
      keys: skippedByLayer.key,
      experiences: skippedByLayer.experience,
      capabilities: skippedByLayer.capability,
    },
  }

  // ---- final per-record validation (post-remap) ----------------------------
  const postErrors = []
  const finalLayers = { detail: out.details, key: out.keys, experience: out.experiences, capability: out.capabilities }
  for (const layer of LAYERS) {
    for (const record of finalLayers[layer]) {
      for (const recordError of validateRecord(layer, record)) postErrors.push({ ...recordError, layer, id: record.id })
    }
  }
  if (postErrors.length > 0) {
    return { ok: false, dryRun, imported: defaultImportCounts(), errors: postErrors, code: 'invalid-import' }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      imported,
      revision: current.revision,
      wouldRevision: nextRevision,
      errors: [],
      planned: {
        details: out.details.map((record) => record.id),
        keys: out.keys.map((record) => record.id),
        experiences: out.experiences.map((record) => record.id),
        capabilities: out.capabilities.map((record) => record.id),
      },
    }
  }

  const total = imported.details + imported.keys + imported.experiences + imported.capabilities
  if (total === 0) {
    return { ok: true, dryRun: false, imported, revision: current.revision, changed: false, errors: [] }
  }

  try {
    const result = await repo.commit((draft) => {
      for (const key of PAYLOAD_KEYS) {
        for (const record of out[key]) draft[key].push(record)
      }
    }, {
      baseRevision: current.revision,
      reason: 'import',
      createdBy: 'import',
      now,
    })
    return { ok: true, dryRun: false, imported, revision: result.revision, changed: result.changed, errors: [] }
  } catch (error) {
    const code = error?.code ?? 'import-failed'
    return {
      ok: false,
      dryRun: false,
      imported: defaultImportCounts(),
      errors: Array.isArray(error?.errors) ? error.errors : [{ code, message: error instanceof Error ? error.message : String(error) }],
      code,
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

// ---------------------------------------------------------------------------
// v2 export compatibility (format 1)
// ---------------------------------------------------------------------------

/**
 * Convert a v2 export bundle (format 1) through `mapV2ToV3` and import the
 * resulting v3 records. Works into an empty or a non-empty v3 store: records
 * are appended and all current v3 objects are left untouched. Like any
 * import, everything lands as untrusted candidates (trust override up to
 * 'standard' via `trust`, never 'trusted').
 *
 * @param {import('./store/repository.js').Repository} repo
 * @param {object|string} bundleOrText
 * @param {{now?: number, trust?: string, dryRun?: boolean}} [options]
 */
export async function importV2Bundle(repo, bundleOrText, { now = Date.now(), trust = 'untrusted', dryRun = false } = {}) {
  let bundle = bundleOrText
  if (typeof bundleOrText === 'string') {
    const parsed = parseV2ExportBundle(bundleOrText)
    if (!parsed.ok) {
      return { ok: false, dryRun, imported: defaultImportCounts(), errors: parsed.errors, code: parsed.code, message: parsed.message }
    }
    bundle = parsed.bundle
  }
  if (bundle === null || typeof bundle !== 'object' || Array.isArray(bundle)) {
    return { ok: false, dryRun, imported: defaultImportCounts(), errors: [{ code: 'malformed', message: 'v2 bundle must be an object' }], code: 'malformed' }
  }
  // Verify even an already-parsed object (unless it came straight from
  // parseV2ExportBundle; re-verification is cheap and keeps the boundary safe).
  let parsed = parseV2ExportBundle(bundle)
  if (!parsed.ok) {
    return { ok: false, dryRun, imported: defaultImportCounts(), errors: parsed.errors, code: parsed.code, message: parsed.message }
  }
  bundle = parsed.bundle

  const v2 = {
    profile: bundle.profile !== undefined ? bundle.profile : null,
    global: Array.isArray(bundle.global) ? bundle.global : [],
    sessions: Array.isArray(bundle.sessions) ? bundle.sessions : [],
    corrections: [],
    files: [],
  }
  const mapped = mapV2ToV3(v2, { now, revision: 1 })
  const v3Bundle = buildV3Bundle({
    payload: {
      details: mapped.details,
      keys: mapped.keys,
      experiences: mapped.experiences,
      capabilities: mapped.capabilities,
    },
    revision: 0,
    now,
  })
  const result = await importBundle(repo, v3Bundle, { trust, now, dryRun })
  return {
    ...result,
    v2: v2Counts(v2),
    source: 'v2-export',
  }
}

export { mapV2ToV3, emptyStore }
