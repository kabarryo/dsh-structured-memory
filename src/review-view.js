/**
 * U2 review presentation helpers shared by the bridge `review` view and the
 * `/dream review` command (client.js keeps its own tiny copy because it is a
 * standalone browser-context module).
 *
 * Two production facts drive this module:
 *   1. `artifact.patch` is parsed by `parseDreamPatch` and only has the 5
 *      schema fields (schema/stage/baseRevision/summary/ops) — never `usage`
 *      or `model`. Real usage/model live on `artifact.job` and
 *      `artifact.validation`.
 *   2. Pending-op "before" values are not persisted in review artifacts, so
 *      they are derived from the store generation at `review.baseRevision`
 *      (falling back to the current store with an explicit source label).
 *      Create ops have no old value (∅).
 *
 * The diff is deliberately a compact, human-readable field list; client.js
 * renders the same structure, so the command and UI agree on old/new values.
 */

const META_KEYS = new Set([
  'op', 'tmpId', 'id', 'target', 'from', 'reason', 'supersedes', 'contradicts', 'by',
])

export const DIFF_FIELD_LABELS = Object.freeze({
  statement: '命题',
  title: '标题',
  kind: '类型',
  importance: '重要度',
  scope: '范围',
  tags: '标签',
  subjectKey: '主题键',
  profileSection: '画像分区',
  derivedFrom: '派生自',
  situation: '情境',
  insight: '洞见',
  action: '做法',
  outcome: '结果',
  limits: '边界',
  principle: '原则',
  trigger: '触发',
  guardrails: '护栏',
  procedure: '步骤',
  validations: '验证记录',
  context: '情境上下文',
  status: '状态',
  mergedFrom: '合并来源',
  from: '并入条目',
})

const UPDATE_FIELDS = Object.freeze({
  update_key: ['statement', 'title', 'kind', 'importance', 'scope', 'tags', 'subjectKey', 'profileSection', 'derivedFrom'],
  update_experience: ['situation', 'insight', 'action', 'outcome', 'limits', 'title', 'scope', 'tags', 'derivedFrom', 'context'],
  update_capability: ['principle', 'trigger', 'guardrails', 'limits', 'procedure', 'title', 'scope', 'tags', 'derivedFrom', 'validations'],
})

const CREATE_FIELDS = Object.freeze({
  create_key: ['statement', 'title', 'kind', 'importance', 'scope', 'tags', 'subjectKey', 'profileSection', 'derivedFrom'],
  create_experience: ['situation', 'insight', 'action', 'outcome', 'limits', 'context', 'title', 'scope', 'tags', 'derivedFrom'],
  create_capability: ['principle', 'trigger', 'guardrails', 'limits', 'procedure', 'title', 'scope', 'tags', 'derivedFrom'],
})

const TARGET_LAYER = Object.freeze({
  update_key: 'key',
  update_experience: 'experience',
  update_capability: 'capability',
  transition_key: 'key',
  transition_experience: 'experience',
  transition_capability: 'capability',
  merge_key: 'key',
})

const COLLECTION = Object.freeze({
  detail: 'details', key: 'keys', experience: 'experiences', capability: 'capabilities',
})

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function asObject(value) {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function finiteCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

const USAGE_FIELDS = ['inputTokens', 'input', 'outputTokens', 'output', 'cacheTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']

function hasUsageFields(raw) {
  const obj = asObject(raw)
  if (obj === null) return false
  return USAGE_FIELDS.some((field) => obj[field] !== undefined && obj[field] !== null)
}

/** Normalize the runner's TokenUsage shape; returns null when no usage object exists. */
export function normalizeReviewUsage(raw) {
  const src = asObject(raw)
  if (src === null) return null
  const inputTokens = finiteCount(src.inputTokens ?? src.input ?? 0)
  const outputTokens = finiteCount(src.outputTokens ?? src.output ?? 0)
  const cacheTokens = src.cacheTokens !== undefined
    ? finiteCount(src.cacheTokens)
    : finiteCount(src.cacheReadTokens ?? 0) + finiteCount(src.cacheWriteTokens ?? 0)
  const totalTokens = src.totalTokens !== undefined && Number(src.totalTokens) > 0
    ? finiteCount(src.totalTokens)
    : inputTokens + outputTokens + cacheTokens
  return { inputTokens, outputTokens, cacheTokens, totalTokens }
}

/**
 * Read model/provider/usage from the production artifact locations
 * (`artifact.job` / `artifact.validation`), with fallbacks for older artifacts
 * that stored them on `job.payload`. Never reads `artifact.patch` for these.
 */
export function reviewMetaOf(artifact) {
  const art = asObject(artifact) ?? {}
  const job = asObject(art.job) ?? {}
  const validation = asObject(art.validation) ?? {}
  const payload = asObject(job.payload) ?? {}
  const rawUsage = [job.usage, validation.usage]
    .find((candidate) => hasUsageFields(candidate)) ?? null
  // Keep the artifact's usage object as-is (job → validation fallback) so
  // consumers/tests see exactly what production stored; formatReviewUsage and
  // the UI normalize missing totals for display.
  const usage = rawUsage !== null ? { ...rawUsage } : null
  const model = nonEmptyString(job.model) ?? nonEmptyString(validation.model) ?? nonEmptyString(payload.model) ?? null
  const provider = nonEmptyString(job.provider) ?? nonEmptyString(validation.provider) ?? nonEmptyString(payload.provider) ?? null
  const reasoningEffort = nonEmptyString(job.reasoningEffort) ?? nonEmptyString(validation.reasoningEffort) ?? nonEmptyString(payload.reasoningEffort) ?? null
  return { model, provider, reasoningEffort, usage }
}

export function reviewModelLabel(meta) {
  const provider = nonEmptyString(meta?.provider)
  const model = nonEmptyString(meta?.model)
  if (provider !== null && model !== null) return `${provider}/${model}`
  return model ?? provider ?? '—'
}

export function formatReviewUsage(usage) {
  const normalized = normalizeReviewUsage(usage)
  if (normalized === null) return '—'
  const bits = [`input ${normalized.inputTokens}`, `output ${normalized.outputTokens}`]
  if (normalized.cacheTokens > 0) bits.push(`cache ${normalized.cacheTokens}`)
  bits.push(`合计 ${normalized.totalTokens} tokens`)
  return bits.join(' · ')
}

export function formatReviewDiffValue(value, max = 180) {
  if (value === null || value === undefined) return '∅'
  let text
  if (typeof value === 'string') text = value.length === 0 ? '（空）' : `「${value}」`
  else if (typeof value === 'number' || typeof value === 'boolean') text = String(value)
  else text = JSON.stringify(value)
  text = String(text).replace(/\s+/g, ' ')
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key])
    return out
  }
  return value === undefined ? null : value
}

function sameValue(a, b) {
  return JSON.stringify(stableValue(a)) === JSON.stringify(stableValue(b))
}

function unionStrings(...lists) {
  const out = []
  const seen = new Set()
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      const value = typeof item === 'string' ? item : String(item)
      if (!seen.has(value)) { seen.add(value); out.push(value) }
    }
  }
  return out
}

function collectionOf(store, layer) {
  if (asObject(store) === null || layer === null || layer === undefined) return null
  const key = COLLECTION[layer]
  if (key === undefined) return null
  return Array.isArray(store[key]) ? store[key] : null
}

function findRecord(store, layer, id) {
  if (typeof id !== 'string' || id.length === 0) return null
  if (layer !== null && layer !== undefined) {
    const collection = collectionOf(store, layer)
    if (collection === null) return null
    return collection.find((record) => record !== null && typeof record === 'object' && record.id === id) ?? null
  }
  for (const name of ['keys', 'experiences', 'capabilities', 'details']) {
    const collection = Array.isArray(store?.[name]) ? store[name] : []
    const hit = collection.find((record) => record !== null && typeof record === 'object' && record.id === id)
    if (hit !== undefined) return hit
  }
  return null
}

function statusMap(list, keyField = 'index') {
  const map = new Map()
  if (!Array.isArray(list)) return map
  for (const entry of list) {
    if (entry !== null && typeof entry === 'object' && Number.isInteger(entry[keyField])) map.set(entry[keyField], entry)
  }
  return map
}

function changeFor(field, before, after, { beforeAvailable = true, note = undefined, proposed = undefined } = {}) {
  const change = { field, before: before === undefined ? null : before, after: after === undefined ? null : after, beforeAvailable }
  if (proposed !== undefined) change.proposed = proposed
  if (note !== undefined) change.note = note
  return change
}

function buildChangesForUpdate(op, opName, target) {
  const changes = []
  const present = Boolean(target)
  const fields = UPDATE_FIELDS[opName] ?? []
  for (const field of fields) {
    const has = Object.prototype.hasOwnProperty.call(op, field)
    if (!has) continue
    if (field === 'context') {
      // Model-supplied context is ignored (derived from primary evidence).
      if (!sameValue(target?.context ?? null, op.context)) {
        changes.push(changeFor('context', target?.context ?? null, target?.context ?? null, {
          beforeAvailable: present,
          proposed: op.context,
          note: '模型提供的 context 不会生效：L3 情境由一手证据派生',
        }))
      }
      continue
    }
    if (field === 'validations') {
      // Model validations are ignored/preserved (E3: L4 validation is operator-signed).
      if (!sameValue(target?.validations ?? [], op.validations)) {
        changes.push(changeFor('validations', target?.validations ?? [], target?.validations ?? [], {
          beforeAvailable: present,
          proposed: op.validations,
          note: '模型不能修改验证记录；保持不变',
        }))
      }
      continue
    }
    if (field === 'derivedFrom') {
      const before = Array.isArray(target?.derivedFrom) ? target.derivedFrom : []
      const after = unionStrings(before, op.derivedFrom)
      if (!present || !sameValue(before, after)) changes.push(changeFor('derivedFrom', before, after, { beforeAvailable: present }))
      continue
    }
    const before = target !== null && target !== undefined ? (target[field] ?? null) : null
    const after = op[field]
    if (!present || !sameValue(before, after)) changes.push(changeFor(field, before, after, { beforeAvailable: present }))
  }
  return changes
}

function buildChangesForCreate(op, opName) {
  const changes = []
  const fields = CREATE_FIELDS[opName] ?? []
  const seen = new Set()
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(op, field)) continue
    seen.add(field)
    if (field === 'context') {
      // create_experience accepts `context` only for backwards compatibility;
      // the plugin derives L3 context from primary evidence and ignores it.
      changes.push(changeFor('context', null, null, {
        proposed: op.context,
        note: '模型提供的 context 不会生效：L3 情境由一手证据派生',
      }))
      continue
    }
    changes.push(changeFor(field, null, op[field]))
  }
  // Unknown / legacy content fields (e.g. old `validations` on create_capability):
  // show what the model proposed but flag anything the validator will not apply.
  if (opName === 'create_capability' && Object.prototype.hasOwnProperty.call(op, 'validations')) {
    changes.push(changeFor('validations', null, null, {
      proposed: op.validations,
      note: '模型不能写入验证记录（E3：L4 验证只能由 operator 签发）',
    }))
  }
  for (const [field, value] of Object.entries(op)) {
    if (META_KEYS.has(field) || seen.has(field) || field === 'validations') continue
    if (field === 'scope' || field === 'tags') continue
    changes.push(changeFor(field, null, value))
  }
  return changes
}

function buildChangesForMerge(op, target, store) {
  const changes = []
  const present = Boolean(target)
  const fromIds = Array.isArray(op.from) ? op.from : []
  const fromKeys = fromIds.map((id) => findRecord(store, 'key', id)).filter((record) => record !== null)
  const beforeMerged = Array.isArray(target?.mergedFrom) ? target.mergedFrom : []
  const afterMerged = unionStrings(beforeMerged, fromIds)
  if (!present || !sameValue(beforeMerged, afterMerged)) changes.push(changeFor('mergedFrom', beforeMerged, afterMerged, { beforeAvailable: present }))
  const beforeDerived = Array.isArray(target?.derivedFrom) ? target.derivedFrom : []
  const afterDerived = unionStrings(beforeDerived, ...fromKeys.map((key) => key.derivedFrom ?? []), op.derivedFrom ?? [])
  if (!present || !sameValue(beforeDerived, afterDerived)) changes.push(changeFor('derivedFrom', beforeDerived, afterDerived, { beforeAvailable: present }))
  const beforeTags = Array.isArray(target?.tags) ? target.tags : []
  const afterTags = unionStrings(beforeTags, ...fromKeys.map((key) => key.tags ?? []))
  if (!present || !sameValue(beforeTags, afterTags)) changes.push(changeFor('tags', beforeTags, afterTags, { beforeAvailable: present }))
  if (fromKeys.length !== fromIds.length) {
    changes.push(changeFor('from', fromIds, fromIds.filter((id) => fromKeys.some((key) => key.id === id)), {
      beforeAvailable: present,
      note: '部分来源 key 在旧值快照中不可读',
    }))
  }
  return changes
}

/**
 * Build per-op old→new field diffs for a dream artifact.
 *
 * @param {object} artifact  result of readDreamArtifacts()
 * @param {{ baseStore?: object|null, originalStore?: object|null,
 *           baseSource?: string, originalSource?: string }} [options]
 */
export function buildReviewDiff(artifact, options = {}) {
  const art = asObject(artifact) ?? {}
  const review = asObject(art.review) ?? {}
  const patch = asObject(art.patch) ?? {}
  const validation = asObject(art.validation) ?? {}
  const ops = Array.isArray(patch.ops) ? patch.ops : []
  const verdicts = statusMap(validation.ops)
  const reviewOps = statusMap(review.ops)
  const baseRevision = review.baseRevision ?? patch.baseRevision ?? null
  const originalRevision = review.originalBaseRevision ?? null
  const baseStore = asObject(options.baseStore)
  const originalStore = asObject(options.originalStore)
  const baseSource = options.baseSource ?? (baseStore !== null ? 'baseRevision' : 'unavailable')
  const originalSource = options.originalSource ?? (originalStore !== null ? 'originalBaseRevision' : 'unavailable')

  const pendingIndexes = Array.isArray(review.pendingOpIndexes)
    ? review.pendingOpIndexes
    : [...reviewOps.values()].filter((entry) => entry?.decision === 'review').map((entry) => entry.index)
  const pendingSet = new Set(pendingIndexes)

  const outOps = []
  for (let index = 0; index < ops.length; index += 1) {
    const op = asObject(ops[index]) ?? {}
    const opName = typeof op.op === 'string' ? op.op : 'unknown'
    const verdict = verdicts.get(index) ?? null
    const revOp = reviewOps.get(index) ?? null
    const decision = revOp?.decision ?? verdict?.decision ?? null
    const isPending = pendingSet.has(index) || decision === 'review'
    const isCreate = opName.startsWith('create_')
    const layer = TARGET_LAYER[opName] ?? (opName === 'flag_review' ? (typeof op.layer === 'string' ? op.layer : null) : null)
    const targetId = isCreate
      ? (typeof op.tmpId === 'string' ? op.tmpId : null)
      : (instanceString(op.id) ?? instanceString(op.target))

    let store = null
    let beforeSource = 'none'
    if (!isCreate) {
      if (isPending) {
        store = baseStore
        beforeSource = store !== null ? baseSource : 'unavailable'
      } else {
        store = originalStore ?? baseStore
        beforeSource = originalStore !== null ? originalSource : (baseStore !== null ? baseSource : 'unavailable')
      }
    }
    const target = isCreate ? null : findRecord(store, layer, targetId)
    const targetFound = target !== null
    const beforeAvailable = isCreate || targetFound
    let changes = []
    let note = null
    switch (opName) {
      case 'update_key':
      case 'update_experience':
      case 'update_capability':
        changes = buildChangesForUpdate(op, opName, target)
        break
      case 'create_key':
      case 'create_experience':
      case 'create_capability':
        changes = buildChangesForCreate(op, opName)
        break
      case 'transition_key':
      case 'transition_experience':
      case 'transition_capability':
        changes = [changeFor('status', target?.status ?? null, op.to ?? null, { beforeAvailable })]
        break
      case 'merge_key':
        changes = buildChangesForMerge(op, target, store)
        note = targetFound
          ? `合并 ${Array.isArray(op.from) ? op.from.join('、') : ''} 到 ${op.target ?? '?'}：保留目标命题并并入来源的证据/标签`
          : '旧值快照不可读：无法展示目标与来源 key 的原值'
        break
      case 'flag_review':
        note = '仅提交人工复核标记，不修改记录内容'
        break
      default: {
        const beforeAvailableGeneric = beforeAvailable
        for (const [field, value] of Object.entries(op)) {
          if (META_KEYS.has(field)) continue
          const before = target !== null && target !== undefined ? (target[field] ?? null) : null
          if (!targetFound || !sameValue(before, value)) changes.push(changeFor(field, before, value, { beforeAvailable: beforeAvailableGeneric }))
        }
        break
      }
    }
    if (!isCreate && beforeSource === 'unavailable' && targetId !== null) {
      note = note !== null ? `${note}；旧值不可读（base 修订不可用）` : '旧值不可读（base 修订不可用）'
    }
    outOps.push({
      index,
      op: opName,
      targetId,
      targetLayer: layer,
      decision,
      pending: isPending,
      isCreate,
      targetFound,
      beforeSource,
      beforeAvailable,
      changes,
      note,
    })
  }
  return {
    beforeRevision: baseRevision,
    beforeSource: baseSource,
    originalBeforeRevision: originalRevision,
    originalBeforeSource: originalSource,
    ops: outOps,
  }
}

function instanceString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Resolve the store snapshot(s) a review diff should use and build the diff.
 * `review.baseRevision` is the state the pending ops were validated against;
 * the current store is only a labelled fallback when that generation is gone.
 * Non-pending (already applied) ops prefer `originalBaseRevision` so their
 * before value predates the auto-commit where possible.
 */
export async function loadReviewDiff(artifact, repo) {
  const review = asObject(artifact?.review) ?? {}
  const patch = asObject(artifact?.patch) ?? {}
  const baseRevision = review.baseRevision ?? patch.baseRevision ?? null
  const originalRevision = review.originalBaseRevision ?? null
  let baseStore = null
  let originalStore = null
  let baseSource = 'unavailable'
  let originalSource = 'unavailable'
  if (repo !== null && repo !== undefined && typeof repo.readRevision === 'function') {
    if (baseRevision !== null && baseRevision !== undefined) {
      try {
        const loaded = await repo.readRevision(baseRevision)
        if (asObject(loaded?.store) !== null) { baseStore = loaded.store; baseSource = 'baseRevision' }
      } catch { /* generation pruned or unreadable → labelled fallback below */ }
    }
    if (originalRevision !== null && originalRevision !== undefined && Number(originalRevision) !== Number(baseRevision)) {
      try {
        const loaded = await repo.readRevision(originalRevision)
        if (asObject(loaded?.store) !== null) { originalStore = loaded.store; originalSource = 'originalBaseRevision' }
      } catch { /* optional */ }
    }
    if (baseStore === null && typeof repo.readCurrent === 'function') {
      try {
        const current = await repo.readCurrent()
        if (asObject(current?.store) !== null) { baseStore = current.store; baseSource = 'current' }
      } catch { /* unavailable */ }
    }
  }
  return buildReviewDiff(artifact, { baseStore, originalStore, baseSource, originalSource })
}
