/**
 * Transactional repository for the v3 four-layer store.
 *
 * Core commit protocol (plan §4.1):
 *   1. outside any transaction: read the current generation, clone it, let the
 *      caller mutate the clone, validate invariants, write + fsync a staging
 *      generation;
 *   2. inside one short `BEGIN IMMEDIATE` transaction: re-read current_revision
 *      (CAS against the caller's baseRevision), consume the one-time token if
 *      one is required, publish the staging dir (exclusive rename after moving
 *      a stale unreferenced target to quarantine), update the pointer, COMMIT.
 *
 * A crash after publish but before COMMIT leaves an unreferenced generation
 * that the next startup quarantines; the pointer never moved, and the token was
 * not consumed. A crash after COMMIT has a complete published generation and a
 * consumed token. Readers only ever trust the coordination.db pointer.
 */

import { mkdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { clone, deepEqual, nowIso } from '../util.js'
import { ensureConfig } from '../config.js'
import { emptyStore, validateStore, repairLegacyStore, isAllowedDetailEdit } from '../schema/invariants.js'
import { hashNormalizedText, normalizeMemoryText, sha256Hex, quoteHashesForText, stripPrivateSpans } from '../schema/privacy.js'
import { Coordination, CoordinationError, DuplicateCompactionError, TokenError } from './coordination.js'
import {
  readGeneration, writeStagingGeneration, publishGeneration, publishGenerationSync, quarantineDirectory,
  cleanupOrphans, cleanupOrphansSync, createBackup, listBackups, restoreBackup, pruneBackups,
  listGenerationRevisions, listGenerationRevisionsSync, removeGenerationSync,
  validateBackupSync, generationDirOf, generationsDirOf,
  indexDirOf, dreamsDirOf, capturesDirOf, locksDirOf, backupDirOf, quarantineDirOf,
  indexFileOf, manifestDigest, GenerationError,
} from './generations.js'

export class RepositoryError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'RepositoryError'
    this.code = code
    this.details = details
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export class StaleRevisionError extends RepositoryError {
  constructor(baseRevision, currentRevision) {
    super('stale-revision', `baseRevision ${baseRevision} is stale; current revision is ${currentRevision}`, { baseRevision, currentRevision })
    this.name = 'StaleRevisionError'
    this.baseRevision = baseRevision
    this.currentRevision = currentRevision
  }
}

export class ValidationError extends RepositoryError {
  constructor(errors, message) {
    super('invariant-violation', message ?? `store validation failed: ${errors.map((item) => item.code).join(', ')}`, { errors })
    this.name = 'ValidationError'
    this.errors = errors
  }
}

export class Repository {
  constructor({ root, config, coordination, now = () => Date.now() }) {
    this.root = root
    this.config = config
    this.now = now
    this.coordination = coordination
    this.closed = false
    // In-process async write mutex: serializes the whole read → stage → SQLite
    // transaction → prune sequence for this Repository instance. Unlike the
    // old shared `depth` check, a second caller waits instead of joining the
    // first caller's open transaction and losing its update.
    this._writeTail = Promise.resolve()
  }

  async _withWriteLock(fn) {
    const previous = this._writeTail
    let release
    this._writeTail = new Promise((resolve) => { release = resolve })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }

  // ------------------------------------------------------------------ reading

  async currentRevision() {
    return this.coordination.getCurrent().revision
  }

  _emptyCurrent() {
    return { revision: 0, generation: 0, manifest: null, store: emptyStore() }
  }

  async readCurrent() {
    for (let attempt = 0; attempt < 8; attempt++) {
      const { revision, generation } = this.coordination.getCurrent()
      if (!Number.isFinite(revision) || revision <= 0 || generation === null) return this._emptyCurrent()
      let loaded
      try {
        loaded = await readGeneration(this.root, generation)
      } catch (error) {
        // Retention may prune the generation we just read the pointer for
        // while we await the files. If the pointer has advanced, simply retry
        // against the new generation; only report corruption when the pointer
        // still names the missing generation.
        if (error instanceof GenerationError) {
          const now = this.coordination.getCurrent()
          if ((Number(now.revision) !== Number(revision) || Number(now.generation) !== Number(generation)) && attempt < 7) continue
          throw new RepositoryError('corrupt-current-generation', `${error.code}: ${error.message}`, { revision: generation })
        }
        throw error
      }
      if (Number(loaded.manifest.revision) !== Number(revision)) {
        const now = this.coordination.getCurrent()
        if ((Number(now.revision) !== Number(revision) || Number(now.generation) !== Number(generation)) && attempt < 7) continue
        throw new RepositoryError('pointer-mismatch', `coordination current_revision ${revision} but generation manifest revision ${loaded.manifest.revision}`)
      }
      return { revision, generation, manifest: loaded.manifest, store: loaded.store }
    }
    throw new RepositoryError('corrupt-current-generation', 'current generation kept changing while it was being read')
  }

  async readRevision(revision) {
    if (Number(revision) === 0) return this._emptyCurrent()
    const loaded = await readGeneration(this.root, revision)
    return { revision: Number(revision), generation: Number(revision), manifest: loaded.manifest, store: loaded.store }
  }

  async listRevisions() {
    return listGenerationRevisions(this.root)
  }

  // ---------------------------------------------------------------- committing

  /**
   * Atomically mutate the current store into a new revision.
   *
   * @param {(draft: object, ctx: {revision:number, now:number, config:object, repo:Repository}) => void|Promise<void>} mutate
   * @param {object} [options]
   * @param {number} [options.baseRevision] CAS precondition (defaults to current at call time)
   * @param {string} [options.reason] audit reason stored in the manifest
   * @param {{id:string, sessionId:string, quote?:string, messageSeq?:number, messageHash?:string}} [options.token]
   *        one-time captureRequestId to consume in the same transaction
   * @param {boolean} [options.allowDetailMutation] only privacy purge / operator rollback may edit L1
   * @param {number} [options.revertedTo] target revision for rollbacks
   * @param {string} [options.createdBy]
   * @param {number} [options.now]
   * @param {(coordination: Coordination, ctx: {revision:number, baseRevision:number, now:number, store:object}) => void} [options.coordinationWrite]
   *        Synchronous hook executed inside the same SQLite transaction as the
   *        CAS check and generation publish, after the CAS check and before
   *        publish/setCurrent. Throwing aborts the commit: the SQLite
   *        transaction rolls back (token not consumed, ledger write undone),
   *        the staged generation is removed and no revision is produced. Used
   *        by C1 capture to claim the `(sessionId, compactionId)` ledger row
   *        atomically with the generation that contains its L1 detail. Only
   *        invoked when a new revision is actually committed.
   */
  async commit(mutate, options = {}) {
    return this._withWriteLock(() => this._commit(mutate, options))
  }

  /**
   * Apply coordination meta entries atomically (no new generation). Used for
   * migration checkpoints/fingerprints that must be in the same transaction as
   * the generation commit — and for metadata-only reimport updates.
   */
  async setCoordinationMeta(entries, { baseRevision } = {}) {
    return this._withWriteLock(() => this._setCoordinationMetaUnlocked(entries, baseRevision))
  }

  _setCoordinationMetaUnlocked(entries, baseRevision) {
    if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
      throw new RepositoryError('schema', 'setCoordinationMeta requires a plain object')
    }
    return this.coordination.transaction(() => {
      const live = this.coordination.getCurrent()
      if (baseRevision !== undefined && baseRevision !== null && Number(baseRevision) !== Number(live.revision)) {
        throw new StaleRevisionError(Number(baseRevision), Number(live.revision))
      }
      for (const [key, value] of Object.entries(entries)) {
        if (typeof key !== 'string' || key.length === 0) throw new RepositoryError('schema', 'coordination meta key must be a non-empty string')
        this.coordination.setMeta(key, value)
      }
      return { revision: live.revision, keys: Object.keys(entries) }
    })
  }

  async _commit(mutate, options = {}) {
    if (this.closed) throw new RepositoryError('closed', 'repository is closed')
    const now = options.now ?? this.now()
    if (options.coordinationMeta !== undefined && options.coordinationMeta !== null) {
      if (typeof options.coordinationMeta !== 'object' || Array.isArray(options.coordinationMeta)) {
        throw new RepositoryError('schema', 'coordinationMeta must be a plain object')
      }
      for (const key of Object.keys(options.coordinationMeta)) {
        if (typeof key !== 'string' || key.length === 0) throw new RepositoryError('schema', 'coordination meta key must be a non-empty string')
      }
    }
    if (options.coordinationWrite !== undefined && options.coordinationWrite !== null && typeof options.coordinationWrite !== 'function') {
      throw new RepositoryError('schema', 'coordinationWrite must be a function')
    }
    const current = await this.readCurrent()
    const baseRevision = options.baseRevision === undefined ? current.revision : Number(options.baseRevision)
    if (baseRevision !== current.revision) throw new StaleRevisionError(baseRevision, current.revision)

    // Legacy-store repair: if the store on disk was written by pre-B3-A code
    // and no longer satisfies today's evidence rules, repair the BASE before
    // applying the caller's mutation. Only evidence-related fixups are
    // performed (repairLegacyStore re-validates the whole store afterwards),
    // so genuinely corrupt stores and invalid new mutations still throw.
    let baseStore = current.store
    let legacyRepair = null
    if (options.skipValidation !== true) {
      const baseValidation = validateStore(baseStore, { config: this.config })
      if (!baseValidation.ok) {
        const repair = repairLegacyStore(baseStore, { config: this.config, now })
        if (repair.ok && repair.changed) {
          baseStore = repair.store
          legacyRepair = repair.report
        }
      }
    }

    let draft = clone(baseStore)
    for (const key of ['details', 'keys', 'experiences', 'capabilities', 'suppressions']) {
      if (!Array.isArray(draft[key])) draft[key] = []
    }
    if (typeof mutate === 'function') {
      const returned = await mutate(draft, {
        revision: current.revision,
        now,
        config: this.config,
        repo: this,
        coordination: this.coordination,
      })
      if (returned !== undefined && returned !== null && typeof returned === 'object' && Array.isArray(returned.details)) {
        for (const key of ['details', 'keys', 'experiences', 'capabilities', 'suppressions']) draft[key] = returned[key] ?? []
      }
    }

    if (deepEqual(current.store, draft) && options.forceRevision !== true) {
      if (options.coordinationMeta !== undefined && options.coordinationMeta !== null) {
        // Metadata-only update (e.g. reimport where only timestamps/fields not
        // represented in the store changed): CAS-checked meta write, no new
        // revision.
        this._setCoordinationMetaUnlocked(options.coordinationMeta, baseRevision)
        return {
          revision: current.revision,
          generation: current.generation,
          manifest: current.manifest,
          store: draft,
          changed: false,
          noop: true,
          metaUpdated: true,
        }
      }
      return {
        revision: current.revision,
        generation: current.generation,
        manifest: current.manifest,
        store: draft,
        changed: false,
        noop: true,
      }
    }

    if (options.allowDetailMutation !== true) {
      const beforeById = new Map(current.store.details.map((detail) => [detail.id, detail]))
      const afterIds = new Set(draft.details.map((detail) => detail.id))
      for (const detail of draft.details) {
        const before = beforeById.get(detail.id)
        if (before === undefined) continue
        if (deepEqual(before, detail)) continue
        if (isAllowedDetailEdit(before, detail)) continue
        throw new RepositoryError('l1-immutable', `L1 detail ${detail.id} cannot be modified or deleted by dream/bookkeeping; append a new correction detail instead`, { id: detail.id })
      }
      for (const [id] of beforeById) {
        if (!afterIds.has(id)) {
          throw new RepositoryError('l1-immutable', `L1 detail ${id} cannot be deleted (privacy purge / operator rollback only)`, { id })
        }
      }
    }

    if (options.skipValidation !== true) {
      let validation = validateStore(draft, { config: this.config })
      if (!validation.ok && options.revertedTo !== undefined && options.revertedTo !== null) {
        // Rolling back to a revision written by pre-B3-A code: repair the
        // target snapshot exactly like a legacy base, never preserving an
        // invalid active record. The repair report goes into the manifest.
        const repair = repairLegacyStore(draft, { config: this.config, now })
        if (repair.ok && repair.changed) {
          draft = repair.store
          legacyRepair = repair.report
          validation = validateStore(draft, { config: this.config })
        }
      }
      if (!validation.ok) {
        throw new ValidationError(validation.errors)
      }
    }

    // For a token-gated commit, fail fast on an obviously invalid token before
    // staging anything (the authoritative check still happens in the tx).
    if (options.token !== undefined && options.token !== null) {
      const tokenRow = this.coordination.getToken(options.token.id)
      if (tokenRow === null) throw new TokenError('unknown captureRequestId')
      if (options.token.sessionId !== undefined && tokenRow.sessionId !== options.token.sessionId) {
        throw new TokenError('captureRequestId is bound to a different session')
      }
    }

    const newRevision = current.revision + 1
    const { stagingDir, manifest } = await writeStagingGeneration(this.root, newRevision, draft, {
      reason: options.reason ?? 'commit',
      parent: current.revision,
      revertedTo: options.revertedTo ?? null,
      createdBy: options.createdBy ?? 'operator',
      now,
      extra: {
        ...(options.extra ?? {}),
        ...(legacyRepair !== null ? { legacyRepair } : {}),
      },
    })

    let published = false
    try {
      // Keep this critical section fully synchronous: the write mutex is held,
      // BEGIN IMMEDIATE is owned by this connection, and no `await` may yield
      // to another same-process writer between publish and COMMIT.
      this.coordination.transaction(() => {
        const live = this.coordination.getCurrent()
        if (Number(live.revision) !== current.revision) {
          throw new StaleRevisionError(baseRevision, Number(live.revision))
        }
        if (typeof options.coordinationWrite === 'function') {
          // Must be synchronous: the transaction is held on this connection
          // and no `await` may yield to another writer between publish and
          // COMMIT. A callback that throws (e.g. DuplicateCompactionError)
          // aborts everything below, including token consumption and publish.
          const hookResult = options.coordinationWrite(this.coordination, {
            revision: newRevision,
            baseRevision: current.revision,
            now,
            store: draft,
          })
          if (hookResult !== null && typeof hookResult === 'object' && typeof hookResult.then === 'function') {
            Promise.resolve(hookResult).catch(() => {})
            throw new RepositoryError('schema', 'coordinationWrite must be synchronous (no await inside the commit transaction)')
          }
        }
        if (options.token !== undefined && options.token !== null) {
          this.coordination.consumeToken(options.token.id, {
            sessionId: options.token.sessionId,
            quote: options.token.quote,
            messageSeq: options.token.messageSeq,
            messageHash: options.token.messageHash,
            revision: newRevision,
            now,
          })
        }
        publishGenerationSync(this.root, stagingDir, newRevision)
        published = true
        this.coordination.setCurrent(newRevision, newRevision)
        this.coordination.setMeta('last_commit', {
          revision: newRevision,
          parent: current.revision,
          reason: options.reason ?? 'commit',
          at: now,
        })
        if (options.coordinationMeta !== undefined && options.coordinationMeta !== null) {
          if (typeof options.coordinationMeta !== 'object' || Array.isArray(options.coordinationMeta)) {
            throw new RepositoryError('schema', 'coordinationMeta must be a plain object')
          }
          for (const [key, value] of Object.entries(options.coordinationMeta)) {
            if (typeof key !== 'string' || key.length === 0) throw new RepositoryError('schema', 'coordination meta key must be a non-empty string')
            this.coordination.setMeta(key, value)
          }
        }
      })
    } catch (error) {
      if (!published) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      }
      throw error
    }

    // Retention pruning happens after the commit; failures here must never
    // invalidate a committed revision.
    try {
      await this._pruneHistory()
    } catch { /* best effort */ }
    try {
      this.coordination.purgeExpiredTokens({ now })
    } catch { /* best effort */ }

    return {
      revision: newRevision,
      generation: newRevision,
      manifest,
      store: draft,
      changed: true,
      noop: false,
    }
  }

  async pruneHistory() {
    return this._withWriteLock(() => this._pruneHistory())
  }

  async _pruneHistory() {
    // Run the list + remove inside the same cross-process write transaction
    // that backups and heal use. A concurrent backup holds BEGIN IMMEDIATE
    // while it copies generations; without this lock it could observe a
    // generation directory being removed underneath it. All removals are
    // synchronous so no await can yield while the DB write lock is held.
    return this.coordination.transaction(() => {
      const current = this.coordination.getCurrent()
      const keep = Math.max(1, Number(this.config.retainGenerations) || 20)
      const revisions = listGenerationRevisionsSync(this.root)
      const older = revisions.filter((rev) => rev !== current.revision).sort((a, b) => b - a).slice(Math.max(0, keep - 1))
      for (const revision of older) removeGenerationSync(this.root, revision)
      return older
    })
  }

  /**
   * Roll back to a past revision by creating a NEW revision with that content.
   * The old revision numbers are never reused and old proposals become stale.
   *
   * Privacy-preserving: privacy writes are monotonic across rollback. Current
   * suppressions are unioned into the draft, current tombstoned/archived state
   * is re-applied to records that exist in the target revision, and records
   * currently hidden by suppression/graph propagation stay hidden. When any
   * privacy protection is involved the rollback bumps `privacy_epoch`
   * atomically so pinned snapshots/caches are invalidated.
   */
  async rollback(targetRevision, { reason = null, now = this.now(), createdBy = 'operator' } = {}) {
    return this._withWriteLock(async () => {
      const target = await this.readRevision(targetRevision)
      const current = await this.readCurrent()
      if (current.revision === target.revision) {
        return { revision: current.revision, noop: true, changed: false, manifest: current.manifest, store: current.store }
      }
      // Dynamic import avoids a static repository <-> lifecycle <-> migration
      // module cycle; lifecycle is already loaded by the time rollback runs.
      const {
        hiddenRecordIds, privacyEpochMeta, PRIVACY_EPOCH_META_KEY,
      } = await import('../lifecycle.js')
      const commitOptions = {
        baseRevision: current.revision,
        reason: reason ?? `rollback to revision ${targetRevision}`,
        revertedTo: target.revision,
        allowDetailMutation: true,
        createdBy,
        now,
        // A rollback always records a new revision (even when privacy overlay
        // makes the protected content identical to the current store).
        forceRevision: true,
        coordinationMeta: {},
      }
      const layers = ['details', 'keys', 'experiences', 'capabilities']
      return this._commit((draft) => {
        // `draft` currently mirrors the live/current store at baseRevision; keep
        // it to carry monotonic privacy state over the target snapshot.
        const live = clone(draft)
        for (const key of [...layers, 'suppressions']) {
          draft[key] = clone(target.store[key] ?? [])
        }
        if (!Array.isArray(draft.suppressions)) draft.suppressions = []

        // 1) Union current suppressions into the rolled-back store. Keep
        //    target-only legacy suppressions too (union is privacy-monotonic).
        const seenSuppression = new Set()
        const mergedSuppressions = []
        for (const entry of [...(draft.suppressions ?? []), ...(live.suppressions ?? [])]) {
          if (entry === null || typeof entry !== 'object') continue
          const dedupeKey = typeof entry.id === 'string' && entry.id.length > 0
            ? `id:${entry.id}`
            : `entry:${JSON.stringify(entry)}`
          if (seenSuppression.has(dedupeKey)) continue
          seenSuppression.add(dedupeKey)
          mergedSuppressions.push(clone(entry))
        }
        let protectionChanged = mergedSuppressions.length !== (draft.suppressions?.length ?? 0)
        draft.suppressions = mergedSuppressions

        // 2) Re-apply current tombstoned flags and archived statuses for
        //    records that exist in the target revision.
        for (const coll of layers) {
          const liveById = new Map((live[coll] ?? []).map((record) => [record.id, record]))
          for (const record of draft[coll] ?? []) {
            const liveRecord = liveById.get(record.id)
            if (liveRecord === undefined || liveRecord === null) continue
            if (liveRecord.tombstoned === true && record.tombstoned !== true) {
              record.tombstoned = true
              if (typeof liveRecord.tombstonedAt === 'string') record.tombstonedAt = liveRecord.tombstonedAt
              if (typeof liveRecord.tombstoneMode === 'string') record.tombstoneMode = liveRecord.tombstoneMode
              if (typeof liveRecord.tombstoneReason === 'string') record.tombstoneReason = liveRecord.tombstoneReason
              protectionChanged = true
            }
            if (liveRecord.status === 'archived' && record.status !== 'archived') {
              record.status = 'archived'
              protectionChanged = true
            }
          }
        }

        // 3) Preserve hidden propagation: a record hidden in the live store
        //    must stay hidden after rollback even when the target's older
        //    evidence graph would no longer derive the hidden set. Such records
        //    get a hash-only suppression with a very high createdRevision so
        //    they are hidden themselves without re-propagating to healthy
        //    siblings (hidden children are handled by the loop as well).
        const liveHidden = hiddenRecordIds(live)
        if (liveHidden.size > 0) {
          for (let pass = 0; pass < 16; pass += 1) {
            const draftHidden = hiddenRecordIds(draft)
            const missing = []
            for (const coll of layers) {
              for (const record of draft[coll] ?? []) {
                if (liveHidden.has(record.id) && !draftHidden.has(record.id)) missing.push(record)
              }
            }
            if (missing.length === 0) break
            for (const record of missing) {
              const text = [record.content, record.statement, record.principle, record.insight, record.title]
                .find((value) => typeof value === 'string' && value.trim().length > 0)
              if (typeof text !== 'string') continue
              const hash = hashNormalizedText(text)
              if (draft.suppressions.some((entry) => entry?.normalizedTextHash === hash)) continue
              draft.suppressions.push({
                id: `sup_${sha256Hex(`${record.id}:${hash}`).slice(0, 16)}`,
                normalizedTextHash: hash,
                scope: isPlainObject(record.scope) ? { ...record.scope } : { level: 'global' },
                createdAt: nowIso(now),
                createdRevision: Number.MAX_SAFE_INTEGER,
                createdBy: 'user',
                reason: 'privacy-rollback',
              })
              protectionChanged = true
            }
          }
        }

        // 4) Privacy-protected rollbacks bump the epoch in the same transaction
        //    as the new generation so every runtime drops pinned snapshots.
        const liveEpoch = this.coordination.getMeta(PRIVACY_EPOCH_META_KEY, null)
        const targetHasPrivacy = (target.store.suppressions?.length ?? 0) > 0
          || layers.some((coll) => (target.store[coll] ?? []).some((record) => record?.tombstoned === true || record?.status === 'archived'))
        const liveHasPrivacy = liveEpoch !== null
          || (live.suppressions?.length ?? 0) > 0
          || layers.some((coll) => (live[coll] ?? []).some((record) => record?.tombstoned === true || record?.status === 'archived'))
        if (protectionChanged || liveHasPrivacy || targetHasPrivacy) {
          Object.assign(commitOptions.coordinationMeta, privacyEpochMeta(now))
        }
      }, commitOptions)
    })
  }

  // ---------------------------------------------------------- capture tokens

  /**
   * Issue a one-time captureRequestId bound to a session + user message.
   * The message text itself is not persisted in the ledger; only hashes of
   * quote candidates plus the full-message hash are stored.
   */
  issueCaptureRequest({ sessionId, messageText = '', messageSeq = null, turn = null, kind = 'remember', ttlMs = 30 * 60 * 1000, quoteHashes = null, meta = null }) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new CoordinationError('schema', 'sessionId is required')
    // Defensive privacy boundary: every caller's message is stripped before any
    // hash is derived, and the raw/private text is never persisted (the ledger
    // stores only hashes + seq/turn). `quoteHashes` supplied by the explicit
    // intent helper are already derived from this same public text.
    const publicText = stripPrivateSpans(typeof messageText === 'string' ? messageText : '').text
    const publicHashes = quoteHashesForText(publicText)
    // Only hashes that can be derived from the public text are accepted; a
    // caller-supplied hash of raw/private text is dropped.
    const allowedHashes = new Set(publicHashes)
    const hashes = Array.isArray(quoteHashes)
      ? [...new Set(quoteHashes.map((item) => String(item)).filter((item) => allowedHashes.has(item)))]
      : publicHashes
    const messageHash = publicText.trim().length > 0
      ? sha256Hex(normalizeMemoryText(publicText))
      : null
    const token = this.coordination.issueToken({ kind, sessionId, messageSeq, messageHash, quoteHashes: hashes, messageText: null, turn, ttlMs, meta })
    return token
  }

  getCaptureRequest(id) {
    return this.coordination.getToken(id)
  }

  // ------------------------------------------------------------------ backups

  async backup({ label = '', now = this.now() } = {}) {
    return this._withWriteLock(async () => {
      const created = await createBackup({ root: this.root, coordination: this.coordination, label, now })
      try {
        await pruneBackups(this.root, { retainDays: this.config.backupRetainDays, now })
      } catch { /* best effort */ }
      return created
    })
  }

  async listBackups() {
    return listBackups(this.root)
  }

  async restoreBackup(backupDir) {
    return this._withWriteLock(async () => {
      // Validate the candidate before closing the live connection or touching
      // the root: a bad backup must leave the repository open and unchanged.
      validateBackupSync(backupDir)
      this.coordination.close()
      let failure = null
      try {
        await restoreBackup(backupDir, { root: this.root })
      } catch (error) {
        failure = error
      }
      // Reopen at the root in every case: the restored store on success, the
      // untouched original store when restore itself failed.
      this.coordination = new Coordination(join(this.root, 'coordination.db'), { now: this.now })
      try {
        this.coordination.open()
      } catch (error) {
        if (failure === null) throw error
        // Keep the original restore failure visible; the reopened handle still
        // points at the root so a later heal can inspect it.
      }
      if (failure !== null) throw failure
      return this.readCurrent()
    })
  }

  // ------------------------------------------------------------------ hygiene

  async healOrphans() {
    return this._withWriteLock(() => this.coordination.transaction(() => {
      // Read current inside the same BEGIN IMMEDIATE transaction as the scan:
      // a generation published by another writer while we were waiting is
      // already reflected here and can never be mistaken for an orphan.
      const current = this.coordination.getCurrent()
      return cleanupOrphansSync(this.root, {
        currentRevision: current.revision,
        retainGenerations: this.config.retainGenerations,
        now: this.now(),
      })
    }))
  }

  close() {
    this.coordination.close()
    this.closed = true
  }
}

let ensureDirImpl = null

/**
 * Open (and if necessary create) the v3 store at `root`.
 * @param {{root?: string, config?: object, now?: () => number, heal?: boolean}} options
 * @returns {Promise<Repository>}
 */
export async function openRepository({ root, config, now = () => Date.now(), heal = true } = {}) {
  const normalized = ensureConfig(config ?? {})
  const actualRoot = root !== undefined && root !== null && String(root).length > 0 ? String(root) : normalized.root
  if (typeof actualRoot !== 'string' || actualRoot.length === 0) throw new RepositoryError('schema', 'repository root is required')
  const effectiveConfig = actualRoot === normalized.root ? normalized : { ...normalized, root: actualRoot }
  for (const dir of [actualRoot, generationsDirOf(actualRoot), indexDirOf(actualRoot), dreamsDirOf(actualRoot), capturesDirOf(actualRoot), locksDirOf(actualRoot), backupDirOf(actualRoot), quarantineDirOf(actualRoot)]) {
    await mkdir(dir, { recursive: true })
  }
  const coordination = new Coordination(join(actualRoot, 'coordination.db'), { now })
  coordination.open()
  const repo = new Repository({ root: actualRoot, config: effectiveConfig, coordination, now })
  if (heal) {
    try {
      await repo.healOrphans()
    } catch { /* diagnostics available via doctor/health */ }
  }
  return repo
}

export {
  Coordination, CoordinationError, DuplicateCompactionError, TokenError, GenerationError,
  generationDirOf, generationsDirOf, indexDirOf, indexFileOf, manifestDigest, quarantineDirectory,
}
