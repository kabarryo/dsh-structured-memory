/**
 * Four minimal Agent tools (`memory_search`, `memory_read`, `memory_note`,
 * `memory_update`), optional backward-compatible aliases (`recall_memory`,
 * `get_memory`), subagent guard, and shared curated-memory mutation helpers (§4.1).
 */

import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { escapeMemoryContext, scrub, wrapMemoryContext } from '../privacy/scrub.js'
import { addSuppression, hashNormalized } from '../privacy/suppressions.js'
import {
  classifyMarkdownPath, parseMemoryMd, parseTopicMd, serializeMemoryMd, serializeTopicMd,
} from '../store/markdown.js'
import { appendEpisode, hideEpisodesLocked, readEpisode } from '../store/episodes.js'
import { searchMemory } from '../store/fts.js'
import { ensureProjectMeta, resolveProjectScope } from '../context/scope.js'

/** Detect delegated subagents (DSH 0.3.0-rc.2 `delegationDepthOf` + legacy fallbacks). */
export function isSubagentAgent(agent) {
  if (!agent || typeof agent !== 'object') return false
  const header = agent.session?.header ?? {}
  if (Number(header.delegationDepth) > 0) return true
  if (Number(agent.options?.subagentDepth) > 0) return true
  if (header.parentSessionId) return true
  if (agent.isSubagent === true) return true
  return false
}

function sanitizeTopicName(topic) {
  const clean = String(topic || 'notes').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  return clean || 'notes'
}

function resolveScopeFromToolCtx(toolCtx) {
  const agent = toolCtx?.agent ?? null
  const session = toolCtx?.session ?? agent?.session ?? null
  const sessionId = session?.id ?? agent?.id ?? ''
  const cwd = session?.header?.cwd ?? toolCtx?.cwd ?? ''
  const projectScope = cwd ? resolveProjectScope(cwd) : null
  return { agent, session, sessionId, cwd, projectScope }
}

/** Write a scrubbed user/curated fact into `MEMORY.md` or `topics/<topic>.md`. */
export async function rememberCurated({
  coordinator,
  injector,
  content,
  scope = 'project',
  projectScope = null,
  topic = '',
  pin = false,
  sourceRef = '',
  actor = 'user',
  now = new Date().toISOString(),
}) {
  const cleaned = scrub(String(content ?? ''))
  if (cleaned.fullyPrivate || !cleaned.text) {
    return { ok: false, reason: cleaned.fullyPrivate ? 'fully_private' : 'empty' }
  }

  const effectiveScope = scope === 'project' && projectScope?.slug ? 'project' : 'global'
  const basePrefix = effectiveScope === 'project' ? `projects/${projectScope.slug}` : 'global'
  if (effectiveScope === 'project') ensureProjectMeta(coordinator.root, projectScope, now)

  const id = `${topic ? 'top' : 'sec'}_${randomBytes(4).toString('hex')}`
  const commit = await coordinator.commitWrite({
    actor,
    summary: `Remember (${effectiveScope}${topic ? `/${topic}` : ''}) [${id}]: ${cleaned.text.slice(0, 60)}`,
    now,
  }, (tx) => {
    if (topic) {
      const safeTopic = sanitizeTopicName(topic)
      const rel = `${basePrefix}/topics/${safeTopic}.md`
      const existing = tx.readFile(rel) || ''
      const doc = parseTopicMd(existing, { scope: effectiveScope, topic: safeTopic, updated: now })
      doc.meta.updated = now
      const heading = cleaned.text.split(/\r?\n/)[0].slice(0, 80)
      doc.sections.push({
        id,
        heading,
        body: cleaned.text,
        updated: now.slice(0, 10),
        pinned: Boolean(pin),
        files: [],
        keywords: [],
        sources: sourceRef ? [sourceRef] : [],
        trust: 'user',
        humanEdit: false,
        hasMetaComment: true,
      })
      tx.writeFile(rel, serializeTopicMd(doc))

      // Ensure topic appears in MEMORY.md Topic Map
      const memRel = `${basePrefix}/MEMORY.md`
      const memDoc = parseMemoryMd(tx.readFile(memRel) || '', {
        scope: effectiveScope,
        project: effectiveScope === 'project' ? projectScope.slug : '',
        title: effectiveScope === 'project' ? `# Project Memory: ${projectScope.name}` : '# Global Memory',
        updated: now,
      })
      memDoc.meta.updated = now
      const mapPath = `topics/${safeTopic}.md`
      if (!memDoc.topicMap.some((t) => t.path === mapPath)) {
        memDoc.topicMap.push({ path: mapPath, description: `${safeTopic} (${doc.sections.length} 节)` })
        tx.writeFile(memRel, serializeMemoryMd(memDoc))
      }
      return { id, path: rel, scope: effectiveScope }
    }

    const memRel = `${basePrefix}/MEMORY.md`
    const doc = parseMemoryMd(tx.readFile(memRel) || '', {
      scope: effectiveScope,
      project: effectiveScope === 'project' ? projectScope.slug : '',
      title: effectiveScope === 'project' ? `# Project Memory: ${projectScope.name}` : '# Global Memory',
      updated: now,
    })
    doc.meta.updated = now
    const targetHash = hashNormalized(cleaned.text)
    const existingFact = doc.facts.find((f) => hashNormalized(f.text) === targetHash)
    if (existingFact) {
      if (pin) existingFact.pinned = true
      tx.writeFile(memRel, serializeMemoryMd(doc))
      return { id: existingFact.id, path: memRel, scope: effectiveScope, deduplicated: true }
    }
    doc.facts.push({
      id,
      text: cleaned.text,
      pinned: Boolean(pin),
      trust: 'user',
      humanEdit: false,
      rawComment: true,
    })
    tx.writeFile(memRel, serializeMemoryMd(doc))
    return { id, path: memRel, scope: effectiveScope, deduplicated: false }
  })

  if (injector) await injector.syncEpochAndWarm(projectScope?.rootPath || '')
  return { ok: true, revision: commit.revision, ...commit.result }
}

/** Forget matching curated sections/facts & episodes, add hash suppression, bump privacy_epoch. */
export async function forgetCurated({
  coordinator,
  injector,
  query = '',
  targetId = '',
  scope = 'all',
  projectSlug = '',
  actor = 'user',
  now = new Date().toISOString(),
}) {
  const cleanId = String(targetId || '').trim()
  const cleanQuery = String(query || '').trim()
  if (!cleanId && !cleanQuery) return { ok: false, reason: 'missing_target' }

  const secRows = cleanId
    ? coordinator.db.prepare('SELECT * FROM sections WHERE id = ?').all(cleanId)
    : searchMemory(coordinator.db, { query: cleanQuery, scope, projectSlug, source: 'curated', limit: 20 })
      .map((c) => coordinator.db.prepare('SELECT * FROM sections WHERE id = ?').get(c.id))
      .filter(Boolean)

  const epRows = cleanId
    ? coordinator.db.prepare('SELECT * FROM episodes_idx WHERE id = ? AND hidden = 0').all(cleanId)
    : searchMemory(coordinator.db, { query: cleanQuery, scope, projectSlug, source: 'episode', limit: 20 })
      .map((c) => coordinator.db.prepare('SELECT * FROM episodes_idx WHERE id = ? AND hidden = 0').get(c.id))
      .filter(Boolean)

  if (secRows.length === 0 && epRows.length === 0) {
    return { ok: false, reason: 'not_found', removed: 0 }
  }

  const byFile = new Map()
  for (const r of secRows) {
    const set = byFile.get(r.file_path) ?? new Set()
    set.add(r.id)
    byFile.set(r.file_path, set)
  }

  const commit = await coordinator.commitWrite({
    actor,
    summary: `Forget ${cleanId || cleanQuery.slice(0, 48)}`,
    now,
  }, (tx) => {
    let removed = 0
    for (const [relPath, idSet] of byFile.entries()) {
      const raw = tx.readFile(relPath)
      if (raw === null) continue
      const info = classifyMarkdownPath(relPath)
      if (!info) continue
      if (info.kind === 'memory') {
        const doc = parseMemoryMd(raw, { scope: info.scope, project: info.projectSlug })
        const before = doc.facts.length
        doc.facts = doc.facts.filter((f) => !idSet.has(f.id))
        removed += (before - doc.facts.length)
        doc.meta.updated = now
        tx.writeFile(relPath, serializeMemoryMd(doc))
      } else {
        const doc = parseTopicMd(raw, { scope: info.scope, topic: info.topic })
        const before = doc.sections.length
        doc.sections = doc.sections.filter((s) => !idSet.has(s.id))
        removed += (before - doc.sections.length)
        doc.meta.updated = now
        tx.writeFile(relPath, serializeTopicMd(doc))
      }
    }

    if (epRows.length > 0) {
      removed += hideEpisodesLocked(tx.db, epRows.map((e) => e.id))
    }

    const supTexts = [
      ...secRows.map((r) => r.body || r.heading),
      ...epRows.map((e) => `${e.title}\n${e.content}`),
      ...(cleanQuery ? [cleanQuery] : []),
    ]
    for (const txt of supTexts) {
      addSuppression(tx.db, { text: txt, scope, projectSlug, rev: tx.revision + 1, now })
    }
    tx.bumpPrivacyEpoch()
    return { removed }
  })

  if (injector) await injector.syncEpochAndWarm()
  return { ok: true, revision: commit.revision, privacyEpoch: commit.privacyEpoch, removed: commit.result?.removed ?? 0 }
}

/** Toggle `pinned` flag on a curated fact or topic section by ID. */
export async function setPinCurated({ coordinator, injector, targetId, pinned, actor = 'user', now = new Date().toISOString() }) {
  const row = coordinator.db.prepare('SELECT * FROM sections WHERE id = ?').get(String(targetId || '').trim())
  if (!row) return { ok: false, reason: 'not_found' }

  const commit = await coordinator.commitWrite({
    actor,
    summary: `${pinned ? 'Pin' : 'Unpin'} ${row.id}`,
    now,
  }, (tx) => {
    const raw = tx.readFile(row.file_path)
    if (raw === null) return { ok: false, reason: 'file_missing' }
    const info = classifyMarkdownPath(row.file_path)
    if (!info) return { ok: false, reason: 'invalid_path' }
    if (info.kind === 'memory') {
      const doc = parseMemoryMd(raw, { scope: info.scope, project: info.projectSlug })
      const fact = doc.facts.find((f) => f.id === row.id)
      if (!fact) return { ok: false, reason: 'not_found' }
      fact.pinned = Boolean(pinned)
      fact.rawComment = true
      doc.meta.updated = now
      tx.writeFile(row.file_path, serializeMemoryMd(doc))
    } else {
      const doc = parseTopicMd(raw, { scope: info.scope, topic: info.topic })
      const sec = doc.sections.find((s) => s.id === row.id)
      if (!sec) return { ok: false, reason: 'not_found' }
      sec.pinned = Boolean(pinned)
      sec.hasMetaComment = true
      doc.meta.updated = now
      tx.writeFile(row.file_path, serializeTopicMd(doc))
    }
    return { ok: true, id: row.id, pinned: Boolean(pinned) }
  })

  if (injector) await injector.syncEpochAndWarm()
  return { ...commit.result, revision: commit.revision }
}

function readTargetMemory(coordinator, target, { projectSlug = '', around = 0 } = {}) {
  const clean = String(target || '').trim()
  if (!clean) return { ok: false, error: 'target is required' }

  // 1. Episode ID (`ep_...`)
  const epRes = readEpisode(coordinator, clean, { around })
  if (epRes) {
    const ep = epRes.episode
    const lines = [`# Episode: ${ep.title} (${ep.id})`, `Date: ${ep.at} | Source: ${ep.source} | Kind: ${ep.kind}`]
    if (ep.files.length > 0) lines.push(`Files: ${ep.files.join(', ')}`)
    lines.push('', ep.content)
    if (epRes.neighbors.length > 1) {
      lines.push('', '## Session Timeline Neighbors')
      for (const n of epRes.neighbors) {
        const mark = n.id === ep.id ? ' (current)' : ''
        lines.push(`- [${n.id}] ${n.at.slice(0, 16)} ${n.title}${mark}`)
      }
    }
    return { ok: true, kind: 'episode', id: ep.id, text: wrapMemoryContext(lines.join('\n')) }
  }

  // 2. Curated section ID
  const sec = coordinator.db.prepare('SELECT * FROM sections WHERE id = ?').get(clean)
  if (sec) {
    const files = JSON.parse(sec.files_json || '[]')
    const sources = JSON.parse(sec.sources_json || '[]')
    const lines = [`# ${sec.heading} (${sec.id})`, `Path: ${sec.file_path} | Updated: ${sec.updated_at || 'unknown'}`]
    if (files.length > 0) lines.push(`Files: ${files.join(', ')}`)
    if (sources.length > 0) lines.push(`Sources: ${sources.join(', ')}`)
    lines.push('', sec.body)
    return { ok: true, kind: 'section', id: sec.id, path: sec.file_path, text: wrapMemoryContext(lines.join('\n')) }
  }

  // 3. Relative Markdown path (`topics/debugging.md`, `global/MEMORY.md`, `projects/<slug>/...`)
  const norm = clean.replace(/\\/g, '/').replace(/^\/+/, '')
  const candidates = []
  if (norm.startsWith('global/') || norm.startsWith('projects/')) {
    candidates.push(norm)
  } else {
    if (projectSlug) candidates.push(`projects/${projectSlug}/${norm}`)
    candidates.push(`global/${norm}`)
  }
  const base = resolve(coordinator.root)
  for (const rel of candidates) {
    const abs = resolve(base, rel)
    if (!abs.startsWith(`${base}/`) || !abs.endsWith('.md')) continue
    if (existsSync(abs)) {
      return { ok: true, kind: 'file', path: rel, text: wrapMemoryContext(readFileSync(abs, 'utf8')) }
    }
  }

  return { ok: false, error: `Memory target not found: ${escapeMemoryContext(clean)}` }
}

/** Register the 4 v4 tools (+ optional legacy aliases) on DSH `ctx.tools`. */
export function registerMemoryTools({ ctx, coordinator, injector, config, turnTracker }) {
  const disposers = []
  const reg = (def) => {
    const d = ctx.tools.register(defineTool(def))
    if (typeof d === 'function') disposers.push(d)
  }

  const execSearch = async (args = {}, toolCtx = {}) => {
    const { projectScope } = resolveScopeFromToolCtx(toolCtx)
    const results = searchMemory(coordinator.db, {
      query: args.query || '',
      scope: args.scope || 'project',
      projectSlug: projectScope?.slug || '',
      file: args.file || '',
      kind: args.kind || '',
      limit: args.limit ?? 10,
    })
    return { ok: true, count: results.length, results }
  }

  const execRead = async (args = {}, toolCtx = {}) => {
    const { projectScope } = resolveScopeFromToolCtx(toolCtx)
    return readTargetMemory(coordinator, args.target ?? args.id ?? args.path, {
      projectSlug: projectScope?.slug || '',
      around: args.around ?? 0,
    })
  }

  const jsonOutput = {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value) }],
  }

  reg({
    name: 'memory_search',
    description: 'Search project & global curated memory and session episodes.',
    parameters: {
      query: { type: 'string', description: 'Keywords, phrase, or short term.' },
      scope: { type: 'string', enum: ['project', 'global', 'all'] },
      file: { type: 'string', description: 'Relative file path filter.' },
      kind: { type: 'string' },
      limit: { type: 'number' },
    },
    output: jsonOutput,
    execute: execSearch,
  })

  reg({
    name: 'memory_read',
    description: 'Read full section, topic file, or episode (with optional neighbors).',
    parameters: {
      target: { type: 'string', required: true, description: 'Section ID, topic path, or episode ID.' },
      around: { type: 'number', description: 'Adjacent session episodes (0..5).' },
    },
    output: jsonOutput,
    execute: execRead,
  })

  reg({
    name: 'memory_note',
    description: 'Record a session note into episodes without altering curated MEMORY.md.',
    parameters: {
      title: { type: 'string', required: true },
      content: { type: 'string', required: true },
      kind: { type: 'string', enum: ['decision', 'bugfix', 'architecture', 'preference', 'gotcha'] },
      files: { type: 'array', items: { type: 'string' } },
      keywords: { type: 'array', items: { type: 'string' } },
    },
    output: jsonOutput,
    execute: async (args = {}, toolCtx = {}) => {
      const { agent, sessionId, cwd, projectScope } = resolveScopeFromToolCtx(toolCtx)
      if (isSubagentAgent(agent)) return { ok: false, code: 'subagent_readonly', error: 'Subagents have read-only memory access.' }
      if (projectScope) ensureProjectMeta(coordinator.root, projectScope)
      const res = await appendEpisode(coordinator, {
        sessionId: sessionId || 'default', source: 'note', kind: args.kind || 'note',
        projectSlug: projectScope?.slug || '', cwd, title: args.title, content: args.content,
        files: args.files, keywords: args.keywords,
      })
      if (res.ok && !res.deduplicated && injector) queueMicrotask(() => { injector.warmScope(cwd || '').catch(() => {}) })
      return res
    },
  })

  reg({
    name: 'memory_update',
    description: 'Remember, forget, pin, or unpin curated memory on an explicit user turn.',
    parameters: {
      action: { type: 'string', required: true, enum: ['remember', 'forget', 'pin', 'unpin'] },
      scope: { type: 'string', enum: ['project', 'global'] },
      topic: { type: 'string' },
      targetId: { type: 'string' },
      content: { type: 'string' },
    },
    output: jsonOutput,
    execute: async (args = {}, toolCtx = {}) => {
      const { agent, sessionId, projectScope } = resolveScopeFromToolCtx(toolCtx)
      if (isSubagentAgent(agent)) return { ok: false, code: 'subagent_readonly', error: 'Subagents have read-only memory access.' }
      const turnInfo = turnTracker?.getGenuineUserTurn?.(sessionId) ?? null
      if (!turnInfo) {
        return { ok: false, code: 'user_turn_required', error: 'memory_update requires an active genuine user turn; use memory_note for background notes.' }
      }
      const sourceRef = `session:${sessionId}#seq:${turnInfo.seq}`
      if (args.action === 'remember') {
        return rememberCurated({
          coordinator, injector, content: args.content, scope: args.scope || 'project',
          projectScope, topic: args.topic || '', pin: false, sourceRef, actor: 'agent-user-turn',
        })
      }
      if (args.action === 'forget') {
        return forgetCurated({
          coordinator, injector, query: args.content || '', targetId: args.targetId || '',
          scope: args.scope || 'all', projectSlug: projectScope?.slug || '', actor: 'agent-user-turn',
        })
      }
      if (args.action === 'pin' || args.action === 'unpin') {
        return setPinCurated({
          coordinator, injector, targetId: args.targetId || '', pinned: args.action === 'pin', actor: 'agent-user-turn',
        })
      }
      return { ok: false, code: 'invalid_action', error: `Unsupported action: ${String(args.action)}` }
    },
  })

  if (config?.legacyToolAliases !== false) {
    reg({
      name: 'recall_memory',
      description: 'Alias for memory_search.',
      parameters: { query: { type: 'string' }, scope: { type: 'string' }, file: { type: 'string' }, limit: { type: 'number' } },
      output: jsonOutput,
      execute: execSearch,
    })
    reg({
      name: 'get_memory',
      description: 'Alias for memory_read.',
      parameters: { target: { type: 'string' }, id: { type: 'string' }, around: { type: 'number' } },
      output: jsonOutput,
      execute: execRead,
    })
  }

  return () => { for (const d of disposers) { try { d() } catch { /* ignore */ } } }
}
