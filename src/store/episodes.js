/**
 * Zone A episode store (`episodes/YYYY-MM/<sessionId>.jsonl`) (§2.1, §2.3, §4.1).
 *
 * Zero-barrier durable append log for session notes, compactions, opt-in harvests,
 * and imports. Every write is scrubbed, idempotent, and indexed into `episodes_fts`.
 */

import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { scrub } from '../privacy/scrub.js'
import { hashNormalized } from '../privacy/suppressions.js'
import { removeEpisodeIndex, upsertEpisodeIndex } from './fts.js'

export const EPISODE_SOURCES = Object.freeze(['note', 'user', 'compaction', 'harvest', 'import'])

function sanitizeSessionFileName(sessionId) {
  const raw = String(sessionId || 'unknown').trim()
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 120)
  return safe.length > 0 ? safe : 'unknown'
}

function monthBucket(iso) {
  const m = /^(\d{4}-\d{2})/.exec(String(iso || ''))
  return m ? m[1] : new Date().toISOString().slice(0, 7)
}

function episodeRelPath(sessionId, iso) {
  return `episodes/${monthBucket(iso)}/${sanitizeSessionFileName(sessionId)}.jsonl`
}

function safeEpisodeAbsPath(root, relPath) {
  const base = resolve(root, 'episodes')
  const full = resolve(root, relPath)
  if (!full.startsWith(`${base}/`) && full !== base) {
    throw new Error(`unsafe episode path: ${relPath}`)
  }
  return full
}

function normalizeList(items, limit = 24) {
  if (!Array.isArray(items)) return []
  const seen = new Set()
  const out = []
  for (const item of items) {
    const clean = String(item ?? '').trim().replace(/\\/g, '/')
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= limit) break
  }
  return out
}

function parseJsonlFile(absPath) {
  if (!existsSync(absPath)) return []
  const lines = readFileSync(absPath, 'utf8').split(/\r?\n/)
  const out = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try { out.push(JSON.parse(trimmed)) } catch { /* skip corrupt line */ }
  }
  return out
}

function rowToEpisode(row) {
  return {
    id: row.id,
    sessionId: row.session_id,
    at: row.at,
    source: row.source,
    kind: row.kind,
    projectSlug: row.project_slug || '',
    cwd: row.cwd || '',
    title: row.title,
    content: row.content,
    files: JSON.parse(row.files_json || '[]'),
    keywords: JSON.parse(row.keywords_json || '[]'),
    seqRange: row.seq_start !== null ? [row.seq_start, row.seq_end] : null,
    compactionId: row.compaction_id ?? null,
    trust: row.trust || 'standard',
    consolidatedRev: row.consolidated_rev ?? null,
    hidden: Boolean(row.hidden),
    filePath: row.file_path,
  }
}

/**
 * Append a new episode into Zone A (scrubbed, deduplicated, indexed in SQLite).
 */
export async function appendEpisode(coordinator, input) {
  const titleScrub = scrub(String(input?.title ?? ''))
  const contentScrub = scrub(String(input?.content ?? ''))
  if (titleScrub.fullyPrivate || contentScrub.fullyPrivate) {
    return { ok: false, reason: 'fully_private' }
  }
  const content = contentScrub.text
  const title = titleScrub.text || content.split(/\r?\n/)[0].slice(0, 80)
  if (!title && !content) {
    return { ok: false, reason: 'empty' }
  }

  const sessionId = String(input?.sessionId || 'default').trim()
  const source = EPISODE_SOURCES.includes(input?.source) ? input.source : 'note'
  const kind = String(input?.kind || (source === 'compaction' ? 'compaction' : 'note')).trim()
  const at = input?.at || new Date().toISOString()
  const projectSlug = String(input?.projectSlug || '').trim()
  const cwd = String(input?.cwd || '').trim()
  const files = normalizeList(input?.files)
  const keywords = normalizeList(input?.keywords, 32)
  const seqRange = Array.isArray(input?.seqRange) && input.seqRange.length >= 2
    ? [Number(input.seqRange[0]), Number(input.seqRange[1])]
    : null
  const compactionId = input?.compactionId ? String(input.compactionId).trim() : null
  const trust = String(input?.trust || (source === 'import' ? 'untrusted' : 'standard'))
  const consolidatedRev = input?.consolidatedRev ?? null
  const normHash = hashNormalized(`${title}\n${content}`)

  return coordinator.runExclusive(async () => {
    const { root, db } = coordinator
    let result = null

    coordinator._runInImmediateTx(() => {
      // Idempotency check: compaction by (sessionId, compactionId), others by (sessionId, normHash)
      if (compactionId) {
        const dup = db.prepare(
          'SELECT * FROM episodes_idx WHERE session_id = ? AND compaction_id = ? LIMIT 1',
        ).get(sessionId, compactionId)
        if (dup) {
          result = { ok: true, deduplicated: true, episode: rowToEpisode(dup) }
          return
        }
      } else if (normHash) {
        const dup = db.prepare(
          'SELECT * FROM episodes_idx WHERE session_id = ? AND norm_hash = ? AND hidden = 0 LIMIT 1',
        ).get(sessionId, normHash)
        if (dup) {
          result = { ok: true, deduplicated: true, episode: rowToEpisode(dup) }
          return
        }
      }

      const id = input?.id || `ep_${at.slice(0, 10).replace(/-/g, '')}_${randomBytes(4).toString('hex')}`
      const relPath = episodeRelPath(sessionId, at)
      const absPath = safeEpisodeAbsPath(root, relPath)
      mkdirSync(dirname(absPath), { recursive: true })

      const record = {
        id, sessionId, at, source, kind, projectSlug, cwd,
        title, content, files, keywords, seqRange, compactionId,
        trust, consolidatedRev,
      }
      appendFileSync(absPath, `${JSON.stringify(record)}\n`, 'utf8')
      upsertEpisodeIndex(db, { ...record, normHash, hidden: false }, relPath)
      result = {
        ok: true,
        deduplicated: false,
        redacted: titleScrub.redacted || contentScrub.redacted,
        hadPrivate: titleScrub.hadPrivate || contentScrub.hadPrivate,
        episode: { ...record, filePath: relPath },
      }
    })

    return result
  })
}

/** Read one episode by ID plus optional `around` (0..5) neighboring entries in the same session. */
export function readEpisode(coordinator, episodeId, { around = 0 } = {}) {
  const { db } = coordinator
  const row = db.prepare('SELECT * FROM episodes_idx WHERE id = ? AND hidden = 0').get(episodeId)
  if (!row) return null
  const target = rowToEpisode(row)
  const windowSize = Math.max(0, Math.min(5, Math.floor(Number(around) || 0)))
  if (windowSize === 0) return { episode: target, neighbors: [] }

  const timeline = db.prepare(
    'SELECT * FROM episodes_idx WHERE session_id = ? AND hidden = 0 ORDER BY at ASC, rowid ASC',
  ).all(row.session_id).map(rowToEpisode)

  const idx = timeline.findIndex((e) => e.id === episodeId)
  if (idx < 0) return { episode: target, neighbors: [] }
  const start = Math.max(0, idx - windowSize)
  const end = Math.min(timeline.length, idx + windowSize + 1)
  return { episode: target, neighbors: timeline.slice(start, end) }
}

/** List episodes with optional filters (project, session, unconsolidated only, source). */
export function listEpisodes(db, {
  projectSlug,
  sessionId,
  unconsolidatedOnly = false,
  source,
  includeHidden = false,
  limit = 50,
} = {}) {
  const clauses = []
  const params = []
  if (!includeHidden) clauses.push('hidden = 0')
  if (projectSlug !== undefined) { clauses.push('project_slug = ?'); params.push(projectSlug) }
  if (sessionId) { clauses.push('session_id = ?'); params.push(sessionId) }
  if (unconsolidatedOnly) clauses.push('consolidated_rev IS NULL')
  if (source) { clauses.push('source = ?'); params.push(source) }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)))
  const rows = db.prepare(`SELECT * FROM episodes_idx ${where} ORDER BY at DESC, rowid DESC LIMIT ?`).all(...params, safeLimit)
  return rows.map(rowToEpisode)
}

/** Mark episodes consolidated at `rev` in both SQLite and their on-disk JSONL files. */
export async function markEpisodesConsolidated(coordinator, episodeIds, rev) {
  if (!Array.isArray(episodeIds) || episodeIds.length === 0) return 0
  const idSet = new Set(episodeIds)
  return coordinator.runExclusive(async () => {
    const { root, db, atomicWriteFileSync } = coordinator
    let updated = 0
    coordinator._runInImmediateTx(() => {
      const affectedFiles = new Set()
      for (const id of idSet) {
        const row = db.prepare('SELECT file_path FROM episodes_idx WHERE id = ?').get(id)
        if (!row) continue
        db.prepare('UPDATE episodes_idx SET consolidated_rev = ? WHERE id = ?').run(rev, id)
        affectedFiles.add(row.file_path)
        updated += 1
      }
      for (const relPath of affectedFiles) {
        const abs = safeEpisodeAbsPath(root, relPath)
        const records = parseJsonlFile(abs)
        const next = records.map((r) => (idSet.has(r.id) ? { ...r, consolidatedRev: rev } : r))
        atomicWriteFileSync(abs, next.length > 0 ? `${next.map((r) => JSON.stringify(r)).join('\n')}\n` : '')
      }
    })
    return updated
  })
}

/** Soft-hide episodes (used by `/forget`; removed from FTS5 immediately). */
export function hideEpisodesLocked(db, episodeIds) {
  let count = 0
  for (const id of episodeIds) {
    const res = db.prepare('UPDATE episodes_idx SET hidden = 1 WHERE id = ? AND hidden = 0').run(id)
    if (res.changes > 0) {
      db.prepare('DELETE FROM episodes_fts WHERE id = ?').run(id)
      count += 1
    }
  }
  return count
}

/** Rebuild `episodes_idx` and `episodes_fts` from all on-disk `episodes/**\/*.jsonl` files. */
export function rebuildEpisodesIndexLocked(root, db) {
  db.exec('DELETE FROM episodes_fts; DELETE FROM episodes_idx;')
  const epRoot = join(root, 'episodes')
  if (!existsSync(epRoot)) return 0
  let count = 0
  const stack = [epRoot]
  while (stack.length > 0) {
    const dir = stack.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const rel = relative(root, full).replace(/\\/g, '/')
        for (const rec of parseJsonlFile(full)) {
          if (!rec?.id) continue
          const normHash = hashNormalized(`${rec.title ?? ''}\n${rec.content ?? ''}`)
          upsertEpisodeIndex(db, { ...rec, normHash, hidden: Boolean(rec.hidden) }, rel)
          count += 1
        }
      }
    }
  }
  return count
}

export { removeEpisodeIndex }
