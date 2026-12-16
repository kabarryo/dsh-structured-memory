/**
 * Local loopback + CSRF HTTP Bridge (`/api/dsh-structured-memory-v4`) (§6.2).
 *
 * Security chain:
 * 1. Loopback socket only (`127.0.0.1` / `::1` / `::ffff:127.0.0.1`);
 * 2. `Host` header must be loopback (anti DNS Rebinding);
 * 3. `Origin` (if present) must be same-origin loopback;
 * 4. `Sec-Fetch-Site` (if present) must be `same-origin` or `none`;
 * 5. `POST` requires `Content-Type: application/json`;
 * 6. All routes except `GET ?view=bootstrap` require `x-dsh-memory-csrf` matching
 *    `0600` `<v4Root>/bridge-token` via `timingSafeEqual`;
 * 7. All error responses pass through `scrubError()`.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { applyConfigField, requireModel, VOLATILE_FIELDS } from '../config.js'
import { scrub, scrubError } from '../privacy/scrub.js'
import { purgeMemory } from '../privacy/suppressions.js'
import { searchMemory } from '../store/fts.js'
import { appendEpisode, listEpisodes } from '../store/episodes.js'
import { detectLegacySources, migrateLegacyToV4 } from '../store/migrate.js'
import { forgetCurated, rememberCurated, setPinCurated } from '../tools/memory-tools.js'
import { isSafeProjectSlug, resolveProjectScope } from '../context/scope.js'

export const BRIDGE_PATH = '/api/dsh-structured-memory-v4'
const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i
const LOOPBACK_ORIGIN_RE = /^(?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?|dsh-app:\/\/[^/\s]+)$/i

export function ensureBridgeToken(v4Root) {
  mkdirSync(v4Root, { recursive: true })
  const p = join(v4Root, 'bridge-token')
  if (existsSync(p)) {
    const existing = readFileSync(p, 'utf8').trim()
    if (/^[0-9a-f]{64}$/i.test(existing)) return existing
  }
  const token = randomBytes(32).toString('hex')
  writeFileSync(p, `${token}\n`, { mode: 0o600 })
  try { chmodSync(p, 0o600) } catch { /* best effort */ }
  return token
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8')
  const bb = Buffer.from(String(b ?? ''), 'utf8')
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) throw Object.assign(new Error('Body too large'), { status: 413, code: 'body_too_large' })
    chunks.push(buf)
  }
  if (total === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { status: 400, code: 'invalid_json' })
  }
}

function listMarkdownTree(root) {
  const globalFiles = []
  const projects = []
  const scanDir = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith('.md')).map((d) => d.name).sort() : [])

  if (existsSync(join(root, 'global', 'MEMORY.md'))) globalFiles.push('global/MEMORY.md')
  for (const f of scanDir(join(root, 'global', 'topics'))) globalFiles.push(`global/topics/${f}`)

  const projRoot = join(root, 'projects')
  if (existsSync(projRoot)) {
    for (const d of readdirSync(projRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      const slug = d.name
      let meta = { slug, name: slug, rootPath: '' }
      const mp = join(projRoot, slug, 'project.json')
      if (existsSync(mp)) { try { meta = { ...meta, ...JSON.parse(readFileSync(mp, 'utf8')) } } catch { /* ignore */ } }
      const files = []
      if (existsSync(join(projRoot, slug, 'MEMORY.md'))) files.push(`projects/${slug}/MEMORY.md`)
      for (const f of scanDir(join(projRoot, slug, 'topics'))) files.push(`projects/${slug}/topics/${f}`)
      projects.push({ ...meta, files })
    }
  }
  return { globalFiles, projects }
}

function getSvc(ctx, name) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    const svc = ctx.get(name)
    if (svc !== undefined) return svc
    if (typeof ctx.inject === 'function') return undefined
  }
  return ctx[name]
}

async function readHostModels(ctx) {
  try {
    const llm = getSvc(ctx, 'llm')
    if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return []
    const providers = await Promise.resolve(llm.listProviders())
    const out = []
    for (const p of Array.isArray(providers) ? providers : []) {
      const pid = typeof p === 'string' ? p : (p?.provider ?? p?.id ?? '')
      if (!pid) continue
      const providerName = (typeof p === 'object' && p?.name) ? p.name : pid
      try {
        const models = await llm.listModels(pid)
        for (const m of Array.isArray(models) ? models : []) {
          out.push({ provider: m.provider || pid, providerName, id: m.id, name: m.name || m.id })
        }
      } catch { /* skip provider whose catalog fails */ }
    }
    return out
  } catch {
    return []
  }
}

async function buildStateView({ ctx, coordinator, injector, config, runtime, projectSlug = '' }) {
  const db = coordinator.db
  const injStatus = injector.getStatus(projectSlug)
  const preview = injector.compileScope(projectSlug)
  const tree = listMarkdownTree(coordinator.root)
  const sections = db.prepare('SELECT id, scope, project_slug, file_path, heading, body, files_json, keywords_json, sources_json, pinned, trust, updated_at FROM sections ORDER BY pinned DESC, updated_at DESC LIMIT 200').all()
    .map((r) => ({ ...r, pinned: Boolean(r.pinned), files: JSON.parse(r.files_json || '[]'), keywords: JSON.parse(r.keywords_json || '[]'), sources: JSON.parse(r.sources_json || '[]') }))
  const episodes = listEpisodes(db, { limit: 60 })
  const conflicts = db.prepare("SELECT * FROM conflicts WHERE status = 'open' ORDER BY created_rev DESC LIMIT 30").all()
  const suggestions = db.prepare("SELECT * FROM suggestions WHERE status = 'open' ORDER BY created_rev DESC LIMIT 30").all()
  const snapshots = coordinator.listSnapshots(20)
  const dreamRuns = db.prepare('SELECT * FROM dream_runs ORDER BY started_at DESC LIMIT 10').all()
  const day = new Date().toISOString().slice(0, 10)
  const usage = db.prepare('SELECT COALESCE(SUM(input_tokens),0) AS inputTokens, COALESCE(SUM(output_tokens),0) AS outputTokens, COALESCE(SUM(cached_tokens),0) AS cachedTokens FROM usage_ledger WHERE day = ?').get(day)
  const legacy = detectLegacySources(config, coordinator)

  return {
    now: { status: injStatus, previewText: preview.text, conflicts, suggestions, legacy },
    handbook: { ...tree, sections, episodes },
    settings: {
      memoryModel: config.memoryModel,
      modelReady: requireModel(config).ok,
      autoDream: config.autoDream,
      idleMinutes: config.idleMinutes,
      cooldownMinutes: config.cooldownMinutes,
      maxDailyInputTokens: config.budget.maxDailyInputTokens,
      maxDailyOutputTokens: config.budget.maxDailyOutputTokens,
      harvestIdleTranscripts: config.harvest.enabled,
      harvestIdleMinutes: config.harvest.idleMinutes,
      maxHarvestsPerDay: config.harvest.maxPerDay,
      models: await readHostModels(ctx),
    },
    history: { snapshots, dreamRuns, todayUsage: { day, ...usage } },
    dreamProgress: runtime?.dreamProgress ?? { running: false, phase: 'idle' },
  }
}

function safeMarkdownPath(root, relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!clean.endsWith('.md') || (!clean.startsWith('global/') && !clean.startsWith('projects/'))) {
    throw Object.assign(new Error('Invalid markdown path'), { status: 400, code: 'invalid_path' })
  }
  const base = resolve(root)
  const abs = resolve(base, clean)
  if (!abs.startsWith(`${base}/`)) throw Object.assign(new Error('Path escapes root'), { status: 403, code: 'path_escape' })
  return { rel: clean, abs }
}

/** Register the v4 HTTP bridge on `ctx.webServer`. */
export function registerMemoryBridge({ ctx, coordinator, injector, config, runtime }) {
  const webServer = getSvc(ctx, 'webServer')
  if (!webServer || typeof webServer.register !== 'function') return () => {}

  const csrfToken = ensureBridgeToken(coordinator.root)

  const handler = async (req, res) => {
    try {
      const addr = req.socket?.remoteAddress ?? ''
      if (!LOOPBACK_ADDRS.has(addr)) return sendJson(res, 403, { ok: false, code: 'loopback_only', error: 'Loopback access only' })

      const headers = req.headers ?? {}
      const host = headers.host ?? headers.Host
      if (host !== undefined && !LOOPBACK_HOST_RE.test(String(host))) {
        return sendJson(res, 403, { ok: false, code: 'invalid_host', error: 'Invalid Host header' })
      }
      const origin = headers.origin ?? headers.Origin
      if (origin !== undefined && !LOOPBACK_ORIGIN_RE.test(String(origin))) {
        return sendJson(res, 403, { ok: false, code: 'invalid_origin', error: 'Invalid Origin header' })
      }
      const fetchSite = headers['sec-fetch-site']
      if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        return sendJson(res, 403, { ok: false, code: 'cross_site_blocked', error: 'Cross-site request blocked' })
      }

      const method = String(req.method || 'GET').toUpperCase()
      const urlObj = new URL(req.url || BRIDGE_PATH, 'http://127.0.0.1')
      const view = urlObj.searchParams.get('view') || ''
      const isBootstrap = method === 'GET' && view === 'bootstrap'

      if (!isBootstrap) {
        const sentCsrf = headers['x-dsh-memory-csrf']
        if (!safeEqual(sentCsrf, csrfToken)) {
          return sendJson(res, 403, { ok: false, code: 'invalid_csrf', error: 'Missing or invalid CSRF token' })
        }
      }

      if (method === 'GET') {
        if (view === 'dream') {
          return sendJson(res, 200, { ok: true, dreamProgress: runtime?.dreamProgress ?? { running: false, phase: 'idle' } })
        }
        const projectSlug = urlObj.searchParams.get('projectSlug') || ''
        const state = await buildStateView({ ctx, coordinator, injector, config, runtime, projectSlug })
        return sendJson(res, 200, { ok: true, ...(isBootstrap ? { csrfToken } : {}), ...state })
      }

      if (method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method_not_allowed', error: 'Only GET/POST supported' })

      const ct = String(headers['content-type'] ?? headers['Content-Type'] ?? '')
      if (!/^application\/json\b/i.test(ct)) {
        return sendJson(res, 415, { ok: false, code: 'json_required', error: 'Content-Type: application/json required' })
      }

      const body = await readJsonBody(req)
      const action = String(body.action || '').trim()
      const result = await dispatchAction({ ctx, coordinator, injector, config, runtime, action, body })
      return sendJson(res, result.status ?? 200, result.payload)
    } catch (err) {
      const status = err?.status || 500
      return sendJson(res, status, { ok: false, code: err?.code || 'bridge_error', error: scrubError(err) })
    }
  }

  return webServer.register({ kind: 'exact', path: BRIDGE_PATH, handler })
}

function trustedProjectRootForSuggestion(coordinator, suggestionId) {
  const sug = coordinator.db.prepare('SELECT project_slug FROM suggestions WHERE id = ?').get(String(suggestionId || '').trim())
  if (!sug?.project_slug || !isSafeProjectSlug(sug.project_slug)) return ''
  const mp = join(coordinator.root, 'projects', sug.project_slug, 'project.json')
  if (!existsSync(mp)) return ''
  try {
    const rootPath = JSON.parse(readFileSync(mp, 'utf8')).rootPath
    return typeof rootPath === 'string' && rootPath.trim() && existsSync(rootPath) ? rootPath.trim() : ''
  } catch {
    return ''
  }
}

async function dispatchAction({ ctx, coordinator, injector, config, runtime, action, body }) {
  const rawSlug = body.projectSlug ? String(body.projectSlug).trim() : ''
  if (rawSlug && !isSafeProjectSlug(rawSlug)) {
    return { status: 400, payload: { ok: false, code: 'invalid_project_slug', error: 'Invalid projectSlug' } }
  }
  const projectScope = body.cwd ? resolveProjectScope(body.cwd) : (rawSlug ? { slug: rawSlug, name: rawSlug, rootPath: '' } : null)
  const dshHome = process.env.DSH_HOME || join(config.memoryDir, '..')

  switch (action) {
    case 'remember': {
      const res = await rememberCurated({ coordinator, injector, content: body.content, scope: body.scope || 'project', projectScope, topic: body.topic || '', pin: Boolean(body.pin), actor: 'ui' })
      return { payload: res }
    }
    case 'forget': {
      const res = await forgetCurated({ coordinator, injector, targetId: body.targetId || '', query: body.query || '', scope: body.scope || 'all', projectSlug: body.projectSlug || '', actor: 'ui' })
      return { payload: res }
    }
    case 'pin': {
      const res = await setPinCurated({ coordinator, injector, targetId: body.targetId, pinned: Boolean(body.pinned), actor: 'ui' })
      return { payload: res }
    }
    case 'file.read': {
      const { rel, abs } = safeMarkdownPath(coordinator.root, body.path)
      return { payload: { ok: true, path: rel, content: existsSync(abs) ? readFileSync(abs, 'utf8') : '' } }
    }
    case 'file.save': {
      const { rel } = safeMarkdownPath(coordinator.root, body.path)
      const cleaned = scrub(String(body.content ?? ''))
      if (cleaned.fullyPrivate) return { status: 400, payload: { ok: false, code: 'fully_private', error: 'Cannot save fully private content' } }
      const c = await coordinator.commitWrite({ actor: 'ui-edit', summary: `Edit ${rel}` }, (tx) => { tx.writeFile(rel, cleaned.text) })
      await injector.syncEpochAndWarm()
      return { payload: { ok: true, path: rel, revision: c.revision } }
    }
    case 'search': {
      const results = searchMemory(coordinator.db, { query: body.query || '', file: body.file || '', scope: body.scope || 'all', projectSlug: body.projectSlug || '', limit: body.limit ?? 20 })
      return { payload: { ok: true, results } }
    }
    case 'dream.run': {
      if (typeof runtime?.runDreamNow !== 'function') return { payload: { ok: false, error: 'Dream unavailable' } }
      const r = await runtime.runDreamNow({ all: Boolean(body.all), projectSlug: body.projectSlug || '' })
      return { payload: { ok: r.kind === 'success', code: r.code || '', message: r.text, dreamProgress: runtime?.dreamProgress } }
    }
    case 'undo': {
      const res = await coordinator.undo(body.targetRev ?? null)
      if (res.ok) await injector.syncEpochAndWarm()
      return { payload: res }
    }
    case 'purge': {
      const res = await purgeMemory(coordinator, { query: body.query || '', id: body.id || '', confirm: body.confirm === true })
      await injector.syncEpochAndWarm()
      return { payload: res }
    }
    case 'doctor': {
      const sec = coordinator.db.prepare('SELECT COUNT(*) AS c FROM sections').get().c
      const fts = coordinator.db.prepare('SELECT COUNT(*) AS c FROM sections_fts').get().c
      const ep = coordinator.db.prepare('SELECT COUNT(*) AS c FROM episodes_idx WHERE hidden = 0').get().c
      const epFts = coordinator.db.prepare('SELECT COUNT(*) AS c FROM episodes_fts').get().c
      const ok = sec === fts && ep === epFts
      return { payload: { ok, sections: sec, sectionsFts: fts, episodes: ep, episodesFts: epFts, revision: coordinator.getRevision(), privacyEpoch: coordinator.getPrivacyEpoch(), catchupUnavailable: Boolean(runtime?.health?.catchupUnavailable) } }
    }
    case 'conflict.resolve': {
      const status = body.resolution === 'accepted' ? 'accepted' : 'dismissed'
      coordinator._runInImmediateTx(() => { coordinator.db.prepare('UPDATE conflicts SET status = ? WHERE id = ?').run(status, String(body.id || '')) })
      return { payload: { ok: true, id: body.id, status } }
    }
    case 'suggestion.preview': {
      const trustedRoot = trustedProjectRootForSuggestion(coordinator, body.id)
      return { payload: runtime.previewPromotion(body.id, { projectRoot: trustedRoot, dshHome }) }
    }
    case 'suggestion.apply': {
      const trustedRoot = trustedProjectRootForSuggestion(coordinator, body.id)
      return { payload: runtime.applyPromotion(body.id, { projectRoot: trustedRoot, dshHome, confirm: body.confirm === true }) }
    }
    case 'settings.update': {
      const patch = body.patch && typeof body.patch === 'object' ? body.patch : {}
      const updated = []
      const settingsSvc = getSvc(ctx, 'settings')
      for (const [k, v] of Object.entries(patch)) {
        if (!VOLATILE_FIELDS.includes(k)) continue
        if (settingsSvc && typeof settingsSvc.mutate === 'function') {
          try { await settingsSvc.mutate('dsh-structured-memory', [{ op: 'set', path: [k], value: v }]) } catch { /* fallback below */ }
        }
        applyConfigField(config, k, v)
        updated.push(k)
      }
      return { payload: { ok: true, updated } }
    }
    case 'legacy.preview': {
      return { payload: await migrateLegacyToV4({ coordinator, injector, config, from: body.from || 'auto', dryRun: true }) }
    }
    case 'legacy.import': {
      if (body.confirm !== true) return { status: 400, payload: { ok: false, code: 'confirm_required', error: 'Confirmation required' } }
      return { payload: await migrateLegacyToV4({ coordinator, injector, config, from: body.from || 'auto', dryRun: false }) }
    }
    case 'export': {
      const tree = listMarkdownTree(coordinator.root)
      const files = {}
      for (const rel of [...tree.globalFiles, ...tree.projects.flatMap((p) => p.files)]) {
        files[rel] = readFileSync(join(coordinator.root, rel), 'utf8')
      }
      const episodes = listEpisodes(coordinator.db, { limit: 500 })
      const data = { version: 4, exportedAt: new Date().toISOString(), files, episodes }
      const checksum = createHash('sha256').update(JSON.stringify(data), 'utf8').digest('hex')
      return { payload: { ok: true, bundle: { ...data, checksum } } }
    }
    case 'import': {
      const b = body.bundle
      if (!b || typeof b !== 'object' || !b.checksum) return { status: 400, payload: { ok: false, code: 'invalid_bundle', error: 'Invalid bundle' } }
      const { checksum, ...data } = b
      const actual = createHash('sha256').update(JSON.stringify(data), 'utf8').digest('hex')
      if (actual !== checksum) return { status: 400, payload: { ok: false, code: 'checksum_mismatch', error: 'Bundle checksum mismatch' } }
      const eps = Array.isArray(data.episodes) ? data.episodes : []
      if (body.confirm !== true) return { payload: { ok: true, dryRun: true, episodeCount: eps.length, fileCount: Object.keys(data.files ?? {}).length } }
      let count = 0
      for (const ep of eps) {
        const r = await appendEpisode(coordinator, { ...ep, source: 'import', trust: 'untrusted' })
        if (r.ok && !r.deduplicated) count += 1
      }
      return { payload: { ok: true, importedEpisodes: count, trust: 'untrusted' } }
    }
    default:
      return { status: 400, payload: { ok: false, code: 'unknown_action', error: `Unknown action: ${action}` } }
  }
}
