/**
 * dsh-structured-memory v3 — agent tool surface.
 *
 * Canonical tools:
 *   remember        write ONE L1 detail, gated by a plugin-issued
 *                   `captureRequestId` that is bound to the user message which
 *                   explicitly asked for the memory. Consumed atomically with
 *                   the commit. Never writes L2/L3/L4.
 *   note            session work-draft; in-memory only, never a memory layer,
 *                   never injected/searchable/lineaged. Consumed by
 *                   capture-extract and cleared after a successful capture.
 *   recall_memory   cross-layer retrieval (cards, latest revision, pin delta).
 *   get_memory      expand one object with evidence/lineage.
 *   forget_memory   suppress by default (tombstone + durable suppression) or
 *                   explicit archive (preserve, no suppression); privacy purge
 *                   is operator-only (`/memory purge`) and intentionally NOT a
 *                   model-callable action.
 *   save_memory / load_session_memory — v2 compatibility names (thin adapters;
 *                   save_memory writes L1 only and uses the same token gate;
 *                   keyPoint is a title hint, not an L2 record).
 *
 * There is deliberately NO model-callable dream/consolidation trigger: manual
 * `/dream` and page buttons are the only manual entry points, plus the idle
 * scheduler.
 *
 * Subagent policy (v2.3): delegated subagents get read-only memory. remember /
 * save_memory / forget_memory are refused; recall_memory / get_memory /
 * load_session_memory stay available. `note` is a non-memory session draft and
 * is allowed.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { ensureConfig } from './config.js'
import {
  LAYERS,
  DETAIL_KINDS,
  normalizeScope,
  makeDetail,
  newId,
  groundingPolarityOk,
} from './schema/layers.js'
import {
  stripPrivateSpans,
  hashNormalizedText,
  normalizeMemoryText,
} from './schema/privacy.js'
import { truncateChars, nowIso } from './util.js'

export const NOTE_MAX_CHARS = 4000
export const NOTE_MAX_PER_SESSION = 50
export const NOTE_MAX_SESSIONS = 500
export const MAX_MEMORY_FILES = 50
/** Upper bound for direct operator/user remember text (`/remember`, page button, bridge). */
export const REMEMBER_MAX_CHARS = 20000

/** Error carrying a stable machine code; message always contains the code. */
export class ToolError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'ToolError'
    this.code = code
    this.details = details
  }
}

export function toolError(code, message) {
  return new ToolError(code, `${code}: ${message}`)
}

/**
 * P1-2: the model-facing `remember` tool may only store content that is
 * grounded in the bound user message. The capture token stores hashes, not the
 * raw message, so grounding is proved by one of:
 *   - content equals the whole bound message (messageHash match);
 *   - content equals a sentence/clause of the bound message (quoteHashes match);
 *   - content is readable inside the token-verified `quote` (the quote hash was
 *     verified against the same message).
 * Punctuation/whitespace differences are ignored for the containment check so
 * "端口固定为 3080，" can be extracted from "记住：端口固定为 3080，以后都这样".
 * Model rewritten summaries are NOT grounded and must be rejected
 * (`content-not-grounded`) instead of silently becoming primary evidence.
 */
function groundingForm(text) {
  // Constructed with new RegExp so the wiring audit's slash-command scanner
  // does not misread the regex flags as a slash command.
  return normalizeMemoryText(text).replace(new RegExp('[\\s\\p{P}\\p{S}]+', 'gu'), '')
}

export function contentGroundedInBoundMessage(content, quote, tokenRow) {
  const contentHash = hashNormalizedText(content)
  if (typeof tokenRow?.messageHash === 'string' && tokenRow.messageHash === contentHash) return true
  if (Array.isArray(tokenRow?.quoteHashes) && tokenRow.quoteHashes.includes(contentHash)) return true
  const contentForm = groundingForm(content)
  const quoteForm = groundingForm(quote)
  return contentForm.length > 0 && quoteForm.length > 0 && quoteForm.includes(contentForm) && groundingPolarityOk(content, quote)
}

// ---------------------------------------------------------------------------
// session / agent helpers
// ---------------------------------------------------------------------------

/** Session id carried by a DSH agent (mirrors src/commands.js). */
export function agentSessionId(agent) {
  if (agent === null || agent === undefined) return null
  if (typeof agent === 'string') return agent.length > 0 ? agent : null
  if (typeof agent.id === 'string' && agent.id.length > 0) return agent.id
  const session = agent.session
  if (session !== null && typeof session === 'object') {
    if (typeof session.id === 'string' && session.id.length > 0) return session.id
    if (typeof session.sessionId === 'string' && session.sessionId.length > 0) return session.sessionId
    const header = session.header
    if (header !== null && typeof header === 'object') {
      if (typeof header.sessionId === 'string' && header.sessionId.length > 0) return header.sessionId
      if (typeof header.id === 'string' && header.id.length > 0) return header.id
    }
  }
  if (typeof agent.sessionId === 'string' && agent.sessionId.length > 0) return agent.sessionId
  return null
}

/**
 * Resolve the current session id from the tool execution context and agent.
 * Accepts a fake ctx (tests) as well as a real DSH agent.
 */
export function defaultSessionId(ctx, agent) {
  const fromAgent = agentSessionId(agent)
  if (fromAgent !== null) return fromAgent
  if (typeof ctx === 'string' && ctx.length > 0) return ctx
  if (ctx === null || ctx === undefined || typeof ctx !== 'object') return null
  if (typeof ctx.sessionId === 'string' && ctx.sessionId.length > 0) return ctx.sessionId
  if (typeof ctx.session?.id === 'string' && ctx.session.id.length > 0) return ctx.session.id
  if (typeof ctx.agent?.id === 'string' && ctx.agent.id.length > 0) return ctx.agent.id
  return null
}

/**
 * True when the calling agent is a delegated subagent (child of another agent).
 * Mirrors the v2 `isSubagentAgent`: session header origin === 'subagent' or
 * delegationDepth > 0; also tolerates the depth/isSubagent fields directly on
 * the agent facade.
 */
export function isSubagentAgent(agent) {
  if (agent === null || agent === undefined || typeof agent !== 'object') return false
  const header = agent.session?.header
  if (header !== null && typeof header === 'object') {
    if (header.origin === 'subagent') return true
    if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
    if (header.origin === 'delegation' || header.origin === 'delegate') return true
  }
  if (typeof agent.delegationDepth === 'number' && agent.delegationDepth > 0) return true
  if (agent.isSubagent === true || agent.kind === 'subagent') return true
  return false
}

function isReadOnlySubagent(config, agent) {
  const readOnly = config.subagentMemoryReadOnly ?? true
  return readOnly !== false && isSubagentAgent(agent)
}

function assertMemoryWritable(config, agent, toolName) {
  if (!isReadOnlySubagent(config, agent)) return
  throw new Error(
    `${toolName}: delegated subagents have read-only memory access. Report what should be remembered `
    + 'to the delegating agent and let it own the write; do not retry from inside this subagent.',
  )
}

// ---------------------------------------------------------------------------
// notes — in-memory per-session work drafts (NOT a memory layer)
// ---------------------------------------------------------------------------

/**
 * Create the in-memory note store. Notes are session drafts: never persisted,
 * never injected, never searchable, never in lineage or export/backup. A ring
 * per session (last NOTE_MAX_PER_SESSION, each ≤ NOTE_MAX_CHARS after
 * `<private>` stripping) and a cap on tracked sessions keep it bounded.
 */
export function createNoteStore({ maxNotes = NOTE_MAX_PER_SESSION, maxChars = NOTE_MAX_CHARS, maxSessions = NOTE_MAX_SESSIONS } = {}) {
  /** @type {Map<string, {text: string, at: number}[]>} */
  const bySession = new Map()

  function trimSessions() {
    while (bySession.size > maxSessions) {
      const oldest = bySession.keys().next().value
      if (oldest === undefined) break
      bySession.delete(oldest)
    }
  }

  function add(sessionId, content, at = Date.now()) {
    const key = String(sessionId ?? '').trim()
    if (key.length === 0) return null
    const clean = stripPrivateSpans(String(content ?? '')).text
    if (clean.length === 0) return null
    const clipped = truncateChars(clean, maxChars)
    let list = bySession.get(key)
    if (list === undefined) {
      list = []
      bySession.set(key, list)
    } else {
      // Refresh insertion order so the oldest *inactive* session is evicted.
      bySession.delete(key)
      bySession.set(key, list)
    }
    list.push({ text: clipped, at: Number(at) || Date.now() })
    if (list.length > maxNotes) list.splice(0, list.length - maxNotes)
    trimSessions()
    return clipped
  }

  /** @returns {string[]} most recent last */
  function get(sessionId) {
    const key = String(sessionId ?? '').trim()
    const list = bySession.get(key)
    return list === undefined ? [] : list.map((entry) => entry.text)
  }

  function getEntries(sessionId) {
    const key = String(sessionId ?? '').trim()
    const list = bySession.get(key)
    return list === undefined ? [] : list.map((entry) => ({ ...entry }))
  }

  function clear(sessionId) {
    bySession.delete(String(sessionId ?? '').trim())
  }

  function clearAll() {
    bySession.clear()
  }

  function size(sessionId) {
    return bySession.get(String(sessionId ?? '').trim())?.length ?? 0
  }

  function sessions() {
    return [...bySession.keys()]
  }

  return { add, get, getEntries, clear, clearAll, size, sessions, maxNotes, maxChars }
}

// ---------------------------------------------------------------------------
// small normalisers
// ---------------------------------------------------------------------------

export function deriveDetailTitle(content, hint = '') {
  const source = typeof hint === 'string' && hint.trim().length > 0 ? hint : String(content ?? '')
  const line = source.split(/\r?\n/).map((part) => part.trim()).find((part) => part.length > 0) ?? ''
  const cleaned = stripPrivateSpans(line).text
  return cleaned.length > 0 ? truncateChars(cleaned, 80) : '记忆'
}

/** Map v2 legacy categories / aliases onto the canonical v3 detail kinds. */
const DETAIL_KIND_ALIASES = Object.freeze({
  bugfix: 'outcome',
  bug: 'outcome',
  fix: 'outcome',
  security: 'constraint',
  rule: 'constraint',
  requirement: 'constraint',
  preference: 'observation',
  fact: 'observation',
  state: 'observation',
  profile: 'observation',
  general: 'observation',
  note: 'observation',
  remember: 'observation',
  memory: 'observation',
  idea: 'observation',
  task: 'observation',
  progress: 'observation',
  context: 'observation',
  answer: 'observation',
  artifact: 'artifact',
  file: 'artifact',
  operator: 'operator-note',
  operatornote: 'operator-note',
})

export function mapDetailKind(raw, fallback = 'observation') {
  if (typeof raw !== 'string' || raw.trim().length === 0) return fallback
  const value = raw.trim().toLowerCase()
  if (DETAIL_KINDS.includes(value)) return value
  return DETAIL_KIND_ALIASES[value] ?? fallback
}

export function normalizeFiles(raw) {
  const out = []
  const byPath = new Map()
  for (const item of Array.isArray(raw) ? raw : []) {
    const rawPath = typeof item === 'string'
      ? item
      : (item !== null && typeof item === 'object' && typeof item.path === 'string' ? item.path : '')
    const path = rawPath.trim().replace(/\\/g, '/').slice(0, 200)
    if (path.length === 0) continue
    const action = item !== null && typeof item === 'object' && item.action === 'modified' ? 'modified' : 'read'
    const known = byPath.get(path)
    if (known !== undefined) {
      if (action === 'modified') known.action = 'modified'
      continue
    }
    if (out.length >= MAX_MEMORY_FILES) continue
    const entry = { path, action }
    byPath.set(path, entry)
    out.push(entry)
  }
  return out
}

function scrubTags(raw) {
  const source = Array.isArray(raw) ? raw : (typeof raw === 'string' && raw.length > 0 ? [raw] : [])
  const out = []
  for (const item of source) {
    if (typeof item !== 'string') continue
    const tag = stripPrivateSpans(item).text.trim().slice(0, 60)
    if (tag.length === 0) continue
    if (!out.includes(tag)) out.push(tag)
    if (out.length >= 30) break
  }
  return out
}

function normalizeLayers(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  const list = Array.isArray(raw) ? raw : String(raw).split(',')
  const out = []
  for (const item of list) {
    const layer = String(item ?? '').trim().toLowerCase()
    if (layer.length === 0) continue
    if (layer === 'all') return null
    if (!LAYERS.includes(layer)) throw toolError('invalid-filter', `unknown layer "${layer}" (expected ${LAYERS.join('|')})`)
    if (!out.includes(layer)) out.push(layer)
  }
  return out.length === 0 ? null : out
}

export function normalizeScopeArg(raw) {
  if (raw === undefined || raw === null || raw === '') return { level: 'global' }
  try {
    const allowed = ['global', 'workspace', 'project', 'unscoped']
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      && raw.level !== undefined && raw.level !== null && raw.level !== ''
      && (typeof raw.level !== 'string' || !allowed.includes(raw.level))) {
      throw new Error(`unknown scope level: ${raw.level}`)
    }
    if (typeof raw === 'string' && !allowed.includes(raw)) throw new Error(`unknown scope level: ${raw}`)
    return normalizeScope(raw)
  } catch (error) {
    throw toolError('invalid-scope', `invalid scope: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Fill the missing path/remote of a `workspace` / `project` scope from the
 * current session scope context. Explicit scope values are preserved. A scope
 * that still cannot be resolved is rejected instead of being stored in a form
 * that never matches any session (R2).
 */
export function fillRememberScope(scope, scopeCtx = {}) {
  const normalized = scope === null || scope === undefined ? { level: 'global' } : scope
  if (normalized.level === 'workspace') {
    if (typeof normalized.path === 'string' && normalized.path.length > 0) return normalized
    const workspace = typeof scopeCtx?.workspace === 'string' ? scopeCtx.workspace.trim() : ''
    if (workspace.length > 0) return normalizeScope({ level: 'workspace', path: workspace })
    throw toolError('invalid-scope', 'workspace scope requires a path; pass scope.path or use a session with a workspace cwd')
  }
  if (normalized.level === 'project') {
    if ((typeof normalized.path === 'string' && normalized.path.length > 0)
      || (typeof normalized.remote === 'string' && normalized.remote.length > 0)) return normalized
    const project = scopeCtx?.project
    const root = typeof project === 'string' ? project : (project !== null && project !== undefined && typeof project === 'object' ? project.root : '')
    const remote = project !== null && project !== undefined && typeof project === 'object' ? project.remote : ''
    if (typeof root === 'string' && root.trim().length > 0) {
      return normalizeScope({
        level: 'project',
        path: root,
        ...(typeof remote === 'string' && remote.trim().length > 0 ? { remote } : {}),
      })
    }
    if (typeof remote === 'string' && remote.trim().length > 0) return normalizeScope({ level: 'project', remote })
    throw toolError('invalid-scope', 'project scope requires a path or remote; pass scope.path/scope.remote or use a session with a project root/remote')
  }
  return normalized
}

/**
 * Shared direct remember write for `/remember`, the page button and the bridge
 * `remember` action: writes ONE primary L1 detail as user/operator evidence,
 * requires no capture token (the user is the actor), scrubs `<private>`, and
 * fills workspace/project scope from `input.scopeCtx` when no path was given.
 */
export async function writeRememberEntry({ repo, input = {}, now = Date.now(), reason = 'ui:remember', createdBy = 'operator' } = {}) {
  if (repo === null || repo === undefined || typeof repo !== 'object' || typeof repo.commit !== 'function') {
    throw toolError('store-unavailable', 'v3 memory store is not ready')
  }
  const body = input ?? {}
  const contentScrubbed = stripPrivateSpans(body.content ?? '')
  const content = contentScrubbed.text
  if (content.length === 0) {
    throw toolError(
      'content-empty',
      contentScrubbed.removed > 0
        ? 'content is empty after removing <private> spans — nothing to store'
        : 'content is required',
    )
  }
  if (content.length > REMEMBER_MAX_CHARS) {
    throw toolError('content-too-long', `content is too long (${content.length} chars; max ${REMEMBER_MAX_CHARS})`)
  }
  const quoteRaw = typeof body?.quote === 'string' ? body.quote.trim() : ''
  let quote = quoteRaw.length > 0 ? stripPrivateSpans(quoteRaw).text : content
  if (quote.length === 0) quote = content
  const kind = mapDetailKind(body?.kind ?? body?.category, 'observation')
  const scope = fillRememberScope(normalizeScopeArg(body?.scope), body?.scopeCtx ?? {})
  const tags = scrubTags(body?.tags)
  const files = normalizeFiles(body?.files)
  const sessionId = typeof body?.sessionId === 'string' && body.sessionId.trim().length > 0
    ? body.sessionId.trim().slice(0, 200)
    : null
  const titleHint = typeof body?.title === 'string' ? stripPrivateSpans(body.title).text : ''
  const title = deriveDetailTitle(content, titleHint)

  let created = null
  let result
  try {
    result = await repo.commit((draft, c) => {
      const detail = makeDetail({
        title,
        kind,
        content,
        evidenceGrade: 'primary',
        source: { actor: 'user', at: nowIso(c.now), ...(sessionId !== null ? { sessionId } : {}) },
        scope,
        tags,
        quote,
        files: files.length > 0 ? files : undefined,
      }, {
        revision: c.revision + 1,
        now: c.now,
        generatedBy: { kind: 'operator', sessionId, dreamId: null },
      })
      created = detail
      draft.details.push(detail)
    }, { reason, createdBy })
  } catch (error) {
    if (error?.code === 'stale-revision') throw error
    throw error
  }
  return {
    ok: true,
    id: created.id,
    revision: result.revision,
    changed: result.changed === true,
    layer: 'detail',
    item: {
      id: created.id,
      layer: 'detail',
      title: created.title,
      kind: created.kind,
      status: created.status,
      evidenceGrade: created.evidenceGrade,
      content: created.content,
      quote: created.quote,
      scope: created.scope,
      tags: created.tags,
      files: created.files ?? [],
      sessionId,
      createdAt: created.createdAt,
    },
    record: created,
    redacted: contentScrubbed.removed,
  }
}

function normalizeStatusArg(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  if (Array.isArray(raw)) return raw.map((item) => String(item)).filter((item) => item.length > 0)
  return String(raw)
}

// ---------------------------------------------------------------------------
// setup
// ---------------------------------------------------------------------------

/**
 * Register the v3 tools on `ctx.tools`.
 *
 * @param {object} options
 * @param {object} options.ctx host plugin context (needs `tools.register`)
 * @param {() => Promise<object>|object} options.getRepo repository accessor
 * @param {() => Promise<object>|object} options.getConfig config accessor
 * @param {() => Promise<object>|object} options.getRuntime runtime facade accessor
 */
export function setupV3Tools({ ctx, getRepo, getConfig, getRuntime } = {}) {
  if (ctx === undefined || ctx === null || ctx.tools === undefined || typeof ctx.tools.register !== 'function') {
    throw new Error('setupV3Tools: ctx.tools.register is required')
  }

  const noteStore = createNoteStore()

  function attachRuntimeNotes(runtime) {
    if (runtime === null || runtime === undefined || typeof runtime !== 'object') return noteStore
    if (runtime.notes === undefined || runtime.notes === null || typeof runtime.notes.add !== 'function') {
      runtime.notes = noteStore
    }
    const active = runtime.notes
    if (typeof runtime.getNotes !== 'function') {
      runtime.getNotes = (sessionId) => active.get(sessionId)
    }
    if (typeof runtime.clearNotes !== 'function') {
      runtime.clearNotes = (sessionId) => active.clear(sessionId)
    }
    return active
  }

  // Eagerly wire notes when the runtime is already available synchronously;
  // capture/event adapters can call runtime.getNotes(sessionId) right away.
  try {
    if (typeof getRuntime === 'function') {
      const eager = getRuntime()
      if (eager !== null && eager !== undefined && typeof eager.then !== 'function') attachRuntimeNotes(eager)
    }
  } catch {
    /* runtime accessor can throw before the plugin is ready; lazily retry */
  }

  async function state() {
    const rawConfig = typeof getConfig === 'function' ? await getConfig() : getConfig
    const config = ensureConfig(rawConfig ?? {})
    // Preserve the subagent switch on already-normalised configs (and on raw
    // configs whose extra field normalizeConfig would otherwise drop).
    if (
      config.subagentMemoryReadOnly === undefined &&
      rawConfig !== null && typeof rawConfig === 'object' &&
      typeof rawConfig.subagentMemoryReadOnly === 'boolean'
    ) {
      config.subagentMemoryReadOnly = rawConfig.subagentMemoryReadOnly
    }
    if (config.subagentMemoryReadOnly === undefined) config.subagentMemoryReadOnly = true
    const repo = typeof getRepo === 'function' ? await getRepo() : getRepo
    if (repo === null || repo === undefined) throw toolError('store-unavailable', 'v3 memory store is not ready')
    const runtime = (typeof getRuntime === 'function' ? await getRuntime() : getRuntime) ?? {}
    attachRuntimeNotes(runtime)
    return { config, repo, runtime }
  }

  function sessionOf(runtime, agent) {
    if (typeof runtime?.sessionIdOf === 'function') {
      try {
        const sid = runtime.sessionIdOf(agent)
        if (typeof sid === 'string' && sid.length > 0) return sid
      } catch { /* fall through */ }
    }
    return defaultSessionId(ctx, agent)
  }

  function scopeCtxOf(runtime, agent) {
    if (typeof runtime?.scopeContextOf === 'function') {
      try {
        const scopeCtx = runtime.scopeContextOf(agent)
        if (scopeCtx !== null && typeof scopeCtx === 'object') return scopeCtx
      } catch { /* fall through */ }
    }
    return scopeContextFromAgent(agent)
  }

  function pinInfoOf(runtime, sessionId) {
    const pins = runtime?.pins
    let pinnedRevision = null
    if (pins !== null && pins !== undefined && typeof pins.get === 'function' && sessionId) {
      try {
        const pin = pins.get(sessionId)
        if (pin !== null && pin !== undefined && Number.isFinite(Number(pin.revision))) pinnedRevision = Number(pin.revision)
      } catch { /* pins are advisory for annotation */ }
    }
    return pinnedRevision
  }

  function annotatePin(runtime, sessionId, revision) {
    const pinnedRevision = pinInfoOf(runtime, sessionId)
    return {
      pinnedRevision,
      newerThanPin: pinnedRevision !== null && Number.isFinite(Number(revision)) && Number(revision) > pinnedRevision,
    }
  }

  // -------------------------------------------------------------------------
  // remember (shared by save_memory compat)
  // -------------------------------------------------------------------------

  async function rememberCore({ args, exec, toolName, keyPointHint = '' }) {
    const { config, repo, runtime } = await state()
    const agent = exec?.agent
    assertMemoryWritable(config, agent, toolName)

    const tokenId = typeof args?.captureRequestId === 'string' ? args.captureRequestId.trim() : ''
    if (tokenId.length === 0) {
      throw toolError(
        'not-user-request',
        `${toolName} requires a plugin-issued captureRequestId from an explicit user memory request `
        + '(user said "记住…", /remember, or the page button). Do not mint or guess one; if the user did not '
        + 'explicitly ask to remember, do not write. Ask the user to use /remember or the page button instead.',
      )
    }

    const contextSessionId = sessionOf(runtime, agent)
    const requestedSessionId = typeof args?.sessionId === 'string' && args.sessionId.trim().length > 0
      ? args.sessionId.trim()
      : null
    const tokenRow = repo.getCaptureRequest(tokenId)
    if (tokenRow === null || tokenRow === undefined) {
      throw toolError('not-user-request', `${toolName}: unknown captureRequestId (not issued by this plugin)`)
    }
    // Cross-session guard: the token is bound to the session that issued it.
    if (contextSessionId !== null && tokenRow.sessionId !== contextSessionId) {
      throw toolError('not-user-request', `${toolName}: captureRequestId is bound to a different session`)
    }
    if (requestedSessionId !== null && requestedSessionId !== tokenRow.sessionId) {
      throw toolError('not-user-request', `${toolName}: captureRequestId is bound to a different session`)
    }
    if (contextSessionId === null && requestedSessionId === null) {
      throw toolError('not-user-request', `${toolName}: cannot determine the current session for this captureRequestId`)
    }
    const sessionId = tokenRow.sessionId
    const now = Date.now()
    if (tokenRow.usedAt !== null && tokenRow.usedAt !== undefined) {
      throw toolError('not-user-request', `${toolName}: captureRequestId was already used (one-time token)`)
    }
    if (Number(tokenRow.expiresAt) <= now) {
      throw toolError('not-user-request', `${toolName}: captureRequestId has expired; ask the user to re-issue it`)
    }

    // ---- content / quote / locator verification ---------------------------
    const scrubbedContent = stripPrivateSpans(args?.content ?? '')
    const content = scrubbedContent.text
    if (content.length === 0) {
      throw toolError(
        'content-empty',
        scrubbedContent.removed > 0
          ? `${toolName}: content is empty after removing <private> spans — nothing to store`
          : `${toolName}: content is required`,
      )
    }

    const rawQuote = typeof args?.quote === 'string' ? args.quote.trim() : ''
    let quoteMatches = false
    if (rawQuote.length > 0) {
      // Token ledger stores only hashes of the public (private-stripped)
      // message; a quote is valid when it is the full message, a sentence or a
      // clause. There is no raw-message substring fallback anymore.
      const quoteHash = hashNormalizedText(stripPrivateSpans(rawQuote).text)
      quoteMatches = (tokenRow.messageHash !== null && tokenRow.messageHash === quoteHash)
        || (Array.isArray(tokenRow.quoteHashes) && tokenRow.quoteHashes.includes(quoteHash))
      if (!quoteMatches) {
        throw toolError(
          'not-user-request',
          `${toolName}: quote does not match the user message bound to captureRequestId (quote must be a verbatim '
          + 'sentence/clause of that message)`,
        )
      }
    }

    let messageSeq = null
    let seqMatches = false
    if (args?.messageSeq !== undefined && args?.messageSeq !== null && args?.messageSeq !== '') {
      if (!Number.isInteger(args.messageSeq) || args.messageSeq < 0) {
        throw toolError('not-user-request', `${toolName}: messageSeq must be a non-negative integer`)
      }
      if (Number.isInteger(tokenRow.messageSeq) && tokenRow.messageSeq === args.messageSeq) {
        messageSeq = args.messageSeq
        seqMatches = true
      } else {
        throw toolError('not-user-request', `${toolName}: messageSeq does not match the user message bound to captureRequestId`)
      }
    }

    let messageHash = null
    let hashMatches = false
    if (typeof args?.messageHash === 'string' && args.messageHash.length > 0) {
      if (tokenRow.messageHash !== null && tokenRow.messageHash === args.messageHash) {
        messageHash = args.messageHash
        hashMatches = true
      } else {
        throw toolError('not-user-request', `${toolName}: messageHash does not match the user message bound to captureRequestId`)
      }
    }

    if (!quoteMatches && !seqMatches && !hashMatches) {
      throw toolError(
        'not-user-request',
        `${toolName}: remember must cite the bound user message with a verbatim quote or messageSeq (messageRef)`,
      )
    }

    // Primary evidence needs a locator the validator accepts: the matched user
    // quote (after <private> scrubbing) or the bound message seq. A bare
    // messageHash is verification without a stored locator -> checkpoint.
    const storedQuote = rawQuote.length > 0 ? stripPrivateSpans(rawQuote).text : ''
    // P1-2: the bound user message is the source of primary evidence. A valid
    // quote/seq only proves *which* message was meant; it must not launder
    // arbitrary model-authored content into a primary user detail.
    if (!contentGroundedInBoundMessage(content, storedQuote, tokenRow)) {
      throw toolError(
        'content-not-grounded',
        `${toolName}: content is not grounded in the user message bound to captureRequestId; `
        + 'content must be verbatim user wording that is covered by the quote (or equal the whole message / one of its sentences or clauses). '
        + 'Rephrased summaries are not user evidence: use the user\'s own words, or use /remember so the user writes the memory directly.',
      )
    }
    const evidenceGrade = (storedQuote.length > 0 || seqMatches) ? 'primary' : 'checkpoint'

    const kind = mapDetailKind(args?.kind ?? args?.category, 'observation')
    // R2: workspace/project scope without an explicit path/remote is filled
    // from the current session scope context; unresolved scopes are rejected
    // instead of being stored in a form that never matches a session.
    const scope = fillRememberScope(normalizeScopeArg(args?.scope), scopeCtxOf(runtime, agent))
    const tags = scrubTags(args?.tags)
    const files = normalizeFiles(args?.files)
    const title = deriveDetailTitle(content, keyPointHint)
    const at = nowIso(now)

    const source = { actor: 'user', at, sessionId }
    if (seqMatches) source.seq = messageSeq
    if (hashMatches) source.messageHash = messageHash
    if (typeof args?.turn === 'number' && Number.isInteger(args.turn)) source.turn = args.turn

    const fields = {
      title,
      kind,
      content,
      evidenceGrade,
      source,
      scope,
      tags,
      quote: storedQuote.length > 0 ? storedQuote : undefined,
      files: files.length > 0 ? files : undefined,
    }
    if (seqMatches) fields.messageSeq = messageSeq

    let createdId = null
    let result
    try {
      result = await repo.commit((draft, c) => {
        const detail = makeDetail(fields, {
          revision: c.revision + 1,
          now: c.now,
          id: newId('detail', { now: c.now }),
          generatedBy: { kind: 'agent', sessionId, dreamId: null },
        })
        createdId = detail.id
        draft.details.push(detail)
      }, {
        token: {
          id: tokenId,
          sessionId,
          ...(quoteMatches ? { quote: rawQuote } : {}),
          ...(seqMatches ? { messageSeq } : {}),
          ...(hashMatches ? { messageHash } : {}),
        },
        reason: `${toolName}:${kind}`,
        createdBy: 'agent',
      })
    } catch (error) {
      const code = error?.code
      if (code === 'not-user-request') {
        throw toolError('not-user-request', `${toolName}: captureRequestId is invalid, expired, already used, or does not match this session/message (${error.message})`)
      }
      if (code === 'stale-revision') {
        throw toolError('stale-revision', `${toolName}: the store changed while writing; retry with a fresh captureRequestId if still valid`)
      }
      throw error
    }

    // L1 is not injected, so the snapshot text is unchanged; still let the
    // runtime recompute its latest revision cache when it exposes that hook.
    try { if (typeof runtime?.refreshSnapshot === 'function') await runtime.refreshSnapshot() } catch { /* best effort */ }
    const pin = annotatePin(runtime, sessionId, result.revision)
    return {
      ok: true,
      stored: true,
      tool: toolName,
      id: createdId,
      layer: 'detail',
      revision: result.revision,
      changed: result.changed === true,
      sessionId,
      kind,
      evidenceGrade,
      title,
      content,
      tags,
      scope,
      ...(files.length > 0 ? { files } : {}),
      ...(storedQuote.length > 0 ? { quote: storedQuote } : {}),
      ...(seqMatches ? { messageSeq } : {}),
      redacted: scrubbedContent.removed,
      keyPointHint: keyPointHint.length > 0 ? 'used-as-title-hint-only' : undefined,
      ...pin,
    }
  }

  const rememberTool = defineTool({
    name: 'remember',
    description: [
      'Save ONE first-hand L1 detail (详细情报) that the user explicitly asked to remember.',
      'Use ONLY when the user said "记住/请记住/别忘/remember this…" or used /remember or the page button, AND the plugin',
      'gave you a one-time captureRequestId for that message. Pass that captureRequestId plus a verbatim `quote` from the',
      'user message (or its `messageSeq`). `content` must itself be verbatim user wording covered by that quote (or equal the',
      'whole message / one of its sentences or clauses); rewritten summaries are rejected with `content-not-grounded` — use',
      'the user\'s own words, or tell the user to use /remember. Without a valid token the call is rejected with `not-user-request` and nothing is',
      'written. `remember` writes only L1 (evidence), never L2/L3/L4; those are produced by review/dream. Do not write',
      'ordinary conversation, guesses, progress notes or next-step plans as memories; use `note` for work drafts.',
    ].join(' '),
    parameters: {
      content: { type: 'string', required: true, description: 'The memory content to store as an L1 detail, in the user\'s own verbatim words. It must be grounded in the bound user message: covered by `quote`, or equal the whole message / one of its sentences or clauses. `<private>…</private>` spans are removed before storing.' },
      captureRequestId: { type: 'string', required: true, description: 'One-time token issued by the plugin for this explicit user memory request (from the runtime context). Never invent or guess one.' },
      kind: { type: 'string', description: 'Optional L1 detail kind: observation | decision | constraint | failure | outcome | correction | artifact | operator-note | checkpoint. Defaults to observation.' },
      quote: { type: 'string', description: 'A verbatim sentence/clause from the user message bound to captureRequestId. Required unless messageSeq/messageHash is given.' },
      messageSeq: { type: 'number', description: 'Seq of the user message bound to captureRequestId (alternative to quote).' },
      files: {
        type: 'array',
        description: 'Files this memory concerns (paths are full-text indexed).',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            action: { type: 'string', enum: ['read', 'modified'] },
          },
        },
      },
      scope: { type: 'string', description: 'Scope level global | workspace | project | unscoped, or a JSON object {level, path?, remote?}. Defaults to global.' },
      tags: { type: 'array', description: 'Optional tags.', items: { type: 'string' } },
      sessionId: { type: 'string', description: 'Optional explicit session id; must equal the session bound to captureRequestId and the current session.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      return rememberCore({ args: args ?? {}, exec: exec ?? {}, toolName: 'remember' })
    },
    presentCall() {
      return { card: 'generic', title: 'Remember', kind: 'write' }
    },
  })

  // -------------------------------------------------------------------------
  // note — session work draft (not a memory layer)
  // -------------------------------------------------------------------------

  const noteTool = defineTool({
    name: 'note',
    description: [
      'Write a short session work draft (e.g. a hypothesis, a plan, an in-progress detail). Notes are NOT memory:',
      'they live only in memory for this session, are never injected, never searchable via recall_memory, never enter',
      'lineage/export/backup, and vanish when the process exits. Only a successful compaction may feed them to',
      'capture-extract as non-primary context; `<private>` spans are removed. Use remember (with a captureRequestId)',
      'for things the user explicitly asked to keep.',
    ].join(' '),
    parameters: {
      content: { type: 'string', required: true, description: 'Draft text (≤4000 chars; a per-session ring keeps the latest 50 notes).' },
      sessionId: { type: 'string', description: 'Optional session id; must match the current session when one is known.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          noted: { type: 'boolean' },
          sessionId: { type: 'string' },
          count: { type: 'number' },
          chars: { type: 'number' },
          memoryLayer: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const { runtime } = await state()
      const agent = exec?.agent
      const contextSessionId = sessionOf(runtime, agent)
      const requested = typeof args?.sessionId === 'string' && args.sessionId.trim().length > 0 ? args.sessionId.trim() : null
      if (requested !== null && contextSessionId !== null && requested !== contextSessionId) {
        throw toolError('session-mismatch', `note: sessionId "${requested}" does not match the current session`)
      }
      const sessionId = requested ?? contextSessionId
      if (sessionId === null) {
        throw toolError('session-required', 'note: cannot determine the session; pass sessionId')
      }
      const scrubbed = stripPrivateSpans(args?.content ?? '')
      if (scrubbed.text.length === 0) {
        throw toolError('content-empty', scrubbed.removed > 0
          ? 'note: content is empty after removing <private> spans — nothing to note'
          : 'note: content is required')
      }
      const store = runtime.notes !== undefined && runtime.notes !== null && typeof runtime.notes.add === 'function'
        ? runtime.notes
        : noteStore
      // Clip before handing to a holder that may not enforce the char limit
      // (plugin.js installs a minimal holder before setupV3Tools runs).
      const clipped = truncateChars(scrubbed.text, NOTE_MAX_CHARS)
      const saved = store.add(sessionId, clipped, Date.now())
      if (saved === null) throw toolError('content-empty', 'note: content is empty after removing <private> spans')
      const count = typeof store.size === 'function' ? store.size(sessionId) : (typeof runtime.getNotes === 'function' ? runtime.getNotes(sessionId).length : 0)
      return {
        ok: true,
        noted: true,
        sessionId,
        count,
        chars: Array.from(saved).length,
        memoryLayer: false,
        redacted: scrubbed.removed,
      }
    },
    presentCall() {
      return { card: 'generic', title: 'Note (session draft)', kind: 'write' }
    },
  })

  // -------------------------------------------------------------------------
  // recall_memory
  // -------------------------------------------------------------------------

  async function invokeRecall(repo, params, scopeCtx) {
    let expand
    try {
      expand = await import('./retrieval/expand.js')
    } catch (error) {
      throw toolError('retrieval-unavailable', `recall_memory: retrieval modules are unavailable (${error instanceof Error ? error.message : String(error)})`)
    }
    if (typeof expand.recallMemory !== 'function') throw toolError('retrieval-unavailable', 'recall_memory: retrieval.recallMemory is unavailable')
    return expand.recallMemory(repo, params, scopeCtx)
  }

  const recallTool = defineTool({
    name: 'recall_memory',
    description: [
      'Search the four-layer memory store across sessions (latest committed revision). Returns cards (id, layer, title,',
      'status, kind, scope, tags, snippet/summary) — not whole histories; use get_memory({id}) to expand an object\'s',
      'evidence and lineage. Filters: query (full-text), layers, scope, status, tags, sessionId, limit, cursor. L1 details are',
      'not injected by default, so recall is how you find them. Results are annotated with whether they are newer than',
      'this session\'s pinned injection revision (`newerThanPin`).',
    ].join(' '),
    parameters: {
      query: { type: 'string', description: 'Full-text query (Chinese works with trigram FTS; short terms use LIKE).' },
      layers: { type: 'array', description: 'Optional layers: detail | key | experience | capability.', items: { type: 'string' } },
      scope: { type: 'string', description: "default (global + current workspace/project) | all | global | workspace | project | unscoped, or a JSON object." },
      status: { type: 'string', description: "Status filter; 'all' for any status. Defaults: L1 recorded|corrected, upper layers active." },
      tags: { type: 'array', description: 'Optional tag filter.', items: { type: 'string' } },
      sessionId: { type: 'string', description: 'Restrict to one session (L1 by source.sessionId; upper layers by any root detail session). Other sessions are excluded.' },
      limit: { type: 'number', description: 'Page size 1..100 (default 20).' },
      cursor: { type: 'number', description: 'Offset cursor from the previous response nextCursor.' },
      kind: { type: 'string', description: 'Optional exact kind filter (e.g. decision).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [
        { type: 'text', text: formatRecallText(value) },
        { type: 'text', text: JSON.stringify(value) },
      ],
    },
    async execute(args, exec) {
      const { runtime, repo } = await state()
      const agent = exec?.agent
      const sessionId = sessionOf(runtime, agent)
      const layers = normalizeLayers(args?.layers ?? args?.layer)
      const tags = Array.isArray(args?.tags) ? args.tags : (typeof args?.tags === 'string' && args.tags.length > 0 ? [args.tags] : [])
      const params = {}
      if (typeof args?.query === 'string' && args.query.trim().length > 0) params.query = args.query.trim()
      if (layers !== null) params.layers = layers
      if (args?.scope !== undefined && args?.scope !== null && args?.scope !== '') params.scope = args.scope
      const status = normalizeStatusArg(args?.status)
      if (status !== null) params.status = status
      if (typeof args?.sessionId === 'string' && args.sessionId.trim().length > 0) params.sessionId = args.sessionId.trim()
      if (tags.length > 0) params.tag = tags[0]
      if (typeof args?.kind === 'string' && args.kind.trim().length > 0) params.kind = args.kind.trim()
      if (args?.limit !== undefined && args?.limit !== null) params.limit = args.limit
      if (args?.cursor !== undefined && args?.cursor !== null) params.cursor = args.cursor
      const scopeCtx = scopeCtxOf(runtime, agent)
      const result = await invokeRecall(repo, params, scopeCtx)
      if (result === null || typeof result !== 'object') throw toolError('retrieval-failed', 'recall_memory: retrieval returned no result')
      const items = Array.isArray(result.items) ? result.items.map((item) => ({
        ...item,
        summary: item.summary ?? item.snippet ?? '',
      })) : []
      const pin = annotatePin(runtime, sessionId, result.revision)
      return {
        ...result,
        items,
        pinnedRevision: pin.pinnedRevision,
        newerThanPin: pin.newerThanPin,
        query: result.query ?? params.query ?? '',
      }
    },
    presentCall() {
      return { card: 'generic', title: 'Recall memories', kind: 'read' }
    },
  })

  // -------------------------------------------------------------------------
  // get_memory
  // -------------------------------------------------------------------------

  const getTool = defineTool({
    name: 'get_memory',
    description: [
      'Expand one memory object by ID at the latest committed revision: the object, direct evidence details, root L1',
      'evidence, source families, and children (objects derived from it). Always reads the latest revision and reports',
      'whether it is newer than this session\'s pinned injection revision (newerThanPin).',
    ].join(' '),
    parameters: {
      id: { type: 'string', required: true, description: 'Object id from recall_memory (d_/k_/e_/c_ prefix).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [
        { type: 'text', text: formatGetText(value) },
        { type: 'text', text: JSON.stringify(value) },
      ],
    },
    async execute(args, exec) {
      const { runtime, repo } = await state()
      const id = typeof args?.id === 'string' ? args.id.trim() : ''
      if (id.length === 0) throw toolError('invalid-input', 'get_memory: id is required')
      let expand
      try {
        expand = await import('./retrieval/expand.js')
      } catch (error) {
        throw toolError('retrieval-unavailable', `get_memory: retrieval modules are unavailable (${error instanceof Error ? error.message : String(error)})`)
      }
      if (typeof expand.getMemory !== 'function') throw toolError('retrieval-unavailable', 'get_memory: retrieval.getMemory is unavailable')
      const expanded = await expand.getMemory(repo, id)
      const sessionId = sessionOf(runtime, exec?.agent)
      if (expanded === null || expanded === undefined || expanded.found !== true) {
        return { found: false, id, revision: null, pinnedRevision: pinInfoOf(runtime, sessionId), newerThanPin: false }
      }
      const pin = annotatePin(runtime, sessionId, expanded.revision)
      return { ...expanded, id, ...pin }
    },
    presentCall() {
      return { card: 'generic', title: 'Get memory', kind: 'read' }
    },
  })

  // -------------------------------------------------------------------------
  // forget_memory (archive/suppress only; purge is operator-only)
  // -------------------------------------------------------------------------

  async function forgetViaRuntime(runtime, repo, payload) {
    if (typeof runtime?.forget === 'function') return runtime.forget(payload)
    const lifecycle = await import('./lifecycle.js')
    if (typeof lifecycle.forgetObject !== 'function') throw toolError('lifecycle-unavailable', 'forget_memory: lifecycle.forgetObject is unavailable')
    return lifecycle.forgetObject(repo, payload)
  }

  const forgetTool = defineTool({
    name: 'forget_memory',
    description: [
      'Forget a memory object by ID without deleting it. Default mode "suppress" tombstones the object and writes a durable',
      'hash/sourceRef suppression so it disappears from default recall/get/injection and capture/dream cannot recreate it.',
      'Mode "archive" is an explicit operator preserve mode: tombstones without writing suppressions (kept for audit, may be',
      're-extracted). This is a tombstone, not a hard delete.',
      'Privacy hard erase is operator-only via /memory purge (with confirmation) and is NOT available to the model:',
      'calling forget_memory with purge mode is rejected.',
    ].join(' '),
    parameters: {
      id: { type: 'string', required: true, description: 'Object id to forget (d_/k_/e_/c_).' },
      mode: { type: 'string', description: 'suppress (default; tombstone + durable suppression) or archive (explicit preserve, no suppression). Privacy purge is operator-only.' },
      reason: { type: 'string', description: 'Optional reason recorded in the audit trail.' },
      confirm: { type: 'boolean', description: 'Optional confirmation flag for suppress; never enables privacy purge.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const { config, repo, runtime } = await state()
      const agent = exec?.agent
      assertMemoryWritable(config, agent, 'forget_memory')
      const modeRaw = typeof args?.mode === 'string' && args.mode.trim().length > 0 ? args.mode.trim().toLowerCase() : 'suppress'
      if (modeRaw === 'purge' || modeRaw === 'erase' || modeRaw === 'hard-delete' || args?.purge === true) {
        throw toolError(
          'operator-only',
          'forget_memory: privacy hard erase is operator-only — it is not exposed to the model. '
          + 'Use mode "suppress" (default) or explicit "archive"; the user can run `/memory purge <id|text> --confirm` in the UI/command line.',
        )
      }
      if (modeRaw !== 'archive' && modeRaw !== 'suppress') {
        throw toolError('invalid-mode', `forget_memory: mode must be "archive" or "suppress" (got "${modeRaw}")`)
      }
      const objectId = typeof args?.id === 'string' && args.id.trim().length > 0
        ? args.id.trim()
        : (typeof args?.objectId === 'string' && args.objectId.trim().length > 0 ? args.objectId.trim() : '')
      if (objectId.length === 0) throw toolError('invalid-input', 'forget_memory: id is required')
      const reason = typeof args?.reason === 'string' ? stripPrivateSpans(args.reason).text.trim() : ''
      let result
      try {
        result = await forgetViaRuntime(runtime, repo, { objectId, mode: modeRaw, reason })
      } catch (error) {
        if (error instanceof ToolError) throw error
        throw toolError(error?.code ?? 'forget-failed', `forget_memory: ${error instanceof Error ? error.message : String(error)}`)
      }
      return { ok: result?.ok !== false, ...result, objectId, mode: modeRaw, layer: 'tombstone' }
    },
    presentCall() {
      return { card: 'generic', title: 'Forget memory', kind: 'write' }
    },
  })

  // -------------------------------------------------------------------------
  // save_memory — v2 compatibility adapter (same token gate, L1 only)
  // -------------------------------------------------------------------------

  const saveCompatTool = defineTool({
    name: 'save_memory',
    description: [
      'v2 compatibility name for `remember`. It now writes ONLY an L1 detail and is gated the same way: you must pass a',
      'plugin-issued captureRequestId from an explicit user memory request plus a verbatim quote or messageSeq. Old',
      'arguments: `keyPoint` is accepted only as a title hint — it does NOT create an L2 key; `profileUpdate`/',
      '`profileSection` are not supported by save_memory (ask the user to use /remember or the page to capture profile',
      'facts, which dream can then propose as L2). Prefer `remember`; both are equivalent writes.',
    ].join(' '),
    parameters: {
      content: { type: 'string', required: true, description: 'The memory content to store as an L1 detail.' },
      captureRequestId: { type: 'string', required: true, description: 'One-time token issued by the plugin for this explicit user memory request.' },
      quote: { type: 'string', description: 'Verbatim sentence/clause from the user message bound to captureRequestId.' },
      messageSeq: { type: 'number', description: 'Seq of the bound user message (alternative to quote).' },
      kind: { type: 'string', description: 'Optional L1 detail kind; legacy `category` is also accepted.' },
      category: { type: 'string', description: 'Legacy v2 category (mapped to an L1 kind; never an L2 category).' },
      keyPoint: { type: 'string', description: 'Legacy hint only: used for the L1 title, never written as L2.' },
      files: {
        type: 'array',
        description: 'Files this memory concerns.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            action: { type: 'string', enum: ['read', 'modified'] },
          },
        },
      },
      scope: { type: 'string', description: 'Scope level or JSON object; defaults to global.' },
      tags: { type: 'array', description: 'Optional tags.', items: { type: 'string' } },
      sessionId: { type: 'string', description: 'Optional session id; must match the current session and captureRequestId.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const rawHint = typeof args?.keyPoint === 'string' ? stripPrivateSpans(args.keyPoint).text.trim() : ''
      const kindRaw = args?.kind ?? args?.category
      return rememberCore({
        args: { ...(args ?? {}), kind: kindRaw },
        exec: exec ?? {},
        toolName: 'save_memory',
        keyPointHint: rawHint,
      })
    },
    presentCall() {
      return { card: 'generic', title: 'Save memory (v3 L1 compat)', kind: 'write' }
    },
  })

  // -------------------------------------------------------------------------
  // load_session_memory — v2 compatibility adapter (session L1 view)
  // -------------------------------------------------------------------------

  const loadSessionTool = defineTool({
    name: 'load_session_memory',
    description: [
      'v2 compatibility adapter: return the L1 (详细情报) view of ONE session — the detail records whose source.sessionId',
      'matches, newest first per the retrieval index. It is a read-only view; upper layers are searched with',
      'recall_memory instead. Pass sessionId from the memory index or recall_memory.',
    ].join(' '),
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Session id whose L1 details should be loaded.' },
      limit: { type: 'number', description: 'Max details (1..100, default 50).' },
      cursor: { type: 'number', description: 'Offset cursor.' },
      status: { type: 'string', description: "Status filter (default 'all' so recorded and corrected details are both shown)." },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [
        { type: 'text', text: formatSessionMemoryText(value) },
        { type: 'text', text: JSON.stringify(value) },
      ],
    },
    async execute(args, exec) {
      const { runtime, repo } = await state()
      const sid = typeof args?.sessionId === 'string' ? args.sessionId.trim() : ''
      if (sid.length === 0) throw toolError('invalid-input', 'load_session_memory: sessionId is required')
      const limit = Number.isFinite(Number(args?.limit)) ? Math.max(1, Math.min(100, Math.floor(Number(args.limit)))) : 50
      const cursor = Number.isFinite(Number(args?.cursor)) ? Math.max(0, Math.floor(Number(args.cursor))) : 0
      const status = normalizeStatusArg(args?.status) ?? 'all'
      let result
      try {
        result = await invokeRecall(repo, { sessionId: sid, layers: ['detail'], status, limit, cursor }, {})
      } catch (error) {
        if (error instanceof ToolError) throw error
        throw toolError(error?.code ?? 'retrieval-failed', `load_session_memory: ${error instanceof Error ? error.message : String(error)}`)
      }
      const cards = Array.isArray(result?.items) ? result.items : []
      // Expand cards to the full L1 records (content/quote/files) from the same
      // current revision the index metadata was built from.
      let byId = new Map()
      try {
        const current = await repo.readCurrent()
        byId = new Map((current.store.details ?? []).map((detail) => [detail.id, detail]))
      } catch { /* fall back to cards */ }
      const items = cards.map((card) => {
        const record = byId.get(card.id)
        return record === undefined ? { ...card } : { ...record, snippet: card.snippet, score: card.score, scoreParts: card.scoreParts }
      })
      const pin = annotatePin(runtime, sessionOf(runtime, exec?.agent), result?.revision)
      return {
        loaded: items.length > 0,
        sessionId: sid,
        count: items.length,
        total: result?.total ?? items.length,
        revision: result?.revision ?? null,
        nextCursor: result?.nextCursor ?? null,
        items,
        pinnedRevision: pin.pinnedRevision,
        newerThanPin: pin.newerThanPin,
      }
    },
    presentCall() {
      return { card: 'generic', title: 'Load session memory (L1 view)', kind: 'read' }
    },
  })

  const tools = {
    remember: rememberTool,
    note: noteTool,
    recall_memory: recallTool,
    get_memory: getTool,
    forget_memory: forgetTool,
    save_memory: saveCompatTool,
    load_session_memory: loadSessionTool,
  }

  for (const tool of Object.values(tools)) ctx.tools.register(tool)

  return {
    tools,
    notes: noteStore,
    getNotes: (sessionId) => noteStore.get(sessionId),
    clearNotes: (sessionId) => noteStore.clear(sessionId),
  }
}

// ---------------------------------------------------------------------------
// render helpers (pure; used by output.render and tests)
// ---------------------------------------------------------------------------

export function formatRecallText(result) {
  if (result === null || typeof result !== 'object') return 'recall_memory: no result'
  const items = Array.isArray(result.items) ? result.items : []
  const head = `recall_memory revision ${result.revision ?? '?'} · query ${JSON.stringify(result.query ?? '')} · ${result.total ?? items.length} hit(s)`
    + (result.newerThanPin === true ? ' · newer than session pin' : '')
  if (items.length === 0) return `${head}\n(no matches)`
  const lines = [head]
  for (const item of items.slice(0, 20)) {
    lines.push(`- [${item.layer}] ${item.id} · ${item.title} (${item.status})${item.summary ? ` — ${String(item.summary).replace(/\s+/g, ' ').slice(0, 160)}` : ''}`)
  }
  if (items.length > 20) lines.push(`… ${items.length - 20} more; use get_memory({id}) to expand.`)
  return lines.join('\n')
}

export function formatGetText(expanded) {
  if (expanded === null || typeof expanded !== 'object' || expanded.found !== true) {
    return `get_memory: not found${expanded?.id ? ` (${expanded.id})` : ''}`
  }
  const obj = expanded.object ?? {}
  const lines = [`[${expanded.layer}] ${obj.id ?? expanded.id} · revision ${expanded.revision ?? '?'} · ${obj.status ?? '?'}`, `title: ${obj.title ?? ''}`]
  if (obj.statement) lines.push(`statement: ${obj.statement}`)
  if (obj.content) lines.push(`content: ${obj.content}`)
  if (obj.principle) lines.push(`principle: ${obj.principle}`)
  const evidence = expanded.evidence ?? {}
  lines.push(`root L1 evidence: ${(evidence.rootDetailIds ?? []).join(', ') || '(none)'} · primary families: ${(evidence.primaryFamilies ?? []).join(', ') || '(none)'}`)
  const children = Array.isArray(expanded.children) ? expanded.children : []
  if (children.length > 0) lines.push(`children: ${children.map((child) => `${child.id}(${child.layer})`).join(', ')}`)
  if (expanded.pinnedRevision !== null && expanded.pinnedRevision !== undefined) lines.push(`pinned revision: ${expanded.pinnedRevision}${expanded.newerThanPin === true ? ' · this object is newer than pin' : ''}`)
  return lines.join('\n')
}

export function formatSessionMemoryText(view) {
  if (view === null || typeof view !== 'object') return 'load_session_memory: no result'
  const items = Array.isArray(view.items) ? view.items : []
  const lines = [`load_session_memory · session ${view.sessionId ?? '?'} · ${view.count ?? items.length}/${view.total ?? items.length} L1 detail(s) · revision ${view.revision ?? '?'}`]
  for (const item of items.slice(0, 30)) {
    lines.push(`- ${item.id} [${item.kind ?? 'observation'}/${item.evidenceGrade ?? 'checkpoint'}] ${item.title ?? ''}`)
    if (item.content) lines.push(`  ${String(item.content).replace(/\s+/g, ' ').slice(0, 240)}`)
  }
  if (items.length > 30) lines.push(`… ${items.length - 30} more`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// misc helpers exported for tests / other modules
// ---------------------------------------------------------------------------

/** Scope context from a DSH agent's cwd (same convention as src/commands.js). */
export function scopeContextFromAgent(agent) {
  const cwd = agent?.cwd ?? agent?.session?.header?.cwd ?? agent?.session?.cwd ?? null
  if (typeof cwd !== 'string' || cwd.length === 0) return {}
  return { workspace: cwd, project: { root: cwd } }
}

/** Expose the canonical tool names (tests assert no dream/consolidation tool). */
export const V3_TOOL_NAMES = Object.freeze([
  'remember', 'note', 'recall_memory', 'get_memory', 'forget_memory', 'save_memory', 'load_session_memory',
])

export { normalizeMemoryText }
