/**
 * Cross-process storage coordinator (`state.db` + Human-Edit-First commits +
 * atomic snapshots + millisecond `undo` + PID-aware leases) (§2.4).
 *
 * Concurrency guarantees:
 * - In-process async mutex prevents nested transactions;
 * - Cross-process `BEGIN IMMEDIATE` with retry backoff serializes concurrent writers;
 * - Every commit checks on-disk Markdown SHA-256 against `tracked_files` first,
 *   self-healing external human edits into a `human-edit` snapshot before applying
 *   the caller's change so 0 human edits and 0 concurrent updates are ever lost.
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync,
  readFileSync, renameSync, rmSync, writeSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureConfig } from '../config.js'
import { removeFileSections, syncFileSections } from './fts.js'
import { rebuildEpisodesIndexLocked } from './episodes.js'

const SCHEMA_SQL = [
  'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
  'CREATE TABLE IF NOT EXISTS tracked_files (rel_path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, updated_rev INTEGER NOT NULL, updated_at TEXT NOT NULL, last_content TEXT NOT NULL DEFAULT \'\');',
  'CREATE TABLE IF NOT EXISTS sections (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_slug TEXT NOT NULL DEFAULT \'\', file_path TEXT NOT NULL, heading TEXT NOT NULL, body TEXT NOT NULL, files_json TEXT NOT NULL DEFAULT \'[]\', keywords_json TEXT NOT NULL DEFAULT \'[]\', sources_json TEXT NOT NULL DEFAULT \'[]\', pinned INTEGER NOT NULL DEFAULT 0, trust TEXT NOT NULL DEFAULT \'curated\', updated_at TEXT NOT NULL);',
  'CREATE VIRTUAL TABLE IF NOT EXISTS sections_fts USING fts5(id UNINDEXED, heading, body, keywords, files, tokenize=\'trigram\');',
  'CREATE TABLE IF NOT EXISTS episodes_idx (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, at TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, project_slug TEXT NOT NULL DEFAULT \'\', cwd TEXT NOT NULL DEFAULT \'\', title TEXT NOT NULL, content TEXT NOT NULL, files_json TEXT NOT NULL DEFAULT \'[]\', keywords_json TEXT NOT NULL DEFAULT \'[]\', seq_start INTEGER, seq_end INTEGER, compaction_id TEXT, norm_hash TEXT NOT NULL, trust TEXT NOT NULL DEFAULT \'standard\', consolidated_rev INTEGER, hidden INTEGER NOT NULL DEFAULT 0, file_path TEXT NOT NULL);',
  'CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(id UNINDEXED, title, content, keywords, files, tokenize=\'trigram\');',
  'CREATE TABLE IF NOT EXISTS suppressions (id TEXT PRIMARY KEY, norm_hash TEXT NOT NULL, phrase_hint_hash TEXT, scope TEXT NOT NULL DEFAULT \'all\', project_slug TEXT NOT NULL DEFAULT \'\', file_ref TEXT, created_at TEXT NOT NULL, created_rev INTEGER NOT NULL);',
  'CREATE TABLE IF NOT EXISTS harvest_cursors (session_id TEXT PRIMARY KEY, last_harvested_seq INTEGER NOT NULL DEFAULT -1, compacted_seqs_json TEXT NOT NULL DEFAULT \'[]\', updated_at TEXT NOT NULL);',
  'CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, holder TEXT NOT NULL, pid INTEGER NOT NULL, expires_at INTEGER NOT NULL);',
  'CREATE TABLE IF NOT EXISTS conflicts (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_slug TEXT NOT NULL DEFAULT \'\', section_id TEXT NOT NULL, heading TEXT NOT NULL, proposed_action TEXT NOT NULL, proposed_content TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'open\', created_at TEXT NOT NULL, created_rev INTEGER NOT NULL);',
  'CREATE TABLE IF NOT EXISTS suggestions (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_slug TEXT NOT NULL DEFAULT \'\', title TEXT NOT NULL, target_kind TEXT NOT NULL, proposed_markdown TEXT NOT NULL, sources_json TEXT NOT NULL DEFAULT \'[]\', status TEXT NOT NULL DEFAULT \'open\', created_at TEXT NOT NULL, created_rev INTEGER NOT NULL);',
  'CREATE TABLE IF NOT EXISTS dream_runs (id TEXT PRIMARY KEY, rev INTEGER, project_slug TEXT NOT NULL DEFAULT \'\', status TEXT NOT NULL, summary TEXT NOT NULL DEFAULT \'\', started_at TEXT NOT NULL, finished_at TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0, error TEXT);',
  'CREATE TABLE IF NOT EXISTS usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, kind TEXT NOT NULL, provider TEXT NOT NULL DEFAULT \'\', model TEXT NOT NULL DEFAULT \'\', input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);',
].join('\n')

const sha256 = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex')
const padRev = (rev) => String(rev).padStart(6, '0')
const normRelPath = (p) => String(p).replace(/\\/g, '/').replace(/^\/+/, '')

function safeResolveUnder(root, relPath) {
  const base = resolve(root)
  const target = resolve(base, normRelPath(relPath))
  if (target !== base && !target.startsWith(`${base}/`)) throw new Error(`path escapes v4 root: ${relPath}`)
  return target
}

/** Atomic write: write sibling `.tmp-<pid>-<nonce>` → `fsync` → `rename`. */
export function atomicWriteFileSync(absPath, content) {
  const dir = dirname(absPath)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeSync(fd, String(content), 0, 'utf8')
    fsyncSync(fd)
  } catch (err) {
    try { closeSync(fd) } catch { /* ignore */ }
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw err
  }
  closeSync(fd)
  renameSync(tmp, absPath)
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return err?.code === 'EPERM' }
}

function walkCuratedMarkdown(root) {
  const out = []
  const scan = (dir) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) scan(full)
      else if (entry.isFile() && entry.name.endsWith('.md')) out.push(relative(root, full).replace(/\\/g, '/'))
    }
  }
  scan(join(root, 'global'))
  scan(join(root, 'projects'))
  return out.sort()
}

export class Coordinator {
  constructor(config = {}) {
    this.config = ensureConfig(config)
    this.root = this.config.v4Root
    this.dbPath = join(this.root, 'state.db')
    this.atomicWriteFileSync = atomicWriteFileSync
    this._writeQueue = Promise.resolve()
    this._closed = false

    mkdirSync(this.root, { recursive: true })
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this._initSchemaWithRetry()
  }

  _initSchemaWithRetry() {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
        this.db.exec(SCHEMA_SQL)
        const ins = this.db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)')
        ins.run('schema_version', '4')
        ins.run('current_revision', '0')
        ins.run('privacy_epoch', '0')
        return
      } catch (err) {
        if (!/busy|locked/i.test(String(err?.message)) || attempt === 39) throw err
        sleepSync(15 + Math.floor(Math.random() * 35))
      }
    }
  }

  close() {
    if (this._closed) return
    this._closed = true
    try { this.db.close() } catch { /* ignore */ }
  }

  /** Serialize all mutations in this process via an async mutex chain. */
  runExclusive(fn) {
    const next = this._writeQueue.then(fn, fn)
    this._writeQueue = next.then(() => {}, () => {})
    return next
  }

  getMeta(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
    return row ? row.value : fallback
  }

  getRevision() { return Number(this.getMeta('current_revision', '0')) || 0 }
  getPrivacyEpoch() { return Number(this.getMeta('privacy_epoch', '0')) || 0 }

  _bumpMetaIntLocked(key) {
    const next = (Number(this.getMeta(key, '0')) || 0) + 1
    this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, String(next))
    return next
  }

  /** Acquire SQLite BEGIN IMMEDIATE with cross-process SQLITE_BUSY backoff. */
  _beginImmediateWithRetry() {
    const deadline = Date.now() + 8000
    while (true) {
      try {
        this.db.exec('BEGIN IMMEDIATE;')
        return
      } catch (err) {
        if (!/busy|locked/i.test(String(err?.message)) || Date.now() >= deadline) throw err
        sleepSync(10 + Math.floor(Math.random() * 25))
      }
    }
  }

  _runInImmediateTx(fn) {
    this._beginImmediateWithRetry()
    try {
      const res = fn()
      this.db.exec('COMMIT;')
      return res
    } catch (err) {
      try { this.db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }
  }

  /** Detect external hand-edits on disk, snapshot prior state, and resync FTS5. */
  _syncExternalEditsLocked(now = new Date().toISOString()) {
    const diskFiles = new Set(walkCuratedMarkdown(this.root))
    const trackedMap = new Map(this.db.prepare('SELECT * FROM tracked_files').all().map((r) => [r.rel_path, r]))
    const changed = []

    for (const rel of diskFiles) {
      const content = readFileSync(safeResolveUnder(this.root, rel), 'utf8')
      const hash = sha256(content)
      const prev = trackedMap.get(rel)
      if (!prev || prev.sha256 !== hash) {
        changed.push({ rel, content, hash, existedBefore: Boolean(prev), prevContent: prev?.last_content ?? null, deletedAfter: false })
      }
    }
    for (const [rel, prev] of trackedMap.entries()) {
      if (!diskFiles.has(rel)) {
        changed.push({ rel, content: null, hash: null, existedBefore: true, prevContent: prev.last_content ?? '', deletedAfter: true })
      }
    }
    if (changed.length === 0) return { healed: false, revision: this.getRevision(), changedFiles: [] }

    const prevRev = this.getRevision()
    const nextRev = this._bumpMetaIntLocked('current_revision')
    this._writeSnapshotDir(nextRev, {
      revision: nextRev,
      parentRevision: prevRev,
      createdAt: now,
      actor: 'human-edit',
      summary: `Detected external human edit (${changed.length} file${changed.length > 1 ? 's' : ''})`,
      changedFiles: changed.map((c) => ({ path: c.rel, existedBefore: c.existedBefore, deletedAfter: c.deletedAfter })),
    }, changed.filter((c) => c.existedBefore).map((c) => ({ path: c.rel, content: c.prevContent ?? '' })))

    for (const c of changed) {
      if (c.deletedAfter) {
        this.db.prepare('DELETE FROM tracked_files WHERE rel_path = ?').run(c.rel)
        removeFileSections(this.db, c.rel)
      } else {
        this.db.prepare(`
          INSERT OR REPLACE INTO tracked_files (rel_path, sha256, size_bytes, updated_rev, updated_at, last_content)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(c.rel, c.hash, Buffer.byteLength(c.content, 'utf8'), nextRev, now, c.content)
        syncFileSections(this.db, c.rel, c.content)
      }
    }
    this._pruneSnapshots()
    return { healed: true, revision: nextRev, changedFiles: changed.map((c) => c.rel) }
  }

  _writeSnapshotDir(rev, manifest, backups) {
    const snapDir = join(this.root, 'snapshots', padRev(rev))
    mkdirSync(snapDir, { recursive: true })
    for (const b of backups) {
      atomicWriteFileSync(safeResolveUnder(join(snapDir, 'files'), b.path), b.content)
    }
    atomicWriteFileSync(join(snapDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  }

  _pruneSnapshots() {
    const snapRoot = join(this.root, 'snapshots')
    if (!existsSync(snapRoot)) return
    const dirs = readdirSync(snapRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
      .map((d) => d.name)
      .sort()
    while (dirs.length > this.config.retainSnapshots) {
      rmSync(join(snapRoot, dirs.shift()), { recursive: true, force: true })
    }
  }

  async syncExternalEdits() {
    return this.runExclusive(async () => this._runInImmediateTx(() => this._syncExternalEditsLocked()))
  }

  /** Human-Edit-First atomic commit (§2.4). */
  async commitWrite({ actor = 'system', summary = '', now = new Date().toISOString() } = {}, fn) {
    return this.runExclusive(async () => {
      this._beginImmediateWithRetry()
      let snapDirToClean = null
      try {
        const external = this._syncExternalEditsLocked(now)
        const stagedWrites = new Map()
        const stagedDeletes = new Set()
        let bumpPrivacy = false

        const tx = {
          db: this.db,
          root: this.root,
          revision: this.getRevision(),
          privacyEpoch: this.getPrivacyEpoch(),
          readFile: (relPath) => {
            const norm = normRelPath(relPath)
            if (stagedDeletes.has(norm)) return null
            if (stagedWrites.has(norm)) return stagedWrites.get(norm)
            const abs = safeResolveUnder(this.root, norm)
            return existsSync(abs) ? readFileSync(abs, 'utf8') : null
          },
          writeFile: (relPath, content) => {
            const norm = normRelPath(relPath)
            stagedDeletes.delete(norm)
            stagedWrites.set(norm, String(content))
          },
          deleteFile: (relPath) => {
            const norm = normRelPath(relPath)
            stagedWrites.delete(norm)
            stagedDeletes.add(norm)
          },
          bumpPrivacyEpoch: () => { bumpPrivacy = true },
        }

        const fnResult = await fn(tx)
        const touched = new Set([...stagedWrites.keys(), ...stagedDeletes])
        if (touched.size === 0 && !bumpPrivacy) {
          this.db.exec('COMMIT;')
          return { revision: this.getRevision(), privacyEpoch: this.getPrivacyEpoch(), changedFiles: [], externalHealed: external.healed, result: fnResult }
        }

        const prevRev = this.getRevision()
        const nextRev = this._bumpMetaIntLocked('current_revision')
        const nextEpoch = bumpPrivacy ? this._bumpMetaIntLocked('privacy_epoch') : this.getPrivacyEpoch()

        const changedMeta = []
        const backups = []
        for (const rel of [...touched].sort()) {
          const abs = safeResolveUnder(this.root, rel)
          const existedBefore = existsSync(abs)
          if (existedBefore) backups.push({ path: rel, content: readFileSync(abs, 'utf8') })
          changedMeta.push({ path: rel, existedBefore, deletedAfter: stagedDeletes.has(rel) })
        }

        snapDirToClean = join(this.root, 'snapshots', padRev(nextRev))
        this._writeSnapshotDir(nextRev, {
          revision: nextRev,
          parentRevision: prevRev,
          createdAt: now,
          actor,
          summary,
          privacyBump: bumpPrivacy,
          changedFiles: changedMeta,
        }, backups)

        for (const [rel, content] of stagedWrites.entries()) {
          atomicWriteFileSync(safeResolveUnder(this.root, rel), content)
          if (rel.endsWith('.md')) {
            this.db.prepare(`
              INSERT OR REPLACE INTO tracked_files (rel_path, sha256, size_bytes, updated_rev, updated_at, last_content)
              VALUES (?, ?, ?, ?, ?, ?)
            `).run(rel, sha256(content), Buffer.byteLength(content, 'utf8'), nextRev, now, content)
            syncFileSections(this.db, rel, content)
          }
        }
        for (const rel of stagedDeletes) {
          rmSync(safeResolveUnder(this.root, rel), { force: true })
          if (rel.endsWith('.md')) {
            this.db.prepare('DELETE FROM tracked_files WHERE rel_path = ?').run(rel)
            removeFileSections(this.db, rel)
          }
        }

        this.db.exec('COMMIT;')
        snapDirToClean = null
        this._pruneSnapshots()
        return { revision: nextRev, privacyEpoch: nextEpoch, changedFiles: changedMeta.map((c) => c.path), externalHealed: external.healed, result: fnResult }
      } catch (err) {
        try { this.db.exec('ROLLBACK;') } catch { /* ignore */ }
        if (snapDirToClean) rmSync(snapDirToClean, { recursive: true, force: true })
        throw err
      }
    })
  }

  /** List available snapshot manifests (newest first). */
  listSnapshots(limit = 20) {
    const snapRoot = join(this.root, 'snapshots')
    if (!existsSync(snapRoot)) return []
    const dirs = readdirSync(snapRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
      .map((d) => d.name)
      .sort()
      .reverse()
      .slice(0, limit)
    const out = []
    for (const d of dirs) {
      const mf = join(snapRoot, d, 'manifest.json')
      if (!existsSync(mf)) continue
      try { out.push(JSON.parse(readFileSync(mf, 'utf8'))) } catch { /* skip corrupt */ }
    }
    return out
  }

  /**
   * Millisecond atomic rollback (§2.4, §4.2).
   * - `undo()` undoes the latest snapshot; `undo(targetRev)` rolls back to `targetRev`.
   * Always runs inside `commitWrite` so external edits and concurrent writers are serialized.
   */
  async undo(targetRev = null, { now = new Date().toISOString() } = {}) {
    const isTargeted = targetRev !== null && targetRev !== undefined
    const label = isTargeted ? `Rollback to revision ${targetRev}` : 'Undo latest revision'
    const commit = await this.commitWrite({ actor: 'undo', summary: label, now }, (tx) => {
      const snaps = this.listSnapshots(200)
      if (snaps.length === 0) return { ok: false, reason: 'no_snapshots' }
      const oldest = snaps[snaps.length - 1]
      if (isTargeted && Number(targetRev) < (oldest.parentRevision ?? 0)) {
        return { ok: false, reason: 'snapshot_pruned' }
      }
      const toRevert = isTargeted ? snaps.filter((s) => s.revision > Number(targetRev)) : [snaps[0]]
      if (toRevert.length === 0) return { ok: false, reason: 'nothing_to_undo' }

      const desiredState = new Map()
      for (const snap of toRevert) {
        const snapFilesDir = join(this.root, 'snapshots', padRev(snap.revision), 'files')
        for (const ch of snap.changedFiles ?? []) {
          if (!ch.existedBefore) desiredState.set(ch.path, { delete: true })
          else {
            const backupPath = safeResolveUnder(snapFilesDir, ch.path)
            if (existsSync(backupPath)) desiredState.set(ch.path, { delete: false, content: readFileSync(backupPath, 'utf8') })
          }
        }
      }
      for (const [rel, spec] of desiredState.entries()) {
        if (spec.delete) tx.deleteFile(rel)
        else tx.writeFile(rel, spec.content)
      }
      if (toRevert.some((s) => s.privacyBump)) tx.bumpPrivacyEpoch()
      return { ok: true, revertedCount: toRevert.length }
    })

    if (!commit.result?.ok) return commit.result ?? { ok: false, reason: 'nothing_to_undo' }
    return { ok: true, revision: commit.revision, revertedCount: commit.result.revertedCount, changedFiles: commit.changedFiles }
  }

  /** Rebuild `tracked_files`, `sections`, `sections_fts`, `episodes_idx`, `episodes_fts` from disk. */
  _rebuildAllIndexesLocked(now = new Date().toISOString()) {
    const rev = this.getRevision()
    this.db.exec('DELETE FROM sections_fts; DELETE FROM sections; DELETE FROM tracked_files;')
    for (const rel of walkCuratedMarkdown(this.root)) {
      const content = readFileSync(safeResolveUnder(this.root, rel), 'utf8')
      this.db.prepare(`
        INSERT OR REPLACE INTO tracked_files (rel_path, sha256, size_bytes, updated_rev, updated_at, last_content)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(rel, sha256(content), Buffer.byteLength(content, 'utf8'), rev, now, content)
      syncFileSections(this.db, rel, content)
    }
    rebuildEpisodesIndexLocked(this.root, this.db)
  }

  acquireLease(name, holder, ttlMs = 90_000, now = Date.now()) {
    return this._runInImmediateTx(() => {
      const row = this.db.prepare('SELECT * FROM leases WHERE name = ?').get(name)
      if (row && row.holder !== holder && row.expires_at > now && isPidAlive(row.pid)) {
        return { acquired: false, holder: row.holder, pid: row.pid, expiresAt: row.expires_at }
      }
      const expiresAt = now + Math.max(1000, ttlMs)
      this.db.prepare('INSERT OR REPLACE INTO leases (name, holder, pid, expires_at) VALUES (?, ?, ?, ?)')
        .run(name, holder, process.pid, expiresAt)
      return { acquired: true, holder, pid: process.pid, expiresAt }
    })
  }

  releaseLease(name, holder) {
    return this._runInImmediateTx(() => this.db.prepare('DELETE FROM leases WHERE name = ? AND holder = ?').run(name, holder).changes > 0)
  }

  hasActiveLease(prefixOrName, { excludeHolder = '', now = Date.now() } = {}) {
    const rows = this.db.prepare('SELECT * FROM leases WHERE name = ? OR name LIKE ?').all(prefixOrName, `${prefixOrName}:%`)
    return rows.some((r) => (!excludeHolder || r.holder !== excludeHolder) && r.expires_at > now && isPidAlive(r.pid))
  }
}
