/**
 * v3 coordination plane: the single source of truth for
 *   - current_revision / current_generation pointers,
 *   - one-time captureRequestId tokens,
 *   - compaction capture cursor (idempotency ledger),
 *   - shared activity / agent leases (idle detection across processes),
 *   - dream jobs, cycles and usage accounting.
 *
 * Backed by Node's built-in `node:sqlite` (a hard requirement for v3; there is
 * no silent fallback that would bring back lost updates). All writes that must
 * be consistent use short `BEGIN IMMEDIATE` transactions; long model calls
 * never hold one.
 */

import { randomUUID } from 'node:crypto'
import { nowIso } from '../util.js'
import { hashNormalizedText, stripPrivateSpans } from '../schema/privacy.js'

/** Meta key recording that legacy token text was cleared but compaction is pending. */
const SCRUB_PENDING_META_KEY = 'tokens_text_scrub_pending'
/** Short lock wait used only for best-effort legacy scrub work during open(). */
const SCRUB_BUSY_TIMEOUT_MS = 75
/** Normal connection lock wait restored after the scrub attempt. */
const OPEN_BUSY_TIMEOUT_MS = 10000

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'remember',
  sessionId TEXT NOT NULL,
  messageSeq INTEGER,
  messageHash TEXT,
  quoteHashes TEXT NOT NULL DEFAULT '[]',
  messageText TEXT,
  turn INTEGER,
  issuedAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  usedAt INTEGER,
  usedRevision INTEGER,
  meta TEXT
);
CREATE TABLE IF NOT EXISTS compactions (
  sessionId TEXT NOT NULL,
  compactionId TEXT NOT NULL,
  summarySeq INTEGER,
  detailId TEXT,
  capturedAt INTEGER NOT NULL,
  PRIMARY KEY (sessionId, compactionId)
);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT,
  pid INTEGER,
  sessionId TEXT
);
CREATE INDEX IF NOT EXISTS activity_at ON activity(at);
CREATE TABLE IF NOT EXISTS agent_leases (
  id TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  pid INTEGER,
  sessionId TEXT,
  kind TEXT NOT NULL DEFAULT 'agent',
  acquiredAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL,
  startedAt INTEGER NOT NULL,
  finishedAt INTEGER,
  stages TEXT NOT NULL DEFAULT '[]',
  outcome TEXT,
  usage TEXT,
  revision INTEGER,
  error TEXT
);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  stage TEXT,
  provider TEXT,
  model TEXT,
  inputTokens INTEGER NOT NULL DEFAULT 0,
  outputTokens INTEGER NOT NULL DEFAULT 0,
  cacheTokens INTEGER NOT NULL DEFAULT 0,
  dreamId TEXT
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  stage TEXT,
  status TEXT NOT NULL,
  baseRevision INTEGER,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  maxAttempts INTEGER NOT NULL DEFAULT 3,
  workerId TEXT,
  leaseUntil INTEGER,
  payload TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, createdAt);
`

export class CoordinationError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'CoordinationError'
    this.code = code
    this.details = details
  }
}

export class TokenError extends CoordinationError {
  constructor(message = 'captureRequestId is missing, expired, already used, or does not match this session/message', details = {}) {
    super('not-user-request', message, details)
    this.name = 'TokenError'
  }
}

/**
 * Raised when a `(sessionId, compactionId)` capture ledger claim is already
 * held by another (possibly concurrent) capture. The typed error is thrown
 * inside the Repository commit transaction so the losing commit rolls back
 * completely (staging cleaned, no new revision, no token consumed) and the
 * capture adapter can map it to `{ok:true, status:'duplicate'}`.
 */
export class DuplicateCompactionError extends CoordinationError {
  constructor(sessionId, compactionId, details = {}) {
    super('duplicate-compaction', `compaction ${compactionId} for session ${sessionId} was already captured`, {
      sessionId,
      compactionId,
      ...details,
    })
    this.name = 'DuplicateCompactionError'
    this.sessionId = sessionId
    this.compactionId = compactionId
  }
}

export class Coordination {
  constructor(path, { now = () => Date.now(), DatabaseSyncImpl, readOnly = false } = {}) {
    this.path = path
    this.now = now
    this.db = null
    this.DatabaseSyncImpl = DatabaseSyncImpl
    this.readOnly = readOnly === true
    this.depth = 0
    this._asyncTxnTail = Promise.resolve()
    this.closed = false
  }

  open() {
    if (this.db !== null) return this
    let DatabaseSync = this.DatabaseSyncImpl
    if (DatabaseSync === undefined) {
      try {
        // Hard requirement: if node:sqlite is unavailable the caller must fail
        // loudly (`coordinator-unavailable`) instead of degrading to a lock.
        // eslint-disable-next-line global-require
        const sqlite = requireNodeSqlite()
        DatabaseSync = sqlite.DatabaseSync
      } catch (error) {
        throw new CoordinationError('coordinator-unavailable', `node:sqlite is required for structured-memory v3: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    try {
      let db
      if (this.readOnly) {
        // Read-only diagnostics (dirty check, backup validation) must never
        // create a database, switch journal mode or write pragmas.
        db = new DatabaseSync(this.path, { readOnly: true })
        this.db = db
        this.db.exec('PRAGMA busy_timeout = 10000;')
        return this
      }
      try {
        db = new DatabaseSync(this.path, { timeout: 15000 })
      } catch {
        db = new DatabaseSync(this.path)
      }
      this.db = db
      this.db.exec('PRAGMA busy_timeout = 10000;')
      // Switching the journal mode needs an exclusive lock and can briefly
      // report SQLITE_BUSY even with busy_timeout. If another process already
      // switched to WAL we just keep it; otherwise retry briefly.
      const modeRow = this.db.prepare('PRAGMA journal_mode').get()
      if (String(modeRow?.journal_mode ?? '').toLowerCase() !== 'wal') {
        for (let attempt = 0; ; attempt++) {
          try {
            this.db.exec('PRAGMA journal_mode = WAL;')
            break
          } catch (error) {
            if (attempt >= 40 || !/locked|busy/i.test(String(error?.message ?? error))) throw error
            sleepSync(25)
          }
        }
      }
      this.db.exec('PRAGMA synchronous = FULL;')
      this.db.exec('PRAGMA foreign_keys = ON;')
      for (let attempt = 0; ; attempt++) {
        try {
          this.db.exec(SCHEMA_SQL)
          break
        } catch (error) {
          if (attempt >= 40 || !/locked|busy/i.test(String(error?.message ?? error))) throw error
          sleepSync(25)
        }
      }
      // Privacy migration (P1): older ledgers kept the raw user message in
      // `tokens.messageText`. Clear every legacy value and compact the file so
      // the bytes are gone, not merely overwritten in place. Best-effort: a
      // busy/short-lived lock must never block opening the store.
      this._scrubLegacyTokenText()
    } catch (error) {
      if (error instanceof CoordinationError) throw error
      throw new CoordinationError('coordinator-unavailable', `cannot open coordination db ${this.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return this
  }

  _scrubLegacyTokenText() {
    try {
      const pending = this.getMeta(SCRUB_PENDING_META_KEY, false) === true
      const row = this.db.prepare('SELECT COUNT(*) AS n FROM tokens WHERE messageText IS NOT NULL').get()
      const legacyCount = Number(row?.n ?? 0)
      // Fast path: an already-clean ledger does no checkpoint/VACUUM work.
      if (!pending && legacyCount === 0) return

      try { this.db.exec(`PRAGMA busy_timeout = ${SCRUB_BUSY_TIMEOUT_MS};`) } catch { /* best effort */ }
      try {
        let scrubbed = false
        if (legacyCount > 0) {
          try { this.db.exec('PRAGMA secure_delete = ON') } catch { /* best effort */ }
          // Clear legacy text and persist the retry marker atomically: if the
          // write lock is busy, nothing changes and the next open retries the
          // whole scrub. If it succeeds, a later busy checkpoint cannot lose
          // the marker and strand raw bytes forever.
          this.db.exec('BEGIN IMMEDIATE')
          try {
            this.db.prepare('UPDATE tokens SET messageText = NULL WHERE messageText IS NOT NULL').run()
            this.setMeta(SCRUB_PENDING_META_KEY, true)
            this.db.exec('COMMIT')
            scrubbed = true
          } catch {
            try { this.db.exec('ROLLBACK') } catch { /* already rolled back */ }
            return
          }
        }
        // Check the checkpoint result instead of blindly exec'ing: another
        // connection holding a read snapshot makes this return {busy:1} within
        // the short busy timeout, leaving the marker for a later open.
        const first = this._checkpointTruncate()
        if (!first.clean) return
        // No reader blocks us: compact so old pages/freeblocks cannot retain
        // legacy bytes, then truncate the WAL again and re-check.
        try { this.db.exec('VACUUM') } catch { return }
        const second = this._checkpointTruncate()
        if (!second.clean) return
        // Compaction finished: clear the retry marker.
        if (pending || scrubbed) this.setMeta(SCRUB_PENDING_META_KEY, false)
      } finally {
        try { this.db.exec(`PRAGMA busy_timeout = ${OPEN_BUSY_TIMEOUT_MS};`) } catch { /* best effort */ }
      }
    } catch { /* legacy cleanup must not prevent opening the store */ }
  }

  /**
   * Run `PRAGMA wal_checkpoint(TRUNCATE)` and report its result row. A clean
   * result is `busy === 0` and `log === 0` (the WAL was fully truncated).
   */
  _checkpointTruncate() {
    try {
      const row = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() ?? {}
      const busy = Number(row.busy ?? 0)
      const log = Number(row.log ?? 0)
      const checkpointed = Number(row.checkpointed ?? 0)
      return { busy, log, checkpointed, clean: busy === 0 && log === 0 }
    } catch {
      return { busy: 1, log: 0, checkpointed: 0, clean: false }
    }
  }

  close() {
    if (this.db === null) return
    try {
      this.db.close()
    } finally {
      this.db = null
      this.closed = true
    }
  }

  // -------------------------------------------------------------- transactions

  /**
   * Run `fn` inside a short transaction. If already inside one, simply join it
   * (the outermost caller owns commit/rollback).
   */
  transaction(fn) {
    if (this.depth > 0) {
      this.depth += 1
      try {
        return fn()
      } finally {
        this.depth -= 1
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    this.depth = 1
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch { /* already rolled back */ }
      throw error
    } finally {
      this.depth = 0
    }
  }

  /**
   * Async variant: the write transaction is held across short awaited file
   * operations (fsync + rename + chmod) inside a commit. Long model calls must
   * NEVER run inside this.
   */
  async transactionAsync(fn) {
    if (this.depth > 0) {
      // Never treat a concurrent async caller as a "nested transaction": on a
      // shared connection it would silently join another caller's transaction.
      throw new CoordinationError('nested-transaction', 'transactionAsync cannot join an already-open transaction; serialize async writers with the repository write lock')
    }
    // Serialize async write transactions on this connection. The repository
    // write lock is the primary in-process mutex; this is defence in depth for
    // direct Coordination users.
    const previous = this._asyncTxnTail
    let release
    this._asyncTxnTail = new Promise((resolve) => { release = resolve })
    try {
      await previous
      if (this.depth > 0) {
        throw new CoordinationError('nested-transaction', 'transactionAsync cannot join an already-open transaction; serialize async writers with the repository write lock')
      }
      this.db.exec('BEGIN IMMEDIATE')
      this.depth = 1
      try {
        const result = await fn()
        this.db.exec('COMMIT')
        return result
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } catch { /* already rolled back */ }
        throw error
      } finally {
        this.depth = 0
      }
    } finally {
      release()
    }
  }

  // ---------------------------------------------------------------------- meta

  getMeta(key, fallback = undefined) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
    if (row === undefined) return fallback
    try {
      return JSON.parse(row.value)
    } catch {
      return row.value
    }
  }

  setMeta(key, value) {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value))
  }

  getCurrent() {
    // One statement = one SQLite snapshot: revision and generation can never
    // come from two different commits.
    const rows = this.db.prepare("SELECT key, value FROM meta WHERE key IN ('current_revision', 'current_generation')").all()
    let revision = 0
    let generation = null
    for (const row of rows) {
      let value
      try { value = JSON.parse(row.value) } catch { value = row.value }
      if (row.key === 'current_revision') revision = Number(value) || 0
      else if (row.key === 'current_generation') generation = value === null || value === undefined ? null : Number(value)
    }
    return { revision, generation }
  }

  setCurrent(revision, generation = revision) {
    // Direct callers get the same atomic pointer update as Repository.commit;
    // inside an existing commit transaction this simply joins it.
    this.transaction(() => {
      this.setMeta('current_revision', Number(revision))
      this.setMeta('current_generation', Number(generation))
    })
  }

  // --------------------------------------------------------------------- tokens

  /**
   * Issue a one-time captureRequestId. `quoteHashes` are sha256 digests of the
   * normalised candidate quotes (sentences / the explicit remembered text); the
   * raw message is never stored in the ledger.
   */
  issueToken({
    id = `cr_${randomUUID()}`,
    kind = 'remember',
    sessionId,
    messageSeq = null,
    messageHash = null,
    quoteHashes = [],
    messageText = null,
    turn = null,
    ttlMs = 30 * 60 * 1000,
    meta = null,
    now = this.now(),
  }) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new CoordinationError('schema', 'issueToken requires sessionId')
    }
    const issuedAt = Number(now)
    const expiresAt = issuedAt + Math.max(1, Number(ttlMs))
    const hashes = [...new Set((quoteHashes ?? []).map((item) => String(item)).filter((item) => /^[0-9a-f]{64}$/.test(item)))]
    // `messageText` is intentionally never persisted. The column is kept only
    // for schema compatibility; older values are scrubbed on open. Quote
    // verification uses the hashes below (full message/sentence/clause) and/or
    // messageSeq/messageHash.
    void messageText
    this.db.prepare(`INSERT INTO tokens (id, kind, sessionId, messageSeq, messageHash, quoteHashes, messageText, turn, issuedAt, expiresAt, meta)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, kind, sessionId, messageSeq, messageHash, JSON.stringify(hashes), null, turn, issuedAt, expiresAt, meta === null ? null : JSON.stringify(meta))
    return { id, kind, sessionId, messageSeq, messageHash, quoteHashes: hashes, turn, issuedAt, expiresAt }
  }

  getToken(id) {
    const row = this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(String(id))
    if (row === undefined) return null
    return { ...row, quoteHashes: safeJson(row.quoteHashes, []) }
  }

  listTokens({ sessionId, since = 0 } = {}) {
    const rows = sessionId === undefined
      ? this.db.prepare('SELECT * FROM tokens WHERE issuedAt >= ? ORDER BY issuedAt DESC').all(Number(since))
      : this.db.prepare('SELECT * FROM tokens WHERE sessionId = ? AND issuedAt >= ? ORDER BY issuedAt DESC').all(sessionId, Number(since))
    return rows.map((row) => ({ ...row, quoteHashes: safeJson(row.quoteHashes, []) }))
  }

  /**
   * Validate and consume a token. MUST run inside the same transaction that
   * advances current_revision so consumption and commit are atomic.
   *
   * @param {string} id
   * @param {{sessionId: string, quote?: string, messageSeq?: number, messageHash?: string, revision: number, now?: number}} binding
   */
  consumeToken(id, binding) {
    if (typeof id !== 'string' || id.length === 0) throw new TokenError('captureRequestId is required')
    const now = binding.now ?? this.now()
    const row = this.getToken(id)
    if (row === null) throw new TokenError('unknown captureRequestId')
    if (row.usedAt !== null && row.usedAt !== undefined) throw new TokenError('captureRequestId was already used')
    if (Number(row.expiresAt) <= Number(now)) throw new TokenError('captureRequestId has expired')
    if (row.sessionId !== binding.sessionId) throw new TokenError('captureRequestId is bound to a different session')
    let quoteOk = false
    if (typeof binding.quote === 'string' && binding.quote.trim().length > 0) {
      // Strip private spans defensively so a public clause quoted together with
      // a hidden span still hashes to the same public candidate.
      const quoteHash = hashNormalizedText(stripPrivateSpans(binding.quote).text)
      if (row.messageHash !== null && row.messageHash === quoteHash) quoteOk = true
      else if (Array.isArray(row.quoteHashes) && row.quoteHashes.includes(quoteHash)) quoteOk = true
    }
    const seqOk = Number.isInteger(binding.messageSeq) && Number.isInteger(row.messageSeq) && binding.messageSeq === row.messageSeq
    const hashOk = typeof binding.messageHash === 'string' && row.messageHash !== null && binding.messageHash === row.messageHash
    if (!quoteOk && !seqOk && !hashOk) {
      throw new TokenError('remember must cite the bound user message (quote or messageSeq/messageHash)')
    }
    this.db.prepare('UPDATE tokens SET usedAt = ?, usedRevision = ?, messageText = NULL WHERE id = ? AND usedAt IS NULL')
      .run(Number(now), Number(binding.revision), id)
    return { id: row.id, kind: row.kind, sessionId: row.sessionId }
  }

  purgeExpiredTokens({ now = this.now(), keepUsedForMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
    this.db.prepare('DELETE FROM tokens WHERE expiresAt < ? AND (usedAt IS NULL OR usedAt < ?)').run(Number(now) - keepUsedForMs, Number(now))
  }

  /** Delete all one-time tokens (privacy purge). */
  clearTokens() {
    this.db.exec('DELETE FROM tokens')
  }

  // ------------------------------------------------------------ compaction cursor

  hasCompaction(sessionId, compactionId) {
    const row = this.db.prepare('SELECT 1 AS hit FROM compactions WHERE sessionId = ? AND compactionId = ?').get(sessionId, compactionId)
    return row !== undefined
  }

  /** Return the ledger row for one capture, or null. */
  getCompaction(sessionId, compactionId) {
    const row = this.db.prepare('SELECT * FROM compactions WHERE sessionId = ? AND compactionId = ?').get(sessionId, compactionId)
    return row === undefined ? null : { ...row }
  }

  /** All capture ledger rows (operator backfill / diagnostics). */
  listAllCompactions() {
    return this.db.prepare('SELECT * FROM compactions ORDER BY capturedAt ASC, sessionId ASC, compactionId ASC').all().map((row) => ({ ...row }))
  }

  /**
   * Atomically claim a capture ledger row. `INSERT ... ON CONFLICT DO NOTHING`
   * never overwrites an existing row, so the winner's `detailId` stays
   * authoritative. Returns true when this caller inserted the row, false when
   * the compaction was already claimed.
   *
   * Capture commits call this from inside `Repository._commit`'s transaction
   * (through the `coordinationWrite` hook) so the claim and the generation
   * publish are one atomic unit.
   */
  claimCompaction(sessionId, compactionId, detailId = null, { summarySeq = null, capturedAt = this.now() } = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof compactionId !== 'string' || compactionId.length === 0) {
      throw new CoordinationError('schema', 'claimCompaction requires sessionId and compactionId')
    }
    const info = this.db.prepare(`INSERT INTO compactions (sessionId, compactionId, summarySeq, detailId, capturedAt)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(sessionId, compactionId) DO NOTHING`)
      .run(sessionId, compactionId, summarySeq, detailId, Number(capturedAt))
    return Number(info.changes) > 0
  }

  /** Like claimCompaction, but throws a typed duplicate error when already held. */
  claimCompactionOrThrow(sessionId, compactionId, detailId = null, options = {}) {
    const claimed = this.claimCompaction(sessionId, compactionId, detailId, options)
    if (!claimed) throw new DuplicateCompactionError(sessionId, compactionId)
    return true
  }

  /**
   * Move an existing ledger row's detailId to a newly appended detail (C2
   * backfill). When `expectedDetailId` is supplied the update is a compare-and-
   * swap (`detailId IS expected`; NULL-safe) and returns false when another
   * writer already changed it. Used inside the same commit transaction as the
   * appended primary L1 so a concurrent retry cannot append twice.
   */
  updateCompactionDetail(sessionId, compactionId, detailId, { expectedDetailId, summarySeq, capturedAt = this.now() } = {}) {
    const hasExpected = expectedDetailId !== undefined
    const sql = hasExpected
      ? `UPDATE compactions SET detailId = ?, capturedAt = ? WHERE sessionId = ? AND compactionId = ? AND detailId IS ?`
      : `UPDATE compactions SET detailId = ?, capturedAt = ? WHERE sessionId = ? AND compactionId = ?`
    const params = [detailId, Number(capturedAt), sessionId, compactionId]
    if (hasExpected) params.push(expectedDetailId === null ? null : expectedDetailId)
    const info = this.db.prepare(sql).run(...params)
    if (Number(info.changes) === 0) return false
    if (summarySeq !== undefined && summarySeq !== null) {
      this.db.prepare('UPDATE compactions SET summarySeq = ? WHERE sessionId = ? AND compactionId = ?').run(summarySeq, sessionId, compactionId)
    }
    return true
  }

  recordCompaction({ sessionId, compactionId, summarySeq = null, detailId = null, capturedAt = this.now() }) {
    // Legacy upsert kept for migration/tests. Capture commits must use
    // `claimCompaction` (fresh) or `updateCompactionDetail` (backfill) so they
    // never overwrite a winning detailId.
    this.db.prepare(`INSERT INTO compactions (sessionId, compactionId, summarySeq, detailId, capturedAt)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(sessionId, compactionId) DO UPDATE SET summarySeq = excluded.summarySeq, detailId = excluded.detailId`)
      .run(sessionId, compactionId, summarySeq, detailId, Number(capturedAt))
  }

  listCompactions(sessionId) {
    return this.db.prepare('SELECT * FROM compactions WHERE sessionId = ? ORDER BY capturedAt ASC').all(sessionId)
  }

  getCaptureCursor(sessionId) {
    const meta = this.getMeta(`capture_cursor:${sessionId}`, null)
    return meta !== null && typeof meta === 'object' ? meta : { lastSeq: 0, lastCompactionId: null }
  }

  setCaptureCursor(sessionId, cursor) {
    this.setMeta(`capture_cursor:${sessionId}`, cursor)
  }

  /**
   * Persistent catch-up pass cursor (C3). Stored separately per listing source
   * (`sessionQuery` / `sessionPersistence`) so paging with an explicit
   * session limit resumes across calls/restarts and an unordered listing never
   * loses an older session. Shape: `{version, scannedIds, complete, total, updatedAt}`.
   */
  getCatchUpCursor(source = 'default') {
    const cursor = this.getMeta(`capture_cursor:catchup:${source}`, null)
    return cursor !== null && typeof cursor === 'object' ? cursor : { version: 1, scannedIds: [], complete: true, total: 0, updatedAt: null }
  }

  setCatchUpCursor(source, cursor) {
    this.setMeta(`capture_cursor:catchup:${source}`, cursor)
  }

  getDreamCursor() {
    const cursor = this.getMeta('dream_cursor', null)
    return cursor !== null && typeof cursor === 'object'
      ? { processedDetailIds: [], processedKeyIds: [], processedExperienceIds: [], revision: 0, at: null, ...cursor }
      : { processedDetailIds: [], processedKeyIds: [], processedExperienceIds: [], revision: 0, at: null }
  }

  setDreamCursor(cursor) {
    this.setMeta('dream_cursor', cursor)
  }

  /**
   * Atomic read-modify-write of the dream cursor.
   *
   * The runner, accept and reject all advance the cursor for different stages
   * and can interleave (e.g. the user accepts a review while a dream cycle is
   * waiting on the model). Writing a snapshot captured earlier would drop the
   * other writer's processed ids and re-propose inputs that were already
   * resolved. Every writer must therefore merge against the LATEST cursor
   * inside one `BEGIN IMMEDIATE` transaction.
   *
   * `mutator(latestCursor)` returns the next cursor (or null/undefined to leave
   * it unchanged); the transaction is shared with other synchronous users of
   * this connection and serialised across processes by SQLite.
   */
  mutateDreamCursor(mutator) {
    if (typeof mutator !== 'function') {
      throw new CoordinationError('schema', 'mutateDreamCursor requires a function')
    }
    return this.transaction(() => {
      const current = this.getDreamCursor()
      const next = mutator({
        ...current,
        processedDetailIds: [...(current.processedDetailIds ?? [])],
        processedKeyIds: [...(current.processedKeyIds ?? [])],
        processedExperienceIds: [...(current.processedExperienceIds ?? [])],
      })
      if (next === null || next === undefined) return current
      this.setDreamCursor(next)
      return next
    })
  }

  /**
   * Union `ids` into one processed-* cursor list, preserving every id another
   * writer added meanwhile (merge-safe by construction). Returns the new
   * cursor (or the current one when nothing changed).
   */
  markDreamInputsProcessed(cursorKey, ids, { revision = null, at = null, limit = 20000 } = {}) {
    const allowed = ['processedDetailIds', 'processedKeyIds', 'processedExperienceIds']
    if (!allowed.includes(cursorKey)) {
      throw new CoordinationError('schema', `markDreamInputsProcessed: unknown cursor key ${String(cursorKey)}`)
    }
    const incoming = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id.length > 0) : []
    if (incoming.length === 0) return this.getDreamCursor()
    return this.mutateDreamCursor((cursor) => {
      const set = new Set(cursor[cursorKey] ?? [])
      for (const id of incoming) set.add(id)
      let list = [...set]
      if (list.length > limit) list = list.slice(-limit)
      const next = { ...cursor, [cursorKey]: list }
      const rev = Number(revision)
      if (Number.isFinite(rev) && rev > 0) next.revision = Math.max(rev, Number(cursor.revision) || 0)
      if (at !== null && at !== undefined) next.at = at
      return next
    })
  }

  // ------------------------------------------------------------ activity / leases

  touchActivity({ at = this.now(), kind = 'turn', pid = process.pid, sessionId = null } = {}) {
    this.db.prepare('INSERT INTO activity (at, kind, pid, sessionId) VALUES (?, ?, ?, ?)').run(Number(at), kind, pid, sessionId)
    // keep a bounded recent window; the oldest rows cannot affect idle decisions
    this.db.prepare('DELETE FROM activity WHERE at < ?').run(Number(at) - 7 * 24 * 60 * 60 * 1000)
  }

  lastActivity({ excludePid = null } = {}) {
    const row = excludePid === null
      ? this.db.prepare('SELECT MAX(at) AS last FROM activity').get()
      : this.db.prepare('SELECT MAX(at) AS last FROM activity WHERE pid != ?').get(excludePid)
    return row?.last === undefined || row?.last === null ? 0 : Number(row.last)
  }

  acquireLease({ holder, kind = 'agent', sessionId = null, ttlMs = 60 * 1000, pid = process.pid, now = this.now() }) {
    const id = `lease_${randomUUID()}`
    this.db.prepare(`INSERT INTO agent_leases (id, holder, pid, sessionId, kind, acquiredAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, holder, pid, sessionId, kind, Number(now), Number(now) + Math.max(1000, Number(ttlMs)))
    return { id, holder, kind, sessionId, pid, acquiredAt: Number(now), expiresAt: Number(now) + Math.max(1000, Number(ttlMs)) }
  }

  renewLease(id, { ttlMs = 60 * 1000, now = this.now() } = {}) {
    this.db.prepare('UPDATE agent_leases SET expiresAt = ? WHERE id = ?').run(Number(now) + Math.max(1000, Number(ttlMs)), id)
  }

  releaseLease(id) {
    this.db.prepare('DELETE FROM agent_leases WHERE id = ?').run(id)
  }

  activeLeases({ now = this.now(), kind = null } = {}) {
    const rows = kind === null
      ? this.db.prepare('SELECT * FROM agent_leases WHERE expiresAt > ?').all(Number(now))
      : this.db.prepare('SELECT * FROM agent_leases WHERE expiresAt > ? AND kind = ?').all(Number(now), kind)
    return rows
  }

  purgeExpiredLeases({ now = this.now() } = {}) {
    this.db.prepare('DELETE FROM agent_leases WHERE expiresAt <= ?').run(Number(now))
  }

  // -------------------------------------------------------------- cycles / usage

  recordCycle({ trigger = 'manual', startedAt, finishedAt = null, stages = [], outcome = null, usage = null, revision = null, error = null }) {
    const info = this.db.prepare(`INSERT INTO cycles (trigger, startedAt, finishedAt, stages, outcome, usage, revision, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(trigger, Number(startedAt), finishedAt === null ? null : Number(finishedAt), JSON.stringify(stages), outcome, usage === null ? null : JSON.stringify(usage), revision, error)
    return Number(info.lastInsertRowid)
  }

  finishCycle(id, { finishedAt = this.now(), stages = [], outcome = null, usage = null, revision = null, error = null } = {}) {
    this.db.prepare('UPDATE cycles SET finishedAt = ?, stages = ?, outcome = ?, usage = ?, revision = ?, error = ? WHERE id = ?')
      .run(Number(finishedAt), JSON.stringify(stages), outcome, usage === null ? null : JSON.stringify(usage), revision, error, Number(id))
  }

  countCyclesSince(since, { trigger = null } = {}) {
    const row = trigger === null
      ? this.db.prepare('SELECT COUNT(*) AS n FROM cycles WHERE startedAt >= ?').get(Number(since))
      : this.db.prepare('SELECT COUNT(*) AS n FROM cycles WHERE startedAt >= ? AND trigger = ?').get(Number(since), trigger)
    return Number(row?.n ?? 0)
  }

  lastCycle() {
    const row = this.db.prepare('SELECT * FROM cycles ORDER BY startedAt DESC LIMIT 1').get()
    if (row === undefined) return null
    return { ...row, stages: safeJson(row.stages, []), usage: row.usage === null ? null : safeJson(row.usage, null) }
  }

  addUsage({ at = this.now(), stage = null, provider = null, model = null, inputTokens = 0, outputTokens = 0, cacheTokens = 0, dreamId = null }) {
    this.db.prepare(`INSERT INTO usage (at, stage, provider, model, inputTokens, outputTokens, cacheTokens, dreamId)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(Number(at), stage, provider, model, Math.max(0, Math.round(Number(inputTokens) || 0)), Math.max(0, Math.round(Number(outputTokens) || 0)), Math.max(0, Math.round(Number(cacheTokens) || 0)), dreamId)
  }

  usageSince(since) {
    const row = this.db.prepare('SELECT COALESCE(SUM(inputTokens),0) AS inputTokens, COALESCE(SUM(outputTokens),0) AS outputTokens, COALESCE(SUM(cacheTokens),0) AS cacheTokens, COUNT(*) AS calls FROM usage WHERE at >= ?').get(Number(since))
    return { inputTokens: Number(row?.inputTokens ?? 0), outputTokens: Number(row?.outputTokens ?? 0), cacheTokens: Number(row?.cacheTokens ?? 0), calls: Number(row?.calls ?? 0) }
  }

  // ----------------------------------------------------------------------- jobs

  insertJob({ id, kind = 'dream', stage = null, status = 'queued', baseRevision = null, payload = null, maxAttempts = 3, now = this.now() }) {
    const at = Number(now)
    this.db.prepare(`INSERT INTO jobs (id, kind, stage, status, baseRevision, createdAt, updatedAt, attempts, maxAttempts, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`)
      .run(id, kind, stage, status, baseRevision, at, at, maxAttempts, payload === null ? null : JSON.stringify(payload))
    return this.getJob(id)
  }

  rowToJob(row) {
    if (row === undefined || row === null) return null
    return { ...row, payload: row.payload === null ? null : safeJson(row.payload, null) }
  }

  getJob(id) {
    return this.rowToJob(this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(String(id)))
  }

  listJobs({ status = null, kind = null, limit = 100 } = {}) {
    let sql = 'SELECT * FROM jobs WHERE 1=1'
    const params = []
    if (status !== null) { sql += ' AND status = ?'; params.push(status) }
    if (kind !== null) { sql += ' AND kind = ?'; params.push(kind) }
    sql += ' ORDER BY createdAt DESC LIMIT ?'
    params.push(Number(limit))
    return this.db.prepare(sql).all(...params).map((row) => this.rowToJob(row))
  }

  updateJob(id, patch = {}) {
    const allowed = ['status', 'stage', 'baseRevision', 'attempts', 'workerId', 'leaseUntil', 'payload', 'error', 'updatedAt']
    const fields = []
    const params = []
    for (const [key, value] of Object.entries(patch)) {
      if (!allowed.includes(key)) continue
      fields.push(`${key} = ?`)
      params.push(key === 'payload' ? JSON.stringify(value) : value)
    }
    if (fields.length === 0) return this.getJob(id)
    params.push(String(id))
    this.db.prepare(`UPDATE jobs SET ${fields.join(', ')} WHERE id = ?`).run(...params)
    return this.getJob(id)
  }

  /** Atomically claim the oldest queued job; returns null when the queue is empty. */
  claimNextJob({ workerId, leaseMs = 120000, now = this.now(), kind = null } = {}) {
    return this.transaction(() => {
      const row = kind === null
        ? this.db.prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY createdAt ASC, id ASC LIMIT 1").get()
        : this.db.prepare("SELECT * FROM jobs WHERE status = 'queued' AND kind = ? ORDER BY createdAt ASC, id ASC LIMIT 1").get(kind)
      if (row === undefined) return null
      const job = this.rowToJob(row)
      this.updateJob(job.id, {
        status: 'running',
        workerId: workerId ?? `worker_${process.pid}`,
        leaseUntil: Number(now) + Number(leaseMs),
        attempts: Number(job.attempts) + 1,
        updatedAt: Number(now),
        error: null,
      })
      return this.getJob(job.id)
    })
  }

  /**
   * Extend a running job's lease if `workerId` still owns it. Returns false
   * when the job is no longer running for that worker (stolen / terminal).
   * The runner calls this together with `renewDreamLock` on every heartbeat so
   * a long model stage is never mistaken for a stale one.
   */
  renewJobLease(id, { workerId = null, leaseMs = null, leaseUntil = null, now = this.now() } = {}) {
    const at = Number(now)
    const until = leaseUntil !== null && leaseUntil !== undefined
      ? Number(leaseUntil)
      : at + Math.max(1, Number(leaseMs) || 0)
    let info
    if (workerId === null || workerId === undefined) {
      info = this.db.prepare("UPDATE jobs SET leaseUntil = ?, updatedAt = ? WHERE id = ? AND status = 'running'")
        .run(until, at, String(id))
    } else {
      info = this.db.prepare("UPDATE jobs SET leaseUntil = ?, updatedAt = ? WHERE id = ? AND status = 'running' AND workerId = ?")
        .run(until, at, String(id), String(workerId))
    }
    return Number(info.changes) > 0
  }

  /**
   * Jobs that are actually running under a live worker right now. A dead
   * worker pid is never "live" even when its lease has not expired yet.
   * Jobs with an unknown worker-id format fall back to the lease TTL (we
   * cannot prove the holder is gone, so we do not steal a live lease).
   */
  liveRunningJobs({ now = this.now(), pidAlive = defaultPidAlive } = {}) {
    const at = Number(now)
    return this.db.prepare("SELECT * FROM jobs WHERE status = 'running' ORDER BY createdAt ASC, id ASC").all()
      .map((row) => this.rowToJob(row))
      .filter((row) => isLiveRunningJob(row, { now: at, pidAlive }))
  }

  /**
   * Number of live running jobs. Queued jobs (including crash-recovered ones)
   * are pending work, not blockers: the scheduler lets a tick claim them.
   */
  activeJobCount(options = {}) {
    return this.liveRunningJobs(options).length
  }

  /** Number of queued jobs waiting to be claimed. */
  queuedJobCount() {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'").get()
    return Number(row?.n ?? 0)
  }

  /**
   * Recovery of jobs left `running` after a process exit / OOM kill.
   *
   * A running job is recovered (requeued, or failed once maxAttempts is
   * exhausted) whenever:
   *   - its worker pid is provably dead, regardless of the lease TTL, or
   *   - its lease has expired (covers unknown worker-id formats and pid reuse
   *     where the dead pid now belongs to an unrelated live process).
   *
   * A live pid holding a live lease is never stolen. Queued jobs are left
   * untouched. Both `worker_<pid>` and `dream-runner:<pid>:<nonce>` are parsed.
   */
  recoverInflightJobs({ now = this.now(), pidAlive = defaultPidAlive } = {}) {
    const at = Number(now)
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM jobs WHERE status = 'running'").all()
      let recovered = 0
      for (const row of rows) {
        const leaseLive = jobLeaseLive(row, at)
        const workerDead = jobWorkerDead(row, pidAlive)
        if (leaseLive && !workerDead) continue
        if (Number(row.attempts) >= Number(row.maxAttempts)) {
          this.updateJob(row.id, { status: 'failed', error: row.error ?? 'recovered after repeated interruption', updatedAt: at, workerId: null, leaseUntil: null })
        } else {
          this.updateJob(row.id, { status: 'queued', updatedAt: at, workerId: null, leaseUntil: null })
        }
        recovered += 1
      }
      return recovered
    })
  }

  /** Clear job/cycle/usage/activity state for privacy purge or reset. */
  clearRuntimeState() {
    this.transaction(() => {
      this.db.exec('DELETE FROM jobs')
      this.db.exec('DELETE FROM cycles')
      this.db.exec('DELETE FROM usage')
      this.db.exec('DELETE FROM activity')
      this.db.exec('DELETE FROM agent_leases')
      this.db.exec('DELETE FROM compactions')
      this.db.exec('DELETE FROM tokens')
    })
  }
}

function safeJson(text, fallback) {
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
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

const WORKER_PID_PATTERNS = [
  /^worker_(\d+)(?=$|[:_-])/,
  /^dream-runner:(\d+)(?=$|:)/,
]

/**
 * Extract the owning pid from a job worker id. Recognizes the generic
 * `worker_<pid>` format and the runner's `dream-runner:<pid>:<nonce>` holder.
 * Unknown formats return null and are governed by the lease TTL alone.
 */
export function workerPidOf(workerId) {
  if (typeof workerId !== 'string' || workerId.length === 0) return null
  for (const pattern of WORKER_PID_PATTERNS) {
    const match = pattern.exec(workerId)
    if (match === null) continue
    const pid = Number(match[1])
    if (Number.isInteger(pid) && pid > 0) return pid
  }
  return null
}

function jobLeaseLive(row, now) {
  const leaseUntil = row?.leaseUntil
  return leaseUntil !== null && leaseUntil !== undefined && Number(leaseUntil) > Number(now)
}

/** True only when the worker-id encodes a pid that the caller says is gone. */
function jobWorkerDead(row, pidAlive) {
  const pid = workerPidOf(row?.workerId)
  if (pid === null) return false
  try {
    return pidAlive(pid) !== true
  } catch {
    return false
  }
}

/**
 * A job counts as a live running blocker only when it is `running`, its lease
 * is unexpired, and its worker pid (when known) is alive.
 */
function isLiveRunningJob(row, { now, pidAlive }) {
  if (row?.status !== 'running') return false
  if (!jobLeaseLive(row, now)) return false
  return !jobWorkerDead(row, pidAlive)
}

let nodeSqliteCache = null
function requireNodeSqlite() {
  if (nodeSqliteCache !== null) return nodeSqliteCache
  // Synchronous import via process.getBuiltinModule when available; fall back to createRequire.
  if (typeof process.getBuiltinModule === 'function') {
    const mod = process.getBuiltinModule('node:sqlite')
    if (mod !== undefined && mod !== null) {
      nodeSqliteCache = mod
      return mod
    }
  }
  try {
    const { createRequire } = getCreateRequire()
    const mod = createRequire(import.meta.url)('node:sqlite')
    if (mod !== undefined && mod !== null) {
      nodeSqliteCache = mod
      return mod
    }
  } catch { /* handled below */ }
  throw new Error('node:sqlite builtin module is not available in this Node runtime')
}

let createRequireCache = null
function getCreateRequire() {
  if (createRequireCache !== null) return createRequireCache
  // Dynamic import is async, so use a tiny synchronous shim through process.binding is not portable.
  // Node >= 22 exposes createRequire from node:module; requiring node:module in ESM via getBuiltinModule.
  if (typeof process.getBuiltinModule === 'function') {
    createRequireCache = process.getBuiltinModule('node:module')
    return createRequireCache
  }
  throw new Error('node:module is not available')
}

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4))
function sleepSync(ms) {
  Atomics.wait(sleepBuffer, 0, 0, ms)
}

export { nowIso }
