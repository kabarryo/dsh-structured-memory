/**
 * Shared search-filter normalisation for the v3 four-layer memory store.
 *
 * One filter specification is used by BOTH the SQL index path
 * (`compileSqlFilter`, alias `d` over the `docs` table) and the pure JS mirror
 * used by doctor/export/tests (`matchesFilter`). Keeping them next to each
 * other is what prevents a sessionId/layer/scope leak in one path while the
 * other path still filters correctly.
 *
 * Default policy (plan §4.4):
 *   scope  : global + workspace matching scopeCtx.workspace + project matching
 *            scopeCtx.project; `unscoped` is excluded unless scope === 'all' or
 *            explicitly requested.
 *   status : L1 -> recorded|corrected; upper layers -> active.
 *   session: L1 by source.sessionId; upper layers by ANY root L1 sessionId
 *            (docs.sessionIds stores root session ids for upper rows).
 */

import { LAYERS, SCOPE_LEVELS, scopeMatches } from '../schema/layers.js'
import { hiddenRecordIds, isSuppressed } from '../lifecycle.js'

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

function trimText(value) {
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

/** Mirrors layers.js `trimPath` (kept local so whitespace rules stay identical). */
function trimPath(value) {
  if (typeof value !== 'string') return ''
  let out = value.trim().replace(/\\/g, '/')
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
  return out
}

function normalizeLayers(raw) {
  if (raw === undefined || raw === null) return null
  let list
  if (Array.isArray(raw)) list = raw
  else if (typeof raw === 'string') {
    const text = raw.trim()
    if (text === '' || text.toLowerCase() === 'all') return null
    list = text.split(',')
  } else return null
  const out = []
  let sawEntry = false
  for (const item of list) {
    const layer = trimText(item).toLowerCase()
    if (layer === '') continue
    sawEntry = true
    if (layer === 'all') return null
    // Unknown layer names are ignored defensively; a filter that names only
    // unknown layers matches nothing (never silently widens to all layers).
    if (!LAYERS.includes(layer)) continue
    if (!out.includes(layer)) out.push(layer)
  }
  if (sawEntry && out.length === 0) return []
  return out
}

function normalizeScopeFilter(raw) {
  if (raw === undefined || raw === null) return 'default'
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (text === '' || text.toLowerCase() === 'default') return 'default'
    if (text.toLowerCase() === 'all') return 'all'
    if (SCOPE_LEVELS.includes(text.toLowerCase())) return { level: text.toLowerCase() }
    if (text.startsWith('{')) {
      try {
        return normalizeScopeFilter(JSON.parse(text))
      } catch {
        throw new Error(`invalid scope filter: ${raw}`)
      }
    }
    throw new Error(`unknown scope filter: ${raw}`)
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const level = raw.level === undefined || raw.level === null || raw.level === ''
      ? 'global'
      : String(raw.level).trim().toLowerCase()
    if (!SCOPE_LEVELS.includes(level)) throw new Error(`unknown scope level: ${raw.level}`)
    const out = { level }
    const path = trimPath(raw.path ?? raw.root ?? raw.repoRoot ?? '')
    if (path.length > 0) out.path = path
    const remote = typeof raw.remote === 'string' ? raw.remote.trim() : ''
    if (remote.length > 0) out.remote = remote
    return out
  }
  throw new Error('invalid scope filter')
}

function normalizeStatus(raw) {
  if (raw === undefined || raw === null) return 'default'
  if (Array.isArray(raw)) {
    const list = []
    for (const item of raw) {
      const status = trimText(item)
      if (status === '') continue
      if (status.toLowerCase() === 'all') return 'all'
      if (!list.includes(status)) list.push(status)
    }
    return list.length === 0 ? 'default' : list
  }
  const text = String(raw).trim()
  if (text === '') return 'default'
  if (text.toLowerCase() === 'default') return 'default'
  if (text.toLowerCase() === 'all') return 'all'
  const parts = text.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
  if (parts.length === 0) return 'default'
  if (parts.some((item) => item.toLowerCase() === 'all')) return 'all'
  return [...new Set(parts)]
}

function normalizeLimit(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(n)))
}

function normalizeCursor(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.floor(n)
}

function firstTag(raw) {
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const text = trimText(item)
      if (text.length > 0) return text
    }
    return null
  }
  const text = trimText(raw)
  return text.length > 0 ? text : null
}

/**
 * Normalise any raw search request into the single canonical filter shape.
 * Idempotent: normalising an already-normalised filter returns the same shape.
 *
 * @param {object} [raw]
 * @returns {{query:string, layers:string[]|null, scope:'default'|'all'|{level:string,path?:string,remote?:string},
 *   status:'default'|'all'|string[], sessionId:string|null, tag:string|null, kind:string|null,
 *   limit:number, cursor:number}}
 */
export function normalizeSearchFilter(raw = {}) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const queryRaw = source.query !== undefined ? source.query : (source.q !== undefined ? source.q : '')
  const statusRaw = source.status !== undefined ? source.status : 'default'
  return {
    query: trimText(queryRaw),
    layers: normalizeLayers(source.layers !== undefined ? source.layers : source.layer),
    scope: normalizeScopeFilter(source.scope),
    status: normalizeStatus(statusRaw),
    sessionId: trimText(source.sessionId) || null,
    tag: firstTag(source.tag !== undefined ? source.tag : (source.tags !== undefined ? source.tags : source.category)),
    kind: trimText(source.kind) || null,
    limit: normalizeLimit(source.limit),
    cursor: normalizeCursor(source.cursor !== undefined ? source.cursor : source.offset),
  }
}

function recordScope(scope) {
  const raw = scope ?? { level: 'global' }
  if (typeof raw === 'string') return { level: raw }
  if (raw !== null && typeof raw === 'object') return raw
  return { level: 'global' }
}

function recordScopeShape(record) {
  // Accept both store records (`scope: {level, path, remote}`) and docs rows
  // (`scopeLevel`, `scopePath`, `scopeRemote`) so the JS mirror can validate
  // the same rows the SQL index returns.
  if (record !== null && typeof record === 'object' && record.scope !== undefined) return recordScope(record.scope)
  if (record !== null && typeof record === 'object' && record.scopeLevel !== undefined) {
    const out = { level: record.scopeLevel }
    if (record.scopePath !== undefined && record.scopePath !== null && record.scopePath !== '') out.path = record.scopePath
    if (record.scopeRemote !== undefined && record.scopeRemote !== null && record.scopeRemote !== '') out.remote = record.scopeRemote
    return out
  }
  return { level: 'global' }
}

/**
 * Does one record scope satisfy a scope filter?
 *
 * @param {object} scope record.scope
 * @param {'default'|'all'|string|object|object} scopeFilter normalised filter.scope (or a whole filter object)
 * @param {{workspace?:string, project?:string|{root?:string,remote?:string}}} [scopeCtx]
 * @returns {boolean}
 */
export function scopeAllowed(scope, scopeFilter = 'default', scopeCtx = {}) {
  let raw = scopeFilter
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && raw.scope !== undefined
    && (raw.query !== undefined || raw.layers !== undefined || raw.status !== undefined || raw.limit !== undefined
      || raw.cursor !== undefined || raw.sessionId !== undefined || raw.tag !== undefined || raw.kind !== undefined)) {
    raw = raw.scope
  }
  const filter = normalizeScopeFilter(raw)
  const rec = recordScopeShape({ scope })
  const level = rec.level ?? 'global'
  const recPath = trimPath(rec.path ?? '')
  const recRemote = typeof rec.remote === 'string' ? rec.remote.trim() : ''

  if (filter === 'default') return scopeMatches(rec, scopeCtx ?? {})
  if (filter === 'all') return true

  switch (filter.level) {
    case 'global':
      return level === 'global'
    case 'unscoped':
      return level === 'unscoped'
    case 'workspace': {
      const want = trimPath(filter.path ?? scopeCtx?.workspace ?? '')
      return level === 'workspace' && want.length > 0 && recPath === want
    }
    case 'project': {
      const project = scopeCtx?.project
      const ctxRoot = trimPath(typeof project === 'string' ? project : (project?.root ?? ''))
      const ctxRemote = typeof project === 'object' && project !== null ? String(project.remote ?? '').trim() : ''
      const explicitPath = trimPath(filter.path ?? '')
      const explicitRemote = typeof filter.remote === 'string' ? filter.remote.trim() : ''
      // Explicit narrowing: an explicit path/remote replaces the context
      // fallback for that side (so {level:'project', remote:'git@b'} does NOT
      // also match the current project's root). Neither given -> use ctx.
      const wantPath = explicitPath.length > 0 ? explicitPath : (explicitRemote.length > 0 ? '' : ctxRoot)
      const wantRemote = explicitRemote.length > 0 ? explicitRemote : (explicitPath.length > 0 ? '' : ctxRemote)
      if (level !== 'project') return false
      if (wantPath.length > 0 && recPath === wantPath) return true
      if (wantRemote.length > 0 && recRemote === wantRemote) return true
      return false
    }
    default:
      return false
  }
}

function scopeSqlFor(filter, scopeCtx, clauses, params) {
  if (filter === 'all') return
  if (filter === 'default') {
    const ws = trimPath(scopeCtx?.workspace ?? '')
    const project = scopeCtx?.project
    const root = trimPath(typeof project === 'string' ? project : (project?.root ?? ''))
    const remote = typeof project === 'object' && project !== null ? String(project.remote ?? '').trim() : ''
    const ors = ["d.scopeLevel = 'global'"]
    if (ws.length > 0) {
      ors.push("(d.scopeLevel = 'workspace' AND d.scopePath = ?)")
      params.push(ws)
    }
    if (root.length > 0 || remote.length > 0) {
      const projectOrs = []
      if (root.length > 0) {
        projectOrs.push("(d.scopePath = ? AND d.scopePath <> '')")
        params.push(root)
      }
      if (remote.length > 0) {
        projectOrs.push("(d.scopeRemote = ? AND d.scopeRemote <> '')")
        params.push(remote)
      }
      ors.push(`(d.scopeLevel = 'project' AND (${projectOrs.join(' OR ')}))`)
    }
    clauses.push(`(${ors.join(' OR ')})`)
    return
  }
  switch (filter.level) {
    case 'global':
      clauses.push("d.scopeLevel = 'global'")
      return
    case 'unscoped':
      clauses.push("d.scopeLevel = 'unscoped'")
      return
    case 'workspace': {
      const want = trimPath(filter.path ?? scopeCtx?.workspace ?? '')
      if (want.length === 0) {
        clauses.push('1=0')
        return
      }
      clauses.push("(d.scopeLevel = 'workspace' AND d.scopePath = ?)")
      params.push(want)
      return
    }
    case 'project': {
      const project = scopeCtx?.project
      const ctxRoot = trimPath(typeof project === 'string' ? project : (project?.root ?? ''))
      const ctxRemote = typeof project === 'object' && project !== null ? String(project.remote ?? '').trim() : ''
      const explicitPath = trimPath(filter.path ?? '')
      const explicitRemote = typeof filter.remote === 'string' ? filter.remote.trim() : ''
      const wantPath = explicitPath.length > 0 ? explicitPath : (explicitRemote.length > 0 ? '' : ctxRoot)
      const wantRemote = explicitRemote.length > 0 ? explicitRemote : (explicitPath.length > 0 ? '' : ctxRemote)
      const ors = []
      if (wantPath.length > 0) {
        ors.push('(d.scopePath = ? AND d.scopePath <> \'\')')
        params.push(wantPath)
      }
      if (wantRemote.length > 0) {
        ors.push('(d.scopeRemote = ? AND d.scopeRemote <> \'\')')
        params.push(wantRemote)
      }
      if (ors.length === 0) {
        clauses.push('1=0')
        return
      }
      clauses.push(`(d.scopeLevel = 'project' AND (${ors.join(' OR ')}))`)
      return
    }
    default:
      clauses.push('1=0')
  }
}

/**
 * Compile the non-query part of a filter to a SQL WHERE fragment over the
 * `docs` table aliased as `d`. The query itself (FTS MATCH + LIKE) is added by
 * search.js; every non-query filter goes through here.
 *
 * @param {object} filter normalised or raw filter
 * @param {{workspace?:string, project?:string|{root?:string,remote?:string}}} [scopeCtx]
 * @returns {{where:string, params:any[]}}
 */
export function compileSqlFilter(filter, scopeCtx = {}, options = {}) {
  const f = normalizeSearchFilter(filter)
  const clauses = []
  const params = []

  // Tombstoned / suppressed records and their evidence-graph relatives are
  // hidden from every default search, regardless of status/layer filters.
  // `options.includeHidden` is an explicit operator/audit escape hatch (never
  // reachable through model tools).
  if (options?.includeHidden !== true) clauses.push('d.hidden = 0')

  if (f.layers !== null) {
    if (f.layers.length === 0) clauses.push('1=0')
    else {
      clauses.push(`d.layer IN (${f.layers.map(() => '?').join(', ')})`)
      params.push(...f.layers)
    }
  }

  if (f.status === 'default') {
    clauses.push("((d.layer = 'detail' AND d.status IN ('recorded', 'corrected')) OR (d.layer <> 'detail' AND d.status = 'active'))")
  } else if (f.status !== 'all') {
    if (f.status.length === 0) clauses.push('1=0')
    else {
      clauses.push(`d.status IN (${f.status.map(() => '?').join(', ')})`)
      params.push(...f.status)
    }
  }

  scopeSqlFor(f.scope, scopeCtx ?? {}, clauses, params)

  if (f.sessionId !== null) {
    const jsonExpr = "CASE WHEN json_valid(d.sessionIds) THEN d.sessionIds ELSE '[]' END"
    clauses.push(`((d.layer = 'detail' AND EXISTS (SELECT 1 FROM json_each(${jsonExpr}) je WHERE je.value = ?)) OR (d.layer <> 'detail' AND EXISTS (SELECT 1 FROM json_each(${jsonExpr}) je WHERE je.value = ?)))`)
    params.push(f.sessionId, f.sessionId)
  }

  if (f.tag !== null) {
    const jsonExpr = "CASE WHEN json_valid(d.tags) THEN d.tags ELSE '[]' END"
    clauses.push(`EXISTS (SELECT 1 FROM json_each(${jsonExpr}) je WHERE je.value = ?)`)
    params.push(f.tag)
  }

  if (f.kind !== null) {
    clauses.push('d.kind = ?')
    params.push(f.kind)
  }

  return { where: clauses.length > 0 ? clauses.join(' AND ') : '1=1', params }
}

function sessionIdsOf(record, { sessionIds = [] } = {}) {
  if (record?.layer === 'detail') {
    const own = record.source?.sessionId
    if (typeof own === 'string' && own.length > 0) return [own]
    if (Array.isArray(record.sessionIds)) return record.sessionIds.filter((item) => typeof item === 'string' && item.length > 0)
    return []
  }
  if (Array.isArray(sessionIds) && sessionIds.length > 0) return sessionIds
  if (Array.isArray(record?.sessionIds)) return record.sessionIds.filter((item) => typeof item === 'string' && item.length > 0)
  return []
}

/**
 * Pure JS mirror of `compileSqlFilter` + the query-independent part of a
 * search. Used by doctor/export validation and by tests that assert SQL and
 * JS agree on every filter dimension.
 *
 * @param {object} record store record (or a docs-shaped row)
 * @param {object} filter normalised or raw filter
 * @param {{workspace?:string, project?:string|{root?:string,remote?:string}}} [scopeCtx]
 * @param {{sessionIds?:string[]}} [context] root L1 session ids for upper layers
 * @returns {boolean}
 */
export function matchesFilter(record, filter, scopeCtx = {}, context = {}) {
  if (record === null || typeof record !== 'object') return false
  const f = normalizeSearchFilter(filter)
  const layer = record.layer

  if (context?.includeHidden !== true) {
    let hidden
    if (context?.hiddenIds instanceof Set) hidden = context.hiddenIds.has(record.id)
    else if (context?.store !== undefined && context?.store !== null) hidden = hiddenRecordIds(context.store).has(record.id)
    else {
      const suppressions = Array.isArray(context?.suppressions) ? context.suppressions : []
      hidden = record.tombstoned === true || isSuppressed({ suppressions }, record)
    }
    if (hidden) return false
  }

  if (f.layers !== null && !f.layers.includes(layer)) return false

  if (f.status === 'default') {
    if (layer === 'detail') {
      if (record.status !== 'recorded' && record.status !== 'corrected') return false
    } else if (record.status !== 'active') return false
  } else if (f.status !== 'all') {
    if (!f.status.includes(record.status)) return false
  }

  if (!scopeAllowed(recordScopeShape(record), f.scope, scopeCtx)) return false

  if (f.sessionId !== null) {
    const ids = sessionIdsOf(record, context)
    if (!ids.includes(f.sessionId)) return false
  }

  if (f.tag !== null) {
    const tags = Array.isArray(record.tags) ? record.tags : []
    if (!tags.includes(f.tag)) return false
  }

  if (f.kind !== null) {
    const kind = record.kind === undefined || record.kind === null ? '' : String(record.kind)
    if (kind !== f.kind) return false
  }

  return true
}
