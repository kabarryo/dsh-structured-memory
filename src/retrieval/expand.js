/**
 * Retrieval expansion: evidence/lineage view of one memory object, list cards
 * and the `recall_memory` entry point.
 *
 * `getMemory` / `recallMemory` ALWAYS read the latest committed revision (via
 * the repository) — a session's pinned injection revision never freezes
 * retrieval. Callers annotate `newerThanPin` themselves from the pin registry.
 */

import {
  findRecord, getRecord, evidenceFor, rootDetailIds, detailSourceFamily,
} from '../schema/invariants.js'
import { isPrimaryDetail } from '../schema/layers.js'
import { truncateChars } from '../util.js'
import { search } from './search.js'
import { hiddenRecordIds } from '../lifecycle.js'

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function uniqueStrings(list) {
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

/** Detail ids reached from the record's immediate children (one layer hop). */
function directDetailIdsOf(store, layer, record) {
  if (layer === 'detail') return [record.id]
  const direct = []
  if (layer === 'key') {
    for (const detailId of asArray(record.derivedFrom)) {
      if (getRecord(store, 'detail', detailId) !== null) direct.push(detailId)
    }
    return uniqueStrings(direct)
  }
  if (layer === 'experience') {
    for (const keyId of asArray(record.derivedFrom)) {
      const key = getRecord(store, 'key', keyId)
      for (const detailId of asArray(key?.derivedFrom)) {
        if (getRecord(store, 'detail', detailId) !== null) direct.push(detailId)
      }
    }
    return uniqueStrings(direct)
  }
  if (layer === 'capability') {
    for (const experienceId of asArray(record.derivedFrom)) {
      const experience = getRecord(store, 'experience', experienceId)
      for (const keyId of asArray(experience?.derivedFrom)) {
        const key = getRecord(store, 'key', keyId)
        for (const detailId of asArray(key?.derivedFrom)) {
          if (getRecord(store, 'detail', detailId) !== null) direct.push(detailId)
        }
      }
    }
    return uniqueStrings(direct)
  }
  return []
}

/** Objects in the next layer that reference this object as evidence. */
function childrenOf(store, layer, id) {
  const children = []
  const push = (childLayer, record) => {
    children.push({ id: record.id, layer: childLayer, title: record.title ?? '', status: record.status })
  }
  if (layer === 'detail') {
    for (const key of asArray(store.keys)) {
      if (asArray(key.derivedFrom).includes(id)) push('key', key)
    }
  } else if (layer === 'key') {
    for (const experience of asArray(store.experiences)) {
      if (asArray(experience.derivedFrom).includes(id)) push('experience', experience)
    }
  } else if (layer === 'experience') {
    for (const capability of asArray(store.capabilities)) {
      const derived = asArray(capability.derivedFrom).includes(id)
      const validated = asArray(capability.validations).some((validation) => validation?.l3Id === id)
      if (derived || validated) push('capability', capability)
    }
  }
  return children
}

/**
 * Expand one object in a store snapshot: the object itself, its evidence chain
 * (direct + root L1 details, source families) and children (who derived from
 * it). Pure; `revision` is just echoed back for callers that need it.
 *
 * @param {object} store
 * @param {string} id
 * @param {{revision?:number|null, includeHidden?:boolean}} [options]
 */
export function expandMemory(store, id, { revision = null, includeHidden = false } = {}) {
  const found = findRecord(store, id)
  if (found === null) return { found: false }
  const { layer, record } = found
  const hidden = includeHidden ? new Set() : hiddenRecordIds(store)
  if (hidden.has(id)) return { found: false }
  const visible = (recordId) => !hidden.has(recordId)
  const rootIds = [...rootDetailIds(store, layer, id)].filter(visible)
  const baseEvidence = evidenceFor(store, layer, id)
  // Filter every evidence/detail listing through the hidden set: a healthy
  // record that shares a hidden root must not leak the hidden detail's text or
  // source family.
  const details = baseEvidence.details.filter((detail) => visible(detail.id))
  const primaryDetails = details.filter((detail) => isPrimaryDetail(detail))
  const families = [...new Set(details.map(detailSourceFamily))].sort()
  const primaryFamilies = [...new Set(primaryDetails.map(detailSourceFamily))].sort()
  const sampleCounts = {}
  for (const detail of details) {
    const family = detailSourceFamily(detail)
    sampleCounts[family] = (sampleCounts[family] ?? 0) + 1
  }
  const evidence = {
    directDetailIds: directDetailIdsOf(store, layer, record).filter(visible),
    details,
    rootDetailIds: rootIds,
    families,
    primaryFamilies,
  }
  return {
    found: true,
    revision: revision === undefined ? null : revision,
    layer,
    object: record,
    evidence,
    // Hidden children (e.g. a tombstoned shared experience) must not leak
    // titles/ids from a healthy parent's expansion.
    children: childrenOf(store, layer, id).filter((child) => visible(child.id)),
  }
}

/**
 * Latest-revision expansion for one id. By default tombstoned/suppressed
 * records (and their hidden evidence-graph relatives) are reported as not
 * found; `includeHidden` is an operator/audit-only escape hatch.
 */
export async function getMemory(repo, id, { includeHidden = false } = {}) {
  const current = await repo.readCurrent()
  if (!includeHidden && hiddenRecordIds(current.store).has(id)) return { found: false }
  return expandMemory(current.store, id, { revision: current.revision, includeHidden })
}

function compactSummary(record) {
  const join = (parts, sep = ' ') => parts.filter((part) => typeof part === 'string' && part.trim().length > 0).join(sep)
  let raw = ''
  switch (record.layer) {
    case 'detail':
      raw = record.content ?? ''
      break
    case 'key':
      raw = record.statement ?? ''
      break
    case 'experience':
      raw = join([
        record.situation ? `情境：${record.situation}` : '',
        record.insight ? `洞见：${record.insight}` : '',
        record.action ? `做法：${record.action}` : '',
        record.outcome ? `结果：${record.outcome}` : '',
        record.limits ? `边界：${record.limits}` : '',
      ], '\n')
      break
    case 'capability': {
      const steps = asArray(record.procedure).map((step, index) => `${index + 1}. ${step}`)
      raw = join([
        record.principle ? `原则：${record.principle}` : '',
        record.trigger ? `触发：${record.trigger}` : '',
        steps.length > 0 ? `步骤：${steps.join(' ')}` : '',
        record.guardrails ? `护栏：${Array.isArray(record.guardrails) ? record.guardrails.join('；') : record.guardrails}` : '',
        record.limits ? `边界：${record.limits}` : '',
      ], '\n')
      break
    }
    default:
      raw = record.title ?? ''
  }
  return truncateChars(String(raw).replace(/\s+/g, ' ').trim(), 400)
}

/**
 * Compact card projection of a record (for recall results / list views).
 */
export function memoryCard(record, { score = null, scoreParts = null, revision = null } = {}) {
  if (record === null || typeof record !== 'object') return null
  return {
    id: record.id,
    layer: record.layer,
    title: record.title ?? '',
    status: record.status ?? '',
    kind: record.kind ?? null,
    scope: record.scope ?? { level: 'global' },
    tags: [...asArray(record.tags)],
    summary: compactSummary(record),
    score: score === undefined ? null : score,
    scoreParts: scoreParts === undefined ? null : scoreParts,
    revision: revision === undefined ? null : revision,
  }
}

/**
 * Recall from the latest committed revision. Returns search items enriched
 * into cards (snippet + summary + scoreParts) plus revision/pagination info.
 *
 * @param {object} repo
 * @param {object} [params] q/query, layers, scope, status, sessionId, tag, kind, limit, cursor
 * @param {object} [scopeCtx]
 */
export async function recallMemory(repo, params = {}, scopeCtx = {}) {
  const result = await search(repo, params, scopeCtx)
  let store = null
  try {
    if (typeof repo.readRevision === 'function') {
      const loaded = await repo.readRevision(result.revision)
      store = loaded.store
    } else if (typeof repo.readCurrent === 'function') {
      store = (await repo.readCurrent()).store
    }
  } catch {
    store = null
  }
  const items = []
  for (const item of result.items) {
    const found = store === null ? null : findRecord(store, item.id)
    if (found === null) {
      items.push(item)
      continue
    }
    const card = memoryCard(found.record, {
      score: item.score,
      scoreParts: item.scoreParts,
      revision: result.revision,
    })
    items.push({
      ...item,
      ...card,
      objectId: item.objectId,
      snippet: item.snippet,
    })
  }
  return {
    revision: result.revision,
    query: result.query,
    items,
    total: result.total,
    nextCursor: result.nextCursor,
    indexRebuilt: result.indexRebuilt,
  }
}
