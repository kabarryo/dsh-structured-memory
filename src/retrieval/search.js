/**
 * Versioned full-text search index for the v3 four-layer memory store.
 *
 * One SQLite file per generation revision (`index/<revision>.sqlite`), derived
 * purely from that generation's store. A fresh search always reads the latest
 * committed revision from the repository, verifies the index meta
 * (schema/revision/digest) and rebuilds it (temp file + atomic rename) when it
 * is missing, stale or corrupt. That closes the "my process rebuilt once, the
 * other process wrote and I can't see it" gap without any event subscription.
 *
 * Tables:
 *   docs     - one row per memory object (all four layers), JSON columns for
 *              tags/sessionIds so the SQL filters use json_each.
 *   docs_fts - FTS5 trigram index over objectId/title/text/tags/files.
 *   meta     - schemaVersion, revision, digest, docCount, manifestDigest...
 *
 * Query semantics: every non-query filter goes through compileSqlFilter (the
 * shared filter spec); terms >= 3 chars use FTS5 MATCH (OR); short terms use
 * LIKE; LIKE is also OR'd for long terms so CJK/punctuation edge cases keep
 * recall high. Hits are scored in JS with an explainable scoreParts object.
 */

import { randomBytes } from 'node:crypto'
import { existsSync, openSync, closeSync, fsyncSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { indexFileOf, manifestDigest } from '../store/generations.js'
import {
  detailSourceFamily, rootDetailIds, getRecord, findRecord, evidenceFor, checkCapabilityEvidence,
} from '../schema/invariants.js'
import { stableStringify, sha256, toMillis } from '../util.js'
import { compileSqlFilter, normalizeSearchFilter } from './filters.js'
import { hiddenRecordIds } from '../lifecycle.js'

export const INDEX_SCHEMA_VERSION = 2

const FTS_MIN_CHARS = 3
const SNIPPET_MAX = 160

const STATUS_WEIGHT = Object.freeze({
  active: 2,
  recorded: 2,
  corrected: 2,
  candidate: 1,
  contested: 0.5,
  superseded: 0.1,
  expired: 0.1,
  rejected: 0,
  archived: 0,
})

function round4(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 10000) / 10000
}

function toArray(value) {
  return Array.isArray(value) ? value : []
}

function textOf(value) {
  return typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
}

function joinNonEmpty(parts, sep = '\n') {
  return parts.filter((part) => typeof part === 'string' && part.length > 0).join(sep)
}

function filesOf(record) {
  const out = []
  for (const file of toArray(record?.files)) {
    if (typeof file === 'string') {
      if (file.length > 0) out.push(file)
    } else if (file !== null && typeof file === 'object' && typeof file.path === 'string' && file.path.length > 0) {
      out.push(file.path)
    }
  }
  return out
}

function quoteFtsTerm(term) {
  return `"${String(term).replace(/"/g, '""')}"`
}

function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function parseJsonArray(text) {
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

/** Canonical content digest of a store (used to detect stale index content). */
export function storeDigestOf(store) {
  return sha256(stableStringify({
    details: store?.details ?? [],
    keys: store?.keys ?? [],
    experiences: store?.experiences ?? [],
    capabilities: store?.capabilities ?? [],
    suppressions: store?.suppressions ?? [],
  }))
}

function rootSessionIds(store, layer, record) {
  const out = []
  const seen = new Set()
  for (const detailId of rootDetailIds(store, layer, record.id)) {
    const detail = getRecord(store, 'detail', detailId)
    const sessionId = detail?.source?.sessionId
    if (typeof sessionId === 'string' && sessionId.length > 0 && !seen.has(sessionId)) {
      seen.add(sessionId)
      out.push(sessionId)
    }
  }
  return out
}

function detailSearchText(record) {
  const content = textOf(record.content)
  const parts = [content]
  if (typeof record.quote === 'string' && record.quote.length > 0 && !content.includes(record.quote)) parts.push(record.quote)
  for (const ref of toArray(record.externalRefs)) {
    let refText = ''
    if (typeof ref === 'string') refText = ref
    else if (ref !== null && typeof ref === 'object') {
      refText = Object.values(ref).filter((value) => typeof value === 'string').join(' ')
    }
    if (refText.length > 0 && !parts.some((part) => part.includes(refText))) parts.push(refText)
  }
  return joinNonEmpty(parts)
}

function experienceSearchText(record) {
  return joinNonEmpty([
    textOf(record.situation),
    textOf(record.insight),
    textOf(record.action),
    textOf(record.outcome),
    textOf(record.limits),
  ])
}

function capabilitySearchText(record) {
  const parts = [textOf(record.principle)]
  if (Array.isArray(record.procedure)) {
    for (const step of record.procedure) if (typeof step === 'string' && step.length > 0) parts.push(step)
  }
  parts.push(textOf(record.trigger))
  if (Array.isArray(record.guardrails)) {
    for (const item of record.guardrails) if (typeof item === 'string' && item.length > 0) parts.push(item)
  } else {
    parts.push(textOf(record.guardrails))
  }
  parts.push(textOf(record.limits))
  return joinNonEmpty(parts)
}

function updatedAtOf(record) {
  for (const candidate of [record.updatedAt, record.lastValidatedAt, record.verifiedAt, record.createdAt]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return ''
}

/**
 * Pure projection of a store into searchable docs. One doc per record in all
 * four layers. Never injects anything; the index is fully rebuildable.
 *
 * @param {object} store
 * @returns {Array<object>}
 */
export function buildSearchDocs(store) {
  const source = store ?? {}
  const docs = []
  const hiddenIds = hiddenRecordIds(source)

  for (const record of toArray(source.details)) {
    const sessionId = record?.source?.sessionId
    docs.push({
      objectId: record.id,
      layer: 'detail',
      title: textOf(record.title),
      text: detailSearchText(record),
      scopeLevel: record.scope?.level ?? 'global',
      scopePath: record.scope?.path ?? '',
      scopeRemote: record.scope?.remote ?? '',
      status: record.status ?? '',
      hidden: hiddenIds.has(record.id) ? 1 : 0,
      tags: toArray(record.tags).map(String),
      files: filesOf(record),
      kind: textOf(record.kind),
      sessionIds: typeof sessionId === 'string' && sessionId.length > 0 ? [sessionId] : [],
      subjectKey: null,
      sourceFamily: detailSourceFamily(record),
      importance: 0,
      createdAt: record.createdAt ?? '',
      updatedAt: updatedAtOf(record),
    })
  }

  for (const record of toArray(source.keys)) {
    docs.push({
      objectId: record.id,
      layer: 'key',
      title: textOf(record.title),
      text: textOf(record.statement),
      scopeLevel: record.scope?.level ?? 'global',
      scopePath: record.scope?.path ?? '',
      scopeRemote: record.scope?.remote ?? '',
      status: record.status ?? '',
      hidden: hiddenIds.has(record.id) ? 1 : 0,
      tags: toArray(record.tags).map(String),
      files: [],
      kind: textOf(record.kind),
      sessionIds: rootSessionIds(source, 'key', record),
      subjectKey: typeof record.subjectKey === 'string' ? record.subjectKey : null,
      sourceFamily: null,
      importance: Number.isInteger(record.importance) ? record.importance : 3,
      createdAt: record.createdAt ?? '',
      updatedAt: updatedAtOf(record),
    })
  }

  for (const record of toArray(source.experiences)) {
    docs.push({
      objectId: record.id,
      layer: 'experience',
      title: textOf(record.title),
      text: experienceSearchText(record),
      scopeLevel: record.scope?.level ?? 'global',
      scopePath: record.scope?.path ?? '',
      scopeRemote: record.scope?.remote ?? '',
      status: record.status ?? '',
      hidden: hiddenIds.has(record.id) ? 1 : 0,
      tags: toArray(record.tags).map(String),
      files: [],
      kind: '',
      sessionIds: rootSessionIds(source, 'experience', record),
      subjectKey: null,
      sourceFamily: null,
      importance: 0,
      createdAt: record.createdAt ?? '',
      updatedAt: updatedAtOf(record),
    })
  }

  for (const record of toArray(source.capabilities)) {
    docs.push({
      objectId: record.id,
      layer: 'capability',
      title: textOf(record.title),
      text: capabilitySearchText(record),
      scopeLevel: record.scope?.level ?? 'global',
      scopePath: record.scope?.path ?? '',
      scopeRemote: record.scope?.remote ?? '',
      status: record.status ?? '',
      hidden: hiddenIds.has(record.id) ? 1 : 0,
      tags: toArray(record.tags).map(String),
      files: [],
      kind: '',
      sessionIds: rootSessionIds(source, 'capability', record),
      subjectKey: null,
      sourceFamily: null,
      importance: 0,
      createdAt: record.createdAt ?? '',
      updatedAt: updatedAtOf(record),
    })
  }

  return docs
}

// ---------------------------------------------------------------------------
// index build / verify
// ---------------------------------------------------------------------------

const SCHEMA_SQL = `
CREATE TABLE docs (
  objectId TEXT PRIMARY KEY,
  layer TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  scopeLevel TEXT NOT NULL DEFAULT 'global',
  scopePath TEXT NOT NULL DEFAULT '',
  scopeRemote TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  hidden INTEGER NOT NULL DEFAULT 0,
  tags TEXT NOT NULL DEFAULT '[]',
  files TEXT NOT NULL DEFAULT '[]',
  kind TEXT NOT NULL DEFAULT '',
  sessionIds TEXT NOT NULL DEFAULT '[]',
  subjectKey TEXT,
  sourceFamily TEXT,
  importance INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL DEFAULT '',
  updatedAt TEXT NOT NULL DEFAULT ''
);
CREATE VIRTUAL TABLE docs_fts USING fts5(
  objectId UNINDEXED,
  title,
  text,
  tags,
  files,
  tokenize='trigram'
);
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
`

function indexTempPath(path) {
  return `${path}.tmp-${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
}

function fsyncDirectory(dir) {
  try {
    const fd = openSync(dir, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  } catch { /* directory fsync is best-effort on some filesystems */ }
}

async function removeSidecars(path) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    await rm(`${path}${suffix}`, { force: true }).catch(() => {})
  }
}

/**
 * Rebuild the index for one revision from scratch. The new database is written
 * to a temp file in the same directory and atomically renamed over the target,
 * so a concurrent reader always sees a complete index (old or new).
 *
 * @param {{root:string, revision:number, store:object, manifest?:object|null}} opts
 * @returns {Promise<{path:string, count:number}>}
 */
export async function rebuildIndex({ root, revision, store, manifest = null } = {}) {
  if (typeof root !== 'string' || root.length === 0) throw new Error('rebuildIndex: root is required')
  const rev = Number(revision ?? 0)
  if (!Number.isFinite(rev) || rev < 0) throw new Error(`rebuildIndex: invalid revision ${revision}`)
  const path = indexFileOf(root, rev)
  await mkdir(dirname(path), { recursive: true })
  const docs = buildSearchDocs(store ?? {})
  const digest = storeDigestOf(store ?? {})
  const tmp = indexTempPath(path)
  const db = new DatabaseSync(tmp)
  try {
    db.exec(SCHEMA_SQL)
    const insertDoc = db.prepare(`INSERT INTO docs (
      objectId, layer, title, text, scopeLevel, scopePath, scopeRemote, status, hidden,
      tags, files, kind, sessionIds, subjectKey, sourceFamily, importance, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const insertFts = db.prepare('INSERT INTO docs_fts(objectId, title, text, tags, files) VALUES (?, ?, ?, ?, ?)')
    const insertMeta = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)')
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const doc of docs) {
        insertDoc.run(
          doc.objectId, doc.layer, doc.title, doc.text,
          doc.scopeLevel, doc.scopePath, doc.scopeRemote, doc.status, doc.hidden,
          JSON.stringify(doc.tags), JSON.stringify(doc.files), doc.kind,
          JSON.stringify(doc.sessionIds), doc.subjectKey, doc.sourceFamily,
          doc.importance, doc.createdAt, doc.updatedAt,
        )
        insertFts.run(
          doc.objectId, doc.title, doc.text,
          doc.tags.join('\n'), doc.files.join('\n'),
        )
      }
      const meta = {
        schemaVersion: String(INDEX_SCHEMA_VERSION),
        revision: String(rev),
        digest,
        docCount: String(docs.length),
        builtAt: new Date().toISOString(),
      }
      if (manifest !== null && manifest !== undefined) {
        meta.manifestDigest = manifestDigest(manifest)
        meta.manifestRevision = String(manifest.revision ?? rev)
      }
      for (const [key, value] of Object.entries(meta)) insertMeta.run(key, value)
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  } catch (error) {
    try { db.close() } catch { /* ignore */ }
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  try { db.close() } catch { /* ignore */ }

  await removeSidecars(path)
  await rename(tmp, path)
  await removeSidecars(path)
  fsyncDirectory(dirname(path))

  return { path, count: docs.length }
}

function expectedRecordCount(store) {
  const source = store ?? {}
  return toArray(source.details).length + toArray(source.keys).length
    + toArray(source.experiences).length + toArray(source.capabilities).length
}

/**
 * Inspect an index file against a store without modifying anything.
 *
 * @param {{root:string, revision:number, store:object, manifest?:object|null}} opts
 * @returns {{ok:boolean, errors:Array<{code:string,message:string}>}}
 */
export function verifyIndex({ root, revision, store, manifest = null } = {}) {
  const errors = []
  const rev = Number(revision ?? 0)
  const path = indexFileOf(root, rev)
  if (!existsSync(path)) {
    return { ok: false, errors: [{ code: 'index-missing', message: `index file missing for revision ${rev}: ${path}` }] }
  }
  const expectedDigest = storeDigestOf(store ?? {})
  const expectedCount = expectedRecordCount(store ?? {})
  let db = null
  try {
    db = new DatabaseSync(path, { readOnly: true })
    db.prepare('SELECT key, value FROM meta LIMIT 1').all()
    const meta = {}
    for (const row of db.prepare('SELECT key, value FROM meta').all()) meta[String(row.key)] = row.value === null ? '' : String(row.value)

    if (meta.schemaVersion !== String(INDEX_SCHEMA_VERSION)) {
      errors.push({ code: 'index-schema-mismatch', message: `index schemaVersion ${meta.schemaVersion ?? '(missing)'} != ${INDEX_SCHEMA_VERSION}` })
    }
    if (meta.revision !== String(rev)) {
      errors.push({ code: 'index-revision-mismatch', message: `index revision ${meta.revision ?? '(missing)'} != ${rev}` })
    }
    if (meta.digest !== expectedDigest) {
      errors.push({ code: 'index-digest-mismatch', message: 'index content digest does not match the store' })
    }
    if (manifest !== null && manifest !== undefined && meta.manifestDigest !== undefined) {
      const expectedManifestDigest = manifestDigest(manifest)
      if (meta.manifestDigest !== expectedManifestDigest) {
        errors.push({ code: 'index-manifest-digest-mismatch', message: 'index manifest digest does not match the current generation manifest' })
      }
    }
    if (meta.docCount !== String(expectedCount)) {
      errors.push({ code: 'index-doc-count-mismatch', message: `index meta docCount ${meta.docCount ?? '(missing)'} != expected ${expectedCount}` })
    }
    const docCount = Number(db.prepare('SELECT COUNT(*) AS c FROM docs').get()?.c ?? -1)
    if (docCount !== expectedCount) {
      errors.push({ code: 'index-doc-count-mismatch', message: `docs table has ${docCount} rows, expected ${expectedCount}` })
    }
    const ftsCount = Number(db.prepare('SELECT COUNT(*) AS c FROM docs_fts').get()?.c ?? -1)
    if (ftsCount !== docCount) {
      errors.push({ code: 'index-fts-count-mismatch', message: `docs_fts has ${ftsCount} rows, docs has ${docCount}` })
    }
    // A cheap read through the FTS index catches corrupt shadow tables that
    // still happen to report a row count.
    db.prepare('SELECT COUNT(*) AS c FROM docs_fts WHERE docs_fts MATCH ?').get('"__dsm_integrity_probe__"')
  } catch (error) {
    errors.push({ code: 'index-corrupt', message: error instanceof Error ? error.message : String(error) })
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Make sure the index for `revision` exists and matches the store; rebuild it
 * synchronously (await) when missing, mismatched or corrupt.
 *
 * @param {{root:string, revision:number, store:object, manifest?:object|null}} opts
 * @returns {Promise<{path:string, rebuilt:boolean}>}
 */
export async function ensureIndexFor({ root, revision, store, manifest = null } = {}) {
  const rev = Number(revision ?? 0)
  const path = indexFileOf(root, rev)
  const check = verifyIndex({ root, revision: rev, store, manifest })
  if (check.ok) return { path, rebuilt: false }
  await rebuildIndex({ root, revision: rev, store, manifest })
  return { path, rebuilt: true }
}

// ---------------------------------------------------------------------------
// scoring helpers
// ---------------------------------------------------------------------------

function snippetWindow(source, first, hitLen, max = SNIPPET_MAX) {
  const text = source.replace(/\s+/g, ' ').trim()
  if (text.length === 0) return ''
  if (text.length <= max) return text
  if (first < 0) return `${text.slice(0, max - 1)}…`
  // `first` is the index of the hit in the collapsed/lowercased text.
  let start = Math.max(0, first - 60)
  const inner = max - 2
  let end = Math.min(text.length, start + inner)
  if (first + hitLen > end) {
    end = Math.min(text.length, first + Math.max(hitLen, 1) + 40)
    start = Math.max(0, end - inner)
    end = Math.min(text.length, start + inner)
  }
  let out = text.slice(start, end)
  if (start > 0) out = `…${out}`
  if (end < text.length) out = `${out}…`
  return out.slice(0, max)
}

function makeSnippet(text, terms) {
  const source = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (source.length === 0) return ''
  if (source.length <= SNIPPET_MAX) return source
  if (terms.length === 0) return `${source.slice(0, SNIPPET_MAX - 1)}…`
  const lower = source.toLowerCase()
  let first = -1
  let hitLen = 0
  for (const term of terms) {
    const needle = String(term).toLowerCase()
    if (needle.length === 0) continue
    const idx = lower.indexOf(needle)
    if (idx >= 0 && (first < 0 || idx < first)) {
      first = idx
      hitLen = needle.length
    }
  }
  return snippetWindow(source, first, hitLen, SNIPPET_MAX)
}

function recencyOf(iso, now) {
  const ms = toMillis(iso)
  if (ms === null) return 0
  const ageDays = Math.max(0, now - ms) / 86400000
  return round4(Math.max(0, 1.5 * Math.exp(-ageDays / 30)))
}

function evidenceWeightOf(store, layer, record) {
  if (record === null || record === undefined) return 0
  if (layer === 'detail') return record.evidenceGrade === 'primary' ? 1.5 : 0.5
  try {
    if (layer === 'key') {
      const evidence = evidenceFor(store, 'key', record.id)
      if (evidence.primaryDetails.length > 0) {
        return round4(1 + 0.25 * Math.min(2, evidence.primaryFamilies.length))
      }
      if (record.userAccepted === true || record.migrationAccepted === true) return 0.75
      return 0.3
    }
    if (layer === 'experience') {
      const evidence = evidenceFor(store, 'experience', record.id)
      if (evidence.primaryFamilies.length >= 2) return 1.5
      if (evidence.primaryFamilies.length === 1) return 1
      return 0.3
    }
    if (layer === 'capability') {
      const check = checkCapabilityEvidence(store, record)
      if (check.ok) return check.migrated && check.distinctContexts >= 2 ? 1.5 : 1.2
      return 0.3
    }
  } catch { /* fall through to neutral weight */ }
  return 0.3
}

function scopeBoostOf(row, scopeCtx) {
  const scope = { level: row.scopeLevel || 'global' }
  if (typeof row.scopePath === 'string' && row.scopePath.length > 0) scope.path = row.scopePath
  if (typeof row.scopeRemote === 'string' && row.scopeRemote.length > 0) scope.remote = row.scopeRemote
  let matched = false
  try {
    matched = scopeMatchesSafe(scope, scopeCtx ?? {})
  } catch { matched = false }
  if (!matched) return 0.2
  return scope.level === 'global' ? 0.5 : 1
}

// local wrapper so a malformed ctx never breaks scoring
function scopeMatchesSafe(scope, scopeCtx) {
  if (scope.level === 'global') return true
  if (scope.level === 'unscoped') return false
  const trim = (value) => {
    if (typeof value !== 'string') return ''
    let out = value.trim().replace(/\\/g, '/')
    while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
    return out
  }
  if (scope.level === 'workspace') {
    const ws = trim(scopeCtx?.workspace ?? '')
    return ws.length > 0 && trim(scope.path ?? '') === ws
  }
  if (scope.level === 'project') {
    const project = scopeCtx?.project
    if (project === undefined || project === null) return false
    const root = trim(typeof project === 'string' ? project : (project.root ?? ''))
    const remote = typeof project === 'object' ? String(project.remote ?? '').trim() : ''
    if (root.length > 0 && trim(scope.path ?? '') === root) return true
    if (remote.length > 0 && scope.remote === remote) return true
    return false
  }
  return false
}

function scoreRow({ row, record, store, terms, ftsRank, maxRankAbs, now, scopeCtx }) {
  const title = String(row.title ?? '')
  const text = String(row.text ?? '')
  const tags = parseJsonArray(row.tags)
  const files = parseJsonArray(row.files)
  const lowerTitle = title.toLowerCase()
  const lowerText = text.toLowerCase()
  const lowerTags = tags.join('\n').toLowerCase()
  const lowerFiles = files.join('\n').toLowerCase()

  let titleHits = 0
  let textHits = 0
  let tagHits = 0
  let fileHits = 0
  for (const term of terms) {
    const needle = term.toLowerCase()
    if (needle.length === 0) continue
    if (lowerTitle.includes(needle)) titleHits += 1
    if (lowerText.includes(needle)) textHits += 1
    if (lowerTags.includes(needle)) tagHits += 1
    if (lowerFiles.includes(needle)) fileHits += 1
  }

  const fts = ftsRank === null || ftsRank === undefined || maxRankAbs <= 0
    ? 0
    : round4(4 * (Math.max(0, -Number(ftsRank)) / maxRankAbs))
  const scoreParts = {
    fts,
    titleHit: titleHits > 0 ? round4(2 + Math.min(2, (titleHits - 1) * 0.5)) : 0,
    textHit: textHits > 0 ? round4(1 + Math.min(1.5, (textHits - 1) * 0.25)) : 0,
    tagHit: tagHits > 0 ? 1.25 : 0,
    fileHit: fileHits > 0 ? 1.25 : 0,
    scopeBoost: scopeBoostOf(row, scopeCtx),
    statusWeight: STATUS_WEIGHT[row.status] ?? 0,
    evidenceWeight: evidenceWeightOf(store, row.layer, record),
    importance: row.layer === 'key' ? round4(Number(row.importance ?? 0) * 0.4) : 0,
    recency: recencyOf(row.updatedAt || row.createdAt, now),
    pin: row.layer === 'key' && record?.pin === true ? 2.5 : 0,
  }
  const score = round4(Object.values(scoreParts).reduce((sum, value) => sum + value, 0))
  const scope = { level: row.scopeLevel || 'global' }
  if (typeof row.scopePath === 'string' && row.scopePath.length > 0) scope.path = row.scopePath
  if (typeof row.scopeRemote === 'string' && row.scopeRemote.length > 0) scope.remote = row.scopeRemote
  const kind = row.kind === undefined || row.kind === null || row.kind === '' ? null : String(row.kind)
  return {
    id: row.objectId,
    objectId: row.objectId,
    layer: row.layer,
    title,
    status: row.status,
    kind,
    scope,
    tags,
    snippet: makeSnippet(text, terms),
    score,
    scoreParts,
  }
}

function buildQuery({ filter, scopeCtx, useFts, includeHidden = false }) {
  const base = compileSqlFilter(filter, scopeCtx, { includeHidden })
  const terms = filter.query.split(/\s+/).filter((term) => term.length > 0)
  const uniqueTerms = [...new Set(terms)]
  const longTerms = uniqueTerms.filter((term) => [...term].length >= FTS_MIN_CHARS)
  const ftsExpr = longTerms.length > 0 ? longTerms.map(quoteFtsTerm).join(' OR ') : null

  const selectParams = []
  let select = 'SELECT d.*, NULL AS fts_rank '
  let from = 'FROM docs d JOIN docs_fts f ON f.objectId = d.objectId'
  const ors = []
  if (useFts && ftsExpr !== null) {
    select = 'SELECT d.*, r.rank AS fts_rank '
    from += ' LEFT JOIN (SELECT objectId, bm25(docs_fts) AS rank FROM docs_fts WHERE docs_fts MATCH ?) r ON r.objectId = d.objectId'
    selectParams.push(ftsExpr)
    ors.push('r.objectId IS NOT NULL')
  }
  const likeParams = []
  for (const term of uniqueTerms) {
    const pattern = `%${escapeLike(term)}%`
    ors.push("(f.title LIKE ? ESCAPE '\\' OR f.text LIKE ? ESCAPE '\\' OR f.tags LIKE ? ESCAPE '\\' OR f.files LIKE ? ESCAPE '\\')")
    likeParams.push(pattern, pattern, pattern, pattern)
  }
  const condition = ors.length > 0 ? ` AND (${ors.join(' OR ')})` : ''
  const sql = `${select}${from} WHERE (${base.where})${condition}`
  return { sql, params: [...selectParams, ...base.params, ...likeParams], terms: uniqueTerms }
}

/**
 * Search the latest committed revision of the repository.
 *
 * @param {{root:string, readCurrent:()=>Promise<object>}} repo
 * @param {object} [params] raw search filter (q/query, layers, scope, status, sessionId, tag, kind, limit, cursor)
 * @param {{workspace?:string, project?:string|{root?:string,remote?:string}}} [scopeCtx]
 */
export async function search(repo, params = {}, scopeCtx = {}, options = {}) {
  if (repo === null || typeof repo !== 'object' || typeof repo.readCurrent !== 'function') {
    throw new Error('search: repo.readCurrent is required')
  }
  const root = repo.root ?? repo.config?.root
  if (typeof root !== 'string' || root.length === 0) throw new Error('search: repo.root is required')

  // Always read the LATEST committed revision ourselves; never trust a caller
  // supplied snapshot. A second process may have committed since the last call.
  const current = await repo.readCurrent()
  const revision = Number(current.revision ?? 0)
  const store = current.store ?? {}
  const manifest = current.manifest ?? null
  const filter = normalizeSearchFilter(params)
  const includeHidden = options?.includeHidden === true
  const hiddenIds = includeHidden ? new Set() : hiddenRecordIds(store)

  const ensured = await ensureIndexFor({ root, revision, store, manifest })
  const indexRebuilt = ensured.rebuilt === true
  const terms = [...new Set(filter.query.split(/\s+/).filter((term) => term.length > 0))]

  let rows = []
  let db = null
  try {
    db = new DatabaseSync(ensured.path, { readOnly: true })
    const hasLongTerms = terms.some((term) => [...term].length >= FTS_MIN_CHARS)
    const first = buildQuery({ filter, scopeCtx, useFts: hasLongTerms, includeHidden })
    try {
      rows = db.prepare(first.sql).all(...first.params)
    } catch (error) {
      if (!hasLongTerms) throw error
      // A malformed FTS MATCH must not break recall: fall back to LIKE-only.
      const fallback = buildQuery({ filter, scopeCtx, useFts: false, includeHidden })
      rows = db.prepare(fallback.sql).all(...fallback.params)
    }
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }

  // Defence in depth: even if a stale/older index row slipped through, the
  // authoritative store decides what is hidden for default searches.
  if (!includeHidden && hiddenIds.size > 0) {
    rows = rows.filter((row) => !hiddenIds.has(row.objectId))
  }

  const now = Date.now()
  let maxRankAbs = 0
  for (const row of rows) {
    const rank = row.fts_rank
    if (rank !== null && rank !== undefined && Number.isFinite(Number(rank))) {
      maxRankAbs = Math.max(maxRankAbs, Math.max(0, -Number(rank)))
    }
  }

  const scored = []
  for (const rawRow of rows) {
    const row = { ...rawRow }
    const found = findRecord(store, row.objectId)
    const record = found?.record ?? null
    const item = scoreRow({
      row,
      record,
      store,
      terms,
      ftsRank: row.fts_rank === undefined ? null : row.fts_rank,
      maxRankAbs,
      now,
      scopeCtx,
    })
    const updatedMs = toMillis(row.updatedAt || row.createdAt) ?? 0
    const createdMs = toMillis(row.createdAt) ?? 0
    scored.push({ item, updatedMs, createdMs })
  }

  scored.sort((a, b) => {
    if (b.item.score !== a.item.score) return b.item.score - a.item.score
    if (b.updatedMs !== a.updatedMs) return b.updatedMs - a.updatedMs
    if (b.createdMs !== a.createdMs) return b.createdMs - a.createdMs
    return String(a.item.objectId).localeCompare(String(b.item.objectId))
  })

  const total = scored.length
  const start = Math.min(filter.cursor, total)
  const page = scored.slice(start, start + filter.limit).map((entry) => entry.item)
  const nextCursor = start + page.length < total ? start + page.length : null

  return {
    revision,
    query: filter.query,
    filter,
    items: page,
    total,
    nextCursor,
    indexRebuilt,
  }
}
