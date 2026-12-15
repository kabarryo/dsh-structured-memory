/**
 * Operator-only memory actions that are deliberately NOT model tools.
 *
 * These helpers are reached from the `/memory ...` slash command handlers (and
 * the loopback bridge for the UI), i.e. only after an explicit operator/user
 * action. Nothing here is registered as a DSH tool and none of it is reachable
 * from a dream patch:
 *
 *   - pin / unpin (B5): `pin` is an operator/UI capability. Dream patches may
 *     never write it (`OP_FIELDS.*.notWritable` contains 'pin'; the validator
 *     rejects `pin-not-writable`). Pinning boosts L2/L3/L4 injection priority
 *     and marks the record protected (`isProtectedRecord`) so a model op may
 *     not silently rewrite it. L1 details are never injected and are immutable
 *     outside privacy purge/rollback, so pinning an L1 is rejected.
 *
 * Every write goes through the repository's normal read → mutate → commit
 * pipeline (baseRevision CAS, full store validation, new revision), with
 * `createdBy: 'operator'`. No hand-edited files, no second write path.
 */

import { findRecord, isLiveUpperRecord } from './schema/invariants.js'

/** Layers where `pin` has a defined meaning (injected + protected). */
export const PINNABLE_LAYERS = Object.freeze(['key', 'experience', 'capability'])

function errorResult(error, fallbackCode = 'operator-action-failed') {
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : fallbackCode
  const message = error instanceof Error ? error.message : String(error)
  return { ok: false, code, message }
}

/**
 * Pin or unpin one upper-layer record.
 *
 * - pin:   sets `record.pin = true` (idempotent; no revision when unchanged)
 * - unpin: clears `record.pin` (removes the field; no revision when absent)
 *
 * @param {object} repo        v3 repository (readCurrent / commit)
 * @param {object} options
 * @param {string} options.id  record id (key/experience/capability; L1 rejected)
 * @param {boolean} [options.pin=true]  true = pin, false = unpin
 * @param {number} [options.now]
 * @param {string|null} [options.reason]
 * @returns {Promise<{ok:boolean, code?:string, message?:string, revision?:number, id?:string,
 *   layer?:string, pin?:boolean, changed?:boolean, status?:string}>}
 */
export async function setRecordPin(repo, { id, pin = true, now = Date.now(), reason = null } = {}) {
  if (repo === null || repo === undefined || typeof repo.readCurrent !== 'function' || typeof repo.commit !== 'function') {
    return { ok: false, code: 'repo-unavailable', message: 'a v3 repository is required' }
  }
  if (typeof id !== 'string' || id.trim().length === 0) {
    return { ok: false, code: 'invalid-target', message: 'record id is required' }
  }
  const recordId = id.trim()
  const wantPin = pin !== false
  try {
    const current = await repo.readCurrent()
    const store = current.store ?? {}
    const found = findRecord(store, recordId)
    if (found === null) {
      return { ok: false, code: 'not-found', message: `no memory record ${recordId}` }
    }
    const { layer, record } = found
    if (layer === 'detail') {
      return {
        ok: false,
        code: 'layer-not-pinnable',
        message: 'L1 详细情报默认不注入、不参与检索排序，pin 只对 L2 关键信息 / L3 持续经验 / L4 泛化能力有意义；L1 只能按原话保留，不能 pin',
      }
    }
    if (!PINNABLE_LAYERS.includes(layer)) {
      return { ok: false, code: 'layer-not-pinnable', message: `layer ${layer} cannot be pinned` }
    }
    if (!isLiveUpperRecord(store, layer, record)) {
      return {
        ok: false,
        code: 'record-not-active',
        message: `${recordId} 当前不是 active（status=${record.status ?? '?'}）；pin 只作用于 active 的 ${layer} 记录（候选/已过期/已拒绝的记录不会注入，pin 没有意义）`,
      }
    }
    const already = record.pin === true
    if (already === wantPin) {
      return {
        ok: true,
        changed: false,
        revision: current.revision,
        id: recordId,
        layer,
        pin: wantPin,
        status: record.status,
        message: wantPin ? `${recordId} 已经处于 pin 状态` : `${recordId} 本来就没有 pin`,
      }
    }
    let nextStatus = record.status
    const commit = await repo.commit((draft) => {
      const target = findRecord(draft, recordId)
      if (target === null || target.layer !== layer) throw Object.assign(new Error(`no memory record ${recordId}`), { code: 'not-found' })
      if (wantPin) target.record.pin = true
      else delete target.record.pin
      nextStatus = target.record.status
    }, {
      baseRevision: current.revision,
      reason: typeof reason === 'string' && reason.length > 0 ? reason : `operator:${wantPin ? 'pin' : 'unpin'}:${recordId}`,
      createdBy: 'operator',
      now,
    })
    return {
      ok: true,
      changed: commit.changed !== false,
      revision: commit.revision,
      id: recordId,
      layer,
      pin: wantPin,
      status: nextStatus,
    }
  } catch (error) {
    return errorResult(error, 'pin-failed')
  }
}

/** Convenience wrappers used by the command handler. */
export function pinRecord(repo, id, options = {}) {
  return setRecordPin(repo, { ...options, id, pin: true })
}

export function unpinRecord(repo, id, options = {}) {
  return setRecordPin(repo, { ...options, id, pin: false })
}
