/**
 * v2 -> v3 migration.
 *
 * The old layout is left untouched (read-only); every v2 source file is copied
 * into `<root>/backups/v2-<timestamp>/` BEFORE the first v3 generation is
 * published. The initial generation is committed from an empty base (CAS
 * `baseRevision: 0`), so a failure at any point leaves `current_revision`
 * exactly where it was.
 *
 * Mapping (plan §7, contract §D):
 *   sessions/*.json memories -> L1 detail, checkpoint, legacySummary, legacyId
 *   global.json entries      -> L1 detail summary hint, checkpoint
 *   profile.json points      -> L1 operator-note (checkpoint, legacy-profile)
 *                               + L2 profile key (active, migrationAccepted,
 *                                 legacyComposite)
 *   corrections-log.json     -> extra L1 correction details
 *
 * The migrated old profile is the one exception allowed by the plan to be
 * `active` on checkpoint-only evidence (`migrationAccepted`). Every one of
 * those L1 details is in the single `legacy-profile` source family, so the 33
 * old profile points can never be counted as independent evidence for L3/L4.
 *
 * IDs are derived deterministically from the legacy identity (+ content), so a
 * repeated mapping yields the same ids and a re-import can be reconciled by id.
 *
 * Atomicity / completeness (S4):
 *  - migration meta (`v2_migration`, `v2_fingerprint`) is written in the same
 *    SQLite transaction as the generation commit (or as a CAS-checked
 *    metadata-only write when no generation changes); the generation manifest
 *    carries a copy of the fingerprint + file hashes so a missing meta copy can
 *    be reconstructed;
 *  - one v2 snapshot is read, mapped, fingerprinted and backed up; the backup
 *    writes the snapshot's raw bytes and hashes what it wrote, and the v2 files
 *    are re-read after backup so a concurrent write aborts before commit;
 *  - reimport is record-level: when a mapped record's content-derived id is
 *    unchanged but its semantic projection changed (title/kind/tags/files/
 *    source.at/...), a deterministic `legacyVariant` record with the same
 *    legacyId is appended (the original L1/L2 record stays untouched). A
 *    reimport that produces no additions is a metadata-only fingerprint update
 *    (allowed only because the mapped store already represents the new v2
 *    state); it creates no new revision.
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { ensureConfig } from '../config.js'
import { sha256Hex, stripPrivateSpans, scrubValue, findPrivateMarkers } from '../schema/privacy.js'
import { PROFILE_SECTIONS, DETAIL_KINDS, makeDetail, makeKey } from '../schema/layers.js'
import { emptyStore, validateStore } from '../schema/invariants.js'
import { backupDirOf, readGeneration } from './generations.js'
import { Coordination } from './coordination.js'
import { openRepository } from './repository.js'
import { clone, deepEqual, nowIso, sha256, stableStringify } from '../util.js'

/** Coordination meta keys that record the migration fingerprint. */
export const V2_META_KEY = 'v2_migration'
export const V2_FINGERPRINT_KEY = 'v2_fingerprint'

const COLLECTIONS = Object.freeze({
  detail: 'details',
  key: 'keys',
  experience: 'experiences',
  capability: 'capabilities',
})

// ---------------------------------------------------------------------------
// paths / presence
// ---------------------------------------------------------------------------

function resolveV2Paths({ memoryDir, root, config } = {}) {
  const cfg = ensureConfig(config ?? {})
  const actualMemoryDir = typeof memoryDir === 'string' && memoryDir.length > 0
    ? resolve(memoryDir)
    : cfg.memoryDir
  const actualRoot = typeof root === 'string' && root.length > 0 ? resolve(root) : cfg.root
  return { cfg, memoryDir: actualMemoryDir, root: actualRoot }
}

/** True when any canonical v2 data file exists under `memoryDir`. */
export function isV2StorePresent(memoryDir) {
  if (typeof memoryDir !== 'string' || memoryDir.length === 0) return false
  try {
    if (!existsSync(memoryDir)) return false
    if (existsSync(join(memoryDir, 'profile.json'))) return true
    if (existsSync(join(memoryDir, 'global.json'))) return true
    if (existsSync(join(memoryDir, 'corrections-log.json'))) return true
    const sessionsDir = join(memoryDir, 'sessions')
    if (!existsSync(sessionsDir)) return false
    return readdirSync(sessionsDir).some((name) => name.endsWith('.json'))
  } catch {
    return false
  }
}

function v2Error(code, message, extra = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, extra)
  return error
}

function parseJson(raw, relativePath) {
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw v2Error('v2-unreadable', `v2 file ${relativePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, { file: relativePath })
  }
}

async function readV2File(dir, relativePath, kind, files, rawFiles) {
  const path = join(dir, relativePath)
  if (!existsSync(path)) return null
  const raw = await readFile(path, 'utf8')
  const normalizedRelativePath = relativePath.split('\\').join('/')
  const stat = { path, relativePath: normalizedRelativePath, kind, sha256: sha256Hex(raw), bytes: Buffer.byteLength(raw, 'utf8') }
  files.push(stat)
  // Keep the exact bytes that produced `sha256` so the backup is a copy of the
  // snapshot this migration maps and fingerprints — never a second live read.
  rawFiles[normalizedRelativePath] = raw
  return raw
}

/**
 * Read the whole v2 store. Never writes anything. Throws `v2-unreadable` /
 * `v2-invalid` (with `.code`) on malformed JSON / shape so the caller can abort
 * before current moves.
 *
 * @returns {Promise<{profile: object|null, global: object[], sessions: object[], corrections: object[], files: {path:string,relativePath:string,kind:string,sha256:string,bytes:number}[], rawFiles: Record<string,string>}>}
 */
export async function readV2Store(memoryDir) {
  if (typeof memoryDir !== 'string' || memoryDir.length === 0) throw v2Error('schema', 'readV2Store requires a memoryDir')
  const dir = resolve(memoryDir)
  const files = []
  const rawFiles = {}
  if (!existsSync(dir)) {
    return { profile: null, global: [], sessions: [], corrections: [], files, rawFiles }
  }

  // profile.json
  let profile = null
  const profileRaw = await readV2File(dir, 'profile.json', 'profile', files, rawFiles)
  if (profileRaw !== null) {
    const parsed = parseJson(profileRaw, 'profile.json')
    if (parsed === null) profile = null
    else if (typeof parsed !== 'object' || Array.isArray(parsed)) throw v2Error('v2-invalid', 'v2 profile.json must be an object')
    else if (parsed.sections !== undefined && (parsed.sections === null || typeof parsed.sections !== 'object' || Array.isArray(parsed.sections))) {
      throw v2Error('v2-invalid', 'v2 profile.json sections must be an object')
    } else profile = parsed
  }

  // global.json
  let global = []
  const globalRaw = await readV2File(dir, 'global.json', 'global', files, rawFiles)
  if (globalRaw !== null) {
    const parsed = parseJson(globalRaw, 'global.json')
    if (!Array.isArray(parsed)) throw v2Error('v2-invalid', 'v2 global.json must be an array')
    global = parsed
  }

  // sessions/*.json
  const sessions = []
  let sessionNames = []
  try {
    const entries = await readdir(join(dir, 'sessions'), { withFileTypes: true })
    sessionNames = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => entry.name).sort()
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  for (const name of sessionNames) {
    const relativePath = `sessions/${name}`
    const raw = await readV2File(dir, relativePath, 'session', files, rawFiles)
    if (raw === null) continue
    const parsed = parseJson(raw, relativePath)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw v2Error('v2-invalid', `v2 ${relativePath} must be an object`)
    }
    const fallbackId = name.replace(/\.json$/, '')
    const sessionId = typeof parsed.sessionId === 'string' && parsed.sessionId.length > 0 ? parsed.sessionId : fallbackId
    sessions.push({ ...parsed, sessionId })
  }
  sessions.sort((a, b) => String(a.sessionId).localeCompare(String(b.sessionId)))

  // corrections-log.json (optional; not present in every v2 install)
  let corrections = []
  const correctionsRaw = await readV2File(dir, 'corrections-log.json', 'corrections', files, rawFiles)
  if (correctionsRaw !== null) {
    const parsed = parseJson(correctionsRaw, 'corrections-log.json')
    if (!Array.isArray(parsed)) throw v2Error('v2-invalid', 'v2 corrections-log.json must be an array')
    corrections = parsed
  }

  return { profile, global, sessions, corrections, files, rawFiles }
}

// ---------------------------------------------------------------------------
// fingerprint
// ---------------------------------------------------------------------------

function fileHashMapOf(v2) {
  if (!Array.isArray(v2?.files) || v2.files.length === 0) return null
  const out = {}
  let valid = true
  for (const file of v2.files) {
    if (file === null || typeof file !== 'object' || typeof file.relativePath !== 'string' || typeof file.sha256 !== 'string') {
      valid = false
      break
    }
    out[file.relativePath] = file.sha256
  }
  if (!valid) return null
  const sorted = {}
  for (const key of Object.keys(out).sort()) sorted[key] = out[key]
  return sorted
}

/**
 * Stable fingerprint of the v2 data. Prefers the raw file hash map (so even a
 * touch/updateAt-only rewrite is detected); falls back to the canonical content
 * when the caller built `v2` by hand without `files`.
 */
export function v2Fingerprint(v2) {
  const fileHashes = fileHashMapOf(v2)
  if (fileHashes !== null) return sha256(stableStringify({ v: 1, files: fileHashes }))
  return sha256(stableStringify({
    v: 1,
    profile: v2?.profile ?? null,
    global: v2?.global ?? [],
    sessions: v2?.sessions ?? [],
    corrections: v2?.corrections ?? [],
  }))
}

function changedFilesBetween(meta, v2) {
  const current = fileHashMapOf(v2) ?? {}
  const previous = meta !== null && typeof meta === 'object' && meta.fileHashes !== null && typeof meta.fileHashes === 'object'
    ? meta.fileHashes
    : null
  if (previous === null) return Object.keys(current).sort()
  const keys = new Set([...Object.keys(previous), ...Object.keys(current)])
  return [...keys].filter((key) => previous[key] !== current[key]).sort()
}

// ---------------------------------------------------------------------------
// pure mapping
// ---------------------------------------------------------------------------

const CATEGORY_TO_DETAIL_KIND = Object.freeze({
  decision: 'decision',
  bugfix: 'outcome',
  security: 'constraint',
  preference: 'observation',
  general: 'observation',
  project: 'observation',
})

function detailKindForCategory(category) {
  const key = String(category ?? '').trim()
  if (key.length === 0) return 'observation'
  if (Object.prototype.hasOwnProperty.call(CATEGORY_TO_DETAIL_KIND, key)) return CATEGORY_TO_DETAIL_KIND[key]
  // Free-form v2 categories (e.g. "project") that happen to be a valid v3 detail
  // kind are kept; anything else becomes a neutral observation.
  return DETAIL_KINDS.includes(key) ? key : 'observation'
}

function oneLine(text) {
  return stripPrivateSpans(String(text ?? '')).text.replace(/\s+/g, ' ').trim()
}

function truncate(text, max) {
  const chars = Array.from(String(text ?? ''))
  if (chars.length <= max) return chars.join('')
  return `${chars.slice(0, Math.max(1, max - 1)).join('')}…`
}

function titleFrom(...candidates) {
  for (const candidate of candidates) {
    const line = oneLine(candidate)
    if (line.length > 0) return truncate(line, 120)
  }
  return 'legacy memory'
}

function isoAt(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return nowIso(value)
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(Date.parse(value)).toISOString()
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString()
  return nowIso(fallback)
}

function legacyIdFor(prefix, ...parts) {
  return `${prefix}legacy_${sha256Hex(parts.join('\u0000')).slice(0, 24)}`
}

function normalizeLegacyFiles(rawFiles) {
  if (!Array.isArray(rawFiles)) return []
  const out = []
  for (const item of rawFiles) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.push({ path: item.trim() })
      continue
    }
    if (item === null || typeof item !== 'object' || typeof item.path !== 'string' || item.path.trim().length === 0) continue
    const file = { path: item.path }
    if (item.action === 'read' || item.action === 'modified') file.action = item.action
    if (typeof item.repoRoot === 'string' && item.repoRoot.length > 0) file.repoRoot = item.repoRoot
    if (typeof item.commit === 'string' && item.commit.length > 0) file.commit = item.commit
    out.push(file)
  }
  return out
}

function safeSessionId(value, fallback = undefined) {
  if (typeof value === 'string' && value.length > 0) return value
  return fallback
}

/**
 * Pure v2 -> v3 mapping. Deterministic IDs; no filesystem access; no writes.
 *
 * @param {{profile?: object|null, global?: object[], sessions?: object[], corrections?: object[]}} v2
 * @param {{now?: number, revision?: number}} [options]
 * @returns {{details: object[], keys: object[], experiences: object[], capabilities: object[], suppressions: object[]}}
 */
export function mapV2ToV3(v2, { now = Date.now(), revision = 1 } = {}) {
  // Strip <private> spans from EVERY v2 value before mapping. Metadata-derived
  // text (titles, categories, tags, triggers, session ids, ...) could
  // otherwise carry a marker into the v3 store and fail validation.
  const source = v2 !== null && typeof v2 === 'object' ? scrubValue(v2) : {}
  const profile = source.profile !== null && typeof source.profile === 'object' && !Array.isArray(source.profile) ? source.profile : null
  const globals = Array.isArray(source.global) ? source.global : []
  const sessions = Array.isArray(source.sessions) ? source.sessions : []
  const corrections = Array.isArray(source.corrections) ? source.corrections : []

  const store = emptyStore()
  const migrationBy = (sessionId = null) => ({ kind: 'migration', sessionId, dreamId: null })

  // ---- sessions/*.json memories -> L1 checkpoint details -------------------
  const sessionDetailIds = new Map()
  for (const session of sessions) {
    if (session === null || typeof session !== 'object') continue
    const sid = String(session.sessionId ?? '')
    const memories = Array.isArray(session.memories) ? session.memories : []
    for (let index = 0; index < memories.length; index++) {
      const memory = memories[index] !== null && typeof memories[index] === 'object' ? memories[index] : {}
      const content = stripPrivateSpans(String(memory.content ?? '')).text
      if (content.trim().length === 0) continue
      const oldId = memory.id !== undefined && memory.id !== null && String(memory.id).length > 0 ? String(memory.id) : `${sid}#${index}`
      const category = typeof memory.category === 'string' ? stripPrivateSpans(memory.category).text.trim() : ''
      const kind = detailKindForCategory(category)
      const at = isoAt(memory.updatedAt ?? memory.createdAt ?? session.updatedAt, now)
      const files = normalizeLegacyFiles(memory.files)
      const detailId = legacyIdFor('d_', 'session-memory', sid, oldId, content)
      const tags = ['legacy-v2', 'session-memory']
      if (category.length > 0) {
        tags.push(category)
        if (kind !== category) tags.push(`category:${category}`)
      }
      const fields = {
        title: titleFrom(session.title, content),
        content,
        kind,
        status: 'recorded',
        scope: { level: 'global' },
        tags,
        source: { sessionId: sid, actor: 'import', at },
        evidenceGrade: 'checkpoint',
        legacyId: oldId,
        legacySummary: true,
        trust: 'standard',
      }
      if (files.length > 0) fields.files = files
      store.details.push(makeDetail(fields, { revision, now, id: detailId, generatedBy: migrationBy(sid) }))
      if (!sessionDetailIds.has(sid)) sessionDetailIds.set(sid, [])
      sessionDetailIds.get(sid).push(detailId)
    }
  }

  // ---- global.json entries -> L1 summary hints -----------------------------
  for (let index = 0; index < globals.length; index++) {
    const entry = globals[index] !== null && typeof globals[index] === 'object' ? globals[index] : {}
    const entryId = entry.id !== undefined && entry.id !== null && String(entry.id).length > 0 ? String(entry.id) : `g#${index}`
    const title = oneLine(entry.title)
    const keyPoints = oneLine(entry.keyPoints)
    let content = stripPrivateSpans([title, keyPoints].filter((part) => part.length > 0).join('\n')).text
    if (content.trim().length === 0) content = `legacy global entry ${entryId}`
    const category = typeof entry.category === 'string' ? stripPrivateSpans(entry.category).text.trim() : ''
    const sid = safeSessionId(entry.sessionId)
    const at = isoAt(entry.lastActivity, now)
    const detailId = legacyIdFor('d_', 'global', entryId, content)
    const tags = ['legacy-v2', 'global-index']
    if (category.length > 0) tags.push(category)
    const source = { actor: 'import', at }
    if (sid !== undefined) source.sessionId = sid
    store.details.push(makeDetail({
      title: titleFrom(entry.title, keyPoints, content),
      content,
      kind: 'observation',
      status: 'recorded',
      scope: { level: 'global' },
      tags,
      source,
      evidenceGrade: 'checkpoint',
      legacyId: `global:${entryId}`,
      legacySummary: true,
      trust: 'standard',
    }, { revision, now, id: detailId, generatedBy: migrationBy(sid ?? null) }))
  }

  // ---- profile.json points -> L1 operator-note + L2 profile key ------------
  let profileAt = now
  if (profile !== null) profileAt = isoAt(profile.updatedAt, now)
  if (profile !== null && profile.sections !== null && typeof profile.sections === 'object' && !Array.isArray(profile.sections)) {
    const sections = profile.sections
    const known = PROFILE_SECTIONS.filter((section) => Array.isArray(sections[section]))
    const extra = Object.keys(sections).filter((section) => !PROFILE_SECTIONS.includes(section) && Array.isArray(sections[section]))
    for (const rawSectionKey of [...known, ...extra]) {
      const sectionKey = stripPrivateSpans(rawSectionKey).text.trim() || 'personal'
      const mappedSection = PROFILE_SECTIONS.includes(sectionKey) ? sectionKey : 'personal'
      const points = sections[rawSectionKey]
      for (let index = 0; index < points.length; index++) {
        const text = stripPrivateSpans(String(points[index] ?? '')).text
        if (text.trim().length === 0) continue
        const legacyRef = `profile:${sectionKey}:${index}`
        const detailId = legacyIdFor('d_', 'profile', sectionKey, String(index), text)
        const keyId = legacyIdFor('k_', 'profile', sectionKey, String(index), text)
        const tags = ['legacy-v2', 'legacy-profile', sectionKey]
        if (mappedSection !== sectionKey) tags.push(`legacy-section:${sectionKey}`)
        store.details.push(makeDetail({
          title: titleFrom(text),
          content: text,
          kind: 'operator-note',
          status: 'recorded',
          scope: { level: 'global' },
          tags,
          source: { sessionId: 'legacy-profile', actor: 'operator', at: profileAt },
          evidenceGrade: 'checkpoint',
          legacyId: legacyRef,
          legacyProfile: true,
          legacySourceFamily: 'legacy-profile',
          trust: 'standard',
        }, { revision, now, id: detailId, generatedBy: migrationBy('legacy-profile') }))
        store.keys.push(makeKey({
          title: titleFrom(text),
          statement: text,
          kind: 'profile',
          profileSection: mappedSection,
          status: 'active',
          migrationAccepted: true,
          legacyComposite: true,
          derivedFrom: [detailId],
          importance: 4,
          scope: { level: 'global' },
          tags,
          legacyId: legacyRef,
          trust: 'standard',
        }, { revision, now, id: keyId, generatedBy: migrationBy(null) }))
      }
    }
  }

  // ---- corrections log -> L1 correction details ----------------------------
  for (let index = 0; index < corrections.length; index++) {
    const row = corrections[index] !== null && typeof corrections[index] === 'object' ? corrections[index] : {}
    const evidence = stripPrivateSpans(String(row.evidence ?? '')).text
    const supersedes = (Array.isArray(row.supersedes) ? row.supersedes : [])
      .map((fragment) => oneLine(fragment))
      .filter((fragment) => fragment.length > 0)
    const trigger = typeof row.trigger === 'string' && row.trigger.length > 0 ? oneLine(row.trigger) : 'correction'
    const sid = safeSessionId(row.sessionId) ?? 'corrections-log'
    const at = isoAt(row.at, now)
    const parts = []
    if (evidence.length > 0) parts.push(evidence)
    if (supersedes.length > 0) parts.push(`废弃片段：${supersedes.join(' | ')}`)
    if (parts.length === 0) parts.push(`旧版更正记录（session ${sid}，trigger ${trigger}）`)
    let content = stripPrivateSpans(`旧版更正（trigger=${trigger}）：${parts.join('；')}`).text
    if (content.trim().length === 0) content = `旧版更正记录（session ${sid}，trigger ${trigger}）`
    const detailId = legacyIdFor('d_', 'correction', sid, String(index), content)
    const source = { sessionId: sid, actor: 'operator', at }
    if (evidence.length > 0) source.quote = truncate(evidence, 2000)
    const fields = {
      title: titleFrom(`更正：${evidence || supersedes[0] || trigger}`),
      content,
      kind: 'correction',
      status: 'recorded',
      scope: { level: 'global' },
      tags: ['legacy-v2', 'correction', trigger],
      source,
      evidenceGrade: 'checkpoint',
      legacyId: `correction:${index}:${row.at ?? ''}`,
      trust: 'standard',
    }
    const corrects = sid !== undefined ? sessionDetailIds.get(sid) : undefined
    if (Array.isArray(corrects) && corrects.length > 0) fields.corrects = [...corrects]
    store.details.push(makeDetail(fields, { revision, now, id: detailId, generatedBy: migrationBy(sid) }))
  }

  return store
}

/** Counts of what a v2 store contains; useful for full reconciliation. */
export function v2Counts(v2) {
  const profile = v2?.profile ?? null
  let profilePoints = 0
  if (profile !== null && typeof profile === 'object' && profile.sections !== null && typeof profile.sections === 'object') {
    for (const points of Object.values(profile.sections)) if (Array.isArray(points)) profilePoints += points.length
  }
  const sessions = Array.isArray(v2?.sessions) ? v2.sessions : []
  const memories = sessions.reduce((total, session) => total + (Array.isArray(session?.memories) ? session.memories.length : 0), 0)
  const globalEntries = Array.isArray(v2?.global) ? v2.global.length : 0
  const corrections = Array.isArray(v2?.corrections) ? v2.corrections.length : 0
  return {
    sessions: sessions.length,
    memories,
    globalEntries,
    profilePoints,
    corrections,
    expectedDetails: memories + globalEntries + profilePoints + corrections,
    expectedKeys: profilePoints,
    expectedExperiences: 0,
    expectedCapabilities: 0,
  }
}

// ---------------------------------------------------------------------------
// record-level diffing (metadata-only reimports)
// ---------------------------------------------------------------------------

/**
 * Generated/envelope fields that never carry v2 meaning. Everything else —
 * title, kind, tags, files, content, source.at, legacy flags, ... — is the
 * semantic projection used to detect metadata-only changes on a stable id.
 */
const GENERATED_PROJECTION_FIELDS = new Set([
  'id', 'layer', 'schemaVersion', 'createdAt', 'createdRevision', 'generatedBy', 'contentHash',
  // markers added only to historical variant records; they are not semantic
  'legacyVariant', 'legacyBaseId',
])

export function semanticProjection(record) {
  const out = {}
  for (const key of Object.keys(record ?? {})) {
    if (!GENERATED_PROJECTION_FIELDS.has(key)) out[key] = record[key]
  }
  return out
}

function layerPrefixOfId(id) {
  const text = String(id ?? '')
  const index = text.indexOf('_')
  return index >= 0 ? text.slice(0, index + 1) : 'x_'
}

/**
 * Deterministic id for a historical variant: same layer prefix as the base
 * mapped record, derived from the base id + the semantic projection. The same
 * v2 state therefore always maps onto the same variant id (idempotent reimport).
 */
export function legacyVariantId(baseId, projection) {
  return `${layerPrefixOfId(baseId)}var_${sha256(stableStringify({ v: 1, baseId, projection })).slice(0, 24)}`
}

/**
 * Compute the records a reimport must append. Original content-derived ids are
 * never changed or removed. When a mapped record's original id already exists
 * but its semantic projection differs (title/category/files/updatedAt/...),
 * append a deterministic variant record with the same legacyId instead of
 * silently dropping the change.
 */
function diffMappedAdditions(store, mapped) {
  const additions = { details: [], keys: [], experiences: [], capabilities: [] }
  for (const collection of ['details', 'keys', 'experiences', 'capabilities']) {
    const existing = new Map((store?.[collection] ?? []).map((record) => [record.id, record]))
    const planned = new Set()
    for (const record of mapped?.[collection] ?? []) {
      const base = existing.get(record.id)
      const projection = semanticProjection(record)
      if (base === undefined) {
        if (!planned.has(record.id)) {
          planned.add(record.id)
          additions[collection].push(clone(record))
        }
        continue
      }
      if (deepEqual(semanticProjection(base), projection)) continue
      const variantId = legacyVariantId(record.id, projection)
      if (existing.has(variantId) || planned.has(variantId)) continue
      planned.add(variantId)
      const variant = clone(record)
      variant.id = variantId
      variant.legacyVariant = true
      variant.legacyBaseId = record.id
      additions[collection].push(variant)
    }
  }
  // Profile keys are the only L2 objects produced by the v2 mapper and they are
  // active immediately. When a profile point's text/order changes, its mapped
  // key gets a new id; the old active key (same legacyId) must not stay active
  // alongside the new one. Supersede it with a link to the new key (or archive
  // it when the point disappeared). L2 is mutable; L1 originals stay untouched.
  const keyUpdates = []
  const existingKeys = new Map((store?.keys ?? []).map((key) => [key.id, key]))
  const desiredByLegacy = new Map()
  for (const record of mapped?.keys ?? []) {
    if (typeof record?.legacyId !== 'string' || record.legacyId.length === 0) continue
    const base = existingKeys.get(record.id)
    let targetId = record.id
    if (base !== undefined && !deepEqual(semanticProjection(base), semanticProjection(record))) {
      targetId = legacyVariantId(record.id, semanticProjection(record))
    }
    desiredByLegacy.set(record.legacyId, targetId)
  }
  for (const key of store?.keys ?? []) {
    if (key?.kind !== 'profile' || key?.status !== 'active') continue
    if (typeof key.legacyId !== 'string' || key.legacyId.length === 0) continue
    const desiredId = desiredByLegacy.get(key.legacyId)
    if (desiredId === undefined) {
      keyUpdates.push({ id: key.id, fields: { status: 'archived' } })
    } else if (desiredId !== key.id) {
      keyUpdates.push({ id: key.id, fields: { status: 'superseded', supersededBy: desiredId } })
    }
  }
  return { additions, keyUpdates }
}

function additionsCount(additions) {
  return {
    details: additions.details.length,
    keys: additions.keys.length,
    experiences: additions.experiences.length,
    capabilities: additions.capabilities.length,
  }
}

/**
 * Full reconciliation check: every legacy record that the mapper keeps has its
 * expected v3 object. Expected counts are derived from the mapper itself, so
 * private-only/empty legacy entries (which the mapper skips on purpose) no
 * longer false-fail. Extra historical originals and `legacyVariant` records
 * are allowed; migration must still never invent L3/L4 objects, and profile
 * keys must keep their migration markers and evidence links.
 *
 * `v2Counts(v2)` stays the raw source count helper used by the UI.
 *
 * @returns {{ok: boolean, expected: object, actual: object, missing: string[], errors: string[]}}
 */
export function reconcileV2Migration(v2, store, { allowedExperiences = 0, allowedCapabilities = 0 } = {}) {
  const mapped = mapV2ToV3(v2, { now: 0, revision: 1 })
  const raw = v2Counts(v2)
  const expected = {
    ...raw,
    expectedDetails: mapped.details.length,
    expectedKeys: mapped.keys.length,
    expectedExperiences: mapped.experiences.length,
    expectedCapabilities: mapped.capabilities.length,
  }
  const actual = {
    details: store?.details?.length ?? 0,
    keys: store?.keys?.length ?? 0,
    experiences: store?.experiences?.length ?? 0,
    capabilities: store?.capabilities?.length ?? 0,
  }
  const errors = []
  const missing = []
  const mappedByCollection = {
    details: mapped.details,
    keys: mapped.keys,
    experiences: mapped.experiences,
    capabilities: mapped.capabilities,
  }
  for (const [collection, expectedRecords] of Object.entries(mappedByCollection)) {
    const presentIds = new Set((store?.[collection] ?? []).map((record) => record.id))
    const singular = collection.endsWith('ies') ? `${collection.slice(0, -3)}y` : collection.slice(0, -1)
    for (const record of expectedRecords) {
      if (!presentIds.has(record.id)) missing.push(`${singular}:${record.legacyId ?? record.id}`)
    }
  }
  // Migration itself never creates L3/L4. Reimport into a live store may
  // legitimately already contain dream-created upper layers, so the caller can
  // pass how many predate the reimport; anything beyond that is invented.
  if (actual.experiences > allowedExperiences || actual.capabilities > allowedCapabilities) {
    errors.push('migration must not invent L3/L4 objects')
  }
  const detailIds = new Set((store?.details ?? []).map((detail) => detail.id))
  for (const key of store?.keys ?? []) {
    if (key.kind !== 'profile') continue
    if (key.legacyVariant === true) {
      if (typeof key.legacyId !== 'string' || key.legacyId.length === 0) errors.push(`variant key ${key.id} missing legacyId`)
      continue
    }
    const looksMigrated = key.generatedBy?.kind === 'migration' || key.legacyComposite === true || key.migrationAccepted === true || typeof key.legacyId === 'string'
    if (!looksMigrated) continue
    if (!key.legacyComposite) errors.push(`profile key ${key.id} missing legacyComposite`)
    if (!key.migrationAccepted) errors.push(`profile key ${key.id} missing migrationAccepted`)
    if (!(key.derivedFrom ?? []).every((id) => detailIds.has(id))) errors.push(`profile key ${key.id} has dangling derivedFrom`)
  }
  for (const detail of store?.details ?? []) {
    const looksMigrated = detail.generatedBy?.kind === 'migration' || detail.legacySummary === true || detail.legacyProfile === true || detail.legacyVariant === true || typeof detail.legacyId === 'string'
    if (!looksMigrated) continue
    if (detail.legacyVariant === true) {
      if (typeof detail.legacyId !== 'string' || detail.legacyId.length === 0) errors.push(`variant detail ${detail.id} missing legacyId`)
      if (typeof detail.legacyBaseId === 'string') {
        if (!detailIds.has(detail.legacyBaseId)) errors.push(`variant detail ${detail.id} has missing base ${detail.legacyBaseId}`)
        else if (legacyVariantId(detail.legacyBaseId, semanticProjection(detail)) !== detail.id) {
          errors.push(`variant detail ${detail.id} id is not deterministic for its base/projection`)
        }
      }
      continue
    }
    if (detail.legacyProfile === true && detail.legacySourceFamily !== 'legacy-profile') {
      errors.push(`profile detail ${detail.id} not in legacy-profile family`)
    }
    if (detail.legacyProfile !== true && detail.legacySummary !== true && detail.kind !== 'correction') {
      errors.push(`detail ${detail.id} has no legacy marker`)
    }
  }
  return { ok: errors.length === 0 && missing.length === 0, expected, actual, missing, errors }
}

// ---------------------------------------------------------------------------
// backup of v2 files (before migration)
// ---------------------------------------------------------------------------

function backupStamp(now) {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
}

async function writeV2Backup({ root, memoryDir, v2, fingerprint, now }) {
  const base = join(backupDirOf(root), `v2-${backupStamp(now)}`)
  let dir = base
  let suffix = 2
  while (existsSync(dir)) {
    dir = `${base}-${suffix}`
    suffix += 1
  }
  await mkdir(dir, { recursive: true })
  const copied = []
  const fileHashes = {}
  for (const file of v2.files ?? []) {
    const target = join(dir, file.relativePath)
    await mkdir(dirname(target), { recursive: true })
    // Write the exact bytes captured by readV2Store (never re-copy the live
    // file). If a hand-built snapshot has no raw bytes, fall back to reading
    // once and hash exactly what was written so backup.json still matches the
    // backup files' real SHA-256.
    let bytes
    if (v2.rawFiles !== null && typeof v2.rawFiles === 'object' && typeof v2.rawFiles[file.relativePath] === 'string') {
      bytes = Buffer.from(v2.rawFiles[file.relativePath], 'utf8')
    } else {
      bytes = await readFile(file.path)
    }
    // Never copy raw <private> spans into a v3 backup. Marker detection and
    // scrubbing are case-insensitive (`<PRIVATE>`, `<Private ...>` included):
    // a case-sensitive pre-check let mixed-case spans pass through untouched.
    // Files without markers stay byte-identical (rollback fidelity); files
    // carrying private spans are rewritten with those spans removed and the
    // hash matches written bytes.
    if (/<private/i.test(bytes.toString('utf8'))) {
      try {
        const parsed = JSON.parse(bytes.toString('utf8'))
        const cleaned = scrubValue(parsed)
        if (findPrivateMarkers(cleaned).length === 0) {
          bytes = Buffer.from(JSON.stringify(cleaned, null, 2) + '\n', 'utf8')
        } else {
          bytes = Buffer.from(stripPrivateSpans(bytes.toString('utf8')).text, 'utf8')
        }
      } catch {
        bytes = Buffer.from(stripPrivateSpans(bytes.toString('utf8')).text, 'utf8')
      }
    }
    await writeFile(target, bytes)
    fileHashes[file.relativePath] = createHash('sha256').update(bytes).digest('hex')
    copied.push(file.relativePath)
  }
  const meta = {
    schemaVersion: 3,
    kind: 'v2-backup',
    label: 'v2',
    createdAt: nowIso(now),
    revision: 0,
    generation: 0,
    sourceMemoryDir: memoryDir,
    fingerprint,
    files: copied,
    fileHashes,
    counts: v2Counts(v2),
  }
  await writeFile(join(dir, 'backup.json'), JSON.stringify(meta, null, 2) + '\n')
  return { dir, copied, meta }
}

// ---------------------------------------------------------------------------
// migrate
// ---------------------------------------------------------------------------

function isEmptyStore(store) {
  for (const key of ['details', 'keys', 'experiences', 'capabilities', 'suppressions']) {
    if (Array.isArray(store?.[key]) && store[key].length > 0) return false
  }
  return true
}

function countsOfStore(store) {
  return {
    details: store.details.length,
    keys: store.keys.length,
    experiences: store.experiences.length,
    capabilities: store.capabilities.length,
    suppressions: store.suppressions.length,
  }
}

function migrationMetaFor({ memoryDir, fingerprint, v2, now, revision, backupDir, counts }) {
  return {
    schemaVersion: 1,
    source: 'v2',
    memoryDir,
    fingerprint,
    fileHashes: fileHashMapOf(v2) ?? {},
    counts,
    revision,
    backupDir,
    migratedAt: now,
    createdAt: nowIso(now),
  }
}

// ---------------------------------------------------------------------------
// migration metadata recovery (manifest extra.migration is the backup copy)
// ---------------------------------------------------------------------------

function plainFileHashes(value) {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return null
  const out = {}
  for (const key of Object.keys(value)) {
    if (typeof value[key] !== 'string') return null
    out[key] = value[key]
  }
  return out
}

function migrationExtraOfManifest(manifest) {
  // writeStagingGeneration spreads `extra` into the manifest top level; accept
  // both shapes so older/alternate manifests remain readable.
  const migration = manifest?.migration ?? manifest?.extra?.migration
  if (migration === null || migration === undefined || typeof migration !== 'object' || Array.isArray(migration)) return null
  if (typeof migration.fingerprint !== 'string' || migration.fingerprint.length === 0) return null
  return migration
}

function reconstructMigrationMeta({ current, migration, memoryDir, now }) {
  const migratedAt = migration.migratedAt !== undefined && migration.migratedAt !== null && Number.isFinite(Number(migration.migratedAt))
    ? Number(migration.migratedAt)
    : now
  return {
    schemaVersion: 1,
    source: 'v2',
    memoryDir: typeof migration.memoryDir === 'string' ? migration.memoryDir : memoryDir,
    fingerprint: migration.fingerprint,
    fileHashes: plainFileHashes(migration.fileHashes),
    counts: migration.counts !== undefined && migration.counts !== null ? migration.counts : countsOfStore(current.store),
    revision: current.revision,
    backupDir: typeof migration.backupDir === 'string' ? migration.backupDir : null,
    migratedAt,
    createdAt: nowIso(migratedAt),
    recoveredFromManifest: true,
    recoveredAt: now,
  }
}

/**
 * Find the newest generation whose manifest carries `extra.migration` (the
 * current manifest is preferred). Used only when the coordination meta copy is
 * missing (crash simulation / manual deletion): the commit-time manifest copy
 * lets migrate/reimport repair the fingerprint instead of refusing with
 * `v3-already-initialized`.
 */
async function findMigrationManifestInfo(repo, current) {
  const currentMigration = migrationExtraOfManifest(current?.manifest)
  if (currentMigration !== null) return currentMigration
  let revisions = []
  try { revisions = await repo.listRevisions() } catch { revisions = [] }
  for (const revision of [...revisions].sort((a, b) => b - a)) {
    if (Number(revision) === Number(current.revision)) continue
    try {
      const loaded = await readGeneration(repo.root, revision)
      const migration = migrationExtraOfManifest(loaded.manifest)
      if (migration !== null) return migration
    } catch { /* try older generations */ }
  }
  return null
}

async function runTestHook(hooks, name, payload) {
  if (hooks === null || hooks === undefined || typeof hooks !== 'object') return
  const fn = hooks[name]
  if (typeof fn === 'function') await fn(payload)
}

async function v2ChangedSinceSnapshot(memoryDir, fingerprint) {
  try {
    const fresh = await readV2Store(memoryDir)
    const currentFingerprint = v2Fingerprint(fresh)
    if (currentFingerprint === fingerprint) return null
    return { currentFingerprint }
  } catch (error) {
    return { currentFingerprint: null, error: error instanceof Error ? error.message : String(error) }
  }
}

function v2ChangedResult({ revision, fingerprint, currentFingerprint, backupDir, error }) {
  return {
    ok: false,
    migrated: false,
    code: 'v2-changed-during-migration',
    error: error ?? 'v2 store changed on disk while the migration was preparing its backup; nothing was committed, retry the migration',
    revision,
    fingerprint,
    currentFingerprint: currentFingerprint ?? null,
    backupDir: backupDir ?? null,
    dirty: true,
  }
}

async function reimportInto(repo, mapped, { v2, fingerprint, memoryDir, meta, now, testHooks }) {
  // Backup the changed v2 state before writing anything.
  const backup = await writeV2Backup({ root: repo.root, memoryDir, v2, fingerprint, now })
  await runTestHook(testHooks, 'afterBackup', { backup, memoryDir, fingerprint, v2 })
  const current = await repo.readCurrent()

  // Re-read v2 after the backup and before any commit/meta write. If an old v2
  // process wrote while we were mapping/backing up, abort: current revision and
  // migration meta stay untouched and the backup (from the snapshot bytes) is
  // still internally hash-consistent.
  const changed = await v2ChangedSinceSnapshot(memoryDir, fingerprint)
  if (changed !== null) {
    return v2ChangedResult({
      revision: current.revision,
      fingerprint,
      currentFingerprint: changed.currentFingerprint,
      backupDir: backup.dir,
      error: changed.error,
    })
  }

  const { additions, keyUpdates } = diffMappedAdditions(current.store, mapped)
  const addedCounts = additionsCount(additions)
  const hasAdditions = addedCounts.details + addedCounts.keys + addedCounts.experiences + addedCounts.capabilities > 0
  const hasChanges = hasAdditions || keyUpdates.length > 0
  const fileHashes = fileHashMapOf(v2) ?? {}

  // Pre-commit reconciliation of the exact prospective store: changes may only
  // be represented (originals + variants) before dirty can be cleared.
  const prospective = clone(current.store)
  for (const key of ['details', 'keys', 'experiences', 'capabilities']) {
    for (const record of additions[key]) prospective[key].push(clone(record))
  }
  for (const update of keyUpdates) {
    const target = (prospective.keys ?? []).find((key) => key.id === update.id)
    if (target !== undefined) Object.assign(target, update.fields)
  }
  const upperAllowance = {
    allowedExperiences: current.store.experiences?.length ?? 0,
    allowedCapabilities: current.store.capabilities?.length ?? 0,
  }
  const preReconcile = reconcileV2Migration(v2, prospective, upperAllowance)
  if (!preReconcile.ok) {
    return {
      ok: false,
      migrated: false,
      reimported: false,
      code: 'migration-reconcile-failed',
      error: `reimported v3 store failed reconciliation: ${preReconcile.errors.join('; ') || preReconcile.missing.join(', ')}`,
      revision: current.revision,
      added: addedCounts,
      counts: countsOfStore(current.store),
      backupDir: backup.dir,
      fingerprint,
      dirty: true,
      reconcile: preReconcile,
    }
  }

  if (!hasChanges) {
    // Nothing in the mapped store differs (e.g. v2 only changed formatting or
    // fields that do not map to v3): CAS-checked metadata-only update, no new
    // revision. Safe because the mapped store already represents v2 fully.
    const updated = {
      ...meta,
      fingerprint,
      fileHashes,
      counts: countsOfStore(current.store),
      revision: current.revision,
      backupDir: backup.dir,
      lastCheckedAt: now,
    }
    if (typeof updated.createdAt !== 'string') updated.createdAt = nowIso(now)
    await repo.setCoordinationMeta({ [V2_META_KEY]: updated, [V2_FINGERPRINT_KEY]: fingerprint }, { baseRevision: current.revision })
    return {
      ok: true,
      migrated: false,
      reimported: false,
      revision: current.revision,
      added: addedCounts,
      counts: countsOfStore(current.store),
      backupDir: backup.dir,
      fingerprint,
      dirty: false,
      reconcile: preReconcile,
    }
  }

  // Deterministic base ids + deterministic variant ids; L1 originals are
  // append-only (variants are new records, never edits of existing ones).
  const nextRevision = current.revision + 1
  const counts = countsOfStore(prospective)
  const updatedMeta = {
    ...meta,
    fingerprint,
    fileHashes,
    counts,
    revision: nextRevision,
    backupDir: backup.dir,
    lastReimportAt: now,
  }
  if (typeof updatedMeta.createdAt !== 'string') updatedMeta.createdAt = nowIso(now)
  const migrationExtra = {
    source: 'v2',
    fingerprint,
    memoryDir,
    backupDir: backup.dir,
    counts,
    fileHashes,
    migratedAt: meta.migratedAt ?? now,
    reimport: true,
    added: addedCounts,
  }
  const result = await repo.commit((draft) => {
    for (const key of ['details', 'keys', 'experiences', 'capabilities']) {
      for (const record of additions[key]) draft[key].push(clone(record))
    }
    for (const update of keyUpdates) {
      const target = (draft.keys ?? []).find((key) => key.id === update.id)
      if (target !== undefined) Object.assign(target, update.fields)
    }
  }, {
    baseRevision: current.revision,
    reason: 'migration:v2-reimport',
    createdBy: 'migration',
    now,
    extra: { migration: migrationExtra },
    coordinationMeta: { [V2_META_KEY]: updatedMeta, [V2_FINGERPRINT_KEY]: fingerprint },
  })

  const postReconcile = reconcileV2Migration(v2, result.store, upperAllowance)
  if (!postReconcile.ok) {
    return {
      ok: false,
      migrated: true,
      reimported: true,
      revision: result.revision,
      code: 'migration-reconcile-failed',
      error: `reimported v3 store failed reconciliation: ${postReconcile.errors.join('; ') || postReconcile.missing.join(', ')}`,
      added: addedCounts,
      updatedKeys: keyUpdates.length,
      counts: countsOfStore(result.store),
      backupDir: backup.dir,
      fingerprint,
      dirty: false,
      reconcile: postReconcile,
    }
  }

  return {
    ok: true,
    migrated: true,
    reimported: true,
    revision: result.revision,
    added: addedCounts,
    updatedKeys: keyUpdates.length,
    counts,
    backupDir: backup.dir,
    fingerprint,
    dirty: false,
    reconcile: postReconcile,
  }
}

/**
 * Migrate the v2 store into a fresh v3 root.
 *
 * - idempotent: existing v3 current + matching fingerprint -> `{ok:true,
 *   migrated:false, reason:'already-migrated'}`
 * - existing v3 current + changed v2 files -> `{ok:true, migrated:false,
 *   dirty:true, reason:'v2-dirty-after-cutover', changedFiles}`; use
 *   `reimport:true` (after user confirmation) to append the new records
 * - backup of every v2 file under `<root>/backups/v2-<timestamp>/` happens
 *   before the initial commit
 * - the initial generation is committed from an empty base (`baseRevision: 0`)
 *   and is fully validated; any failure leaves current untouched
 *
 * @param {{memoryDir?: string, root?: string, config?: object, now?: number, reimport?: boolean, __testHooks?: {afterSnapshot?: Function, afterBackup?: Function}}} options
 */
export async function migrateV2Store({ memoryDir, root, config, now = Date.now(), reimport = false, __testHooks = null } = {}) {
  let repo = null
  let committedRevision = null
  let paths
  try {
    paths = resolveV2Paths({ memoryDir, root, config })
    const actualMemoryDir = paths.memoryDir
    const actualRoot = paths.root
    if (!isV2StorePresent(actualMemoryDir)) {
      return { ok: true, migrated: false, reason: 'no-v2-store', revision: 0, counts: null, backupDir: null }
    }

    const v2 = await readV2Store(actualMemoryDir)
    const fingerprint = v2Fingerprint(v2)
    await runTestHook(__testHooks, 'afterSnapshot', { memoryDir: actualMemoryDir, fingerprint, v2 })
    let mapped = mapV2ToV3(v2, { now, revision: 1 })
    const mappingValidation = validateStore(mapped, { config: paths.cfg })
    if (!mappingValidation.ok) {
      return {
        ok: false,
        migrated: false,
        code: 'migration-invalid',
        error: `mapped v3 store failed validation: ${mappingValidation.errors.map((item) => item.code).join(', ')}`,
        errors: mappingValidation.errors,
        revision: 0,
      }
    }
    const mappedReconcile = reconcileV2Migration(v2, mapped)
    if (!mappedReconcile.ok) {
      return {
        ok: false,
        migrated: false,
        code: 'migration-reconcile-failed',
        error: `mapped v3 store failed reconciliation: ${mappedReconcile.errors.join('; ') || mappedReconcile.missing.join(', ')}`,
        revision: 0,
        reconcile: mappedReconcile,
      }
    }

    repo = await openRepository({ root: actualRoot, config: paths.cfg, now: () => now })
    const current = await repo.readCurrent()
    let meta = repo.coordination.getMeta(V2_META_KEY, null)
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta) || typeof meta.fingerprint !== 'string') meta = null
    let metaRepaired = false
    if (meta === null) {
      // Crash-window repair: generation commit and meta are atomic, but a
      // legacy/broken store may lack the meta copy. The manifest copy written
      // inside the same commit is authoritative for reconstruction.
      const manifestMigration = await findMigrationManifestInfo(repo, current)
      if (manifestMigration !== null) {
        meta = reconstructMigrationMeta({ current, migration: manifestMigration, memoryDir: actualMemoryDir, now })
        await repo.setCoordinationMeta({ [V2_META_KEY]: meta, [V2_FINGERPRINT_KEY]: meta.fingerprint }, { baseRevision: current.revision })
        metaRepaired = true
      } else {
        const legacyFingerprint = repo.coordination.getMeta(V2_FINGERPRINT_KEY, null)
        if (typeof legacyFingerprint === 'string' && legacyFingerprint.length > 0) {
          meta = {
            schemaVersion: 1,
            source: 'v2',
            memoryDir: actualMemoryDir,
            fingerprint: legacyFingerprint,
            // No historical hashes available: report every current file as
            // changed whenever the fingerprint differs (safe fallback).
            fileHashes: null,
            counts: countsOfStore(current.store),
            revision: current.revision,
            backupDir: null,
            migratedAt: now,
            createdAt: nowIso(now),
            recoveredFromLegacyFingerprint: true,
            recoveredAt: now,
          }
          await repo.setCoordinationMeta({ [V2_META_KEY]: meta, [V2_FINGERPRINT_KEY]: legacyFingerprint }, { baseRevision: current.revision })
          metaRepaired = true
        }
      }
    }

    // Keep source.at fallbacks stable across reimports: mapping for diffing uses
    // the original migration timestamp, so records with no explicit v2 timestamp
    // do not produce a spurious variant merely because `now` advanced.
    if (meta !== null && meta.migratedAt !== undefined && meta.migratedAt !== null && Number.isFinite(Number(meta.migratedAt)) && Number(meta.migratedAt) !== now) {
      mapped = mapV2ToV3(v2, { now: Number(meta.migratedAt), revision: 1 })
    }

    // ---- existing v3 store: idempotency / dirty detection -------------------
    if (!isEmptyStore(current.store) || current.revision > 0 || meta !== null) {
      if (meta !== null && meta.fingerprint === fingerprint) {
        return {
          ok: true,
          migrated: false,
          reimported: false,
          reason: 'already-migrated',
          revision: current.revision,
          counts: countsOfStore(current.store),
          added: { details: 0, keys: 0, experiences: 0, capabilities: 0 },
          backupDir: meta.backupDir ?? null,
          fingerprint,
          dirty: false,
          ...(metaRepaired ? { metaRepaired: true } : {}),
        }
      }
      if (meta !== null) {
        const changedFiles = changedFilesBetween(meta, v2)
        if (!reimport) {
          return {
            ok: true,
            migrated: false,
            reason: 'v2-dirty-after-cutover',
            dirty: true,
            revision: current.revision,
            currentFingerprint: fingerprint,
            recordedFingerprint: meta.fingerprint ?? null,
            changedFiles,
            backupDir: meta.backupDir ?? null,
            ...(metaRepaired ? { metaRepaired: true } : {}),
          }
        }
        const reimported = await reimportInto(repo, mapped, { v2, fingerprint, memoryDir: actualMemoryDir, meta, now, testHooks: __testHooks })
        return metaRepaired ? { ...reimported, metaRepaired: true } : reimported
      }
      // A non-empty (or already committed) v3 store that was not produced by
      // this migrator must never be overwritten by a migration (fresh v3 data
      // would be lost) — reimport only applies to a recorded migration.
      return {
        ok: false,
        migrated: false,
        code: 'v3-already-initialized',
        error: `v3 root already has revision ${current.revision} with ${current.store.details.length + current.store.keys.length} objects; refusing to overwrite it with a v2 migration`,
        revision: current.revision,
      }
    }

    // ---- initial migration --------------------------------------------------
    const backup = await writeV2Backup({ root: actualRoot, memoryDir: actualMemoryDir, v2, fingerprint, now })
    await runTestHook(__testHooks, 'afterBackup', { backup, memoryDir: actualMemoryDir, fingerprint, v2 })
    const changed = await v2ChangedSinceSnapshot(actualMemoryDir, fingerprint)
    if (changed !== null) {
      return v2ChangedResult({
        revision: current.revision,
        fingerprint,
        currentFingerprint: changed.currentFingerprint,
        backupDir: backup.dir,
        error: changed.error,
      })
    }
    const mappedCounts = countsOfStore(mapped)
    const sourceCounts = v2Counts(v2)
    const counts = { ...mappedCounts, ...sourceCounts }
    const fileHashes = fileHashMapOf(v2) ?? {}
    // An entirely private-only/empty v2 maps to an empty store. Repository
    // commit treats an unchanged store as a metadata-only no-op (no revision),
    // so the meta revision must match the revision the commit will actually have.
    const willCreateRevision = !isEmptyStore(mapped)
    const expectedRevision = willCreateRevision ? current.revision + 1 : current.revision
    const metaValue = migrationMetaFor({
      memoryDir: actualMemoryDir,
      fingerprint,
      v2,
      now,
      revision: expectedRevision,
      backupDir: backup.dir,
      counts,
    })
    const commit = await repo.commit((draft) => {
      for (const key of ['details', 'keys', 'experiences', 'capabilities', 'suppressions']) {
        draft[key] = clone(mapped[key] ?? [])
      }
    }, {
      baseRevision: 0,
      reason: 'migration:v2',
      createdBy: 'migration',
      now,
      extra: {
        migration: {
          source: 'v2',
          fingerprint,
          memoryDir: actualMemoryDir,
          backupDir: backup.dir,
          counts,
          fileHashes,
          migratedAt: now,
        },
      },
      coordinationMeta: { [V2_META_KEY]: metaValue, [V2_FINGERPRINT_KEY]: fingerprint },
    })
    committedRevision = commit.revision

    const verification = validateStore(commit.store, { config: paths.cfg })
    if (!verification.ok) {
      // Should be unreachable: repository.commit validates before publishing.
      return {
        ok: false,
        migrated: true,
        revision: commit.revision,
        code: 'post-commit-invalid',
        errors: verification.errors,
        counts,
        backupDir: backup.dir,
        fingerprint,
      }
    }
    const postReconcile = reconcileV2Migration(v2, commit.store)
    if (!postReconcile.ok) {
      return {
        ok: false,
        migrated: true,
        revision: commit.revision,
        code: 'migration-reconcile-failed',
        error: `migrated v3 store failed reconciliation: ${postReconcile.errors.join('; ') || postReconcile.missing.join(', ')}`,
        reconcile: postReconcile,
        counts,
        backupDir: backup.dir,
        fingerprint,
      }
    }

    return {
      ok: true,
      migrated: true,
      revision: commit.revision,
      counts,
      backupDir: backup.dir,
      files: backup.copied,
      fingerprint,
      dirty: false,
      reconcile: postReconcile,
    }
  } catch (error) {
    return {
      ok: false,
      migrated: committedRevision !== null,
      code: error?.code ?? 'migration-failed',
      error: error instanceof Error ? error.message : String(error),
      ...(Array.isArray(error?.errors) ? { errors: error.errors } : {}),
      ...(committedRevision !== null ? { revision: committedRevision } : {}),
    }
  } finally {
    if (repo !== null) {
      try { repo.close() } catch { /* best effort */ }
    }
  }
}

// ---------------------------------------------------------------------------
// dirty-after-cutover detection (read-only; opens the db only if it exists)
// ---------------------------------------------------------------------------

/**
 * Compare the current v2 files against the fingerprint recorded at migration.
 * Read-only; never creates a v3 root or coordination database.
 *
 * @returns {Promise<{dirty: boolean, currentFingerprint: string|null, recordedFingerprint: string|null, changedFiles: string[], migrated?: boolean, revision?: number|null}>}
 */
export async function checkV2Dirty({ memoryDir, root, config, now = Date.now() } = {}) {
  const paths = resolveV2Paths({ memoryDir, root, config })
  const actualMemoryDir = paths.memoryDir
  const actualRoot = paths.root
  const present = isV2StorePresent(actualMemoryDir)

  let meta = null
  let legacyFingerprint = null
  let manifestMigration = null
  let currentRevision = null
  const dbPath = join(actualRoot, 'coordination.db')
  if (existsSync(dbPath)) {
    // Strictly read-only: no schema creation, no journal-mode switch, no
    // write pragmas. This check runs on UI/doctor paths and must never mutate
    // or create the v3 root/database.
    const coordination = new Coordination(dbPath, { now: () => now, readOnly: true })
    try {
      coordination.open()
      const rawMeta = coordination.getMeta(V2_META_KEY, null)
      if (rawMeta !== null && typeof rawMeta === 'object' && !Array.isArray(rawMeta) && typeof rawMeta.fingerprint === 'string') {
        meta = rawMeta
      }
      const rawLegacy = coordination.getMeta(V2_FINGERPRINT_KEY, null)
      if (typeof rawLegacy === 'string' && rawLegacy.length > 0) legacyFingerprint = rawLegacy
      const current = coordination.getCurrent()
      currentRevision = current.revision
      if (Number(current.revision) > 0 && current.generation !== null && current.generation !== undefined) {
        try {
          const loaded = await readGeneration(actualRoot, current.generation)
          manifestMigration = migrationExtraOfManifest(loaded.manifest)
        } catch { manifestMigration = null }
      }
    } catch {
      meta = null
      manifestMigration = null
      currentRevision = null
    } finally {
      try { coordination.close() } catch { /* best effort */ }
    }
  }

  // Repair path (read-only): if the meta copy is missing, fall back to the
  // manifest copy written in the same transaction as the migration commit.
  // Never persists here — `migrateV2Store` does the actual repair.
  if (meta === null) {
    if (manifestMigration !== null) {
      meta = {
        fingerprint: manifestMigration.fingerprint,
        fileHashes: plainFileHashes(manifestMigration.fileHashes),
        backupDir: typeof manifestMigration.backupDir === 'string' ? manifestMigration.backupDir : null,
        migratedAt: manifestMigration.migratedAt ?? null,
        recoveredFromManifest: true,
      }
    } else if (legacyFingerprint !== null) {
      meta = { fingerprint: legacyFingerprint, fileHashes: null }
    }
  } else if (manifestMigration !== null && manifestMigration.fingerprint === meta.fingerprint) {
    const manifestHashes = plainFileHashes(manifestMigration.fileHashes)
    const metaHashesUsable = meta.fileHashes !== null && meta.fileHashes !== undefined && typeof meta.fileHashes === 'object' && !Array.isArray(meta.fileHashes)
    if (!metaHashesUsable && manifestHashes !== null) meta = { ...meta, fileHashes: manifestHashes }
  }

  if (!present) {
    return {
      dirty: false,
      currentFingerprint: null,
      recordedFingerprint: meta?.fingerprint ?? null,
      changedFiles: [],
      migrated: meta !== null,
      revision: currentRevision,
    }
  }

  let v2
  try {
    v2 = await readV2Store(actualMemoryDir)
  } catch (error) {
    // A corrupt/partially written v2 file after cutover is by definition dirty.
    return {
      dirty: meta !== null,
      currentFingerprint: null,
      recordedFingerprint: meta?.fingerprint ?? null,
      changedFiles: ['<unreadable>'],
      migrated: meta !== null,
      revision: currentRevision,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  const currentFingerprint = v2Fingerprint(v2)
  if (meta === null || typeof meta !== 'object' || typeof meta.fingerprint !== 'string') {
    return {
      dirty: false,
      currentFingerprint,
      recordedFingerprint: null,
      changedFiles: [],
      migrated: false,
      revision: currentRevision,
    }
  }
  if (meta.fingerprint === currentFingerprint) {
    return {
      dirty: false,
      currentFingerprint,
      recordedFingerprint: meta.fingerprint,
      changedFiles: [],
      migrated: true,
      revision: currentRevision,
    }
  }
  return {
    dirty: true,
    currentFingerprint,
    recordedFingerprint: meta.fingerprint,
    changedFiles: changedFilesBetween(meta, v2),
    migrated: true,
    revision: currentRevision,
  }
}

export { COLLECTIONS as V2_MIGRATION_COLLECTIONS }
