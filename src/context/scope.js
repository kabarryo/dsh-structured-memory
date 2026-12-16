/**
 * Git root / workspace project scope resolver with O(1) memory cache (§3.2).
 *
 * `getCachedProjectSlug(cwd)` is strictly zero-IO for synchronous `systemPrompt.context`
 * callbacks; `resolveProjectScope(cwd)` walks up for `.git` asynchronously/on-demand
 * and populates the cache.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { atomicWriteFileSync } from '../store/coordinator.js'

const cwdToScope = new Map()

function sanitizeName(name) {
  const clean = String(name || 'workspace')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return clean || 'workspace'
}

export function slugFromRootPath(rootPath) {
  const norm = resolve(String(rootPath))
  const name = sanitizeName(basename(norm))
  const hash = createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 6)
  return `${name}-${hash}`
}

function findGitRoot(startDir) {
  let cur = resolve(startDir)
  for (let depth = 0; depth < 32; depth += 1) {
    const gitPath = join(cur, '.git')
    if (existsSync(gitPath)) return cur
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

function readGitOriginRemote(gitRoot) {
  try {
    const gitEntry = join(gitRoot, '.git')
    let cfgPath = join(gitEntry, 'config')
    if (statSync(gitEntry).isFile()) {
      const ptr = readFileSync(gitEntry, 'utf8')
      const m = /^gitdir:\s*(.+)$/m.exec(ptr)
      if (m) cfgPath = join(resolve(gitRoot, m[1].trim()), 'config')
    }
    if (!existsSync(cfgPath)) return null
    const raw = readFileSync(cfgPath, 'utf8')
    const section = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(raw)
    if (!section) return null
    const urlMatch = /^\s*url\s*=\s*(.+)$/m.exec(section[1])
    return urlMatch ? urlMatch[1].trim() : null
  } catch {
    return null
  }
}

/** O(1) zero-IO lookup of cached projectSlug for a cwd (returns '' if not yet warmed). */
export function getCachedProjectSlug(cwd) {
  if (!cwd || typeof cwd !== 'string') return ''
  const norm = resolve(cwd)
  return cwdToScope.get(norm)?.slug ?? ''
}

/** Resolve workspace scope (git root or normalized cwd) and cache it. */
export function resolveProjectScope(cwd) {
  if (!cwd || typeof cwd !== 'string' || !cwd.trim()) return null
  const norm = resolve(cwd.trim())
  const cached = cwdToScope.get(norm)
  if (cached) return cached

  const gitRoot = existsSync(norm) ? findGitRoot(norm) : null
  const rootPath = gitRoot || norm
  const name = basename(rootPath) || 'workspace'
  const slug = slugFromRootPath(rootPath)
  const gitRemote = gitRoot ? readGitOriginRemote(gitRoot) : null
  const info = { slug, name, rootPath, gitRemote }
  cwdToScope.set(norm, info)
  cwdToScope.set(rootPath, info)
  return info
}

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i

export function isSafeProjectSlug(slug) {
  return typeof slug === 'string' && SAFE_SLUG_RE.test(slug) && !slug.includes('..')
}

/** Persist/refresh `projects/<slug>/project.json` metadata safely. */
export function ensureProjectMeta(v4Root, scopeInfo, now = new Date().toISOString()) {
  if (!scopeInfo?.slug || !isSafeProjectSlug(scopeInfo.slug)) {
    throw new Error(`unsafe project slug: ${String(scopeInfo?.slug ?? '')}`)
  }
  const projectsBase = resolve(v4Root, 'projects')
  const dir = resolve(projectsBase, scopeInfo.slug)
  if (!dir.startsWith(`${projectsBase}/`)) throw new Error(`project path escapes projects root: ${scopeInfo.slug}`)
  mkdirSync(dir, { recursive: true })
  const metaPath = join(dir, 'project.json')
  const payload = {
    slug: scopeInfo.slug,
    name: scopeInfo.name,
    rootPath: scopeInfo.rootPath,
    ...(scopeInfo.gitRemote ? { gitRemote: scopeInfo.gitRemote } : {}),
    lastActiveAt: now,
  }
  atomicWriteFileSync(metaPath, `${JSON.stringify(payload, null, 2)}\n`)
}

/** Clear scope cache (for tests). */
export function clearScopeCache() {
  cwdToScope.clear()
}
