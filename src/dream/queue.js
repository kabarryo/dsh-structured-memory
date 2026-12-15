/**
 * dsh-structured-memory v3 — dream job queue, dream artifacts, dream lock and
 * the idle scheduler (plan §5.1–§5.3, contract section C).
 *
 * This module is deliberately dependency-light: it only uses the coordination
 * plane (SQLite) and the filesystem. The dream-core modules (patch/validators/
 * policy/prompts) are consumed by `runner.js`, not here, so the scheduler and
 * queue can be tested before the model-facing pieces exist.
 *
 * Layout (per plan §4.1):
 *   <root>/dreams/<dreamId>/{job,base,patch,validation,review}.json
 *   <root>/locks/dream.lock/owner.json          (exclusive mkdir lease)
 *
 * The dream lock is a *compute* lease only: it never grants write permission.
 * Every store write still has to pass `repository.commit`'s baseRevision CAS.
 */

import { randomBytes } from 'node:crypto'
import {
  mkdirSync, readFileSync, writeFileSync, renameSync, rmSync,
  statSync, readdirSync, existsSync,
} from 'node:fs'
import { mkdir, readFile, writeFile, rename, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { dreamsDirOf, locksDirOf } from '../store/generations.js'
import { startOfLocalDay } from '../util.js'
import { ensureConfig } from '../config.js'
import {
  evidenceFor, getRecord, rootDetailIds, activationEvidenceForRecord,
  checkCapabilityEvidence, deriveExperienceContext, isLiveUpperRecord,
} from '../schema/invariants.js'
import { isSuppressed, isTombstoned } from '../lifecycle.js'

export const DREAM_LOCK_NAME = 'dream.lock'
export const DEFAULT_DREAM_LOCK_TTL_MS = 10 * 60 * 1000
/**
 * How often a running dream stage renews both its dream lock and its job
 * lease while a model call is in flight. Must stay well below
 * `DEFAULT_DREAM_LOCK_TTL_MS` so a >10 minute stage is never considered stale.
 */
export const DEFAULT_DREAM_HEARTBEAT_MS = 60 * 1000
export const DREAM_STAGE_ORDER = ['integrate', 'distill', 'generalize']
export const ALL_DREAM_STAGES = ['integrate', 'distill', 'generalize', 'maintain']

const ARTIFACT_FILES = [
  ['job', 'job.json'],
  ['base', 'base.json'],
  ['patch', 'patch.json'],
  ['validation', 'validation.json'],
  ['review', 'review.json'],
]

const DREAM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

// ---------------------------------------------------------------------------
// ids + paths
// ---------------------------------------------------------------------------

function validDreamId(id) {
  if (typeof id !== 'string' || id.length === 0 || id.length > 200) return false
  if (!DREAM_ID_RE.test(id) || id.includes('..')) return false
  return true
}

/** Directory of one dream's artifacts: `<root>/dreams/<dreamId>`. */
export function dreamDirOf(root, dreamId) {
  if (!validDreamId(dreamId)) {
    const error = new Error(`invalid dream id: ${String(dreamId)}`)
    error.code = 'invalid-dream-id'
    throw error
  }
  return join(dreamsDirOf(root), dreamId)
}

/**
 * Generate a filesystem-safe dream/job id, e.g. `dream_integrate_lzx1ab_9f3a2c1d`.
 * `stage` is only used for readability; uniqueness comes from the random suffix.
 */
export function newDreamId({ kind = 'dream', stage = 'dream', now = Date.now() } = {}) {
  const kindToken = String(kind || 'dream').replace(/[^A-Za-z0-9_-]/g, '') || 'dream'
  const stageToken = String(stage || '').replace(/[^A-Za-z0-9_-]/g, '')
  const stamp = Number(now).toString(36)
  const random = randomBytes(4).toString('hex')
  const prefix = stageToken.length > 0 && stageToken !== kindToken && stageToken !== 'dream'
    ? `${kindToken}_${stageToken}`
    : kindToken
  return `${prefix}_${stamp}_${random}`
}

// ---------------------------------------------------------------------------
// artifact files
// ---------------------------------------------------------------------------

async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(value ?? null, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* best effort */ }
    throw error
  }
}

function writeJsonAtomicSync(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(value ?? null, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* best effort */ }
    throw error
  }
}

async function readJson(file) {
  try {
    const text = await readFile(file, 'utf8')
    return JSON.parse(text)
  } catch {
    return null
  }
}

function readJsonSync(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Write the dream artifacts for one id (job/base/patch/validation/review).
 * Only the provided (non-undefined/null) artifacts are written, so callers can
 * progressively add patch/validation/review as the stage advances.
 *
 * @param {{root: string, id: string, job?: object, base?: object, patch?: object,
 *          validation?: object, review?: object}} args
 * @returns {Promise<string>} the dream directory
 */
export async function writeDreamArtifacts({ root, id, job, base, patch, validation, review } = {}) {
  const dir = dreamDirOf(root, id)
  await mkdir(dir, { recursive: true })
  const payload = { job, base, patch, validation, review }
  for (const [key, file] of ARTIFACT_FILES) {
    const value = payload[key]
    if (value === undefined || value === null) continue
    await writeJsonAtomic(join(dir, file), value)
  }
  return dir
}

/**
 * Read all artifacts of a dream id. Returns null when the directory does not
 * exist (or holds no readable artifact). Missing individual files come back as
 * null so callers can inspect partial jobs (e.g. a failed parse).
 */
export async function readDreamArtifacts(root, id) {
  let dir
  try {
    dir = dreamDirOf(root, id)
  } catch {
    return null
  }
  if (!existsSync(dir)) return null
  const out = { dir, job: null, base: null, patch: null, validation: null, review: null }
  let found = false
  for (const [key, file] of ARTIFACT_FILES) {
    const value = await readJson(join(dir, file))
    out[key] = value
    if (value !== null) found = true
  }
  return found ? out : null
}

/** Update only review.json for a dream id. */
export async function writeReview(root, id, review) {
  const dir = dreamDirOf(root, id)
  await mkdir(dir, { recursive: true })
  await writeJsonAtomic(join(dir, 'review.json'), review)
}

/**
 * Which pending ops an explicit user acceptance would actually apply (E4).
 * Legacy artifacts without `acceptableOpIndexes` are treated as fully
 * acceptable (backwards compatible with reviews written before E4).
 */
export function pendingOpAcceptability(review) {
  const pending = Array.isArray(review?.pendingOpIndexes)
    ? [...review.pendingOpIndexes]
    : ((Array.isArray(review?.ops) ? review.ops : []).filter((op) => op?.decision === 'review').map((op) => op.index))
  const pendingSet = new Set(pending)
  const declared = Array.isArray(review?.acceptableOpIndexes)
    ? review.acceptableOpIndexes.filter((index) => pendingSet.has(index))
    : null
  const acceptableOpIndexes = declared === null ? [...pending] : [...new Set(declared)]
  return {
    pendingOpIndexes: pending,
    acceptableOpIndexes,
    notAcceptableOpIndexes: pending.filter((index) => !acceptableOpIndexes.includes(index)),
  }
}

function pendingReviewEntry(id, artifacts) {
  const review = artifacts.review
  if (review === null || typeof review !== 'object') return null
  const status = review.status
  if (status !== 'pending' && status !== 'partial') return null
  const pendingIndexes = Array.isArray(review.pendingOpIndexes)
    ? review.pendingOpIndexes
    : (Array.isArray(review.ops) ? review.ops.filter((op) => op?.decision === 'review').map((op) => op.index) : [])
  if (pendingIndexes.length === 0) return null
  const pendingSet = new Set(pendingIndexes)
  const allOps = Array.isArray(review.ops)
    ? review.ops
    : (Array.isArray(artifacts.validation?.ops) ? artifacts.validation.ops : [])
  return {
    id,
    stage: review.stage ?? artifacts.job?.stage ?? artifacts.patch?.stage ?? null,
    baseRevision: review.baseRevision ?? artifacts.job?.baseRevision ?? artifacts.base?.baseRevision ?? null,
    createdAt: review.createdAt ?? artifacts.job?.createdAt ?? null,
    summary: review.summary ?? artifacts.patch?.summary ?? '',
    ops: allOps.filter((op) => pendingSet.has(op?.index)),
    ...pendingOpAcceptability(review),
    validation: artifacts.validation,
    review,
  }
}

/**
 * List pending (or partially accepted) review proposals, oldest first.
 * Synchronous by design; `await listPendingReviews(root)` also works.
 */
export function listPendingReviews(root) {
  const dir = dreamsDirOf(root)
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const id = entry.name
    if (!validDreamId(id)) continue
    const base = join(dir, id)
    const review = readJsonSync(join(base, 'review.json'))
    if (review === null) continue
    const job = readJsonSync(join(base, 'job.json'))
    const patch = readJsonSync(join(base, 'patch.json'))
    const validation = readJsonSync(join(base, 'validation.json'))
    const artifact = {
      dir: base,
      job,
      base: null,
      patch,
      validation,
      review,
    }
    let item = null
    try {
      item = pendingReviewEntry(id, artifact)
    } catch {
      item = null
    }
    if (item !== null) out.push(item)
  }
  out.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) || String(a.id).localeCompare(String(b.id)))
  return out
}

// ---------------------------------------------------------------------------
// dream lock — exclusive mkdir lease under <root>/locks/dream.lock
// ---------------------------------------------------------------------------

function lockPathOf(root) {
  return join(locksDirOf(root), DREAM_LOCK_NAME)
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function readLockOwner(lockPath) {
  try {
    const text = readFileSync(join(lockPath, 'owner.json'), 'utf8')
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** A lock is stale when its lease expired or its owner pid is gone. */
export function isDreamLockOwnerStale(owner, now = Date.now()) {
  if (owner === null || typeof owner !== 'object') return true
  const expiresAt = Number(owner.expiresAt)
  if (Number.isFinite(expiresAt) && expiresAt <= Number(now)) return true
  if (Number.isInteger(owner.pid) && owner.pid > 0 && !pidAlive(owner.pid)) return true
  return false
}

function lockDirAgeMs(lockPath, now) {
  try {
    const stat = statSync(lockPath)
    return Math.max(0, Number(now) - stat.mtimeMs)
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * Try to acquire the dream compute lock.
 *
 * Acquisition uses an exclusive `mkdir` of `<root>/locks/dream.lock`; the owner
 * record is written atomically right after. A lock whose owner lease expired
 * (`expiresAt <= now`) or whose owner pid is dead is stale and may be stolen.
 * A lock directory without owner.json is treated as held for a short grace
 * window (another process may be between mkdir and owner write).
 *
 * Synchronous so it can be awaited or called directly.
 *
 * @returns {{acquired: boolean, owner?: object, path: string}}
 */
export function acquireDreamLock({ root, holder, ttlMs = DEFAULT_DREAM_LOCK_TTL_MS, now = Date.now() } = {}) {
  if (typeof holder !== 'string' || holder.length === 0) throw new Error('acquireDreamLock requires a holder')
  const at = Number(now)
  const ttl = Math.max(1, Number(ttlMs) || DEFAULT_DREAM_LOCK_TTL_MS)
  const path = lockPathOf(root)
  try {
    mkdirSync(locksDirOf(root), { recursive: true })
  } catch { /* mkdir below reports the real error */ }

  const owner = {
    holder,
    pid: process.pid,
    acquiredAt: at,
    renewedAt: at,
    expiresAt: at + ttl,
    nonce: randomBytes(6).toString('hex'),
  }

  const tryMkdir = () => {
    try {
      mkdirSync(path)
      return true
    } catch (error) {
      if (error?.code === 'EEXIST') return false
      throw error
    }
  }

  let created = tryMkdir()
  if (!created) {
    const existing = readLockOwner(path)
    let stale = false
    if (existing === null) {
      // A directory without owner.json: tolerate a fresh one (in-flight mkdir),
      // steal an old one (crashed between mkdir and owner write).
      stale = lockDirAgeMs(path, at) > 5000
    } else {
      stale = isDreamLockOwnerStale(existing, at)
    }
    if (!stale) {
      return { acquired: false, owner: existing ?? undefined, path }
    }
    // Stale: remove the dead lease and race again with a single mkdir.
    try { rmSync(path, { recursive: true, force: true }) } catch { /* raced */ }
    created = tryMkdir()
    if (!created) {
      const winner = readLockOwner(path)
      return { acquired: false, owner: winner ?? undefined, path }
    }
  }

  try {
    writeJsonAtomicSync(join(path, 'owner.json'), owner)
  } catch (error) {
    try { rmSync(path, { recursive: true, force: true }) } catch { /* best effort */ }
    throw error
  }
  return { acquired: true, owner, path }
}

/**
 * Extend the lease if `holder` still owns the lock. Returns false when the lock
 * is missing or owned by somebody else (the caller should stop working).
 */
export function renewDreamLock({ root, holder, ttlMs = DEFAULT_DREAM_LOCK_TTL_MS, now = Date.now() } = {}) {
  const path = lockPathOf(root)
  const owner = readLockOwner(path)
  if (owner === null || owner.holder !== holder) return false
  const at = Number(now)
  const ttl = Math.max(1, Number(ttlMs) || DEFAULT_DREAM_LOCK_TTL_MS)
  const next = { ...owner, renewedAt: at, expiresAt: at + ttl }
  try {
    writeJsonAtomicSync(join(path, 'owner.json'), next)
  } catch {
    return false
  }
  return true
}

/**
 * Release the lock if `holder` owns it. No-op otherwise. The directory is
 * renamed to a private trash name first so a concurrent acquirer can never see
 * a half-deleted lock directory.
 */
export function releaseDreamLock({ root, holder } = {}) {
  const path = lockPathOf(root)
  const owner = readLockOwner(path)
  if (owner === null || owner.holder !== holder) return
  const trash = `${path}.released.${process.pid}.${randomBytes(4).toString('hex')}`
  try {
    renameSync(path, trash)
  } catch {
    return
  }
  // Guard against the tiny check→rename race where the lease was already
  // stolen and the renamed directory belongs to a new owner.
  const moved = readLockOwner(trash)
  if (moved !== null && moved.holder !== holder && !existsSync(path)) {
    try { renameSync(trash, path) } catch { /* leave trash; owner check below handles it */ }
    if (!existsSync(trash)) return
  }
  try { rmSync(trash, { recursive: true, force: true }) } catch { /* best effort */ }
}

/**
 * Inspect the dream lock. `held` is false when the lock is absent or stale.
 * Returns the (possibly stale) owner record for diagnostics.
 */
export function inspectDreamLock(root, { now = Date.now() } = {}) {
  const path = lockPathOf(root)
  if (!existsSync(path)) return { held: false, path }
  const owner = readLockOwner(path)
  if (owner === null) {
    const held = lockDirAgeMs(path, Number(now)) <= 5000
    return { held, owner: undefined, path }
  }
  const stale = isDreamLockOwnerStale(owner, Number(now))
  return { held: !stale, owner, stale: stale || undefined, path }
}

// ---------------------------------------------------------------------------
// review lock — per-dream artifact lease under <dreams>/<id>/review.lock
// ---------------------------------------------------------------------------

/**
 * Accept and reject mutate review.json + the job row + the store. Two callers
 * (UI accept, CLI reject, a racing double click) must not interleave: a reject
 * that read the review before an accept committed would overwrite the accepted
 * review/job and un-process accepted inputs. This is a short artifact-level
 * mkdir lease around the read-check-write of one proposal. It is distinct from
 * the dream compute lock (accept/reject must work while a cycle is running).
 */
export const REVIEW_LOCK_NAME = 'review.lock'
export const DEFAULT_REVIEW_LOCK_TTL_MS = 30 * 1000
export const DEFAULT_REVIEW_LOCK_TIMEOUT_MS = 5 * 1000

function reviewLockPathOf(root, dreamId) {
  return join(dreamDirOf(root, dreamId), REVIEW_LOCK_NAME)
}

/**
 * Acquire the per-proposal review lock (async: waits up to `timeoutMs` for a
 * concurrent accept/reject to finish). Stale locks (expired lease or dead
 * owner pid) are stolen. Returns `{acquired, owner?, path}`.
 */
export async function acquireReviewLock({
  root, dreamId, holder, ttlMs = DEFAULT_REVIEW_LOCK_TTL_MS,
  now = Date.now(), timeoutMs = DEFAULT_REVIEW_LOCK_TIMEOUT_MS,
} = {}) {
  if (typeof holder !== 'string' || holder.length === 0) throw new Error('acquireReviewLock requires a holder')
  const at = Number(now)
  const ttl = Math.max(1000, Number(ttlMs) || DEFAULT_REVIEW_LOCK_TTL_MS)
  const budget = Math.max(0, Number(timeoutMs) || DEFAULT_REVIEW_LOCK_TIMEOUT_MS)
  const path = reviewLockPathOf(root, dreamId)
  try {
    mkdirSync(dirname(path), { recursive: true })
  } catch { /* mkdir below reports the real error */ }
  const owner = {
    holder,
    pid: process.pid,
    dreamId,
    acquiredAt: at,
    renewedAt: at,
    expiresAt: at + ttl,
    nonce: randomBytes(6).toString('hex'),
  }
  const startedAt = Date.now()
  for (;;) {
    let created = false
    try {
      mkdirSync(path)
      created = true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
    if (created) {
      try {
        writeJsonAtomicSync(join(path, 'owner.json'), owner)
        return { acquired: true, owner, path }
      } catch (error) {
        try { rmSync(path, { recursive: true, force: true }) } catch { /* best effort */ }
        throw error
      }
    }
    const existing = readLockOwner(path)
    let stale
    if (existing === null) {
      // Another process is between mkdir and owner.json: tolerate it briefly.
      stale = lockDirAgeMs(path, Date.now()) > 5000
    } else {
      stale = isDreamLockOwnerStale(existing, at)
    }
    if (stale) {
      try { rmSync(path, { recursive: true, force: true }) } catch { /* raced with the owner */ }
      continue
    }
    if (Date.now() - startedAt >= budget) return { acquired: false, owner: existing ?? undefined, path }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** Release the review lock when `holder` still owns it (no-op otherwise). */
export function releaseReviewLock({ root, dreamId, holder } = {}) {
  let path
  try { path = reviewLockPathOf(root, dreamId) } catch { return false }
  const owner = readLockOwner(path)
  if (owner === null || owner.holder !== holder) return false
  const trash = `${path}.released.${process.pid}.${randomBytes(4).toString('hex')}`
  try {
    renameSync(path, trash)
  } catch {
    return false
  }
  const moved = readLockOwner(trash)
  if (moved !== null && moved.holder !== holder && !existsSync(path)) {
    try { renameSync(trash, path) } catch { /* leave trash; owner check handles it */ }
    if (!existsSync(trash)) return false
  }
  try { rmSync(trash, { recursive: true, force: true }) } catch { /* best effort */ }
  return true
}

/** Inspect a review lock (diagnostics/tests). */
export function inspectReviewLock(root, dreamId, { now = Date.now() } = {}) {
  const path = reviewLockPathOf(root, dreamId)
  if (!existsSync(path)) return { held: false, path }
  const owner = readLockOwner(path)
  if (owner === null) return { held: lockDirAgeMs(path, Date.now()) <= 5000, owner: undefined, path }
  return { held: !isDreamLockOwnerStale(owner, Number(now)), owner, path }
}

// ---------------------------------------------------------------------------
// stage input selection (shared by runner + scheduler auto gates)
// ---------------------------------------------------------------------------

/**
 * A record is forgotten when it (or any L1 root reachable from it) is
 * tombstoned/archived or matches a user suppression. Forgotten material must
 * never be fed into a dream input or revived by a dream proposal (plan §4.6).
 */
function isForgottenRecord(store, layer, record) {
  if (record === null || record === undefined || typeof record !== 'object') return true
  try {
    if (isTombstoned(record) || isSuppressed(store, record)) return true
  } catch { /* treat untestable as visible; validators/defense still apply */ }
  let roots = []
  try { roots = [...rootDetailIds(store, layer, record.id)] } catch { roots = [] }
  for (const detailId of roots) {
    const detail = getRecord(store, 'detail', detailId)
    if (detail === null) continue
    try {
      if (isTombstoned(detail) || isSuppressed(store, detail)) return true
    } catch { /* ignore */ }
  }
  return false
}

function emptySelection(stage, store) {
  return {
    stage,
    none: true,
    reason: 'no-new-input',
    newDetails: [],
    newKeys: [],
    newExperiences: [],
    existingKeys: [],
    existingExperiences: [],
    counts: { details: 0, keys: 0, experiences: 0 },
  }
}

/**
 * E3: the generalize gate uses the SAME activation predicate as the L4
 * validator: >=2 live active primary-rooted L3s with distinct plugin-derived
 * contexts, or an operator-signed successful validation on an active
 * primary-rooted derived L3. Model-chosen contexts and model validations can
 * never unlock the gate.
 */
function hasCrossContextBasis(store) {
  const activeExperiences = (store?.experiences ?? []).filter((experience) => isLiveUpperRecord(store, 'experience', experience))
  const contextKeys = new Set()
  for (const experience of activeExperiences) {
    const ev = activationEvidenceForRecord(store, 'experience', experience)
    if (ev.primaryFamilies.length < 2 || ev.inactiveDerivedIds.length > 0 || ev.untrustedOnly || ev.liveDerivedCount < 2) continue
    contextKeys.add(deriveExperienceContext(store, experience).contextKey)
  }
  if (contextKeys.size >= 2) return true
  for (const capability of store?.capabilities ?? []) {
    try {
      if (checkCapabilityEvidence(store, capability).hasSuccessMigration) return true
    } catch { /* ignore malformed legacy records */ }
  }
  return false
}

/**
 * Pick the bounded input slice for one stage from the current store snapshot,
 * driven by the dream cursor. Pure / synchronous.
 *
 * - integrate: unprocessed L1 details (in creation order), max batchSize
 * - distill: unprocessed active L2 keys rooted in primary evidence
 * - generalize: unprocessed active L3 experiences, only when a cross-context
 *   basis exists (>=2 active contextKeys or a successful migration validation)
 * - maintain: no "new" input; runs only when explicitly requested
 *
 * Returns `{stage, none, reason?, newDetails, newKeys, newExperiences,
 * existingKeys, existingExperiences, counts}`.
 */
export function selectStageInputs({ stage, store, cursor, config = {} } = {}) {
  const batchSize = Math.max(1, Number(config?.batchSize) || 50)
  const current = cursor ?? {}
  const processedDetails = new Set(current.processedDetailIds ?? [])
  const processedKeys = new Set(current.processedKeyIds ?? [])
  const processedExperiences = new Set(current.processedExperienceIds ?? [])

  const details = (store?.details ?? []).filter((detail) => !isForgottenRecord(store, 'detail', detail))
  const keys = (store?.keys ?? []).filter((key) => !isForgottenRecord(store, 'key', key))
  const experiences = (store?.experiences ?? []).filter((experience) => !isForgottenRecord(store, 'experience', experience))
  const activeKeys = keys.filter((key) => key?.status === 'active')
  const activeExperiences = experiences.filter((experience) => experience?.status === 'active')
  const OPEN_UPPER = ['active', 'candidate', 'contested', 'expired']
  const openKeys = keys.filter((key) => OPEN_UPPER.includes(key?.status))
  const openExperiences = experiences.filter((experience) => OPEN_UPPER.includes(experience?.status))

  if (stage === 'integrate') {
    const pending = details.filter((detail) => !processedDetails.has(detail.id)).slice(0, batchSize)
    if (pending.length === 0) return { ...emptySelection(stage, store), reason: 'no-new-details' }
    return {
      stage,
      none: false,
      reason: null,
      newDetails: pending,
      newKeys: [],
      newExperiences: [],
      existingKeys: openKeys,
      existingExperiences: openExperiences,
      counts: { details: pending.length, keys: 0, experiences: 0 },
    }
  }

  if (stage === 'distill') {
    const pending = activeKeys
      .filter((key) => !processedKeys.has(key.id))
      .filter((key) => activationEvidenceForRecord(store, 'key', key).primaryDetails.length > 0)
      .slice(0, batchSize)
    if (pending.length === 0) return { ...emptySelection(stage, store), reason: 'no-new-keys' }
    return {
      stage,
      none: false,
      reason: null,
      newDetails: [],
      newKeys: pending,
      newExperiences: [],
      existingKeys: openKeys,
      existingExperiences: openExperiences,
      counts: { details: 0, keys: pending.length, experiences: 0 },
    }
  }

  if (stage === 'generalize') {
    const pending = activeExperiences
      .filter((experience) => !processedExperiences.has(experience.id))
      .filter((experience) => {
        const ev = activationEvidenceForRecord(store, 'experience', experience)
        return ev.primaryFamilies.length >= 2 && ev.inactiveDerivedIds.length === 0 && !ev.untrustedOnly && ev.liveDerivedCount >= 2
      })
      .slice(0, batchSize)
    if (pending.length === 0) return { ...emptySelection(stage, store), reason: 'no-new-experiences' }
    if (!hasCrossContextBasis(store)) {
      return {
        ...emptySelection(stage, store),
        reason: 'no-cross-context',
        newExperiences: pending,
        counts: { details: 0, keys: 0, experiences: pending.length },
      }
    }
    return {
      stage,
      none: false,
      reason: null,
      newDetails: [],
      newKeys: [],
      newExperiences: pending,
      existingKeys: openKeys,
      existingExperiences: openExperiences,
      counts: { details: 0, keys: 0, experiences: pending.length },
    }
  }

  if (stage === 'maintain') {
    return {
      stage,
      none: false,
      reason: null,
      newDetails: [],
      newKeys: [],
      newExperiences: [],
      existingKeys: openKeys,
      existingExperiences: openExperiences,
      counts: { details: 0, keys: 0, experiences: 0 },
    }
  }

  return { ...emptySelection(stage, store), reason: 'unknown-stage' }
}

/**
 * Ids of material that the default auto chain (integrate → distill →
 * generalize) could consume right now. Used by the scheduler to decide whether
 * there is anything new to dream about (new L1, accepted-but-unprocessed L2, or
 * unprocessed L3 with a cross-context basis).
 */
export function pendingDreamMaterial({ store, cursor, config, excludeInputIds = null } = {}) {
  const integrate = selectStageInputs({ stage: 'integrate', store, cursor, config })
  const distill = selectStageInputs({ stage: 'distill', store, cursor, config })
  const generalize = selectStageInputs({ stage: 'generalize', store, cursor, config })
  // E5: inputs already backing an unresolved review stay unprocessed but are
  // not "new material" either — re-proposing them would duplicate the review.
  const exclude = excludeInputIds instanceof Set
    ? excludeInputIds
    : new Set(Array.isArray(excludeInputIds) ? excludeInputIds : [])
  const detailIds = integrate.newDetails.map((item) => item.id).filter((id) => !exclude.has(id))
  const keyIds = distill.newKeys.map((item) => item.id).filter((id) => !exclude.has(id))
  const experienceIds = generalize.newExperiences.map((item) => item.id).filter((id) => !exclude.has(id))
  const signature = [
    ...detailIds.map((id) => `d:${id}`),
    ...keyIds.map((id) => `k:${id}`),
    ...experienceIds.map((id) => `e:${id}`),
  ].sort().join(',')
  return {
    detailIds,
    keyIds,
    experienceIds,
    counts: { details: detailIds.length, keys: keyIds.length, experiences: experienceIds.length },
    total: detailIds.length + keyIds.length + experienceIds.length,
    signature,
  }
}

// ---------------------------------------------------------------------------
// enqueue
// ---------------------------------------------------------------------------

/** Shape written to dreams/<id>/job.json. Keeps coordination row + artifact in sync. */
export function jobArtifactOf(row, extra = {}) {
  if (row === null || row === undefined) return null
  return {
    id: row.id,
    kind: row.kind ?? 'dream',
    stage: row.stage ?? null,
    status: row.status ?? 'queued',
    trigger: extra.trigger ?? row.payload?.trigger ?? null,
    baseRevision: row.baseRevision ?? null,
    createdAt: row.createdAt ?? null,
    updatedAt: row.updatedAt ?? null,
    attempts: row.attempts ?? 0,
    maxAttempts: row.maxAttempts ?? 3,
    workerId: row.workerId ?? null,
    leaseUntil: row.leaseUntil ?? null,
    payload: row.payload ?? null,
    error: row.error ?? null,
    ...extra.fields,
  }
}

/**
 * Enqueue a dream job in coordination.db and write its initial job.json.
 * `runDreamCycle` may claim one queued `kind:'dream'` job at the start of a
 * cycle and use its id as the first executed stage's dreamId.
 */
export async function enqueueJob(repo, { kind = 'dream', stage = null, trigger = 'manual', payload = {}, maxAttempts = 3, now } = {}) {
  const coordination = repo.coordination
  const at = typeof now === 'function' ? Number(now()) : Number(now ?? Date.now())
  const id = newDreamId({ kind, stage: stage ?? 'dream', now: at })
  let baseRevision = null
  try {
    baseRevision = typeof repo.currentRevision === 'function'
      ? await repo.currentRevision()
      : coordination.getCurrent().revision
  } catch {
    baseRevision = coordination.getCurrent().revision
  }
  const fullPayload = { ...(payload ?? {}), trigger: payload?.trigger ?? trigger }
  const job = coordination.insertJob({
    id,
    kind,
    stage,
    status: 'queued',
    baseRevision,
    payload: fullPayload,
    maxAttempts,
    now: at,
  })
  try {
    const dir = dreamDirOf(repo.root, id)
    await mkdir(dir, { recursive: true })
    await writeJsonAtomic(join(dir, 'job.json'), jobArtifactOf(job, { trigger }))
  } catch { /* artifacts are best-effort for a queued job; the DB row is authoritative */ }
  return job
}

// ---------------------------------------------------------------------------
// scheduler
// ---------------------------------------------------------------------------

const AUTO_STATE_META_KEY = 'dream_auto_state'
const IDLE_PERIOD_GRACE_MS = 1

function toClock(now) {
  if (typeof now === 'function') return () => Number(now())
  if (now === undefined || now === null) return () => Date.now()
  return () => Number(now)
}

/**
 * Idle scheduler for automatic dreaming (plan §5.2, contract section C).
 *
 * Event handlers only call the cheap `note*` methods: they persist a shared
 * activity timestamp and poke an unref'ed debounce timer — never a model call.
 * `tick()` evaluates all gates synchronously against the shared coordination.db
 * and, when everything passes, calls `runCycle({trigger:'idle', stages:null})`.
 *
 * Gates (reason strings returned by tick/status):
 *   auto-disabled          config.autoDream !== true
 *   already-running        a tick is already in flight
 *   local-agents-active    local running/inbox agents (noteAgentStatus/localAgents)
 *   active-leases          unexpired coordination agent leases (kind 'agent')
 *   active-jobs            live running jobs in coordination.db (queued /
 *                          crash-recovered jobs are pending work, not blockers)
 *   not-idle               now - lastActivity < idleMinutes
 *   cooldown               now - lastCycle.finishedAt < cooldownMinutes
 *   daily-cap              countCyclesSince(startOfLocalDay(now)) >= maxCyclesPerDay
 *   no-new-input           no unprocessed L1, active L2, or active L3 material
 *   idle-period-used       this idle period already ran one auto cycle
 *   locked                 dream.lock held (not stale)
 *   ready                  all gates pass (status only)
 */
export class DreamScheduler {
  constructor({ repo, config, runCycle, now = () => Date.now(), timers = true, localAgents = null, pollMs = null } = {}) {
    if (repo === null || repo === undefined || repo.coordination === undefined) {
      throw new Error('DreamScheduler requires a repository with coordination')
    }
    this.repo = repo
    this.config = config !== null && config !== undefined && config.budgets !== undefined && config.validation !== undefined
      ? config
      : ensureConfig(config ?? {})
    if (typeof this.config.root !== 'string' || this.config.root.length === 0) {
      this.config = { ...this.config, root: repo.root }
    }
    this.runCycle = runCycle
    this.now = toClock(now)
    this.timers = timers !== false
    this.localAgents = localAgents ?? null
    this.pollMs = pollMs ?? Math.max(1000, Math.min(60_000, Math.max(1000, this._idleMs() || 60_000)))

    this.agents = new Map()
    this.running = false
    this._ticking = false
    this.started = false
    this.stopped = false
    this.debounceTimer = null
    this.pollTimer = null
  }

  get coordination() {
    return this.repo.coordination
  }

  _idleMs() {
    return Math.max(0, Number(this.config.idleMinutes) || 0) * 60_000
  }

  _cooldownMs() {
    return Math.max(0, Number(this.config.cooldownMinutes) || 0) * 60_000
  }

  _localAgentIds() {
    const ids = new Set(this.agents.keys())
    let external = this.localAgents
    if (typeof external === 'function') {
      try { external = external() } catch { external = null }
    }
    if (external !== null && external !== undefined) {
      if (external instanceof Map) {
        for (const [id, status] of external) {
          if (status === true || status === 'running' || status === 'inbox' || status === undefined) ids.add(String(id))
        }
      } else if (external instanceof Set) {
        for (const item of external) ids.add(String(item?.id ?? item))
      } else if (Array.isArray(external)) {
        for (const item of external) {
          if (item === null || item === undefined) continue
          if (typeof item === 'object') {
            const status = item.status
            if (status === undefined || status === 'running' || status === 'inbox') ids.add(String(item.id ?? item.agentId ?? ''))
          } else {
            ids.add(String(item))
          }
        }
      } else if (typeof external === 'object') {
        for (const [id, status] of Object.entries(external)) {
          if (status === true || status === 'running' || status === 'inbox') ids.add(String(id))
        }
      }
    }
    ids.delete('')
    return [...ids]
  }

  /**
   * Cheap activity note: persist to the shared activity table and reset the
   * debounce timer. All side effects happen synchronously before the returned
   * promise resolves, so fire-and-forget calls work.
   */
  async noteActivity({ at, kind = 'turn', sessionId = null } = {}) {
    const clock = at === undefined || at === null ? this.now() : Number(at)
    this.coordination.touchActivity({ at: clock, kind, sessionId })
    this._scheduleDebounce()
    return { at: clock }
  }

  /**
   * Track this process's agent status: running/inbox → active; anything else
   * (idle/stopped/error/…) → inactive. When the last local agent goes inactive
   * the idle debounce timer is re-armed.
   */
  async noteAgentStatus({ agentId, status } = {}) {
    const id = String(agentId ?? '')
    const active = status === 'running' || status === 'inbox'
    if (id.length > 0) {
      if (active) this.agents.set(id, status)
      else this.agents.delete(id)
    }
    if (!active && this._localAgentIds().length === 0) this._scheduleDebounce()
    return { agentId: id, active, localActive: this._localAgentIds().length }
  }

  /** `agent/turn-stopping`: activity only. */
  async noteTurnStopping({ agentId } = {}) {
    const at = this.now()
    this.coordination.touchActivity({ at, kind: 'turn-stopping', sessionId: null })
    this._scheduleDebounce()
    return { at, agentId: agentId ?? null }
  }

  _scheduleDebounce(delayOverride) {
    if (!this.timers || this.stopped) return
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    let delay
    if (delayOverride !== undefined) {
      delay = Number(delayOverride)
    } else {
      const last = this.coordination.lastActivity()
      const target = last + this._idleMs()
      delay = Math.max(0, target - this.now()) + IDLE_PERIOD_GRACE_MS
    }
    if (!Number.isFinite(delay) || delay < 0) delay = 0
    delay = Math.min(delay, 2_147_483_000)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      if (this.stopped) return
      this.tick().catch(() => {})
    }, delay)
    if (typeof this.debounceTimer?.unref === 'function') this.debounceTimer.unref()
  }

  /** Start the polling + debounce timers (no-op when `timers === false`). */
  start() {
    this.stopped = false
    this.started = true
    if (!this.timers) return this
    if (this.pollTimer === null) {
      this.pollTimer = setInterval(() => {
        if (this.stopped) return
        this.tick().catch(() => {})
      }, this.pollMs)
      if (typeof this.pollTimer?.unref === 'function') this.pollTimer.unref()
    }
    this._scheduleDebounce()
    return this
  }

  /** Stop timers. An in-flight runCycle is not cancelled (its lock is released in finally). */
  stop() {
    this.stopped = true
    this.started = false
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  _lastAutoState() {
    const state = this.coordination.getMeta(AUTO_STATE_META_KEY, null)
    return state !== null && typeof state === 'object' ? state : null
  }

  _recordAutoState(at, lastActivityAt, material, outcome = null, extra = {}) {
    const snapshot = material !== null && typeof material === 'object' ? material : {}
    this.coordination.setMeta(AUTO_STATE_META_KEY, {
      at: Number(at),
      activityAt: Number(lastActivityAt) || 0,
      materialSignature: typeof snapshot.signature === 'string' ? snapshot.signature : '',
      detailIds: Array.isArray(snapshot.detailIds) ? snapshot.detailIds : [],
      keyIds: Array.isArray(snapshot.keyIds) ? snapshot.keyIds : [],
      experienceIds: Array.isArray(snapshot.experienceIds) ? snapshot.experienceIds : [],
      // Persistent re-arm watermark: every L1 detail present when the cycle was
      // admitted. A detail captured later is the only "fresh idle" signal
      // (ordinary activity only delays `idle`; see ADR-003 / A6).
      seenDetailIds: Array.isArray(extra.seenDetailIds) ? extra.seenDetailIds : [],
      freshDetailIds: Array.isArray(extra.freshDetailIds) ? extra.freshDetailIds : [],
      outcome: outcome ?? null,
    })
  }

  async _gateState(now) {
    const at = Number(now)
    const config = this.config
    const coordination = this.coordination
    const root = this.repo.root
    const idleMs = this._idleMs()
    const cooldownMs = this._cooldownMs()
    const lastActivityAt = coordination.lastActivity()
    const lastCycle = coordination.lastCycle()
    const cooldownUntil = lastCycle !== null && lastCycle.finishedAt !== null && lastCycle.finishedAt !== undefined
      ? Number(lastCycle.finishedAt) + cooldownMs
      : null
    const cyclesToday = coordination.countCyclesSince(startOfLocalDay(at))
    const maxCyclesPerDay = Number(config.maxCyclesPerDay) || 0
    const localAgentIds = this._localAgentIds()
    const leases = coordination.activeLeases({ now: at }).filter((lease) => (lease.kind ?? 'agent') === 'agent')
    // Only LIVE running jobs block auto scheduling. Queued jobs (including
    // crash-recovered ones) are pending work: when the remaining gates pass,
    // tick() calls runCycle, which claims the queued row instead of creating
    // a duplicate job.
    const liveRunningJobs = typeof coordination.liveRunningJobs === 'function'
      ? coordination.liveRunningJobs({ now: at })
      : null
    const activeJobs = liveRunningJobs !== null ? liveRunningJobs.length : coordination.activeJobCount()
    const queuedJobs = typeof coordination.queuedJobCount === 'function' ? coordination.queuedJobCount() : 0
    const idle = lastActivityAt === 0 || (at - lastActivityAt) >= idleMs

    // E5: every unresolved review (pending/partial, including stale ones whose
    // baseRevision no longer matches current) blocks the auto dream until the
    // user resolves it. Reviews that cannot be accepted at all (e.g. a
    // flag_review-only maintain proposal) do not block forever — only reviews
    // with at least one acceptable op are actionable.
    let pendingReviews = []
    try {
      pendingReviews = listPendingReviews(root)
    } catch { pendingReviews = [] }
    const actionablePending = pendingReviews.filter((item) => (item.acceptableOpIndexes?.length ?? 0) > 0).length
    const heldInputIds = new Set()
    for (const item of pendingReviews) {
      const ids = item.review?.inputIds
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') heldInputIds.add(id)
    }

    let store = null
    let cursor = null
    let material = { detailIds: [], keyIds: [], experienceIds: [], counts: { details: 0, keys: 0, experiences: 0 }, total: 0, signature: '' }
    let materialError = null
    try {
      store = (await this.repo.readCurrent()).store
      cursor = coordination.getDreamCursor()
      material = pendingDreamMaterial({ store, cursor, config, excludeInputIds: heldInputIds })
    } catch (error) {
      materialError = error instanceof Error ? error.message : String(error)
    }

    const lastAuto = this._lastAutoState()
    const detailRecords = Array.isArray(store?.details) ? store.details : []
    const seenDetailIds = detailRecords.map((detail) => detail?.id).filter((id) => typeof id === 'string')
    const knownDetailIds = new Set(Array.isArray(lastAuto?.seenDetailIds) ? lastAuto.seenDetailIds : [])
    let freshIdleSignal = true
    let freshDetailIds = []
    if (lastAuto !== null) {
      // A6 / ADR-003: only a NEWLY CAPTURED L1 (or an explicit feedback /
      // operator validation L1, which is also a new detail) re-arms automatic
      // dreaming after an idle period has been used. Ordinary turn activity
      // resets the idle timer but grants no fresh idle period, and leftover
      // old material from a batchSize partial run is not "fresh" either.
      if (Array.isArray(lastAuto.seenDetailIds)) {
        for (const id of (Array.isArray(lastAuto.detailIds) ? lastAuto.detailIds : [])) knownDetailIds.add(id)
        freshDetailIds = seenDetailIds.filter((id) => !knownDetailIds.has(id))
      } else {
        // Legacy auto-state row (before seenDetailIds existed): use the capture
        // timestamp so processed old details do not all look newly captured.
        const atMs = Number(lastAuto.at ?? 0)
        freshDetailIds = detailRecords
          .filter((detail) => {
            const created = Date.parse(detail?.createdAt)
            return Number.isFinite(created) && created >= atMs
          })
          .map((detail) => detail?.id)
          .filter((id) => typeof id === 'string')
      }
      freshIdleSignal = freshDetailIds.length > 0
    }
    const lockHeld = inspectDreamLock(root, { now: at }).held

    let reason = 'ready'
    if (config.autoDream !== true) reason = 'auto-disabled'
    else if (this.running) reason = 'already-running'
    else if (localAgentIds.length > 0) reason = 'local-agents-active'
    else if (leases.length > 0) reason = 'active-leases'
    else if (activeJobs > 0) reason = 'active-jobs'
    else if (!idle) reason = 'not-idle'
    else if (cooldownUntil !== null && at < cooldownUntil) reason = 'cooldown'
    else if (cyclesToday >= maxCyclesPerDay) reason = 'daily-cap'
    else if (actionablePending > 0) reason = 'pending-review'
    else if (material.total === 0) reason = 'no-new-input'
    else if (!freshIdleSignal) reason = 'idle-period-used'
    else if (lockHeld) reason = 'locked'

    return {
      at,
      ready: reason === 'ready',
      reason,
      idle,
      idleMs,
      cooldownMs,
      lastActivityAt,
      lastCycle,
      cooldownUntil,
      cyclesToday,
      maxCyclesPerDay,
      localAgentIds,
      leases,
      activeJobs,
      queuedJobs,
      material,
      materialError,
      actionablePending,
      pendingReviewCount: pendingReviews.length,
      pendingReviewIds: pendingReviews.map((item) => item.id),
      heldInputIds: [...heldInputIds],
      lastAuto,
      freshIdleSignal,
      freshDetailIds,
      seenDetailIds,
      lockHeld,
    }
  }

  /**
   * Evaluate auto gates and, when all pass, run one idle cycle via
   * `runCycle({trigger:'idle', stages:null})`.
   *
   * @returns {Promise<{ran: boolean, reason: string, result?: object, error?: string}>}
   */
  async tick(now = this.now()) {
    const at = Number(now)
    if (this._ticking || this.running) return { ran: false, reason: 'already-running' }
    this._ticking = true
    try {
      // Best-effort recovery of stale running jobs (dead pid / expired lease)
      // before the active-jobs gate; live jobs of other processes are untouched.
      try { this.coordination.recoverInflightJobs({ now: at }) } catch { /* diagnostics elsewhere */ }

      const state = await this._gateState(at)
      if (!state.ready) return { ran: false, reason: state.reason }
      if (typeof this.runCycle !== 'function') return { ran: false, reason: 'run-cycle-unavailable' }

      const lastActivityAt = state.lastActivityAt
      const materialSnapshot = state.material
      const autoExtra = { seenDetailIds: state.seenDetailIds, freshDetailIds: state.freshDetailIds }
      let result
      this.running = true
      try {
        result = await this.runCycle({ trigger: 'idle', stages: null })
      } catch (error) {
        this._recordAutoState(at, lastActivityAt, materialSnapshot, 'error', autoExtra)
        return { ran: false, reason: 'error', error: error instanceof Error ? error.message : String(error) }
      } finally {
        this.running = false
      }

      const status = result?.status ?? 'unknown'
      if (status === 'busy') {
        // Another worker owns the compute lock: don't consume this idle period.
        return { ran: false, reason: 'busy', result }
      }
      // B4-C4/P3: only a cycle that actually did the work of an idle period may
      // consume the fresh-capture re-arm watermark.
      //   - blocked_no_model / paused_budget / skipped did no work at all;
      //   - a completed cycle that executed no `integrate` stage (e.g. a
      //     crash-recovered queued job with stages:['distill']) never looked at
      //     the fresh L1 details.
      // In both cases record only the details the cursor has actually processed
      // (plus the previous watermark), so an unprocessed fresh L1 keeps the
      // re-arm armed for the next idle period instead of being swallowed.
      const executedStages = Array.isArray(result?.stages)
        ? result.stages.map((stage) => stage?.stage).filter((stage) => typeof stage === 'string')
        : []
      const noWork = status === 'blocked_no_model' || status === 'paused_budget' || status === 'skipped'
      const noDetailWork = executedStages.length > 0 && !executedStages.includes('integrate')
      const consumed = !noWork && !noDetailWork
      let autoSnapshot = materialSnapshot
      let recordExtra = autoExtra
      if (!consumed) {
        const previousSeen = Array.isArray(state.lastAuto?.seenDetailIds) ? state.lastAuto.seenDetailIds : []
        let processed = []
        try { processed = this.coordination.getDreamCursor().processedDetailIds ?? [] } catch { processed = [] }
        recordExtra = {
          seenDetailIds: [...new Set([...previousSeen, ...processed.filter((id) => typeof id === 'string')])],
          freshDetailIds: state.freshDetailIds,
        }
        // Never let the admission snapshot re-mark unprocessed details as seen
        // through the legacy `detailIds` fallback.
        autoSnapshot = { ...materialSnapshot, detailIds: [] }
      }
      this._recordAutoState(at, lastActivityAt, autoSnapshot, status, recordExtra)
      if (status === 'completed') return { ran: true, reason: 'completed', result }
      if (status === 'error') return { ran: true, reason: 'error', result }
      if (status === 'blocked_no_model') return { ran: false, reason: 'blocked-no-model', result }
      if (status === 'paused_budget') return { ran: false, reason: 'paused-budget', result }
      if (status === 'skipped') return { ran: false, reason: 'skipped', result }
      // Unknown / paused_* statuses from a wrapped runCycle (e.g. paused_v2_dirty):
      // only an ok:true result counts as a cycle that actually ran.
      return { ran: result?.ok === true, reason: status, result }
    } finally {
      this._ticking = false
    }
  }

  /**
   * User-requested dream: bypasses idle / cooldown / daily cap but still goes
   * through runDreamCycle's lock and one-writer rule.
   */
  async triggerManual({ stages = null } = {}) {
    if (typeof this.runCycle !== 'function') return { ok: false, status: 'error', error: 'run-cycle-unavailable' }
    return this.runCycle({ trigger: 'manual', stages })
  }

  /** Snapshot of scheduler state for status/doctor/UI. */
  async status(now = this.now()) {
    const at = Number(now)
    const state = await this._gateState(at)
    const lastCycle = state.lastCycle
    return {
      ready: state.ready,
      idle: state.idle,
      reason: state.reason,
      lastActivityAt: state.lastActivityAt,
      idleMinutes: Number(this.config.idleMinutes) || 0,
      idleMs: state.idleMs,
      idleUntil: state.lastActivityAt > 0 ? state.lastActivityAt + state.idleMs : null,
      cooldownMinutes: Number(this.config.cooldownMinutes) || 0,
      cooldownUntil: state.cooldownUntil,
      cyclesToday: state.cyclesToday,
      maxCyclesPerDay: state.maxCyclesPerDay,
      autoDream: this.config.autoDream === true,
      autoMode: this.config.autoMode ?? null,
      localAgents: state.localAgentIds,
      activeLeases: state.leases.length,
      activeJobs: state.activeJobs,
      queuedJobs: state.queuedJobs,
      freshIdleSignal: state.freshIdleSignal,
      freshDetailIds: state.freshDetailIds,
      pendingReviewCount: state.pendingReviewCount,
      actionablePending: state.actionablePending,
      unprocessed: state.material.counts,
      unprocessedDetails: state.material.counts.details,
      unprocessedKeys: state.material.counts.keys,
      unprocessedExperiences: state.material.counts.experiences,
      lastCycle: lastCycle === null ? null : {
        id: lastCycle.id,
        trigger: lastCycle.trigger,
        startedAt: lastCycle.startedAt,
        finishedAt: lastCycle.finishedAt,
        outcome: lastCycle.outcome,
        revision: lastCycle.revision,
      },
      lastAuto: state.lastAuto,
      lock: inspectDreamLock(this.repo.root, { now: at }),
      running: this.running || this._ticking,
      started: this.started,
      timers: this.timers,
      materialError: state.materialError,
    }
  }
}

export { lockPathOf as dreamLockPathOf }
