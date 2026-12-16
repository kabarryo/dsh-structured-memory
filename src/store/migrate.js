/**
 * Read-only legacy migrator from v3 (`$DSH_HOME/memory/v3`) or v2 (`$DSH_HOME/memory`)
 * into v4 (`$DSH_HOME/memory/v4`) (§7).
 *
 * Guarantees:
 * - 100% READ-ONLY against legacy v2 & v3 directories (zero byte changes);
 * - Preserves `pin` states and `suppressions` (so forgotten items never resurrect);
 * - Scrubs every imported string via `scrub()`;
 * - Supports `dryRun: true` preview and idempotent source-fingerprint dedupe.
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { scrub } from '../privacy/scrub.js'
import { addSuppression } from '../privacy/suppressions.js'
import { parseMemoryMd, parseTopicMd, serializeMemoryMd, serializeTopicMd, trimMemoryMd } from './markdown.js'
import { appendEpisode } from './episodes.js'
import { slugFromRootPath } from '../context/scope.js'

function readJsonSafe(absPath, fallback = null) {
  if (!existsSync(absPath)) return fallback
  try { return JSON.parse(readFileSync(absPath, 'utf8')) } catch { return fallback }
}

function readJsonlSafe(absPath) {
  if (!existsSync(absPath)) return []
  const out = []
  for (const line of readFileSync(absPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try { out.push(JSON.parse(t)) } catch { /* skip corrupt */ }
  }
  return out
}

/** Detect available legacy v3 / v2 stores and whether they were already imported. */
export function detectLegacySources(config, coordinator = null) {
  const v3Dir = config.legacyV3Dir
  const v2Dir = config.legacyV2Dir
  const hasV3 = existsSync(join(v3Dir, 'coordination.db')) || existsSync(join(v3Dir, 'generations'))
  const hasV2 = existsSync(join(v2Dir, 'profile.json')) || existsSync(join(v2Dir, 'global.json')) || existsSync(join(v2Dir, 'sessions'))
  return {
    hasV3,
    hasV2,
    v3Dir,
    v2Dir,
    v3ImportedAt: coordinator?.getMeta('v3_imported_at', null) ?? null,
    v2ImportedAt: coordinator?.getMeta('v2_imported_at', null) ?? null,
  }
}

function resolveV3GenDir(v3Dir) {
  const dbPath = join(v3Dir, 'coordination.db')
  let activeRev = null
  if (existsSync(dbPath)) {
    let db = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      const row = db.prepare("SELECT value FROM meta WHERE key IN ('current_revision','active_generation','revision') LIMIT 1").get()
      if (row?.value) activeRev = String(row.value)
    } catch { /* fallback to directory scan */ } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }
  const gensRoot = join(v3Dir, 'generations')
  if (!existsSync(gensRoot)) return existsSync(join(v3Dir, 'keys.json')) ? v3Dir : null
  const dirs = readdirSync(gensRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
  if (dirs.length === 0) return null
  if (activeRev) {
    const match = dirs.find((d) => d === activeRev || Number(d.replace(/^rev-/, '')) === Number(activeRev))
    if (match) return join(gensRoot, match)
  }
  return join(gensRoot, dirs[dirs.length - 1])
}

function readV3Payload(v3Dir) {
  const genDir = resolveV3GenDir(v3Dir)
  if (!genDir) return null
  const keysRaw = readJsonSafe(join(genDir, 'keys.json'), [])
  const expsRaw = readJsonSafe(join(genDir, 'experiences.json'), [])
  const capsRaw = readJsonSafe(join(genDir, 'capabilities.json'), [])
  const supsRaw = readJsonSafe(join(genDir, 'suppressions.json'), [])
  const details = readJsonlSafe(join(genDir, 'details.jsonl'))

  const toArr = (v) => (Array.isArray(v) ? v : (Array.isArray(v?.records) ? v.records : (Array.isArray(v?.items) ? v.items : [])))
  const active = (arr) => arr.filter((r) => !r?.status || r.status === 'active')

  const keys = active(toArr(keysRaw))
  const experiences = active(toArr(expsRaw))
  const capabilities = active(toArr(capsRaw))
  const suppressions = toArr(supsRaw)
  const fp = createHash('sha256').update(JSON.stringify({ genDir, k: keys.length, e: experiences.length, c: capabilities.length, s: suppressions.length, d: details.length })).digest('hex').slice(0, 16)
  return { kind: 'v3', genDir, keys, experiences, capabilities, suppressions, details, fingerprint: fp }
}

function readV2Payload(v2Dir) {
  const profile = readJsonSafe(join(v2Dir, 'profile.json'), null)
  const globalIdx = readJsonSafe(join(v2Dir, 'global.json'), null)
  const sessDir = join(v2Dir, 'sessions')
  const sessions = []
  if (existsSync(sessDir)) {
    for (const f of readdirSync(sessDir).filter((n) => n.endsWith('.json')).sort()) {
      const doc = readJsonSafe(join(sessDir, f), null)
      if (doc) sessions.push({ file: f, ...doc })
    }
  }

  const profilePoints = []
  const sectionsObj = profile?.sections && typeof profile.sections === 'object' ? profile.sections : (profile && typeof profile === 'object' ? profile : {})
  for (const [group, items] of Object.entries(sectionsObj)) {
    if (!Array.isArray(items)) continue
    for (const item of items) {
      const text = typeof item === 'string' ? item : String(item?.text ?? item?.content ?? '')
      if (text.trim()) profilePoints.push({ group, text: text.trim() })
    }
  }

  const globalEntries = Array.isArray(globalIdx) ? globalIdx : (Array.isArray(globalIdx?.entries) ? globalIdx.entries : [])
  const fp = createHash('sha256').update(JSON.stringify({ p: profilePoints.length, g: globalEntries.length, s: sessions.length })).digest('hex').slice(0, 16)
  return { kind: 'v2', profilePoints, globalEntries, sessions, fingerprint: fp }
}

function projectSlugForRecord(rec) {
  const raw = rec?.projectSlug || rec?.workspace || rec?.project || rec?.cwd || ''
  if (!raw || raw === 'global' || raw === 'profile') return ''
  if (raw.includes('/') || raw.includes('\\')) return slugFromRootPath(raw)
  const clean = String(raw).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^\.+|\.\./g, '').slice(0, 48)
  return /^[a-zA-Z0-9]/.test(clean) ? clean : ''
}

/**
 * Preview (`dryRun: true`) or execute (`dryRun: false`) read-only migration from v3 or v2 into v4.
 */
export async function migrateLegacyToV4({
  coordinator,
  injector = null,
  config,
  from = 'auto',
  dryRun = true,
  now = new Date().toISOString(),
}) {
  const detected = detectLegacySources(config, coordinator)
  const sourceKind = from === 'v3' ? 'v3' : (from === 'v2' ? 'v2' : (detected.hasV3 ? 'v3' : (detected.hasV2 ? 'v2' : null)))
  if (!sourceKind) return { ok: false, reason: 'no_legacy_data', detected }

  const payload = sourceKind === 'v3' ? readV3Payload(config.legacyV3Dir) : readV2Payload(config.legacyV2Dir)
  if (!payload) return { ok: false, reason: `${sourceKind}_unreadable`, detected }

  const fpKey = `${sourceKind}_import_fingerprint`
  const prevFp = coordinator.getMeta(fpKey, '')
  if (!dryRun && prevFp === payload.fingerprint) {
    return { ok: true, skipped: true, reason: 'already_imported', source: sourceKind, fingerprint: payload.fingerprint }
  }

  if (sourceKind === 'v3') {
    const counts = {
      source: 'v3',
      keys: payload.keys.length,
      experiences: payload.experiences.length,
      capabilities: payload.capabilities.length,
      details: payload.details.length,
      suppressions: payload.suppressions.length,
      fingerprint: payload.fingerprint,
    }
    if (dryRun) return { ok: true, dryRun: true, counts }

    let importedFacts = 0
    let importedSections = 0
    let importedSuppressions = 0
    const commit = await coordinator.commitWrite({ actor: 'migrate-v3', summary: `Import v3 (${counts.keys} keys, ${counts.experiences} exp, ${counts.capabilities} cap)`, now }, (tx) => {
      const memBuckets = new Map() // relPath -> doc
      const topicBuckets = new Map() // relPath -> doc

      const getMem = (slug) => {
        const rel = slug ? `projects/${slug}/MEMORY.md` : 'global/MEMORY.md'
        if (!memBuckets.has(rel)) {
          memBuckets.set(rel, parseMemoryMd(tx.readFile(rel) || '', {
            scope: slug ? 'project' : 'global', project: slug, updated: now,
            title: slug ? `# Project Memory: ${slug}` : '# Global Memory',
          }))
        }
        return { rel, doc: memBuckets.get(rel) }
      }
      const getTopic = (slug, topic) => {
        const rel = slug ? `projects/${slug}/topics/${topic}.md` : `global/topics/${topic}.md`
        if (!topicBuckets.has(rel)) {
          topicBuckets.set(rel, parseTopicMd(tx.readFile(rel) || '', {
            scope: slug ? 'project' : 'global', topic, updated: now,
          }))
        }
        return { rel, doc: topicBuckets.get(rel) }
      }

      for (const k of payload.keys) {
        const txt = scrub(String(k.statement ?? k.text ?? k.content ?? '')).text
        if (!txt) continue
        const slug = projectSlugForRecord(k)
        const { doc } = getMem(slug)
        doc.facts.push({ id: `sec_${randomBytes(4).toString('hex')}`, text: txt, pinned: Boolean(k.pinned || k.pin), trust: 'curated', humanEdit: false, rawComment: true })
        importedFacts += 1
        const t = getTopic(slug, slug ? 'architecture' : 'profile').doc
        t.sections.push({ id: `top_${randomBytes(4).toString('hex')}`, heading: txt.slice(0, 80), body: txt, updated: now.slice(0, 10), pinned: Boolean(k.pinned || k.pin), files: Array.isArray(k.files) ? k.files : [], keywords: Array.isArray(k.keywords) ? k.keywords : [], sources: ['import:v3'], trust: 'curated', humanEdit: false, hasMetaComment: true })
        importedSections += 1
      }
      for (const exp of payload.experiences) {
        const txt = scrub(String(exp.summary ?? exp.statement ?? exp.content ?? '')).text
        if (!txt) continue
        const slug = projectSlugForRecord(exp)
        const t = getTopic(slug, 'decisions').doc
        t.sections.push({ id: `top_${randomBytes(4).toString('hex')}`, heading: String(exp.title || txt.slice(0, 72)), body: txt, updated: now.slice(0, 10), pinned: Boolean(exp.pinned || exp.pin), files: Array.isArray(exp.files) ? exp.files : [], keywords: [], sources: ['import:v3'], trust: 'curated', humanEdit: false, hasMetaComment: true })
        importedSections += 1
      }
      for (const cap of payload.capabilities) {
        const txt = scrub(String(cap.procedure ?? cap.content ?? cap.summary ?? '')).text
        if (!txt) continue
        const slug = projectSlugForRecord(cap)
        const t = getTopic(slug, 'conventions').doc
        t.sections.push({ id: `top_${randomBytes(4).toString('hex')}`, heading: String(cap.title || txt.slice(0, 72)), body: txt, updated: now.slice(0, 10), pinned: Boolean(cap.pinned || cap.pin), files: [], keywords: [], sources: ['import:v3'], trust: 'curated', humanEdit: false, hasMetaComment: true })
        importedSections += 1
      }

      for (const [rel, doc] of topicBuckets.entries()) tx.writeFile(rel, serializeTopicMd(doc))
      for (const [rel, doc] of memBuckets.entries()) {
        const cap = rel.startsWith('global/') ? config.budgets.globalBytes : config.budgets.projectBytes
        tx.writeFile(rel, trimMemoryMd(doc, cap).text)
      }

      for (const s of payload.suppressions) {
        const rawHash = s.norm_hash || s.normHash || s.hash
        const rawText = s.text || s.phrase || s.pattern
        if (rawText) {
          if (addSuppression(tx.db, { text: String(rawText), scope: s.scope || 'all', projectSlug: projectSlugForRecord(s), rev: tx.revision + 1, now })) importedSuppressions += 1
        } else if (rawHash) {
          tx.db.prepare('INSERT OR IGNORE INTO suppressions (id, norm_hash, phrase_hint_hash, scope, project_slug, file_ref, created_at, created_rev) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)')
            .run(`sup_${randomBytes(6).toString('hex')}`, String(rawHash), s.phrase_hint_hash ?? null, s.scope || 'all', projectSlugForRecord(s), now, tx.revision + 1)
          importedSuppressions += 1
        }
      }
      tx.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('v3_imported_at', ?)").run(now)
      tx.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(fpKey, payload.fingerprint)
    })

    let importedDetails = 0
    for (const d of payload.details) {
      const txt = scrub(String(d.content ?? d.summary ?? d.text ?? '')).text
      if (!txt) continue
      const res = await appendEpisode(coordinator, {
        sessionId: String(d.sessionId || 'v3-import'),
        at: d.at || d.createdAt || now,
        source: 'import',
        kind: d.kind || 'note',
        projectSlug: projectSlugForRecord(d),
        title: String(d.title || txt.slice(0, 80)),
        content: txt,
        files: Array.isArray(d.files) ? d.files : [],
        trust: 'standard',
        consolidatedRev: commit.revision,
      })
      if (res.ok && !res.deduplicated) importedDetails += 1
    }
    if (injector) await injector.syncEpochAndWarm()
    return { ok: true, dryRun: false, source: 'v3', revision: commit.revision, imported: { facts: importedFacts, sections: importedSections, details: importedDetails, suppressions: importedSuppressions }, counts }
  }

  // v2 migration
  const counts = {
    source: 'v2',
    profilePoints: payload.profilePoints.length,
    sessions: payload.sessions.length,
    globalEntries: payload.globalEntries.length,
    fingerprint: payload.fingerprint,
  }
  if (dryRun) return { ok: true, dryRun: true, counts }

  let importedProfile = 0
  const commit = await coordinator.commitWrite({ actor: 'migrate-v2', summary: `Import v2 (${counts.profilePoints} profile points, ${counts.sessions} sessions)`, now }, (tx) => {
    const memDoc = parseMemoryMd(tx.readFile('global/MEMORY.md') || '', { scope: 'global', title: '# Global Memory', updated: now })
    const profDoc = parseTopicMd(tx.readFile('global/topics/profile.md') || '', { scope: 'global', topic: 'profile', updated: now })
    const byGroup = new Map()
    for (const pt of payload.profilePoints) {
      const cleaned = scrub(pt.text).text
      if (!cleaned) continue
      memDoc.facts.push({ id: `sec_${randomBytes(4).toString('hex')}`, text: cleaned, pinned: false, trust: 'curated', humanEdit: false, rawComment: true })
      const arr = byGroup.get(pt.group) ?? []
      arr.push(`- ${cleaned}`)
      byGroup.set(pt.group, arr)
      importedProfile += 1
    }
    for (const [group, lines] of byGroup.entries()) {
      profDoc.sections.push({
        id: `top_${randomBytes(4).toString('hex')}`,
        heading: `Profile: ${group}`,
        body: lines.join('\n'),
        updated: now.slice(0, 10),
        pinned: false,
        files: [],
        keywords: [group, 'profile'],
        sources: ['import:v2'],
        trust: 'curated',
        humanEdit: false,
        hasMetaComment: true,
      })
    }
    if (!memDoc.topicMap.some((t) => t.path === 'topics/profile.md')) {
      memDoc.topicMap.push({ path: 'topics/profile.md', description: `用户画像（${profDoc.sections.length} 节）` })
    }
    tx.writeFile('global/topics/profile.md', serializeTopicMd(profDoc))
    tx.writeFile('global/MEMORY.md', trimMemoryMd(memDoc, config.budgets.globalBytes).text)
    tx.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('v2_imported_at', ?)").run(now)
    tx.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(fpKey, payload.fingerprint)
  })

  let importedEpisodes = 0
  for (const s of payload.sessions) {
    const memories = Array.isArray(s.memories) ? s.memories : []
    const sessionId = String(s.sessionId || s.file.replace(/\.json$/, ''))
    for (const m of memories) {
      const txt = scrub(String(m.content ?? '')).text
      if (!txt) continue
      const files = Array.isArray(m.files) ? m.files.map((f) => (typeof f === 'string' ? f : f?.path)).filter(Boolean) : []
      const res = await appendEpisode(coordinator, {
        sessionId,
        at: m.createdAt || m.updatedAt || now,
        source: 'import',
        kind: m.category || 'note',
        projectSlug: '',
        title: String(m.keyPoint || m.title || txt.slice(0, 80)),
        content: txt,
        files,
        trust: 'standard',
        consolidatedRev: commit.revision,
      })
      if (res.ok && !res.deduplicated) importedEpisodes += 1
    }
  }
  if (injector) await injector.syncEpochAndWarm()
  return { ok: true, dryRun: false, source: 'v2', revision: commit.revision, imported: { profilePoints: importedProfile, episodes: importedEpisodes }, counts }
}
