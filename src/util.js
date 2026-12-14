/** Small dependency-free helpers shared by v3 modules. */

import { createHash, randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

export function nowIso(now = Date.now()) {
  return new Date(now).toISOString()
}

/** Epoch milliseconds from an ISO string / Date / number, or null when invalid. */
export function toMillis(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (value instanceof Date) return value.getTime()
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : null
}

/** Sort object keys recursively and JSON-stringify: stable for checksums. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

export function sha256(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : stableStringify(value)).digest('hex')
}

export function randomToken(bytes = 16) {
  return randomBytes(bytes).toString('hex')
}

export function deepEqual(a, b) {
  return isDeepStrictEqual(a, b)
}

export function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

/** Strip undefined properties so persisted JSON stays clean. */
export function compactObject(value) {
  if (Array.isArray(value)) return value.map(compactObject)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, child] of Object.entries(value)) {
      if (child === undefined) continue
      out[key] = compactObject(child)
    }
    return out
  }
  return value
}

export function truncateChars(text, maxChars) {
  const chars = Array.from(String(text ?? ''))
  if (chars.length <= maxChars) return chars.join('')
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`
}

/** CJK-aware token estimate used by the v3 injection accounting. */
export function estimateTokensCjkAware(text) {
  const source = String(text ?? '')
  let cjk = 0
  let other = 0
  for (const ch of source) {
    const cp = ch.codePointAt(0)
    if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xac00 && cp <= 0xd7af)
    ) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk * 0.7 + other / 4)
}

export function padRevision(revision) {
  return String(revision).padStart(6, '0')
}

/** Local-day boundary in ms for "per day" budgets (server timezone). */
export function startOfLocalDay(ms = Date.now()) {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
