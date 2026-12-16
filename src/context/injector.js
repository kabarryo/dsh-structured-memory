/**
 * Zero-IO startup context injector with in-memory Scope pre-warming,
 * 10 KiB project-first budget borrowing, session pinning, and instant
 * `privacy_epoch` cache invalidation (§3.1, §3.2, §3.3).
 *
 * Iron rule: `getContextText(context)` performs ZERO disk IO, ZERO SQLite
 * queries, and ZERO async waits.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureConfig } from '../config.js'
import { escapeMemoryContext, wrapMemoryContext } from '../privacy/scrub.js'
import { trimMemoryMd, utf8Bytes } from '../store/markdown.js'
import { listEpisodes } from '../store/episodes.js'
import { getCachedProjectSlug, resolveProjectScope } from './scope.js'

const GLOBAL_ONLY_CAP = 6144 // Global may borrow project budget up to 6 KiB when no project block exists

function formatRelativeAge(iso, nowMs = Date.now()) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return 'recent'
  const diffMin = Math.max(0, Math.floor((nowMs - t) / 60_000))
  if (diffMin < 1) return 'just now'
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 48) return `${diffHr}h ago`
  return `${Math.floor(diffHr / 24)}d ago`
}

function readOptionalFile(absPath) {
  return existsSync(absPath) ? readFileSync(absPath, 'utf8') : ''
}

function listRecentProjectSlugs(v4Root, limit = 5) {
  const projRoot = join(v4Root, 'projects')
  if (!existsSync(projRoot)) return []
  const entries = []
  for (const d of readdirSync(projRoot, { withFileTypes: true })) {
    if (!d.isDirectory()) continue
    const metaPath = join(projRoot, d.name, 'project.json')
    let lastActiveAt = ''
    if (existsSync(metaPath)) {
      try { lastActiveAt = JSON.parse(readFileSync(metaPath, 'utf8')).lastActiveAt || '' } catch { /* ignore */ }
    }
    entries.push({ slug: d.name, lastActiveAt })
  }
  entries.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt) || a.slug.localeCompare(b.slug))
  return entries.slice(0, limit).map((e) => e.slug)
}

function buildRecentNotesBlock(db, projectSlug, maxBytes, nowMs = Date.now()) {
  if (maxBytes <= 32) return ''
  const eps = listEpisodes(db, {
    projectSlug: projectSlug || '',
    unconsolidatedOnly: true,
    limit: 5,
  })
  if (eps.length === 0) return ''

  const header = '## Recent Notes'
  const lines = [header]
  for (const ep of eps) {
    const title = String(ep.title || '').replace(/\s+/g, ' ').slice(0, 72)
    const line = `- [${ep.id}] (${formatRelativeAge(ep.at, nowMs)}) ${title} — call memory_read("${ep.id}")`
    const candidate = [...lines, line].join('\n')
    if (utf8Bytes(candidate) > maxBytes) break
    lines.push(line)
  }
  return lines.length > 1 ? lines.join('\n') : ''
}

export class ContextInjector {
  constructor(coordinator, config = {}) {
    this.coordinator = coordinator
    this.config = ensureConfig(config)
    this.scopeCache = new Map() // key: projectSlug | 'global'
    this.sessionPins = new Map() // key: sessionId
    this.currentRevision = 0
    this.currentPrivacyEpoch = 0
    this._warming = new Set()
    this._syncing = null
  }

  /** Compile a single scope's `<memory_context>` within the 10 KiB hard ceiling (§3.3). */
  compileScope(projectSlug = '', nowMs = Date.now()) {
    const root = this.coordinator.root
    const b = this.config.budgets
    const totalLimit = b.totalBytes
    const wrapperReserve = b.wrapperBytes
    const contentBudget = Math.max(512, totalLimit - wrapperReserve)

    const projRaw = projectSlug ? readOptionalFile(join(root, 'projects', projectSlug, 'MEMORY.md')).trim() : ''
    const globalRaw = readOptionalFile(join(root, 'global', 'MEMORY.md')).trim()
    const recentBlock = buildRecentNotesBlock(this.coordinator.db, projectSlug, b.recentBytes, nowMs)
    const recentBytes = utf8Bytes(recentBlock)

    const remainingForCurated = Math.max(256, contentBudget - recentBytes - 8)
    let projCap = projRaw ? b.projectBytes : 0
    let globalCap = globalRaw ? b.globalBytes : 0

    // Borrowing rules (§3.3):
    // 1. If global uses less than its cap, lend unused bytes to current project.
    // 2. If project block is empty, global may borrow up to 6 KiB.
    if (projRaw && globalRaw) {
      const actualGlobal = utf8Bytes(globalRaw)
      if (actualGlobal < globalCap) {
        projCap += (globalCap - actualGlobal)
        globalCap = actualGlobal
      }
    } else if (projRaw && !globalRaw) {
      projCap = remainingForCurated
    } else if (!projRaw && globalRaw) {
      globalCap = Math.min(GLOBAL_ONLY_CAP, remainingForCurated)
    }

    // Enforce combined cap
    if (projCap + globalCap > remainingForCurated) {
      const overflow = (projCap + globalCap) - remainingForCurated
      globalCap = Math.max(0, globalCap - overflow)
      if (projCap > remainingForCurated - globalCap) {
        projCap = Math.max(0, remainingForCurated - globalCap)
      }
    }

    const parts = []
    let projTrimmed = { text: '', bytes: 0, trimmed: false }
    let globalTrimmed = { text: '', bytes: 0, trimmed: false }

    if (projRaw && projCap > 0) {
      projTrimmed = trimMemoryMd(projRaw, projCap)
      if (projTrimmed.text.trim()) parts.push(projTrimmed.text.trim())
    }
    if (globalRaw && globalCap > 0) {
      globalTrimmed = trimMemoryMd(globalRaw, globalCap)
      if (globalTrimmed.text.trim()) parts.push(globalTrimmed.text.trim())
    }
    if (recentBlock) parts.push(recentBlock)

    let wrapped = parts.length > 0 ? wrapMemoryContext(parts.join('\n\n')) : ''
    // Final hard byte safety guard: never exceed `totalLimit` UTF-8 bytes
    if (utf8Bytes(wrapped) > totalLimit) {
      const innerMax = Math.max(128, totalLimit - 180)
      const safeInner = escapeMemoryContext(parts.join('\n\n'))
      const buf = Buffer.from(safeInner, 'utf8')
      let cut = Math.min(buf.length, innerMax)
      while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut -= 1
      const sliced = buf.subarray(0, cut).toString('utf8').replace(/\n[^\n]*$/, '')
      wrapped = wrapMemoryContext(`${sliced}\n_(truncated)_`)
    }

    return {
      text: wrapped,
      bytes: utf8Bytes(wrapped),
      projectBytes: projTrimmed.bytes,
      globalBytes: globalTrimmed.bytes,
      recentBytes,
      trimmed: projTrimmed.trimmed || globalTrimmed.trimmed,
      projectSlug: projectSlug || '',
      revision: this.coordinator.getRevision(),
      privacyEpoch: this.coordinator.getPrivacyEpoch(),
    }
  }

  /** Pre-warm global + top N recently active projects asynchronously (startup ~10ms). */
  async warmAll({ limitProjects = 5 } = {}) {
    this.currentRevision = this.coordinator.getRevision()
    this.currentPrivacyEpoch = this.coordinator.getPrivacyEpoch()
    this.scopeCache.set('global', this.compileScope(''))
    for (const slug of listRecentProjectSlugs(this.coordinator.root, limitProjects)) {
      this.scopeCache.set(slug, this.compileScope(slug))
    }
    return this.scopeCache.size
  }

  /** Pre-warm a single project scope by cwd or projectSlug. */
  async warmScope(cwdOrSlug) {
    if (!cwdOrSlug) {
      this.currentRevision = this.coordinator.getRevision()
      this.currentPrivacyEpoch = this.coordinator.getPrivacyEpoch()
      const compiled = this.compileScope('')
      this.scopeCache.set('global', compiled)
      return compiled
    }
    const looksLikePath = cwdOrSlug.includes('/') || cwdOrSlug.includes('\\')
    const slug = looksLikePath ? (resolveProjectScope(cwdOrSlug)?.slug || '') : cwdOrSlug
    if (!slug) return this.warmScope('')
    if (this._warming.has(slug)) return this.scopeCache.get(slug) ?? null
    this._warming.add(slug)
    try {
      this.currentRevision = this.coordinator.getRevision()
      this.currentPrivacyEpoch = this.coordinator.getPrivacyEpoch()
      const compiled = this.compileScope(slug)
      this.scopeCache.set(slug, compiled)
      if (!this.scopeCache.has('global')) {
        this.scopeCache.set('global', this.compileScope(''))
      }
      return compiled
    } finally {
      this._warming.delete(slug)
    }
  }

  /**
   * Lightweight async cross-process sync: checks `current_revision` and `privacy_epoch`
   * in SQLite. If another process bumped `privacy_epoch` (forget/purge) or `revision`,
   * refreshes all cached scopes so the very next sync `getContextText` sees cleaned data.
   */
  async syncEpochAndWarm(cwd = '') {
    if (this._syncing) return this._syncing
    const run = Promise.resolve().then(async () => {
      try {
        const dbRev = this.coordinator.getRevision()
        const dbEpoch = this.coordinator.getPrivacyEpoch()
        const epochChanged = dbEpoch !== this.currentPrivacyEpoch
        const revChanged = dbRev !== this.currentRevision

        if (epochChanged || revChanged || !this.scopeCache.has('global')) {
          this.currentRevision = dbRev
          this.currentPrivacyEpoch = dbEpoch
          const keys = new Set(['global', ...this.scopeCache.keys()])
          if (cwd) {
            const info = resolveProjectScope(cwd)
            if (info?.slug) keys.add(info.slug)
          }
          for (const key of keys) {
            this.scopeCache.set(key, this.compileScope(key === 'global' ? '' : key))
          }
          if (epochChanged) {
            // Invalidate stale session pins immediately so forgotten data is never re-injected
            for (const [sid, pin] of this.sessionPins.entries()) {
              if (pin.privacyEpoch !== dbEpoch) this.sessionPins.delete(sid)
            }
          }
        } else if (cwd && !getCachedProjectSlug(cwd)) {
          await this.warmScope(cwd)
        }
      } finally {
        this._syncing = null
      }
    })
    this._syncing = run
    return run
  }

  /** Explicitly re-pin a session to the latest compiled snapshot (`/memory refresh`). */
  async refreshSession(sessionId, cwd = '') {
    await this.syncEpochAndWarm(cwd)
    const slug = cwd ? (resolveProjectScope(cwd)?.slug || '') : ''
    const compiled = (slug ? this.scopeCache.get(slug) : null) ?? this.scopeCache.get('global') ?? this.compileScope(slug)
    if (sessionId) {
      this.sessionPins.set(sessionId, {
        text: compiled.text,
        bytes: compiled.bytes,
        projectSlug: slug,
        revision: compiled.revision,
        privacyEpoch: compiled.privacyEpoch,
        upgradedFromGlobal: false,
      })
    }
    return compiled
  }

  /**
   * Synchronous `systemPrompt.context.text(context)` hot path.
   * ZERO disk IO, ZERO SQLite calls, O(1) prefix-cache stable return.
   */
  getContextText(context) {
    try {
      const sessionId = context?.session?.id
      if (!sessionId) return ''
      const cwd = context?.session?.header?.cwd || ''
      const projectSlug = getCachedProjectSlug(cwd)

      if (cwd && (!projectSlug || !this.scopeCache.has(projectSlug))) {
        queueMicrotask(() => { this.warmScope(cwd).catch(() => {}) })
      }

      const pin = this.sessionPins.get(sessionId)
      if (pin && pin.privacyEpoch === this.currentPrivacyEpoch) {
        // Workspace switch or first-turn upgrade from global fallback once project warms
        const switchedWorkspace = Boolean(projectSlug) && pin.projectSlug !== projectSlug && this.scopeCache.has(projectSlug)
        const canUpgrade = pin.upgradedFromGlobal && Boolean(projectSlug) && this.scopeCache.has(projectSlug)
        if (switchedWorkspace || canUpgrade) {
          const next = this.scopeCache.get(projectSlug)
          if (next && next.privacyEpoch === this.currentPrivacyEpoch) {
            this.sessionPins.set(sessionId, {
              text: next.text,
              bytes: next.bytes,
              projectSlug,
              revision: next.revision,
              privacyEpoch: next.privacyEpoch,
              upgradedFromGlobal: false,
            })
            return next.text
          }
        }
        return pin.text
      }

      // Fresh session or invalidated pin (privacy_epoch bumped)
      const projEntry = projectSlug ? this.scopeCache.get(projectSlug) : null
      if (projEntry && projEntry.privacyEpoch === this.currentPrivacyEpoch) {
        this.sessionPins.set(sessionId, {
          text: projEntry.text,
          bytes: projEntry.bytes,
          projectSlug,
          revision: projEntry.revision,
          privacyEpoch: projEntry.privacyEpoch,
          upgradedFromGlobal: false,
        })
        return projEntry.text
      }

      const globalEntry = this.scopeCache.get('global')
      if (globalEntry && globalEntry.privacyEpoch === this.currentPrivacyEpoch) {
        this.sessionPins.set(sessionId, {
          text: globalEntry.text,
          bytes: globalEntry.bytes,
          projectSlug: '',
          revision: globalEntry.revision,
          privacyEpoch: globalEntry.privacyEpoch,
          upgradedFromGlobal: Boolean(cwd),
        })
        return globalEntry.text
      }

      return ''
    } catch {
      return ''
    }
  }

  getStatus(projectSlug = '') {
    const entry = (projectSlug ? this.scopeCache.get(projectSlug) : null) ?? this.scopeCache.get('global') ?? null
    return {
      revision: this.currentRevision,
      privacyEpoch: this.currentPrivacyEpoch,
      warmedScopes: [...this.scopeCache.keys()],
      pinnedSessions: this.sessionPins.size,
      activeBytes: entry?.bytes ?? 0,
      projectBytes: entry?.projectBytes ?? 0,
      globalBytes: entry?.globalBytes ?? 0,
      recentBytes: entry?.recentBytes ?? 0,
      limitBytes: this.config.budgets.totalBytes,
    }
  }
}
