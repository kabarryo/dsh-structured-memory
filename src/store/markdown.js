/**
 * Lossless Markdown parser, serializer, and deterministic byte-budget trimmer
 * for `MEMORY.md` and `topics/*.md` (§2.3, §3.3).
 *
 * Human-edit tolerance:
 * - Hand-written bullets in `MEMORY.md` without `<!-- dsm:... -->` are parsed
 *   as valid `trust: 'user'`, `pinned: true` items with deterministic short IDs;
 * - Hand-written `## Heading` sections in `topics/*.md` without `<!-- dsm:meta ... -->`
 *   are parsed as valid `trust: 'user'`, `pinned: true` sections with deterministic IDs.
 */

import { createHash } from 'node:crypto'

function shortHash(input) {
  return createHash('sha256').update(String(input), 'utf8').digest('hex').slice(0, 8)
}

export function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

/** Parse optional leading YAML frontmatter (`---\nkey: value\n---`). */
export function parseFrontmatter(raw) {
  const text = String(raw ?? '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) return { meta: {}, body: text }
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
    if (m) meta[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
  }
  return { meta, body: text.slice(match[0].length) }
}

export function serializeFrontmatter(meta) {
  const entries = Object.entries(meta ?? {}).filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
  if (entries.length === 0) return ''
  const lines = entries.map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]+/g, ' ')}`)
  return `---\n${lines.join('\n')}\n---\n`
}

const FACT_COMMENT_RE = /\s*<!--\s*dsm:([^>]+?)\s*-->\s*$/

function parseFactComment(line) {
  const match = FACT_COMMENT_RE.exec(line)
  if (!match) return { clean: line.trim(), attrs: null }
  const attrs = {}
  for (const part of match[1].trim().split(/\s+/)) {
    const eq = part.indexOf('=')
    if (eq > 0) attrs[part.slice(0, eq)] = part.slice(eq + 1)
  }
  return { clean: line.slice(0, match.index).trim(), attrs }
}

/** Parse `MEMORY.md` into structured facts, topic map entries, and preserved custom sections. */
export function parseMemoryMd(raw, defaults = {}) {
  const { meta, body } = parseFrontmatter(raw)
  const scope = meta.scope || defaults.scope || 'global'
  const project = meta.project || defaults.project || ''
  const updated = meta.updated || defaults.updated || ''

  const lines = body.split(/\r?\n/)
  let title = defaults.title || (scope === 'project' ? `# Project Memory: ${project || 'workspace'}` : '# Global Memory')
  const facts = []
  const topicMap = []
  const extraSections = []

  let mode = 'preamble'
  let currentExtra = null

  for (const line of lines) {
    if (/^#\s+/.test(line) && mode === 'preamble') {
      title = line.trim()
      continue
    }
    if (/^##\s+/.test(line)) {
      if (currentExtra) { extraSections.push(currentExtra); currentExtra = null }
      const heading = line.replace(/^##\s+/, '').trim()
      if (/^core facts/i.test(heading)) mode = 'facts'
      else if (/^topic map/i.test(heading)) mode = 'topics'
      else {
        mode = 'extra'
        currentExtra = { heading, lines: [] }
      }
      continue
    }

    if (mode === 'facts') {
      const m = /^\s*[-*+]\s+(.*)$/.exec(line)
      if (!m) continue
      const { clean, attrs } = parseFactComment(m[1])
      const pinPrefix = /^\[pinned\]\s*/i.test(clean)
      const text = clean.replace(/^\[pinned\]\s*/i, '').trim()
      if (!text) continue
      const humanEdit = attrs === null
      const id = attrs?.id || `mem_${shortHash(`${scope}:${project}:${text.toLowerCase()}`)}`
      const pinned = humanEdit ? true : (pinPrefix || attrs?.pinned === 'true')
      const trust = attrs?.trust || (humanEdit ? 'user' : 'curated')
      facts.push({ id, text, pinned, trust, humanEdit, rawComment: !humanEdit })
    } else if (mode === 'topics') {
      const m = /^\s*[-*+]\s+`?([^`\s—–-]+)`?\s*(?:[—–-]\s*(.*))?$/.exec(line)
      if (m) topicMap.push({ path: m[1].trim(), description: (m[2] ?? '').trim() })
    } else if (mode === 'extra' && currentExtra) {
      currentExtra.lines.push(line)
    } else if (mode === 'preamble' && /^\s*[-*+]\s+/.test(line)) {
      // Hand-written bullets before any `## ` heading still count as user facts.
      const text = line.replace(/^\s*[-*+]\s+/, '').trim()
      if (text) {
        facts.push({
          id: `mem_${shortHash(`${scope}:${project}:${text.toLowerCase()}`)}`,
          text,
          pinned: true,
          trust: 'user',
          humanEdit: true,
          rawComment: false,
        })
      }
    }
  }
  if (currentExtra) extraSections.push(currentExtra)

  return {
    meta: { ...meta, scope, ...(project ? { project } : {}), ...(updated ? { updated } : {}) },
    title,
    facts,
    topicMap,
    extraSections,
  }
}

function formatFactLine(fact) {
  const pinTag = fact.pinned && fact.rawComment ? '[pinned] ' : ''
  if (!fact.rawComment && fact.humanEdit) {
    return `- ${fact.text}`
  }
  const attrs = [`id=${fact.id}`]
  if (fact.pinned) attrs.push('pinned=true')
  if (fact.trust && fact.trust !== 'curated') attrs.push(`trust=${fact.trust}`)
  return `- ${pinTag}${fact.text} <!-- dsm:${attrs.join(' ')} -->`
}

/** Serialize parsed `MEMORY.md` document back into clean Markdown. */
export function serializeMemoryMd(doc) {
  const parts = []
  const fm = serializeFrontmatter(doc.meta)
  if (fm) parts.push(fm.trimEnd())
  parts.push(doc.title || '# Memory')

  if (doc.facts?.length > 0) {
    const factLines = doc.facts.map(formatFactLine)
    parts.push(`## Core Facts & Constraints\n${factLines.join('\n')}`)
  }
  if (doc.topicMap?.length > 0) {
    const mapLines = doc.topicMap.map((t) => (t.description ? `- \`${t.path}\` — ${t.description}` : `- \`${t.path}\``))
    parts.push(`## Topic Map (use \`memory_read\` for details)\n${mapLines.join('\n')}`)
  }
  for (const extra of doc.extraSections ?? []) {
    const body = extra.lines.join('\n').trim()
    parts.push(body ? `## ${extra.heading}\n${body}` : `## ${extra.heading}`)
  }
  return `${parts.join('\n\n')}\n`
}

/**
 * Deterministic UTF-8 byte-budget trimmer for `MEMORY.md` (§3.3).
 * Priority: pinned Core Facts > Topic Map > unpinned Core Facts > extra sections.
 * Always cuts on complete line boundaries and never exceeds `maxBytes`.
 */
export function trimMemoryMd(textOrDoc, maxBytes) {
  const limit = Math.max(128, Math.floor(Number(maxBytes) || 3584))
  const raw = typeof textOrDoc === 'string' ? textOrDoc : serializeMemoryMd(textOrDoc)
  if (utf8Bytes(raw) <= limit) return { text: raw, trimmed: false, bytes: utf8Bytes(raw) }

  const doc = typeof textOrDoc === 'string' ? parseMemoryMd(textOrDoc) : textOrDoc
  const hint = '_(truncated; use `memory_search` / `memory_read` for more)_'
  const header = `${doc.title || '# Memory'}\n`
  const budget = limit - utf8Bytes(hint) - 4

  const pinnedFacts = (doc.facts ?? []).filter((f) => f.pinned)
  const normalFacts = (doc.facts ?? []).filter((f) => !f.pinned)
  const topicLines = (doc.topicMap ?? []).map((t) => (t.description ? `- \`${t.path}\` — ${t.description}` : `- \`${t.path}\``))

  const chosenFacts = []
  const chosenTopics = []
  const render = (factsArr, topicsArr) => {
    const chunks = [header.trimEnd()]
    if (factsArr.length > 0) chunks.push(`## Core Facts & Constraints\n${factsArr.join('\n')}`)
    if (topicsArr.length > 0) chunks.push(`## Topic Map (use \`memory_read\` for details)\n${topicsArr.join('\n')}`)
    return chunks.join('\n\n')
  }

  for (const f of pinnedFacts) {
    const line = formatFactLine(f)
    if (utf8Bytes(render([...chosenFacts, line], chosenTopics)) <= budget) chosenFacts.push(line)
  }
  for (const tl of topicLines) {
    if (utf8Bytes(render(chosenFacts, [...chosenTopics, tl])) <= budget) chosenTopics.push(tl)
  }
  for (const f of normalFacts) {
    const line = formatFactLine(f)
    if (utf8Bytes(render([...chosenFacts, line], chosenTopics)) <= budget) chosenFacts.push(line)
  }

  let out = `${render(chosenFacts, chosenTopics)}\n\n${hint}\n`
  // Hard safety fallback in case even header + hint exceeded tiny custom limit
  while (utf8Bytes(out) > limit && out.includes('\n')) {
    const lines = out.trimEnd().split('\n')
    lines.pop()
    out = `${lines.join('\n')}\n`
  }
  if (utf8Bytes(out) > limit) {
    const buf = Buffer.from(out, 'utf8')
    let end = limit
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
    out = buf.subarray(0, end).toString('utf8')
  }
  return { text: out, trimmed: true, bytes: utf8Bytes(out) }
}

const TOPIC_META_RE = /^<!--\s*dsm:meta\s+(\{[\s\S]*?\})\s*-->$/

/** Parse a `topics/<name>.md` file into structured `## Heading` sections. */
export function parseTopicMd(raw, defaults = {}) {
  const { meta, body } = parseFrontmatter(raw)
  const scope = meta.scope || defaults.scope || 'project'
  const topic = meta.topic || defaults.topic || 'notes'
  const updated = meta.updated || defaults.updated || ''

  const lines = body.split(/\r?\n/)
  let title = defaults.title || `# ${topic}`
  const introLines = []
  const sections = []

  let current = null
  const flush = () => {
    if (!current) return
    let bodyLines = [...current.lines]
    while (bodyLines.length > 0 && bodyLines[0].trim() === '') bodyLines.shift()
    let parsedMeta = null
    if (bodyLines.length > 0) {
      const m = TOPIC_META_RE.exec(bodyLines[0].trim())
      if (m) {
        try { parsedMeta = JSON.parse(m[1]) } catch { parsedMeta = null }
        if (parsedMeta) bodyLines.shift()
      }
    }
    const sectionBody = bodyLines.join('\n').trim()
    const humanEdit = parsedMeta === null
    const id = parsedMeta?.id || `top_${shortHash(`${scope}:${topic}:${current.heading.toLowerCase()}`)}`
    sections.push({
      id,
      heading: current.heading,
      body: sectionBody,
      updated: parsedMeta?.updated || updated || '',
      pinned: humanEdit ? true : Boolean(parsedMeta?.pinned),
      files: Array.isArray(parsedMeta?.files) ? parsedMeta.files.map(String) : [],
      keywords: Array.isArray(parsedMeta?.keywords) ? parsedMeta.keywords.map(String) : [],
      sources: Array.isArray(parsedMeta?.sources) ? parsedMeta.sources.map(String) : [],
      trust: parsedMeta?.trust || (humanEdit ? 'user' : 'curated'),
      humanEdit,
      hasMetaComment: !humanEdit,
    })
    current = null
  }

  for (const line of lines) {
    if (!current && /^#\s+/.test(line) && introLines.length === 0) {
      title = line.trim()
      continue
    }
    if (/^##\s+/.test(line)) {
      flush()
      current = { heading: line.replace(/^##\s+/, '').trim(), lines: [] }
      continue
    }
    if (current) current.lines.push(line)
    else introLines.push(line)
  }
  flush()

  return {
    meta: { ...meta, topic, scope, ...(updated ? { updated } : {}) },
    title,
    intro: introLines.join('\n').trim(),
    sections,
  }
}

/** Serialize parsed `topics/*.md` document back into clean Markdown. */
export function serializeTopicMd(doc) {
  const parts = []
  const fm = serializeFrontmatter(doc.meta)
  if (fm) parts.push(fm.trimEnd())
  parts.push(doc.title || `# ${doc.meta?.topic || 'Notes'}`)
  if (doc.intro) parts.push(doc.intro)

  for (const s of doc.sections ?? []) {
    const lines = [`## ${s.heading}`]
    if (s.hasMetaComment !== false) {
      const metaObj = {
        id: s.id,
        updated: s.updated || doc.meta?.updated?.slice(0, 10) || '',
        pinned: Boolean(s.pinned),
        files: s.files ?? [],
        keywords: s.keywords ?? [],
        sources: s.sources ?? [],
        trust: s.trust || 'curated',
      }
      lines.push(`<!-- dsm:meta ${JSON.stringify(metaObj)} -->`)
    }
    if (s.body) {
      lines.push('')
      lines.push(s.body.trim())
    }
    parts.push(lines.join('\n'))
  }
  return `${parts.join('\n\n')}\n`
}

/** Infer `{ scope, projectSlug, kind, topic }` from a v4-relative Markdown path. */
export function classifyMarkdownPath(relPath) {
  const norm = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '')
  if (norm === 'global/MEMORY.md') return { scope: 'global', projectSlug: '', kind: 'memory', topic: 'MEMORY' }
  const gTopic = /^global\/topics\/([^/]+)\.md$/.exec(norm)
  if (gTopic) return { scope: 'global', projectSlug: '', kind: 'topic', topic: gTopic[1] }
  const pMem = /^projects\/([^/]+)\/MEMORY\.md$/.exec(norm)
  if (pMem) return { scope: 'project', projectSlug: pMem[1], kind: 'memory', topic: 'MEMORY' }
  const pTopic = /^projects\/([^/]+)\/topics\/([^/]+)\.md$/.exec(norm)
  if (pTopic) return { scope: 'project', projectSlug: pTopic[1], kind: 'topic', topic: pTopic[2] }
  return null
}

/**
 * Extract indexable SQLite `sections` rows from any curated Markdown file
 * (`MEMORY.md` facts/custom sections and `topics/*.md` sections).
 */
export function extractSectionsFromFile(relPath, content) {
  const info = classifyMarkdownPath(relPath)
  if (!info) return []
  const rows = []
  if (info.kind === 'topic') {
    const doc = parseTopicMd(content, { scope: info.scope, topic: info.topic })
    for (const s of doc.sections) {
      rows.push({
        id: s.id,
        scope: info.scope,
        projectSlug: info.projectSlug,
        filePath: relPath.replace(/\\/g, '/'),
        heading: s.heading,
        body: s.body,
        files: s.files,
        keywords: s.keywords,
        sources: s.sources,
        pinned: s.pinned ? 1 : 0,
        trust: s.trust,
        updatedAt: s.updated || doc.meta.updated || '',
      })
    }
  } else {
    const doc = parseMemoryMd(content, { scope: info.scope, project: info.projectSlug })
    const updatedAt = doc.meta.updated || ''
    for (const f of doc.facts) {
      rows.push({
        id: f.id,
        scope: info.scope,
        projectSlug: info.projectSlug,
        filePath: relPath.replace(/\\/g, '/'),
        heading: f.text.slice(0, 80),
        body: f.text,
        files: [],
        keywords: [],
        sources: [],
        pinned: f.pinned ? 1 : 0,
        trust: f.trust,
        updatedAt,
      })
    }
    for (const extra of doc.extraSections) {
      const body = extra.lines.join('\n').trim()
      if (!body) continue
      rows.push({
        id: `mem_${shortHash(`${info.scope}:${info.projectSlug}:extra:${extra.heading.toLowerCase()}`)}`,
        scope: info.scope,
        projectSlug: info.projectSlug,
        filePath: relPath.replace(/\\/g, '/'),
        heading: extra.heading,
        body,
        files: [],
        keywords: [],
        sources: [],
        pinned: 1,
        trust: 'user',
        updatedAt,
      })
    }
  }
  return rows
}
