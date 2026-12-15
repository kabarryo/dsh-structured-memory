/**
 * Compaction capture (plan §1.1, §3.7, §5.1.1, §6.1; M0/M2).
 *
 * A successful DSH compaction is one of the only two automatic entries into
 * L1. This adapter:
 *   1. pairs `compaction/summary` + `compaction/end` events by compactionId
 *      (a failed `compaction/end.error` is ignored — never written);
 *   2. resolves only the shadowed messages belonging to that compaction and
 *      classifies them (user-authored / assistant / tool / checkpoint /
 *      injection / system / note);
 *   3. runs the user-selected memory model through `buildCapturePrompt`
 *      (capture-extract, NOT a dream stage), parses the JSON candidates and
 *      deterministically verifies each quote (whitespace/case-normalised
 *      substring + messageSeq) before writing L1 details;
 *   4. on no model / disabled capture / over budget / model failure, falls
 *      back to a single `checkpoint` L1 made from the scrubbed compaction
 *      summary (never storing `rawOutput`), and leaves the capture job
 *      `capture_pending`;
 *   5. is idempotent per (sessionId, compactionId) through the coordination
 *      ledger, and is invoked asynchronously so it never blocks the host's
 *      compaction.
 *
 * `catchUpCompactions` recovers successful compactions that were committed
 * while the plugin was not listening (crash/restart), via `sessionQuery`
 * (`listSessions` → `listEvents` → `readSession`) or the `sessionPersistence`
 * fallback (`list` → `open(id,'read')` → `handle.read()`). It never triggers
 * dreams and never captures unrelated conversation material.
 *
 * Every compaction-captured detail carries `source.compactionId`,
 * `source.summarySeq`, `source.shadowedSeqs`, `source.summaryModel` and
 * `source.verbatim === false` and never carries `rawOutput`. Only a quote that
 * verifies against a user-authored message (or a real tool result with a
 * locator) may be `evidenceGrade: 'primary'`; assistant text, notes, the
 * summary itself, checkpoints, system/developer messages and memory injections
 * are always checkpoint-level or dropped.
 */

import { ensureConfig, captureModelOf } from '../config.js'
import {
  stripPrivateSpans,
  normalizeMemoryText,
  hashNormalizedText,
  sha256Hex,
  auditFingerprint,
  scrubValue,
  findPrivateMarkers,
} from '../schema/privacy.js'
import {
  DETAIL_KINDS, makeDetail, normalizeScope, validateRecord, checkVerbatimGrounding,
} from '../schema/layers.js'
import { DuplicateCompactionError } from '../store/coordination.js'
import {
  startOfLocalDay,
  estimateTokensCjkAware,
  truncateChars,
  nowIso,
  compactObject,
} from '../util.js'
import {
  buildCapturePrompt,
  CAPTURE_SCHEMA,
  contentBlocksToText,
  captureSummaryText,
} from '../dream/capture-prompt.js'

/** Job kind for capture-extract rows in coordination.db. */
export const CAPTURE_JOB_KIND = 'capture'

/** Default upper bound for one capture model call (overridable via options.timeoutMs). */
// A reasoning model (high) may spend tens of seconds thinking over a large
// compaction summary + shadowed messages before emitting JSON. The capture runs
// asynchronously after compaction, so allow a longer bound than the old 120s.
export const CAPTURE_MODEL_TIMEOUT_MS = 180 * 1000

/** Retryable capture jobs start with this many operator/auto attempts (C2). */
export const CAPTURE_JOB_MAX_ATTEMPTS = 3

const MAX_DETAIL_CONTENT_CHARS = 200000
const MAX_QUOTE_MATCH_ATTEMPTS = 3

/** Tool names that are part of the memory plugin itself: their results are never primary. */
const MEMORY_TOOL_NAMES = new Set([
  'remember', 'save_memory', 'note', 'recall_memory', 'get_memory', 'forget_memory',
  'load_session_memory', 'dream_status', 'memory_feedback',
])

/** Text markers of plugin memory injections/wrappers; such content is never primary. */
const MEMORY_INJECTION_PATTERNS = [
  /<\s*memory_data\b/i,
  /<\/\s*memory_data\s*>/i,
  /<\s*memory_capture_request\b/i,
  /<\s*dsh-structured-memory\b/i,
  /<\s*memory_injection\b/i,
  /\[dsh-structured-memory\]/i,
]

// ---------------------------------------------------------------------------
// small shared helpers
// ---------------------------------------------------------------------------

function toMillis(now) {
  const value = typeof now === 'function' ? Number(now()) : Number(now)
  return Number.isFinite(value) ? value : Date.now()
}

function shortError(error) {
  if (error === null || error === undefined) return 'unknown error'
  const text = typeof error === 'string' ? error : String(error?.message ?? error)
  return stripPrivateSpans(text).text.slice(0, 500) || 'unknown error'
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return ''
}

function toIntOrNull(value) {
  if (Number.isInteger(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim())
  if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value)) return value
  return null
}

function scrubText(value) {
  return stripPrivateSpans(typeof value === 'string' ? value : (value === null || value === undefined ? '' : String(value))).text
}

function deriveTitle(text, fallback = 'Captured memory') {
  const firstLine = String(text ?? '').replace(/\r/g, '').split('\n').map((line) => line.trim()).find((line) => line.length > 0) ?? ''
  if (firstLine.length === 0) return fallback
  const title = truncateChars(firstLine.replace(/\s+/g, ' '), 80).trim()
  return title.length > 0 ? title : fallback
}

/** Recursively scrub a JSON-ish value (keeps arrays/objects, scrubs strings and keys). */
function scrubDeep(value) {
  try {
    if (typeof value === 'string') return stripPrivateSpans(value).text
    if (Array.isArray(value)) return value.map((item) => scrubDeep(item))
    if (value !== null && typeof value === 'object') {
      const out = {}
      for (const [key, child] of Object.entries(value)) {
        const cleanKey = stripPrivateSpans(key).text
        if (cleanKey.length === 0) continue
        out[cleanKey] = scrubDeep(child)
      }
      return out
    }
    return value
  } catch {
    return value
  }
}

/** Deep-scrub a job payload and refuse to return it if any marker survived. */
function scrubPayloadForStorage(payload) {
  const cleaned = scrubDeep(payload)
  if (findPrivateMarkers(cleaned).length > 0) {
    throw new Error('capture payload still contains a <private> marker after scrubbing')
  }
  return cleaned
}

function normalizeFiles(raw) {
  if (!Array.isArray(raw)) return undefined
  const out = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const path = scrubText(item).trim()
      if (path.length > 0) out.push({ path })
      continue
    }
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const path = scrubText(item.path ?? item.file ?? '').trim()
      if (path.length === 0) continue
      const file = { path }
      if (item.action === 'read' || item.action === 'modified') file.action = item.action
      out.push(file)
    }
    if (out.length >= 30) break
  }
  return out.length > 0 ? out : undefined
}

function normalizeExternalRefs(raw) {
  if (!Array.isArray(raw)) return undefined
  const out = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const text = scrubText(item).trim()
      if (text.length > 0) out.push(text)
    } else if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const scrubbed = scrubDeep(item)
      let serialized = ''
      try { serialized = JSON.stringify(scrubbed) } catch { serialized = '' }
      if (serialized.length > 0 && !serialized.includes('<private')) out.push(scrubbed)
    }
    if (out.length >= 30) break
  }
  return out.length > 0 ? out : undefined
}

function isMemoryInjectionText(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  return MEMORY_INJECTION_PATTERNS.some((re) => re.test(text))
}

function looksLikeCompactedSummary(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  if (text.includes('<compacted-summary>') || text.includes('</compacted-summary>')) return true
  if (/^\s*This is an automatically generated checkpoint\b/i.test(text)) return true
  return false
}

function isMemoryToolName(name) {
  if (typeof name !== 'string' || name.length === 0) return false
  const bare = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name
  if (MEMORY_TOOL_NAMES.has(bare) || MEMORY_TOOL_NAMES.has(name)) return true
  return /(remember|recall_memory|get_memory|forget_memory|save_memory)/.test(bare)
}

// ---------------------------------------------------------------------------
// normalization of compaction summaries and messages
// ---------------------------------------------------------------------------

function normalizeShadowedRange(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  const start = toIntOrNull(raw.start)
  const end = toIntOrNull(raw.end)
  if (start === null || end === null) return null
  return { start, end }
}

function normalizeShadowedSeqs(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    const value = toIntOrNull(item)
    if (value === null || value < 0 || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

/**
 * Normalize the compaction object passed by the runtime adapter (or produced
 * by `extractCompactionEvents`). Tolerant of `summary` being a string or DSH
 * `ContentBlock[]`, and of raw `summaryEvent`/`endEvent` fallbacks. Never reads
 * or copies `rawOutput`.
 */
function normalizeCompaction(compaction, fallbackSessionId = null) {
  const comp = compaction !== null && typeof compaction === 'object' ? compaction : {}
  const summaryData = comp.summaryEvent?.data !== undefined && comp.summaryEvent?.data !== null
    ? comp.summaryEvent.data
    : (comp.summaryData !== undefined && comp.summaryData !== null ? comp.summaryData : null)
  const endData = comp.endEvent?.data !== undefined && comp.endEvent?.data !== null
    ? comp.endEvent.data
    : (comp.endData !== undefined && comp.endData !== null ? comp.endData : null)

  const compactionIdRaw = comp.compactionId ?? summaryData?.compactionId ?? endData?.compactionId ?? null
  const compactionId = compactionIdRaw === null || compactionIdRaw === undefined ? '' : String(compactionIdRaw)

  const sessionIdRaw = comp.sessionId ?? comp.session?.id ?? comp.session?.sessionId ?? summaryData?.sessionId ?? endData?.sessionId ?? fallbackSessionId ?? null
  const sessionId = typeof sessionIdRaw === 'string' && sessionIdRaw.length > 0 ? sessionIdRaw : null

  const summaryRaw = captureSummaryText(comp) || (summaryData !== null ? captureSummaryText({ summary: summaryData.summary }) : '')
  const summary = typeof summaryRaw === 'string' ? summaryRaw : ''

  const rawError = comp.error !== undefined && comp.error !== null && comp.error !== ''
    ? comp.error
    : (endData?.error !== undefined && endData?.error !== null && endData?.error !== '' ? endData.error : null)
  const error = rawError === null ? null : (typeof rawError === 'string' ? rawError : String(rawError?.message ?? rawError))
  const endedOk = comp.endedOk === false ? false : error === null

  const summarySeq = toIntOrNull(comp.summarySeq) ?? toIntOrNull(comp.summaryEvent?.seq) ?? toIntOrNull(summaryData?.summarySeq) ?? 0
  const shadowedSeqs = normalizeShadowedSeqs(
    comp.shadowedSeqs ?? summaryData?.shadowedSeqs ?? comp.summaryEvent?.data?.shadowedSeqs,
  )
  const shadowedRange = normalizeShadowedRange(comp.shadowedRange ?? summaryData?.shadowedRange)
  const summaryModel = firstNonEmpty(comp.summaryModel, comp.model, summaryData?.model, comp.summaryEvent?.data?.model, 'unknown')
  const provider = firstNonEmpty(comp.provider, summaryData?.provider, comp.summaryEvent?.data?.provider, '')
  const summaryTime = toIntOrNull(comp.summaryTime) ?? toIntOrNull(comp.summaryEvent?.time) ?? null
  const endSeq = toIntOrNull(comp.endSeq) ?? toIntOrNull(comp.endEvent?.seq) ?? null
  const usage = (comp.usage !== undefined && comp.usage !== null) ? comp.usage : (summaryData?.usage ?? null)

  return {
    compactionId,
    sessionId,
    summary,
    summarySeq,
    shadowedSeqs,
    shadowedRange,
    summaryModel,
    provider,
    summaryTime,
    endSeq,
    error,
    endedOk,
    usage: usage !== null && typeof usage === 'object' ? { ...usage } : null,
  }
}

function sessionIdOfEvent(event) {
  if (event === null || event === undefined || typeof event !== 'object') return null
  const value = event.sessionId ?? event.session?.id ?? event.session?.sessionId ?? event.data?.sessionId ?? null
  return typeof value === 'string' && value.length > 0 ? value : null
}

function eventTypeOf(event) {
  if (event === null || event === undefined || typeof event !== 'object') return ''
  return typeof event.type === 'string' ? event.type : (typeof event.event?.type === 'string' ? event.event.type : '')
}

function eventDataOf(event) {
  if (event === null || event === undefined || typeof event !== 'object') return {}
  const data = event.data !== undefined ? event.data : (event.event?.data !== undefined ? event.event.data : event)
  return data !== null && typeof data === 'object' ? data : {}
}

function messageIdOf(message) {
  if (message === null || message === undefined || typeof message !== 'object') return null
  const id = message.id ?? message.messageId ?? null
  return typeof id === 'string' && id.length > 0 ? id : null
}

/**
 * Classify a `user/message` event's producer/source. Only a plain user source
 * counts as user-authored; checkpoint replacements and plugin/memory/system
 * injections never do.
 */
function classifyUserMessage(sourceKind, text) {
  if (sourceKind === 'compact-checkpoint') return 'checkpoint'
  if (looksLikeCompactedSummary(text)) return 'checkpoint'
  if (isMemoryInjectionText(text)) return 'injection'
  if (sourceKind === 'user' || sourceKind === undefined || sourceKind === null || sourceKind === '') return 'user'
  return 'injection'
}

const ROLE_ALIASES = new Map([
  ['user', 'user'], ['user/message', 'user'], ['human', 'user'],
  ['assistant', 'assistant'], ['assistant/message', 'assistant'], ['model', 'assistant'],
  ['tool', 'tool'], ['tool/result', 'tool'], ['tool-result', 'tool'],
  ['system', 'system'], ['system/message', 'system'],
  ['developer', 'developer'], ['developer/message', 'developer'],
  ['checkpoint', 'checkpoint'], ['summary', 'checkpoint'], ['compacted-summary', 'checkpoint'],
  ['injection', 'injection'], ['memory', 'injection'], ['memory-injection', 'injection'], ['plugin', 'injection'],
  ['note', 'note'], ['notes', 'note'],
])

function canonicalRole(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null
  const key = raw.trim().toLowerCase()
  return ROLE_ALIASES.get(key) ?? null
}

function finalizeMessage({ seq, role, text, source, toolCallId, isError, messageId, time }) {
  const message = {
    seq: seq === null || seq === undefined ? null : seq,
    role,
    text: typeof text === 'string' ? text : '',
    source: source !== null && source !== undefined && typeof source === 'object' ? source : null,
  }
  if (typeof toolCallId === 'string' && toolCallId.length > 0) message.toolCallId = toolCallId
  if (isError === true) message.isError = true
  if (typeof messageId === 'string' && messageId.length > 0) message.messageId = messageId
  if (Number.isFinite(Number(time)) && time !== null && time !== undefined) message.time = Number(time)
  return message
}

/**
 * Resolve one raw DSH `SessionEvent` into a shadowed-message record. Handles
 * real DSH 0.3.0-rc.2 event data shapes:
 *   user/message      data = UserMessage {id, role:'user', content, source}
 *   assistant/message data = {turn, step, message: AssistantMessage, ...}
 *   tool/result       data = {turn, step, message: ToolResultMessage, error?, meta?}
 *   system/message    data = {turn, step, message: SystemMessage}
 *   developer/message data = {turn, step, message: DeveloperMessage}
 */
function messageFromEvent(event, callNames) {
  const type = eventTypeOf(event)
  const data = eventDataOf(event)
  const seq = toIntOrNull(event?.seq)
  const time = toIntOrNull(event?.time)
  const sourceOf = (msg) => msg?.source ?? data.source ?? null
  const roleOfData = typeof data.role === 'string' ? data.role : null

  if (type === 'user/message' || (roleOfData === 'user' && data.content !== undefined)) {
    const msg = data.content !== undefined ? data : (data.message ?? data)
    const text = contentBlocksToText(msg.content ?? data.content ?? data.text)
    const source = sourceOf(msg)
    const kind = typeof source?.kind === 'string' ? source.kind : null
    return finalizeMessage({
      seq,
      role: classifyUserMessage(kind, text),
      text,
      source,
      messageId: messageIdOf(msg) ?? messageIdOf(data),
      time,
    })
  }

  if (type === 'assistant/message' || (roleOfData === 'assistant' && data.content !== undefined)) {
    const msg = data.message ?? data
    const text = contentBlocksToText(msg.content ?? data.content, { includeReasoning: true })
    return finalizeMessage({
      seq,
      role: 'assistant',
      text,
      source: sourceOf(msg),
      messageId: messageIdOf(msg) ?? messageIdOf(data),
      time,
    })
  }

  if (type === 'tool/result' || (roleOfData === 'tool' && data.content !== undefined)) {
    const msg = data.message ?? (data.content !== undefined ? data : data.message) ?? data
    const source = sourceOf(msg)
    const toolCallId = firstNonEmpty(msg.toolCallId, source?.callId, data.toolCallId, data.callId)
    const isError = msg.isError === true || data.isError === true || data.error !== undefined
    const text = contentBlocksToText(msg.content ?? data.content)
    const toolName = toolCallId.length > 0 && callNames instanceof Map ? callNames.get(toolCallId) : ''
    const pluginMemoryTool = isMemoryToolName(toolName) || source?.memoryTool === true || data.memoryTool === true
    const role = pluginMemoryTool || isMemoryInjectionText(text) ? 'injection' : 'tool'
    const enrichedSource = source !== null && typeof source === 'object' ? { ...source } : {}
    if (toolName) enrichedSource.toolName = toolName
    if (pluginMemoryTool) enrichedSource.memoryTool = true
    return finalizeMessage({
      seq,
      role,
      text,
      source: Object.keys(enrichedSource).length > 0 ? enrichedSource : source,
      toolCallId: toolCallId.length > 0 ? toolCallId : null,
      isError,
      messageId: messageIdOf(msg) ?? messageIdOf(data),
      time,
    })
  }

  if (type === 'system/message' || (roleOfData === 'system' && data.content !== undefined)) {
    const msg = data.message ?? data
    const text = contentBlocksToText(msg.content ?? data.content)
    return finalizeMessage({ seq, role: 'system', text, source: sourceOf(msg), messageId: messageIdOf(msg), time })
  }

  if (type === 'developer/message' || (roleOfData === 'developer' && data.content !== undefined)) {
    const msg = data.message ?? data
    const text = contentBlocksToText(msg.content ?? data.content)
    return finalizeMessage({ seq, role: 'developer', text, source: sourceOf(msg), messageId: messageIdOf(msg), time })
  }

  if (type === 'note' || type === 'session/note') {
    const text = typeof data.content === 'string' ? data.content : contentBlocksToText(data.content ?? data.text)
    return finalizeMessage({ seq, role: 'note', text, source: sourceOf(data), messageId: messageIdOf(data), time })
  }

  // Unknown/synthetic message event: try to classify from an explicit role.
  const alias = canonicalRole(roleOfData)
  if (alias !== null) {
    const text = contentBlocksToText(data.content ?? data.text ?? data.message?.content)
    const source = data.source ?? data.message?.source ?? null
    if (alias === 'user') {
      return finalizeMessage({ seq, role: classifyUserMessage(typeof source?.kind === 'string' ? source.kind : null, text), text, source, messageId: messageIdOf(data.message ?? data), time })
    }
    if (alias === 'tool') {
      const toolCallId = firstNonEmpty(data.toolCallId, source?.callId)
      return finalizeMessage({ seq, role: isMemoryInjectionText(text) ? 'injection' : 'tool', text, source, toolCallId: toolCallId || null, isError: data.isError === true || data.error !== undefined, messageId: messageIdOf(data.message ?? data), time })
    }
    return finalizeMessage({ seq, role: alias, text, source, messageId: messageIdOf(data.message ?? data), time })
  }

  return finalizeMessage({ seq, role: 'unknown', text: '', source: null, time })
}

/**
 * Normalize one already-resolved shadowed message passed directly to
 * `captureCompaction` (from `splitShadowedMessages` or a caller fixture/cache).
 * Re-applies the same source/role safety classification so a caller cannot
 * accidentally upgrade an assistant/checkpoint/injection message to user.
 */
function normalizeIncomingMessage(sessionId, raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') {
    return { seq: null, role: 'unknown', text: raw, source: null }
  }
  if (typeof raw !== 'object') return null
  // Raw event shape: {type:'user/message', seq, data}
  if (typeof raw.type === 'string' && /^(user|assistant|tool|system|developer)\/(message|result)$|^note$/.test(raw.type) && raw.data !== undefined) {
    return messageFromEvent(raw, new Map())
  }
  const roleAlias = canonicalRole(raw.role) ?? canonicalRole(raw.type)
  let text = ''
  if (typeof raw.text === 'string') text = raw.text
  else if (raw.content !== undefined) text = contentBlocksToText(raw.content, { includeReasoning: roleAlias === 'assistant' })
  else if (raw.message !== undefined && typeof raw.message === 'object') {
    text = contentBlocksToText(raw.message.content ?? raw.message.text, { includeReasoning: roleAlias === 'assistant' })
  }
  if (roleAlias === null) return { seq: toIntOrNull(raw.seq), role: 'unknown', text, source: raw.source ?? null }

  const source = raw.source !== null && typeof raw.source === 'object' ? raw.source : null
  const sourceKind = typeof source?.kind === 'string' ? source.kind : null
  let role = roleAlias
  if (role === 'user') role = classifyUserMessage(sourceKind, text)
  else if (role === 'tool') {
    const toolName = firstNonEmpty(source?.toolName, raw.toolName, '')
    const pluginMemoryTool = isMemoryToolName(toolName) || source?.memoryTool === true || raw.memoryTool === true
    if (pluginMemoryTool || isMemoryInjectionText(text)) role = 'injection'
  }

  const toolCallId = firstNonEmpty(raw.toolCallId, source?.callId, raw.message?.toolCallId, '')
  return finalizeMessage({
    seq: toIntOrNull(raw.seq),
    role,
    text,
    source,
    toolCallId: toolCallId.length > 0 ? toolCallId : null,
    isError: raw.isError === true || raw.message?.isError === true,
    messageId: firstNonEmpty(raw.messageId, messageIdOf(raw.message ?? raw), '') || null,
    time: toIntOrNull(raw.time),
  })
}

// ---------------------------------------------------------------------------
// 1. event pairing
// ---------------------------------------------------------------------------

/**
 * Pair `compaction/summary` and `compaction/end` events for one compactionId.
 * Returns null unless BOTH events exist. `endedOk` is true only when the end
 * event carries no `error`. The returned object never includes rawOutput.
 *
 * @param {string} compactionId
 * @param {Array<{seq:number,type:string,data:object,time:number}>} events
 * @returns {object|null}
 */
export function extractCompactionEvents(compactionId, events) {
  if (compactionId === null || compactionId === undefined || String(compactionId).length === 0) return null
  if (!Array.isArray(events)) return null
  const wanted = String(compactionId)
  let summaryEvent = null
  let endEvent = null

  for (const event of events) {
    if (event === null || event === undefined || typeof event !== 'object') continue
    const type = eventTypeOf(event)
    if (type !== 'compaction/summary' && type !== 'compaction/end') continue
    const data = eventDataOf(event)
    const id = data?.compactionId ?? event.compactionId
    if (id === undefined || id === null || String(id) !== wanted) continue
    if (type === 'compaction/summary' && summaryEvent === null) summaryEvent = event
    if (type === 'compaction/end' && endEvent === null) endEvent = event
    if (summaryEvent !== null && endEvent !== null) break
  }
  if (summaryEvent === null || endEvent === null) return null

  const summaryData = eventDataOf(summaryEvent)
  const endData = eventDataOf(endEvent)
  const summaryText = captureSummaryText({ summary: summaryData.summary })
  const rawError = endData.error
  const error = rawError === undefined || rawError === null || rawError === ''
    ? null
    : (typeof rawError === 'string' ? rawError : String(rawError?.message ?? rawError))
  const endedOk = error === null
  const summarySeq = toIntOrNull(summaryEvent.seq)
  const endSeq = toIntOrNull(endEvent.seq)
  const summaryModel = firstNonEmpty(summaryData.model, summaryData.summaryModel, 'unknown')
  const provider = firstNonEmpty(summaryData.provider, '')
  const shadowedSeqs = normalizeShadowedSeqs(summaryData.shadowedSeqs)
  const shadowedRange = normalizeShadowedRange(summaryData.shadowedRange)

  const out = {
    compactionId: wanted,
    sessionId: sessionIdOfEvent(summaryEvent) ?? sessionIdOfEvent(endEvent) ?? null,
    summary: summaryText,
    summarySeq: summarySeq === null ? 0 : summarySeq,
    shadowedSeqs,
    shadowedRange,
    summaryModel,
    provider,
    usage: summaryData.usage !== undefined && summaryData.usage !== null ? summaryData.usage : null,
    endedOk,
    summaryTime: toIntOrNull(summaryEvent.time),
    endSeq,
  }
  if (error !== null) out.error = error
  return out
}

// ---------------------------------------------------------------------------
// 2. shadowed message resolution
// ---------------------------------------------------------------------------

/**
 * Resolve `shadowedSeqs` to roles/text/source using the full session event
 * list. Only user/message, assistant/message, tool/result, system/message and
 * developer/message are resolved; tool results of the plugin's own memory
 * tools are classified as `injection` (never primary).
 *
 * @param {string} sessionId
 * @param {Array} events full session events (raw DSH `SessionEvent`s)
 * @param {number[]} shadowedSeqs seqs from `compaction/summary.data.shadowedSeqs`
 * @returns {Array<{seq:number, role:string, text:string, source:object|null, toolCallId?:string, isError?:boolean, messageId?:string, time?:number}>}
 */
export function splitShadowedMessages(sessionId, events, shadowedSeqs) {
  const list = Array.isArray(events)
    ? events
    : (Array.isArray(events?.events) ? events.events : (Array.isArray(events?.log) ? events.log : (Array.isArray(events?.records) ? events.records : [])))
  const seqs = Array.isArray(shadowedSeqs) ? shadowedSeqs : []
  const bySeq = new Map()
  const callNames = new Map()
  for (const event of list) {
    if (event === null || event === undefined || typeof event !== 'object') continue
    const seq = toIntOrNull(event.seq)
    if (seq !== null && !bySeq.has(seq)) bySeq.set(seq, event)
    if (eventTypeOf(event) === 'tool/call') {
      const data = eventDataOf(event)
      const callId = data.callId ?? event.callId
      const name = data.name ?? event.name
      if (callId !== undefined && callId !== null && typeof name === 'string') callNames.set(String(callId), name)
    }
  }

  const out = []
  const seen = new Set()
  for (const rawSeq of seqs) {
    const seq = toIntOrNull(rawSeq)
    if (seq === null || seen.has(seq)) continue
    seen.add(seq)
    const event = bySeq.get(seq)
    if (event === undefined) {
      out.push({ seq, role: 'unknown', text: '', source: null })
      continue
    }
    const message = messageFromEvent(event, callNames)
    out.push(message)
  }
  return out
}

// ---------------------------------------------------------------------------
// 3. candidate parsing / verification helpers
// ---------------------------------------------------------------------------

function normalizeCandidate(raw, index) {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null
  let kind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : ''
  if (!DETAIL_KINDS.includes(kind)) kind = 'observation'
  let content = scrubText(raw.content).trim()
  if (content.length === 0) return null
  if (content.length > MAX_DETAIL_CONTENT_CHARS) content = truncateChars(content, MAX_DETAIL_CONTENT_CHARS - 1)
  let title = scrubText(raw.title).replace(/\s+/g, ' ').trim()
  if (title.length === 0) title = deriveTitle(content)
  title = truncateChars(title, 200).trim() || 'Captured memory'
  const quote = scrubText(raw.quote).trim()
  let messageSeq = null
  if (Number.isInteger(raw.messageSeq)) messageSeq = raw.messageSeq
  else if (typeof raw.messageSeq === 'string' && /^\d+$/.test(raw.messageSeq.trim())) messageSeq = Number(raw.messageSeq.trim())
  else if (typeof raw.messageSeq === 'number' && Number.isFinite(raw.messageSeq) && Number.isInteger(raw.messageSeq)) messageSeq = raw.messageSeq
  let scope = { level: 'global' }
  try {
    scope = normalizeScope(raw.scope, { defaultLevel: 'global' })
  } catch {
    scope = { level: 'global' }
  }
  const tmpId = typeof raw.tmpId === 'string' && raw.tmpId.trim().length > 0 ? raw.tmpId.trim().slice(0, 64) : `c${index + 1}`
  const subjectKey = typeof raw.subjectKey === 'string' && raw.subjectKey.trim().length > 0 ? raw.subjectKey.trim() : undefined
  const candidate = {
    tmpId,
    kind,
    content,
    title,
    quote,
    messageSeq,
    files: normalizeFiles(raw.files),
    externalRefs: normalizeExternalRefs(raw.externalRefs),
    scope,
  }
  if (subjectKey !== undefined) candidate.subjectKey = subjectKey
  return candidate
}

/**
 * Verify a candidate quote: it must be a normalised substring of at least one
 * shadowed message; when messageSeq is supplied the matching message must be
 * that exact seq. With no messageSeq, a primary-eligible match (user/tool) is
 * preferred over assistant/checkpoint/injection matches.
 */
function findQuoteMatch(candidate, messages) {
  const quote = candidate.quote ?? ''
  const normalizedQuote = normalizeMemoryText(quote)
  if (normalizedQuote.length === 0) return { ok: false, reason: 'empty-quote' }
  if (normalizedQuote.length < 2) return { ok: false, reason: 'quote-too-short' }
  const matches = []
  for (const message of messages) {
    const haystack = normalizeMemoryText(message.text ?? '')
    if (haystack.length === 0) continue
    if (haystack.includes(normalizedQuote)) matches.push(message)
  }
  if (matches.length === 0) return { ok: false, reason: 'quote-not-found' }
  if (Number.isInteger(candidate.messageSeq)) {
    const exact = matches.find((message) => Number(message.seq) === candidate.messageSeq)
    if (exact === undefined) return { ok: false, reason: 'message-seq-mismatch' }
    return { ok: true, message: exact }
  }
  const eligible = matches.find((message) => message.role === 'user' || (message.role === 'tool' && hasToolLocator(message)))
  return { ok: true, message: eligible ?? matches[0] }
}

function hasToolLocator(message) {
  if (message === null || message === undefined) return false
  if (Number.isInteger(message.seq)) return true
  if (typeof message.toolCallId === 'string' && message.toolCallId.length > 0) return true
  if (typeof message.source?.callId === 'string' && message.source.callId.length > 0) return true
  return false
}

function primaryEligibility(message) {
  if (message === null || message === undefined) return { primary: false, actor: 'agent' }
  if (message.role === 'user') return { primary: true, actor: 'user' }
  if (message.role === 'tool' && hasToolLocator(message)) return { primary: true, actor: 'tool' }
  return { primary: false, actor: 'agent' }
}

/**
 * Truncate to a verbatim prefix without adding an ellipsis. The configured
 * maxRecordChars bound is applied BEFORE grounding verification: a prefix of a
 * verbatim message is still a verbatim contiguous substring (and still covered
 * by the quote), whereas truncateChars' trailing "…" is not in the message and
 * would make the captured primary fail validation and get dropped.
 */
function verbatimPrefix(text, maxChars) {
  const source = String(text ?? '')
  const chars = Array.from(source)
  if (chars.length <= maxChars) return source
  return chars.slice(0, maxChars).join('')
}

/**
 * E2: a candidate may only be primary when its content is a VERBATIM contiguous
 * normalized substring of the matched shadowed message and the verified quote
 * covers it (content is a normalized substring of quote), with a minimum
 * meaningful length. Model-rewritten summaries become checkpoint (non-evidence).
 */
function assessCandidateGrounding(candidate, matched) {
  const messageNorm = normalizeMemoryText(matched?.text ?? '')
  const contentNorm = normalizeMemoryText(candidate.content)
  if (contentNorm.length === 0) return { ok: false, reason: 'empty-content' }
  if (messageNorm.length === 0 || !messageNorm.includes(contentNorm)) {
    return { ok: false, reason: 'content-not-verbatim-in-message' }
  }
  const quoteCheck = checkVerbatimGrounding(candidate.content, candidate.quote)
  if (!quoteCheck.ok) return { ok: false, reason: quoteCheck.reason }
  return { ok: true }
}

function buildCandidateDetail({ candidate, matched, primary, actor, comp, sessionId, cfg, nowMs, revision, backfillId = null }) {
  const at = matched !== null && matched !== undefined && Number.isFinite(Number(matched.time)) && matched.time !== null
    ? nowIso(Number(matched.time))
    : nowIso(nowMs)
  const source = {
    actor,
    sessionId,
    at,
    compactionId: comp.compactionId,
    summarySeq: comp.summarySeq,
    shadowedSeqs: [...comp.shadowedSeqs],
    summaryModel: comp.summaryModel,
    verbatim: false,
  }
  if (matched !== null && matched !== undefined && Number.isInteger(matched.seq)) source.seq = matched.seq
  if (actor === 'tool') {
    const callId = firstNonEmpty(matched?.toolCallId, matched?.source?.callId, '')
    if (callId.length > 0) source.toolCallId = callId
  }
  if (matched !== null && matched !== undefined && typeof matched.messageId === 'string' && matched.messageId.length > 0) {
    source.messageId = matched.messageId
  }
  if (typeof backfillId === 'string' && backfillId.length > 0) {
    // C2 backfill: the old checkpoint L1 is immutable and stays in place; the
    // new primary points back at it through both schema-allowed fields.
    source.replacesDetailId = backfillId
    source.capturedFrom = backfillId
    source.backfill = true
  }

  const maxContent = Math.min(MAX_DETAIL_CONTENT_CHARS, Math.max(100, Number(cfg?.validation?.maxRecordChars) || 8000))
  const content = truncateChars(candidate.content, maxContent)
  const title = truncateChars(candidate.title || deriveTitle(content), 240) || 'Captured memory'
  const fields = {
    title,
    content,
    kind: candidate.kind,
    evidenceGrade: primary ? 'primary' : 'checkpoint',
    status: 'recorded',
    source,
    scope: candidate.scope ?? { level: 'global' },
    tags: [...new Set([candidate.kind, 'compaction-capture'])],
    trust: 'standard',
  }
  if (typeof candidate.quote === 'string' && candidate.quote.length > 0) fields.quote = candidate.quote
  if (candidate.files !== undefined) fields.files = candidate.files
  if (candidate.externalRefs !== undefined) fields.externalRefs = candidate.externalRefs
  if (typeof backfillId === 'string' && backfillId.length > 0) fields.corrects = [backfillId]
  if (primary) {
    // Grounding marker: the store validator re-checks content ⊆ quote and the
    // quote hash on every commit for newly captured primaries. Legacy captured
    // primaries without this marker are grandfathered by validateDetail.
    fields.grounding = { kind: 'verbatim', quoteHash: hashNormalizedText(candidate.quote ?? '') }
  }

  return makeDetail(fields, {
    revision,
    now: nowMs,
    generatedBy: {
      kind: 'agent',
      sessionId,
      dreamId: null,
      compactionId: comp.compactionId,
      summarySeq: comp.summarySeq,
    },
  })
}

function buildCheckpointDetail({ comp, sessionId, summaryText, cfg, nowMs, revision }) {
  const content = truncateChars(summaryText, MAX_DETAIL_CONTENT_CHARS - 1)
  const title = truncateChars(deriveTitle(content, `Compaction checkpoint ${comp.compactionId}`), 240) || 'Compaction checkpoint'
  const at = comp.summaryTime !== null && comp.summaryTime !== undefined && Number.isFinite(Number(comp.summaryTime))
    ? nowIso(Number(comp.summaryTime))
    : nowIso(nowMs)
  const source = {
    actor: 'agent',
    sessionId,
    at,
    compactionId: comp.compactionId,
    summarySeq: comp.summarySeq,
    shadowedSeqs: [...comp.shadowedSeqs],
    summaryModel: comp.summaryModel,
    verbatim: false,
  }
  if (comp.endSeq !== null && comp.endSeq !== undefined) source.endSeq = comp.endSeq
  return makeDetail({
    title,
    content,
    kind: 'checkpoint',
    evidenceGrade: 'checkpoint',
    status: 'recorded',
    source,
    scope: { level: 'global' },
    tags: ['checkpoint', 'compaction-capture'],
    trust: 'standard',
  }, {
    revision,
    now: nowMs,
    generatedBy: {
      kind: 'agent',
      sessionId,
      dreamId: null,
      compactionId: comp.compactionId,
      summarySeq: comp.summarySeq,
    },
  })
}

function normalizeNotesForCapture(notes) {
  if (!Array.isArray(notes)) return []
  const out = []
  for (const note of notes) {
    let text = ''
    if (typeof note === 'string') text = note
    else if (note !== null && typeof note === 'object') text = firstNonEmpty(note.text, note.content, note.note)
    const cleaned = scrubText(text).trim()
    if (cleaned.length > 0) out.push(cleaned)
  }
  return out
}

// ---------------------------------------------------------------------------
// 4. suppression filtering (defensive: lifecycle.js may load later)
// ---------------------------------------------------------------------------

let lifecycleModule = null

async function loadLifecycle() {
  if (lifecycleModule !== null) return lifecycleModule
  try {
    const mod = await import('../lifecycle.js')
    if (mod !== null && mod !== undefined) lifecycleModule = mod
  } catch {
    return null
  }
  return lifecycleModule
}

function textHashSuppressed(suppressions, text) {
  if (!Array.isArray(suppressions) || suppressions.length === 0) return false
  if (typeof text !== 'string' || text.trim().length === 0) return false
  const hash = hashNormalizedText(text)
  for (const suppression of suppressions) {
    if (suppression !== null && typeof suppression === 'object' && suppression.normalizedTextHash === hash) return true
  }
  return false
}

function localSuppressionMatch(suppressions, { texts = [], subjectKey = null, sessionId = null, seq = null } = {}) {
  if (!Array.isArray(suppressions) || suppressions.length === 0) return false
  const hashes = new Set()
  for (const text of texts) {
    if (typeof text === 'string' && text.trim().length > 0) hashes.add(hashNormalizedText(text))
  }
  for (const suppression of suppressions) {
    if (suppression === null || typeof suppression !== 'object') continue
    if (typeof suppression.normalizedTextHash === 'string' && hashes.has(suppression.normalizedTextHash)) return true
    if (subjectKey !== null && subjectKey !== undefined && typeof suppression.subjectKey === 'string' && suppression.subjectKey === subjectKey) return true
    const refs = Array.isArray(suppression.sourceRefs) ? suppression.sourceRefs : []
    for (const ref of refs) {
      if (ref === null || ref === undefined) continue
      if (typeof ref === 'string') {
        if (sessionId !== null && sessionId !== undefined) {
          if (ref === `session:${sessionId}`) return true
          if (seq !== null && (ref === `session:${sessionId}:${seq}` || ref === `${sessionId}:${seq}`)) return true
        }
        continue
      }
      if (typeof ref === 'object') {
        const refSession = ref.sessionId ?? ref.session ?? null
        if (sessionId !== null && sessionId !== undefined && refSession !== null && refSession !== sessionId) continue
        const refSeq = ref.seq ?? ref.messageSeq ?? null
        if (refSeq === null || refSeq === undefined || seq === null || seq === undefined || Number(refSeq) === Number(seq)) return true
      }
    }
  }
  return false
}

function isCandidateSuppressed(store, lifecycle, candidate, matched, sessionId) {
  const seq = matched !== null && matched !== undefined && Number.isInteger(matched.seq) ? matched.seq : null
  const suppressions = Array.isArray(store?.suppressions) ? store.suppressions : []

  if (lifecycle !== null && lifecycle !== undefined && typeof lifecycle.isSuppressed === 'function') {
    try {
      const probe = {
        content: candidate.content,
        statement: candidate.content,
        quote: candidate.quote,
        title: candidate.title,
        sessionId,
        messageSeq: candidate.messageSeq ?? undefined,
        sourceRefs: seq === null ? [{ sessionId }] : [{ sessionId, seq }],
      }
      if (seq !== null) probe.seq = seq
      if (candidate.subjectKey !== undefined) probe.subjectKey = candidate.subjectKey
      if (lifecycle.isSuppressed(store, probe) === true) return true
    } catch {
      // fall through to the local scan
    }
  }
  return localSuppressionMatch(suppressions, {
    texts: [candidate.content, candidate.quote],
    subjectKey: candidate.subjectKey ?? null,
    sessionId,
    seq,
  })
}

function summaryIsSuppressed(store, lifecycle, { sessionId, summaryText, shadowedSeqs }) {
  const suppressions = Array.isArray(store?.suppressions) ? store.suppressions : []
  if (lifecycle !== null && lifecycle !== undefined && typeof lifecycle.isSuppressed === 'function') {
    try {
      if (lifecycle.isSuppressed(store, summaryText) === true) return true
    } catch {
      // fall through to the local scan
    }
  }
  if (textHashSuppressed(suppressions, summaryText)) return true
  const seqSet = new Set((shadowedSeqs ?? []).map((seq) => Number(seq)).filter((seq) => Number.isFinite(seq)))
  if (seqSet.size === 0) return false
  for (const suppression of suppressions) {
    if (suppression === null || typeof suppression !== 'object') continue
    for (const ref of Array.isArray(suppression.sourceRefs) ? suppression.sourceRefs : []) {
      if (ref === null || typeof ref !== 'object') continue
      const refSession = ref.sessionId ?? ref.session ?? null
      if (refSession !== sessionId) continue
      const refSeq = ref.seq ?? ref.messageSeq ?? null
      if (refSeq !== null && refSeq !== undefined && seqSet.has(Number(refSeq))) return true
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// 5. job / ledger helpers
// ---------------------------------------------------------------------------

function jobIdFor(sessionId, compactionId) {
  return `capture_${sha256Hex(`${sessionId}\u0000${compactionId}`).slice(0, 24)}`
}

function writeCaptureJob(coord, { jobId, sessionId, compactionId, status, nowMs, baseRevision = null, payload = {}, error = null }) {
  if (coord === null || coord === undefined || typeof coord.insertJob !== 'function') return null
  let fullPayload
  try {
    fullPayload = compactObject({
      ...scrubPayloadForStorage(payload),
      kind: CAPTURE_JOB_KIND,
      sessionId,
      compactionId,
    })
    if (findPrivateMarkers(fullPayload).length > 0) return null
  } catch {
    return null
  }
  try {
    const existing = typeof coord.getJob === 'function' ? coord.getJob(jobId) : null
    if (existing !== null && existing !== undefined) {
      if (typeof coord.updateJob === 'function') {
        coord.updateJob(jobId, {
          status,
          stage: 'capture-extract',
          baseRevision,
          payload: fullPayload,
          error: error ?? null,
          updatedAt: nowMs,
        })
      }
    } else {
      coord.insertJob({
        id: jobId,
        kind: CAPTURE_JOB_KIND,
        stage: 'capture-extract',
        status,
        baseRevision,
        payload: fullPayload,
        maxAttempts: CAPTURE_JOB_MAX_ATTEMPTS,
        now: nowMs,
      })
      if (error !== null && error !== undefined && typeof coord.updateJob === 'function') {
        try { coord.updateJob(jobId, { error, updatedAt: nowMs }) } catch { /* ignore */ }
      }
    }
    return jobId
  } catch {
    return null
  }
}

/**
 * A ledger row only blocks a fresh capture when it points at a committed L1
 * detail. Rows with `detailId === NULL` are legacy "null-detail" markers from
 * earlier no-detail outcomes (no-candidates / suppressed / no-summary): they
 * must stay retryable and never beat a valid in-flight primary. Null-detail
 * commits migrate such a row with a NULL-safe CAS inside the generation
 * commit (see commitDetailsWithRetry).
 */
function hasCapturedCompaction(coord, sessionId, compactionId) {
  if (coord === null || coord === undefined || typeof coord.hasCompaction !== 'function') return false
  if (typeof coord.getCompaction === 'function') {
    const row = coord.getCompaction(sessionId, compactionId)
    if (row === null) return false
    return row.detailId !== null && row.detailId !== undefined
  }
  return coord.hasCompaction(sessionId, compactionId) === true
}

/**
 * Persist a pending capture job for a null-detail outcome without consuming
 * the ledger. The check + write share one short SQLite transaction so a
 * concurrent detail commit either wins before us (we skip and return false,
 * never overwriting the winner's job) or commits after (it overwrites our
 * pending job with `captured` and keeps its detail).
 */
function writePendingJobUnlessClaimed(coord, params) {
  if (coord === null || coord === undefined) return false
  const run = () => {
    if (hasCapturedCompaction(coord, params.sessionId, params.compactionId)) return false
    writeCaptureJob(coord, params)
    return true
  }
  try {
    return typeof coord.transaction === 'function' ? coord.transaction(run) : run()
  } catch {
    return false
  }
}

/**
 * Backfill equivalent: only write a retry-pending job when the ledger still
 * points at the expected old detail (checkpoint or NULL). If a concurrent
 * retry already moved it, leave the winner's job/payload alone.
 */
function writeBackfillPendingJobIfUnchanged(coord, params, { sessionId, compactionId, expectedDetailId }) {
  if (coord === null || coord === undefined) return false
  const run = () => {
    if (typeof coord.getCompaction === 'function') {
      const row = coord.getCompaction(sessionId, compactionId)
      if (row === null || (row.detailId ?? null) !== (expectedDetailId ?? null)) return false
    }
    writeCaptureJob(coord, params)
    return true
  }
  try {
    return typeof coord.transaction === 'function' ? coord.transaction(run) : run()
  } catch {
    return false
  }
}

function isStaleError(error) {
  return error !== null && error !== undefined && (error.code === 'stale-revision' || error.name === 'StaleRevisionError')
}

function isDuplicateCompactionError(error) {
  return error !== null && error !== undefined && (error.code === 'duplicate-compaction' || error.name === 'DuplicateCompactionError')
}

/**
 * Commit L1 details with a small CAS retry: the model call takes seconds and
 * another writer (remember/dream) may advance the revision meanwhile. Each
 * attempt rebuilds the records from the current revision so `createdRevision`
 * and baseRevision stay exact.
 *
 * `claim` makes the capture ledger claim authoritative inside the generation
 * commit transaction:
 *   - `{kind:'capture', sessionId, compactionId, summarySeq}` inserts
 *     `(sessionId, compactionId, detailId)` with ON CONFLICT DO NOTHING; a
 *     duplicate throws DuplicateCompactionError inside the commit, which rolls
 *     the commit back and is reported as `duplicate:true` (no revision, no
 *     staging, no ledger overwrite).
 *   - `{kind:'backfill', ...expectedDetailId}` swaps ledger.detailId from the
 *     old checkpoint to the newly appended primary with a NULL-safe CAS; a
 *     losing concurrent retry likewise returns `duplicate:true`.
 *
 * `hasCapturedCompaction` (ledger row with a non-NULL detailId) is rechecked
 * at the top of every retry attempt, so a stale loser of a concurrent capture
 * becomes a duplicate instead of a fallback checkpoint, while legacy
 * null-detail rows remain retryable.
 */
async function commitDetailsWithRetry(repo, buildFn, { nowMs, reason, extra, attempts = MAX_QUOTE_MATCH_ATTEMPTS, claim = null }) {
  let lastError = null
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (claim !== null && claim.kind !== 'backfill'
      && hasCapturedCompaction(repo.coordination, claim.sessionId, claim.compactionId)) {
      return { committed: false, duplicate: true, revision: (await repo.readCurrent()).revision, built: null }
    }
    const current = await repo.readCurrent()
    const revision = current.revision + 1
    const built = await buildFn(current.store ?? {}, revision)
    if (!Array.isArray(built.details) || built.details.length === 0) {
      return { committed: false, revision: current.revision, built }
    }
    try {
      const result = await repo.commit((draft) => {
        for (const detail of built.details) draft.details.push(detail)
      }, {
        baseRevision: current.revision,
        reason,
        createdBy: 'capture',
        now: nowMs,
        extra,
        ...(claim === null ? {} : {
          coordinationWrite: (coord) => {
            if (claim.kind === 'backfill') {
              const moved = coord.updateCompactionDetail(claim.sessionId, claim.compactionId, built.details[0].id, {
                expectedDetailId: claim.expectedDetailId === undefined ? null : claim.expectedDetailId,
                summarySeq: claim.summarySeq,
                capturedAt: nowMs,
              })
              if (!moved) {
                throw new DuplicateCompactionError(claim.sessionId, claim.compactionId, {
                  expectedDetailId: claim.expectedDetailId ?? null,
                  reason: 'ledger detailId changed during backfill retry',
                })
              }
              return
            }
            const inserted = coord.claimCompaction(claim.sessionId, claim.compactionId, built.details[0].id, {
              summarySeq: claim.summarySeq,
              capturedAt: nowMs,
            })
            if (!inserted) {
              // A legacy NULL-detail ledger row is not a finished capture: take
              // it over with a CAS only while it still has no detail. A real
              // winner (detailId non-NULL) makes this a duplicate.
              if (typeof coord.updateCompactionDetail === 'function') {
                const migrated = coord.updateCompactionDetail(claim.sessionId, claim.compactionId, built.details[0].id, {
                  expectedDetailId: null,
                  summarySeq: claim.summarySeq,
                  capturedAt: nowMs,
                })
                if (migrated) return
              }
              throw new DuplicateCompactionError(claim.sessionId, claim.compactionId)
            }
          },
        }),
      })
      return { committed: true, revision: result.revision ?? revision, built, commitResult: result }
    } catch (error) {
      if (isDuplicateCompactionError(error)) {
        return { committed: false, duplicate: true, revision: (await repo.readCurrent()).revision, built: null }
      }
      if (isStaleError(error) && attempt < attempts - 1) {
        lastError = error
        continue
      }
      throw error
    }
  }
  throw lastError ?? new Error('capture commit retry exhausted')
}

// ---------------------------------------------------------------------------
// 6. model call helpers
// ---------------------------------------------------------------------------

function parseCapturePayload(rawText) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return { ok: false, error: 'capture model returned empty output' }
  }
  let text = rawText.trim()
  // Tolerate a fenced JSON block even though the prompt forbids fences.
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence !== null && fence[1].trim().length > 0) text = fence[1].trim()
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try { parsed = JSON.parse(text.slice(start, end + 1)) } catch { parsed = null }
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'capture model output is not a JSON object' }
  }
  if (parsed.schema !== CAPTURE_SCHEMA) {
    return { ok: false, error: `capture model output schema must be ${CAPTURE_SCHEMA}` }
  }
  if (!Array.isArray(parsed.candidates)) {
    return { ok: false, error: 'capture model output is missing the candidates array' }
  }
  return { ok: true, candidates: parsed.candidates }
}

function withTimeout(promise, timeoutMs, message) {
  if (!(Number(timeoutMs) > 0) || !Number.isFinite(Number(timeoutMs))) return Promise.resolve(promise)
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), Number(timeoutMs))
    if (timer !== null && typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}

function nonNegInt(value, fallback) {
  const number = Number(value)
  if (Number.isFinite(number) && number >= 0) return Math.round(number)
  return Math.max(0, Math.round(Number(fallback) || 0))
}

function normalizeUsage(completion, fallbackInput, fallbackOutput) {
  const usage = completion !== null && completion !== undefined && typeof completion === 'object' && completion.usage !== null && typeof completion.usage === 'object'
    ? completion.usage
    : {}
  const inputTokens = nonNegInt(usage.inputTokens ?? usage.promptTokens, fallbackInput)
  const outputTokens = nonNegInt(usage.outputTokens ?? usage.completionTokens, fallbackOutput)
  let cacheTokens = 0
  if (usage.cacheTokens !== undefined) cacheTokens = nonNegInt(usage.cacheTokens, 0)
  else cacheTokens = nonNegInt(usage.cacheReadTokens, 0) + nonNegInt(usage.cacheWriteTokens, 0)
  return { inputTokens, outputTokens, cacheTokens }
}

// ===========================================================================
// 7. captureCompaction
// ===========================================================================

/**
 * Capture one successful compaction as L1 details (or a checkpoint fallback).
 *
 * Never throws to the caller: all errors are converted to
 * `{ok:false, status:'error', error}`.
 *
 * @param {{repo:object, config?:object, client?:object|null, compaction:object,
 *   shadowedMessages?:Array, notes?:string[], now?:number|Function,
 *   timeoutMs?:number, sessionId?:string|null,
 *   backfill?:{expectedDetailId:string|null, jobId?:string, attempt?:number}}} input
 *   `backfill` is the C2 retry mode: the ledger row already exists with a
 *   checkpoint detail, so the extraction is re-run and the new primary L1 is
 *   APPENDED in a new revision (the old checkpoint is never mutated), linked
 *   with `corrects:[oldDetailId]` + `source.replacesDetailId`, while the same
 *   commit swaps ledger.detailId with a CAS. On any extraction failure no new
 *   checkpoint is written and the old ledger row is left untouched.
 * @returns {Promise<{ok:boolean, status:'captured'|'checkpoint'|'duplicate'|'failed-compaction'|'no-summary'|'error'|'retry-pending',
 *   detailIds:string[], revision?:number, error?:string, model?:string|null,
 *   fallbackReason?:string, jobId?:string|null, suppressedCount?:number}>}
 */
export async function captureCompaction(input = {}) {
  const opts = input !== null && typeof input === 'object' ? input : {}
  const nowMs = toMillis(opts.now)
  const repo = opts.repo ?? null
  const backfill = opts.backfill !== null && opts.backfill !== undefined && typeof opts.backfill === 'object' ? opts.backfill : null
  const backfillId = backfill !== null && typeof backfill.expectedDetailId === 'string' && backfill.expectedDetailId.length > 0
    ? backfill.expectedDetailId
    : null
  let cfg = null

  try {
    if (repo === null || typeof repo !== 'object' || typeof repo.commit !== 'function' || typeof repo.readCurrent !== 'function') {
      return { ok: false, status: 'error', detailIds: [], error: 'captureCompaction requires a repository' }
    }
    const coord = repo.coordination
    if (coord === null || coord === undefined || typeof coord.hasCompaction !== 'function' || typeof coord.claimCompaction !== 'function') {
      return { ok: false, status: 'error', detailIds: [], error: 'captureCompaction requires repository.coordination' }
    }
    cfg = ensureConfig(opts.config ?? repo.config ?? {})

    const comp = normalizeCompaction(opts.compaction, opts.sessionId ?? null)
    const { compactionId, sessionId } = comp
    if (compactionId.length === 0) {
      return { ok: false, status: 'error', detailIds: [], error: 'compaction.compactionId is required' }
    }
    if (sessionId === null) {
      return { ok: false, status: 'error', detailIds: [], error: 'compaction.sessionId is required' }
    }
    const jobId = jobIdFor(sessionId, compactionId)
    const baseCtx = { sessionId, compactionId, jobId }
    const current0 = await repo.readCurrent()

    // --- failed compaction: write nothing at all ---
    if (comp.endedOk !== true || comp.error !== null) {
      return {
        ok: true,
        status: 'failed-compaction',
        detailIds: [],
        revision: current0.revision,
        compactionId,
        error: comp.error ?? 'compaction end reported an error',
      }
    }

    // --- idempotency: one capture per (sessionId, compactionId) ---
    // The optimistic pre-check avoids a model call for sequential duplicates;
    // the authoritative check is the atomic claim inside the commit tx below.
    if (backfill === null) {
      if (hasCapturedCompaction(coord, sessionId, compactionId)) {
        return { ok: true, status: 'duplicate', detailIds: [], revision: current0.revision, compactionId, jobId }
      }
    } else {
      if (typeof coord.getCompaction !== 'function' || typeof coord.updateCompactionDetail !== 'function') {
        return { ok: false, status: 'error', detailIds: [], revision: current0.revision, compactionId, error: 'backfill requires repository.coordination ledger helpers' }
      }
      const ledgerRow = coord.getCompaction(sessionId, compactionId)
      if (ledgerRow === null) {
        return { ok: false, status: 'error', detailIds: [], revision: current0.revision, compactionId, error: 'backfill target has no capture ledger row' }
      }
      const expected = backfill.expectedDetailId === undefined ? null : backfill.expectedDetailId
      if ((ledgerRow.detailId ?? null) !== (expected ?? null)) {
        // Another retry already moved the ledger to the new primary (or the
        // target is no longer the checkpoint this retry started from).
        return { ok: true, status: 'duplicate', detailIds: [], revision: current0.revision, compactionId, jobId, alreadyBackfilled: true }
      }
    }

    // --- summary is the minimal input; scrub <private> before anything else ---
    const summaryRaw = typeof comp.summary === 'string' ? comp.summary : ''
    const summaryText = stripPrivateSpans(summaryRaw).text
    if (summaryText.length === 0) {
      const reason = summaryRaw.trim().length > 0 ? 'summary-empty-after-private-scrub' : 'no-summary'
      if (backfill !== null) {
        return {
          ok: false, status: 'retry-pending', detailIds: [], revision: current0.revision, compactionId,
          error: reason, fallbackReason: reason, jobId,
        }
      }
      if (summaryRaw.trim().length > 0) {
        // No L1 detail → never consume the ledger. Leave a retryable pending
        // job so catch-up / C2 backfill can recover when the summary or config
        // becomes usable, and so a valid in-flight primary can still win.
        const written = writePendingJobUnlessClaimed(coord, {
          ...baseCtx, status: 'capture_pending', nowMs, baseRevision: current0.revision, payload: {
            reason,
            summarySeq: comp.summarySeq,
            summaryModel: comp.summaryModel,
            audit: auditFingerprint(summaryRaw),
          },
        })
        if (!written) {
          return { ok: true, status: 'duplicate', detailIds: [], revision: (await repo.readCurrent()).revision, compactionId, jobId }
        }
      }
      return {
        ok: false,
        status: 'no-summary',
        detailIds: [],
        revision: current0.revision,
        compactionId,
        error: reason,
        jobId,
      }
    }

    // --- shadowed material: only messages belonging to this compaction ---
    const incoming = Array.isArray(opts.shadowedMessages) && opts.shadowedMessages.length > 0
      ? opts.shadowedMessages
      : (Array.isArray(opts.compaction?.shadowedMessages) ? opts.compaction.shadowedMessages : [])
    const compSeqs = new Set(comp.shadowedSeqs)
    const messages = []
    const seenSeq = new Set()
    for (const raw of incoming) {
      const message = normalizeIncomingMessage(sessionId, raw)
      if (message === null) continue
      if (Number.isInteger(message.seq)) {
        if (compSeqs.size > 0 && !compSeqs.has(message.seq)) continue
        if (seenSeq.has(message.seq)) continue
        seenSeq.add(message.seq)
      }
      const cleaned = stripPrivateSpans(message.text ?? '').text
      if (cleaned.trim().length === 0) continue
      messages.push({ ...message, text: cleaned })
    }
    if (messages.length > 1 && messages.every((message) => Number.isInteger(message.seq))) {
      messages.sort((a, b) => a.seq - b.seq)
    }

    // --- capture limits: drop WHOLE shadowed messages / notes beyond budget ---
    const maxMessages = Math.max(1, Number(cfg.capture?.maxShadowedMessages) || 80)
    const maxChars = Math.max(1, Number(cfg.capture?.maxInputChars) || 160000)
    const noteList = normalizeNotesForCapture(opts.notes)
    let budgetLeft = maxChars - summaryText.length

    let selectedNotes = []
    const droppedNotes = []
    noteList.forEach((note, index) => {
      if (note.length <= budgetLeft) {
        selectedNotes.push(note)
        budgetLeft -= note.length
      } else {
        droppedNotes.push(index)
      }
    })

    let selectedMessages = []
    const droppedSeqs = []
    for (const message of messages) {
      if (selectedMessages.length >= maxMessages) {
        droppedSeqs.push(message.seq)
        continue
      }
      if (message.text.length > budgetLeft) {
        droppedSeqs.push(message.seq)
        continue
      }
      selectedMessages.push(message)
      budgetLeft -= message.text.length
    }

    let truncationInfo = {
      shadowedMessages: messages.length,
      includedShadowedMessages: selectedMessages.length,
      droppedShadowedMessages: messages.length - selectedMessages.length,
      droppedShadowedSeqs: droppedSeqs.slice(0, 100),
      notes: noteList.length,
      includedNotes: selectedNotes.length,
      droppedNotes: droppedNotes.length,
      truncated: droppedSeqs.length > 0 || droppedNotes.length > 0,
      maxShadowedMessages: maxMessages,
      maxInputChars: maxChars,
      summaryChars: summaryText.length,
    }

    let prompt = null
    let promptBody = ''
    let promptText = ''
    let estimatedInputTokens = 0
    const buildAttemptPrompt = () => {
      prompt = buildCapturePrompt({
        sessionId,
        compaction: { ...comp, summary: summaryText },
        shadowedMessages: selectedMessages,
        notes: selectedNotes,
        config: cfg,
      })
      promptBody = prompt?.messages?.[0]?.content?.[0]?.text ?? ''
      promptText = `${prompt?.system ?? ''}\n${promptBody}`
      estimatedInputTokens = estimateTokensCjkAware(promptText)
    }
    buildAttemptPrompt()

    const model = captureModelOf(cfg)

    // Scrubbed extraction inputs persisted with a pending capture job so an
    // operator retry/backfill (C2) can re-run extraction after the model/config
    // recovers. Only public (private-stripped) summary/messages/notes are kept;
    // no rawOutput and no <private> spans.
    const buildRetryInputs = () => scrubDeep({
      summary: summaryText,
      summarySeq: comp.summarySeq,
      summaryModel: comp.summaryModel,
      provider: comp.provider,
      summaryTime: comp.summaryTime,
      endSeq: comp.endSeq,
      shadowedSeqs: [...comp.shadowedSeqs],
      shadowedRange: comp.shadowedRange !== null && comp.shadowedRange !== undefined ? { ...comp.shadowedRange } : null,
      shadowedMessages: selectedMessages.map((message) => ({
        seq: message.seq,
        role: message.role,
        text: message.text,
        source: message.source ?? null,
        ...(typeof message.toolCallId === 'string' && message.toolCallId.length > 0 ? { toolCallId: message.toolCallId } : {}),
        ...(message.isError === true ? { isError: true } : {}),
        ...(typeof message.messageId === 'string' && message.messageId.length > 0 ? { messageId: message.messageId } : {}),
        ...(message.time !== undefined && message.time !== null && Number.isFinite(Number(message.time)) ? { time: Number(message.time) } : {}),
      })),
      notes: [...selectedNotes],
    })

    // ---------- fallback: single checkpoint detail from the scrubbed summary ----------
    const writeFallback = async ({ reason, jobStatus = 'capture_pending', error = null, modelUsed = null, extra = {}, usageRecorded = null }) => {
      // C2 retry mode: the old checkpoint is already in the store and the
      // ledger points at it. A failed retry MUST NOT write another checkpoint,
      // overwrite the ledger, or create a revision; the retry wrapper records
      // attempts/error on the existing job and leaves it pending.
      if (backfill !== null) {
        return {
          ok: false,
          status: 'retry-pending',
          detailIds: [],
          revision: (await repo.readCurrent()).revision,
          compactionId,
          model: modelUsed?.model ?? null,
          provider: modelUsed?.provider ?? null,
          fallbackReason: reason,
          jobId,
          ...(extra?.paused_budget === true
            ? { pausedBudget: true, budgetReason: extra.budgetReason ?? null, budget: extra.budget ?? null }
            : {}),
          ...(error !== null && error !== undefined ? { error } : {}),
          ...(usageRecorded !== null ? { usage: usageRecorded } : {}),
        }
      }
      // Another worker may have completed the same compaction while we modeled.
      if (hasCapturedCompaction(coord, sessionId, compactionId)) {
        return { ok: true, status: 'duplicate', detailIds: [], revision: (await repo.readCurrent()).revision, compactionId, jobId }
      }
      const lifecycle = await loadLifecycle()
      const retryInputs = buildRetryInputs()
      let fallback
      try {
        fallback = await commitDetailsWithRetry(repo, (store, revision) => {
          if (summaryIsSuppressed(store, lifecycle, { sessionId, summaryText, shadowedSeqs: comp.shadowedSeqs })) {
            return { details: [], suppressedSummary: true }
          }
          const detail = buildCheckpointDetail({ comp, sessionId, summaryText, cfg, nowMs, revision })
          const errors = validateRecord('detail', detail)
          if (errors.length > 0) {
            return { details: [], detailError: errors.map((item) => item.code).join(',') }
          }
          return { details: [detail], suppressedSummary: false }
        }, {
          nowMs,
          reason: `capture:checkpoint:${compactionId}`,
          extra: { capture: 'compaction', compactionId, sessionId, fallback: reason },
          claim: { kind: 'capture', sessionId, compactionId, summarySeq: comp.summarySeq },
        })
      } catch (commitError) {
        try {
          writeCaptureJob(coord, {
            ...baseCtx, status: 'capture_pending', nowMs, baseRevision: null, error: shortError(commitError),
            payload: { ...truncationInfo, retryInputs, ...extra, reason, fallback: true, model: modelUsed?.model ?? null },
          })
        } catch { /* ignore */ }
        return { ok: false, status: 'error', detailIds: [], revision: (await repo.readCurrent()).revision, compactionId, error: shortError(commitError), fallbackReason: reason }
      }

      if (fallback.duplicate === true) {
        return { ok: true, status: 'duplicate', detailIds: [], revision: fallback.revision ?? (await repo.readCurrent()).revision, compactionId, jobId }
      }

      const built = fallback.built ?? {}
      if (built.detailError !== undefined) {
        try {
          writeCaptureJob(coord, {
            ...baseCtx, status: 'capture_pending', nowMs, baseRevision: fallback.revision, error: `checkpoint detail invalid: ${built.detailError}`,
            payload: { ...truncationInfo, retryInputs, ...extra, reason, fallback: true, model: modelUsed?.model ?? null },
          })
        } catch { /* ignore */ }
        return { ok: false, status: 'error', detailIds: [], revision: fallback.revision, compactionId, error: `checkpoint detail invalid: ${built.detailError}`, fallbackReason: reason }
      }

      const detailIds = Array.isArray(built.details) ? built.details.map((detail) => detail.id) : []

      if (built.suppressedSummary === true) {
        // A suppressed summary has no L1 detail; do NOT consume the ledger.
        // Keep the job pending/retryable (without storing the suppressed text)
        // and let a valid concurrent primary still commit.
        const written = writePendingJobUnlessClaimed(coord, {
          ...baseCtx, status: jobStatus, nowMs, baseRevision: fallback.revision, error,
          payload: {
            ...truncationInfo, ...extra, reason: 'summary-suppressed', fallback: true,
            suppressedSummary: true, summaryAudit: auditFingerprint(summaryText),
            model: modelUsed?.model ?? null, provider: modelUsed?.provider ?? null,
            summarySeq: comp.summarySeq, summaryModel: comp.summaryModel,
            ...(usageRecorded !== null ? { usage: usageRecorded } : {}),
          },
        })
        if (!written) {
          return { ok: true, status: 'duplicate', detailIds: [], revision: (await repo.readCurrent()).revision, compactionId, jobId }
        }
        return {
          ok: true,
          status: 'checkpoint',
          detailIds: [],
          revision: fallback.revision,
          compactionId,
          model: modelUsed?.model ?? null,
          suppressed: true,
          fallbackReason: 'summary-suppressed',
          jobId,
          ...(error !== null && error !== undefined ? { error } : {}),
        }
      }

      // The ledger row was claimed atomically inside the commit above; never
      // upsert it afterwards (a concurrent winner must not be overwritten).
      try {
        writeCaptureJob(coord, {
          ...baseCtx, status: jobStatus, nowMs, baseRevision: fallback.revision, error,
          payload: {
            ...truncationInfo, retryInputs, ...extra, reason, fallback: true, detailIds,
            summarySeq: comp.summarySeq, summaryModel: comp.summaryModel,
            model: modelUsed?.model ?? null, provider: modelUsed?.provider ?? null,
            ...(usageRecorded !== null ? { usage: usageRecorded } : {}),
          },
        })
      } catch { /* ignore */ }

      return {
        ok: true,
        status: 'checkpoint',
        detailIds,
        revision: fallback.revision,
        compactionId,
        model: modelUsed?.model ?? null,
        provider: modelUsed?.provider ?? null,
        fallbackReason: reason,
        jobId,
        ...(extra?.paused_budget === true ? { pausedBudget: true } : {}),
        ...(error !== null && error !== undefined ? { error } : {}),
      }
    }

    // ---------- model availability ----------
    if (cfg.capture?.enabled === false) {
      return await writeFallback({ reason: 'capture-disabled', modelUsed: null })
    }
    if (model === null || model === undefined) {
      return await writeFallback({ reason: 'no-model', modelUsed: null })
    }
    const modelInfo = { provider: model.provider, model: model.model }
    if (opts.client === null || opts.client === undefined || typeof opts.client.complete !== 'function') {
      return await writeFallback({ reason: 'no-client', modelUsed: modelInfo })
    }

    // ---------- budget: daily usage + per-call estimated input ----------
    const budget = cfg.budget ?? {}
    let dailyUsage = { inputTokens: 0, outputTokens: 0, cacheTokens: 0, calls: 0 }
    try {
      if (typeof coord.usageSince === 'function') dailyUsage = coord.usageSince(startOfLocalDay(nowMs))
    } catch { /* unknown usage → treat as zero */ }

    let overBudget = false
    let budgetReason = null
    if (Number(budget.maxDailyInputTokens) > 0 && Number(dailyUsage.inputTokens) >= Number(budget.maxDailyInputTokens)) {
      overBudget = true
      budgetReason = 'budget-daily-input'
    } else if (Number(budget.maxDailyOutputTokens) > 0 && Number(dailyUsage.outputTokens) >= Number(budget.maxDailyOutputTokens)) {
      overBudget = true
      budgetReason = 'budget-daily-output'
    } else if (Number(budget.maxInputTokensPerCall) > 0 && estimatedInputTokens > Number(budget.maxInputTokensPerCall)) {
      overBudget = true
      budgetReason = 'budget-per-call-input'
    }
    let maxOutputTokens = Number(budget.maxOutputTokensPerCall) > 0 ? Math.floor(Number(budget.maxOutputTokensPerCall)) : 8000
    if (Number(budget.maxDailyOutputTokens) > 0) {
      const remainingOutput = Number(budget.maxDailyOutputTokens) - Number(dailyUsage.outputTokens)
      if (remainingOutput <= 0) {
        overBudget = true
        budgetReason = budgetReason ?? 'budget-daily-output'
      } else if (remainingOutput < maxOutputTokens) {
        maxOutputTokens = Math.floor(remainingOutput)
      }
    }
    const budgetInfo = {
      estimatedInputTokens,
      dailyInputTokens: Number(dailyUsage.inputTokens) || 0,
      dailyOutputTokens: Number(dailyUsage.outputTokens) || 0,
      maxDailyInputTokens: Number(budget.maxDailyInputTokens) || 0,
      maxDailyOutputTokens: Number(budget.maxDailyOutputTokens) || 0,
      maxInputTokensPerCall: Number(budget.maxInputTokensPerCall) || 0,
      maxOutputTokensPerCall: Number(budget.maxOutputTokensPerCall) || 0,
    }
    if (overBudget) {
      return await writeFallback({
        reason: 'budget',
        modelUsed: modelInfo,
        extra: { paused_budget: true, budgetReason, budget: budgetInfo },
      })
    }

    // ---------- model call (non-blocking; bounded by a timeout) ----------
    // A reasoning model can hit maxOutputTokensPerCall while still thinking,
    // before any JSON is produced (observed on a 55k-token capture prompt with
    // outputTokens=8000). Retry with fewer shadowed messages/notes; the summary
    // (and the fallback checkpoint) always stays intact. Only retry when the
    // provider reports a max-tokens/output-cap truncation, never on plain
    // malformed JSON (which should stay a visible one-call failure).
    const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
      ? Number(opts.timeoutMs)
      : CAPTURE_MODEL_TIMEOUT_MS
    const MAX_CAPTURE_RETRIES = 2
    let completion = null
    let usedModel = { provider: model.provider, model: model.model }
    let rawText = ''
    let usageRecorded = null
    let parsed = { ok: false, error: 'capture model was not called' }
    for (let attempt = 0; attempt <= MAX_CAPTURE_RETRIES; attempt += 1) {
      try {
        completion = await withTimeout(
          Promise.resolve(opts.client.complete({
            provider: model.provider,
            model: model.model,
            reasoningEffort: model.reasoningEffort ?? undefined,
            system: prompt.system,
            messages: prompt.messages,
            maxTokens: maxOutputTokens,
            sessionId,
            stage: 'capture',
          })),
          timeoutMs,
          `capture model call timed out after ${timeoutMs}ms`,
        )
      } catch (modelError) {
        return await writeFallback({ reason: 'model-error', error: shortError(modelError), modelUsed: usedModel, usageRecorded })
      }

      rawText = typeof completion === 'string'
        ? completion
        : (completion !== null && completion !== undefined && typeof completion.text === 'string' ? completion.text : '')
      const completionProvider = firstNonEmpty(completion?.provider, model.provider)
      const completionModel = firstNonEmpty(completion?.model, model.model)
      usedModel = { provider: completionProvider, model: completionModel }

      // record token usage (best effort; also feeds the daily budget of later captures)
      let attemptUsage = null
      try {
        if (typeof coord.addUsage === 'function') {
          attemptUsage = normalizeUsage(completion, estimatedInputTokens, estimateTokensCjkAware(rawText))
          coord.addUsage({
            at: nowMs,
            stage: 'capture',
            provider: completionProvider,
            model: completionModel,
            inputTokens: attemptUsage.inputTokens,
            outputTokens: attemptUsage.outputTokens,
            cacheTokens: attemptUsage.cacheTokens,
            dreamId: null,
          })
        }
      } catch { /* usage accounting is best effort */ }
      if (attemptUsage !== null) {
        usageRecorded = usageRecorded === null
          ? { ...attemptUsage }
          : {
              inputTokens: usageRecorded.inputTokens + attemptUsage.inputTokens,
              outputTokens: usageRecorded.outputTokens + attemptUsage.outputTokens,
              cacheTokens: usageRecorded.cacheTokens + attemptUsage.cacheTokens,
            }
      }

      // ---------- parse + validate model output ----------
      parsed = parseCapturePayload(rawText)
      if (parsed.ok) break
      const truncated = completion?.finish?.kind === 'max-tokens' ||
        (Number(maxOutputTokens) > 0 && attemptUsage !== null && Number(attemptUsage.outputTokens) >= Number(maxOutputTokens))
      if (truncated && attempt < MAX_CAPTURE_RETRIES && (selectedMessages.length > 1 || selectedNotes.length > 1)) {
        const nextMessages = selectedMessages.length > 1
          ? selectedMessages.slice(0, Math.ceil(selectedMessages.length / 2))
          : selectedMessages
        const nextNotes = selectedNotes.length > 1
          ? selectedNotes.slice(0, Math.ceil(selectedNotes.length / 2))
          : selectedNotes
        const shrunk = nextMessages.length !== selectedMessages.length || nextNotes.length !== selectedNotes.length
        if (shrunk) {
          selectedMessages = nextMessages
          selectedNotes = nextNotes
          const sentSeqs = new Set(selectedMessages.map((message) => message.seq))
          const omittedSeqs = messages.filter((message) => !sentSeqs.has(message.seq)).map((message) => message.seq)
          truncationInfo = {
            ...truncationInfo,
            includedShadowedMessages: selectedMessages.length,
            droppedShadowedMessages: messages.length - selectedMessages.length,
            droppedShadowedSeqs: omittedSeqs.slice(0, 100),
            includedNotes: selectedNotes.length,
            droppedNotes: noteList.length - selectedNotes.length,
            truncated: true,
          }
          // Re-check the daily budget after the first (truncated) call; cap the
          // retry's output by whatever is left today.
          try {
            const usedNow = coord.usageSince(startOfLocalDay(nowMs))
            if (Number(budget.maxDailyInputTokens) > 0 && Number(usedNow.inputTokens) >= Number(budget.maxDailyInputTokens)) {
              return await writeFallback({
                reason: 'budget', modelUsed: usedModel, usageRecorded,
                extra: { paused_budget: true, budgetReason: 'budget-daily-input', budget: budgetInfo },
              })
            }
            if (Number(budget.maxDailyOutputTokens) > 0) {
              const remaining = Number(budget.maxDailyOutputTokens) - Number(usedNow.outputTokens)
              if (remaining <= 0) {
                return await writeFallback({
                  reason: 'budget', modelUsed: usedModel, usageRecorded,
                  extra: { paused_budget: true, budgetReason: 'budget-daily-output', budget: budgetInfo },
                })
              }
              if (remaining < maxOutputTokens) maxOutputTokens = Math.floor(remaining)
            }
          } catch { /* retry with the existing cap if usage is unavailable */ }
          buildAttemptPrompt()
          continue
        }
      }
      return await writeFallback({
        reason: 'invalid-model-output',
        error: `${parsed.error}${truncated ? ' (output truncated at maxOutputTokensPerCall)' : ''}`,
        modelUsed: usedModel,
        usageRecorded,
      })
    }
    if (!parsed.ok) {
      return await writeFallback({
        reason: 'invalid-model-output',
        error: parsed.error,
        modelUsed: usedModel,
        usageRecorded,
      })
    }
    const rawCandidates = parsed.candidates
    if (rawCandidates.length === 0) {
      // With no shadowed material (unresolved events, or all messages dropped by
      // the capture limits) the model only saw the summary and no candidate can
      // be verified; preserve the summary as a checkpoint instead of losing it.
      if (selectedMessages.length === 0) {
        return await writeFallback({
          reason: 'no-shadowed-material',
          error: 'no shadowed messages were available for quote verification',
          modelUsed: usedModel,
          usageRecorded,
        })
      }
      // A valid "nothing durable" answer has NO L1 detail: never consume the
      // ledger here. An empty result must not beat an in-flight primary; keep
      // the job pending with its scrubbed retry inputs so catch-up/C2 can
      // recover if the model later returns candidates.
      const current = await repo.readCurrent()
      const noCandidatesPayload = {
        ...truncationInfo, retryInputs: buildRetryInputs(), candidateCount: 0, detailIds: [],
        reason: 'no-candidates', fallback: backfill !== null,
        ...(backfill !== null ? { backfill: true, previousDetailIds: backfillId === null ? [] : [backfillId] } : {}),
        summarySeq: comp.summarySeq, summaryModel: comp.summaryModel,
        model: usedModel.model, provider: usedModel.provider,
        ...(usageRecorded !== null ? { usage: usageRecorded } : {}), budget: budgetInfo,
      }
      if (backfill !== null) {
        const written = writeBackfillPendingJobIfUnchanged(coord, {
          ...baseCtx, status: 'capture_pending', nowMs, baseRevision: current.revision, payload: noCandidatesPayload,
        }, { sessionId, compactionId, expectedDetailId: backfillId })
        if (!written) {
          return { ok: true, status: 'duplicate', detailIds: [], revision: (await repo.readCurrent()).revision, compactionId, jobId, alreadyBackfilled: true }
        }
        return {
          ok: false,
          status: 'retry-pending',
          detailIds: [],
          revision: current.revision,
          compactionId,
          fallbackReason: 'no-candidates',
          error: 'no-candidates',
          model: usedModel.model,
          provider: usedModel.provider,
          jobId,
        }
      }
      const written = writePendingJobUnlessClaimed(coord, {
        ...baseCtx, status: 'capture_pending', nowMs, baseRevision: current.revision, payload: noCandidatesPayload,
      })
      if (!written) {
        return { ok: true, status: 'duplicate', detailIds: [], revision: (await repo.readCurrent()).revision, compactionId, jobId }
      }
      return {
        ok: true,
        status: 'captured',
        detailIds: [],
        revision: current.revision,
        compactionId,
        model: usedModel.model,
        provider: usedModel.provider,
        jobId,
      }
    }

    const candidates = []
    for (let index = 0; index < rawCandidates.length; index += 1) {
      const candidate = normalizeCandidate(rawCandidates[index], index)
      if (candidate !== null) candidates.push(candidate)
    }
    if (candidates.length === 0) {
      return await writeFallback({
        reason: 'invalid-candidates',
        error: 'model returned candidates but none had valid content',
        modelUsed: usedModel,
        usageRecorded,
      })
    }

    // ---------- deterministic verification, suppression and L1 build ----------
    const lifecycle = await loadLifecycle()

    let committed
    try {
      committed = await commitDetailsWithRetry(repo, (store, revision) => {
        const details = []
        const dropped = []
        const suppressedAudit = []
        const downgraded = []
        let suppressedCount = 0
        const seenContent = new Set()
        for (const candidate of candidates) {
          const match = findQuoteMatch(candidate, messages)
          if (!match.ok) {
            dropped.push({ tmpId: candidate.tmpId, reason: match.reason })
            continue
          }
          const matched = match.message
          if (isCandidateSuppressed(store, lifecycle, candidate, matched, sessionId)) {
            suppressedCount += 1
            // Hash-only audit: never store the suppressed text.
            suppressedAudit.push({ tmpId: candidate.tmpId, reason: 'suppressed', audit: auditFingerprint(candidate.content) })
            continue
          }
          // P3: apply the per-record content bound before the verbatim
          // grounding check, so an over-long verbatim candidate is truncated
          // to a grounded prefix instead of being dropped as invalid.
          const maxContent = Math.min(MAX_DETAIL_CONTENT_CHARS, Math.max(100, Number(cfg?.validation?.maxRecordChars) || 8000))
          const boundedCandidate = candidate.content.length > maxContent
            ? { ...candidate, content: verbatimPrefix(candidate.content, maxContent) }
            : candidate
          const contentHash = hashNormalizedText(boundedCandidate.content)
          if (seenContent.has(contentHash)) {
            dropped.push({ tmpId: candidate.tmpId, reason: 'duplicate-content' })
            continue
          }
          seenContent.add(contentHash)

          const eligibility = primaryEligibility(matched)
          let primary = eligibility.primary
          let actor = eligibility.actor
          if (primary) {
            const grounding = assessCandidateGrounding(boundedCandidate, matched)
            if (!grounding.ok) {
              // Not verbatim-grounded: store as non-evidence checkpoint and
              // record why, never primary.
              primary = false
              actor = 'agent'
              downgraded.push({ tmpId: candidate.tmpId, reason: grounding.reason })
            }
          }
          let detail
          try {
            detail = buildCandidateDetail({
              candidate: boundedCandidate,
              matched,
              primary,
              actor,
              comp,
              sessionId,
              cfg,
              nowMs,
              revision,
              backfillId,
            })
          } catch {
            dropped.push({ tmpId: candidate.tmpId, reason: 'build-failed' })
            continue
          }
          const errors = validateRecord('detail', detail)
          if (errors.length > 0) {
            dropped.push({ tmpId: candidate.tmpId, reason: `invalid:${errors.map((item) => item.code).slice(0, 4).join(',')}` })
            continue
          }
          details.push(detail)
        }
        return { details, dropped, downgraded, suppressedAudit, suppressedCount }
      }, {
        nowMs,
        reason: `capture:compaction:${compactionId}`,
        extra: { capture: 'compaction', compactionId, sessionId },
        claim: backfill === null
          ? { kind: 'capture', sessionId, compactionId, summarySeq: comp.summarySeq }
          : { kind: 'backfill', sessionId, compactionId, summarySeq: comp.summarySeq, expectedDetailId: backfillId },
      })
    } catch (commitError) {
      if (backfill === null) {
        try {
          writeCaptureJob(coord, {
            ...baseCtx, status: 'capture_pending', nowMs, baseRevision: null, error: shortError(commitError),
            payload: {
              ...truncationInfo, retryInputs: buildRetryInputs(), candidateCount: rawCandidates.length, fallback: false, reason: 'commit-error',
              model: usedModel.model, provider: usedModel.provider,
            },
          })
        } catch { /* ignore */ }
      }
      return {
        ok: false,
        status: 'error',
        detailIds: [],
        revision: (await repo.readCurrent()).revision,
        compactionId,
        error: shortError(commitError),
        jobId,
      }
    }

    if (committed.duplicate === true) {
      return {
        ok: true,
        status: 'duplicate',
        detailIds: [],
        revision: committed.revision ?? (await repo.readCurrent()).revision,
        compactionId,
        jobId,
      }
    }

    const built = committed.built ?? { details: [], dropped: [], downgraded: [], suppressedAudit: [], suppressedCount: 0 }
    const dropped = Array.isArray(built.dropped) ? built.dropped : []
    const downgraded = Array.isArray(built.downgraded) ? built.downgraded : []
    const suppressedAudit = Array.isArray(built.suppressedAudit) ? built.suppressedAudit : []
    const suppressedCount = Number(built.suppressedCount) || 0

    if (!committed.committed || !Array.isArray(built.details) || built.details.length === 0) {
      // Suppressed candidates must NEVER be reintroduced through the summary fallback.
      if (suppressedCount > 0) {
        const current = await repo.readCurrent()
        // No L1 detail (all candidates suppressed) → do NOT consume the ledger;
        // keep a retryable pending job (with scrubbed retry inputs) so a later
        // retry can recover if the suppression is lifted, and a valid primary
        // racing this capture is not blocked.
        const allSuppressedPayload = {
          ...truncationInfo, retryInputs: buildRetryInputs(), candidateCount: rawCandidates.length, detailIds: [],
          fallback: backfill !== null,
          reason: 'all-candidates-suppressed', suppressedCandidates: suppressedCount,
          suppressionAudit: suppressedAudit.slice(0, 20), droppedCandidates: dropped.slice(0, 20),
          summarySeq: comp.summarySeq, summaryModel: comp.summaryModel,
          model: usedModel.model, provider: usedModel.provider,
          ...(backfill !== null ? { backfill: true, previousDetailIds: backfillId === null ? [] : [backfillId] } : {}),
          ...(usageRecorded !== null ? { usage: usageRecorded } : {}), budget: budgetInfo,
        }
        if (backfill !== null) {
          const written = writeBackfillPendingJobIfUnchanged(coord, {
            ...baseCtx, status: 'capture_pending', nowMs, baseRevision: current.revision, payload: allSuppressedPayload,
          }, { sessionId, compactionId, expectedDetailId: backfillId })
          if (!written) {
            return { ok: true, status: 'duplicate', detailIds: [], revision: (await repo.readCurrent()).revision, compactionId, jobId, alreadyBackfilled: true }
          }
          return {
            ok: false,
            status: 'retry-pending',
            detailIds: [],
            revision: current.revision,
            compactionId,
            fallbackReason: 'all-candidates-suppressed',
            error: 'all-candidates-suppressed',
            model: usedModel.model,
            provider: usedModel.provider,
            suppressedCount,
            jobId,
          }
        }
        const written = writePendingJobUnlessClaimed(coord, {
          ...baseCtx, status: 'capture_pending', nowMs, baseRevision: current.revision, payload: allSuppressedPayload,
        })
        if (!written) {
          return { ok: true, status: 'duplicate', detailIds: [], revision: (await repo.readCurrent()).revision, compactionId, jobId }
        }
        return {
          ok: true,
          status: 'captured',
          detailIds: [],
          revision: current.revision,
          compactionId,
          model: usedModel.model,
          provider: usedModel.provider,
          suppressedCount,
          jobId,
        }
      }
      // Candidates existed but none passed verification → preserve the summary as checkpoint.
      return await writeFallback({
        reason: 'no-verified-candidates',
        error: 'model candidates did not pass deterministic quote/messageSeq verification',
        modelUsed: usedModel,
        usageRecorded,
        extra: {
          candidateCount: rawCandidates.length,
          droppedCandidates: dropped.slice(0, 20),
          suppressedCandidates: suppressedCount,
        },
      })
    }

    const details = built.details
    const detailIds = details.map((detail) => detail.id)
    const revision = committed.revision
    writeCaptureJob(coord, {
      ...baseCtx, status: 'captured', nowMs, baseRevision: revision, payload: {
        ...truncationInfo, candidateCount: rawCandidates.length, detailIds,
        droppedCandidates: dropped.slice(0, 20),
        downgradedCandidates: downgraded.slice(0, 20),
        suppressedCandidates: suppressedCount,
        suppressionAudit: suppressedAudit.slice(0, 20),
        fallback: false,
        reason: suppressedCount > 0 ? 'captured-with-suppression' : (downgraded.length > 0 ? 'captured-with-downgrades' : 'captured'),
        summarySeq: comp.summarySeq, summaryModel: comp.summaryModel,
        model: usedModel.model, provider: usedModel.provider,
        ...(backfill !== null ? { backfill: true, previousDetailIds: backfillId === null ? [] : [backfillId] } : {}),
        ...(usageRecorded !== null ? { usage: usageRecorded } : {}), budget: budgetInfo,
      },
    })
    return {
      ok: true,
      status: 'captured',
      detailIds,
      revision,
      compactionId,
      model: usedModel.model,
      provider: usedModel.provider,
      jobId,
      suppressedCount,
      downgradedCount: downgraded.length,
      downgradedCandidates: downgraded.slice(0, 20),
      droppedCandidates: dropped.slice(0, 20),
    }
  } catch (error) {
    // Never throw to the caller: live compaction must not be blocked by capture.
    const message = shortError(error)
    if (backfill === null) {
      try {
        if (cfg !== null && repo !== null && repo.coordination !== undefined && opts.compaction !== undefined) {
          const comp = normalizeCompaction(opts.compaction, opts.sessionId ?? null)
          if (comp.compactionId.length > 0 && comp.sessionId !== null) {
            writeCaptureJob(repo.coordination, {
              jobId: jobIdFor(comp.sessionId, comp.compactionId),
              sessionId: comp.sessionId,
              compactionId: comp.compactionId,
              status: 'capture_pending',
              nowMs,
              baseRevision: null,
              error: message,
              payload: { reason: 'error', fallback: false },
            })
          }
        }
      } catch { /* ignore */ }
    }
    return { ok: false, status: 'error', detailIds: [], error: message, jobId: null }
  }
}

// ===========================================================================
// 7b. capture_pending retry / operator backfill (C2)
// ===========================================================================

const RETRYABLE_JOB_STATUSES = ['capture_pending', 'retry_pending', 'failed']
const PENDING_JOB_STATUSES = ['capture_pending', 'retry_pending']

function captureRetryBackoffMs(attempt) {
  const base = 60 * 1000
  return Math.min(24 * 60 * 60 * 1000, base * Math.pow(2, Math.max(0, Number(attempt) - 1)))
}

function normalizeRetryBudget(rawBudget) {
  let maxCalls = Infinity
  let maxTokens = Infinity
  if (typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget >= 0) {
    maxCalls = Math.floor(rawBudget)
  } else if (rawBudget !== null && rawBudget !== undefined && typeof rawBudget === 'object') {
    for (const key of ['maxCalls', 'maxJobs', 'maxAttempts', 'calls', 'jobs']) {
      if (Number.isFinite(Number(rawBudget[key])) && Number(rawBudget[key]) >= 0) {
        maxCalls = Math.floor(Number(rawBudget[key]))
        break
      }
    }
    for (const key of ['maxTokens', 'maxInputTokens', 'maxEstimatedInputTokens', 'tokens', 'inputTokens']) {
      if (Number.isFinite(Number(rawBudget[key])) && Number(rawBudget[key]) >= 0) {
        maxTokens = Math.floor(Number(rawBudget[key]))
        break
      }
    }
  }
  return { maxCalls, maxTokens }
}

function extractStoredRetryInputs(job) {
  const payload = job !== null && job !== undefined && typeof job.payload === 'object' && job.payload !== null ? job.payload : null
  if (payload === null) return null
  for (const raw of [payload.retryInputs, payload.captureInputs, payload.retry, payload.inputs, payload.extractionInputs, payload.retryInput]) {
    if (raw !== null && raw !== undefined && typeof raw === 'object'
      && (typeof raw.summary === 'string' || Array.isArray(raw.shadowedMessages) || Array.isArray(raw.messages))) {
      if (!Array.isArray(raw.shadowedMessages) && Array.isArray(raw.messages)) return { ...raw, shadowedMessages: raw.messages }
      return raw
    }
  }
  if (typeof payload.summary === 'string' || Array.isArray(payload.shadowedMessages) || Array.isArray(payload.messages)) {
    return {
      summary: payload.summary,
      shadowedMessages: Array.isArray(payload.shadowedMessages) ? payload.shadowedMessages : payload.messages,
      notes: payload.notes,
      summarySeq: payload.summarySeq,
      summaryModel: payload.summaryModel,
      provider: payload.provider,
      shadowedSeqs: payload.shadowedSeqs,
    }
  }
  return null
}

function storeRetryInputs(inputs) {
  if (inputs === null || inputs === undefined || typeof inputs !== 'object') return null
  const c = inputs.compaction !== null && typeof inputs.compaction === 'object' ? inputs.compaction : {}
  const summary = stripPrivateSpans(typeof c.summary === 'string' ? c.summary : '').text
  const messages = []
  for (const raw of Array.isArray(inputs.shadowedMessages) ? inputs.shadowedMessages : []) {
    if (raw === null || raw === undefined || typeof raw !== 'object') continue
    const text = stripPrivateSpans(typeof raw.text === 'string' ? raw.text : '').text
    if (text.trim().length === 0) continue
    const message = {
      seq: toIntOrNull(raw.seq),
      role: typeof raw.role === 'string' ? raw.role : 'unknown',
      text,
      source: raw.source !== null && typeof raw.source === 'object' ? scrubDeep(raw.source) : null,
    }
    if (typeof raw.toolCallId === 'string' && raw.toolCallId.length > 0) message.toolCallId = raw.toolCallId
    if (typeof raw.messageId === 'string' && raw.messageId.length > 0) message.messageId = raw.messageId
    if (raw.isError === true) message.isError = true
    if (raw.time !== null && raw.time !== undefined && Number.isFinite(Number(raw.time))) message.time = Number(raw.time)
    messages.push(message)
  }
  const seqs = normalizeShadowedSeqs(c.shadowedSeqs)
  return scrubDeep({
    summary,
    summarySeq: toIntOrNull(c.summarySeq) ?? 0,
    summaryModel: firstNonEmpty(c.summaryModel, 'unknown'),
    provider: firstNonEmpty(c.provider, ''),
    summaryTime: toIntOrNull(c.summaryTime),
    endSeq: toIntOrNull(c.endSeq),
    shadowedSeqs: seqs.length > 0 ? seqs : normalizeShadowedSeqs(messages.map((message) => message.seq)),
    shadowedRange: c.shadowedRange !== null && c.shadowedRange !== undefined && typeof c.shadowedRange === 'object' ? { ...c.shadowedRange } : null,
    shadowedMessages: messages,
    notes: (Array.isArray(inputs.notes) ? inputs.notes : [])
      .map((note) => scrubText(typeof note === 'string' ? note : (note?.text ?? note?.content ?? note?.note ?? '')).trim())
      .filter((note) => note.length > 0),
  })
}

async function loadSessionEventsForRetry(sessionId, opts) {
  try {
    if (typeof opts.loadSessionEvents === 'function') {
      const loaded = eventsFromSnapshot(await opts.loadSessionEvents(sessionId))
      if (loaded.length > 0) return loaded
    }
    const query = opts.sessionQuery
    if (query !== null && query !== undefined && typeof query === 'object' && typeof query.readSession === 'function') {
      const loaded = eventsFromSnapshot(await query.readSession(sessionId))
      if (loaded.length > 0) return loaded
    }
    const persistence = opts.sessionPersistence
    if (persistence !== null && persistence !== undefined && typeof persistence === 'object' && typeof persistence.open === 'function') {
      let handle = null
      try {
        handle = await persistence.open(sessionId, 'read')
        let result = handle
        if (handle !== null && handle !== undefined && typeof handle.read === 'function') result = await handle.read()
        const loaded = eventsFromSnapshot(result)
        if (loaded.length > 0) return loaded
      } finally {
        if (handle !== null && handle !== undefined) {
          try {
            if (typeof handle.close === 'function') await handle.close()
            else if (typeof handle[Symbol.asyncDispose] === 'function') await handle[Symbol.asyncDispose]()
          } catch { /* ignore */ }
        }
      }
    }
  } catch { /* session log fallback is best effort */ }
  return null
}

function baseCompactionFromPayload({ sessionId, compactionId, payload, stored }) {
  const source = stored !== null && stored !== undefined && typeof stored === 'object' ? stored : {}
  const body = payload !== null && payload !== undefined && typeof payload === 'object' ? payload : {}
  return {
    compactionId,
    sessionId,
    summary: typeof source.summary === 'string' ? source.summary : captureSummaryText(source),
    summarySeq: toIntOrNull(source.summarySeq) ?? toIntOrNull(body.summarySeq) ?? 0,
    shadowedSeqs: normalizeShadowedSeqs(source.shadowedSeqs ?? body.shadowedSeqs ?? []),
    shadowedRange: normalizeShadowedRange(source.shadowedRange ?? body.shadowedRange),
    summaryModel: firstNonEmpty(source.summaryModel, body.summaryModel, 'unknown'),
    provider: firstNonEmpty(source.provider, body.provider, ''),
    summaryTime: toIntOrNull(source.summaryTime),
    endSeq: toIntOrNull(source.endSeq),
    endedOk: true,
  }
}

/**
 * Resolve extraction inputs for a pending capture, in priority order:
 *   1. explicit caller overrides (`compaction`/`summary` + `shadowedMessages` + `notes`);
 *   2. scrubbed `retryInputs` persisted on the capture job at failure time;
 *   3. the session's own log via `sessionQuery.readSession` /
 *      `sessionPersistence.open(id,'read')` / `loadSessionEvents(sessionId)`.
 * Old legacy pending jobs without stored inputs and without an available
 * session log are reported `retryable:false, reason:'missing-retry-inputs'`.
 */
async function resolveRetryInputs({ sessionId, compactionId, job, opts }) {
  const payload = job !== null && job !== undefined && typeof job.payload === 'object' && job.payload !== null ? job.payload : {}
  const explicit = opts.compaction !== null && opts.compaction !== undefined && typeof opts.compaction === 'object' ? opts.compaction : null
  if (explicit !== null) {
    const explicitId = explicit.compactionId !== undefined && explicit.compactionId !== null ? String(explicit.compactionId) : compactionId
    const explicitSession = typeof explicit.sessionId === 'string' && explicit.sessionId.length > 0 ? explicit.sessionId : sessionId
    const summaryRaw = typeof explicit.summary === 'string' ? explicit.summary : captureSummaryText(explicit)
    if (explicitId === compactionId && explicitSession === sessionId && summaryRaw.length > 0) {
      return {
        source: 'explicit',
        inputs: {
          compaction: {
            compactionId,
            sessionId,
            summary: summaryRaw,
            summarySeq: toIntOrNull(explicit.summarySeq) ?? toIntOrNull(payload.summarySeq) ?? 0,
            shadowedSeqs: normalizeShadowedSeqs(explicit.shadowedSeqs ?? payload.shadowedSeqs ?? []),
            shadowedRange: normalizeShadowedRange(explicit.shadowedRange ?? payload.shadowedRange),
            summaryModel: firstNonEmpty(explicit.summaryModel, payload.summaryModel, 'unknown'),
            provider: firstNonEmpty(explicit.provider, payload.provider, ''),
            summaryTime: toIntOrNull(explicit.summaryTime),
            endSeq: toIntOrNull(explicit.endSeq),
            endedOk: true,
          },
          shadowedMessages: Array.isArray(opts.shadowedMessages) ? opts.shadowedMessages : (Array.isArray(explicit.shadowedMessages) ? explicit.shadowedMessages : []),
          notes: Array.isArray(opts.notes) ? opts.notes : [],
        },
      }
    }
  }
  const stored = extractStoredRetryInputs(job)
  if (stored !== null) {
    const rawMessages = Array.isArray(stored.shadowedMessages) ? stored.shadowedMessages : []
    const compaction = baseCompactionFromPayload({ sessionId, compactionId, payload, stored })
    if (compaction.shadowedSeqs.length === 0 && rawMessages.length > 0) {
      compaction.shadowedSeqs = normalizeShadowedSeqs(rawMessages.map((message) => message?.seq))
    }
    return {
      source: 'job-payload',
      inputs: {
        compaction,
        shadowedMessages: rawMessages,
        notes: Array.isArray(stored.notes) ? stored.notes : (Array.isArray(payload.notes) ? payload.notes : []),
      },
    }
  }
  // Optional shorthand: `{summary, shadowedMessages, notes}` without a full compaction object.
  if (typeof opts.summary === 'string' || Array.isArray(opts.shadowedMessages)) {
    const summaryRaw = typeof opts.summary === 'string' ? opts.summary : ''
    if (summaryRaw.length > 0) {
      return {
        source: 'explicit',
        inputs: {
          compaction: {
            compactionId,
            sessionId,
            summary: summaryRaw,
            summarySeq: toIntOrNull(opts.summarySeq) ?? toIntOrNull(payload.summarySeq) ?? 0,
            shadowedSeqs: normalizeShadowedSeqs(opts.shadowedSeqs ?? payload.shadowedSeqs ?? []),
            shadowedRange: normalizeShadowedRange(opts.shadowedRange ?? payload.shadowedRange),
            summaryModel: firstNonEmpty(opts.summaryModel, payload.summaryModel, 'unknown'),
            provider: firstNonEmpty(opts.provider, payload.provider, ''),
            summaryTime: toIntOrNull(opts.summaryTime),
            endSeq: toIntOrNull(opts.endSeq),
            endedOk: true,
          },
          shadowedMessages: Array.isArray(opts.shadowedMessages) ? opts.shadowedMessages : [],
          notes: Array.isArray(opts.notes) ? opts.notes : [],
        },
      }
    }
  }
  const events = await loadSessionEventsForRetry(sessionId, opts)
  if (events !== null) {
    const extracted = extractCompactionEvents(compactionId, events)
    if (extracted !== null && extracted.endedOk === true) {
      const shadowedMessages = splitShadowedMessages(sessionId, events, extracted.shadowedSeqs ?? [])
      return {
        source: 'session-log',
        inputs: {
          compaction: { ...extracted, sessionId },
          shadowedMessages,
          notes: Array.isArray(opts.notes) ? opts.notes : [],
        },
      }
    }
  }
  return { source: null, inputs: null, reason: 'missing-retry-inputs' }
}

function publicRetryTarget(target) {
  return {
    jobId: target.jobId,
    sessionId: target.sessionId,
    compactionId: target.compactionId,
    jobStatus: target.jobStatus,
    attempts: target.attempts,
    maxAttempts: target.maxAttempts,
    oldDetailId: target.oldDetailId ?? null,
    oldDetailKind: target.oldDetail?.kind ?? null,
    oldEvidenceGrade: target.oldDetail?.evidenceGrade ?? null,
    mode: target.mode,
    retryable: target.retryable === true,
    reason: target.reason ?? null,
    inputSource: target.inputSource ?? null,
    shadowedMessageCount: target.inputs?.shadowedMessages?.length ?? 0,
    estimatedInputTokens: target.estimatedInputTokens ?? null,
    nextRunAt: Number(target.job?.payload?.nextRunAt) || null,
  }
}

function updateCaptureJobState(coord, { job, jobId, sessionId, compactionId, status, attempts, error, payload, nowMs, baseRevision = null }) {
  if (coord === null || coord === undefined || typeof coord.updateJob !== 'function') return null
  const existing = typeof coord.getJob === 'function' ? coord.getJob(jobId) : null
  let mergedPayload
  try {
    mergedPayload = scrubPayloadForStorage(payload !== null && payload !== undefined
      ? payload
      : { ...(existing?.payload ?? job?.payload ?? {}), kind: CAPTURE_JOB_KIND, sessionId, compactionId })
  } catch {
    return null
  }
  if (existing === null || existing === undefined) {
    if (typeof coord.insertJob === 'function') {
      try {
        coord.insertJob({
          id: jobId,
          kind: CAPTURE_JOB_KIND,
          stage: 'capture-extract',
          status,
          baseRevision,
          payload: mergedPayload,
          maxAttempts: Number(job?.maxAttempts) > 0 ? Number(job.maxAttempts) : CAPTURE_JOB_MAX_ATTEMPTS,
          now: nowMs,
        })
      } catch { return null }
    }
  }
  try {
    return coord.updateJob(jobId, {
      status,
      stage: 'capture-extract',
      baseRevision,
      attempts,
      payload: mergedPayload,
      error: error ?? null,
      workerId: null,
      leaseUntil: null,
      updatedAt: nowMs,
    })
  } catch {
    return null
  }
}

function countPendingCaptureJobs(coord) {
  if (coord === null || coord === undefined || typeof coord.listJobs !== 'function') return 0
  try {
    return coord.listJobs({ kind: CAPTURE_JOB_KIND, limit: 100000 })
      .filter((job) => PENDING_JOB_STATUSES.includes(job.status)).length
  } catch {
    return 0
  }
}

async function buildRetryTargets({ repo, coord, opts, cfg, nowMs, lifecycle, store, jobs, ledgerRows }) {
  const detailsById = new Map((Array.isArray(store.details) ? store.details : []).map((detail) => [detail.id, detail]))
  const targets = []
  const seen = new Set()

  const pushTarget = async (job, ledgerRowHint, hint = null) => {
    const payload = job !== null && job !== undefined && typeof job.payload === 'object' && job.payload !== null ? job.payload : {}
    const storedHint = extractStoredRetryInputs(job) ?? {}
    const rawSessionId = hint?.sessionId ?? payload.sessionId ?? storedHint.sessionId
    const rawCompactionId = hint?.compactionId ?? payload.compactionId ?? storedHint.compactionId
    const sessionId = rawSessionId === undefined || rawSessionId === null ? null : String(rawSessionId)
    const compactionId = rawCompactionId === undefined || rawCompactionId === null ? null : String(rawCompactionId)
    if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof compactionId !== 'string' || compactionId.length === 0) return
    const key = `${sessionId}\u0000${compactionId}`
    if (seen.has(key)) return
    seen.add(key)
    const ledgerRow = ledgerRowHint !== undefined
      ? ledgerRowHint
      : (typeof coord.getCompaction === 'function' ? coord.getCompaction(sessionId, compactionId) : null)
    // The ledger is authoritative when a row exists (a NULL detailId is a
    // legacy/retryable placeholder, not a reason to fall back to payload ids).
    const oldDetailId = ledgerRow !== null && ledgerRow !== undefined
      ? (ledgerRow.detailId ?? null)
      : (payload.detailIds?.[0] ?? payload.previousDetailIds?.[0] ?? null)
    const oldDetail = oldDetailId !== null && oldDetailId !== undefined ? (detailsById.get(oldDetailId) ?? null) : null
    const jobId = job?.id ?? jobIdFor(sessionId, compactionId)
    const attempts = Number(job?.attempts ?? 0) || 0
    const maxAttempts = Number(job?.maxAttempts) > 0 ? Math.floor(Number(job.maxAttempts)) : CAPTURE_JOB_MAX_ATTEMPTS
    const target = {
      job: job ?? null,
      jobId,
      sessionId,
      compactionId,
      jobStatus: job?.status ?? 'missing',
      attempts,
      maxAttempts,
      ledgerRow,
      oldDetailId: oldDetailId ?? null,
      oldDetail,
      mode: ledgerRow === null ? 'claim' : 'backfill',
      retryable: false,
      reason: null,
      inputs: null,
      inputSource: null,
      estimatedInputTokens: null,
    }
    const finish = () => targets.push(target)

    if (ledgerRow !== null && ledgerRow !== undefined && ledgerRow.detailId !== null && ledgerRow.detailId !== undefined) {
      if (oldDetail === null) { target.reason = 'checkpoint-missing'; return finish() }
      if (oldDetail.evidenceGrade !== 'checkpoint') { target.reason = 'already-primary'; return finish() }
    }
    // Never resurrect a forgotten / suppressed / tombstoned checkpoint.
    if (oldDetail !== null) {
      let suppressed = oldDetail.tombstoned === true || oldDetail.status === 'archived'
      if (!suppressed && lifecycle !== null && lifecycle !== undefined && typeof lifecycle.isSuppressed === 'function') {
        try { suppressed = lifecycle.isSuppressed(store, oldDetail) === true } catch { /* fall through */ }
      }
      if (!suppressed) suppressed = textHashSuppressed(store.suppressions, oldDetail.content)
      if (!suppressed && lifecycle !== null && lifecycle !== undefined && typeof lifecycle.hiddenRecordIds === 'function') {
        try { suppressed = lifecycle.hiddenRecordIds(store).has(oldDetail.id) === true } catch { /* ignore */ }
      }
      if (suppressed) { target.reason = 'suppressed'; return finish() }
    }
    if (attempts >= maxAttempts) { target.reason = 'max-attempts'; return finish() }
    const respectBackoff = opts.respectBackoff === true || opts.auto === true
    const nextRunAt = Number(job?.payload?.nextRunAt)
    if (respectBackoff && Number.isFinite(nextRunAt) && nextRunAt > nowMs) { target.reason = 'backoff'; return finish() }

    const resolved = await resolveRetryInputs({ sessionId, compactionId, job, opts })
    if (resolved === null || resolved.inputs === null || resolved.inputs === undefined) {
      target.reason = resolved?.reason ?? 'missing-retry-inputs'
      return finish()
    }
    const summaryRaw = typeof resolved.inputs.compaction?.summary === 'string' ? resolved.inputs.compaction.summary : ''
    const summaryText = stripPrivateSpans(summaryRaw).text
    if (summaryText.trim().length === 0) { target.reason = 'missing-summary'; return finish() }
    resolved.inputs.compaction.summary = summaryText
    const shadowedMessages = Array.isArray(resolved.inputs.shadowedMessages) ? resolved.inputs.shadowedMessages : []
    if (shadowedMessages.length === 0) { target.reason = 'missing-shadowed-messages'; return finish() }
    if (summaryIsSuppressed(store, lifecycle, {
      sessionId,
      summaryText,
      shadowedSeqs: resolved.inputs.compaction.shadowedSeqs ?? [],
    })) {
      target.reason = 'summary-suppressed'
      return finish()
    }
    try {
      const prompt = buildCapturePrompt({
        sessionId,
        compaction: resolved.inputs.compaction,
        shadowedMessages,
        notes: Array.isArray(resolved.inputs.notes) ? resolved.inputs.notes : [],
        config: cfg,
      })
      const promptText = `${prompt?.system ?? ''}\n${prompt?.messages?.[0]?.content?.[0]?.text ?? ''}`
      target.estimatedInputTokens = estimateTokensCjkAware(promptText)
    } catch { target.estimatedInputTokens = null }
    target.inputs = resolved.inputs
    target.inputSource = resolved.source ?? null
    target.retryable = true
    target.reason = null
    return finish()
  }

  for (const job of jobs) {
    if (!RETRYABLE_JOB_STATUSES.includes(job.status)) continue
    await pushTarget(job, undefined)
  }
  // Ledger rows whose detail is a checkpoint but whose pending job row is
  // missing (legacy captures / manual cleanups) are still operator-backfillable.
  // Null-detail ledger rows (legacy no-candidates / suppressed / no-summary
  // markers) are retryable too: a real detail commit/backfill can replace them.
  for (const row of ledgerRows) {
    const key = `${row.sessionId}\u0000${row.compactionId}`
    if (seen.has(key)) continue
    const job = typeof coord.getJob === 'function' ? coord.getJob(jobIdFor(row.sessionId, row.compactionId)) : null
    if (row.detailId !== null && row.detailId !== undefined) {
      const detail = detailsById.get(row.detailId)
      if (detail === undefined || detail.evidenceGrade !== 'checkpoint') continue
      if (job !== null && job !== undefined && !RETRYABLE_JOB_STATUSES.includes(job.status)) continue
    } else if (job !== null && job !== undefined && job.status === 'rejected') {
      continue
    }
    await pushTarget(job, row, { sessionId: row.sessionId, compactionId: row.compactionId })
  }
  return targets
}

/**
 * C2 operator backfill/retry for `capture_pending` jobs (and ledger rows whose
 * detail is a checkpoint).
 *
 * Default is a DRY RUN: nothing is written and the pending list is returned
 * with `retryable`, `reason`, `estimatedInputTokens` and input provenance.
 * Pass `confirm:true` to actually retry (optionally with `ids`, `limit`,
 * `budget:{maxCalls,maxTokens}`, explicit `compaction`/`summary` +
 * `shadowedMessages` + `notes` overrides, or `sessionQuery` /
 * `sessionPersistence` to recover inputs from session logs).
 *
 * On success the new primary L1 is APPENDED in a new revision (the old
 * checkpoint L1 is immutable and retained), linked via `corrects:[oldDetailId]`
 * and `source.replacesDetailId`, while the same commit moves ledger.detailId
 * with a CAS (concurrent retries: one wins, the other returns duplicate). On
 * failure no new revision is written: attempts/error/nextRunAt are recorded and
 * the job becomes `retry_pending` (or `failed` once maxAttempts is reached);
 * budget pauses leave attempts untouched and the job pending.
 *
 * @returns {Promise<object>} dry-run list or confirmed batch summary
 */
export async function retryPendingCaptures(input = {}) {
  const opts = input !== null && typeof input === 'object' ? input : {}
  const nowMs = toMillis(opts.now)
  const dryRun = opts.confirm !== true || opts.dryRun === true
  try {
    const repo = opts.repo ?? null
    if (repo === null || typeof repo !== 'object' || typeof repo.readCurrent !== 'function' || repo.coordination === null || repo.coordination === undefined) {
      return { ok: false, dryRun, confirmed: false, error: 'retryPendingCaptures requires a repository', pending: [], targets: [], results: [] }
    }
    const coord = repo.coordination
    const cfg = ensureConfig(opts.config ?? repo.config ?? {})
    const lifecycle = await loadLifecycle()
    const current = await repo.readCurrent()
    const store = current.store ?? {}
    const jobs = typeof coord.listJobs === 'function' ? coord.listJobs({ kind: CAPTURE_JOB_KIND, limit: 100000 }) : []
    const ledgerRows = typeof coord.listAllCompactions === 'function' ? coord.listAllCompactions() : []
    let targets = await buildRetryTargets({ repo, coord, opts, cfg, nowMs, lifecycle, store, jobs, ledgerRows })

    const rawIds = opts.ids !== undefined && opts.ids !== null ? (Array.isArray(opts.ids) ? opts.ids : [opts.ids]) : null
    if (rawIds !== null && rawIds.length > 0) {
      const idSet = new Set(rawIds.map(String))
      targets = targets.filter((target) => idSet.has(target.jobId)
        || (target.oldDetailId !== null && target.oldDetailId !== undefined && idSet.has(target.oldDetailId))
        || idSet.has(target.compactionId)
        || idSet.has(`${target.sessionId}:${target.compactionId}`)
        || idSet.has(`${target.sessionId}/${target.compactionId}`)
        || idSet.has(`${target.sessionId}\u0000${target.compactionId}`))
    }
    const limitNumber = Number(opts.limit ?? opts.maxSessions)
    const limit = Number.isFinite(limitNumber) && limitNumber > 0 ? Math.floor(limitNumber) : Infinity
    if (Number.isFinite(limit)) targets = targets.slice(0, limit)

    const budget = normalizeRetryBudget(opts.budget)
    const retryableTargets = targets.filter((target) => target.retryable === true)
    const totalEstimated = retryableTargets.reduce((sum, target) => sum + (Number(target.estimatedInputTokens) || 0), 0)
    const pendingPublic = targets.map(publicRetryTarget)
    const remainingNow = countPendingCaptureJobs(coord)

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        confirm: false,
        confirmed: false,
        total: targets.length,
        retryableCount: retryableTargets.length,
        wouldRetry: retryableTargets.length,
        estimatedInputTokens: totalEstimated,
        estimatedTokens: totalEstimated,
        pending: pendingPublic,
        targets: pendingPublic,
        items: pendingPublic,
        jobs: pendingPublic,
        remaining: remainingNow,
        budget: { maxCalls: budget.maxCalls, maxTokens: budget.maxTokens },
      }
    }

    let captured = 0
    let failed = 0
    let skipped = 0
    let duplicate = 0
    let budgetPaused = 0
    let detailsAppended = 0
    let callsUsed = 0
    let tokensUsed = 0
    let budgetStop = null
    const results = []

    for (const target of targets) {
      const summary = publicRetryTarget(target)
      if (!target.retryable) {
        skipped += 1
        results.push({ ...summary, status: 'skipped', reason: target.reason ?? 'not-retryable' })
        continue
      }
      if (budgetStop === null) {
        if (callsUsed >= budget.maxCalls) budgetStop = 'budget-calls'
        else if (tokensUsed + (Number(target.estimatedInputTokens) || 0) > budget.maxTokens) budgetStop = 'budget-tokens'
      }
      if (budgetStop !== null) {
        skipped += 1
        results.push({ ...summary, status: 'skipped', reason: budgetStop, attempts: target.attempts })
        continue
      }
      let freshJob = typeof coord.getJob === 'function' ? coord.getJob(target.jobId) : null
      const freshLedger = typeof coord.getCompaction === 'function' ? coord.getCompaction(target.sessionId, target.compactionId) : target.ledgerRow
      const freshDetailId = freshLedger?.detailId ?? null
      const freshHasDetail = freshLedger !== null && freshLedger !== undefined && freshDetailId !== null && freshDetailId !== undefined
      // A legacy null-detail ledger row may still have a stale `captured` job
      // from before N1: it is not a real capture, so allow the retry.
      if (freshJob !== null && freshJob !== undefined && freshJob.status === 'captured'
        && (freshHasDetail || target.oldDetailId !== null)) {
        skipped += 1
        results.push({ ...summary, status: 'skipped', reason: 'already-captured' })
        continue
      }
      const expectedDetailId = target.mode === 'backfill' ? (target.oldDetailId ?? null) : null
      if (target.mode === 'backfill' && freshLedger !== null && freshLedger !== undefined && freshDetailId !== expectedDetailId) {
        duplicate += 1
        skipped += 1
        results.push({ ...summary, status: 'duplicate', reason: 'ledger-changed' })
        continue
      }
      const prevAttempts = Number(freshJob?.attempts ?? target.attempts ?? 0) || 0
      const maxAttempts = Number(freshJob?.maxAttempts) > 0 ? Math.floor(Number(freshJob.maxAttempts)) : target.maxAttempts
      if (prevAttempts >= maxAttempts) {
        skipped += 1
        results.push({ ...summary, status: 'skipped', reason: 'max-attempts', attempts: prevAttempts, maxAttempts })
        continue
      }
      const attempt = prevAttempts + 1
      callsUsed += 1
      tokensUsed += Number(target.estimatedInputTokens) || 0
      let result = null
      try {
        result = await captureCompaction({
          repo,
          config: cfg,
          client: opts.client ?? null,
          compaction: target.inputs.compaction,
          shadowedMessages: target.inputs.shadowedMessages,
          notes: Array.isArray(target.inputs.notes) ? target.inputs.notes : [],
          now: nowMs,
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...(target.mode === 'backfill' ? { backfill: { expectedDetailId, jobId: target.jobId, attempt } } : {}),
        })
      } catch (error) {
        result = { ok: false, status: 'error', detailIds: [], error: shortError(error), revision: null }
      }
      const resultStatus = result?.status ?? 'error'
      const resultDetailIds = Array.isArray(result?.detailIds) ? result.detailIds : []
      const ledgerAfterCapture = typeof coord.getCompaction === 'function' ? coord.getCompaction(target.sessionId, target.compactionId) : null
      const ledgerAfterHasDetail = ledgerAfterCapture !== null && ledgerAfterCapture.detailId !== null && ledgerAfterCapture.detailId !== undefined
      const resultHasDetail = resultStatus === 'captured' && (resultDetailIds.length > 0 || ledgerAfterHasDetail)

      if (resultHasDetail) {
        const detailIds = resultDetailIds
        detailsAppended += detailIds.length
        freshJob = typeof coord.getJob === 'function' ? coord.getJob(target.jobId) : freshJob
        const existingPayload = freshJob?.payload ?? target.job?.payload ?? {}
        const nextPayload = {
          ...existingPayload,
          kind: CAPTURE_JOB_KIND,
          sessionId: target.sessionId,
          compactionId: target.compactionId,
          detailIds,
          fallback: false,
          backfill: target.mode === 'backfill',
          previousDetailIds: target.oldDetailId ? [target.oldDetailId] : (existingPayload.previousDetailIds ?? []),
          nextRunAt: null,
        }
        if (target.inputSource !== 'job-payload' && !nextPayload.retryInputs) {
          const storedInputs = storeRetryInputs(target.inputs)
          if (storedInputs !== null) nextPayload.retryInputs = storedInputs
        }
        updateCaptureJobState(coord, {
          job: target.job,
          jobId: target.jobId,
          sessionId: target.sessionId,
          compactionId: target.compactionId,
          status: 'captured',
          attempts: attempt,
          error: null,
          payload: nextPayload,
          nowMs,
          baseRevision: result.revision ?? null,
        })
        captured += 1
        results.push({
          ...summary,
          status: 'captured',
          attempts: attempt,
          detailIds,
          revision: result.revision ?? null,
          mode: target.mode,
        })
        continue
      }

      if (resultStatus === 'duplicate' || result?.alreadyBackfilled === true) {
        duplicate += 1
        skipped += 1
        freshJob = typeof coord.getJob === 'function' ? coord.getJob(target.jobId) : freshJob
        const ledgerNow = typeof coord.getCompaction === 'function' ? coord.getCompaction(target.sessionId, target.compactionId) : null
        if (freshJob !== null && freshJob !== undefined && freshJob.status !== 'captured' && ledgerNow !== null && ledgerNow.detailId !== null && (ledgerNow.detailId ?? null) !== expectedDetailId) {
          try {
            coord.updateJob(target.jobId, { status: 'captured', error: null, updatedAt: nowMs, workerId: null, leaseUntil: null })
          } catch { /* ignore */ }
        }
        results.push({ ...summary, status: 'duplicate', attempts: prevAttempts, reason: 'already-captured-concurrently' })
        continue
      }

      const fullError = result?.error ?? result?.fallbackReason ?? (resultStatus === 'captured' ? 'no-detail' : resultStatus)
      const errorText = scrubText(fullError).slice(0, 500)
      const errorPayloadPatch = {
        lastError: errorText,
        lastAttemptAt: nowMs,
        lastResult: resultStatus,
        ...(result?.fallbackReason !== undefined && result?.fallbackReason !== null ? { lastFallbackReason: result.fallbackReason } : {}),
      }

      if (result?.pausedBudget === true || result?.fallbackReason === 'budget') {
        budgetPaused += 1
        freshJob = typeof coord.getJob === 'function' ? coord.getJob(target.jobId) : freshJob
        const existingPayload = freshJob?.payload ?? target.job?.payload ?? {}
        const nextPayload = {
          ...existingPayload,
          kind: CAPTURE_JOB_KIND,
          sessionId: target.sessionId,
          compactionId: target.compactionId,
          ...errorPayloadPatch,
          paused_budget: true,
          budgetReason: result?.budgetReason ?? null,
          ...(result?.budget !== undefined && result?.budget !== null ? { budget: result.budget } : {}),
        }
        if (!nextPayload.retryInputs && target.inputSource !== 'job-payload') {
          const storedInputs = storeRetryInputs(target.inputs)
          if (storedInputs !== null) nextPayload.retryInputs = storedInputs
        }
        updateCaptureJobState(coord, {
          job: target.job,
          jobId: target.jobId,
          sessionId: target.sessionId,
          compactionId: target.compactionId,
          status: 'retry_pending',
          attempts: prevAttempts,
          error: errorText,
          payload: nextPayload,
          nowMs,
          baseRevision: null,
        })
        results.push({
          ...summary,
          status: 'pending',
          attempts: prevAttempts,
          maxAttempts,
          reason: 'budget',
          error: errorText,
          pausedBudget: true,
        })
        continue
      }

      const newAttempts = attempt
      const nextStatus = newAttempts >= maxAttempts ? 'failed' : 'retry_pending'
      const nextRunAt = nowMs + captureRetryBackoffMs(newAttempts)
      freshJob = typeof coord.getJob === 'function' ? coord.getJob(target.jobId) : freshJob
      const existingPayload = freshJob?.payload ?? target.job?.payload ?? {}
      const nextPayload = {
        ...existingPayload,
        kind: CAPTURE_JOB_KIND,
        sessionId: target.sessionId,
        compactionId: target.compactionId,
        ...errorPayloadPatch,
        nextRunAt,
        backfill: target.mode === 'backfill' ? true : existingPayload.backfill,
        previousDetailIds: target.oldDetailId ? [target.oldDetailId] : (existingPayload.previousDetailIds ?? []),
      }
      if (!nextPayload.retryInputs && target.inputSource !== 'job-payload') {
        const storedInputs = storeRetryInputs(target.inputs)
        if (storedInputs !== null) nextPayload.retryInputs = storedInputs
      }
      updateCaptureJobState(coord, {
        job: target.job,
        jobId: target.jobId,
        sessionId: target.sessionId,
        compactionId: target.compactionId,
        status: nextStatus,
        attempts: newAttempts,
        error: errorText,
        payload: nextPayload,
        nowMs,
        baseRevision: null,
      })
      failed += 1
      results.push({
        ...summary,
        status: nextStatus === 'failed' ? 'failed' : 'pending',
        attempts: newAttempts,
        maxAttempts,
        nextRunAt,
        reason: result?.fallbackReason ?? resultStatus,
        error: errorText,
      })
    }

    return {
      ok: true,
      dryRun: false,
      confirm: true,
      confirmed: true,
      total: targets.length,
      processed: results.length,
      captured,
      detailsAppended,
      failed,
      skipped,
      duplicate,
      budgetPaused,
      remaining: countPendingCaptureJobs(coord),
      budget: {
        maxCalls: budget.maxCalls,
        maxTokens: budget.maxTokens,
        callsUsed,
        estimatedTokensUsed: tokensUsed,
        exhausted: budgetStop !== null,
        reason: budgetStop,
      },
      results,
    }
  } catch (error) {
    return { ok: false, dryRun, confirmed: opts.confirm === true, error: shortError(error), pending: [], targets: [], results: [] }
  }
}

function eventsFromSnapshot(snapshot) {
  if (Array.isArray(snapshot)) return snapshot
  if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') return []
  if (Array.isArray(snapshot.events)) return snapshot.events
  if (Array.isArray(snapshot.log)) return snapshot.log
  if (Array.isArray(snapshot.records)) return snapshot.records
  return []
}

function sessionIdsFromListing(records) {
  const out = []
  const seen = new Set()
  for (const record of Array.isArray(records) ? records : []) {
    let id = null
    if (typeof record === 'string') id = record
    else if (record !== null && typeof record === 'object') {
      id = record.header?.id ?? record.session?.id ?? record.sessionId ?? record.id ?? null
    }
    if (typeof id !== 'string' || id.length === 0) continue
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

// ===========================================================================
// 8. catchUpCompactions
// ===========================================================================

/**
 * Catch up on successful compactions that are not yet in the (sessionId,
 * compactionId) ledger — e.g. committed while the plugin was not listening.
 *
 * With `sessionQuery`: listSessions → listEvents(sessionId) (lightweight event
 * types; sessions without a compaction/end are never read in full) →
 * readSession(id) only for those sessions. Without it, falls back to
 * sessionPersistence.list() → open(id,'read') → handle.read(). When neither
 * service is available returns `{recovered:0, scanned:0, unavailable:true,...}`
 * so doctor can flag `catchup-unavailable`.
 *
 * An optional `onCompaction(compaction, extra)` callback can be supplied as
 * the capture executor (the runtime adapter forwards it to
 * `runtime.onCompaction` so `lastCompaction` is updated); when omitted,
 * `captureCompaction` is called internally with empty notes. Dreams are never
 * triggered.
 *
 * @returns {Promise<{recovered:number, scanned:number, unavailable:boolean, errors:Array, details:Array, source?:string}>}
 */
export async function catchUpCompactions(input = {}) {
  const opts = input !== null && typeof input === 'object' ? input : {}
  const nowMs = toMillis(opts.now)
  const errors = []
  const details = []
  let scanned = 0
  let recovered = 0

  try {
    const repo = opts.repo ?? null
    if (repo === null || typeof repo !== 'object' || typeof repo.readCurrent !== 'function' || repo.coordination === null || repo.coordination === undefined) {
      return { recovered: 0, scanned: 0, unavailable: true, errors: [{ stage: 'repo', error: 'repository is required' }], details: [] }
    }
    const cfg = ensureConfig(opts.config ?? repo.config ?? {})
    const coord = repo.coordination

    const query = opts.sessionQuery !== null && typeof opts.sessionQuery === 'object'
      && typeof opts.sessionQuery.listSessions === 'function'
      && typeof opts.sessionQuery.listEvents === 'function'
      && typeof opts.sessionQuery.readSession === 'function'
      ? opts.sessionQuery
      : null
    const persistence = opts.sessionPersistence !== null && typeof opts.sessionPersistence === 'object'
      && typeof opts.sessionPersistence.list === 'function'
      && typeof opts.sessionPersistence.open === 'function'
      ? opts.sessionPersistence
      : null

    if (query === null && persistence === null) {
      return { recovered: 0, scanned: 0, unavailable: true, errors: [], details: [] }
    }

    // C3: no implicit 100-session cap. `maxSessions` (or legacy `limit`) is an
    // explicit page size; when omitted every listed session is scanned (still
    // cheaply skipping sessions without a compaction/end via listEvents).
    // Repeated full scans are idempotent because the compaction ledger is the
    // authority. With an explicit page size a persistent pass cursor (scanned
    // session ids per source, in coordination meta) makes consecutive calls /
    // restarts continue where they stopped, even when list order is unstable
    // (sessionPersistence is unordered).
    const limitInput = opts.maxSessions !== undefined ? opts.maxSessions : opts.limit
    const maxSessions = Number.isFinite(Number(limitInput)) && Number(limitInput) > 0 ? Math.floor(Number(limitInput)) : Infinity
    const attempted = new Set()
    const onCompaction = typeof opts.onCompaction === 'function' ? opts.onCompaction : null
    const hasCursor = typeof coord.getCatchUpCursor === 'function' && typeof coord.setCatchUpCursor === 'function'

    const beginPass = (sourceName) => {
      if (!hasCursor || opts.resetCursor === true) return new Set()
      const cursor = coord.getCatchUpCursor(sourceName)
      if (cursor !== null && typeof cursor === 'object' && cursor.complete === false && Array.isArray(cursor.scannedIds)) {
        return new Set(cursor.scannedIds.filter((id) => typeof id === 'string' && id.length > 0))
      }
      return new Set()
    }
    const persistPass = (sourceName, ids, scannedSet) => {
      if (!hasCursor) return
      const current = new Set(ids)
      for (const id of [...scannedSet]) {
        if (!current.has(id)) scannedSet.delete(id)
      }
      const complete = ids.length === 0 ? true : ids.every((id) => scannedSet.has(id))
      try {
        coord.setCatchUpCursor(sourceName, {
          version: 1,
          scannedIds: complete ? [] : [...scannedSet],
          complete,
          total: ids.length,
          updatedAt: nowMs,
        })
      } catch { /* cursor persistence is best effort; the ledger stays authoritative */ }
    }
    const recordSessionCursor = (sessionId, events, sourceName) => {
      if (typeof coord.setCaptureCursor !== 'function') return
      try {
        const list = eventsFromSnapshot(events)
        let lastSeq = 0
        let lastCompactionId = null
        for (const event of list) {
          if (event === null || event === undefined || typeof event !== 'object') continue
          const seq = toIntOrNull(event.seq)
          if (seq !== null && seq >= lastSeq) lastSeq = seq
          if (eventTypeOf(event) === 'compaction/end') {
            const data = eventDataOf(event)
            const cid = data?.compactionId ?? event.compactionId
            if (cid !== undefined && cid !== null) lastCompactionId = String(cid)
          }
        }
        coord.setCaptureCursor(sessionId, { lastSeq, lastCompactionId, scannedAt: nowMs, source: sourceName })
      } catch { /* best effort */ }
    }

    const processFullEvents = async (sessionId, events) => {
      const list = eventsFromSnapshot(events)
      if (list.length === 0) return
      // Only compactions present in this session's log (summary AND end are
      // required by extractCompactionEvents; failed ends are skipped below).
      const compactionIds = []
      const seenIds = new Set()
      for (const event of list) {
        if (event === null || event === undefined || typeof event !== 'object') continue
        const type = eventTypeOf(event)
        if (type !== 'compaction/summary' && type !== 'compaction/end') continue
        const data = eventDataOf(event)
        const rawId = data?.compactionId ?? event.compactionId
        if (rawId === undefined || rawId === null) continue
        const cid = String(rawId)
        if (seenIds.has(cid)) continue
        seenIds.add(cid)
        compactionIds.push(cid)
      }

      for (const compactionId of compactionIds) {
        const key = `${sessionId}\u0000${compactionId}`
        if (attempted.has(key)) continue
        // A ledger row with a real detailId is a finished capture. Legacy rows
        // with detailId NULL are retryable and must not block catch-up.
        if (hasCapturedCompaction(coord, sessionId, compactionId)) continue
        const extracted = extractCompactionEvents(compactionId, list)
        if (extracted === null) continue
        // Failed compactions are never captured and never added to the ledger.
        if (extracted.endedOk !== true) continue
        attempted.add(key)
        const compaction = { ...extracted, sessionId }
        try {
          const shadowedMessages = splitShadowedMessages(sessionId, list, extracted.shadowedSeqs ?? [])
          let result = null
          if (onCompaction !== null) {
            result = await onCompaction(compaction, { sessionId, shadowedMessages, source: 'catchup', notes: [] })
          } else {
            result = await captureCompaction({
              repo,
              config: cfg,
              client: opts.client ?? null,
              compaction: { ...compaction, shadowedMessages },
              shadowedMessages,
              notes: [],
              now: nowMs,
            })
          }
          const status = result !== null && result !== undefined ? result.status : 'error'
          if (status === 'captured' || status === 'checkpoint') {
            recovered += 1
            details.push({
              sessionId,
              compactionId,
              status,
              detailIds: Array.isArray(result.detailIds) ? result.detailIds : [],
              revision: result.revision ?? null,
            })
          } else if (status === 'error') {
            errors.push({ sessionId, compactionId, stage: 'capture', error: String(result?.error ?? 'capture failed') })
            details.push({ sessionId, compactionId, status: 'error', detailIds: [], revision: result?.revision ?? null })
          } else if (status === 'duplicate') {
            // Another writer captured it between our check and the call.
          } else if (status === 'failed-compaction') {
            // Ignored by contract: failed compactions never write L1.
          } else {
            details.push({ sessionId, compactionId, status, detailIds: [], revision: result?.revision ?? null })
          }
        } catch (captureError) {
          errors.push({ sessionId, compactionId, stage: 'capture', error: shortError(captureError) })
        }
      }
    }

    let source = null
    let usedQuery = false

    if (query !== null) {
      let records = null
      try {
        records = await query.listSessions()
        usedQuery = true
      } catch (listError) {
        errors.push({ stage: 'sessionQuery.listSessions', error: shortError(listError) })
      }
      if (usedQuery) {
        source = 'sessionQuery'
        const ids = sessionIdsFromListing(records)
        const scannedSet = beginPass('sessionQuery')
        const idSet = new Set(ids)
        for (const id of [...scannedSet]) {
          if (!idSet.has(id)) scannedSet.delete(id)
        }
        for (const sessionId of ids) {
          if (scanned >= maxSessions) break
          if (scannedSet.has(sessionId)) continue
          scanned += 1
          // Mark scanned only after a successful read/process. A transient
          // listEvents/readSession error must stay out of the persistent cursor
          // so the next catch-up call retries this session instead of losing it
          // until a whole new pass resets.
          let scannedOk = false
          try {
            let eventRecords = null
            try {
              eventRecords = await query.listEvents(sessionId)
            } catch (eventsError) {
              errors.push({ sessionId, stage: 'sessionQuery.listEvents', error: shortError(eventsError) })
              continue
            }
            recordSessionCursor(sessionId, eventRecords, 'sessionQuery')
            // Lightweight type scan only: read the full log only when a
            // compaction/end exists (failed ones are filtered after read).
            const hasCompactionEnd = Array.isArray(eventRecords) && eventRecords.some((record) => record !== null && typeof record === 'object' && record.type === 'compaction/end')
            if (!hasCompactionEnd) { scannedOk = true; continue }
            let snapshot = null
            try {
              snapshot = await query.readSession(sessionId)
            } catch (readError) {
              errors.push({ sessionId, stage: 'sessionQuery.readSession', error: shortError(readError) })
              continue
            }
            const events = eventsFromSnapshot(snapshot)
            if (events.length === 0) { scannedOk = true; continue }
            recordSessionCursor(sessionId, events, 'sessionQuery')
            await processFullEvents(sessionId, events)
            scannedOk = true
          } finally {
            if (scannedOk) scannedSet.add(sessionId)
            persistPass('sessionQuery', ids, scannedSet)
          }
        }
        persistPass('sessionQuery', ids, scannedSet)
      }
    }

    if (source === null && persistence !== null) {
      let snapshots = null
      try {
        snapshots = await persistence.list()
      } catch (listError) {
        errors.push({ stage: 'sessionPersistence.list', error: shortError(listError) })
      }
      if (Array.isArray(snapshots)) {
        source = 'sessionPersistence'
        const ids = sessionIdsFromListing(snapshots)
        const scannedSet = beginPass('sessionPersistence')
        const idSet = new Set(ids)
        for (const id of [...scannedSet]) {
          if (!idSet.has(id)) scannedSet.delete(id)
        }
        for (const sessionId of ids) {
          if (scanned >= maxSessions) break
          if (scannedSet.has(sessionId)) continue
          scanned += 1
          let scannedOk = false
          let handle = null
          try {
            handle = await persistence.open(sessionId, 'read')
            let readResult = null
            if (handle !== null && handle !== undefined && typeof handle.read === 'function') {
              readResult = await handle.read()
            } else {
              readResult = handle
            }
            const events = eventsFromSnapshot(readResult)
            recordSessionCursor(sessionId, events, 'sessionPersistence')
            if (events.length === 0) { scannedOk = true; continue }
            // Persistence listing carries no event types; do not capture from
            // logs without a compaction/end, and never store ordinary chat.
            const hasCompactionEnd = events.some((event) => event !== null && typeof event === 'object' && eventTypeOf(event) === 'compaction/end')
            if (!hasCompactionEnd) { scannedOk = true; continue }
            await processFullEvents(sessionId, events)
            scannedOk = true
          } catch (openError) {
            errors.push({ sessionId, stage: 'sessionPersistence.open', error: shortError(openError) })
          } finally {
            if (handle !== null && handle !== undefined) {
              try {
                if (typeof handle.close === 'function') await handle.close()
                else if (typeof handle[Symbol.asyncDispose] === 'function') await handle[Symbol.asyncDispose]()
              } catch { /* ignore */ }
            }
            if (scannedOk) scannedSet.add(sessionId)
            persistPass('sessionPersistence', ids, scannedSet)
          }
        }
        persistPass('sessionPersistence', ids, scannedSet)
      }
    }

    if (source === null) {
      return { recovered, scanned, unavailable: true, errors, details }
    }
    return { recovered, scanned, unavailable: false, errors, details, source }
  } catch (error) {
    return {
      recovered,
      scanned,
      unavailable: false,
      errors: [...errors, { stage: 'catchup', error: shortError(error) }],
      details,
    }
  }
}
