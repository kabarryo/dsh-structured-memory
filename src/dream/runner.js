/**
 * dsh-structured-memory v3 — dream cycle runner (plan §5.1–§5.7, §8.2;
 * contract section C).
 *
 * One cycle is a resumable, lock-guarded pass over the cursor-driven stages:
 *
 *   integrate (L1 → L2) → distill (L2 → L3) → generalize (L3 → L4)
 *
 * Each stage: build prompt from the current read-only snapshot → model call →
 * parse patch → deterministic validator → auto-mode policy → apply accepted
 * ops via repository.commit(baseRevision) → persist artifacts + review/job.
 * Review ops never mutate the store; they become a pending proposal whose
 * baseRevision is the revision AFTER auto-applied ops. `conservative` stops
 * at the first pending stage; `balanced`/`autonomous` also stop there (E5
 * pending barrier): a pending review must stay based on the current revision,
 * and letting a downstream stage commit would immediately make it stale. A
 * cycle never enqueues another cycle.
 *
 * Model access: `createModelClient(llm)` adapts the host `llm.stream()` API via
 * the host BlockAssembler (lazily imported). Unit tests inject a plain
 * `{complete}` fake as `client`. A missing model/client returns
 * `blocked_no_model` without ever borrowing a session model or throwing.
 */

import { randomBytes } from 'node:crypto'
import { ensureConfig, requireModel } from '../config.js'
import { estimateTokensCjkAware, startOfLocalDay } from '../util.js'
import { stripPrivateSpans, sha256Hex } from '../schema/privacy.js'
import { isSuppressed, isTombstoned } from '../lifecycle.js'
import { parseDreamPatch } from './patch.js'
import { validateDreamPatch, applyValidatedPatch, isInertCandidateOp } from './validators.js'
import { applyPolicy, summarizePolicy } from './policy.js'
import { buildDreamPrompt, buildStageInput } from './prompts.js'
import {
  ALL_DREAM_STAGES,
  DEFAULT_DREAM_HEARTBEAT_MS,
  DEFAULT_DREAM_LOCK_TTL_MS,
  DREAM_STAGE_ORDER,
  acquireDreamLock,
  releaseDreamLock,
  renewDreamLock,
  newDreamId,
  writeDreamArtifacts,
  readDreamArtifacts,
  writeReview,
  jobArtifactOf,
  selectStageInputs,
  listPendingReviews,
  acquireReviewLock,
  releaseReviewLock,
} from './queue.js'

const MAX_PROMPT_SHRINK_STEPS = 12
const ZERO_USAGE = Object.freeze({ inputTokens: 0, outputTokens: 0, cacheTokens: 0 })

/* ------------------------------- helpers -------------------------------- */

function toClock(now) {
  if (typeof now === 'function') return () => Number(now())
  if (now === undefined || now === null) return () => Date.now()
  return () => Number(now)
}

function clockNow(now) {
  return toClock(now)()
}

function scrubText(text, maxChars = 800) {
  let out
  try {
    out = stripPrivateSpans(String(text ?? '')).text
  } catch {
    out = String(text ?? '')
  }
  if (out.length > maxChars) out = `${out.slice(0, maxChars)}…`
  return out
}

function scrubRawOutput(text) {
  let out
  let removed = 0
  try {
    const stripped = stripPrivateSpans(String(text ?? ''))
    out = stripped.text
    removed = stripped.removed
  } catch {
    out = String(text ?? '')
  }
  // Never persist raw model output (it may echo private memory or secrets).
  // Diagnostics keep only non-reversible metadata: length, a hash of the
  // public/scrubbed text, and privacy flags. Older artifacts that still hold
  // a 2000-char prefix are matched by purge prefix needles.
  return {
    redacted: true,
    length: out.length,
    sha256: sha256Hex(out),
    privateSpansRemoved: removed,
  }
}

/** Coerce the host TokenUsage / a fake client's usage into the runner shape. */
export function normalizeUsage(raw) {
  const src = raw !== null && typeof raw === 'object' ? raw : {}
  const num = (value) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
  }
  const inputTokens = num(src.inputTokens ?? src.input ?? 0)
  const outputTokens = num(src.outputTokens ?? src.output ?? 0)
  const cacheTokens = src.cacheTokens !== undefined
    ? num(src.cacheTokens)
    : num(src.cacheReadTokens ?? 0) + num(src.cacheWriteTokens ?? 0)
  const totalTokens = src.totalTokens !== undefined
    ? num(src.totalTokens)
    : inputTokens + outputTokens + cacheTokens
  return { inputTokens, outputTokens, cacheTokens, totalTokens }
}

function addUsage(target, usage) {
  target.inputTokens += usage.inputTokens
  target.outputTokens += usage.outputTokens
  target.cacheTokens += usage.cacheTokens
  return target
}

/** Daily token budget check (0 disables a limit). Cached input counts as input. */
export function usageLimitReached(config, used) {
  const budget = config?.budget ?? {}
  const maxInput = Number(budget.maxDailyInputTokens) || 0
  const maxOutput = Number(budget.maxDailyOutputTokens) || 0
  const usedInput = (Number(used?.inputTokens) || 0) + (Number(used?.cacheTokens) || 0)
  const usedOutput = Number(used?.outputTokens) || 0
  if (maxInput > 0 && usedInput >= maxInput) return true
  if (maxOutput > 0 && usedOutput >= maxOutput) return true
  return false
}

const OP_TEXT_FIELDS = [
  'statement', 'title', 'content', 'quote', 'situation', 'insight', 'outcome',
  'action', 'limits', 'principle', 'trigger', 'reason',
]

/**
 * Defense in depth for plan §4.6: a stale or crafted accepted op must never
 * resurrect suppressed or tombstoned/archived content. True when the op's text
 * matches a suppression, or any record it references is forgotten/archived.
 */
function opTouchesForgotten(store, opDef) {
  if (opDef === null || opDef === undefined || typeof opDef !== 'object') return false
  const callSuppressed = (value, options) => {
    try { return isSuppressed(store, value, options) === true } catch { return false }
  }
  const options = typeof opDef.subjectKey === 'string' && opDef.subjectKey.length > 0
    ? { subjectKey: opDef.subjectKey }
    : undefined
  if (callSuppressed(opDef, options)) return true
  for (const field of OP_TEXT_FIELDS) {
    const value = opDef[field]
    if (typeof value === 'string' && value.trim().length > 0 && callSuppressed(value, options)) return true
  }
  for (const field of ['procedure', 'guardrails']) {
    const value = opDef[field]
    const items = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : [])
    for (const item of items) if (typeof item === 'string' && callSuppressed(item)) return true
  }
  const ids = []
  for (const field of ['id', 'target', 'by']) {
    if (typeof opDef[field] === 'string' && opDef[field].length > 0) ids.push(opDef[field])
  }
  for (const field of ['derivedFrom', 'from', 'supersedes', 'contradicts']) {
    if (Array.isArray(opDef[field])) for (const id of opDef[field]) if (typeof id === 'string') ids.push(id)
  }
  if (Array.isArray(opDef.validations)) {
    for (const validation of opDef.validations) {
      if (typeof validation?.l3Id === 'string') ids.push(validation.l3Id)
    }
  }
  if (ids.length === 0) return false
  const byId = new Map()
  for (const collection of ['details', 'keys', 'experiences', 'capabilities']) {
    for (const record of store?.[collection] ?? []) {
      if (typeof record?.id === 'string') byId.set(record.id, record)
    }
  }
  for (const id of ids) {
    const record = byId.get(id)
    if (record === undefined) continue
    try {
      if (isTombstoned(record) || isSuppressed(store, record)) return true
    } catch { /* ignore */ }
  }
  return false
}

const FORGOTTEN_ERROR_CODES = new Set([
  'suppressed', 'suppressed-content', 'tombstoned-reference', 'tombstoned-record',
])

/**
 * Some validator versions report suppressed/tombstoned ops as fatal errors
 * (ok:false, all ops rejected). For the runner that is equivalent to "every op
 * was rejected because it revives forgotten content": the stage must complete
 * as a no-op (no pending review, cursor advances) instead of failing forever.
 */
function isForgottenOnlyRejection(validation) {
  if (validation === null || validation === undefined || validation.ok === true) return false
  const errors = Array.isArray(validation.errors) ? validation.errors : []
  if (errors.length === 0 || !errors.every((error) => FORGOTTEN_ERROR_CODES.has(error?.code))) return false
  const ops = Array.isArray(validation.ops) ? validation.ops : []
  return ops.every((entry) => entry?.decision === 'reject')
}

function estimatePromptTokens(prompt) {
  const system = typeof prompt?.system === 'string' ? prompt.system : ''
  let messages = ''
  try {
    messages = JSON.stringify(prompt?.messages ?? [])
  } catch {
    messages = String(prompt?.messages ?? '')
  }
  return estimateTokensCjkAware(`${system}\n${messages}`)
}

function buildPromptArgs({ stage, store, config, baseRevision, selection }) {
  return {
    stage,
    store,
    config,
    baseRevision,
    newDetails: selection.newDetails,
    newKeys: selection.newKeys,
    newExperiences: selection.newExperiences,
    existingKeys: selection.existingKeys,
    existingExperiences: selection.existingExperiences,
  }
}

/** Halve the input size (new items first, then context) for the per-call budget. */
function shrinkSelection(selection) {
  const half = (arr) => {
    const list = Array.isArray(arr) ? arr : []
    if (list.length <= 1) return list
    return list.slice(0, Math.max(1, Math.ceil(list.length / 2)))
  }
  const srcKeys = Array.isArray(selection.existingKeys) ? selection.existingKeys : []
  const srcExperiences = Array.isArray(selection.existingExperiences) ? selection.existingExperiences : []
  const next = {
    ...selection,
    newDetails: half(selection.newDetails),
    newKeys: half(selection.newKeys),
    newExperiences: half(selection.newExperiences),
    existingKeys: half(srcKeys),
    existingExperiences: half(srcExperiences),
  }
  const shrunk = next.newDetails.length !== selection.newDetails.length ||
    next.newKeys.length !== selection.newKeys.length ||
    next.newExperiences.length !== selection.newExperiences.length ||
    next.existingKeys.length !== srcKeys.length ||
    next.existingExperiences.length !== srcExperiences.length
  if (!shrunk) return null
  next.counts = {
    details: next.newDetails.length,
    keys: next.newKeys.length,
    experiences: next.newExperiences.length,
  }
  return next
}

/** Rough output-token need for one new item (JSON answer + its share of reasoning). */
function estimateItemOutputTokens(layer, record) {
  const chars = (value) => (typeof value === 'string' ? value.length : 0)
  if (layer === 'detail') return 220 + Math.ceil(chars(record?.content) * 0.22)
  if (layer === 'key') return 220 + Math.ceil(chars(record?.statement) * 0.18)
  if (layer === 'experience') {
    return 260 + Math.ceil((
      chars(record?.situation) + chars(record?.insight) + chars(record?.action) +
      chars(record?.outcome) + chars(record?.limits)
    ) * 0.15)
  }
  return 300
}

/**
 * Reasoning models can spend most of maxOutputTokensPerCall on thinking before
 * writing the JSON patch. `batchSize` stays the hard cap; this token-aware split
 * caps the *new* items per call by a content-size estimate so one call's
 * reasoning + answer fit. Existing context is left to the input-token shrink
 * loop, and a provider-reported truncation retries with half the new items.
 */
function limitSelectionForOutput(selection, stage, config) {
  const maxOut = Number(config?.budget?.maxOutputTokensPerCall) || 0
  if (maxOut <= 0) return selection
  const target = Math.max(1200, Math.floor(maxOut * 0.6))
  const take = (items, layer) => {
    const list = Array.isArray(items) ? items : []
    if (list.length <= 1) return list
    const picked = []
    let cost = 0
    for (const item of list) {
      const itemCost = estimateItemOutputTokens(layer, item)
      if (picked.length > 0 && cost + itemCost > target) break
      picked.push(item)
      cost += itemCost
      if (cost >= target) break
    }
    return picked
  }
  const newDetails = stage === 'integrate' ? take(selection.newDetails, 'detail') : []
  const newKeys = stage === 'distill' ? take(selection.newKeys, 'key') : []
  const newExperiences = stage === 'generalize' ? take(selection.newExperiences, 'experience') : []
  const unchanged = newDetails.length === (selection.newDetails?.length ?? 0) &&
    newKeys.length === (selection.newKeys?.length ?? 0) &&
    newExperiences.length === (selection.newExperiences?.length ?? 0)
  if (unchanged) return selection
  return {
    ...selection, newDetails, newKeys, newExperiences,
    counts: { details: newDetails.length, keys: newKeys.length, experiences: newExperiences.length },
  }
}

/** Halve only the stage's new items for one truncation retry (null when nothing to shrink). */
function halveNewSelection(selection) {
  const half = (items) => {
    const list = Array.isArray(items) ? items : []
    if (list.length <= 1) return list
    return list.slice(0, Math.max(1, Math.ceil(list.length / 2)))
  }
  const newDetails = half(selection.newDetails)
  const newKeys = half(selection.newKeys)
  const newExperiences = half(selection.newExperiences)
  const changed = newDetails.length !== (selection.newDetails?.length ?? 0) ||
    newKeys.length !== (selection.newKeys?.length ?? 0) ||
    newExperiences.length !== (selection.newExperiences?.length ?? 0)
  if (!changed) return null
  return {
    ...selection, newDetails, newKeys, newExperiences,
    counts: { details: newDetails.length, keys: newKeys.length, experiences: newExperiences.length },
  }
}

function makeBaseArtifact({ dreamId, stage, baseRevision, at, selection, stageInput }) {
  let input = {}
  if (stageInput !== null && typeof stageInput === 'object' && !Array.isArray(stageInput)) {
    const { store: _store, config: _config, ...rest } = stageInput
    input = rest
  } else if (stageInput !== undefined && stageInput !== null) {
    input = { input: stageInput }
  }
  return {
    dreamId,
    stage,
    baseRevision,
    createdAt: at,
    counts: selection.counts,
    newDetailIds: selection.newDetails.map((detail) => detail.id),
    newKeyIds: selection.newKeys.map((key) => key.id),
    newExperienceIds: selection.newExperiences.map((experience) => experience.id),
    ...input,
  }
}

const STAGE_INPUT_FIELD = Object.freeze({
  integrate: 'newDetails',
  distill: 'newKeys',
  generalize: 'newExperiences',
})
const STAGE_CURSOR_KEY = Object.freeze({
  integrate: 'processedDetailIds',
  distill: 'processedKeyIds',
  generalize: 'processedExperienceIds',
})
const CURSOR_LIMIT = 20000

/**
 * E5: the selection-input ids an op consumes. Create/update ops cite their
 * evidence layer through `derivedFrom`; ops without it (or transitions) fall
 * back to "no selection input".
 */
function deriveOpInputIds(opDef) {
  const ids = []
  if (Array.isArray(opDef?.derivedFrom)) {
    for (const id of opDef.derivedFrom) if (typeof id === 'string' && id.length > 0) ids.push(id)
  }
  return [...new Set(ids)]
}

/** Selection-input ids of one stage (the ids the cursor would advance). */
function stageSelectionInputIds(stage, selection) {
  if (stage === 'integrate') return (selection?.newDetails ?? []).map((detail) => detail.id)
  if (stage === 'distill') return (selection?.newKeys ?? []).map((key) => key.id)
  if (stage === 'generalize') return (selection?.newExperiences ?? []).map((experience) => experience.id)
  return []
}

/**
 * `{opInputs: {opIndex: [inputId]}, inputIds: [inputId]}` for review ops.
 *
 * E5/P1-B: an op cites its selection inputs through `derivedFrom`, but a
 * protected update/merge/transition may cite only its target (or nothing at
 * all). Such an op must not silently swallow the whole stage selection: when
 * it references NO stage input, conservatively hold every stage selection input
 * for it, so a stale rejection can re-propose that evidence later.
 */
function buildOpInputMap(ops, stage, selection) {
  const stageInputIds = stageSelectionInputIds(stage, selection)
  const stageSet = new Set(stageInputIds)
  const opInputs = {}
  const inputIds = []
  for (const entry of ops ?? []) {
    const index = entry?.index ?? entry?.opIndex
    if (!Number.isInteger(index)) continue
    const cited = deriveOpInputIds(entry.opDef).filter((id) => stageSet.has(id))
    const ids = cited.length > 0 ? cited : [...stageInputIds]
    opInputs[String(index)] = ids
    for (const id of ids) if (!inputIds.includes(id)) inputIds.push(id)
  }
  return { opInputs, inputIds }
}

/**
 * Ids of selection inputs that already back an unresolved review of each
 * stage. They stay unprocessed (cursor retention) and must not be re-proposed
 * into a second pending review.
 */
function heldInputIdsByStage(root) {
  const held = { integrate: new Set(), distill: new Set(), generalize: new Set() }
  let reviews = []
  try { reviews = listPendingReviews(root) } catch { reviews = [] }
  for (const item of reviews) {
    const stage = item?.stage
    if (stage === undefined || stage === null || held[stage] === undefined) continue
    const review = item.review ?? {}
    const ids = []
    if (Array.isArray(review.inputIds)) ids.push(...review.inputIds)
    const opInputs = review.opInputs
    if (opInputs !== null && typeof opInputs === 'object') {
      for (const value of Object.values(opInputs)) if (Array.isArray(value)) ids.push(...value)
    }
    for (const id of ids) if (typeof id === 'string' && id.length > 0) held[stage].add(id)
  }
  return held
}

/** Drop selection inputs already held by an unresolved review of this stage. */
function dropHeldInputs(selection, stage, held) {
  const field = STAGE_INPUT_FIELD[stage]
  if (field === undefined || held.size === 0) return selection
  const list = Array.isArray(selection[field]) ? selection[field] : []
  const kept = list.filter((item) => !held.has(item.id))
  if (kept.length === list.length) return selection
  const next = { ...selection, [field]: kept }
  next.counts = {
    ...(selection.counts ?? {}),
    details: field === 'newDetails' ? kept.length : (selection.counts?.details ?? 0),
    keys: field === 'newKeys' ? kept.length : (selection.counts?.keys ?? 0),
    experiences: field === 'newExperiences' ? kept.length : (selection.counts?.experiences ?? 0),
  }
  if (kept.length === 0) {
    next.none = true
    next.reason = 'inputs-awaiting-review'
  }
  return next
}

/**
 * E4/E5: which pending ops would actually be applied by an explicit user
 * acceptance. Re-validating ONLY the pending ops with `userAccept:true` is the
 * same computation `acceptProposal` performs, so the review artifact and the
 * planner agree. Returns null when the analysis cannot run (caller falls back
 * to "all pending ops look acceptable").
 */
function analyzePendingAcceptability({ store, revision, patch, stage, config, opIndexes, now, dreamId }) {
  const indexes = Array.isArray(opIndexes) ? [...new Set(opIndexes)].sort((a, b) => a - b) : []
  if (indexes.length === 0) return { acceptableOpIndexes: [], notAcceptableOpIndexes: [] }
  try {
    const revalidated = validateDreamPatch({
      store,
      revision,
      patch: { ...patch, baseRevision: revision },
      stage,
      config,
      now,
      userAccept: true,
      opIndexes: indexes,
      dreamId,
    })
    if (revalidated === null || revalidated === undefined || revalidated.ok !== true) return null
    const acceptable = []
    for (const entry of revalidated.ops ?? []) {
      // P2: an op that would only store an inert candidate cannot be accepted
      // into anything active — it is not acceptable, even with userAccept.
      if (entry?.decision === 'accept' && !isInertCandidateOp(entry)) acceptable.push(entry.index)
    }
    const acceptableOpIndexes = [...new Set(acceptable)].sort((a, b) => a - b)
    return {
      acceptableOpIndexes,
      notAcceptableOpIndexes: indexes.filter((index) => !acceptableOpIndexes.includes(index)),
    }
  } catch {
    return null
  }
}

/** Union of the review-recorded inputs for the given op indexes. */
function inputsForOps(review, opIndexes) {
  const ids = []
  const opInputs = review?.opInputs
  for (const index of opIndexes ?? []) {
    const list = opInputs !== null && typeof opInputs === 'object' ? opInputs[String(index)] : null
    if (Array.isArray(list)) for (const id of list) if (typeof id === 'string' && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/**
 * Mark selection inputs as processed (E5). Called after a successful accept or
 * an explicit non-stale rejection so the same evidence is not proposed again.
 * Best effort: a lost cursor write only re-proposes identical content, which
 * the deterministic validator dedupes.
 */
function markStageInputsProcessed(coordination, stage, inputIds, revision, at) {
  const cursorKey = STAGE_CURSOR_KEY[stage]
  if (cursorKey === undefined || !Array.isArray(inputIds) || inputIds.length === 0) return false
  try {
    // P2/R4: merge against the LATEST cursor inside one transaction. A runner
    // completing a stage concurrently with an accept/reject must never clobber
    // the ids the other writer just processed (and vice versa).
    if (typeof coordination.markDreamInputsProcessed === 'function') {
      coordination.markDreamInputsProcessed(cursorKey, inputIds, { revision, at, limit: CURSOR_LIMIT })
      return true
    }
    const cursor = coordination.getDreamCursor()
    const next = advanceCursor(cursor, {
      stage,
      selection: {
        newDetails: stage === 'integrate' ? inputIds.map((id) => ({ id })) : [],
        newKeys: stage === 'distill' ? inputIds.map((id) => ({ id })) : [],
        newExperiences: stage === 'generalize' ? inputIds.map((id) => ({ id })) : [],
      },
      revision,
      at,
    })
    coordination.setDreamCursor(next)
    return true
  } catch {
    return false
  }
}

function advanceCursor(cursor, { stage, selection, revision, at, holdIds = null }) {
  const hold = holdIds === null || holdIds === undefined ? null : new Set(holdIds)
  const next = {
    processedDetailIds: [...(cursor?.processedDetailIds ?? [])],
    processedKeyIds: [...(cursor?.processedKeyIds ?? [])],
    processedExperienceIds: [...(cursor?.processedExperienceIds ?? [])],
    revision: Number(revision) || Number(cursor?.revision) || 0,
    at,
  }
  const add = (list, ids) => {
    const set = new Set(list)
    for (const id of ids) {
      if (typeof id !== 'string' || id.length === 0) continue
      if (hold !== null && hold.has(id)) continue
      set.add(id)
    }
    return [...set]
  }
  if (stage === 'integrate') next.processedDetailIds = add(next.processedDetailIds, selection.newDetails.map((detail) => detail.id))
  else if (stage === 'distill') next.processedKeyIds = add(next.processedKeyIds, selection.newKeys.map((key) => key.id))
  else if (stage === 'generalize') next.processedExperienceIds = add(next.processedExperienceIds, selection.newExperiences.map((experience) => experience.id))
  for (const key of ['processedDetailIds', 'processedKeyIds', 'processedExperienceIds']) {
    if (next[key].length > CURSOR_LIMIT) next[key] = next[key].slice(-CURSOR_LIMIT)
  }
  return next
}

/* --------------------------- host model client --------------------------- */

let llmModulePromise = null

async function loadBlockAssembler(llm) {
  if (llm !== null && llm !== undefined && typeof llm.BlockAssembler === 'function') return llm.BlockAssembler
  if (llmModulePromise === null) llmModulePromise = import('@deepseek-ai/dsh-llm')
  const mod = await llmModulePromise
  if (mod === null || mod === undefined || typeof mod.BlockAssembler !== 'function') {
    throw new Error('BlockAssembler export is unavailable in @deepseek-ai/dsh-llm')
  }
  return mod.BlockAssembler
}

/**
 * Adapt the host `ctx.get('llm')` stream API to the runner's `complete()` shape.
 * `llm.stream(options)` yields chunks pushed into BlockAssembler; text blocks
 * are concatenated (reasoning blocks only used as a fallback, like the v2 host
 * call). Errors thrown by the stream propagate as coded Errors.
 */
export function createModelClient(llm, { now = Date.now } = {}) {
  const clock = toClock(now)
  return {
    async complete({ provider, model, reasoningEffort, system, messages, maxTokens, sessionId, stage } = {}) {
      if (llm === null || llm === undefined || typeof llm.stream !== 'function') {
        const error = new Error('llm service is unavailable (llm.stream is missing)')
        error.code = 'llm-unavailable'
        throw error
      }
      let BlockAssembler
      try {
        BlockAssembler = await loadBlockAssembler(llm)
      } catch (cause) {
        const error = new Error(`BlockAssembler unavailable: ${cause instanceof Error ? cause.message : String(cause)}`)
        error.code = 'llm-unavailable'
        throw error
      }
      const assembler = new BlockAssembler()
      const options = {
        provider,
        model,
        system,
        messages: Array.isArray(messages) ? messages : [],
        maxTokens,
      }
      if (typeof sessionId === 'string' && sessionId.length > 0) options.sessionId = sessionId
      if (typeof reasoningEffort === 'string' && reasoningEffort.length > 0) options.reasoningEffort = reasoningEffort
      let chunkCount = 0
      for await (const chunk of llm.stream(options)) {
        chunkCount += 1
        assembler.push(chunk)
      }
      const finish = assembler.finish ?? null
      if (finish !== null && finish.kind === 'error') {
        const failure = finish.failure ?? {}
        const error = new Error(`llm error: ${failure.message ?? 'unknown upstream error'}`)
        error.code = 'llm-failed'
        error.finish = finish
        throw error
      }
      if (finish !== null && finish.kind === 'aborted') {
        const failure = finish.failure ?? {}
        const error = new Error(`llm call aborted: ${failure.message ?? 'aborted'}`)
        error.code = 'llm-aborted'
        error.finish = finish
        throw error
      }
      const blocks = typeof assembler.blocks === 'function' ? assembler.blocks() : []
      const answerText = blocks.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('\n')
      const reasoningText = blocks.filter((block) => block?.type === 'reasoning').map((block) => block.text ?? '').join('\n')
      const text = answerText.length > 0 ? answerText : reasoningText
      return {
        text,
        usage: normalizeUsage(assembler.usage),
        provider: provider ?? null,
        model: model ?? null,
        finish: finish ?? null,
        stage: stage ?? null,
        chunks: chunkCount,
        at: clock(),
      }
    },
  }
}

/* ------------------------------ cycle runner ----------------------------- */

/**
 * Run one dream cycle (possibly chained stages, each at most once).
 *
 * @param {{repo: object, config: object, client: {complete: Function}|null,
 *          trigger?: string, stages?: string[]|string|null, now?: Function|number,
 *          baseRevision?: number|null, sessionId?: string|null,
 *          leaseTtlMs?: number, heartbeatMs?: number,
 *          timerApi?: {setInterval: Function, clearInterval: Function}}} args
 */
export async function runDreamCycle({
  repo, config, client, trigger = 'manual', stages = null, now = Date.now,
  baseRevision = null, sessionId = null,
  leaseTtlMs = DEFAULT_DREAM_LOCK_TTL_MS,
  heartbeatMs = DEFAULT_DREAM_HEARTBEAT_MS,
  timerApi = null,
} = {}) {
  config = ensureConfig(config ?? repo?.config ?? {})
  const clock = toClock(now)
  const root = repo.root
  const coordination = repo.coordination
  // The dream lock, the job lease and the heartbeat all share one TTL. Every
  // renewal extends both; heartbeatMs must stay well below the TTL so a long
  // model stage (>10 min by default) is never treated as stale/stolen.
  const leaseTtl = Math.max(1, Number(leaseTtlMs) || DEFAULT_DREAM_LOCK_TTL_MS)
  const rawHeartbeat = Number(heartbeatMs)
  const heartbeatInterval = Number.isFinite(rawHeartbeat) && rawHeartbeat > 0 ? Math.max(1, rawHeartbeat) : DEFAULT_DREAM_HEARTBEAT_MS
  const timerImpl = timerApi !== null && typeof timerApi === 'object' &&
    typeof timerApi.setInterval === 'function' && typeof timerApi.clearInterval === 'function'
    ? timerApi
    : {
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (handle) => clearInterval(handle),
      }
  const startedAt = clock()
  const dayStart = startOfLocalDay(startedAt)
  const triggerArg = typeof trigger === 'string' && trigger.length > 0 ? trigger : 'manual'
  const holder = `dream-runner:${process.pid}:${randomBytes(6).toString('hex')}`

  const stageResults = []
  const appliedRevisions = []
  const pending = []
  const totalUsage = { inputTokens: 0, outputTokens: 0, cacheTokens: 0 }

  let lockHeld = false
  let heartbeatTimer = null
  let heartbeatJobId = null
  let lockLost = false
  let cycleId = null
  let claimedJob = null
  let claimedJobUsed = false
  let effectiveTrigger = triggerArg
  let model = null
  let modelProvider = null
  let errorMessage = null
  let pausedByBudget = false
  let initialRevision = coordination.getCurrent().revision
  let jobPayloadBase = null

  const baseResult = (overrides = {}) => ({
    ok: false,
    status: 'error',
    trigger: effectiveTrigger,
    stages: stageResults,
    appliedRevisions,
    pending,
    usage: { ...totalUsage },
    ...overrides,
  })

  /** Stop the per-stage lease heartbeat (idempotent). */
  const stopHeartbeat = () => {
    if (heartbeatTimer === null) {
      heartbeatJobId = null
      return
    }
    try { timerImpl.clearInterval(heartbeatTimer) } catch { /* ignore */ }
    heartbeatTimer = null
    heartbeatJobId = null
  }

  /**
   * Renew the dream lock AND the running job's lease in one place. Every
   * `renewDreamLock` in the runner goes through here (before/after each model
   * call and from the heartbeat timer). A false result means the lock or the
   * job lease was lost; the stage aborts without publishing.
   */
  const renewComputeLease = () => {
    const at = clock()
    let lockOk = false
    try { lockOk = renewDreamLock({ root, holder, ttlMs: leaseTtl, now: at }) === true } catch { lockOk = false }
    let jobOk = true
    if (heartbeatJobId !== null) {
      try {
        jobOk = coordination.renewJobLease(heartbeatJobId, { workerId: holder, leaseMs: leaseTtl, now: at }) === true
      } catch {
        jobOk = false
      }
    }
    if (!lockOk || !jobOk) lockLost = true
    return lockOk && jobOk
  }

  /** Start renewing lock + job lease periodically while a stage is running. */
  const startHeartbeat = (jobId) => {
    stopHeartbeat()
    heartbeatJobId = jobId
    heartbeatTimer = timerImpl.setInterval(() => {
      try { renewComputeLease() } catch { /* next check at the awaited boundary aborts */ }
    }, heartbeatInterval)
    if (typeof heartbeatTimer?.unref === 'function') heartbeatTimer.unref()
  }

  /** Mark a claimed-but-never-used queued job finished/skipped/failed. */
  const updateClaimedUnused = async (status, error = null) => {
    if (claimedJob === null || claimedJobUsed) return
    try {
      const at = clock()
      coordination.updateJob(claimedJob.id, {
        status, workerId: null, leaseUntil: null, error: error ?? null, updatedAt: at,
      })
      const row = coordination.getJob(claimedJob.id) ?? claimedJob
      const artifacts = await readDreamArtifacts(root, claimedJob.id)
      const merged = {
        ...(artifacts?.job ?? {}),
        ...jobArtifactOf(row, { trigger: effectiveTrigger, fields: { status, updatedAt: at, error: error ?? null } }),
      }
      merged.status = status
      merged.error = error ?? null
      await writeDreamArtifacts({ root, id: claimedJob.id, job: merged })
    } catch { /* best effort; the DB row is authoritative */ }
  }

  try {
    // 1) startup recovery of interrupted jobs (short DB transaction, before the lock)
    try { coordination.recoverInflightJobs({ now: startedAt }) } catch { /* diagnostics elsewhere */ }

    // 2) one dream writer at a time (lease only; writes still pass CAS)
    const lock = acquireDreamLock({ root, holder, ttlMs: leaseTtl, now: startedAt })
    if (!lock.acquired) {
      return baseResult({ status: 'busy', error: 'dream-lock-held', lockOwner: lock.owner ?? null })
    }
    lockHeld = true

    // 3) optional explicit baseRevision precondition
    if (baseRevision !== null && baseRevision !== undefined) {
      const currentRev = await repo.currentRevision()
      if (Number(baseRevision) !== Number(currentRev)) {
        return baseResult({
          status: 'error', error: 'stale-base-revision',
          expectedBaseRevision: Number(baseRevision), currentRevision: currentRev,
        })
      }
    }

    // 4) claim at most ONE queued dream job; its id becomes the first executed
    //    stage's dreamId. Never drain multiple queued jobs in one cycle.
    try {
      claimedJob = coordination.claimNextJob({ workerId: holder, leaseMs: leaseTtl, now: startedAt, kind: 'dream' })
    } catch {
      claimedJob = null
    }
    if (claimedJob !== null) {
      const payloadTrigger = claimedJob.payload?.trigger
      if (triggerArg === 'manual' && typeof payloadTrigger === 'string' && payloadTrigger.length > 0 && payloadTrigger !== 'manual') {
        effectiveTrigger = payloadTrigger
      }
    }

    // 5) model + client checks BEFORE any cycle record / model call
    const modelCheck = requireModel(config, 'dream')
    if (!modelCheck.ok) {
      await updateClaimedUnused('blocked_no_model', 'blocked_no_model')
      return baseResult({ status: 'blocked_no_model', error: 'blocked_no_model' })
    }
    model = modelCheck.model
    modelProvider = model.provider
    if (client === null || client === undefined || typeof client.complete !== 'function') {
      await updateClaimedUnused('blocked_no_model', 'client-unavailable')
      return baseResult({ status: 'blocked_no_model', error: 'client-unavailable' })
    }

    // 6) daily token budget
    const usedAtStart = coordination.usageSince(dayStart)
    if (usageLimitReached(config, usedAtStart)) {
      await updateClaimedUnused('paused_budget', 'daily-budget-exceeded')
      return baseResult({
        status: 'paused_budget',
        error: 'daily-budget-exceeded',
        budget: { inputTokens: usedAtStart.inputTokens, outputTokens: usedAtStart.outputTokens, cacheTokens: usedAtStart.cacheTokens },
      })
    }

    // 7) stage list (caller > queued payload.stages > queued stage > default chain)
    let requested = null
    if (typeof stages === 'string') requested = [stages]
    else if (Array.isArray(stages)) requested = stages
    if (requested === null && claimedJob !== null) {
      if (Array.isArray(claimedJob.payload?.stages)) requested = claimedJob.payload.stages
      else if (typeof claimedJob.stage === 'string' && claimedJob.stage.length > 0) requested = [claimedJob.stage]
    }
    if (requested === null) requested = [...DREAM_STAGE_ORDER]
    requested = [...new Set(requested.filter((stage) => ALL_DREAM_STAGES.includes(stage)))]

    // 8) cycle record (only after model/budget/lock checks passed)
    cycleId = coordination.recordCycle({ trigger: effectiveTrigger, startedAt })
    try { initialRevision = await repo.currentRevision() } catch { /* keep sync fallback */ }

    /* ------------------------------ one stage ----------------------------- */

    async function runStage(stage) {
      const snapshot = await repo.readCurrent()
      const store = snapshot.store
      const baseRev = snapshot.revision
      const cursor = coordination.getDreamCursor()
      let selection = selectStageInputs({ stage, store, cursor, config })
      if (selection.none) {
        stageResults.push({ stage, status: 'skipped', reason: selection.reason })
        return { outcome: 'skipped' }
      }
      // E5: inputs that already back an unresolved review stay unprocessed and
      // must not be re-proposed into a second pending review.
      const heldInputs = heldInputIdsByStage(root)[stage]
      if (heldInputs !== undefined && heldInputs.size > 0) {
        selection = dropHeldInputs(selection, stage, heldInputs)
        if (selection.none) {
          stageResults.push({
            stage,
            status: 'skipped',
            reason: selection.reason ?? 'inputs-awaiting-review',
            heldInputIds: [...heldInputs],
          })
          return { outcome: 'skipped' }
        }
      }

      // Re-check the daily budget before each model call: earlier stages in
      // this same cycle may have consumed the remainder.
      if (usageLimitReached(config, coordination.usageSince(dayStart))) {
        stageResults.push({ stage, status: 'paused_budget', error: 'daily-budget-exceeded' })
        return { outcome: 'paused_budget' }
      }

      const useClaimed = claimedJob !== null && !claimedJobUsed
      const dreamId = useClaimed ? claimedJob.id : newDreamId({ kind: 'dream', stage, now: clock() })
      if (useClaimed) claimedJobUsed = true
      const initialAt = clock()
      jobPayloadBase = useClaimed
        ? {
            ...(claimedJob.payload ?? {}),
            trigger: effectiveTrigger,
            cycleId,
            sessionId: sessionId ?? claimedJob.payload?.sessionId ?? null,
          }
        : { trigger: effectiveTrigger, cycleId, sessionId: sessionId ?? null }

      let jobRow
      try {
        if (useClaimed) {
          jobRow = coordination.updateJob(dreamId, {
            status: 'running', stage, baseRevision: baseRev,
            workerId: holder, leaseUntil: initialAt + leaseTtl,
            updatedAt: initialAt, error: null,
            payload: { ...jobPayloadBase, counts: selection.counts },
          })
        } else {
          coordination.insertJob({
            id: dreamId, kind: 'dream', stage, status: 'running', baseRevision: baseRev,
            payload: { ...jobPayloadBase, counts: selection.counts },
            maxAttempts: 3, now: initialAt,
          })
          jobRow = coordination.updateJob(dreamId, {
            status: 'running', workerId: holder, leaseUntil: initialAt + leaseTtl,
            attempts: 1, updatedAt: initialAt, error: null,
          })
        }
      } catch (error) {
        stageResults.push({ stage, status: 'failed', error: 'job-create-failed', message: scrubText(error?.message ?? String(error)) })
        return { outcome: 'failed', error: 'job-create-failed' }
      }
      // From here on the job is ours and running: keep its lease (and the
      // dream lock) alive for the whole stage, including a long model call.
      startHeartbeat(dreamId)

      let baseArtifact = { dreamId, stage, baseRevision: baseRev, createdAt: initialAt, counts: selection.counts }

      const fail = async ({ error, errors, patch, usage, rawOutputSummary, baseOverride, validationOverride }) => {
        stopHeartbeat()
        const at = clock()
        try {
          coordination.updateJob(dreamId, { status: 'failed', workerId: null, leaseUntil: null, error, updatedAt: at })
          const row = coordination.getJob(dreamId) ?? jobRow
          const artifact = jobArtifactOf(row, {
            trigger: effectiveTrigger,
            fields: {
              cycleId,
              model: model?.model ?? null,
              provider: model?.provider ?? null,
              reasoningEffort: model?.reasoningEffort ?? null,
              usage: usage !== undefined ? { ...usage } : { ...ZERO_USAGE },
              error,
              errorCodes: (errors ?? []).map((item) => item?.code ?? String(item)).slice(0, 20),
              reviewStatus: 'none',
              revision: baseRev,
              inputCounts: selection.counts,
              ...(rawOutputSummary !== undefined ? { rawOutputSummary } : {}),
            },
          })
          const base = baseOverride ?? baseArtifact
          const validation = validationOverride ?? (errors !== undefined
            ? { ok: false, errors, warnings: [], ops: [], created: {}, review: [], autoMode: config.autoMode, failed: true }
            : undefined)
          await writeDreamArtifacts({ root, id: dreamId, job: artifact, base, patch: patch ?? undefined, validation })
        } catch { /* artifact failures must not mask the stage failure */ }
        stageResults.push({
          stage, status: 'failed', dreamId, revision: baseRev,
          usage: usage !== undefined ? { ...usage } : { ...ZERO_USAGE },
          error,
          ...(errors !== undefined ? { errors: (errors ?? []).map((item) => item?.code ?? String(item)) } : {}),
        })
        return { outcome: 'failed', error }
      }

      /**
       * Lost the dream lock or the job lease (stolen / recovered elsewhere):
       * stop without committing, writing artifacts or clobbering another
       * worker's job row. Only clear a row that is still running under us.
       */
      const abortStage = async (errorCode) => {
        stopHeartbeat()
        const at = clock()
        try {
          const current = coordination.getJob(dreamId)
          if (current !== null && current !== undefined && current.status === 'running' && current.workerId === holder) {
            coordination.updateJob(dreamId, { status: 'failed', workerId: null, leaseUntil: null, error: errorCode, updatedAt: at })
          }
        } catch { /* best effort; never clobber another worker's job */ }
        stageResults.push({ stage, status: 'failed', dreamId, revision: baseRev, error: errorCode })
        return { outcome: 'failed', error: errorCode }
      }

      try {
        const maxPromptTokens = Number(config.budget?.maxInputTokensPerCall) || 0
        const maxOutputTokens = Number(config.budget?.maxOutputTokensPerCall) || 0
        const MAX_PARSE_RETRIES = 2

        // Reasoning models may spend most of the output budget on thinking
        // before emitting the JSON patch. `batchSize` remains the hard cap; this
        // content-size estimate splits it further so reasoning + answer fit in
        // maxOutputTokensPerCall. A provider-reported max-tokens truncation
        // retries below with half the new items.
        if (maxOutputTokens > 0) {
          const fitted = limitSelectionForOutput(selection, stage, config)
          if (fitted !== selection) {
            selection = fitted
            baseArtifact = {
              ...baseArtifact,
              counts: selection.counts,
              newDetailIds: selection.newDetails.map((detail) => detail.id),
              newKeyIds: selection.newKeys.map((key) => key.id),
              newExperienceIds: selection.newExperiences.map((experience) => experience.id),
            }
          }
        }

        let parsed = null
        let stageUsage = { ...ZERO_USAGE }
        let rawText = ''
        let lastParseErrors = null
        for (let attempt = 0; attempt <= MAX_PARSE_RETRIES; attempt += 1) {
          /* ---- prompt (shrink to the per-call input budget if needed) ---- */
          let promptArgs = buildPromptArgs({ stage, store, config, baseRevision: baseRev, selection })
          let stageInput = buildStageInput(promptArgs)
          let prompt = buildDreamPrompt(promptArgs)
          if (maxPromptTokens > 0) {
            let guard = 0
            while (estimatePromptTokens(prompt) > maxPromptTokens && guard < MAX_PROMPT_SHRINK_STEPS) {
              const smaller = shrinkSelection(selection)
              if (smaller === null) break
              selection = smaller
              promptArgs = buildPromptArgs({ stage, store, config, baseRevision: baseRev, selection })
              stageInput = buildStageInput(promptArgs)
              prompt = buildDreamPrompt(promptArgs)
              guard += 1
            }
            if (estimatePromptTokens(prompt) > maxPromptTokens) {
              return await fail({
                error: 'input-too-large',
                errors: [{
                  code: 'input-too-large',
                  message: `estimated prompt ~${estimatePromptTokens(prompt)} tokens exceeds maxInputTokensPerCall ${maxPromptTokens}`,
                }],
                baseOverride: makeBaseArtifact({ dreamId, stage, baseRevision: baseRev, at: initialAt, selection, stageInput }),
              })
            }
          }
          baseArtifact = makeBaseArtifact({ dreamId, stage, baseRevision: baseRev, at: initialAt, selection, stageInput })

          // Make the running job visible before the (long) model call.
          try {
            await writeDreamArtifacts({
              root, id: dreamId,
              job: jobArtifactOf(jobRow, {
                trigger: effectiveTrigger,
                fields: {
                  cycleId, status: 'running',
                  model: model.model, provider: model.provider, reasoningEffort: model.reasoningEffort ?? null,
                  inputCounts: selection.counts,
                },
              }),
              base: baseArtifact,
            })
          } catch { /* best effort */ }

          /* ----------------------------- model call ----------------------------- */
          if (!renewComputeLease() || lockLost) return await abortStage('dream-lock-lost')
          let completion
          try {
            completion = await client.complete({
              provider: model.provider,
              model: model.model,
              reasoningEffort: model.reasoningEffort ?? undefined,
              system: prompt.system,
              messages: prompt.messages,
              maxTokens: config.budget?.maxOutputTokensPerCall,
              sessionId: sessionId ?? null,
              stage,
            })
          } catch (error) {
            return await fail({
              error: 'llm-failed',
              errors: [{ code: error?.code ?? 'llm-failed', message: scrubText(error?.message ?? String(error)) }],
              usage: stageUsage, baseOverride: baseArtifact,
            })
          }
          if (lockLost || !renewComputeLease()) return await abortStage('dream-lock-lost')

          const attemptUsage = normalizeUsage(completion?.usage)
          addUsage(totalUsage, attemptUsage)
          addUsage(stageUsage, attemptUsage)
          try {
            coordination.addUsage({
              at: clock(), stage,
              provider: completion?.provider ?? model.provider,
              model: completion?.model ?? model.model,
              inputTokens: attemptUsage.inputTokens,
              outputTokens: attemptUsage.outputTokens,
              cacheTokens: attemptUsage.cacheTokens,
              dreamId,
            })
          } catch { /* usage accounting best effort */ }

          rawText = typeof completion?.text === 'string' ? completion.text : ''

          // The store must not have moved while the model was thinking; if it did
          // our snapshot is stale and we must not validate/apply against it.
          const after = await repo.readCurrent()
          if (Number(after.revision) !== Number(baseRev)) {
            return await fail({
              error: 'stale-revision',
              errors: [{ code: 'stale-revision', message: `store advanced from ${baseRev} to ${after.revision} during ${stage}` }],
              usage: stageUsage, baseOverride: baseArtifact, rawOutputSummary: scrubRawOutput(rawText),
            })
          }

          /* -------------------------- parse + validate -------------------------- */
          try {
            parsed = parseDreamPatch(rawText, { stage, baseRevision: baseRev })
          } catch (error) {
            parsed = { ok: false, patch: null, errors: [{ code: 'parse-failed', message: scrubText(error?.message ?? String(error)) }] }
          }
          if (parsed !== null && parsed !== undefined && parsed.ok === true && parsed.patch !== null && parsed.patch !== undefined) break

          lastParseErrors = Array.isArray(parsed?.errors) && parsed.errors.length > 0
            ? parsed.errors
            : [{ code: 'parse-failed', message: 'model output is not a valid dream patch' }]
          const truncated = completion?.finish?.kind === 'max-tokens' ||
            (maxOutputTokens > 0 && Number(attemptUsage.outputTokens) >= maxOutputTokens)
          const smaller = truncated && attempt < MAX_PARSE_RETRIES ? halveNewSelection(selection) : null
          if (smaller === null) {
            return await fail({
              error: 'parse-failed',
              errors: truncated
                ? [...lastParseErrors, {
                    code: 'output-truncated',
                    message: `model output hit maxOutputTokensPerCall (${maxOutputTokens}) before a valid JSON patch; raise maxOutputTokensPerCall or lower batchSize`,
                  }]
                : lastParseErrors,
              usage: stageUsage, baseOverride: baseArtifact, rawOutputSummary: scrubRawOutput(rawText),
            })
          }
          // Reasoning-heavy answers that run out of output tokens usually mean
          // the batch was too large for one call: halve the new items and retry.
          selection = smaller
          try {
            coordination.updateJob(dreamId, {
              payload: { ...jobPayloadBase, counts: selection.counts },
              updatedAt: clock(),
            })
          } catch { /* best effort */ }
        }

        if (parsed === null || parsed === undefined || parsed.ok !== true || parsed.patch === null || parsed.patch === undefined) {
          return await fail({
            error: 'parse-failed',
            errors: lastParseErrors ?? [{ code: 'parse-failed', message: 'model output is not a valid dream patch' }],
            usage: stageUsage, baseOverride: baseArtifact, rawOutputSummary: scrubRawOutput(rawText),
          })
        }
        const patch = parsed.patch

        let validation
        let forgottenOnlyRejection = false
        let originalValidationOk = true
        let originalValidationErrors = []
        try {
          validation = validateDreamPatch({
            store, revision: baseRev, patch, stage, config, now: clock(), userAccept: false, dreamId,
          })
        } catch (error) {
          return await fail({
            error: 'validation-error',
            errors: [{ code: 'validation-error', message: scrubText(error?.message ?? String(error)) }],
            patch, usage: stageUsage, baseOverride: baseArtifact,
          })
        }
        if (validation === null || validation === undefined || validation.ok !== true) {
          const errors = Array.isArray(validation?.errors) && validation.errors.length > 0
            ? validation.errors
            : [{ code: 'validation-failed', message: 'patch validation failed' }]
          if (isForgottenOnlyRejection(validation)) {
            // All ops rejected because they revive suppressed/tombstoned
            // content: complete as a no-op and advance the cursor below.
            forgottenOnlyRejection = true
            originalValidationOk = false
            originalValidationErrors = errors
            validation = { ...validation, ok: true, errors: [] }
          } else {
            return await fail({
              error: 'validation-failed', errors, patch, usage: stageUsage,
              baseOverride: baseArtifact, rawOutputSummary: scrubRawOutput(rawText),
            })
          }
        }

        /* --------------------------- policy + apply --------------------------- */
        let policyValidation
        let policySummary
        try {
          policyValidation = applyPolicy(validation, config.autoMode)
          policySummary = summarizePolicy(config.autoMode, policyValidation)
        } catch (error) {
          return await fail({
            error: 'policy-error',
            errors: [{ code: 'policy-error', message: scrubText(error?.message ?? String(error)) }],
            patch, usage: stageUsage, baseOverride: baseArtifact,
          })
        }

        // Defense in depth (§4.6): never apply an accepted op that revives
        // suppressed or tombstoned/archived content, even if the (stale) model
        // patch references it. Such ops become rejected audit entries.
        let filteredSuppressedOps = 0
        for (const entry of policyValidation.ops ?? []) {
          if (entry?.decision !== 'accept') continue
          if (opTouchesForgotten(store, entry.opDef)) {
            entry.decision = 'reject'
            entry.reasons = [...new Set([...(Array.isArray(entry.reasons) ? entry.reasons : []), 'suppressed'])]
            filteredSuppressedOps += 1
          }
        }
        if (filteredSuppressedOps > 0) {
          policyValidation.review = (policyValidation.ops ?? [])
            .filter((entry) => entry?.decision === 'review')
            .map((entry) => ({ opIndex: entry.index, op: entry.op, opDef: entry.opDef, reasons: entry.reasons ?? [] }))
          policySummary = summarizePolicy(config.autoMode, policyValidation)
        }

        let applied
        try {
          applied = applyValidatedPatch(store, policyValidation, { opIndexes: null, now: clock(), config, userAccept: false })
        } catch (error) {
          return await fail({
            error: 'apply-failed',
            errors: [{ code: 'apply-failed', message: scrubText(error?.message ?? String(error)) }],
            patch, usage: stageUsage, baseOverride: baseArtifact,
          })
        }
        const appliedIndexes = Array.isArray(applied?.appliedOpIndexes) ? applied.appliedOpIndexes : []
        const skippedIndexes = Array.isArray(applied?.skippedOpIndexes) ? applied.skippedOpIndexes : []

        let commitRevision = baseRev
        let changed = false
        if (lockLost) return await abortStage('dream-lock-lost')
        if (appliedIndexes.length > 0) {
          try {
            const commitResult = await repo.commit(() => applied.store, {
              baseRevision: baseRev,
              reason: `dream:${stage}`,
              createdBy: 'dream',
              now: clock(),
            })
            commitRevision = Number(commitResult.revision)
            changed = commitResult.changed === true
            if (changed) appliedRevisions.push(commitRevision)
          } catch (error) {
            const code = error?.code === 'stale-revision' ? 'stale-revision' : 'commit-failed'
            const errors = Array.isArray(error?.errors) && error.errors.length > 0
              ? error.errors
              : [{ code, message: scrubText(error?.message ?? String(error)) }]
            return await fail({ error: code, errors, patch, usage: stageUsage, baseOverride: baseArtifact })
          }
        }

        /* ------------------------- review + artifacts ------------------------- */
        const at = clock()
        const ops = Array.isArray(policyValidation.ops) ? policyValidation.ops : []
        const pendingOpIndexes = ops.filter((op) => op?.decision === 'review').map((op) => op.index)
        const rejectedOpIndexes = ops.filter((op) => op?.decision === 'reject').map((op) => op.index)
        const autoAcceptedOpIndexes = ops.filter((op) => op?.decision === 'accept').map((op) => op.index)
        const summaryText = typeof patch.summary === 'string' ? patch.summary : ''
        // E5: remember which selection inputs each pending op consumes. Inputs
        // referenced by a pending op stay unprocessed until the user resolves
        // them; auto-applied/unreferenced inputs advance now.
        const pendingOps = ops.filter((op) => op?.decision === 'review')
        const { opInputs, inputIds: pendingInputIds } = buildOpInputMap(pendingOps, stage, selection)
        // E4: only ops that an explicit user acceptance would actually apply may
        // be offered for acceptance (an un-acceptable review must say so and
        // must not gate the auto scheduler forever).
        const postCommitStore = applied !== null && applied !== undefined ? applied.store : store
        const acceptability = pendingOpIndexes.length > 0
          ? analyzePendingAcceptability({
              store: postCommitStore,
              revision: commitRevision,
              patch,
              stage,
              config,
              opIndexes: pendingOpIndexes,
              now: at,
              dreamId,
            })
          : { acceptableOpIndexes: [], notAcceptableOpIndexes: [] }
        const acceptableOpIndexes = acceptability === null ? [...pendingOpIndexes] : acceptability.acceptableOpIndexes
        const notAcceptableOpIndexes = acceptability === null ? [] : acceptability.notAcceptableOpIndexes
        const reviewStatus = pendingOpIndexes.length > 0
          ? 'pending'
          : (autoAcceptedOpIndexes.length > 0 ? 'applied' : 'none')
        const review = {
          dreamId,
          stage,
          status: reviewStatus,
          autoMode: config.autoMode,
          baseRevision: commitRevision,
          originalBaseRevision: baseRev,
          createdAt: at,
          updatedAt: at,
          summary: summaryText,
          ops,
          pendingOpIndexes,
          acceptedOpIndexes: autoAcceptedOpIndexes,
          rejectedOpIndexes,
          appliedOpIndexes: appliedIndexes,
          policy: policySummary,
          acceptedRevision: null,
          acceptedAt: null,
          acceptedByUserOpIndexes: [],
          acceptableOpIndexes,
          notAcceptableOpIndexes,
          inputIds: pendingInputIds,
          opInputs,
          rejectedAt: null,
          rejectReason: null,
          appliedRevisions: changed ? [commitRevision] : [],
        }
        const stageStatus = pendingOpIndexes.length > 0 ? 'awaiting_review' : 'applied'
        const jobStatus = pendingOpIndexes.length > 0 ? 'awaiting_review' : 'applied'

        // The stage is done: stop renewing before the row becomes terminal.
        stopHeartbeat()
        coordination.updateJob(dreamId, {
          status: jobStatus, workerId: null, leaseUntil: null, error: null, updatedAt: at,
          payload: {
            ...jobPayloadBase,
            counts: selection.counts,
            model: model.model,
            provider: model.provider,
            reviewStatus: review.status,
            appliedRevision: commitRevision,
          },
        })
        const row = coordination.getJob(dreamId) ?? jobRow
        const jobArtifact = jobArtifactOf(row, {
          trigger: effectiveTrigger,
          fields: {
            cycleId,
            model: model.model,
            provider: model.provider,
            reasoningEffort: model.reasoningEffort ?? null,
            usage: { ...stageUsage },
            inputCounts: selection.counts,
            reviewStatus: review.status,
            revision: commitRevision,
            appliedOpIndexes: appliedIndexes,
            pendingOpIndexes,
            acceptedOpIndexes: autoAcceptedOpIndexes,
            rejectedOpIndexes,
            changed,
          },
        })
        const validationArtifact = {
          ok: originalValidationOk,
          errors: originalValidationErrors,
          warnings: policyValidation.warnings ?? [],
          ops,
          created: policyValidation.created ?? {},
          review: policyValidation.review ?? [],
          policy: policySummary,
          autoMode: config.autoMode,
          model: model.model,
          provider: model.provider,
          usage: { ...stageUsage },
          appliedOpIndexes: appliedIndexes,
          skippedOpIndexes: skippedIndexes,
          filteredSuppressedOps,
          forgottenOnlyRejection,
          suppressedRejectedOpIndexes: ops
            .filter((op) => op?.decision === 'reject' && (op.reasons ?? []).some((reason) => FORGOTTEN_ERROR_CODES.has(reason)))
            .map((op) => op.index),
          prePolicyOps: (validation.ops ?? []).map((op) => ({ index: op.index, decision: op.decision, reasons: op.reasons ?? [] })),
        }
        await writeDreamArtifacts({
          root, id: dreamId,
          job: jobArtifact, base: baseArtifact, patch, validation: validationArtifact, review,
        })

        // Mark inputs processed on BOTH applied and pending: the same evidence
        // must not be re-proposed. Pending op inputs are the exception: they
        // stay unprocessed until the review is accepted/rejected (E5).
        try {
          // P2/R4: read the latest cursor inside the transaction and merge, so
          // an accept/reject that advanced it during the model call is kept.
          if (typeof coordination.mutateDreamCursor === 'function') {
            coordination.mutateDreamCursor((latest) => advanceCursor(latest, {
              stage, selection, revision: commitRevision, at, holdIds: pendingInputIds,
            }))
          } else {
            coordination.setDreamCursor(advanceCursor(cursor, {
              stage, selection, revision: commitRevision, at, holdIds: pendingInputIds,
            }))
          }
        } catch { /* next run may re-propose; deterministic validator dedupes */ }

        stageResults.push({
          stage, status: stageStatus, dreamId, revision: commitRevision,
          usage: { ...stageUsage }, pendingOpIndexes,
          appliedOpIndexes: appliedIndexes, changed,
          acceptableOpIndexes,
          ...(pendingInputIds.length > 0 ? { pendingInputIds } : {}),
          ...(forgottenOnlyRejection ? { rejectedBySuppression: true } : {}),
        })
        if (pendingOpIndexes.length > 0) pending.push(dreamId)
        return { outcome: stageStatus, pending: pendingOpIndexes.length > 0 }
      } catch (error) {
        // Never let an unexpected stage error escape the cycle: mark the job
        // failed (cursor untouched) and stop.
        try {
          return await fail({
            error: 'stage-error',
            errors: [{ code: 'stage-error', message: scrubText(error?.message ?? String(error)) }],
            baseOverride: baseArtifact,
          })
        } catch {
          stageResults.push({ stage, status: 'failed', dreamId, revision: baseRev, error: 'stage-error' })
          return { outcome: 'failed', error: 'stage-error' }
        }
      } finally {
        stopHeartbeat()
      }
    }

    /* ------------------------------ stage loop ----------------------------- */
    for (const stage of requested) {
      const result = await runStage(stage)
      if (result.outcome === 'failed') {
        errorMessage = result.error ?? 'stage-failed'
        break
      }
      if (result.outcome === 'paused_budget') {
        pausedByBudget = true
        break
      }
      if (result.outcome === 'awaiting_review') {
        // E5 pending barrier: every auto mode stops at the FIRST pending stage.
        // A downstream stage commit would immediately make the pending review
        // stale (and its inputs were already held by the cursor), so the user
        // must resolve it before the chain continues.
        break
      }
    }

    let finalStatus
    let ok
    if (errorMessage !== null) {
      finalStatus = 'error'
      ok = false
    } else if (pausedByBudget) {
      finalStatus = 'paused_budget'
      ok = false
      errorMessage = 'daily-budget-exceeded'
    } else if (stageResults.length === 0 || stageResults.every((item) => item.status === 'skipped')) {
      finalStatus = 'skipped'
      ok = true
    } else {
      finalStatus = 'completed'
      ok = true
    }

    if (finalStatus === 'error' || finalStatus === 'paused_budget') {
      await updateClaimedUnused(finalStatus === 'error' ? 'failed' : 'paused_budget', errorMessage)
    } else {
      await updateClaimedUnused('skipped', null)
    }

    let finalRevision = initialRevision
    try { finalRevision = await repo.currentRevision() } catch {
      finalRevision = appliedRevisions.length > 0 ? appliedRevisions[appliedRevisions.length - 1] : initialRevision
    }
    try {
      coordination.finishCycle(cycleId, {
        finishedAt: clock(),
        stages: stageResults,
        outcome: finalStatus,
        usage: { ...totalUsage },
        revision: finalRevision,
        error: errorMessage,
      })
    } catch { /* cycle row is best effort */ }

    return {
      ok,
      status: finalStatus,
      cycleId,
      trigger: effectiveTrigger,
      stages: stageResults,
      appliedRevisions,
      pending,
      awaitingReview: pending.length > 0,
      usage: { ...totalUsage },
      revision: finalRevision,
      ...(errorMessage !== null ? { error: errorMessage } : {}),
    }
  } catch (error) {
    const message = scrubText(error?.message ?? String(error))
    try {
      if (cycleId !== null) {
        coordination.finishCycle(cycleId, {
          finishedAt: clock(), stages: stageResults, outcome: 'error',
          usage: { ...totalUsage }, error: message,
        })
      }
    } catch { /* ignore */ }
    try { await updateClaimedUnused('failed', message) } catch { /* ignore */ }
    return baseResult({
      status: 'error',
      error: message,
      ...(cycleId !== null ? { cycleId } : {}),
    })
  } finally {
    stopHeartbeat()
    if (lockHeld) releaseDreamLock({ root, holder })
  }
}

/* --------------------------- proposal lifecycle -------------------------- */

/**
 * Accept all or a subset of a pending proposal. The proposal's saved
 * baseRevision must still equal the current revision (otherwise `stale`).
 * Selected ops are re-validated against the current store with
 * `userAccept: true` (user confirmation is trusted evidence); ops that still
 * cannot be accepted (structural store invariants / flag_review) stay pending
 * and lead to `partial`.
 */
async function withReviewLock({ repo, dreamId, now, run }) {
  const at = clockNow(now)
  // An unknown/invalid dream id has no artifacts to race on: keep the historic
  // `missing` answer instead of failing on the lock path.
  const existing = await readDreamArtifacts(repo.root, dreamId)
  if (existing === null) return { ok: false, status: 'missing', errors: ['review-not-found'] }
  const holder = `dream-review:${process.pid}:${randomBytes(6).toString('hex')}`
  let lock
  try {
    lock = await acquireReviewLock({ root: repo.root, dreamId, holder, now: at })
  } catch (error) {
    return { ok: false, status: 'error', errors: [`review-lock-failed:${scrubText(error?.message ?? String(error))}`] }
  }
  if (lock === null || lock === undefined || lock.acquired !== true) {
    return { ok: false, status: 'busy', errors: ['review-locked'] }
  }
  try {
    return await run(at)
  } finally {
    try { releaseReviewLock({ root: repo.root, dreamId, holder }) } catch { /* best effort */ }
  }
}

export async function acceptProposal({ repo, dreamId, opIndexes = null, now = Date.now } = {}) {
  return withReviewLock({
    repo, dreamId, now,
    run: (at) => acceptProposalLocked({ repo, dreamId, opIndexes, at }),
  })
}

async function acceptProposalLocked({ repo, dreamId, opIndexes, at }) {
  const config = ensureConfig(repo.config ?? {})
  const artifacts = await readDreamArtifacts(repo.root, dreamId)
  if (artifacts === null || artifacts.review === null || artifacts.review === undefined) {
    return { ok: false, status: 'missing', errors: ['review-not-found'] }
  }
  const review = artifacts.review
  if (review.status !== 'pending' && review.status !== 'partial') {
    return { ok: false, status: 'error', errors: [`review-not-pending:${review.status}`] }
  }
  const patch = artifacts.patch
  if (patch === null || patch === undefined) return { ok: false, status: 'error', errors: ['patch-missing'] }
  const stage = review.stage ?? patch.stage ?? artifacts.job?.stage ?? null

  const current = await repo.readCurrent()
  const currentRev = Number(current.revision)
  const expectedBase = Number(review.baseRevision)
  if (!Number.isFinite(expectedBase) || expectedBase !== currentRev) {
    return {
      ok: false, status: 'stale',
      expectedBaseRevision: review.baseRevision ?? null, currentRevision: currentRev,
      errors: ['base-revision-mismatch'],
    }
  }

  const pending = Array.isArray(review.pendingOpIndexes)
    ? review.pendingOpIndexes
    : ((review.ops ?? []).filter((op) => op?.decision === 'review').map((op) => op.index))
  if (pending.length === 0) return { ok: false, status: 'error', errors: ['no-pending-ops'] }

  let requested
  if (opIndexes === null || opIndexes === undefined) {
    requested = [...pending]
  } else if (!Array.isArray(opIndexes)) {
    return { ok: false, status: 'error', errors: ['opIndexes must be an array or null'] }
  } else {
    requested = [...new Set(opIndexes.map((index) => Number(index)))]
  }
  if (requested.length === 0) return { ok: false, status: 'error', errors: ['empty-op-indexes'] }
  const pendingSet = new Set(pending)
  const invalid = requested.filter((index) => !pendingSet.has(index))
  if (invalid.length > 0) {
    return { ok: false, status: 'error', errors: [`op-index-not-pending:${invalid.join(',')}`] }
  }

  // Re-validate ONLY the selected ops against the then-current store snapshot.
  const patchClone = { ...patch, baseRevision: currentRev }
  let validation
  try {
    validation = validateDreamPatch({
      store: current.store, revision: currentRev, patch: patchClone, stage,
      config, now: at, userAccept: true, opIndexes: requested, dreamId,
    })
  } catch (error) {
    return { ok: false, status: 'error', errors: [{ code: 'validation-error', message: scrubText(error?.message ?? String(error)) }] }
  }
  if (validation === null || validation === undefined || validation.ok !== true) {
    return {
      ok: false, status: 'error',
      errors: Array.isArray(validation?.errors) && validation.errors.length > 0
        ? validation.errors
        : [{ code: 'validation-failed', message: 're-validation failed' }],
    }
  }

  // Ops that still cannot become acceptable (store invariants / flag_review)
  // stay in the review queue; they do not block accepting the others.
  // Forgotten (suppressed/tombstoned) content is NEVER accepted, even with
  // userAccept: those ops are rejected and removed from the pending set.
  const blockedBySuppression = []
  const acceptable = []
  const unacceptableReasons = new Map()
  for (const entry of validation.ops ?? []) {
    const forgottenReason = (entry?.reasons ?? []).some((reason) => FORGOTTEN_ERROR_CODES.has(reason))
    if (entry?.decision === 'reject' && forgottenReason) {
      // Validator soft-rejected a suppressed/tombstoned op: never acceptable.
      blockedBySuppression.push(entry.index)
      continue
    }
    if (entry?.decision !== 'accept') {
      // E4: still review after explicit acceptance. Record the per-op reasons so
      // the caller can return a precise error instead of `nothing-acceptable`.
      if (Number.isInteger(entry?.index)) {
        unacceptableReasons.set(entry.index, [...new Set(entry.reasons ?? [])])
      }
      continue
    }
    // P2: an op that only stores an inert candidate can never be activated by
    // user acceptance (candidateReason insufficient-evidence). Offering it as
    // acceptable would report success while writing an inert record.
    if (isInertCandidateOp(entry)) {
      unacceptableReasons.set(entry.index, ['insufficient-evidence'])
      continue
    }
    if (opTouchesForgotten(current.store, entry.opDef)) {
      entry.decision = 'reject'
      entry.reasons = [...new Set([...(Array.isArray(entry.reasons) ? entry.reasons : []), 'suppressed'])]
      blockedBySuppression.push(entry.index)
    } else {
      acceptable.push(entry.index)
    }
  }
  if (acceptable.length === 0) {
    const blockedSet = new Set(blockedBySuppression)
    const remainingAfterBlock = pending.filter((index) => !blockedSet.has(index))
    // P2/R7: a failed/partial accept attempt must NOT wipe the acceptable list
    // for the ops that are still pending. Recompute acceptability for every
    // remaining pending op and preserve it in the review artifact so the UI
    // keeps offering accept for them.
    const reanalysis = remainingAfterBlock.length > 0
      ? analyzePendingAcceptability({
          store: current.store,
          revision: currentRev,
          patch,
          stage,
          config,
          opIndexes: remainingAfterBlock,
          now: at,
          dreamId,
        })
      : { acceptableOpIndexes: [], notAcceptableOpIndexes: [] }
    const declaredAcceptable = Array.isArray(review.acceptableOpIndexes)
      ? review.acceptableOpIndexes.filter((index) => remainingAfterBlock.includes(index))
      : [...remainingAfterBlock]
    const stillAcceptable = reanalysis === null
      ? declaredAcceptable
      : reanalysis.acceptableOpIndexes.filter((index) => remainingAfterBlock.includes(index))
    const stillNotAcceptable = remainingAfterBlock.filter((index) => !stillAcceptable.includes(index))
    const nextOps = (Array.isArray(review.ops) ? review.ops : []).map((op) => (
      blockedSet.has(op?.index)
        ? { ...op, decision: 'reject', rejectedBySuppression: true, reasons: [...new Set([...(op.reasons ?? []), 'suppressed'])] }
        : op
    ))
    const nextStatus = remainingAfterBlock.length === 0
      ? 'rejected'
      : (review.status === 'partial' ? 'partial' : 'pending')
    const reasons = (validation.review ?? []).map((item) => ({ opIndex: item.opIndex, reasons: item.reasons ?? [] }))
    const unacceptableOpIndexes = requested.filter((index) => !blockedSet.has(index))
    const nextReview = {
      ...review,
      status: nextStatus,
      ops: nextOps,
      pendingOpIndexes: remainingAfterBlock,
      rejectedOpIndexes: [...new Set([...(review.rejectedOpIndexes ?? []), ...blockedBySuppression])],
      acceptableOpIndexes: stillAcceptable,
      notAcceptableOpIndexes: stillNotAcceptable,
      updatedAt: at,
      lastAccept: {
        at, requestedOpIndexes: requested, acceptedOpIndexes: [],
        remainingOpIndexes: remainingAfterBlock, suppressedOpIndexes: blockedBySuppression,
        revision: currentRev, changed: false,
      },
      lastAcceptAttempt: {
        at,
        requestedOpIndexes: requested,
        acceptableOpIndexes: [],
        notAcceptableOpIndexes: unacceptableOpIndexes,
        reasons,
        revision: currentRev,
      },
    }
    try { await writeReview(repo.root, dreamId, nextReview) } catch { /* review write is best effort; the error below is authoritative */ }
    if (blockedBySuppression.length > 0) {
      try {
        const row = repo.coordination.getJob(dreamId)
        if (row !== null && row !== undefined) {
          repo.coordination.updateJob(dreamId, {
            status: remainingAfterBlock.length > 0 ? 'awaiting_review' : 'rejected',
            updatedAt: at,
          })
        }
        await writeDreamArtifacts({
          root: repo.root, id: dreamId,
          job: {
            ...(artifacts.job ?? {}), id: dreamId,
            status: remainingAfterBlock.length > 0 ? 'awaiting_review' : 'rejected',
            updatedAt: at, pendingOpIndexes: remainingAfterBlock,
            suppressedOpIndexes: blockedBySuppression,
          },
        })
      } catch { /* best effort */ }
    }
    // No op in this request can be applied even with explicit user acceptance.
    // Report per-op reasons (E4); the review keeps its recomputed acceptable
    // index list for the still-pending ops so the UI still offers accept.
    const reasonCodes = new Set()
    for (const list of unacceptableReasons.values()) for (const reason of list) reasonCodes.add(reason)
    const EVIDENCE_CODES = new Set([
      'insufficient-evidence', 'low-confidence', 'l4-insufficient-evidence',
      'l3-inactive-source', 'l3-evidence-regression', 'l4-evidence-regression',
      'untrusted-evidence', 'checkpoint-only-evidence', 'primary-evidence-not-supporting',
    ])
    const code = blockedBySuppression.length > 0
      ? 'suppressed'
      : ([...reasonCodes].some((reason) => EVIDENCE_CODES.has(reason)) ? 'insufficient-evidence' : 'unacceptable-op-indexes')
    return {
      ok: false, status: 'error',
      unacceptableOpIndexes,
      acceptableOpIndexes: stillAcceptable,
      errors: [{
        code,
        message: blockedBySuppression.length > 0
          ? 'selected ops would revive forgotten content'
          : (code === 'insufficient-evidence'
            ? `证据不足，不可激活：所选 ops 在用户确认下仍无法应用（${[...reasonCodes].join(', ') || 'no reason'}）`
            : `所选的 ops 不可接受（${[...reasonCodes].join(', ') || 'no reason'}）；只能拒绝或关闭这条复核`),
        blockedOpIndexes: blockedBySuppression,
        unacceptableOpIndexes,
        review: reasons,
      }],
    }
  }

  let applied
  try {
    applied = applyValidatedPatch(current.store, validation, {
      opIndexes: acceptable, now: at, config, userAccept: true,
    })
  } catch (error) {
    return { ok: false, status: 'error', errors: [{ code: 'apply-failed', message: scrubText(error?.message ?? String(error)) }] }
  }
  const appliedIndexes = Array.isArray(applied?.appliedOpIndexes) ? applied.appliedOpIndexes : acceptable
  if (appliedIndexes.length === 0) {
    return { ok: false, status: 'error', errors: ['nothing-applied'] }
  }

  let revision = currentRev
  let changed = false
  try {
    const result = await repo.commit(() => applied.store, {
      baseRevision: currentRev,
      reason: `dream-accept:${stage}`,
      createdBy: 'operator',
      now: at,
    })
    revision = Number(result.revision)
    changed = result.changed === true
  } catch (error) {
    if (error?.code === 'stale-revision') {
      return {
        ok: false, status: 'stale',
        expectedBaseRevision: currentRev,
        currentRevision: error.currentRevision ?? null,
        errors: ['base-revision-mismatch'],
      }
    }
    return {
      ok: false, status: 'error',
      errors: Array.isArray(error?.errors) && error.errors.length > 0
        ? error.errors
        : [{ code: 'commit-failed', message: scrubText(error?.message ?? String(error)) }],
    }
  }

  // E5: accepted ops consumed their selection inputs; mark them processed so
  // they are not re-proposed. Remaining pending ops keep theirs unprocessed.
  markStageInputsProcessed(repo.coordination, stage, inputsForOps(review, appliedIndexes), revision, at)

  const appliedSet = new Set(appliedIndexes)
  const blockedSet = new Set(blockedBySuppression)
  const remaining = pending.filter((index) => !appliedSet.has(index) && !blockedSet.has(index))
  const nextStatus = remaining.length > 0 ? 'partial' : 'accepted'
  // Recompute which remaining ops an explicit acceptance could still apply.
  const remainingAcceptability = remaining.length > 0
    ? analyzePendingAcceptability({
        store: applied.store,
        revision,
        patch,
        stage,
        config,
        opIndexes: remaining,
        now: at,
        dreamId,
      })
    : { acceptableOpIndexes: [], notAcceptableOpIndexes: [] }
  const remainingOpInputs = {}
  for (const index of remaining) {
    const list = review.opInputs !== null && typeof review.opInputs === 'object' ? review.opInputs[String(index)] : null
    if (Array.isArray(list)) remainingOpInputs[String(index)] = list
  }
  const remainingInputIds = remaining.flatMap((index) => remainingOpInputs[String(index)] ?? [])
  const prevUserAccepted = Array.isArray(review.acceptedByUserOpIndexes) ? review.acceptedByUserOpIndexes : []
  const ops = (Array.isArray(review.ops) ? review.ops : []).map((op) => {
    if (appliedSet.has(op?.index)) return { ...op, decision: 'accept', acceptedByUser: true, acceptedAt: at }
    if (blockedSet.has(op?.index)) {
      return {
        ...op, decision: 'reject', rejectedBySuppression: true,
        reasons: [...new Set([...(op.reasons ?? []), 'suppressed'])],
      }
    }
    return op
  })
  const nextReview = {
    ...review,
    status: nextStatus,
    baseRevision: revision,
    ops,
    pendingOpIndexes: remaining,
    acceptedOpIndexes: [...new Set([...(review.acceptedOpIndexes ?? []), ...appliedIndexes])],
    acceptedByUserOpIndexes: [...new Set([...prevUserAccepted, ...appliedIndexes])],
    rejectedOpIndexes: [...new Set([...(review.rejectedOpIndexes ?? []), ...blockedBySuppression])],
    acceptedRevision: revision,
    acceptedAt: at,
    updatedAt: at,
    acceptableOpIndexes: remainingAcceptability === null ? [...remaining] : remainingAcceptability.acceptableOpIndexes,
    notAcceptableOpIndexes: remainingAcceptability === null ? [] : remainingAcceptability.notAcceptableOpIndexes,
    opInputs: remainingOpInputs,
    inputIds: [...new Set(remainingInputIds)],
    lastAccept: {
      at,
      requestedOpIndexes: requested,
      acceptedOpIndexes: appliedIndexes,
      remainingOpIndexes: remaining,
      suppressedOpIndexes: blockedBySuppression,
      revision,
      changed,
    },
  }
  await writeReview(repo.root, dreamId, nextReview)

  try {
    const row = repo.coordination.getJob(dreamId)
    if (row !== null && row !== undefined) {
      repo.coordination.updateJob(dreamId, {
        status: remaining.length > 0 ? 'awaiting_review' : 'applied',
        updatedAt: at,
      })
    }
    const jobArtifact = {
      ...(artifacts.job ?? {}),
      id: dreamId,
      status: remaining.length > 0 ? 'awaiting_review' : 'applied',
      updatedAt: at,
      acceptedRevision: revision,
      acceptedAt: at,
      acceptedOpIndexes: nextReview.acceptedOpIndexes,
      pendingOpIndexes: remaining,
      revision,
    }
    await writeDreamArtifacts({ root: repo.root, id: dreamId, job: jobArtifact })
  } catch { /* artifacts are best effort after a committed accept */ }

  return {
    ok: true,
    status: nextStatus,
    revision,
    appliedOpIndexes: appliedIndexes,
    remainingOpIndexes: remaining,
    suppressedOpIndexes: blockedBySuppression,
    changed,
    errors: [],
  }
}

/** Reject the remaining pending ops of a proposal (no store mutation). */
export async function rejectProposal({ repo, dreamId, reason = '', now = Date.now } = {}) {
  return withReviewLock({
    repo, dreamId, now,
    run: (at) => rejectProposalLocked({ repo, dreamId, reason, at }),
  })
}

async function rejectProposalLocked({ repo, dreamId, reason, at }) {
  const artifacts = await readDreamArtifacts(repo.root, dreamId)
  if (artifacts === null || artifacts.review === null || artifacts.review === undefined) {
    return { ok: false, status: 'missing', errors: ['review-not-found'] }
  }
  const review = artifacts.review
  if (review.status === 'rejected') return { ok: true, status: 'rejected' }
  if (review.status !== 'pending' && review.status !== 'partial') {
    // P2/R4a: another writer resolved this proposal (accept/rollback) while we
    // waited. Never overwrite an accepted store commit or its review/job.
    return {
      ok: false,
      status: 'conflict',
      errors: [`review-not-pending:${review.status}`],
      reviewStatus: review.status,
    }
  }
  // E5: a stale review was based on a revision that no longer exists. Its
  // inputs were never marked processed, so rejecting it makes the next dream
  // re-propose them against the current store instead of losing them.
  let currentRevision = null
  try { currentRevision = await repo.currentRevision() } catch { currentRevision = null }
  const baseRevision = Number(review.baseRevision)
  const stale = Number.isFinite(baseRevision) && currentRevision !== null &&
    Number(currentRevision) !== baseRevision
  const pending = Array.isArray(review.pendingOpIndexes)
    ? review.pendingOpIndexes
    : ((review.ops ?? []).filter((op) => op?.decision === 'review').map((op) => op.index))
  const pendingSet = new Set(pending)
  const ops = (Array.isArray(review.ops) ? review.ops : []).map((op) => (
    pendingSet.has(op?.index)
      ? { ...op, decision: 'reject', rejectedByUser: true, rejectedAt: at }
      : op
  ))
  const nextReview = {
    ...review,
    status: 'rejected',
    ops,
    pendingOpIndexes: [],
    rejectedOpIndexes: [...new Set([...(review.rejectedOpIndexes ?? []), ...pending])],
    rejectedAt: at,
    rejectReason: String(reason ?? ''),
    staleAtReject: stale,
    inputsRetained: stale,
    updatedAt: at,
  }
  await writeReview(repo.root, dreamId, nextReview)
  const stage = review.stage ?? artifacts.patch?.stage ?? artifacts.job?.stage ?? null
  const retainedInputs = inputsForOps(review, pending)
  if (!stale) {
    // Explicit rejection of a current proposal consumes its inputs.
    markStageInputsProcessed(repo.coordination, stage, retainedInputs, currentRevision, at)
  }
  try {
    const row = repo.coordination.getJob(dreamId)
    if (row !== null && row !== undefined) {
      repo.coordination.updateJob(dreamId, { status: 'rejected', updatedAt: at })
    }
    const jobArtifact = {
      ...(artifacts.job ?? {}),
      id: dreamId,
      status: 'rejected',
      updatedAt: at,
      rejectedAt: at,
      rejectReason: String(reason ?? ''),
      pendingOpIndexes: [],
    }
    await writeDreamArtifacts({ root: repo.root, id: dreamId, job: jobArtifact })
  } catch { /* best effort */ }
  return {
    ok: true,
    status: 'rejected',
    stale,
    inputsRetained: stale,
    ...(retainedInputs.length > 0 ? { inputIds: retainedInputs } : {}),
  }
}

/**
 * Undo a dream's store changes by rolling back to the revision it was based
 * on. `repository.rollback` creates a NEW revision (never reuses numbers), so
 * old proposals become stale and later writes cannot collide.
 */
export async function rollbackDream({ repo, dreamId, now = Date.now } = {}) {
  return withReviewLock({
    repo, dreamId, now,
    run: (at) => rollbackDreamLocked({ repo, dreamId, at }),
  })
}

async function rollbackDreamLocked({ repo, dreamId, at }) {
  const artifacts = await readDreamArtifacts(repo.root, dreamId)
  if (artifacts === null) return { ok: false, status: 'missing', errors: ['dream-not-found'] }
  const rawTarget = artifacts.job?.baseRevision ?? artifacts.base?.baseRevision ?? artifacts.review?.originalBaseRevision
  const target = Number(rawTarget)
  if (!Number.isFinite(target) || target < 0) {
    return { ok: false, status: 'error', errors: ['rollback-target-unknown'] }
  }
  let result
  try {
    result = await repo.rollback(target, {
      reason: `rollback dream ${dreamId}`,
      now: at,
      createdBy: 'operator',
    })
  } catch (error) {
    return {
      ok: false, status: 'error',
      errors: Array.isArray(error?.errors) && error.errors.length > 0
        ? error.errors
        : [{ code: error?.code ?? 'rollback-failed', message: scrubText(error?.message ?? String(error)) }],
    }
  }
  const revision = Number(result.revision)
  const changed = result.changed !== false

  try {
    if (artifacts.review !== null && artifacts.review !== undefined) {
      await writeReview(repo.root, dreamId, {
        ...artifacts.review,
        status: 'rolled_back',
        pendingOpIndexes: [],
        rolledBackAt: at,
        rolledBackTo: target,
        rolledBackRevision: revision,
        updatedAt: at,
      })
    }
    const row = repo.coordination.getJob(dreamId)
    if (row !== null && row !== undefined) {
      repo.coordination.updateJob(dreamId, { status: 'rolled_back', error: null, updatedAt: at })
    }
    const jobArtifact = {
      ...(artifacts.job ?? {}),
      id: dreamId,
      status: 'rolled_back',
      updatedAt: at,
      rolledBackAt: at,
      rolledBackTo: target,
      rolledBackRevision: revision,
    }
    await writeDreamArtifacts({ root: repo.root, id: dreamId, job: jobArtifact })
  } catch { /* best effort after the rollback committed */ }

  return { ok: true, status: 'rolled_back', revision, rolledBackTo: target, changed }
}
