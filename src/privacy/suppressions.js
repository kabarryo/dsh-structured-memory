/**
 * Privacy suppression hashing and irreversible cross-snapshot hard purge (§2.4, §6.1).
 *
 * Invariants:
 * - `suppressions` NEVER stores forgotten plaintext — only normalized SHA-256 hashes;
 * - `purgeMemory` requires `confirm: true`, cleans Markdown, episodes, snapshots,
 *   SQLite tables + FTS5 + VACUUM + WAL truncate, bumps privacy_epoch, and performs
 *   a raw-byte rescan of the entire v4 store directory to prove 0 residue.
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/** Normalize text deterministically for hash-based suppression matching. */
export function normalizeForHash(text) {
  if (typeof text !== 'string') return ''
  return text
    .normalize('NFKC')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^\s*[-*+]\s*(\[pinned\]\s*)?/gim, '')
    .replace(/[#`*_~]/g, ' ')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function hashNormalized(text) {
  const norm = normalizeForHash(text)
  if (norm.length === 0) return ''
  return createHash('sha256').update(norm, 'utf8').digest('hex')
}

/** Hash the leading topic/clause (up to first line/sentence) to match rephrased headings. */
export function hashPhraseHint(text) {
  if (typeof text !== 'string') return ''
  const firstClause = text.split(/[\r\n。！？!?]/)[0].slice(0, 120)
  return hashNormalized(firstClause)
}

/** Insert a suppression fingerprint without persisting plaintext. */
export function addSuppression(db, {
  text,
  hint = '',
  scope = 'all',
  projectSlug = '',
  fileRef = null,
  rev = 0,
  now = new Date().toISOString(),
}) {
  const normHash = hashNormalized(text)
  if (!normHash) return null
  const phraseHintHash = hashPhraseHint(hint || text) || null

  const existing = db.prepare(
    'SELECT id FROM suppressions WHERE norm_hash = ? AND scope = ? AND project_slug = ?',
  ).get(normHash, scope, projectSlug)
  if (existing) return existing.id

  const id = `sup_${randomBytes(6).toString('hex')}`
  db.prepare(`
    INSERT INTO suppressions (id, norm_hash, phrase_hint_hash, scope, project_slug, file_ref, created_at, created_rev)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, normHash, phraseHintHash, scope, projectSlug, fileRef, now, rev)
  return id
}

export function listSuppressions(db, { scope, projectSlug } = {}) {
  const clauses = []
  const params = []
  if (scope && scope !== 'all') {
    clauses.push('(scope = ? OR scope = \'all\')')
    params.push(scope)
  }
  if (projectSlug) {
    clauses.push('(project_slug = ? OR project_slug = \'\')')
    params.push(projectSlug)
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  return db.prepare(`SELECT * FROM suppressions ${where} ORDER BY created_rev DESC`).all(...params)
}

/** Check whether candidate text/heading matches any active suppression hash in scope. */
export function isSuppressed(db, { text = '', heading = '', scope = 'all', projectSlug = '' }) {
  const rows = listSuppressions(db, { scope, projectSlug })
  if (rows.length === 0) return false
  const normSet = new Set(rows.map((r) => r.norm_hash))
  const hintSet = new Set(rows.map((r) => r.phrase_hint_hash).filter(Boolean))

  const candidates = [text, heading, ...String(text).split(/\r?\n/)].filter((s) => s && s.trim().length > 0)
  for (const part of candidates) {
    const h = hashNormalized(part)
    if (h && normSet.has(h)) return true
    const hh = hashPhraseHint(part)
    if (hh && hintSet.has(hh)) return true
  }
  return false
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function matchesTarget(text, { needleLower, normNeedle, id, payloadNeedles = [] }) {
  if (!text) return false
  if (id && text.includes(id)) return true
  if (needleLower && text.toLowerCase().includes(needleLower)) return true
  if (normNeedle && normalizeForHash(text).includes(normNeedle)) return true
  return payloadNeedles.some((p) => {
    const np = normalizeForHash(p)
    return text.toLowerCase().includes(p.toLowerCase()) || (np.length > 0 && normalizeForHash(text).includes(np))
  })
}

/** Remove matching sections or lines from a Markdown file while keeping unrelated text intact. */
function scrubMarkdownForPurge(raw, matcher) {
  const lines = raw.split(/\r?\n/)
  const out = []
  let removed = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^##\s+/.test(line)) {
      // Collect whole section to inspect whether its heading/meta/body matches id or needle.
      let j = i + 1
      while (j < lines.length && !/^##\s+/.test(lines[j])) j += 1
      const sectionLines = lines.slice(i, j)
      const isBulletMap = /^##\s+(Core Facts|Topic Map)/i.test(line)
      if (!isBulletMap && matchesTarget(sectionLines.join('\n'), matcher)) {
        removed += 1
        i = j - 1
        continue
      }
    }
    if (matchesTarget(line, matcher)) {
      removed += 1
      continue
    }
    out.push(line)
  }
  return { content: out.join('\n').replace(/\n{3,}/g, '\n\n'), removed }
}

/**
 * Scan raw UTF-8/byte contents of every file under `root` for any residual occurrence
 * of the purged literal string (case-insensitive).
 */
export function scanRawResidue(root, needle) {
  if (!needle || needle.length === 0 || !existsSync(root)) return []
  const needleLower = needle.toLowerCase()
  const needleBuf = Buffer.from(needle, 'utf8')
  const residue = []
  for (const full of walkFiles(root)) {
    const st = statSync(full)
    if (st.size === 0) continue
    const buf = readFileSync(full)
    if (buf.includes(needleBuf) || buf.toString('utf8').toLowerCase().includes(needleLower)) {
      residue.push(relative(root, full))
    }
  }
  return residue
}

/**
 * Irreversible physical purge across Markdown, episodes, snapshots, and state.db.
 * Always executes inside coordinator's exclusive write queue and verifies 0 raw residue.
 */
export async function purgeMemory(coordinator, { query = '', id = '', confirm = false } = {}) {
  if (confirm !== true) {
    throw new Error('purge requires explicit confirm: true')
  }
  const cleanQuery = String(query ?? '').trim()
  const cleanId = String(id ?? '').trim()
  if (!cleanQuery && !cleanId) {
    throw new Error('purge requires a non-empty query or id')
  }

  const matcher = {
    needleLower: cleanQuery.toLowerCase(),
    normNeedle: cleanQuery ? normalizeForHash(cleanQuery) : '',
    id: cleanId,
  }

  return coordinator.runExclusive(async () => {
    const { root, db, atomicWriteFileSync } = coordinator
    let removedCount = 0
    let snapshotsTouched = 0

    const secRow = cleanId && db.prepare('SELECT heading, body FROM sections WHERE id = ?').get(cleanId)
    const epRow = cleanId && db.prepare('SELECT title, content FROM episodes_idx WHERE id = ?').get(cleanId)
    const rawPayloads = [secRow?.body || secRow?.heading, epRow?.content || epRow?.title]
      .map((s) => String(s ?? '').trim()).filter((s) => normalizeForHash(s).length > 0)
    const payloadNeedles = [...new Set(rawPayloads.flatMap((s) => (s.length > 60 ? [s, s.slice(0, 60)] : [s])))]
    const historyMatcher = { ...matcher, payloadNeedles }

    // 1. Rewrite all curated Markdown files under global/ and projects/
    for (const sub of ['global', 'projects']) {
      for (const file of walkFiles(join(root, sub))) {
        if (!file.endsWith('.md')) continue
        const raw = readFileSync(file, 'utf8')
        if (!matchesTarget(raw, matcher)) continue
        const { content, removed } = scrubMarkdownForPurge(raw, matcher)
        if (removed > 0 || content !== raw) {
          atomicWriteFileSync(file, content)
          removedCount += Math.max(1, removed)
        }
      }
    }

    // 2. Rewrite all episodes/*.jsonl files removing matching lines
    for (const file of walkFiles(join(root, 'episodes'))) {
      if (!file.endsWith('.jsonl')) continue
      const raw = readFileSync(file, 'utf8')
      if (!matchesTarget(raw, matcher)) continue
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0)
      const kept = []
      for (const line of lines) {
        if (matchesTarget(line, matcher)) removedCount += 1
        else kept.push(line)
      }
      if (kept.length === 0) rmSync(file, { force: true })
      else atomicWriteFileSync(file, `${kept.join('\n')}\n`)
    }

    // 3. Remove any snapshot containing the purged string or ID (no secret survives in history)
    const snapRoot = join(root, 'snapshots')
    if (existsSync(snapRoot)) {
      for (const entry of readdirSync(snapRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const snapDir = join(snapRoot, entry.name)
        if (walkFiles(snapDir).some((f) => matchesTarget(readFileSync(f, 'utf8'), historyMatcher))) {
          rmSync(snapDir, { recursive: true, force: true })
          snapshotsTouched += 1
        }
      }
    }

    // 4. Rebuild SQLite tables, clear matching cards, record suppression hash, bump epoch
    let nextRev = 0
    let nextEpoch = 0
    coordinator._runInImmediateTx(() => {
      coordinator._rebuildAllIndexesLocked()
      // Remove matching conflict / suggestion / dream summary rows
      for (const table of ['conflicts', 'suggestions', 'dream_runs']) {
        for (const row of db.prepare(`SELECT * FROM ${table}`).all()) {
          if (matchesTarget(JSON.stringify(row), historyMatcher)) {
            db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(row.id)
            removedCount += 1
          }
        }
      }
      nextRev = coordinator._bumpMetaIntLocked('current_revision')
      nextEpoch = coordinator._bumpMetaIntLocked('privacy_epoch')
      const supText = cleanQuery || rawPayloads[0] || ''
      if (supText) addSuppression(db, { text: supText, scope: 'all', rev: nextRev })
    })

    // 5. Compact SQLite file & truncate WAL so raw bytes are physically zeroed/reclaimed
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    db.exec('VACUUM;')
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);')

    const scanNeedles = [...new Set([cleanQuery, cleanId, ...payloadNeedles].filter(Boolean))]
    const allResidue = [...new Set(scanNeedles.flatMap((n) => scanRawResidue(root, n)))]

    return {
      ok: allResidue.length === 0,
      removedCount,
      snapshotsTouched,
      revision: nextRev,
      privacyEpoch: nextEpoch,
      residue: allResidue,
    }
  })
}
