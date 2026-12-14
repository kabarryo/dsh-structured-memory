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
 */

import { existsSync, readdirSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { ensureConfig } from '../config.js'
import { sha256Hex, stripPrivateSpans } from '../schema/privacy.js'
import { PROFILE_SECTIONS, DETAIL_KINDS, makeDetail, makeKey } from '../schema/layers.js'
import { emptyStore, validateStore } from '../schema/invariants.js'
import { backupDirOf } from './generations.js'
import { Coordination } from './coordination.js'
import { openRepository } from './repository.js'
import { clone, nowIso, sha256, stableStringify } from '../util.js'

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

async function readV2File(dir, relativePath, kind, files) {
  const path = join(dir, relativePath)
  if (!existsSync(path)) return null
  const raw = await readFile(path, 'utf8')
  const stat = { path, relativePath: relativePath.split('\\').join('/'), kind, sha256: sha256Hex(raw), bytes: Buffer.byteLength(raw, 'utf8') }
  files.push(stat)
  return raw
}

/**
 * Read the whole v2 store. Never writes anything. Throws `v2-unreadable` /
 * `v2-invalid` (with `.code`) on malformed JSON / shape so the caller can abort
 * before current moves.
 *
 * @returns {Promise<{profile: object|null, global: object[], sessions: object[], corrections: object[], files: {path:string,relativePath:string,kind:string,sha256:string,bytes:number}[]}>}
 */
export async function readV2Store(memoryDir) {
  if (typeof memoryDir !== 'string' || memoryDir.length === 0) throw v2Error('schema', 'readV2Store requires a memoryDir')
  const dir = resolve(memoryDir)
  const files = []
  if (!existsSync(dir)) {
    return { profile: null, global: [], sessions: [], corrections: [], files }
  }

  // profile.json
  let profile = null
  const profileRaw = await readV2File(dir, 'profile.json', 'profile', files)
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
  const globalRaw = await readV2File(dir, 'global.json', 'global', files)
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
    const raw = await readV2File(dir, relativePath, 'session', files)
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
  const correctionsRaw = await readV2File(dir, 'corrections-log.json', 'corrections', files)
  if (correctionsRaw !== null) {
    const parsed = parseJson(correctionsRaw, 'corrections-log.json')
    if (!Array.isArray(parsed)) throw v2Error('v2-invalid', 'v2 corrections-log.json must be an array')
    corrections = parsed
  }

  return { profile, global, sessions, corrections, files }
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
  return String(text ?? '').replace(/\s+/g, ' ').trim()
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
  const source = v2 !== null && typeof v2 === 'object' ? v2 : {}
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
      const category = typeof memory.category === 'string' ? memory.category.trim() : ''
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
    const category = typeof entry.category === 'string' ? entry.category.trim() : ''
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
    for (const sectionKey of [...known, ...extra]) {
      const mappedSection = PROFILE_SECTIONS.includes(sectionKey) ? sectionKey : 'personal'
      const points = sections[sectionKey]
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
    const trigger = typeof row.trigger === 'string' && row.trigger.length > 0 ? row.trigger : 'correction'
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

/**
 * Full reconciliation check: every legacy record has its expected v3 object,
 * every L2 profile key derives from its L1 detail, and evidence families are
 * unchanged (`legacy-profile` for all migrated profile points).
 *
 * @returns {{ok: boolean, expected: object, actual: object, missing: string[], errors: string[]}}
 */
export function reconcileV2Migration(v2, store) {
  const expected = v2Counts(v2)
  const actual = {
    details: store?.details?.length ?? 0,
    keys: store?.keys?.length ?? 0,
    experiences: store?.experiences?.length ?? 0,
    capabilities: store?.capabilities?.length ?? 0,
  }
  const errors = []
  const missing = []
  const detailIds = new Set((store?.details ?? []).map((detail) => detail.id))
  const legacyDetails = new Set((store?.details ?? []).map((detail) => detail.legacyId).filter((value) => typeof value === 'string'))
  for (const session of Array.isArray(v2?.sessions) ? v2.sessions : []) {
    for (const memory of Array.isArray(session?.memories) ? session.memories : []) {
      const legacyId = memory?.id !== undefined && memory?.id !== null ? String(memory.id) : null
      if (legacyId !== null && !legacyDetails.has(legacyId)) missing.push(`detail:${legacyId}`)
    }
  }
  for (const entry of Array.isArray(v2?.global) ? v2.global : []) {
    const legacyId = `global:${entry?.id ?? ''}`
    if (!legacyDetails.has(legacyId)) missing.push(`detail:${legacyId}`)
  }
  let profileIndex = 0
  for (const points of Object.values(v2?.profile?.sections ?? {})) {
    if (!Array.isArray(points)) continue
    for (const point of points) {
      const expectedText = stripPrivateSpans(String(point ?? '')).text
      if (expectedText.trim().length === 0) continue
      const key = (store?.keys ?? []).find((item) => item.kind === 'profile' && item.statement === expectedText)
      if (key === undefined) missing.push(`key:profile:${profileIndex}`)
      profileIndex += 1
    }
  }
  if (actual.details !== expected.expectedDetails) errors.push(`details ${actual.details} != expected ${expected.expectedDetails}`)
  if (actual.keys !== expected.expectedKeys) errors.push(`keys ${actual.keys} != expected ${expected.expectedKeys}`)
  if (actual.experiences !== 0 || actual.capabilities !== 0) errors.push('migration must not invent L3/L4 objects')
  for (const key of store?.keys ?? []) {
    if (key.kind !== 'profile') continue
    if (!key.legacyComposite) errors.push(`profile key ${key.id} missing legacyComposite`)
    if (!key.migrationAccepted) errors.push(`profile key ${key.id} missing migrationAccepted`)
    if (!(key.derivedFrom ?? []).every((id) => detailIds.has(id))) errors.push(`profile key ${key.id} has dangling derivedFrom`)
  }
  for (const detail of store?.details ?? []) {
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
  for (const file of v2.files ?? []) {
    const target = join(dir, file.relativePath)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(file.path, target)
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
    fileHashes: Object.fromEntries((v2.files ?? []).map((file) => [file.relativePath, file.sha256])),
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

async function reimportInto(repo, mapped, { v2, fingerprint, memoryDir, meta, now, cfg }) {
  // Backup the changed v2 state before writing anything.
  const backup = await writeV2Backup({ root: repo.root, memoryDir, v2, fingerprint, now })
  const current = await repo.readCurrent()
  const existing = new Set()
  for (const key of ['details', 'keys', 'experiences', 'capabilities']) {
    for (const record of current.store[key] ?? []) existing.add(record.id)
  }
  const additions = { details: [], keys: [], experiences: [], capabilities: [] }
  for (const key of ['details', 'keys', 'experiences', 'capabilities']) {
    for (const record of mapped[key] ?? []) {
      if (!existing.has(record.id)) additions[key].push(record)
    }
  }
  const addedCounts = {
    details: additions.details.length,
    keys: additions.keys.length,
    experiences: additions.experiences.length,
    capabilities: additions.capabilities.length,
  }
  if (addedCounts.details + addedCounts.keys + addedCounts.experiences + addedCounts.capabilities === 0) {
    const updated = { ...meta, fingerprint, fileHashes: fileHashMapOf(v2) ?? {}, lastCheckedAt: now, backupDir: backup.dir }
    repo.coordination.setMeta(V2_META_KEY, updated)
    repo.coordination.setMeta(V2_FINGERPRINT_KEY, fingerprint)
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
    }
  }
  // Deterministic ids mean an addition can only be new legacy content. The
  // commit validates the merged store; L1 records are append-only.
  const result = await repo.commit((draft) => {
    for (const key of ['details', 'keys', 'experiences', 'capabilities']) {
      for (const record of additions[key]) draft[key].push(clone(record))
    }
  }, {
    baseRevision: current.revision,
    reason: 'migration:v2-reimport',
    createdBy: 'migration',
    now,
    extra: { migration: { source: 'v2', fingerprint, reimport: true, added: addedCounts } },
  })
  const counts = countsOfStore(result.store)
  const updated = {
    ...meta,
    fingerprint,
    fileHashes: fileHashMapOf(v2) ?? {},
    counts,
    revision: result.revision,
    backupDir: backup.dir,
    lastReimportAt: now,
    createdAt: nowIso(now),
  }
  repo.coordination.setMeta(V2_META_KEY, updated)
  repo.coordination.setMeta(V2_FINGERPRINT_KEY, fingerprint)
  return {
    ok: true,
    migrated: true,
    reimported: true,
    revision: result.revision,
    added: addedCounts,
    counts,
    backupDir: backup.dir,
    fingerprint,
    dirty: false,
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
 * @param {{memoryDir?: string, root?: string, config?: object, now?: number, reimport?: boolean}} options
 */
export async function migrateV2Store({ memoryDir, root, config, now = Date.now(), reimport = false } = {}) {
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
    const mapped = mapV2ToV3(v2, { now, revision: 1 })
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

    repo = await openRepository({ root: actualRoot, config: paths.cfg, now: () => now })
    const current = await repo.readCurrent()
    const meta = repo.coordination.getMeta(V2_META_KEY, null)

    // ---- existing v3 store: idempotency / dirty detection -------------------
    if (!isEmptyStore(current.store) || current.revision > 0) {
      if (meta !== null && typeof meta === 'object' && meta.fingerprint === fingerprint) {
        return {
          ok: true,
          migrated: false,
          reason: 'already-migrated',
          revision: current.revision,
          counts: countsOfStore(current.store),
          backupDir: meta.backupDir ?? null,
          fingerprint,
          dirty: false,
        }
      }
      if (meta !== null && typeof meta === 'object') {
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
          }
        }
        return await reimportInto(repo, mapped, { v2, fingerprint, memoryDir: actualMemoryDir, meta, now, cfg: paths.cfg })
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
    const mappedCounts = countsOfStore(mapped)
    const sourceCounts = v2Counts(v2)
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
          counts: { ...mappedCounts, ...sourceCounts },
        },
      },
    })
    committedRevision = commit.revision
    const counts = { ...mappedCounts, ...sourceCounts }
    const metaValue = migrationMetaFor({
      memoryDir: actualMemoryDir,
      fingerprint,
      v2,
      now,
      revision: commit.revision,
      backupDir: backup.dir,
      counts,
    })
    repo.coordination.setMeta(V2_META_KEY, metaValue)
    repo.coordination.setMeta(V2_FINGERPRINT_KEY, fingerprint)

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

    return {
      ok: true,
      migrated: true,
      revision: commit.revision,
      counts,
      backupDir: backup.dir,
      files: backup.copied,
      fingerprint,
      dirty: false,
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
  let currentRevision = null
  const dbPath = join(actualRoot, 'coordination.db')
  if (existsSync(dbPath)) {
    const coordination = new Coordination(dbPath, { now: () => now })
    try {
      coordination.open()
      meta = coordination.getMeta(V2_META_KEY, null)
      if (meta === null || typeof meta !== 'object') {
        const legacyFingerprint = coordination.getMeta(V2_FINGERPRINT_KEY, null)
        meta = typeof legacyFingerprint === 'string' ? { fingerprint: legacyFingerprint } : null
      }
      currentRevision = coordination.getCurrent().revision
    } catch {
      meta = null
    } finally {
      try { coordination.close() } catch { /* best effort */ }
    }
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
