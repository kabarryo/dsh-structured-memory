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
import { emptyStore, validateStore, isAllowedDetailEdit } from '../schema/invariants.js'
import { normalizeMemoryText, sha256Hex, quoteHashesForText } from '../schema/privacy.js'
import { Coordination, CoordinationError, TokenError } from './coordination.js'
import {
  readGeneration, writeStagingGeneration, publishGeneration, quarantineDirectory,
  cleanupOrphans, createBackup, listBackups, restoreBackup, pruneBackups,
  listGenerationRevisions, removeGeneration, generationDirOf, generationsDirOf,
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
  }

  // ------------------------------------------------------------------ reading

  async currentRevision() {
    return this.coordination.getCurrent().revision
  }

  _emptyCurrent() {
    return { revision: 0, generation: 0, manifest: null, store: emptyStore() }
  }

  async readCurrent() {
    const { revision, generation } = this.coordination.getCurrent()
    if (!Number.isFinite(revision) || revision <= 0 || generation === null) return this._emptyCurrent()
    let loaded
    try {
      loaded = await readGeneration(this.root, generation)
    } catch (error) {
      if (error instanceof GenerationError) {
        throw new RepositoryError('corrupt-current-generation', `${error.code}: ${error.message}`, { revision: generation })
      }
      throw error
    }
    if (Number(loaded.manifest.revision) !== Number(revision)) {
      throw new RepositoryError('pointer-mismatch', `coordination current_revision ${revision} but generation manifest revision ${loaded.manifest.revision}`)
    }
    return { revision, generation, manifest: loaded.manifest, store: loaded.store }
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
   */
  async commit(mutate, options = {}) {
    if (this.closed) throw new RepositoryError('closed', 'repository is closed')
    const now = options.now ?? this.now()
    const current = await this.readCurrent()
    const baseRevision = options.baseRevision === undefined ? current.revision : Number(options.baseRevision)
    if (baseRevision !== current.revision) throw new StaleRevisionError(baseRevision, current.revision)

    const draft = clone(current.store)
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

    if (deepEqual(current.store, draft)) {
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
      const validation = validateStore(draft, { config: this.config })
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
      extra: options.extra ?? {},
    })

    let published = false
    try {
      await this.coordination.transactionAsync(async () => {
        const live = this.coordination.getCurrent()
        if (Number(live.revision) !== current.revision) {
          throw new StaleRevisionError(baseRevision, Number(live.revision))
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
        await publishGeneration(this.root, stagingDir, newRevision)
        published = true
        this.coordination.setCurrent(newRevision, newRevision)
        this.coordination.setMeta('last_commit', {
          revision: newRevision,
          parent: current.revision,
          reason: options.reason ?? 'commit',
          at: now,
        })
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
      await this.pruneHistory()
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
    const current = this.coordination.getCurrent()
    const keep = Math.max(1, Number(this.config.retainGenerations) || 20)
    const revisions = await listGenerationRevisions(this.root)
    const older = revisions.filter((rev) => rev !== current.revision).sort((a, b) => b - a).slice(Math.max(0, keep - 1))
    for (const revision of older) await removeGeneration(this.root, revision)
    return older
  }

  /**
   * Roll back to a past revision by creating a NEW revision with that content.
   * The old revision numbers are never reused and old proposals become stale.
   */
  async rollback(targetRevision, { reason = null, now = this.now(), createdBy = 'operator' } = {}) {
    const target = await this.readRevision(targetRevision)
    const current = await this.readCurrent()
    if (current.revision === target.revision) {
      return { revision: current.revision, noop: true, changed: false, manifest: current.manifest, store: current.store }
    }
    return this.commit((draft) => {
      for (const key of ['details', 'keys', 'experiences', 'capabilities', 'suppressions']) {
        draft[key] = clone(target.store[key] ?? [])
      }
    }, {
      baseRevision: current.revision,
      reason: reason ?? `rollback to revision ${targetRevision}`,
      revertedTo: target.revision,
      allowDetailMutation: true,
      createdBy,
      now,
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
    const hashes = Array.isArray(quoteHashes) ? quoteHashes : quoteHashesForText(messageText)
    const messageHash = typeof messageText === 'string' && messageText.trim().length > 0
      ? sha256Hex(normalizeMemoryText(messageText))
      : null
    const token = this.coordination.issueToken({ kind, sessionId, messageSeq, messageHash, quoteHashes: hashes, messageText, turn, ttlMs, meta })
    return token
  }

  getCaptureRequest(id) {
    return this.coordination.getToken(id)
  }

  // ------------------------------------------------------------------ backups

  async backup({ label = '', now = this.now() } = {}) {
    const created = await createBackup({ root: this.root, coordination: this.coordination, label, now })
    try {
      await pruneBackups(this.root, { retainDays: this.config.backupRetainDays, now })
    } catch { /* best effort */ }
    return created
  }

  async listBackups() {
    return listBackups(this.root)
  }

  async restoreBackup(backupDir) {
    this.coordination.close()
    await restoreBackup(backupDir, { root: this.root })
    this.coordination = new Coordination(join(this.root, 'coordination.db'), { now: this.now })
    this.coordination.open()
    return this.readCurrent()
  }

  // ------------------------------------------------------------------ hygiene

  async healOrphans() {
    const current = this.coordination.getCurrent()
    return cleanupOrphans(this.root, { currentRevision: current.revision, retainGenerations: this.config.retainGenerations })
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
  Coordination, CoordinationError, TokenError, GenerationError,
  generationDirOf, generationsDirOf, indexDirOf, indexFileOf, manifestDigest, quarantineDirectory,
}
