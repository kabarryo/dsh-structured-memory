/**
 * SQLite FTS5 indexing (`sections_fts` + `episodes_fts`) and progressive
 * hybrid search (§2.4, §4.1).
 *
 * Handles:
 * - Normal `>= 3` char queries via FTS5 `trigram` tokenizer (syntax-safe quoting);
 * - Short `< 3` char queries (e.g. `"v4"`, `"UI"`, `"锁"`) via automatic `LIKE` fallback;
 * - File-only queries (`{ file: 'src/plugin.js' }`);
 * - Synonym (`keywords`) and associated `files` as first-class indexed columns;
 * - Hybrid ranking: current project > global > other projects; curated + pinned boosts.
 */

import { extractSectionsFromFile } from './markdown.js'

function parseJsonArray(raw) {
  try {
    const arr = JSON.parse(raw || '[]')
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

function normPath(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '').trim()
}

/** Replace all indexed `sections` & `sections_fts` rows for a single curated Markdown file. */
export function syncFileSections(db, relPath, content) {
  const norm = normPath(relPath)
  const existing = db.prepare('SELECT id FROM sections WHERE file_path = ?').all(norm)
  for (const row of existing) {
    db.prepare('DELETE FROM sections_fts WHERE id = ?').run(row.id)
  }
  db.prepare('DELETE FROM sections WHERE file_path = ?').run(norm)

  const rows = extractSectionsFromFile(norm, content)
  const insSec = db.prepare(`
    INSERT OR REPLACE INTO sections
      (id, scope, project_slug, file_path, heading, body, files_json, keywords_json, sources_json, pinned, trust, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insFts = db.prepare(`
    INSERT INTO sections_fts (id, heading, body, keywords, files)
    VALUES (?, ?, ?, ?, ?)
  `)

  for (const r of rows) {
    const filesStr = (r.files ?? []).join(' ')
    const keywordsStr = (r.keywords ?? []).join(' ')
    insSec.run(
      r.id, r.scope, r.projectSlug ?? '', norm, r.heading, r.body,
      JSON.stringify(r.files ?? []), JSON.stringify(r.keywords ?? []), JSON.stringify(r.sources ?? []),
      r.pinned ? 1 : 0, r.trust || 'curated', r.updatedAt || '',
    )
    insFts.run(r.id, r.heading, r.body, keywordsStr, filesStr)
  }
  return rows.length
}

/** Remove all indexed sections belonging to a deleted Markdown file. */
export function removeFileSections(db, relPath) {
  const norm = normPath(relPath)
  const existing = db.prepare('SELECT id FROM sections WHERE file_path = ?').all(norm)
  for (const row of existing) {
    db.prepare('DELETE FROM sections_fts WHERE id = ?').run(row.id)
  }
  db.prepare('DELETE FROM sections WHERE file_path = ?').run(norm)
}

/** Upsert a single episode into `episodes_idx` and `episodes_fts`. */
export function upsertEpisodeIndex(db, ep, relPath) {
  db.prepare('DELETE FROM episodes_fts WHERE id = ?').run(ep.id)
  db.prepare(`
    INSERT OR REPLACE INTO episodes_idx
      (id, session_id, at, source, kind, project_slug, cwd, title, content, files_json, keywords_json,
       seq_start, seq_end, compaction_id, norm_hash, trust, consolidated_rev, hidden, file_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    ep.id,
    ep.sessionId,
    ep.at,
    ep.source || 'note',
    ep.kind || 'note',
    ep.projectSlug || '',
    ep.cwd || '',
    ep.title || '',
    ep.content || '',
    JSON.stringify(ep.files ?? []),
    JSON.stringify(ep.keywords ?? []),
    Array.isArray(ep.seqRange) ? (ep.seqRange[0] ?? null) : null,
    Array.isArray(ep.seqRange) ? (ep.seqRange[1] ?? null) : null,
    ep.compactionId ?? null,
    ep.normHash || '',
    ep.trust || 'standard',
    ep.consolidatedRev ?? null,
    ep.hidden ? 1 : 0,
    normPath(relPath),
  )
  if (!ep.hidden) {
    db.prepare(`
      INSERT INTO episodes_fts (id, title, content, keywords, files)
      VALUES (?, ?, ?, ?, ?)
    `).run(ep.id, ep.title || '', ep.content || '', (ep.keywords ?? []).join(' '), (ep.files ?? []).join(' '))
  }
}

export function removeEpisodeIndex(db, id) {
  db.prepare('DELETE FROM episodes_fts WHERE id = ?').run(id)
  db.prepare('DELETE FROM episodes_idx WHERE id = ?').run(id)
}

function escapeLike(s) {
  return s.replace(/[\\%_]/g, '\\$&')
}

function quoteFtsTerm(term) {
  return `"${term.replace(/"/g, '""')}"`
}

function tokenizeQuery(query) {
  return String(query ?? '')
    .trim()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
}

function matchesFileFilter(files, fileFilter) {
  if (!fileFilter) return true
  const needle = normPath(fileFilter).toLowerCase()
  if (!needle) return true
  return files.some((f) => {
    const nf = normPath(f).toLowerCase()
    return nf === needle || nf.endsWith(`/${needle}`) || nf.includes(needle)
  })
}

function makeSnippet(text, terms, maxLen = 200) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  const lower = clean.toLowerCase()
  let pos = -1
  for (const t of terms) {
    const idx = lower.indexOf(t.toLowerCase())
    if (idx >= 0 && (pos === -1 || idx < pos)) pos = idx
  }
  if (pos <= 40) return `${clean.slice(0, maxLen - 1)}…`
  const start = Math.max(0, pos - 40)
  const slice = clean.slice(start, start + maxLen - 2)
  return `…${slice}${start + maxLen - 2 < clean.length ? '…' : ''}`
}

function scopeClause(scope, projectSlug, colScope, colProject) {
  if (scope === 'global') return { sql: `${colScope} = 'global'`, params: [] }
  if (scope === 'project' && projectSlug) {
    return {
      sql: `(${colProject} = ? OR ${colScope} = 'global')`,
      params: [projectSlug],
    }
  }
  if (scope === 'project') return { sql: `${colScope} = 'global'`, params: [] }
  return { sql: '1=1', params: [] }
}

function querySectionsCandidates(db, { terms, longTerms, shortTerms, scope, projectSlug, file, candidateLimit }) {
  const sc = scopeClause(scope, projectSlug, 's.scope', 's.project_slug')
  const byId = new Map()
  const addRows = (rows, baseRank = 0) => {
    for (const r of rows) {
      const prev = byId.get(r.id)
      const rank = typeof r.bm25_rank === 'number' ? r.bm25_rank : baseRank
      if (!prev || rank < prev.bm25Rank) byId.set(r.id, { row: r, bm25Rank: rank })
    }
  }

  // 1. FTS5 trigram pass for >= 3-char tokens
  if (longTerms.length > 0) {
    const matchExpr = longTerms.map(quoteFtsTerm).join(' OR ')
    try {
      const rows = db.prepare(`
        SELECT s.*, bm25(sections_fts) AS bm25_rank
        FROM sections_fts f
        JOIN sections s ON s.id = f.id
        WHERE sections_fts MATCH ? AND ${sc.sql}
        ORDER BY bm25_rank ASC
        LIMIT ?
      `).all(matchExpr, ...sc.params, candidateLimit)
      addRows(rows)
    } catch { /* fallback to LIKE below */ }
  }

  // 2. Automatic LIKE fallback for short terms (<3 chars), file-only, or sparse FTS recall
  if (shortTerms.length > 0 || (terms.length === 0 && file) || byId.size < Math.min(5, candidateLimit)) {
    const likeTargets = terms.length > 0 ? terms : (file ? [normPath(file)] : [])
    if (likeTargets.length > 0) {
      const orParts = likeTargets.map(() =>
        "(LOWER(s.heading) LIKE ? ESCAPE '\\' OR LOWER(s.body) LIKE ? ESCAPE '\\' OR LOWER(s.keywords_json) LIKE ? ESCAPE '\\' OR LOWER(s.files_json) LIKE ? ESCAPE '\\')",
      )
      const likeParams = []
      for (const t of likeTargets) {
        const pat = `%${escapeLike(t.toLowerCase())}%`
        likeParams.push(pat, pat, pat, pat)
      }
      const rows = db.prepare(`
        SELECT s.* FROM sections s
        WHERE (${orParts.join(' OR ')}) AND ${sc.sql}
        ORDER BY s.pinned DESC, s.updated_at DESC
        LIMIT ?
      `).all(...likeParams, ...sc.params, candidateLimit)
      addRows(rows, 5)
    } else if (!file) {
      const rows = db.prepare(`
        SELECT s.* FROM sections s
        WHERE ${sc.sql}
        ORDER BY s.pinned DESC, s.updated_at DESC
        LIMIT ?
      `).all(...sc.params, candidateLimit)
      addRows(rows, 10)
    }
  }

  return [...byId.values()]
}

function queryEpisodesCandidates(db, { terms, longTerms, shortTerms, scope, projectSlug, file, kind, candidateLimit }) {
  const clauses = ['e.hidden = 0']
  const params = []
  if (scope === 'global') {
    clauses.push("e.project_slug = ''")
  } else if (scope === 'project' && projectSlug) {
    clauses.push("(e.project_slug = ? OR e.project_slug = '')")
    params.push(projectSlug)
  }
  if (kind) {
    clauses.push('e.kind = ?')
    params.push(kind)
  }
  const whereBase = clauses.join(' AND ')
  const byId = new Map()
  const addRows = (rows, baseRank = 0) => {
    for (const r of rows) {
      const prev = byId.get(r.id)
      const rank = typeof r.bm25_rank === 'number' ? r.bm25_rank : baseRank
      if (!prev || rank < prev.bm25Rank) byId.set(r.id, { row: r, bm25Rank: rank })
    }
  }

  if (longTerms.length > 0) {
    const matchExpr = longTerms.map(quoteFtsTerm).join(' OR ')
    try {
      const rows = db.prepare(`
        SELECT e.*, bm25(episodes_fts) AS bm25_rank
        FROM episodes_fts f
        JOIN episodes_idx e ON e.id = f.id
        WHERE episodes_fts MATCH ? AND ${whereBase}
        ORDER BY bm25_rank ASC
        LIMIT ?
      `).all(matchExpr, ...params, candidateLimit)
      addRows(rows)
    } catch { /* fallback to LIKE below */ }
  }

  if (shortTerms.length > 0 || (terms.length === 0 && file) || byId.size < Math.min(5, candidateLimit)) {
    const likeTargets = terms.length > 0 ? terms : (file ? [normPath(file)] : [])
    if (likeTargets.length > 0) {
      const orParts = likeTargets.map(() =>
        "(LOWER(e.title) LIKE ? ESCAPE '\\' OR LOWER(e.content) LIKE ? ESCAPE '\\' OR LOWER(e.keywords_json) LIKE ? ESCAPE '\\' OR LOWER(e.files_json) LIKE ? ESCAPE '\\')",
      )
      const likeParams = []
      for (const t of likeTargets) {
        const pat = `%${escapeLike(t.toLowerCase())}%`
        likeParams.push(pat, pat, pat, pat)
      }
      const rows = db.prepare(`
        SELECT e.* FROM episodes_idx e
        WHERE (${orParts.join(' OR ')}) AND ${whereBase}
        ORDER BY e.at DESC
        LIMIT ?
      `).all(...likeParams, ...params, candidateLimit)
      addRows(rows, 5)
    } else if (!file) {
      const rows = db.prepare(`
        SELECT e.* FROM episodes_idx e
        WHERE ${whereBase}
        ORDER BY e.at DESC
        LIMIT ?
      `).all(...params, candidateLimit)
      addRows(rows, 10)
    }
  }

  return [...byId.values()]
}

function scoreCard({ heading, body, keywords, files, source, scope, projectSlug, currentProjectSlug, pinned, bm25Rank, terms, fileFilter }) {
  const hLower = heading.toLowerCase()
  const bLower = body.toLowerCase()
  const kLower = keywords.join(' ').toLowerCase()
  const fLower = files.join(' ').toLowerCase()

  let matchedTerms = 0
  let score = 0

  for (const t of terms) {
    const tl = t.toLowerCase()
    let hit = false
    if (hLower.includes(tl)) { score += 12; hit = true }
    if (kLower.includes(tl)) { score += 10; hit = true }
    if (fLower.includes(tl)) { score += 9; hit = true }
    if (bLower.includes(tl)) { score += 5; hit = true }
    if (hit) matchedTerms += 1
  }
  if (terms.length > 0 && matchedTerms === 0) return -1
  if (terms.length > 1 && matchedTerms === terms.length) score += 10

  if (fileFilter) {
    if (!matchesFileFilter(files, fileFilter)) return -1
    score += 15
  }

  // BM25 boost (bm25 returns more negative for better matches in SQLite FTS5)
  if (Number.isFinite(bm25Rank) && bm25Rank < 0) score += Math.min(10, Math.abs(bm25Rank))
  if (currentProjectSlug && projectSlug === currentProjectSlug) score += 8
  else if (scope === 'global') score += 3
  if (source === 'curated') score += 4
  if (pinned) score += 3

  return Number(score.toFixed(2))
}

/**
 * Progressive hybrid search returning compact cards (~50–80 tokens each).
 */
export function searchMemory(db, {
  query = '',
  scope = 'project',
  projectSlug = '',
  file = '',
  kind = '',
  source = 'all',
  limit = 10,
} = {}) {
  const safeLimit = Math.max(1, Math.min(30, Math.floor(Number(limit) || 10)))
  const candidateLimit = Math.max(30, safeLimit * 4)
  const terms = tokenizeQuery(query)
  const longTerms = terms.filter((t) => [...t].length >= 3)
  const shortTerms = terms.filter((t) => [...t].length < 3)
  const cleanFile = normPath(file)

  const cards = []

  if (source === 'all' || source === 'curated') {
    const secCandidates = querySectionsCandidates(db, {
      terms, longTerms, shortTerms, scope, projectSlug, file: cleanFile, candidateLimit,
    })
    for (const { row, bm25Rank } of secCandidates) {
      const files = parseJsonArray(row.files_json)
      const keywords = parseJsonArray(row.keywords_json)
      const score = scoreCard({
        heading: row.heading,
        body: row.body,
        keywords,
        files,
        source: 'curated',
        scope: row.scope,
        projectSlug: row.project_slug,
        currentProjectSlug: projectSlug,
        pinned: Boolean(row.pinned),
        bm25Rank,
        terms,
        fileFilter: cleanFile,
      })
      if (score < 0) continue
      cards.push({
        id: row.id,
        source: 'curated',
        scope: row.scope,
        projectSlug: row.project_slug || '',
        path: row.file_path,
        heading: row.heading,
        date: (row.updated_at || '').slice(0, 10),
        files,
        pinned: Boolean(row.pinned),
        snippet: makeSnippet(row.body || row.heading, terms),
        score,
        _sortDate: row.updated_at || '',
      })
    }
  }

  if (source === 'all' || source === 'episode') {
    const epCandidates = queryEpisodesCandidates(db, {
      terms, longTerms, shortTerms, scope, projectSlug, file: cleanFile, kind, candidateLimit,
    })
    for (const { row, bm25Rank } of epCandidates) {
      const files = parseJsonArray(row.files_json)
      const keywords = parseJsonArray(row.keywords_json)
      const epScope = row.project_slug ? 'project' : 'global'
      const score = scoreCard({
        heading: row.title,
        body: row.content,
        keywords,
        files,
        source: 'episode',
        scope: epScope,
        projectSlug: row.project_slug,
        currentProjectSlug: projectSlug,
        pinned: false,
        bm25Rank,
        terms,
        fileFilter: cleanFile,
      })
      if (score < 0) continue
      cards.push({
        id: row.id,
        source: 'episode',
        scope: epScope,
        projectSlug: row.project_slug || '',
        path: row.file_path,
        heading: row.title,
        date: (row.at || '').slice(0, 10),
        files,
        pinned: false,
        snippet: makeSnippet(row.content || row.title, terms),
        score,
        _sortDate: row.at || '',
      })
    }
  }

  cards.sort((a, b) => (b.score - a.score) || b._sortDate.localeCompare(a._sortDate) || a.id.localeCompare(b.id))
  return cards.slice(0, safeLimit).map(({ _sortDate, ...card }) => card)
}
