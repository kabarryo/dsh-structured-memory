/**
 * DSH compaction capture, startup catch-up, and strictly Opt-in idle transcript
 * harvest (`harvestIdleTranscripts`, default `false`) (§5.2, §5.4).
 *
 * Guarantees:
 * - `session/event` handler is synchronous and pushes all work to microtasks;
 * - Compaction is captured only on `compaction/end` without `error` + matching summary;
 * - `rawOutput` is NEVER stored;
 * - Opt-in idle harvest skips `shadowedSeqs`, `runtime-context`, `compact-checkpoint`,
 *   and assistant self-repetitions to prevent self-amplification.
 */

import { resolveProjectScope, ensureProjectMeta } from '../context/scope.js'
import { appendEpisode } from '../store/episodes.js'
import { requireModel } from '../config.js'
import { scrubText } from '../privacy/scrub.js'

/** DSH 0.3.0-rc.2 verified genuine human message predicate (§10.6). */
export function isGenuineUserMessage(event) {
  if (!event || event.type !== 'user/message') return false
  const data = event.data
  if (!data || data.role !== 'user') return false
  if (data.source?.kind !== 'user') return false
  if (event.surfaceOp && event.surfaceOp !== 'append') return false
  return true
}

export function extractUserMessageText(eventOrMsg) {
  const content = eventOrMsg?.data?.content ?? eventOrMsg?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

const MAX_PENDING_COMPACTIONS = 256
const PENDING_TTL_MS = 10 * 60 * 1000
const FILE_PATH_RE = /\b(?:src|tests|scripts|docs|packages|lib|app|config)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,8}\b/g

export function contentBlocksToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

function extractMentionedFiles(text) {
  if (!text) return []
  const matches = text.match(FILE_PATH_RE) ?? []
  return [...new Set(matches)].slice(0, 16)
}

/** Pair `compaction/start|summary|end` events in a full session event log. */
export function pairCompactionEvents(events, sessionId = '') {
  const byId = new Map()
  for (const ev of events ?? []) {
    const cid = ev?.data?.compactionId
    if (!cid) continue
    const rec = byId.get(cid) ?? { compactionId: cid, sessionId, start: null, summary: null, end: null }
    if (ev.type === 'compaction/start') rec.start = ev
    else if (ev.type === 'compaction/summary') rec.summary = ev
    else if (ev.type === 'compaction/end') rec.end = ev
    byId.set(cid, rec)
  }

  const out = []
  for (const rec of byId.values()) {
    if (!rec.end) continue
    const err = rec.end.data?.error
    const endedOk = err === undefined || err === null || String(err).trim() === ''
    if (!endedOk || !rec.summary) {
      out.push({ compactionId: rec.compactionId, sessionId, endedOk: false, error: err ? String(err) : 'no-summary' })
      continue
    }
    const summaryText = contentBlocksToText(rec.summary.data?.summary)
    const shadowedSeqs = Array.isArray(rec.summary.data?.shadowedSeqs)
      ? rec.summary.data.shadowedSeqs.map(Number).filter(Number.isFinite)
      : []
    out.push({
      compactionId: rec.compactionId,
      sessionId,
      endedOk: true,
      summaryText,
      shadowedSeqs,
      time: rec.end.time ?? rec.summary.time ?? Date.now(),
      seqRange: shadowedSeqs.length > 0 ? [Math.min(...shadowedSeqs), Math.max(...shadowedSeqs)] : null,
    })
  }
  return out
}

function recordCompactedSeqs(db, sessionId, shadowedSeqs, nowIso) {
  if (!sessionId || !Array.isArray(shadowedSeqs) || shadowedSeqs.length === 0) return
  const row = db.prepare('SELECT last_harvested_seq, compacted_seqs_json FROM harvest_cursors WHERE session_id = ?').get(sessionId)
  const prev = row ? JSON.parse(row.compacted_seqs_json || '[]') : []
  const merged = [...new Set([...prev, ...shadowedSeqs])].sort((a, b) => a - b)
  const lastSeq = row ? row.last_harvested_seq : -1
  db.prepare(`
    INSERT OR REPLACE INTO harvest_cursors (session_id, last_harvested_seq, compacted_seqs_json, updated_at)
    VALUES (?, ?, ?, ?)
  `).run(sessionId, lastSeq, JSON.stringify(merged), nowIso)
}

/** Persist one verified successful compaction into Zone A `episodes/` (idempotent). */
export async function captureCompactionRecord({ coordinator, injector, sessionId, cwd = '', compaction }) {
  if (!compaction?.endedOk) return { ok: false, reason: compaction?.error || 'failed_compaction' }
  const text = String(compaction.summaryText ?? '').trim()
  if (!text) return { ok: false, reason: 'empty_summary' }

  const projectScope = cwd ? resolveProjectScope(cwd) : null
  if (projectScope) ensureProjectMeta(coordinator.root, projectScope)

  const at = new Date(compaction.time || Date.now()).toISOString()
  const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0) || 'Compacted session summary'
  const title = firstLine.replace(/^#+\s*/, '').slice(0, 88)
  const files = extractMentionedFiles(text)

  const res = await appendEpisode(coordinator, {
    sessionId,
    at,
    source: 'compaction',
    kind: 'compaction',
    projectSlug: projectScope?.slug || '',
    cwd,
    title,
    content: text,
    files,
    seqRange: compaction.seqRange,
    compactionId: compaction.compactionId,
    trust: 'standard',
  })

  if (compaction.shadowedSeqs?.length > 0) {
    coordinator._runInImmediateTx(() => {
      recordCompactedSeqs(coordinator.db, sessionId, compaction.shadowedSeqs, at)
    })
  }
  if (res.ok && !res.deduplicated && injector) {
    queueMicrotask(() => { injector.warmScope(cwd || '').catch(() => {}) })
  }
  return res
}

/**
 * Install synchronous `session/event` compaction observer.
 * Returns `{ handleSessionEvent(session, event), health(), flush() }`.
 */
export function createCompactionObserver({ ctx, coordinator, injector, onCaptured }) {
  const pending = new Map() // `${sessionId}::${compactionId}` -> { summary, seenAt }
  const inFlight = new Set()
  const stats = {
    capturedCount: 0,
    failedCount: 0,
    lastCompactionId: null,
    lastStatus: null,
    lastError: null,
  }

  function prunePending(nowMs) {
    for (const [k, v] of pending.entries()) {
      if (nowMs - v.seenAt > PENDING_TTL_MS) pending.delete(k)
    }
    while (pending.size > MAX_PENDING_COMPACTIONS) {
      pending.delete(pending.keys().next().value)
    }
  }

  function trackTask(promise) {
    inFlight.add(promise)
    promise.finally(() => { inFlight.delete(promise) })
    return promise
  }

  function handleSessionEvent(session, event) {
    if (!session?.id || !event?.type) return
    const cid = event.data?.compactionId
    if (!cid) return
    const key = `${session.id}::${cid}`
    const nowMs = Date.now()

    if (event.type === 'compaction/start') {
      prunePending(nowMs)
      pending.set(key, { start: event, summary: null, seenAt: nowMs })
      return
    }
    if (event.type === 'compaction/summary') {
      prunePending(nowMs)
      const cur = pending.get(key) ?? { start: null, summary: null, seenAt: nowMs }
      cur.summary = event
      cur.seenAt = nowMs
      pending.set(key, cur)
      return
    }
    if (event.type === 'compaction/end') {
      const entry = pending.get(key)
      pending.delete(key)
      const err = event.data?.error
      const endedOk = err === undefined || err === null || String(err).trim() === ''
      if (!endedOk) {
        stats.failedCount += 1
        stats.lastCompactionId = cid
        stats.lastStatus = 'failed'
        stats.lastError = String(err)
        return
      }

      // Defer ALL IO & storage to a microtask so `session/event` returns immediately
      const cwd = session.header?.cwd ?? ''
      const sessionId = session.id
      trackTask(Promise.resolve().then(async () => {
        try {
          let summaryEv = entry?.summary ?? null
          // Hot-reload recovery: if listener attached after summary committed, read session log
          if (!summaryEv) {
            let events = null
            if (typeof session.readEvents === 'function') {
              try { events = await session.readEvents() } catch { events = null }
            }
            if (!events) {
              const sq = ctx?.get?.('sessionQuery')
              if (sq && typeof sq.readSession === 'function') {
                try { events = (await sq.readSession(sessionId))?.events ?? null } catch { events = null }
              }
            }
            if (Array.isArray(events)) {
              summaryEv = events.find((e) => e.type === 'compaction/summary' && e.data?.compactionId === cid) ?? null
            }
          }
          if (!summaryEv) {
            stats.lastCompactionId = cid
            stats.lastStatus = 'no-summary'
            return
          }
          const shadowedSeqs = Array.isArray(summaryEv.data?.shadowedSeqs)
            ? summaryEv.data.shadowedSeqs.map(Number).filter(Number.isFinite)
            : []
          const compaction = {
            compactionId: cid,
            sessionId,
            endedOk: true,
            summaryText: contentBlocksToText(summaryEv.data?.summary),
            shadowedSeqs,
            time: event.time ?? summaryEv.time ?? Date.now(),
            seqRange: shadowedSeqs.length > 0 ? [Math.min(...shadowedSeqs), Math.max(...shadowedSeqs)] : null,
          }
          const res = await captureCompactionRecord({ coordinator, injector, sessionId, cwd, compaction })
          stats.lastCompactionId = cid
          stats.lastStatus = res.ok ? (res.deduplicated ? 'deduplicated' : 'captured') : res.reason
          if (res.ok && !res.deduplicated) {
            stats.capturedCount += 1
            onCaptured?.(res.episode)
          }
        } catch (e) {
          stats.lastCompactionId = cid
          stats.lastStatus = 'error'
          stats.lastError = String(e?.message ?? e)
        }
      }))
    }
  }

  return {
    handleSessionEvent,
    health: () => ({ ...stats, pendingCount: pending.size }),
    flush: async () => { await Promise.all([...inFlight]) },
  }
}

async function listSessionIdsAndHeaders(ctx) {
  const sq = ctx?.get?.('sessionQuery')
  if (sq && typeof sq.listSessions === 'function' && typeof sq.readSession === 'function') {
    const records = await sq.listSessions()
    return { source: 'sessionQuery', sq, sp: null, records }
  }
  const sp = ctx?.get?.('sessionPersistence')
  if (sp && typeof sp.list === 'function' && typeof sp.open === 'function') {
    const records = await sp.list()
    return { source: 'sessionPersistence', sq: null, sp, records }
  }
  return { source: null, sq: null, sp: null, records: [] }
}

async function readFullSessionEvents({ source, sq, sp }, sessionId) {
  if (source === 'sessionQuery') {
    const snap = await sq.readSession(sessionId)
    return { header: snap?.session ?? null, events: snap?.events ?? [] }
  }
  if (source === 'sessionPersistence') {
    const handle = await sp.open(sessionId, 'read')
    try {
      const read = await handle.read()
      return { header: null, events: read?.events ?? [] }
    } finally {
      await handle.close()
    }
  }
  return { header: null, events: [] }
}

/**
 * Startup catch-up: recover successful compactions that happened while the plugin
 * was offline using `sessionQuery` (or fallback `sessionPersistence`) (§5.2).
 */
export async function startupCatchUp({ ctx, coordinator, injector, limit = 200 }) {
  const svc = await listSessionIdsAndHeaders(ctx)
  if (!svc.source) {
    return { ok: false, unavailable: true, scanned: 0, recovered: 0, errors: ['sessionQuery and sessionPersistence unavailable'] }
  }

  let scanned = 0
  let recovered = 0
  const errors = []

  for (const rec of svc.records.slice(0, limit)) {
    const sessionId = rec?.header?.id
    if (!sessionId) continue
    scanned += 1
    try {
      // Fast filter with `listEvents` when using sessionQuery (listEvents has no `data`)
      if (svc.source === 'sessionQuery' && typeof svc.sq.listEvents === 'function') {
        const evList = await svc.sq.listEvents(sessionId)
        if (!evList.some((e) => e.type === 'compaction/end')) continue
      }
      const { header, events } = await readFullSessionEvents(svc, sessionId)
      const cwd = header?.cwd ?? rec.header?.cwd ?? ''
      for (const cmp of pairCompactionEvents(events, sessionId)) {
        if (!cmp.endedOk) continue
        const res = await captureCompactionRecord({ coordinator, injector, sessionId, cwd, compaction: cmp })
        if (res.ok && !res.deduplicated) recovered += 1
      }
    } catch (err) {
      errors.push(`${sessionId}: ${err?.message ?? err}`)
    }
  }
  return { ok: errors.length === 0, unavailable: false, scanned, recovered, errors }
}

function buildHarvestDigest(events, lastHarvestedSeq, compactedSeqSet) {
  const userLines = []
  const toolLines = []
  let maxSeq = lastHarvestedSeq

  for (const ev of events) {
    const seq = Number(ev?.seq)
    if (!Number.isFinite(seq) || seq <= lastHarvestedSeq) continue
    if (seq > maxSeq) maxSeq = seq
    if (compactedSeqSet.has(seq)) continue

    if (isGenuineUserMessage(ev)) {
      const txt = scrubText(extractUserMessageText(ev)).slice(0, 600)
      if (txt) userLines.push(`[seq ${seq}] User: ${txt}`)
    } else if (ev.type === 'tool/result') {
      const raw = contentBlocksToText(ev.data?.content ?? ev.data?.output ?? '')
      const txt = scrubText(raw).slice(0, 240)
      const name = ev.data?.name || ev.data?.toolName || 'tool'
      if (txt) toolLines.push(`[seq ${seq}] Tool(${name}): ${txt}`)
    }
    // Intentionally excludes runtime-context, compact-checkpoint, and assistant self-repetitions!
  }
  return { userLines, toolLines, maxSeq }
}

function parseHarvestJson(rawText) {
  const str = String(rawText ?? '').trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(str)
  const candidate = fenced ? fenced[1].trim() : str
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try { return JSON.parse(candidate.slice(start, end + 1)) } catch { return null }
}

/**
 * Strictly Opt-in idle short-session transcript harvest (`harvestIdleTranscripts`, §5.4).
 * Default `config.harvest.enabled === false` -> does nothing and never reads transcripts.
 */
export async function harvestIdleTranscripts({
  ctx,
  coordinator,
  injector,
  config,
  llmClient,
  now = Date.now(),
}) {
  if (!config?.harvest?.enabled) {
    return { ok: true, skipped: true, reason: 'opt_in_disabled', harvested: 0 }
  }
  const modelCheck = requireModel(config)
  if (!modelCheck.ok) return { ok: false, skipped: true, reason: modelCheck.code, harvested: 0 }
  if (!llmClient || typeof llmClient.complete !== 'function') {
    return { ok: false, skipped: true, reason: 'no_llm_client', harvested: 0 }
  }

  const day = new Date(now).toISOString().slice(0, 10)
  const todayCount = coordinator.db.prepare(
    "SELECT COUNT(*) AS c FROM usage_ledger WHERE day = ? AND kind = 'harvest'",
  ).get(day).c
  if (todayCount >= config.harvest.maxPerDay) {
    return { ok: true, skipped: true, reason: 'daily_harvest_limit', harvested: 0 }
  }

  const svc = await listSessionIdsAndHeaders(ctx)
  if (!svc.source) return { ok: false, skipped: true, reason: 'session_service_unavailable', harvested: 0 }

  const idleThresholdMs = config.harvest.idleMinutes * 60_000
  let harvested = 0
  let remainingQuota = config.harvest.maxPerDay - todayCount

  for (const rec of svc.records) {
    if (remainingQuota <= 0) break
    const sessionId = rec?.header?.id
    if (!sessionId) continue

    const cursorRow = coordinator.db.prepare(
      'SELECT last_harvested_seq, compacted_seqs_json FROM harvest_cursors WHERE session_id = ?',
    ).get(sessionId)
    const lastSeq = cursorRow ? cursorRow.last_harvested_seq : -1
    const compactedSet = new Set(cursorRow ? JSON.parse(cursorRow.compacted_seqs_json || '[]') : [])

    // Fast idle & new-event pre-check via listEvents when available
    if (svc.source === 'sessionQuery' && typeof svc.sq.listEvents === 'function') {
      const metaEvs = await svc.sq.listEvents(sessionId)
      if (metaEvs.length === 0) continue
      const tail = metaEvs[metaEvs.length - 1]
      if ((now - (tail.time ?? 0)) < idleThresholdMs) continue
      if ((tail.seq ?? -1) <= lastSeq) continue
    }

    const { header, events } = await readFullSessionEvents(svc, sessionId)
    if (events.length === 0) continue
    const lastEvTime = events[events.length - 1]?.time ?? 0
    if ((now - lastEvTime) < idleThresholdMs) continue

    // Also include any compaction shadowedSeqs present directly in the session log
    for (const cmp of pairCompactionEvents(events, sessionId)) {
      if (cmp.endedOk) for (const s of cmp.shadowedSeqs ?? []) compactedSet.add(s)
    }

    const digest = buildHarvestDigest(events, lastSeq, compactedSet)
    if (digest.userLines.length < 2) {
      // Advance cursor only if there were events, or leave until >=2 user messages arrive
      continue
    }

    const cwd = header?.cwd ?? rec.header?.cwd ?? ''
    const projectScope = cwd ? resolveProjectScope(cwd) : null
    if (projectScope) ensureProjectMeta(coordinator.root, projectScope)

    const prompt = [
      'Extract up to 3 concise, durable technical takeaways (decisions, bugfixes, preferences, gotchas) from these genuine user inputs and tool outputs.',
      'Ignore transient status chatter. Return ONLY JSON: {"notes":[{"title":"...","content":"...","kind":"decision|bugfix|architecture|preference|gotcha","files":[],"keywords":[]}]}',
      '',
      '<memory_data>',
      ...digest.userLines,
      ...digest.toolLines.slice(0, 12),
      '</memory_data>',
    ].join('\n')

    const resp = await llmClient.complete({
      provider: modelCheck.model.provider,
      model: modelCheck.model.model,
      reasoningEffort: modelCheck.model.reasoningEffort,
      maxTokens: 2048,
      system: 'You distill durable engineering notes from raw session excerpts into strict JSON.',
      user: prompt,
    })

    const nowIso = new Date(now).toISOString()
    const parsed = parseHarvestJson(resp?.text)
    const notes = Array.isArray(parsed?.notes) ? parsed.notes.slice(0, 3) : []
    for (const note of notes) {
      if (!note?.title || !note?.content) continue
      const res = await appendEpisode(coordinator, {
        sessionId,
        at: nowIso,
        source: 'harvest',
        kind: note.kind || 'note',
        projectSlug: projectScope?.slug || '',
        cwd,
        title: String(note.title).slice(0, 120),
        content: String(note.content).slice(0, 2000),
        files: Array.isArray(note.files) ? note.files : [],
        keywords: Array.isArray(note.keywords) ? note.keywords : [],
        seqRange: [lastSeq + 1, digest.maxSeq],
        trust: 'standard',
      })
      if (res.ok && !res.deduplicated) harvested += 1
    }

    coordinator._runInImmediateTx(() => {
      coordinator.db.prepare(`
        INSERT OR REPLACE INTO harvest_cursors (session_id, last_harvested_seq, compacted_seqs_json, updated_at)
        VALUES (?, ?, ?, ?)
      `).run(sessionId, digest.maxSeq, JSON.stringify([...compactedSet].sort((a, b) => a - b)), nowIso)
      coordinator.db.prepare(`
        INSERT INTO usage_ledger (day, kind, provider, model, input_tokens, output_tokens, cached_tokens, created_at)
        VALUES (?, 'harvest', ?, ?, ?, ?, ?, ?)
      `).run(
        day, modelCheck.model.provider, modelCheck.model.model,
        resp?.usage?.inputTokens ?? 0, resp?.usage?.outputTokens ?? 0, resp?.usage?.cachedTokens ?? 0, nowIso,
      )
    })
    remainingQuota -= 1
    if (injector && cwd) queueMicrotask(() => { injector.warmScope(cwd).catch(() => {}) })
  }

  return { ok: true, skipped: false, harvested }
}
