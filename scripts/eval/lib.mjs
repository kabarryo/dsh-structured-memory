/**
 * Shared helpers for the B6 evaluation harness.
 *
 * Everything here is deterministic and temp-dir only:
 *   - no live ~/.dsh access (roots are mkdtemp under os.tmpdir());
 *   - the fake model is a scripted in-process client, never a network call;
 *   - real-model gating/transport lives in real-model.mjs.
 */

import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { normalizeConfig } from '../../src/config.js'
import { openRepository } from '../../src/store/repository.js'
import { apply as applyV3 } from '../../src/plugin.js'
import { makeDetail, makeKey, makeExperience, computeContextKey } from '../../src/schema/layers.js'

export const BASE = Date.UTC(2026, 11, 15, 9, 0, 0)
export const HOUR = 60 * 60 * 1000
export const WORKSPACE_A = '/tmp/dsm-eval-ws-a'
export const WORKSPACE_B = '/tmp/dsm-eval-ws-b'

export const iso = (ms = BASE) => new Date(ms).toISOString()

/* ------------------------------ temp repos ------------------------------- */

/**
 * Create a temp memoryDir + open its v3 Repository. `overrides` are flat
 * config keys (memoryModelProvider, autoMode, ...). `clock` is an optional
 * function returning ms.
 */
export async function createTempStore(overrides = {}, { now = Date.now } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-eval-'))
  const config = normalizeConfig({ memoryDir: dir, v3Root: join(dir, 'v3'), ...overrides })
  const repo = await openRepository({ config, now })
  return {
    dir,
    root: config.root,
    config,
    repo,
    async dispose() {
      try { repo.close() } catch { /* already closed */ }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

export async function withTempStore(overrides, fn, { now = Date.now } = {}) {
  const env = await createTempStore(overrides, { now })
  try {
    return await fn(env)
  } finally {
    await env.dispose()
  }
}

/** Options that make dream/capture stages believe a model is configured. */
export const FAKE_MODEL_CONFIG = Object.freeze({
  memoryModelProvider: 'eval-fake-provider',
  memoryModel: 'eval-fake-model',
  memoryModelReasoningEffort: 'low',
  captureModelProvider: 'eval-fake-provider',
  captureModel: 'eval-fake-model',
  captureModelReasoningEffort: 'low',
  autoMode: 'balanced',
  autoDream: false,
})

/* ------------------------------ fake model ------------------------------- */

/**
 * Deterministic in-process fake model. `handlers` maps stage -> function(req)
 * returning either a JSON string or `{ text, usage }`. Unknown stages throw.
 * No fetch / no network; calls are recorded for the report.
 */
export function createFakeModel(handlers = {}, { defaultUsage = { inputTokens: 100, outputTokens: 50, cacheTokens: 0 } } = {}) {
  const calls = []
  const client = {
    calls,
    async complete(req = {}) {
      const stage = typeof req.stage === 'string' && req.stage.length > 0 ? req.stage : 'unknown'
      const handler = handlers[stage]
      if (typeof handler !== 'function') {
        const error = new Error(`fake model has no handler for stage "${stage}"`)
        error.code = 'eval-fake-handler-missing'
        throw error
      }
      const value = await handler(req)
      const normalized = typeof value === 'string'
        ? { text: value, usage: { ...defaultUsage } }
        : { text: String(value?.text ?? ''), usage: { ...defaultUsage, ...(value?.usage ?? {}) } }
      calls.push({
        stage,
        provider: req.provider ?? null,
        model: req.model ?? null,
        inputTokens: normalized.usage.inputTokens ?? 0,
        outputTokens: normalized.usage.outputTokens ?? 0,
        textChars: normalized.text.length,
      })
      return {
        text: normalized.text,
        usage: normalized.usage,
        provider: req.provider ?? 'eval-fake-provider',
        model: req.model ?? 'eval-fake-model',
        finish: { kind: 'stop' },
        stage,
      }
    },
  }
  return {
    client,
    calls,
    stages() {
      return calls.map((call) => call.stage)
    },
    usage() {
      return calls.reduce((sum, call) => ({
        inputTokens: sum.inputTokens + call.inputTokens,
        outputTokens: sum.outputTokens + call.outputTokens,
      }), { inputTokens: 0, outputTokens: 0 })
    },
  }
}

export function captureJson(candidates) {
  return JSON.stringify({ schema: 'dsm.capture.extract/1', candidates })
}

export function patchJson(stage, baseRevision, ops, summary = 'eval deterministic patch') {
  return JSON.stringify({ schema: 'dsm.dream.patch/1', stage, baseRevision, summary, ops })
}

/** Build the compaction input shape captureCompaction accepts. */
export function compactionFixture({
  sessionId = 'eval-session-1',
  compactionId = 'cmp_eval_1',
  summary = 'Summary: the user stated a durable preference.',
  shadowed = [],
} = {}) {
  const messages = shadowed.map((message) => ({
    seq: message.seq,
    role: message.role,
    text: message.text,
    source: message.source ?? (message.role === 'assistant' ? { kind: 'model' } : { kind: 'user' }),
  }))
  const seqs = messages.map((message) => message.seq)
  return {
    compaction: {
      sessionId,
      compactionId,
      endedOk: true,
      summary,
      summarySeq: (seqs.length > 0 ? Math.max(...seqs) : 0) + 1,
      shadowedSeqs: seqs,
      shadowedRange: seqs.length > 0 ? { start: Math.min(...seqs), end: Math.max(...seqs) } : null,
      summaryModel: 'eval-summary-model',
      provider: 'eval-fake-provider',
    },
    shadowedMessages: messages,
  }
}

/* ------------------------------ seed records ----------------------------- */

export function primaryDetail(content, {
  title = null,
  sessionId = 'eval-session-1',
  seq = 1,
  at = BASE,
  trust = 'standard',
  kind = 'observation',
  scope = { level: 'global' },
  tags = [],
} = {}) {
  return makeDetail({
    title: title ?? content.slice(0, 60),
    content,
    quote: content,
    kind,
    evidenceGrade: 'primary',
    trust,
    source: { actor: 'user', sessionId, at: iso(at), seq },
    scope,
    tags,
  }, { revision: 1, now: at })
}

export function checkpointDetail(content, {
  title = null,
  sessionId = 'eval-session-ckpt',
  seq = 1,
  at = BASE,
  actor = 'operator',
} = {}) {
  return makeDetail({
    title: title ?? content.slice(0, 60),
    content,
    kind: 'checkpoint',
    evidenceGrade: 'checkpoint',
    source: { actor, sessionId, at: iso(at), seq },
    scope: { level: 'global' },
    tags: [],
  }, { revision: 1, now: at })
}

export function keyRecord(statement, derivedFrom, {
  id = null,
  title = null,
  kind = 'fact',
  importance = 4,
  status = 'active',
  scope = { level: 'global' },
  at = BASE,
  extra = {},
} = {}) {
  return makeKey({
    title: title ?? statement.slice(0, 60),
    statement,
    kind,
    importance,
    status,
    derivedFrom,
    scope,
    tags: [],
    ...extra,
  }, { ...(id === null ? {} : { id }), revision: 1, now: at })
}

export function experienceRecord(id, derivedFrom, {
  insight,
  situation = 'When working on the service',
  outcome = 'It worked',
  limits = 'This repository only',
  action = 'Follow the documented steps',
  status = 'active',
  family = null,
  scopeKey = 'global',
  context = null,
  at = BASE,
} = {}) {
  const familyValue = family ?? `eval-family-${id}`
  return makeExperience({
    title: id,
    status,
    situation,
    insight,
    outcome,
    limits,
    action,
    context: context ?? { scopeKey, family: familyValue, contextKey: computeContextKey(scopeKey, familyValue) },
    derivedFrom,
    scope: { level: 'global' },
    tags: [],
    trust: 'standard',
  }, { id, revision: 1, now: at })
}

/** Append records through the public Repository.commit path. */
export async function seedStore(repo, records, { now = BASE, baseRevision = null, reason = 'eval:seed' } = {}) {
  const current = baseRevision === null ? await repo.currentRevision() : baseRevision
  return repo.commit((draft) => {
    for (const collection of ['details', 'keys', 'experiences', 'capabilities', 'suppressions']) {
      const list = records?.[collection]
      if (Array.isArray(list) && list.length > 0) draft[collection].push(...list)
    }
  }, { baseRevision: current, reason, createdBy: 'operator', now })
}

/* --------------------------- plugin / injection -------------------------- */

export function fakePluginCtx() {
  const tools = {}
  const routes = []
  const contexts = []
  const commands = {}
  const listeners = {}
  const disposers = []
  const webCtx = {
    webServer: { register(route) { routes.push(route); return () => {} } },
    commands: { register(definition) { commands[definition.name] = definition; return () => {} } },
    get: () => undefined,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
  }
  const ctx = {
    tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } },
    systemPrompt: { context: (entry) => { contexts.push(entry); return () => {} } },
    on: (name, handler) => { listeners[name] = handler; return () => {} },
    inject: (_deps, callback) => { callback(webCtx) },
    get: () => undefined,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
  }
  return { ctx, tools, routes, contexts, commands, listeners, disposers }
}

/**
 * Mount the REAL applyV3() against a fake host context and a temp dir. This is
 * the production injection path used by the injection/privacy cases.
 */
export async function createPluginEnv(extra = {}, existingDir = null) {
  const dir = existingDir ?? await mkdtemp(join(tmpdir(), 'dsm-eval-plugin-'))
  const fake = fakePluginCtx()
  const runtime = applyV3(fake.ctx, {
    memoryDir: dir,
    v3Enabled: true,
    autoDream: false,
    captureEnabled: false,
    ...extra,
  })
  await runtime.initialized
  const injection = fake.contexts.find((entry) => entry.name === 'dsh-structured-memory')
  if (injection === undefined) throw new Error('applyV3 did not register the dsh-structured-memory systemPrompt.context entry')
  const contextOf = (sessionId, cwd = null) => ({
    session: { id: sessionId, header: cwd === null ? {} : { cwd } },
  })
  return {
    dir,
    root: runtime.repo.root,
    config: runtime.config,
    runtime,
    repo: runtime.repo,
    fake,
    injection,
    contextOf,
    text: (sessionId, cwd = null) => injection.text(contextOf(sessionId, cwd)),
    command: (name, rawInput, agent) => fake.commands[name].handler({ rawInput, agent }),
    agent: (id = 'eval-session-1', cwd = null) => ({ id, session: { header: cwd === null ? {} : { cwd } } }),
    async dispose() {
      try { for (const task of runtime.scopeRefresh?.values?.() ?? []) await Promise.resolve(task).catch(() => {}) } catch { /* ignore */ }
      try { for (const dispose of fake.disposers) { try { dispose() } catch { /* ignore */ } } } catch { /* ignore */ }
      try { runtime.repo?.close() } catch { /* ignore */ }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/* --------------------------------- misc ---------------------------------- */

export async function waitFor(fn, { timeout = 4000, interval = 15 } = {}) {
  const started = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error(`waitFor timed out after ${timeout}ms`)
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

/** Spawn a short-lived child and return its now-dead pid. */
export async function findDeadPid() {
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  const pid = child.pid
  await new Promise((resolve) => {
    child.once('exit', resolve)
    child.once('error', resolve)
  })
  return pid
}

export async function walkFiles(dir, base = dir, out = []) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return out
    throw error
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await walkFiles(full, base, out)
    else if (entry.isFile()) out.push({ path: full, relative: full.slice(base.length + 1).split('\\').join('/') })
  }
  return out
}

/**
 * Raw-byte scan for literal needles (raw and JSON-escaped) across every file
 * under dir, including SQLite WAL/SHM and backups. Mirrors the privacy tests.
 */
export async function rawHits(dir, needles) {
  const files = await walkFiles(dir)
  const hits = []
  for (const file of files) {
    let buffer
    try { buffer = await readFile(file.path) } catch { continue }
    const raw = buffer.toString('utf8')
    for (const needle of needles) {
      if (typeof needle !== 'string' || needle.length === 0) continue
      if (buffer.includes(Buffer.from(needle, 'utf8'))) {
        hits.push({ file: file.relative, needle: needle.slice(0, 40) })
        break
      }
      const escaped = JSON.stringify(needle).slice(1, -1)
      if (escaped.length > 0 && escaped !== needle && raw.includes(escaped)) {
        hits.push({ file: file.relative, needle: needle.slice(0, 40) })
        break
      }
    }
  }
  return hits
}

/**
 * Network guard for deterministic modes. Replaces fetch + net.Socket.connect
 * with throwing counters so any accidental network attempt is both refused and
 * reported. Restore in finally. (SQLite/temp-file work does not use net.)
 */
export function installNetworkGuard() {
  const originalFetch = globalThis.fetch
  const originalConnect = net.Socket.prototype.connect
  const attempts = []
  const deny = (kind) => {
    attempts.push(kind)
    const error = new Error(`network is disabled in deterministic eval mode (attempted ${kind})`)
    error.code = 'eval-network-disabled'
    return error
  }
  globalThis.fetch = async () => { throw deny('fetch') }
  net.Socket.prototype.connect = function blockedConnect() { throw deny('net.connect') }
  return {
    attempts,
    count: () => attempts.length,
    restore() {
      globalThis.fetch = originalFetch
      net.Socket.prototype.connect = originalConnect
    },
  }
}

/** Best-effort git metadata (read-only). */
export function gitMeta(root) {
  const run = (args) => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      return null
    }
  }
  const commit = run(['rev-parse', 'HEAD'])
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD'])
  const status = run(['status', '--porcelain'])
  const dirtyPaths = status === null ? [] : status.split('\n').filter(Boolean).map((line) => line.slice(3))
  return {
    commit,
    shortCommit: commit === null ? null : commit.slice(0, 7),
    branch,
    dirty: dirtyPaths.length > 0,
    dirtyPathCount: dirtyPaths.length,
    dirtyPaths: dirtyPaths.slice(0, 30),
  }
}

/**
 * Test count without running the suite: count static `test(` declarations in
 * tests/*.test.mjs and parse the documented total from tests/README.md.
 * `override` (from --test-count) is reported alongside, never silently replaces
 * the scanned values.
 */
export async function testCountMeta(root, override = null) {
  let staticCount = null
  let files = []
  try {
    files = (await readdir(join(root, 'tests'))).filter((name) => name.endsWith('.test.mjs')).sort()
    let count = 0
    for (const file of files) {
      const text = await readFile(join(root, 'tests', file), 'utf8')
      const matches = text.match(/^test\(/gm)
      count += matches === null ? 0 : matches.length
    }
    staticCount = count
  } catch { /* tests dir missing */ }
  let documented = null
  try {
    const readme = await readFile(join(root, 'tests', 'README.md'), 'utf8')
    const match = readme.match(/合计\s*(\d+)\s*条/)
    if (match !== null) documented = Number(match[1])
  } catch { /* README missing */ }
  const reported = override !== null && override !== undefined ? Number(override) : staticCount
  return {
    reported,
    staticCount,
    documented,
    source: override !== null && override !== undefined ? '--test-count override' : 'static count of test( declarations in tests/*.test.mjs',
    note: 'Harness does not run npm test; the full suite count at the recorded commit is reported separately by the operator. Static count includes dynamically discovered *.test.mjs files.',
    files: files.length,
  }
}

export function tailLines(text, maxLines = 6) {
  return String(text ?? '').split('\n').slice(-maxLines).join('\n')
}
