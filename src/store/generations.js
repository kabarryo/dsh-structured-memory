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
import { openSync, fsyncSync, closeSync, existsSync, renameSync, mkdirSync, rmSync, cpSync, readdirSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'
import { createHash } from 'node:crypto'
import { stableStringify, padRevision, nowIso, sha256 } from '../util.js'
import { SCHEMA_VERSION, LAYERS, LAYER_META } from '../schema/layers.js'
import { emptyStore } from '../schema/invariants.js'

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

/**
 * Startup cleanup: remove stale staging dirs, move unreferenced future
 * generations to quarantine, and drop index files for missing generations.
 * NEVER touches the generation the DB currently points at.
 * @returns {Promise<{quarantined: string[], removedIndexes: string[], removedStaging: number}>}
 */
export async function cleanupOrphans(root, { currentRevision, retainGenerations = 20 } = {}) {
  await mkdir(generationsDirOf(root), { recursive: true })
  const genDir = generationsDirOf(root)
  const entries = await readdir(genDir, { withFileTypes: true })
  const quarantined = []
  let removedStaging = 0
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.staging-')) {
      await rm(join(genDir, entry.name), { recursive: true, force: true })
      removedStaging += 1
      continue
    }
    if (!/^\d{6}$/.test(entry.name)) continue
    const revision = Number(entry.name)
    if (currentRevision !== undefined && revision > Number(currentRevision)) {
      const target = await quarantineDirectory(root, join(genDir, entry.name), 'orphan')
      if (target !== null) quarantined.push(target)
    }
  }
  // index files: drop those without a generation, and anything beyond current
  const removedIndexes = []
  const idxDir = indexDirOf(root)
  if (existsSync(idxDir)) {
    const idxEntries = await readdir(idxDir)
    for (const name of idxEntries) {
      const match = /^(\d{6})\.sqlite(?:-wal|-shm)?$/.exec(name)
      if (match === null) continue
      const revision = Number(match[1])
      const genExists = existsSync(generationDirOf(root, revision))
      const beyond = currentRevision !== undefined && revision > Number(currentRevision)
      if (!genExists || beyond) {
        await rm(join(idxDir, name), { force: true })
        removedIndexes.push(name)
      }
    }
  }
  // retention window (never remove current)
  const revisions = listGenerationRevisionsSync(root)
  const removable = revisions.filter((rev) => rev !== Number(currentRevision)).sort((a, b) => b - a).slice(Math.max(0, Number(retainGenerations) - 1))
  for (const revision of removable) {
    await removeGeneration(root, revision)
  }
  return { quarantined, removedIndexes, removedStaging, prunedRevisions: removable }
}

// ---------------------------------------------------------------------------
// Backup / restore (control plane + content as one consistent unit)
// ---------------------------------------------------------------------------

function timestampForBackup(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/**
 * Create a backup containing a consistent snapshot of coordination.db (via
 * SQLite `VACUUM INTO`, safe while WAL is open) and all retained generations.
 * @param {{root: string, coordination: import('./coordination.js').Coordination, label?: string, now?: number}} opts
 */
export async function createBackup({ root, coordination, label = '', now = Date.now() }) {
  const dir = join(backupDirOf(root), `${timestampForBackup(now)}${label.length > 0 ? `-${label}` : ''}`)
  await mkdir(dir, { recursive: true })
  const dbFile = join(dir, 'coordination.db')
  // VACUUM INTO produces a transactionally consistent single-file copy even with WAL open.
  const escaped = dbFile.replace(/'/g, "''")
  coordination.db.exec(`VACUUM INTO '${escaped}'`)
  const genSrc = generationsDirOf(root)
  if (existsSync(genSrc)) {
    cpSync(genSrc, join(dir, 'generations'), {
      recursive: true,
      filter: (src) => !basename(src).startsWith('.staging-'),
    })
  }
  const current = coordination.getCurrent()
  const meta = { schemaVersion: SCHEMA_VERSION, createdAt: nowIso(now), revision: current.revision, generation: current.generation, label }
  await writeFile(join(dir, 'backup.json'), JSON.stringify(meta, null, 2) + '\n')
  return { dir, meta }
}

export async function listBackups(root) {
  const dir = backupDirOf(root)
  if (!existsSync(dir)) return []
  const entries = await readdir(dir, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      const meta = JSON.parse(await readFile(join(dir, entry.name, 'backup.json'), 'utf8'))
      out.push({ name: entry.name, dir: join(dir, entry.name), ...meta })
    } catch { /* not a backup */ }
  }
  return out.sort((a, b) => String(b.name).localeCompare(String(a.name)))
}

/**
 * Restore a backup into `root`. Must only be called with no live writers.
 * Removes the current coordination db + WAL/SHM, generations and derived index,
 * then copies the backup's db + generations; indexes are rebuilt lazily.
 */
export async function restoreBackup(backupDir, { root, now = Date.now() } = {}) {
  const srcDb = join(backupDir, 'coordination.db')
  if (!existsSync(srcDb)) throw new GenerationError('missing-backup', `backup ${backupDir} has no coordination.db`)
  await mkdir(root, { recursive: true })
  for (const suffix of ['', '-wal', '-shm']) {
    await rm(join(root, `coordination.db${suffix}`), { force: true })
  }
  await rm(generationsDirOf(root), { recursive: true, force: true })
  await rm(indexDirOf(root), { recursive: true, force: true })
  await copyFile(srcDb, join(root, 'coordination.db'))
  const srcGen = join(backupDir, 'generations')
  if (existsSync(srcGen)) {
    cpSync(srcGen, generationsDirOf(root), { recursive: true })
  }
  // fsync the copied files for durability
  fsyncDirectory(root)
  return { restored: true, root, at: nowIso(now) }
}

/** Delete backups older than `retainDays` (0 disables pruning). */
export async function pruneBackups(root, { retainDays = 7, now = Date.now() } = {}) {
  if (!Number.isFinite(retainDays) || retainDays <= 0) return []
  const cutoff = Number(now) - retainDays * 24 * 60 * 60 * 1000
  const removed = []
  for (const backup of await listBackups(root)) {
    const at = Date.parse(backup.createdAt ?? '')
    if (Number.isFinite(at) && at < cutoff) {
      await rm(backup.dir, { recursive: true, force: true })
      removed.push(backup.name)
    }
  }
  return removed
}

export { LAYERS, LAYER_META, emptyStore }
