/**
 * Generation directories for the v3 store.
 *
 * A generation is an immutable snapshot of all four layers + suppressions:
 *
 *   generations/000042/
 *     manifest.json
 *     details.jsonl
 *     keys.json
 *     experiences.json
 *     capabilities.json
 *     suppressions.json
 *
 * Staging happens OUTSIDE any database transaction and in the same parent
 * directory as the final generation (so the publish is a same-filesystem
 * rename). Publishing is done inside the coordination transaction by the
 * repository; this module only knows files, checksums and quarantine.
 */

import {
  mkdir, readFile, writeFile, rename, rm, readdir, stat, copyFile, open,
} from 'node:fs/promises'
import {
  openSync, fsyncSync, closeSync, existsSync, renameSync, mkdirSync, rmSync, cpSync, readdirSync, statSync,
  readFileSync, writeFileSync, copyFileSync, chmodSync, mkdtempSync,
} from 'node:fs'
import { join, basename, dirname, resolve } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { stableStringify, padRevision, nowIso, sha256 } from '../util.js'
import { SCHEMA_VERSION, LAYERS, LAYER_META } from '../schema/layers.js'
import { emptyStore } from '../schema/invariants.js'
import { Coordination } from './coordination.js'

export const MANIFEST_FILE = 'manifest.json'

export class GenerationError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'GenerationError'
    this.code = code
    this.details = details
  }
}

export function generationsDirOf(root) {
  return join(root, 'generations')
}

export function generationDirOf(root, revision) {
  return join(generationsDirOf(root), padRevision(revision))
}

export function indexDirOf(root) {
  return join(root, 'index')
}

export function indexFileOf(root, revision) {
  return join(indexDirOf(root), `${padRevision(revision)}.sqlite`)
}

export function backupDirOf(root) {
  return join(root, 'backups')
}

export function dreamsDirOf(root) {
  return join(root, 'dreams')
}

export function capturesDirOf(root) {
  return join(root, 'captures')
}

export function locksDirOf(root) {
  return join(root, 'locks')
}

export function quarantineDirOf(root) {
  return join(root, 'quarantine')
}

export function serializeStore(store) {
  return {
    'details.jsonl': (store.details ?? []).map((record) => JSON.stringify(record)).join('\n') + ((store.details ?? []).length > 0 ? '\n' : ''),
    'keys.json': JSON.stringify(store.keys ?? [], null, 2) + '\n',
    'experiences.json': JSON.stringify(store.experiences ?? [], null, 2) + '\n',
    'capabilities.json': JSON.stringify(store.capabilities ?? [], null, 2) + '\n',
    'suppressions.json': JSON.stringify(store.suppressions ?? [], null, 2) + '\n',
  }
}

export function parseSerializedStore(files) {
  const details = []
  for (const line of String(files['details.jsonl'] ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    details.push(JSON.parse(trimmed))
  }
  const parseArray = (name) => {
    const text = files[name]
    if (text === undefined) return []
    const parsed = JSON.parse(text)
    if (!Array.isArray(parsed)) throw new GenerationError('corrupt-generation', `${name} must contain a JSON array`)
    return parsed
  }
  return {
    details,
    keys: parseArray('keys.json'),
    experiences: parseArray('experiences.json'),
    capabilities: parseArray('capabilities.json'),
    suppressions: parseArray('suppressions.json'),
  }
}

export function checksumFiles(files) {
  const checksums = {}
  for (const name of Object.keys(files)) checksums[name] = createHash('sha256').update(files[name], 'utf8').digest('hex')
  return checksums
}

export function manifestDigest(manifest) {
  return sha256(stableStringify({
    schemaVersion: manifest.schemaVersion,
    revision: manifest.revision,
    checksums: manifest.checksums,
  }))
}

function fsyncDirectory(dir) {
  try {
    const fd = openSync(dir, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    // Directory fsync is unsupported on some filesystems; best effort.
  }
}

async function writeFileDurable(path, data) {
  const handle = await open(path, 'w')
  try {
    await handle.writeFile(data, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Write a staging generation under `generations/.staging-<rev>-<rand>/`.
 * The manifest is written last; every file and the directory itself is fsynced.
 * @returns {Promise<{stagingDir: string, manifest: object}>}
 */
export async function writeStagingGeneration(root, revision, store, {
  reason = 'commit', parent = revision - 1, revertedTo = null, createdBy = 'operator', now = Date.now(), extra = {},
} = {}) {
  const genDir = generationsDirOf(root)
  await mkdir(genDir, { recursive: true })
  const stagingDir = join(genDir, `.staging-${padRevision(revision)}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
  await mkdir(stagingDir, { recursive: true })
  const serialized = serializeStore(store)
  for (const [name, content] of Object.entries(serialized)) {
    await writeFileDurable(join(stagingDir, name), content)
  }
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    revision: Number(revision),
    parent: Number(parent),
    reason,
    ...(revertedTo === null ? {} : { revertedTo: Number(revertedTo) }),
    counts: {
      details: store.details?.length ?? 0,
      keys: store.keys?.length ?? 0,
      experiences: store.experiences?.length ?? 0,
      capabilities: store.capabilities?.length ?? 0,
      suppressions: store.suppressions?.length ?? 0,
    },
    checksums: checksumFiles(serialized),
    createdAt: nowIso(now),
    createdBy,
    ...extra,
  }
  await writeFileDurable(join(stagingDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n')
  fsyncDirectory(stagingDir)
  fsyncDirectory(genDir)
  return { stagingDir, manifest }
}

/** Read a generation from disk, verifying the manifest checksums. */
export async function readGeneration(root, revision, { verify = true } = {}) {
  const dir = generationDirOf(root, revision)
  let manifest
  try {
    manifest = JSON.parse(await readFile(join(dir, MANIFEST_FILE), 'utf8'))
  } catch (error) {
    throw new GenerationError('missing-generation', `cannot read generation ${revision} manifest: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (Number(manifest.revision) !== Number(revision)) {
    throw new GenerationError('corrupt-generation', `manifest revision ${manifest.revision} does not match directory ${revision}`)
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    throw new GenerationError('unsupported-schema', `generation ${revision} has schemaVersion ${manifest.schemaVersion}`)
  }
  const files = {}
  for (const name of Object.keys(manifest.checksums ?? {})) {
    try {
      files[name] = await readFile(join(dir, name), 'utf8')
    } catch (error) {
      throw new GenerationError('corrupt-generation', `generation ${revision} is missing ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (verify) {
      const actual = createHash('sha256').update(files[name], 'utf8').digest('hex')
      if (actual !== manifest.checksums[name]) {
        throw new GenerationError('checksum-mismatch', `generation ${revision} ${name} checksum mismatch`)
      }
    }
  }
  let store
  try {
    store = parseSerializedStore(files)
  } catch (error) {
    if (error instanceof GenerationError) throw error
    throw new GenerationError('corrupt-generation', `generation ${revision} cannot be parsed: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { revision: Number(revision), manifest, store, dir, files }
}

/** Move an existing directory into quarantine (never delete a possibly referenced generation). */
export async function quarantineDirectory(root, dir, label = 'orphan') {
  const qdir = quarantineDirOf(root)
  await mkdir(qdir, { recursive: true })
  const target = join(qdir, `${basename(dir)}-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
  try {
    await rename(dir, target)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  return target
}

/**
 * Publish a staging directory as `generations/<rev>`.
 * Caller holds the coordination write transaction and has checked that the DB
 * does not reference the target. An existing unreferenced directory is moved
 * to quarantine first, never overwritten in place.
 * @returns {Promise<{published: boolean, quarantined: string|null}>}
 */
export async function publishGeneration(root, stagingDir, revision) {
  const finalDir = generationDirOf(root, revision)
  let quarantined = null
  if (existsSync(finalDir)) {
    quarantined = await quarantineDirectory(root, finalDir, 'pre-publish')
  }
  await rename(stagingDir, finalDir)
  fsyncDirectory(generationsDirOf(root))
  fsyncDirectory(root)
  return { published: true, quarantined }
}

function quarantineDirectorySync(root, dir, label = 'orphan') {
  const qdir = quarantineDirOf(root)
  mkdirSync(qdir, { recursive: true })
  const target = join(qdir, `${basename(dir)}-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
  try {
    renameSync(dir, target)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  return target
}

/**
 * Synchronous publish used inside the repository's commit critical section.
 * The whole BEGIN IMMEDIATE → publish → setCurrent → COMMIT sequence must not
 * yield to the event loop: a same-process concurrent writer could otherwise
 * join the open SQLite transaction and silently overwrite this revision.
 */
export function publishGenerationSync(root, stagingDir, revision) {
  const finalDir = generationDirOf(root, revision)
  let quarantined = null
  if (existsSync(finalDir)) {
    quarantined = quarantineDirectorySync(root, finalDir, 'pre-publish')
  }
  renameSync(stagingDir, finalDir)
  fsyncDirectory(generationsDirOf(root))
  fsyncDirectory(root)
  return { published: true, quarantined }
}

export function listGenerationRevisionsSync(root) {
  const dir = generationsDirOf(root)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => /^\d{6}$/.test(name))
    .map((name) => Number(name))
    .sort((a, b) => a - b)
}

export async function listGenerationRevisions(root) {
  return listGenerationRevisionsSync(root)
}

/** Remove a generation directory and its derived index (used after retention pruning). */
export async function removeGeneration(root, revision) {
  await rm(generationDirOf(root, revision), { recursive: true, force: true })
  await rm(indexFileOf(root, revision), { force: true })
  await rm(`${indexFileOf(root, revision)}-wal`, { force: true })
  await rm(`${indexFileOf(root, revision)}-shm`, { force: true })
}

export function removeGenerationSync(root, revision) {
  rmSync(generationDirOf(root, revision), { recursive: true, force: true })
  rmSync(indexFileOf(root, revision), { force: true })
  rmSync(`${indexFileOf(root, revision)}-wal`, { force: true })
  rmSync(`${indexFileOf(root, revision)}-shm`, { force: true })
}

function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * A staging dir is written before the writer acquires the DB write lock, so
 * heal cannot rely on the DB lock to protect it. Staging names embed the
 * writer PID: keep dirs owned by a live PID; remove dirs owned by a dead PID
 * (or, for unrecognised names, only when old enough).
 */
function stagingDirIsLive(genDir, name, { now, pidAlive, stagingMaxAgeMs }) {
  const match = /^\.staging-\d{6}-(\d+)-/.exec(name)
  let age = null
  try {
    age = Number(now) - statSync(join(genDir, name)).mtimeMs
  } catch {
    return false
  }
  if (match) {
    const pid = Number(match[1])
    // PID alone is not enough: a dead writer's PID may be reused by an
    // unrelated process long after its staging dir was abandoned. Staged
    // generations normally live seconds; keep a live-PID dir only within the
    // same bounded age window used for unparseable names.
    if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) return age < Number(stagingMaxAgeMs)
    return false
  }
  return age < Number(stagingMaxAgeMs)
}

/**
 * Startup cleanup: remove stale staging dirs, move unreferenced future
 * generations to quarantine, and drop index files for missing generations.
 * NEVER touches the generation the DB currently points at.
 * @returns {Promise<{quarantined: string[], removedIndexes: string[], removedStaging: number}>}
 */
export async function cleanupOrphans(root, { currentRevision, retainGenerations = 20 } = {}) {
  return cleanupOrphansSync(root, { currentRevision, retainGenerations })
}

/**
 * Synchronous heal body, run inside the coordination write transaction and
 * the repository write lock so it cannot race a commit's publish/pointer
 * update. Re-reads current under the lock; never removes a live staging dir.
 */
export function cleanupOrphansSync(root, {
  currentRevision, retainGenerations = 20, now = Date.now(), pidAlive = defaultPidAlive,
  stagingMaxAgeMs = 24 * 60 * 60 * 1000,
} = {}) {
  mkdirSync(generationsDirOf(root), { recursive: true })
  const genDir = generationsDirOf(root)
  const entries = readdirSync(genDir, { withFileTypes: true })
  const quarantined = []
  let removedStaging = 0
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.staging-')) {
      if (stagingDirIsLive(genDir, entry.name, { now, pidAlive, stagingMaxAgeMs })) continue
      rmSync(join(genDir, entry.name), { recursive: true, force: true })
      removedStaging += 1
      continue
    }
    if (!/^\d{6}$/.test(entry.name)) continue
    const revision = Number(entry.name)
    if (currentRevision !== undefined && revision > Number(currentRevision)) {
      const target = quarantineDirectorySync(root, join(genDir, entry.name), 'orphan')
      if (target !== null) quarantined.push(target)
    }
  }
  // index files: drop those without a generation, and anything beyond current
  const removedIndexes = []
  const idxDir = indexDirOf(root)
  if (existsSync(idxDir)) {
    const idxEntries = readdirSync(idxDir)
    for (const name of idxEntries) {
      const match = /^(\d{6})\.sqlite(?:-wal|-shm)?$/.exec(name)
      if (match === null) continue
      const revision = Number(match[1])
      const genExists = existsSync(generationDirOf(root, revision))
      const beyond = currentRevision !== undefined && revision > Number(currentRevision)
      if (!genExists || beyond) {
        rmSync(join(idxDir, name), { force: true })
        removedIndexes.push(name)
      }
    }
  }
  // retention window (never remove current)
  const revisions = listGenerationRevisionsSync(root)
  const removable = revisions.filter((rev) => rev !== Number(currentRevision)).sort((a, b) => b - a).slice(Math.max(0, Number(retainGenerations) - 1))
  for (const revision of removable) {
    removeGenerationSync(root, revision)
  }
  return { quarantined, removedIndexes, removedStaging, prunedRevisions: removable }
}

// ---------------------------------------------------------------------------
// Backup / restore (control plane + content as one consistent unit)
// ---------------------------------------------------------------------------

const BACKUP_TMP_PREFIX = '.tmp-'
const BACKUP_TEMP_MAX_AGE_MS = 60 * 60 * 1000
// Incomplete final backup directories (no backup.json, unparsable metadata, or
// no coordination.db) can only come from a crashed older writer or manual
// tampering: our own writers build inside `.tmp-*` and publish atomically.
// They are removed by default; set a positive `incompleteMaxAgeMs` to require a
// grace period instead.
const BACKUP_INCOMPLETE_MAX_AGE_MS = 0
const REQUIRED_GENERATION_FILES = ['details.jsonl', 'keys.json', 'experiences.json', 'capabilities.json', 'suppressions.json']
const RESTORED_ROOT_ENTRIES = ['coordination.db', 'coordination.db-wal', 'coordination.db-shm', 'coordination.db-journal', 'generations', 'index']
const RESTORE_REQUIRED_DIRS = ['generations', 'index', 'dreams', 'captures', 'locks', 'backups', 'quarantine']

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function normalizeGenerationNumber(generation) {
  if (generation === null || generation === undefined) return 0
  const number = Number(generation)
  return Number.isFinite(number) ? number : NaN
}

/** Second-resolution timestamp kept from the original backup naming scheme. */
export function timestampForBackup(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function safeBackupLabel(label) {
  return String(label ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48)
}

/**
 * Unique final backup directory name: second + millisecond + random suffix,
 * with the (sanitised) label last so existing `-<label>` name checks keep
 * working. The random part makes same-second/same-label backups distinct.
 */
function uniqueBackupName(now, label) {
  const stamp = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const ms = String(Math.max(0, Math.floor(stamp)) % 1000).padStart(3, '0')
  const safe = safeBackupLabel(label)
  const rand = randomBytes(5).toString('hex')
  return `${timestampForBackup(stamp)}-${ms}-${rand}${safe.length > 0 ? `-${safe}` : ''}`
}

/** Read current_revision/current_generation from a DB file in read-only mode. */
function readBackupDbCurrent(dbPath) {
  // Read-only: validation must never create the file, switch journal modes or
  // write pragmas.
  const coordinator = new Coordination(dbPath, { readOnly: true })
  coordinator.open()
  try {
    const current = coordinator.getCurrent()
    return {
      revision: Number(current.revision) || 0,
      generation: current.generation === null || current.generation === undefined ? null : Number(current.generation),
    }
  } finally {
    coordinator.close()
  }
}

function vacuumIntoReadOnly(sourceDbPath, targetDbPath) {
  // The source writer connection holds BEGIN IMMEDIATE (see createBackupSync).
  // VACUUM INTO from a second, read-only connection produces a single-file,
  // transactionally consistent snapshot even while the source is in WAL mode;
  // no await may occur while the writer connection holds the lock.
  const reader = new Coordination(sourceDbPath, { readOnly: true })
  reader.open()
  try {
    const escaped = targetDbPath.replace(/'/g, "''")
    reader.db.exec(`VACUUM INTO '${escaped}'`)
  } finally {
    reader.close()
  }
}

/**
 * Synchronous verification of one numbered generation inside `root`: manifest
 * revision/schema, all canonical checksum entries, every checksum and that the
 * files parse as a store. Mirrors `readGeneration` without awaiting so backup
 * validation can run while a SQLite write lock is held.
 */
function verifyGenerationDirSync(root, revision) {
  const dir = generationDirOf(root, revision)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8'))
  } catch (error) {
    throw new GenerationError('missing-generation', `cannot read generation ${revision} manifest: ${errorMessage(error)}`)
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new GenerationError('corrupt-generation', `generation ${revision} manifest must be a JSON object`)
  }
  if (Number(manifest.revision) !== Number(revision)) {
    throw new GenerationError('corrupt-generation', `manifest revision ${manifest.revision} does not match generation directory ${revision}`)
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    throw new GenerationError('unsupported-schema', `generation ${revision} has schemaVersion ${manifest.schemaVersion}`)
  }
  if (manifest.checksums === null || typeof manifest.checksums !== 'object' || Array.isArray(manifest.checksums)) {
    throw new GenerationError('corrupt-generation', `generation ${revision} manifest is missing checksums`)
  }
  for (const name of REQUIRED_GENERATION_FILES) {
    if (typeof manifest.checksums[name] !== 'string' || !/^[0-9a-f]{64}$/.test(manifest.checksums[name])) {
      throw new GenerationError('corrupt-generation', `generation ${revision} manifest has no sha256 checksum for ${name}`)
    }
  }
  const files = {}
  for (const name of Object.keys(manifest.checksums)) {
    let content
    try {
      content = readFileSync(join(dir, name), 'utf8')
    } catch (error) {
      throw new GenerationError('corrupt-generation', `generation ${revision} is missing ${name}: ${errorMessage(error)}`)
    }
    const actual = createHash('sha256').update(content, 'utf8').digest('hex')
    if (actual !== manifest.checksums[name]) {
      throw new GenerationError('checksum-mismatch', `generation ${revision} ${name} checksum mismatch`)
    }
    files[name] = content
  }
  try {
    parseSerializedStore(files)
  } catch (error) {
    if (error instanceof GenerationError) throw error
    throw new GenerationError('corrupt-generation', `generation ${revision} cannot be parsed: ${errorMessage(error)}`)
  }
  return manifest
}

function normalizeBackupMeta(raw, label) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GenerationError('invalid-backup', `backup ${label} backup.json must contain a JSON object`)
  }
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== SCHEMA_VERSION) {
    throw new GenerationError('invalid-backup', `backup ${label} has unsupported schemaVersion ${raw.schemaVersion}`)
  }
  const revision = Number(raw.revision)
  if (!Number.isInteger(revision) || revision < 0) {
    throw new GenerationError('invalid-backup', `backup ${label} backup.json has invalid revision ${JSON.stringify(raw.revision)}`)
  }
  let generation = null
  if (raw.generation !== null && raw.generation !== undefined) {
    generation = Number(raw.generation)
    if (!Number.isInteger(generation) || generation < 0) {
      throw new GenerationError('invalid-backup', `backup ${label} backup.json has invalid generation ${JSON.stringify(raw.generation)}`)
    }
  }
  if (revision > 0 && (generation === null || generation <= 0)) {
    throw new GenerationError('invalid-backup', `backup ${label} backup.json revision ${revision} has no current generation`)
  }
  if (revision === 0 && generation !== null && generation !== 0) {
    throw new GenerationError('invalid-backup', `backup ${label} backup.json revision 0 has generation ${generation}`)
  }
  return { ...raw, revision, generation }
}

/**
 * Validate a backup-shaped tree (coordination.db + generations) against the
 * expected metadata: DB readable read-only, DB revision/generation equal to
 * backup.json, current generation present, every numbered generation manifest
 * revision == directory and every checksum verified.
 */
function validateBackupTreeSync(treeDir, rawMeta, { label = null } = {}) {
  const name = label ?? treeDir
  const meta = normalizeBackupMeta(rawMeta, name)
  const dbPath = join(treeDir, 'coordination.db')
  if (!existsSync(dbPath)) {
    throw new GenerationError('invalid-backup', `backup ${treeDir} has no coordination.db`)
  }
  let dbCurrent
  try {
    dbCurrent = readBackupDbCurrent(dbPath)
  } catch (error) {
    throw new GenerationError('corrupt-backup', `backup ${treeDir} coordination.db is not readable: ${errorMessage(error)}`, { cause: error })
  }
  const expectedGeneration = normalizeGenerationNumber(meta.generation)
  const actualGeneration = normalizeGenerationNumber(dbCurrent.generation)
  if (dbCurrent.revision !== meta.revision || actualGeneration !== expectedGeneration) {
    throw new GenerationError(
      'corrupt-backup',
      `backup ${treeDir} backup.json says revision ${meta.revision}/generation ${expectedGeneration}, but coordination.db says revision ${dbCurrent.revision}/generation ${actualGeneration}`,
      { expected: { revision: meta.revision, generation: expectedGeneration }, actual: { revision: dbCurrent.revision, generation: actualGeneration } },
    )
  }
  if (meta.revision > 0 && (actualGeneration <= 0 || actualGeneration !== meta.revision)) {
    throw new GenerationError('corrupt-backup', `backup ${treeDir} current generation ${actualGeneration} does not match current revision ${meta.revision}`)
  }
  // Verify every numbered generation directory that was copied, not only the
  // current one: restore must never resurrect a corrupted history.
  const genDir = generationsDirOf(treeDir)
  const numbered = []
  if (existsSync(genDir)) {
    let entries
    try {
      entries = readdirSync(genDir, { withFileTypes: true })
    } catch (error) {
      throw new GenerationError('corrupt-backup', `backup ${treeDir} generations directory is unreadable: ${errorMessage(error)}`, { cause: error })
    }
    for (const entry of entries) {
      if (!/^\d{6}$/.test(entry.name)) continue
      if (!entry.isDirectory()) {
        throw new GenerationError('corrupt-backup', `backup ${treeDir} generation entry ${entry.name} is not a directory`)
      }
      const revision = Number(entry.name)
      try {
        verifyGenerationDirSync(treeDir, revision)
      } catch (error) {
        const code = error instanceof GenerationError ? error.code : 'generation-error'
        throw new GenerationError('corrupt-backup', `backup ${treeDir} generation ${entry.name} is invalid (${code}): ${errorMessage(error)}`, { revision, cause: error })
      }
      numbered.push(revision)
    }
    numbered.sort((a, b) => a - b)
  }
  if (meta.revision > 0 && !numbered.includes(actualGeneration)) {
    throw new GenerationError('corrupt-backup', `backup ${treeDir} is missing current generation ${padRevision(actualGeneration)}`, { revision: actualGeneration })
  }
  return { meta, current: { revision: dbCurrent.revision, generation: dbCurrent.generation }, generations: numbered, dir: treeDir }
}

/** Validate a backup directory completely. Throws GenerationError on failure. */
export function validateBackupSync(backupDir) {
  if (typeof backupDir !== 'string' || backupDir.length === 0) throw new GenerationError('invalid-backup', 'backup directory is required')
  let info
  try {
    info = statSync(backupDir)
  } catch (error) {
    throw new GenerationError('invalid-backup', `backup directory ${backupDir} does not exist`, { cause: error })
  }
  if (!info.isDirectory()) throw new GenerationError('invalid-backup', `backup ${backupDir} is not a directory`)
  let rawMeta
  try {
    rawMeta = JSON.parse(readFileSync(join(backupDir, 'backup.json'), 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') throw new GenerationError('invalid-backup', `backup ${backupDir} has no backup.json`, { cause: error })
    throw new GenerationError('invalid-backup', `backup ${backupDir} backup.json is not valid JSON: ${errorMessage(error)}`, { cause: error })
  }
  return validateBackupTreeSync(backupDir, rawMeta)
}

export async function validateBackup(backupDir) {
  return validateBackupSync(backupDir)
}

/** Copy only immutable numbered generation directories (never .staging-*). */
function snapshotGenerationsSync(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true })
  if (!existsSync(sourceDir)) return
  let entries
  try {
    entries = readdirSync(sourceDir, { withFileTypes: true })
  } catch (error) {
    throw new GenerationError('backup-failed', `cannot list generations for backup: ${errorMessage(error)}`, { cause: error })
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d{6}$/.test(entry.name)) continue
    cpSync(join(sourceDir, entry.name), join(targetDir, entry.name), { recursive: true, force: true, errorOnExist: false })
  }
}

function publishBackupDirSync(backupsRoot, tempDir, now, label) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const finalDir = join(backupsRoot, uniqueBackupName(now, label))
    if (existsSync(finalDir)) continue
    try {
      // Directory rename on the same filesystem is atomic; never overwrite an
      // existing backup.
      renameSync(tempDir, finalDir)
      return finalDir
    } catch (error) {
      // Lost a name race with another backup: pick a fresh random suffix.
      if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY' || error?.code === 'EPERM') continue
      throw error
    }
  }
  throw new GenerationError('backup-failed', `could not allocate a unique backup directory under ${backupsRoot}`)
}

/**
 * Synchronously create a consistent backup.
 *
 * The caller must hold the repository in-process write lock (Repository.backup
 * does). This function takes the cross-process SQLite write lock
 * (`BEGIN IMMEDIATE`) and, while holding it, copies the numbered generation
 * directories and snapshots the database with `VACUUM INTO` via a second,
 * read-only connection. No `await` occurs while the DB lock is held, so a
 * same-process writer using another connection can never block the event loop
 * inside our critical section. `backup.json` is derived from the snapshot DB
 * itself. The tree is built in a private `.tmp-*` directory under `backups/`,
 * fully validated, then atomically renamed to a unique final directory. Any
 * failure removes the private directory and throws a GenerationError.
 */
export function createBackupSync({ root, coordination, label = '', now = Date.now() }) {
  if (coordination === null || coordination === undefined || typeof coordination !== 'object' || coordination.db === null || coordination.db === undefined) {
    throw new GenerationError('invalid-backup', 'creating a backup requires an open coordination connection')
  }
  if (Number(coordination.depth) > 0) {
    throw new GenerationError('backup-in-transaction', 'cannot create a backup while a coordination transaction is already open')
  }
  const backupsRoot = backupDirOf(root)
  mkdirSync(backupsRoot, { recursive: true })
  const tempDir = join(backupsRoot, `${BACKUP_TMP_PREFIX}${process.pid}-${Date.now().toString(36)}-${randomBytes(5).toString('hex')}`)
  mkdirSync(tempDir, { recursive: false })
  try {
    let snapshotCurrent = null
    // Hold the cross-process write transaction for the WHOLE snapshot: no other
    // process can publish a generation, prune history or heal while we copy.
    coordination.transaction(() => {
      snapshotGenerationsSync(generationsDirOf(root), join(tempDir, 'generations'))
      const dbFile = join(tempDir, 'coordination.db')
      vacuumIntoReadOnly(coordination.path, dbFile)
      snapshotCurrent = readBackupDbCurrent(dbFile)
      const liveCurrent = coordination.getCurrent()
      if (snapshotCurrent.revision !== (Number(liveCurrent.revision) || 0)
        || normalizeGenerationNumber(snapshotCurrent.generation) !== normalizeGenerationNumber(liveCurrent.generation)) {
        throw new GenerationError('inconsistent-backup', `backup snapshot revision ${snapshotCurrent.revision}/generation ${snapshotCurrent.generation} does not match live revision ${liveCurrent.revision}/generation ${liveCurrent.generation}`)
      }
    })
    const meta = {
      schemaVersion: SCHEMA_VERSION,
      createdAt: nowIso(now),
      revision: snapshotCurrent.revision,
      generation: snapshotCurrent.generation,
      label,
    }
    writeFileSync(join(tempDir, 'backup.json'), JSON.stringify(meta, null, 2) + '\n')
    // Validate the fresh backup completely (DB readable, pointer matches
    // backup.json, every copied generation manifest + checksum valid) before
    // publishing it under its final name.
    validateBackupSync(tempDir)
    const finalDir = publishBackupDirSync(backupsRoot, tempDir, now, label)
    fsyncDirectory(backupsRoot)
    return { dir: finalDir, meta }
  } catch (error) {
    try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best effort */ }
    if (error instanceof GenerationError) throw error
    throw new GenerationError('backup-failed', `backup failed: ${errorMessage(error)}`, { cause: error })
  }
}

/**
 * Async wrapper around createBackupSync. The synchronous body is not interrupted
 * by an await, so the DB write lock is never held across a yield.
 * @param {{root: string, coordination: import('./coordination.js').Coordination, label?: string, now?: number}} opts
 */
export async function createBackup(opts) {
  return createBackupSync(opts)
}

async function listBackupsRaw(root) {
  const dir = backupDirOf(root)
  if (!existsSync(dir)) return []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    // `.tmp-*` staging dirs and other hidden entries are never listable backups.
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    let meta
    try {
      meta = JSON.parse(await readFile(join(full, 'backup.json'), 'utf8'))
    } catch { /* not a (complete) backup */ continue }
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) continue
    // A v3 backup must at least carry its database; a directory with only a
    // partial backup.json is an incomplete backup, not a listable one. v2
    // migration backups (kind: 'v2-backup') never contain coordination.db and
    // stay listed for operator visibility.
    if (meta.kind !== 'v2-backup' && !existsSync(join(full, 'coordination.db'))) continue
    out.push({ name: entry.name, dir: full, ...meta })
  }
  out.sort((a, b) => {
    const ta = Date.parse(a.createdAt ?? '')
    const tb = Date.parse(b.createdAt ?? '')
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta
    return String(b.name).localeCompare(String(a.name))
  })
  return out
}

export async function listBackups(root) {
  return listBackupsRaw(root)
}

function backupTempIsLive(backupsDir, name, { now, tempMaxAgeMs }) {
  const full = join(backupsDir, name)
  let age
  try {
    age = Number(now) - statSync(full).mtimeMs
  } catch {
    return false
  }
  const match = /^\.tmp-(\d+)-/.exec(name)
  if (match) {
    const pid = Number(match[1])
    if (Number.isInteger(pid) && pid > 0 && defaultPidAlive(pid)) {
      // Owner still alive: keep while a backup can plausibly be in flight; only
      // sweep very old leftovers (PID reuse).
      return age < 24 * 60 * 60 * 1000
    }
    return false
  }
  return age < Number(tempMaxAgeMs)
}

function copyPreservedRootEntries(oldRoot, stagingDir) {
  if (!existsSync(oldRoot)) return
  for (const entry of readdirSync(oldRoot, { withFileTypes: true })) {
    if (RESTORED_ROOT_ENTRIES.includes(entry.name)) continue
    cpSync(join(oldRoot, entry.name), join(stagingDir, entry.name), { recursive: true, force: true })
  }
}

function fsyncFile(path) {
  try {
    const fd = openSync(path, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch { /* best effort */ }
}

/**
 * Restore a validated backup into `root`.
 *
 * Offline/serialized operation: callers must hold the repository write lock
 * (Repository.restoreBackup does) or otherwise ensure no live writers. The
 * candidate is validated completely BEFORE the live root is touched. The
 * replacement tree is assembled and validated in a sibling temp directory,
 * then swapped in with directory renames; any failure leaves the old root
 * readable. Non-store entries of the old root (backups, dreams, captures,
 * quarantine, locks, ...) are preserved; index files are rebuilt lazily.
 */
export async function restoreBackup(backupDir, { root, now = Date.now() } = {}) {
  if (typeof root !== 'string' || root.length === 0) throw new GenerationError('invalid-backup', 'restore requires a target root')
  // 1. Validate the candidate before creating or modifying anything.
  const candidate = validateBackupSync(backupDir)
  const meta = candidate.meta

  const rootAbs = resolve(root)
  const parent = dirname(rootAbs)
  const base = basename(rootAbs) || 'store'
  if (parent === rootAbs) throw new GenerationError('invalid-backup', 'refusing to restore into a filesystem root')
  mkdirSync(parent, { recursive: true })
  const stagingDir = mkdtempSync(join(parent, `.${base}.restore-${process.pid}-`))
  let oldDir = null
  let swapped = false
  try {
    // 2. Build the replacement tree in the sibling staging directory.
    let oldInfo = null
    try {
      oldInfo = statSync(rootAbs)
    } catch { /* new/empty root */ }
    const oldExists = oldInfo !== null
    copyPreservedRootEntries(rootAbs, stagingDir)
    const dbDst = join(stagingDir, 'coordination.db')
    copyFileSync(join(backupDir, 'coordination.db'), dbDst)
    fsyncFile(dbDst)
    snapshotGenerationsSync(generationsDirOf(backupDir), generationsDirOf(stagingDir))
    for (const name of RESTORE_REQUIRED_DIRS) mkdirSync(join(stagingDir, name), { recursive: true })
    try { chmodSync(stagingDir, oldExists ? oldInfo.mode & 0o7777 : 0o755) } catch { /* best effort */ }
    fsyncDirectory(stagingDir)

    // 3. Validate the staged tree exactly like a candidate backup.
    const staged = validateBackupTreeSync(stagingDir, meta)
    if (staged.current.revision !== candidate.current.revision
      || normalizeGenerationNumber(staged.current.generation) !== normalizeGenerationNumber(candidate.current.generation)
      || staged.generations.join(',') !== candidate.generations.join(',')) {
      throw new GenerationError('corrupt-backup', `staged restore tree for ${backupDir} does not match the validated backup`)
    }

    // 4. Swap: old root → temp, staging → root; roll back on failure.
    if (oldExists) {
      oldDir = join(parent, `.${base}.old-${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`)
      renameSync(rootAbs, oldDir)
    }
    try {
      renameSync(stagingDir, rootAbs)
      swapped = true
    } catch (error) {
      if (oldDir !== null) {
        try { renameSync(oldDir, rootAbs) } catch { /* old root restore failed; surfaced below */ }
      }
      throw new GenerationError('restore-failed', `could not activate restored store at ${root}: ${errorMessage(error)}`, { cause: error })
    }
    fsyncDirectory(parent)
    if (oldDir !== null) {
      try { rmSync(oldDir, { recursive: true, force: true }) } catch { /* best effort; new root is live */ }
    }
    return { restored: true, root, at: nowIso(now), revision: meta.revision, generation: meta.generation, backup: backupDir }
  } catch (error) {
    if (!swapped) {
      try { rmSync(stagingDir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    if (error instanceof GenerationError) throw error
    throw new GenerationError('restore-failed', `restore from ${backupDir} into ${root} failed: ${errorMessage(error)}`, { cause: error })
  }
}

/**
 * Delete backups older than `retainDays` (0 disables pruning) plus stale
 * incomplete/temporary backup leftovers. Returns removed directory names.
 */
export async function pruneBackups(root, {
  retainDays = 7, now = Date.now(),
  incompleteMaxAgeMs = BACKUP_INCOMPLETE_MAX_AGE_MS,
  tempMaxAgeMs = BACKUP_TEMP_MAX_AGE_MS,
} = {}) {
  if (!Number.isFinite(retainDays) || retainDays <= 0) return []
  const cutoff = Number(now) - retainDays * 24 * 60 * 60 * 1000
  const removed = []
  const valid = await listBackups(root)
  const validNames = new Set(valid.map((backup) => backup.name))
  // Keep the newest v2 migration backup regardless of age: it is the documented
  // pre-migration rollback snapshot and must not silently age out with regular
  // 24h/7d v3 backups.
  let newestV2Name = null
  for (const backup of valid) {
    if (backup.kind !== 'v2-backup') continue
    if (newestV2Name === null) { newestV2Name = backup.name; continue }
    const a = valid.find((item) => item.name === newestV2Name)
    const ta = Date.parse(a?.createdAt ?? '')
    const tb = Date.parse(backup.createdAt ?? '')
    if ((Number.isFinite(tb) && (!Number.isFinite(ta) || tb > ta)) || (ta === tb && String(backup.name) > String(newestV2Name))) newestV2Name = backup.name
  }
  for (const backup of valid) {
    const at = Date.parse(backup.createdAt ?? '')
    if (backup.kind === 'v2-backup' && backup.name === newestV2Name) continue
    if (Number.isFinite(at) && at < cutoff) {
      await rm(backup.dir, { recursive: true, force: true })
      removed.push(backup.name)
    }
  }
  const dir = backupDirOf(root)
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (validNames.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.name.startsWith(BACKUP_TMP_PREFIX)) {
      if (backupTempIsLive(dir, entry.name, { now, tempMaxAgeMs })) continue
      await rm(full, { recursive: true, force: true })
      removed.push(entry.name)
      continue
    }
    if (entry.name.startsWith('.')) continue
    // Incomplete / unrecognised directory from a crashed or older backup
    // attempt. Our own writers only publish complete directories atomically,
    // so this cannot belong to an in-flight backup. Re-check the contents
    // before deleting: a transient read failure in listBackups() must never
    // turn a valid backup into a deletion candidate.
    let incomplete = false
    const metaFile = join(full, 'backup.json')
    if (!existsSync(metaFile)) {
      incomplete = true
    } else {
      let parsed
      try {
        parsed = JSON.parse(readFileSync(metaFile, 'utf8'))
      } catch {
        incomplete = true
      }
      if (!incomplete && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.kind === 'v2-backup') {
        incomplete = false
      } else if (!incomplete && !existsSync(join(full, 'coordination.db'))) {
        incomplete = true
      }
    }
    if (!incomplete) continue
    const maxAge = Number(incompleteMaxAgeMs)
    if (maxAge > 0) {
      let age
      try {
        age = Number(now) - statSync(full).mtimeMs
      } catch {
        continue
      }
      if (!(age > maxAge)) continue
    }
    try {
      await rm(full, { recursive: true, force: true })
      removed.push(entry.name)
    } catch { /* best effort; retry on the next prune */ }
  }
  return removed
}

export { LAYERS, LAYER_META, emptyStore }
