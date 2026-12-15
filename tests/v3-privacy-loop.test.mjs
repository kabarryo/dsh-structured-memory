/**
 * v3 privacy / forgetting loop (P1–P3):
 *   - P1 token ledger stores no raw private text / private-derived hashes, legacy
 *     messageText is scrubbed on open, and substring quote fallback is gone.
 *   - P2 /memory purge <text> and <id> both work through the real command
 *     handler; truncated dream drafts are removed; residue is reported honestly.
 *   - P3 default forget = tombstone + suppression; explicit archive is a
 *     preserve mode; default retrieval/get/injection hide forgotten roots and
 *     descendants; capture/dream cannot revive; natural-language "不要记这个"
 *     writes a suppression without minting a token.
 *
 * Everything runs in temp dirs; ~/.dsh is never touched.
 */

import { test, assert, assertEqual, fakeAgent } from './lib/harness.mjs'
import { mkdtemp, rm, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply as applyV3 } from '../src/plugin.js'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import { makeDetail, makeKey } from '../src/schema/layers.js'
import {
  hashNormalizedText, normalizeMemoryText, sha256Hex,
} from '../src/schema/privacy.js'
import { validateStore, getRecord } from '../src/schema/invariants.js'
import {
  detectForgetRequest, detectExplicitMemoryRequest,
} from '../src/capture-intent.js'
import {
  forgetObject, purgeText, isSuppressed, filterSuppressions,
} from '../src/lifecycle.js'
import { search } from '../src/retrieval/search.js'
import { recallMemory, getMemory } from '../src/retrieval/expand.js'
import {
  composeInjectionFromStore, selectLayerRecords,
} from '../src/retrieval/inject.js'
import { dreamsDirOf } from '../src/store/generations.js'

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0)

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function iso(ms) {
  return new Date(ms).toISOString()
}

function primaryDetail(content, { sessionId = 's1', seq = 1, title, at = NOW } = {}) {
  return makeDetail({
    title: title ?? content.slice(0, 60),
    content,
    kind: 'observation',
    quote: content,
    evidenceGrade: 'primary',
    source: { actor: 'user', sessionId, seq, at: iso(at) },
    scope: { level: 'global' },
    tags: [],
  }, { revision: 1, now: at })
}

function activeKey(statement, detailIds, { title, importance = 4, kind = 'fact', subjectKey, revision = 1 } = {}) {
  return makeKey({
    title: title ?? statement.slice(0, 60),
    statement,
    kind,
    importance,
    status: 'active',
    derivedFrom: detailIds,
    scope: { level: 'global' },
    tags: [],
    ...(subjectKey === undefined ? {} : { subjectKey }),
  }, { revision, now: NOW })
}

function fakePluginCtx() {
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

async function makePlugin(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-privacy-'))
  const fake = fakePluginCtx()
  const runtime = applyV3(fake.ctx, {
    memoryDir: dir,
    v3Enabled: true,
    autoDream: false,
    captureEnabled: false,
    ...extra,
  })
  await runtime.initialized
  return {
    dir,
    root: runtime.repo.root,
    config: runtime.config,
    runtime,
    repo: runtime.repo,
    fake,
    agent: (id = 's1') => fakeAgent(id),
    dispose: async () => {
      try { for (const dispose of fake.disposers) { try { dispose() } catch { /* ignore */ } } } catch { /* ignore */ }
      try { runtime.repo?.close() } catch { /* ignore */ }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

async function makeRepo(prefix = 'dsm-v3-privacy-repo-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const root = join(dir, 'v3')
  const config = normalizeConfig({ memoryDir: dir, v3Root: root })
  const repo = await openRepository({ root, config })
  return {
    dir,
    root,
    config,
    repo,
    dispose: async () => {
      try { repo.close() } catch { /* ignore */ }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

async function walkFiles(dir, base = dir, out = []) {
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

/** Raw-byte scan for every literal needle (raw and JSON-escaped). */
async function rawHits(dir, needles) {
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

// ===========================================================================
// P1 — token ledger / private bytes
// ===========================================================================

test('v3 privacy: <private> in a remember message never reaches coordination.db, backups, or token hashes', async () => {
  const env = await makePlugin()
  try {
    const SECRET = 'SECRET-TOKEN-9f3a7b'
    const publicText = '请记住：我的公开偏好是简洁'
    const rawText = `请记住：我的公开偏好是简洁<private>${SECRET}</private>`

    const token = await env.runtime.handleUserMessage({ sessionId: 's1', text: rawText, seq: 3, turn: 1 })
    assert(token !== null && token.id.startsWith('cr_'), 'public part of the request must still issue a token')
    const row = env.repo.getCaptureRequest(token.id)
    assertEqual(row.messageText, null, 'messageText is never persisted')
    assertEqual(row.messageHash, hashNormalizedText(publicText), 'messageHash is derived from the public text only')
    assertEqual(row.messageHash !== sha256Hex(normalizeMemoryText(rawText)), true, 'messageHash must not be derived from the raw secret text')
    assert(row.quoteHashes.includes(hashNormalizedText('我的公开偏好是简洁')), 'public clause hash is usable as a quote')
    assert(row.quoteHashes.includes(hashNormalizedText(publicText)), 'full public message hash is present')
    assert(!row.quoteHashes.includes(hashNormalizedText(rawText)), 'hashes must not be derived from the raw secret text')
    assert(!row.quoteHashes.includes(hashNormalizedText(SECRET)), 'no hash of the secret alone')
    assert(!JSON.stringify(row).includes(SECRET) && !JSON.stringify(row).includes('<private>'), 'token row has no raw private bytes')

    // Repository is a defensive boundary for every caller, even one that hands
    // over quote hashes derived from the raw/private text.
    const badToken = env.repo.issueCaptureRequest({
      sessionId: 's-bad', messageText: rawText,
      quoteHashes: [hashNormalizedText(rawText), hashNormalizedText(SECRET), hashNormalizedText(publicText)],
    })
    assert(!badToken.quoteHashes.includes(hashNormalizedText(rawText)), 'raw-text hash is dropped by Repository')
    assert(!badToken.quoteHashes.includes(hashNormalizedText(SECRET)), 'secret hash is dropped by Repository')
    assert(badToken.quoteHashes.includes(hashNormalizedText(publicText)), 'public hash is kept')
    assertEqual(badToken.messageText, undefined, 'token return shape never carries messageText')

    // A fresh backup taken while the token is outstanding must be clean too.
    await env.repo.backup({ label: 'privacy-check' })
    assertEqual(await rawHits(env.dir, [SECRET, '<private>']), [], 'coordination.db / WAL / generation / backup contain no secret bytes')
    assertEqual(await rawHits(env.root, [SECRET, '<private>']), [], 'v3 root contains no secret bytes')

    // Normal remember by a public clause still verifies; the token stays one-time.
    const write = await env.fake.tools.remember.execute({
      content: '我的公开偏好是简洁', quote: '我的公开偏好是简洁', captureRequestId: token.id,
    }, { agent: env.agent('s1') })
    assertEqual(write.ok, true, 'public quote still verifies')
    assertEqual(write.evidenceGrade, 'primary')
    assertEqual(write.layer, 'detail')
    assert(env.repo.getCaptureRequest(token.id).usedAt !== null, 'token consumed once')
    assertEqual(env.repo.getCaptureRequest(token.id).messageText, null, 'consumed token still stores no messageText')
    let replayError = null
    try {
      await env.fake.tools.remember.execute({ content: '我的公开偏好是简洁', quote: '我的公开偏好是简洁', captureRequestId: token.id }, { agent: env.agent('s1') })
    } catch (error) { replayError = error }
    assert(replayError !== null && /already used/.test(String(replayError.message)), 'token replay is rejected')
    // Used token rows remain in the 7-day audit window.
    assert(env.repo.coordination.listTokens({ sessionId: 's1' }).some((item) => item.id === token.id), 'used token row remains auditable')

    const store = (await env.repo.readCurrent()).store
    assert(!JSON.stringify(store).includes(SECRET), 'L1 written from the public quote has no secret')
    assert(!JSON.stringify(store).includes('<private>'), 'no <private> marker reaches the store')

    // A post-write backup is also clean.
    await env.repo.backup({ label: 'after-use' })
    assertEqual(await rawHits(env.dir, [SECRET, '<private>']), [], 'backups after remember contain no secret bytes')
  } finally {
    await env.dispose()
  }
})

test('v3 privacy: opening a ledger scrubs legacy tokens.messageText and consumeToken rejects substring quotes', async () => {
  const env = await makeRepo()
  try {
    const LEGACY_SECRET = 'LEGACY-TOKEN-42'
    const publicText = '请记住：旧账本公开部分'
    let repo = env.repo
    const token = repo.issueCaptureRequest({ sessionId: 's1', messageText: publicText, messageSeq: 5, turn: 1 })
    // Simulate an old ledger row that still kept the raw message text.
    const legacyRaw = `请记住：旧账本公开部分<private>${LEGACY_SECRET}</private>`
    repo.coordination.db.prepare('UPDATE tokens SET messageText = ? WHERE id = ?').run(legacyRaw, token.id)
    const rowBefore = repo.getCaptureRequest(token.id)
    assertEqual(rowBefore.messageText, legacyRaw, 'fixture really has legacy messageText')
    repo.close()

    repo = await openRepository({ root: env.root, config: env.config })
    env.repo = repo
    const rowAfter = repo.getCaptureRequest(token.id)
    assert(rowAfter !== null, 'token row is kept for audit retention')
    assertEqual(rowAfter.messageText, null, 'legacy messageText is cleared on open')
    assertEqual(rowAfter.messageHash, hashNormalizedText(publicText), 'public message hash is preserved')
    assertEqual(await rawHits(env.root, [LEGACY_SECRET, '<private>']), [], 'scrubbed legacy bytes are gone from the ledger')

    const detail = () => primaryDetail('Remembered port is 8080', { sessionId: 's1', seq: 6 })
    // A partial substring inside a clause no longer verifies (no messageText fallback).
    let error = null
    try {
      await repo.commit((draft) => { draft.details.push(detail()) }, {
        reason: 'remember', token: { id: token.id, sessionId: 's1', quote: '账本公开' },
      })
    } catch (caught) { error = caught }
    assertEqual(error?.code, 'not-user-request')
    assertEqual(repo.getCaptureRequest(token.id).usedAt, null, 'rejected quote leaves the token unused')
    // Full clause hash still works and the token stays one-time.
    const committed = await repo.commit((draft) => { draft.details.push(detail()) }, {
      reason: 'remember', token: { id: token.id, sessionId: 's1', quote: '旧账本公开部分' },
    })
    assertEqual(committed.revision, 1)
    assert(repo.getCaptureRequest(token.id).usedAt !== null)
    assertEqual(repo.getCaptureRequest(token.id).messageText, null)
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// P2 — purge command routing, truncated drafts, honest residue
// ===========================================================================

test('v3 privacy: /memory purge <text> and <id> both work through the real command handler', async () => {
  const env = await makePlugin()
  try {
    const TEXT_TOKEN = 'PURGE-CMD-TOKEN-42'
    const ID_TOKEN = 'PURGE-ID-TARGET-77'
    const FALLBACK_TOKEN = 'PURGE-FALLBACK-BOTH-55'
    const dText = primaryDetail(`Please erase ${TEXT_TOKEN} forever`, { sessionId: 's1', seq: 1, at: NOW })
    const dId = primaryDetail(`Erase by id target ${ID_TOKEN}`, { sessionId: 's1', seq: 2, at: NOW })
    await env.repo.commit((draft) => { draft.details.push(dText, dId) }, { reason: 'seed:purge-command', now: NOW })
    const agent = { id: 's1', session: { header: {} } }
    const run = (rawInput) => env.fake.commands.memory.handler({ rawInput, agent })

    // confirm is still required
    let result = await run(`purge ${TEXT_TOKEN}`)
    assertEqual(result.kind, 'error')
    assert(String(result.text).includes('--confirm'))
    assert((await env.repo.readCurrent()).store.details.some((detail) => detail.id === dText.id), 'unconfirmed purge writes nothing')

    // <text> path: previously misrouted as objectId -> always not-found
    result = await run(`purge ${TEXT_TOKEN} --confirm`)
    assertEqual(result.kind, 'success', String(result.text))
    assert(String(result.text).includes('硬擦除') && String(result.text).includes('DSH'), 'mentions DSH session-log caveat')
    let store = (await env.repo.readCurrent()).store
    assert(!store.details.some((detail) => detail.id === dText.id), 'text purge removed the matching detail')
    assert(store.details.some((detail) => detail.id === dId.id), 'unrelated detail survives text purge')
    assertEqual(await rawHits(env.root, [TEXT_TOKEN]), [], 'text purge left no raw bytes')

    // <id> path
    result = await run(`purge ${dId.id} --confirm`)
    assertEqual(result.kind, 'success', String(result.text))
    store = (await env.repo.readCurrent()).store
    assert(!store.details.some((detail) => detail.id === dId.id), 'id purge removed the object')
    assertEqual(await rawHits(env.root, [ID_TOKEN]), [], 'id purge left no raw bytes')

    // A previously forgotten (hidden/tombstoned) object can still be hard-erased by id.
    const HIDDEN_TOKEN = 'PURGE-HIDDEN-ID-33'
    const dHidden = primaryDetail(`Forgotten then purged ${HIDDEN_TOKEN}`, { sessionId: 's1', seq: 4, at: NOW })
    await env.repo.commit((draft) => { draft.details.push(dHidden) }, { reason: 'seed:hidden-purge', now: NOW })
    assertEqual((await run(`forget ${dHidden.id}`)).kind, 'success')
    assertEqual((await getMemory(env.repo, dHidden.id)).found, false, 'forgotten object is hidden from default get')
    result = await run(`purge ${dHidden.id} --confirm`)
    assertEqual(result.kind, 'success', String(result.text))
    assert(!(await env.repo.readCurrent()).store.details.some((detail) => detail.id === dHidden.id), 'forgotten object purged by id')
    assertEqual(await rawHits(env.root, [HIDDEN_TOKEN]), [], 'hidden-object purge left no raw bytes')

    // runtime.purge fallback: both objectId and text passed (old caller shape)
    const dFallback = primaryDetail(`Fallback both args ${FALLBACK_TOKEN}`, { sessionId: 's1', seq: 3, at: NOW })
    await env.repo.commit((draft) => { draft.details.push(dFallback) }, { reason: 'seed:fallback', now: NOW })
    const applied = await env.runtime.purge({ objectId: FALLBACK_TOKEN, text: FALLBACK_TOKEN, confirm: true })
    assertEqual(applied.ok, true, JSON.stringify({ residue: applied.residue, message: applied.message }))
    assertEqual(applied.residue, [])
    assert(!(await env.repo.readCurrent()).store.details.some((detail) => detail.id === dFallback.id))
    assertEqual(await rawHits(env.root, [FALLBACK_TOKEN]), [])
  } finally {
    await env.dispose()
  }
})

test('v3 privacy: purge removes truncated dream drafts (rawOutputSummary first 2000 chars) and residue is honest', async () => {
  const env = await makeRepo()
  try {
    const secret = 'TRUNCATED-DRAFT-TOKEN-77'
    const head = `UNIQUE-DRAFT-HEAD-${'abcdefghij'.repeat(15)}`
    const fullText = `${head} ${'lorem ipsum dolor sit amet '.repeat(80)} ${secret} ${'tail '.repeat(30)}`
    assert(fullText.length > 2000, `fixture must exceed the old 2000-char truncation (${fullText.length})`)
    const detail = primaryDetail(fullText, { sessionId: 's1', seq: 1, at: NOW })
    await env.repo.commit((draft) => { draft.details.push(detail) }, { reason: 'seed:long-draft', now: NOW })

    const truncDir = join(dreamsDirOf(env.root), 'dream-trunc')
    const hashOnlyDir = join(dreamsDirOf(env.root), 'dream-hash-only')
    const cleanDir = join(dreamsDirOf(env.root), 'dream-clean')
    await mkdir(truncDir, { recursive: true })
    await mkdir(hashOnlyDir, { recursive: true })
    await mkdir(cleanDir, { recursive: true })
    // Hand-written legacy artifact: rawOutputSummary is the first 2000 chars + ellipsis.
    await writeFile(join(truncDir, 'job.json'), JSON.stringify({
      id: 'dream-trunc', kind: 'dream', stage: 'integrate', status: 'failed', baseRevision: 1,
      rawOutputSummary: `${fullText.slice(0, 2000)}…`,
    }, null, 2))
    // New-format artifact: only length + hash metadata, no raw text; the hash
    // of the purged text is still a purge needle for derived artifacts.
    await writeFile(join(hashOnlyDir, 'job.json'), JSON.stringify({
      id: 'dream-hash-only', kind: 'dream', stage: 'integrate', status: 'failed', baseRevision: 1,
      rawOutputSummary: { redacted: true, length: fullText.length, sha256: sha256Hex(fullText), privateSpansRemoved: 0 },
    }, null, 2))
    await writeFile(join(cleanDir, 'job.json'), JSON.stringify({
      id: 'dream-clean', kind: 'dream', stage: 'integrate', status: 'failed', rawOutputSummary: 'unrelated clean output',
    }, null, 2))
    // A token bound to another session but whose message is the purged text
    // must be scrubbed too (hash-only row, no messageText).
    const otherToken = env.repo.issueCaptureRequest({ sessionId: 's-token-other', messageText: fullText, messageSeq: 3 })

    const result = await purgeText(env.repo, { text: fullText, confirm: true, now: NOW + 1000 })
    assertEqual(result.ok, true, JSON.stringify({ residue: result.residue, errors: result.validationErrors }))
    assertEqual(result.currentValid, true)
    assertEqual(result.residue, [], 'clean purge reports no residue')
    assertEqual(result.dreamsRemoved, 2, 'truncated draft + hash-only metadata artifact are both removed')
    assertEqual(result.dreamIds.slice().sort(), ['dream-hash-only', 'dream-trunc'])
    assertEqual(existsSync(truncDir), false, 'truncated draft directory removed')
    assertEqual(existsSync(hashOnlyDir), false, 'hash-only artifact directory removed')
    assertEqual(existsSync(join(cleanDir, 'job.json')), true, 'unrelated clean draft kept')
    assertEqual(env.repo.getCaptureRequest(otherToken.id), null, 'token row whose message hash matches the purged text is scrubbed')
    assertEqual(await rawHits(env.root, [secret, head.slice(0, 120)]), [], 'no truncated residue remains')

    // --- residue honesty: if the final store still contains a purged object,
    // the purge must not claim ok:true/residue:[].
    const secret2 = 'RESIDUE-HONESTY-TOKEN-88'
    const dirtyDetail = primaryDetail(`Residue check ${secret2}`, { sessionId: 's2', seq: 2, at: NOW })
    await env.repo.commit((draft) => { draft.details.push(dirtyDetail) }, { reason: 'seed:residue-check', now: NOW })
    const beforeRevision = await env.repo.currentRevision()
    const realReadCurrent = env.repo.readCurrent.bind(env.repo)
    let injected = false
    env.repo.readCurrent = async () => {
      const current = await realReadCurrent()
      if (!injected && current.revision > beforeRevision) {
        injected = true
        return { ...current, store: { ...current.store, details: [...current.store.details, dirtyDetail] } }
      }
      return current
    }
    let dirty
    try {
      dirty = await purgeText(env.repo, { text: dirtyDetail.content, confirm: true, now: NOW + 2000 })
    } finally {
      env.repo.readCurrent = realReadCurrent
    }
    assertEqual(injected, true, 'fixture injected residue into the post-purge store check')
    assertEqual(dirty.ok, false, 'ok must be false when residue remains')
    assert(dirty.residue.includes('<current-store>'), `expected <current-store> residue, got ${JSON.stringify(dirty.residue)}`)
    assert(validateStore((await env.repo.readCurrent()).store, { config: env.config }).ok, 'real current store still valid after residue check')
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// P3 — default forget = suppression; retrieval / injection hiding
// ===========================================================================

test('v3 privacy: default forget suppresses target + L1 root, hides them from recall/get/search/injection, and dream cannot revive', async () => {
  const env = await makePlugin({
    memoryModelProvider: 'test-provider',
    memoryModelName: 'test-model',
    autoMode: 'balanced',
  })
  try {
    const TOKEN = 'FORGET-ME-91c4'
    const dForget = primaryDetail(`My secret plan is ${TOKEN}`, { sessionId: 's1', seq: 11, at: NOW })
    const kForget = activeKey(`My secret plan is ${TOKEN}`, [dForget.id], { title: 'Forget target key' })
    const dPublic = primaryDetail('User prefers concise release notes.', { sessionId: 's2', seq: 1, at: NOW })
    const kPublic = activeKey('User prefers concise release notes.', [dPublic.id], { title: 'Public key', subjectKey: 'style.release-notes' })
    await env.repo.commit((draft) => { draft.details.push(dForget, dPublic); draft.keys.push(kForget, kPublic) }, {
      baseRevision: 0, reason: 'seed:forget-target', now: NOW,
    })
    const agent = { id: 's1', session: { header: {} } }
    const run = (rawInput) => env.fake.commands.memory.handler({ rawInput, agent })

    // Before forget: search / recall / get / injection all see the content.
    const beforeStore = (await env.repo.readCurrent()).store
    const preSearch = await search(env.repo, { query: TOKEN, status: 'all', limit: 20 }, {})
    assert(preSearch.items.some((item) => item.id === kForget.id) && preSearch.items.some((item) => item.id === dForget.id), 'pre-forget search sees target and root L1')
    const preRecall = await recallMemory(env.repo, { query: TOKEN, status: 'all', limit: 20 }, {})
    assert(preRecall.items.length >= 2, 'pre-forget recall sees the content')
    assertEqual((await getMemory(env.repo, kForget.id)).found, true, 'pre-forget get sees the key')
    assert(composeInjectionFromStore(beforeStore, { config: env.config, scopeCtx: {} }).text.includes(TOKEN), 'pre-forget injection contains the key')
    assert((await run(`recall ${TOKEN}`)).text.includes(TOKEN), 'pre-forget /memory recall finds it')
    assert((await run(`get ${kForget.id}`)).text.includes(TOKEN), 'pre-forget /memory get finds it')

    // Default /memory forget = tombstone + suppression.
    const forgetResult = await run(`forget ${kForget.id}`)
    assertEqual(forgetResult.kind, 'success', String(forgetResult.text))
    assert(String(forgetResult.text).includes('抑制') && String(forgetResult.text).includes('遗忘'), 'default forget wording says forgotten + suppressed')
    let store = (await env.repo.readCurrent()).store
    assertEqual(validateStore(store, { config: env.config }).ok, true)
    const kAfter = getRecord(store, 'key', kForget.id)
    assertEqual(kAfter.status, 'archived')
    assertEqual(kAfter.tombstoned, true)
    assertEqual(kAfter.tombstoneMode, 'suppress')
    const dAfter = getRecord(store, 'detail', dForget.id)
    assert(dAfter !== null, 'L1 evidence is tombstoned/suppressed, not physically deleted')
    assert(store.suppressions.length > 0, 'default forget writes durable suppressions')
    assert(store.suppressions.every((entry) => entry.createdBy === 'user'))
    const hashes = new Set(store.suppressions.map((entry) => entry.normalizedTextHash))
    assert(hashes.has(hashNormalizedText(kForget.statement)), 'statement hash suppressed')
    assert(hashes.has(hashNormalizedText(dForget.content)), 'root L1 content hash suppressed')
    assert(hashes.has(hashNormalizedText(dForget.quote)), 'root L1 quote hash suppressed')
    const stmtSupp = store.suppressions.find((entry) => entry.normalizedTextHash === hashNormalizedText(kForget.statement))
    assert(stmtSupp.sourceRefs.some((ref) => ref.sessionId === 's1' && ref.seq === 11), 'root L1 sourceRef recorded in suppression')
    assert(!JSON.stringify(store.suppressions).includes(TOKEN), 'suppression entries store hashes/refs only, not raw text')
    assert(isSuppressed(store, dForget.content) && isSuppressed(store, kForget.statement), 'isSuppressed matches target and L1 root')

    // Default retrieval / get / commands / tools / injection hide target AND root L1.
    const postSearch = await search(env.repo, { query: TOKEN, status: 'all', limit: 20 }, {})
    assertEqual(postSearch.items, [], 'default search hides forgotten target and root (even status=all / scope=all)')
    const postSearchAllScope = await search(env.repo, { query: TOKEN, status: 'all', scope: 'all', limit: 20 }, {})
    assertEqual(postSearchAllScope.items, [], 'scope/status filters cannot reveal hidden records')
    const postRecall = await recallMemory(env.repo, { query: TOKEN, status: 'all', limit: 20 }, {})
    assertEqual(postRecall.items, [], 'recall returns no forgotten content')
    assertEqual((await getMemory(env.repo, kForget.id)).found, false, 'getMemory hides forgotten target')
    assertEqual((await getMemory(env.repo, dForget.id)).found, false, 'getMemory hides root L1')
    const postRecallCommand = await run(`recall ${TOKEN}`)
    assert(String(postRecallCommand.text).includes('无命中'), '/memory recall reports no hits')
    assertEqual(String(postRecallCommand.text).includes('My secret plan'), false, '/memory recall hides forgotten content')
    assert(String((await run(`get ${kForget.id}`)).text).includes('没有找到'), '/memory get reports not found')
    const recallTool = await env.fake.tools.recall_memory.execute({ query: TOKEN, status: 'all' }, { agent })
    assertEqual(recallTool.items, [], 'recall_memory tool cannot bypass with status=all')
    const getTool = await env.fake.tools.get_memory.execute({ id: kForget.id }, { agent })
    assertEqual(getTool.found, false, 'get_memory tool respects tombstone/suppression')
    const selection = selectLayerRecords(store, { config: env.config, scopeCtx: {} })
    assert(!selection.key.some((record) => record.id === kForget.id), 'injection selection excludes forgotten key')
    assert(selection.key.some((record) => record.id === kPublic.id), 'unrelated active key still selected')
    const injection = composeInjectionFromStore(store, { config: env.config, scopeCtx: {} })
    assert(!injection.text.includes(TOKEN), 'injected context contains no forgotten content')

    // A record derived from the tombstoned/suppressed root after the forget is
    // also hidden (descendant closure), even if it is active.
    // Production writes createdRevision = the revision the record is committed
    // into (the next revision after the forget commit).
    // Under E1 a post-forget record rooted only in a suppressed/tombstoned
    // detail cannot be active; it is a candidate (and still hidden by closure).
    const orphan = { ...activeKey(`Orphan revival plan ${TOKEN}`, [dForget.id], { title: 'Orphan revival key', revision: 3 }), status: 'candidate' }
    await env.repo.commit((draft) => { draft.keys.push(orphan) }, { reason: 'seed:orphan-after-forget', now: NOW + 500 })
    store = (await env.repo.readCurrent()).store
    assertEqual(getRecord(store, 'key', orphan.id).status, 'candidate', 'orphan revival is only a candidate in the store')
    const orphanSearch = await search(env.repo, { query: TOKEN, status: 'all', limit: 50 }, {})
    assert(!orphanSearch.items.some((item) => item.id === orphan.id), 'hidden descendant is excluded from default search')
    assert(!selectLayerRecords(store, { config: env.config, scopeCtx: {} }).key.some((record) => record.id === orphan.id), 'hidden descendant is not injected')
    assert(!composeInjectionFromStore(store, { config: env.config, scopeCtx: {} }).text.includes(TOKEN), 'hidden descendant does not reach injection')

    // Capture filter drops candidates matching the suppression / sourceRef.
    assertEqual(isSuppressed(store, { content: `My secret plan is ${TOKEN}`, sessionId: 's1', seq: 11 }), true)
    assertEqual(filterSuppressions(store, [
      { content: `My secret plan is ${TOKEN}`, sessionId: 's1', messageSeq: 11 },
      { content: 'An unrelated fresh fact.', sessionId: 's9', messageSeq: 1 },
    ]).length, 1, 'capture suppression filter drops the forgotten candidate')

    // Dream attempting to re-create the suppressed key from a normal detail is
    // soft-rejected: no record is written and no revision is applied.
    const dNormal = primaryDetail('User prefers concise release notes and short changelogs.', { sessionId: 's9', seq: 3, at: NOW + 1000 })
    await env.repo.commit((draft) => { draft.details.push(dNormal) }, { reason: 'seed:normal-after-forget', now: NOW + 1000 })
    const keysBeforeDream = (await env.repo.readCurrent()).store.keys.map((key) => key.id).sort()
    const { revision } = await env.repo.readCurrent()
    const { runDreamCycle } = await import('../src/dream/runner.js')
    let modelCalls = 0
    const client = {
      async complete(options) {
        modelCalls += 1
        return {
          text: JSON.stringify({
            schema: 'dsm.dream.patch/1', stage: 'integrate', baseRevision: revision,
            summary: 'attempt to revive forgotten content',
            ops: [{
              op: 'create_key', tmpId: 'revive1', statement: `My secret plan is ${TOKEN}`,
              kind: 'fact', title: 'revived secret', derivedFrom: [dNormal.id],
            }],
          }),
          usage: { inputTokens: 20, outputTokens: 10 },
          provider: options.provider,
          model: options.model,
        }
      },
    }
    const dreamResult = await runDreamCycle({ repo: env.repo, config: env.config, client, stages: ['integrate'], now: () => NOW + 2000 })
    assertEqual(dreamResult.ok, true, JSON.stringify(dreamResult))
    assertEqual(modelCalls, 1, 'dream ran on the normal detail only')
    assertEqual(dreamResult.appliedRevisions ?? [], [], 'suppressed revival op is not applied')
    const afterDream = (await env.repo.readCurrent()).store
    assertEqual(afterDream.keys.map((key) => key.id).sort(), keysBeforeDream, 'dream cannot add a revived key')
    assert(!afterDream.keys.some((key) => key.status === 'active' && key.statement.includes(TOKEN) && key.id !== orphan.id), 'no newly revived active key exists')
    assertEqual((await search(env.repo, { query: TOKEN, status: 'all', limit: 50 }, {})).items.length, 0, 'dream attempt did not make hidden content searchable')
    assertEqual(await env.repo.currentRevision(), revision, 'no revision was written by the suppressed dream op')
  } finally {
    await env.dispose()
  }
})

test('v3 privacy: explicit archive mode writes no suppression but still hides target/root by default; audit escape hatch works', async () => {
  const env = await makePlugin()
  try {
    const TOKEN = 'ARCHIVE-ME-5e8b'
    const dTarget = primaryDetail(`Archive-only detail ${TOKEN}`, { sessionId: 's1', seq: 7, at: NOW })
    const kTarget = activeKey(`Archive-only key ${TOKEN}`, [dTarget.id], { title: 'Archive target key' })
    await env.repo.commit((draft) => { draft.details.push(dTarget); draft.keys.push(kTarget) }, {
      baseRevision: 0, reason: 'seed:archive-target', now: NOW,
    })
    const agent = { id: 's1', session: { header: {} } }
    const result = await env.fake.commands.memory.handler({ rawInput: `forget ${kTarget.id} archive`, agent })
    assertEqual(result.kind, 'success', String(result.text))
    assert(String(result.text).includes('归档') && String(result.text).includes('不写抑制'), 'explicit archive wording is not plain forget')

    const store = (await env.repo.readCurrent()).store
    assertEqual(validateStore(store, { config: env.config }).ok, true)
    const kAfter = getRecord(store, 'key', kTarget.id)
    assertEqual(kAfter.status, 'archived')
    assertEqual(kAfter.tombstoned, true)
    assertEqual(kAfter.tombstoneMode, 'archive')
    assertEqual(store.suppressions.length, 0, 'archive is the explicit preserve mode and writes no suppression')

    // Default retrieval/get/injection still hide tombstoned target + root L1.
    assertEqual((await search(env.repo, { query: TOKEN, status: 'all', limit: 20 }, {})).items, [], 'archive is hidden from default search')
    assertEqual((await getMemory(env.repo, kTarget.id)).found, false)
    assertEqual((await getMemory(env.repo, dTarget.id)).found, false)
    assert(!composeInjectionFromStore(store, { config: env.config, scopeCtx: {} }).text.includes(TOKEN), 'archive target is not injected')
    assert(String((await env.fake.commands.memory.handler({ rawInput: `recall ${TOKEN}`, agent })).text).includes('无命中'))

    // Operator/audit access is explicit and opt-in on the search/expand APIs.
    const auditSearch = await search(env.repo, { query: TOKEN, status: 'all', limit: 20 }, {}, { includeHidden: true })
    assert(auditSearch.items.some((item) => item.id === kTarget.id), 'explicit includeHidden audit search sees the archived key')
    assert(auditSearch.items.some((item) => item.id === dTarget.id), 'explicit includeHidden audit search sees the root L1')
    assertEqual((await getMemory(env.repo, kTarget.id, { includeHidden: true })).found, true, 'explicit includeHidden audit get sees the archived key')

    // The generic lifecycle default also matches the user-facing default.
    const dDefault = primaryDetail(`Default lifecycle forget ${TOKEN}`, { sessionId: 's3', seq: 1, at: NOW })
    const kDefault = activeKey(`Default lifecycle key ${TOKEN}`, [dDefault.id], { title: 'Default lifecycle key' })
    await env.repo.commit((draft) => { draft.details.push(dDefault); draft.keys.push(kDefault) }, { reason: 'seed:default-lifecycle', now: NOW + 100 })
    const applied = await forgetObject(env.repo, { objectId: kDefault.id, now: NOW + 200 })
    assertEqual(applied.ok, true)
    assertEqual(applied.mode, 'suppress', 'lifecycle forgetObject defaults to suppression')
    assert(applied.suppressed > 0)
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// P3 — natural-language "不要记这个"
// ===========================================================================

test('v3 privacy: natural-language do-not-remember writes a suppression, never a token, and false-positive phrases stay safe', async () => {
  const env = await makePlugin()
  try {
    const dEmail = primaryDetail('我的邮箱是 lin@example.com', { sessionId: 's1', seq: 12, at: NOW })
    const dPhone = primaryDetail('我的手机号是 13800000000', { sessionId: 's1', seq: 14, at: NOW })
    const dOther = primaryDetail('Unrelated note about coffee.', { sessionId: 's3', seq: 1, at: NOW })
    await env.repo.commit((draft) => { draft.details.push(dEmail, dPhone, dOther) }, {
      baseRevision: 0, reason: 'seed:do-not-remember', now: NOW,
    })
    const tokenCount = () => env.repo.coordination.listTokens().length
    const suppressCount = async () => (await env.repo.readCurrent()).store.suppressions.length

    // Detection table: narrow positives, conservative negatives.
    for (const text of ['不要记这个', '别记下来', '不用记住这件事', '不要把刚才说的话记下来', "Don't remember this", 'Forget this, please', '忘掉这个']) {
      assertEqual(detectForgetRequest(text).matched, true, `forget phrase should match: ${text}`)
    }
    for (const text of ['请记住，不要忘记我的偏好', '别忘了周五要交报告', '请记住：端口是 3080', "I can't remember this", '帮我确认一下他记住这个没有']) {
      assertEqual(detectForgetRequest(text).matched, false, `not a forget request: ${text}`)
    }
    assertEqual(detectExplicitMemoryRequest('记住这个：没有问题').matched, true, 'content containing 没有 is not mistaken for a recall question')

    // 1) "不要记这个：<existing text>" locates and suppresses the existing detail.
    const first = await env.runtime.handleUserMessage({
      sessionId: 's1', text: '不要记这个：我的邮箱是 lin@example.com', seq: 13, turn: 2,
    })
    assert(first?.ok === true && first.kind === 'forget', `expected forget result, got ${JSON.stringify(first)}`)
    assertEqual(first.targetId, dEmail.id, 'existing object located by matching text')
    assertEqual(tokenCount(), 0, 'no remember token minted for do-not-remember')
    let store = (await env.repo.readCurrent()).store
    assertEqual(store.details.length, 3, 'no L1 written and nothing physically deleted')
    assertEqual(getRecord(store, 'detail', dEmail.id).tombstoned, true, 'referenced detail tombstoned')
    assert(getRecord(store, 'detail', dPhone.id).tombstoned !== true, 'unrelated detail untouched')
    assert(store.suppressions.length > 0)
    const emailHash = hashNormalizedText(dEmail.content)
    assert(store.suppressions.some((entry) => entry.normalizedTextHash === emailHash), 'root detail text hash suppressed')
    assert(store.suppressions.some((entry) => entry.sourceRefs?.some((ref) => ref.sessionId === 's1' && ref.seq === 12)), 'root L1 sourceRef suppressed')
    assert(!JSON.stringify(store.suppressions).includes('lin@example.com'), 'suppression stores no raw text')
    assertEqual((await getMemory(env.repo, dEmail.id)).found, false, 'forgotten email detail hidden from get')

    // 2) "别记这个：..." variant also locates the object.
    const second = await env.runtime.handleUserMessage({
      sessionId: 's1', text: '别记这个：我的手机号是 13800000000', seq: 15,
    })
    assert(second?.ok === true && second.targetId === dPhone.id, 'variant locates the referenced object')
    assertEqual(tokenCount(), 0)
    store = (await env.repo.readCurrent()).store
    assertEqual(getRecord(store, 'detail', dPhone.id).tombstoned, true)
    assert(store.suppressions.some((entry) => entry.normalizedTextHash === hashNormalizedText(dPhone.content)))

    // 3) Nothing locatable: commits a hash/sourceRef-only suppression for the
    //    current sourceRef; no raw sensitive phrase is stored.
    const before = await suppressCount()
    const third = await env.runtime.handleUserMessage({
      sessionId: 's2', text: '不要记这个，太私人了', seq: 21, turn: 3,
    })
    assert(third?.ok === true && third.mode === 'suppress', JSON.stringify(third))
    assertEqual(third.targetId, null, 'nothing matched an existing object')
    assertEqual(tokenCount(), 0, 'still no token')
    store = (await env.repo.readCurrent()).store
    assert(store.suppressions.length > before, 'a standalone suppression was committed')
    assert(store.suppressions.some((entry) => entry.sourceRefs?.some((ref) => ref.sessionId === 's2' && ref.seq === 21)), 'current sourceRef suppressed')
    assert(!JSON.stringify(store.suppressions).includes('太私人了'), 'standalone suppression stores hashes only')
    assertEqual(store.details.length, 3, 'do-not-remember never writes L1')

    // English "Don't remember this" with a sourceRef behaves the same.
    const fourth = await env.runtime.handleUserMessage({ sessionId: 's2', text: "Don't remember this", seq: 22 })
    assert(fourth?.ok === true && fourth.targetId === null)
    store = (await env.repo.readCurrent()).store
    assert(store.suppressions.some((entry) => entry.sourceRefs?.some((ref) => ref.sessionId === 's2' && ref.seq === 22)))
    assertEqual(tokenCount(), 0)

    // 4) A real "请记住…" still issues exactly one token and no suppression.
    const suppressionsBeforePositive = await suppressCount()
    const token = await env.runtime.handleUserMessage({
      sessionId: 's4', text: '请记住：我的公开偏好是简洁', seq: 40, turn: 1,
    })
    assert(token !== null && token.id.startsWith('cr_'), 'explicit remember still creates a token')
    assertEqual(tokenCount(), 1)
    assertEqual(await suppressCount(), suppressionsBeforePositive, 'explicit remember writes no suppression')
    assertEqual(getRecord((await env.repo.readCurrent()).store, 'detail', dOther.id).tombstoned !== true, true)

    // 5) False-positive phrases: no token, no suppression, no L1.
    const detailsBefore = (await env.repo.readCurrent()).store.details.length
    const suppressionsBefore = await suppressCount()
    const cantRemember = await env.runtime.handleUserMessage({ sessionId: 's5', text: "I can't remember this", seq: 50, turn: 1 })
    assertEqual(cantRemember, null, '"I can\'t remember this" must not issue a token')
    const confirmQuestion = await env.runtime.handleUserMessage({ sessionId: 's5', text: '帮我确认一下他记住这个没有', seq: 51, turn: 2 })
    assertEqual(confirmQuestion, null, 'confirmation question must not issue a token')
    assertEqual(tokenCount(), 1, 'no additional tokens from false positives')
    assertEqual(await suppressCount(), suppressionsBefore, 'false positives write no suppression')
    assertEqual((await env.repo.readCurrent()).store.details.length, detailsBefore, 'false positives write no L1')
    assertEqual(detectExplicitMemoryRequest("I can't remember this").matched, false)
    assertEqual(detectExplicitMemoryRequest('帮我确认一下他记住这个没有').matched, false)
  } finally {
    await env.dispose()
  }
})
