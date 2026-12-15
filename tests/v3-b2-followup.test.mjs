/**
 * B2 follow-up privacy / scope / rollback regressions (independent verifier
 * findings):
 *   1. tokens.meta never persists the matched raw phrase — a secret in the
 *      message never reaches coordination.db, its WAL, or a backup, while the
 *      token is still usable by seq / quote;
 *   2. legacy tokens.messageText scrubbing does not stall open() behind a read
 *      snapshot, persists a retry marker, and removes raw bytes on a later open;
 *   3. forgetting does not hide healthy siblings that share a root detail, and
 *      hidden children/evidence no longer leak through getMemory;
 *   4. embedded negation under a strong remember request ("请记住：不要把密码保存
 *      下来") is remembered content, not a forget instruction;
 *   5. host context cwd changes after the first assembly recompute the scope at
 *      the same pinned revision (cold no-cwd session and mid-session switch);
 *   6. rollbackDream/repo.rollback is privacy-preserving (suppressions/tombstones
 *      survive, hidden content stays hidden, privacy epoch/caches invalidated),
 *      while a normal rollback still restores old content and creates a rev.
 *
 * Temp dirs only; ~/.dsh is never touched.
 */

import { test, assert, assertEqual } from './lib/harness.mjs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { apply as applyV3 } from '../src/plugin.js'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import { makeDetail, makeKey, makeExperience } from '../src/schema/layers.js'
import {
  forgetObject, hiddenRecordIds, PRIVACY_EPOCH_META_KEY,
} from '../src/lifecycle.js'
import { getMemory } from '../src/retrieval/expand.js'
import { search } from '../src/retrieval/search.js'
import { composeInjectionFromStore } from '../src/retrieval/inject.js'
import { writeDreamArtifacts } from '../src/dream/queue.js'
import { rollbackDream } from '../src/dream/runner.js'
import { detectForgetRequest, detectExplicitMemoryRequest } from '../src/capture-intent.js'

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0)
const WS = '/tmp/b2-followup-ws-a'
const OTHER = '/tmp/b2-followup-ws-b'

const iso = (ms = NOW) => new Date(ms).toISOString()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function detail(content, sessionId = 's1', seq = 1, scope = { level: 'global' }) {
  return makeDetail({
    title: content.slice(0, 60),
    content,
    kind: 'observation',
    quote: content,
    evidenceGrade: 'primary',
    source: { actor: 'user', sessionId, seq, at: iso(NOW) },
    scope,
    tags: [],
  }, { revision: 1, now: NOW })
}

function key(statement, derivedFrom, title, { scope = { level: 'global' }, revision = 1 } = {}) {
  return makeKey({
    title: title ?? statement.slice(0, 60),
    statement,
    kind: 'fact',
    importance: 4,
    status: 'active',
    derivedFrom,
    scope,
    tags: [],
  }, { revision, now: NOW })
}

async function makeRepo(prefix = 'dsm-b2-followup-repo-') {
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
  const dir = await mkdtemp(join(tmpdir(), 'dsm-b2-followup-plugin-'))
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
  assert(injection !== undefined, 'plugin must register the memory systemPrompt.context entry')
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
    // Call the host-registered provider exactly like DSH prompt assembly does.
    text: (sessionId, cwd = null) => injection.text(contextOf(sessionId, cwd)),
    dispose: async () => {
      try { for (const dispose of fake.disposers) { try { dispose() } catch { /* ignore */ } } } catch { /* ignore */ }
      try { runtime.repo?.close() } catch { /* ignore */ }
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

/** Raw-byte scan of every file under `dir` for every literal needle. */
async function rawHits(dir, needles) {
  const hits = []
  for (const file of await walkFiles(dir)) {
    let buffer
    try { buffer = await readFile(file.path) } catch { continue }
    for (const needle of needles) {
      if (typeof needle !== 'string' || needle.length === 0) continue
      if (buffer.includes(Buffer.from(needle, 'utf8'))) {
        hits.push({ file: file.relative, needle: needle.slice(0, 40) })
        break
      }
    }
  }
  return hits
}

async function waitFor(fn, timeout = 2500, interval = 15) {
  const started = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - started > timeout) return null
    await sleep(interval)
  }
}

// ===========================================================================
// 1. no raw phrase in tokens.meta
// ===========================================================================

test('v3 B2: explicit intent token meta stores only non-sensitive classification — secret never reaches db/WAL/backup, token still verifies', async () => {
  const env = await makePlugin()
  try {
    const SECRET = 'p@ssw0rd-9f3a7b'
    const PRIVATE = '我的私密附注'
    const text = `帮我把银行卡密码是 ${SECRET} 记住<private>${PRIVATE}</private>`
    const token = await env.runtime.handleUserMessage({ sessionId: 's1', text, seq: 3, turn: 1 })
    assert(token !== null && typeof token.id === 'string' && token.id.startsWith('cr_'), 'explicit request must mint a remember token')
    const row = env.repo.getCaptureRequest(token.id)
    assert(row !== null, 'token row must exist')
    assertEqual(row.messageText, null, 'messageText is never persisted')
    const meta = row.meta === null ? null : JSON.parse(row.meta)
    assert(meta !== null && meta.source === 'explicit-intent' && meta.strong === true, `non-sensitive classification stored: ${row.meta}`)
    assert(typeof meta.pattern === 'string' && meta.pattern.length > 0, 'pattern id is stored')
    assert(meta.phrase === undefined && JSON.stringify(row.meta).includes(SECRET) === false, 'raw matched phrase is not persisted in tokens.meta')
    assert(!JSON.stringify(row).includes(SECRET), 'token row has no secret bytes')
    assert(!JSON.stringify(row).includes(PRIVATE) && !JSON.stringify(row).includes('<private>'), 'private span never reaches the token row')

    await env.repo.backup({ label: 'after-token' })
    assertEqual(await rawHits(env.dir, [SECRET, PRIVATE, '<private>']), [], 'coordination.db/WAL/backup contain no secret or private bytes')

    // The token still verifies by its bound messageSeq (no raw text fallback).
    const committed = await env.repo.commit((draft) => {
      draft.details.push(detail('用户要求记住银行卡安全提醒（公开摘要）', 's1', 3))
    }, { reason: 'remember', token: { id: token.id, sessionId: 's1', messageSeq: 3 } })
    assert(committed.changed === true, 'token verified by messageSeq')
    assert(env.repo.getCaptureRequest(token.id).usedAt !== null, 'token consumed')
    assertEqual(await rawHits(env.dir, [SECRET, PRIVATE, '<private>']), [], 'still no secret after the token-gated commit')

    // A public text with a <private> secret also verifies by its public quote.
    const text2 = `请记住：我的公开偏好是简洁<private>${SECRET}</private>`
    const token2 = await env.runtime.handleUserMessage({ sessionId: 's2', text: text2, seq: 4, turn: 1 })
    assert(token2 !== null && token2.phrase === '请记住', 'matched phrase remains available in-memory')
    const committed2 = await env.repo.commit((draft) => {
      draft.details.push(detail('我的公开偏好是简洁', 's2', 4))
    }, { reason: 'remember', token: { id: token2.id, sessionId: 's2', quote: '我的公开偏好是简洁' } })
    assert(committed2.changed === true, 'token verified by public quote')
    assertEqual(await rawHits(env.dir, [SECRET, '<private>']), [], 'no secret bytes after quote-verified commit')
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// 2. legacy scrub never stalls open() and retries on a later open
// ===========================================================================

test('v3 B2: legacy token text scrub returns quickly behind a reader, persists a retry marker, and removes raw bytes on reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-b2-scrub-'))
  const root = join(dir, 'v3')
  const config = normalizeConfig({ memoryDir: dir, v3Root: root })
  const SECRET = 'LEGACY-SECRET-42'
  let repo = await openRepository({ root, config })
  let token
  try {
    token = repo.issueCaptureRequest({ sessionId: 's1', messageText: '请记住：公开', messageSeq: 5, turn: 1 })
    repo.coordination.db.prepare('UPDATE tokens SET messageText = ? WHERE id = ?')
      .run(`请记住：公开<private>${SECRET}</private>`, token.id)
    repo.coordination.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    repo.close()
  }

  // Hold a read snapshot from a separate connection (another process).
  const reader = new DatabaseSync(join(root, 'coordination.db'))
  let repo2 = null
  let repo3 = null
  try {
    reader.exec('PRAGMA busy_timeout = 1000;')
    reader.exec('BEGIN')
    reader.prepare('SELECT COUNT(*) AS n FROM tokens').get()

    const started = Date.now()
    repo2 = await openRepository({ root, config })
    const elapsed = Date.now() - started
    assert(elapsed < 2000, `open() with a reader snapshot must return quickly, took ${elapsed}ms`)
    assertEqual(repo2.getCaptureRequest(token.id).messageText, null, 'legacy messageText cleared despite the blocked checkpoint')
    assertEqual(repo2.coordination.getMeta('tokens_text_scrub_pending', false), true, 'retry marker persisted while compaction is blocked')
    repo2.close()
    repo2 = null

    reader.exec('COMMIT')
    reader.close()

    // Next open retries the checkpoint/VACUUM and clears the marker.
    repo3 = await openRepository({ root, config })
    assertEqual(repo3.coordination.getMeta('tokens_text_scrub_pending', false), false, 'marker cleared after compaction succeeds')
    assertEqual(repo3.getCaptureRequest(token.id).messageText, null, 'messageText stays NULL')
    assertEqual(await rawHits(root, [SECRET, '<private>']), [], 'DB and WAL no longer contain legacy secret bytes after reopen')
    repo3.close()
    repo3 = null

    // A normal open (no legacy rows, no pending marker) does no heavy work.
    const normalStart = Date.now()
    const repo4 = await openRepository({ root, config })
    assert(Date.now() - normalStart < 500, 'normal open is fast (no checkpoint/VACUUM work)')
    assertEqual(repo4.coordination.getMeta('tokens_text_scrub_pending', false), false)
    repo4.close()
  } finally {
    try { repo2?.close() } catch { /* ignore */ }
    try { repo3?.close() } catch { /* ignore */ }
    try { if (reader.isOpen !== false) { try { reader.exec('ROLLBACK') } catch { /* ignore */ } reader.close() } } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true })
  }
})

// ===========================================================================
// 3. shared-root siblings visible; hidden children/evidence filtered
// ===========================================================================

test('v3 B2: forgetting a key keeps a healthy sibling sharing its root visible and hides only the forgotten branch evidence', async () => {
  const env = await makeRepo('dsm-b2-hidden-')
  try {
    const d1 = detail('SECRET-D1 alpha', 's1', 1)
    const d2 = detail('The healthy sibling note beta.', 's1', 2)
    // Statements must be substantively grounded in their cited details: a
    // short quote plus padding no longer supports an active key (B3-A followup).
    const k1 = key('SECRET-D1 alpha', [d1.id, d2.id], 'SECRET-TITLE-K1')
    const kUnrelated = key('Sibling note beta matters', [d2.id], 'Unrelated K')
    await env.repo.commit((draft) => {
      draft.details.push(d1, d2)
      draft.keys.push(k1, kUnrelated)
    }, { reason: 'seed', now: NOW })

    await forgetObject(env.repo, { objectId: k1.id, mode: 'suppress', now: NOW + 100 })
    const store = (await env.repo.readCurrent()).store
    const hidden = hiddenRecordIds(store)
    assert(hidden.has(k1.id), 'forgotten target hidden')
    assert(hidden.has(d1.id) && hidden.has(d2.id), 'target root L1 evidence hidden')
    assert(!hidden.has(kUnrelated.id), 'healthy sibling that shares d2 is NOT hidden')

    assertEqual((await getMemory(env.repo, d2.id)).found, false, 'shared root detail itself is hidden')
    const healthy = await getMemory(env.repo, kUnrelated.id)
    assertEqual(healthy.found, true, 'healthy sibling still expands')
    assert(!healthy.evidence.details.some((item) => item.id === d2.id), 'hidden shared root is filtered from evidence.details')
    assert(!healthy.evidence.rootDetailIds.includes(d2.id), 'hidden shared root is filtered from rootDetailIds')
    assert(!JSON.stringify(healthy).includes('The healthy sibling note'), 'healthy expansion does not leak hidden root text')
    const found = await search(env.repo, { query: 'Unrelated', status: 'all', limit: 20 }, {})
    assert(found.items.some((item) => item.id === kUnrelated.id), 'healthy sibling remains searchable')
    const secretSearch = await search(env.repo, { query: 'SECRET-D1', status: 'all', limit: 20 }, {})
    assertEqual(secretSearch.items, [], 'forgotten content stays out of search')

    // A descendant created after the forget from the suppressed root is still
    // treated as a revival and hidden (createdRevision > suppression revision).
    const orphan = makeKey({ title: 'Orphan', statement: 'Orphan revival SECRET-D1 alpha', kind: 'fact', importance: 4, status: 'candidate', derivedFrom: [d1.id], scope: { level: 'global' }, tags: [] }, { revision: 3, now: NOW })
    await env.repo.commit((draft) => { draft.keys.push(orphan) }, { reason: 'orphan', now: NOW + 200 })
    const after = (await env.repo.readCurrent()).store
    assert(hiddenRecordIds(after).has(orphan.id), 'post-forget descendant of the suppressed root stays hidden')
  } finally {
    await env.dispose()
  }
})

test('v3 B2: getMemory filters hidden children (shared experience) and hidden evidence from a healthy parent', async () => {
  const env = await makeRepo('dsm-b2-hidden-children-')
  try {
    const dA = detail('SECRET-A content', 'sA', 1)
    const dB = detail('HEALTHY-B content', 'sB', 1)
    const kA = key('SECRET-A content', [dA.id], 'SECRET-A KEY TITLE')
    const kB = key('HEALTHY-B content', [dB.id], 'Healthy B key')
    const eShared = makeExperience({
      title: 'HIDDEN-EXPERIENCE-TITLE-SECRET',
      situation: 'when testing',
      insight: 'SECRET-A insight',
      action: 'do x',
      outcome: 'good',
      limits: 'none',
      context: { scopeKey: 'global', family: 'memory' },
      derivedFrom: [kA.id, kB.id],
      status: 'active',
      scope: { level: 'global' },
      tags: [],
      trust: 'standard',
    }, { revision: 1, now: NOW })
    await env.repo.commit((draft) => {
      draft.details.push(dA, dB)
      draft.keys.push(kA, kB)
      draft.experiences.push(eShared)
    }, { reason: 'seed', now: NOW })

    await forgetObject(env.repo, { objectId: kA.id, mode: 'archive', now: NOW + 100 })
    const store = (await env.repo.readCurrent()).store
    assert(hiddenRecordIds(store).has(eShared.id), 'shared experience archived with kA is hidden')
    const healthy = await getMemory(env.repo, kB.id)
    assertEqual(healthy.found, true, 'healthy parent key remains visible')
    assertEqual(healthy.children, [], 'hidden child experience is filtered out of children')
    assert(!JSON.stringify(healthy).includes('HIDDEN-EXPERIENCE-TITLE-SECRET'), 'hidden child title/ID never leaks')
    assertEqual((await getMemory(env.repo, kA.id)).found, false)
    assertEqual((await getMemory(env.repo, eShared.id)).found, false)
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// 4. embedded negation / "I can't remember" under a strong remember request
// ===========================================================================

const EMBEDDED_REMEMBER_CASES = [
  '请记住：不要把密码保存下来 SECRET-PASS-123',
  '请记住：不要把这个 token 写进记忆',
  '请记住：不要把 API key 记录在日志里',
  '记住，不要记录密码',
  '帮我记住：不要保存任何密钥',
  'Please remember: do not save this password anywhere',
  "Please remember that I can't remember names easily",
  'Please remember: I cannot recall phone numbers',
  'Please remember that I never remember birthdays',
]

test('v3 B2: embedded negation and "I can\'t remember" under a strong remember request are not forget instructions', () => {
  for (const text of EMBEDDED_REMEMBER_CASES) {
    const explicit = detectExplicitMemoryRequest(text)
    const forget = detectForgetRequest(text)
    assert(explicit.matched === true && explicit.strong === true, `should be a strong remember request: ${text} => ${JSON.stringify(explicit)}`)
    assertEqual(forget.matched, false, `not a forget request: ${text}`)
  }
  for (const text of [
    "I can't remember this",
    '帮我确认一下他记住这个没有',
    '不要记这个',
    '别记了，这个不重要',
    '不要把刚才说的话记下来',
    '不要把这个错误记录下来',
  ]) {
    assertEqual(detectExplicitMemoryRequest(text).matched, false, `must not mint a remember token: ${text}`)
  }
  for (const text of ['不要记这个', '别记下来', '不要把刚才说的话记下来']) {
    assertEqual(detectForgetRequest(text).matched, true, `true forget instruction: ${text}`)
  }
  assertEqual(detectForgetRequest('别忘了周五要交报告').matched, false)
  assertEqual(detectExplicitMemoryRequest('别忘了周五要交报告').matched, true)
  assertEqual(detectForgetRequest('请记住，不要忘记周五的会议').matched, false)
  assertEqual(detectExplicitMemoryRequest('请记住，不要忘记周五的会议').matched, true)
})

test('v3 B2: runtime.handleUserMessage mints remember tokens for embedded-negation requests (no suppression) and still suppresses true "不要记这个"', async () => {
  const env = await makePlugin()
  try {
    for (let index = 0; index < EMBEDDED_REMEMBER_CASES.length; index += 1) {
      const text = EMBEDDED_REMEMBER_CASES[index]
      const seq = 10 + index
      const result = await env.runtime.handleUserMessage({ sessionId: 's-embed', text, seq, turn: 1 })
      assert(result !== null && typeof result.id === 'string' && result.kind === 'remember', `expected remember token for: ${text} => ${JSON.stringify(result)}`)
      assertEqual(result.messageSeq, seq)
    }
    assertEqual(env.repo.coordination.listTokens().length, EMBEDDED_REMEMBER_CASES.length, 'one token per strong remember request')
    let store = (await env.repo.readCurrent()).store
    assertEqual(store.suppressions.length, 0, 'embedded negation writes no suppression')
    assertEqual(store.details.length, 0, 'handleUserMessage writes no L1 by itself')

    const tokensBefore = env.repo.coordination.listTokens().length
    const forget = await env.runtime.handleUserMessage({ sessionId: 's-embed', text: '不要记这个', seq: 99, turn: 2 })
    assert(forget?.ok === true && forget.kind === 'forget', `true "不要记这个" must still suppress: ${JSON.stringify(forget)}`)
    assertEqual(env.repo.coordination.listTokens().length, tokensBefore, 'true forget mints no token')
    store = (await env.repo.readCurrent()).store
    assert(store.suppressions.length > 0, 'true forget wrote a suppression')
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// 5. host context cwd changes after the first assembly
// ===========================================================================

test('v3 B2: host context cwd appearing late / switching mid-session recomputes the scope at the pinned revision', async () => {
  const env = await makePlugin()
  try {
    const GLOBAL_TOKEN = 'GLOBAL-TOKEN-XYZ'
    const WS_TOKEN = 'WS-TOKEN-XYZ'
    const OTHER_TOKEN = 'OTHER-TOKEN-XYZ'
    const dG = detail('GLOBAL-TOKEN-XYZ global rule', 'seed', 1, { level: 'global' })
    const kG = key('GLOBAL-TOKEN-XYZ global rule', [dG.id], 'Global', { scope: { level: 'global' } })
    const dW = detail('WS-TOKEN-XYZ workspace rule', 'seed', 2, { level: 'workspace', path: WS })
    const kW = key('WS-TOKEN-XYZ workspace rule', [dW.id], 'WS', { scope: { level: 'workspace', path: WS } })
    const dO = detail('OTHER-TOKEN-XYZ other workspace rule', 'seed', 3, { level: 'workspace', path: OTHER })
    const kO = key('OTHER-TOKEN-XYZ other workspace rule', [dO.id], 'Other', { scope: { level: 'workspace', path: OTHER } })
    await env.repo.commit((draft) => {
      draft.details.push(dG, dW, dO)
      draft.keys.push(kG, kW, kO)
    }, { reason: 'seed:cwd', now: NOW })

    // Scenario 1: cold start with no cwd, then the host starts passing cwd.
    const first = env.text('s-late-cwd')
    assertEqual(first, '', 'cold path returns empty while the async refresh starts')
    const globalOnly = await waitFor(() => {
      const value = env.text('s-late-cwd')
      return value.includes(GLOBAL_TOKEN) ? value : null
    })
    assert(globalOnly !== null, 'cold session pins global-only snapshot')
    assert(!globalOnly.includes(WS_TOKEN), 'unknown scope injects no workspace items')
    assertEqual(env.runtime.pins.get('s-late-cwd')?.revision, 1)
    assertEqual(env.runtime.getSnapshot('s-late-cwd')?.scopeSig, '{}')

    const afterCwd = await waitFor(() => {
      const value = env.text('s-late-cwd', WS)
      return value.includes(WS_TOKEN) ? value : null
    })
    assert(afterCwd !== null, 'a cwd appearing in the host context recomputes a scoped snapshot')
    assert(afterCwd.includes(GLOBAL_TOKEN) && !afterCwd.includes(OTHER_TOKEN))
    assertEqual(env.runtime.pins.get('s-late-cwd')?.revision, 1, 'scope rebuild stays at the pinned revision')
    assertEqual(env.runtime.getSnapshot('s-late-cwd')?.scopeSig, JSON.stringify({ workspace: WS, project: { root: WS } }))
    assertEqual(env.runtime.sessionContexts.get('s-late-cwd'), { workspace: WS, project: { root: WS } })

    // Scenario 2: session pinned at WS, then the host switches its cwd to OTHER.
    const wsText = await waitFor(() => {
      const value = env.text('s-switch', WS)
      return value.includes(WS_TOKEN) ? value : null
    })
    assert(wsText !== null && !wsText.includes(OTHER_TOKEN), 'session initially pinned with WS scope')
    assertEqual(env.runtime.pins.get('s-switch')?.revision, 1)

    const immediate = env.text('s-switch', OTHER)
    assert(!immediate.includes(WS_TOKEN), 'stale WS text must not be served after the host cwd changed')
    const otherText = await waitFor(() => {
      const value = env.text('s-switch', OTHER)
      return value.includes(OTHER_TOKEN) ? value : null
    })
    assert(otherText !== null, 'host cwd switch recomputes the OTHER scope')
    assert(otherText.includes(GLOBAL_TOKEN) && !otherText.includes(WS_TOKEN), 'switched text has OTHER and no stale WS content')
    assertEqual(env.runtime.pins.get('s-switch')?.revision, 1, 'cwd switch recomputes at the pinned revision')
    assertEqual(env.runtime.sessionContexts.get('s-switch'), { workspace: OTHER, project: { root: OTHER } })
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// 6. privacy-preserving rollback
// ===========================================================================

test('v3 B2: rollbackDream keeps forgotten content hidden, retains suppressions, and bumps the privacy epoch', async () => {
  const env = await makeRepo('dsm-b2-rollback-')
  try {
    const SECRET = 'FORGOTTEN-ROLLBACK-SECRET-1'
    const d = detail(`My secret ${SECRET}`, 's1', 1)
    const k = key(`My secret ${SECRET}`, [d.id], 'Target')
    await env.repo.commit((draft) => {
      draft.details.push(d)
      draft.keys.push(k)
    }, { reason: 'seed', now: NOW })
    await writeDreamArtifacts({
      root: env.root,
      id: 'dream_rb_1',
      job: { id: 'dream_rb_1', kind: 'dream', stage: 'integrate', status: 'applied', baseRevision: 1 },
      base: { baseRevision: 1 },
      patch: { stage: 'integrate', baseRevision: 1, ops: [] },
      validation: { ok: true, ops: [] },
      review: { status: 'accepted' },
    })
    await forgetObject(env.repo, { objectId: k.id, mode: 'suppress', now: NOW + 100 })
    const epochBefore = env.repo.coordination.getMeta(PRIVACY_EPOCH_META_KEY, null)
    assert(typeof epochBefore === 'string' && epochBefore.length > 0, 'forget wrote a privacy epoch')
    const suppressionsBefore = (await env.repo.readCurrent()).store.suppressions.length
    assert(suppressionsBefore > 0)
    assertEqual((await getMemory(env.repo, k.id)).found, false)

    const rolled = await rollbackDream({ repo: env.repo, dreamId: 'dream_rb_1', now: NOW + 200 })
    assertEqual(rolled.ok, true, JSON.stringify(rolled))
    assertEqual(rolled.status, 'rolled_back')
    assertEqual(rolled.revision, 3, 'rollback still creates a new revision')
    assertEqual(rolled.rolledBackTo, 1)

    const after = await env.repo.readCurrent()
    assertEqual(after.revision, 3)
    assert(after.store.suppressions.length >= suppressionsBefore, 'suppressions survive rollback')
    assertEqual((await getMemory(env.repo, k.id)).found, false, 'forgotten key stays hidden after rollback')
    assertEqual((await getMemory(env.repo, d.id)).found, false, 'forgotten root L1 stays hidden after rollback')
    assertEqual((await search(env.repo, { query: SECRET, status: 'all' }, {})).items, [], 'search returns no forgotten content after rollback')
    assert(!composeInjectionFromStore(after.store, { config: env.config, scopeCtx: {} }).text.includes(SECRET), 'injection stays clean after rollback')
    const epochAfter = env.repo.coordination.getMeta(PRIVACY_EPOCH_META_KEY, null)
    assert(typeof epochAfter === 'string' && epochAfter !== epochBefore, 'rollback bumped the privacy epoch for cache invalidation')
  } finally {
    await env.dispose()
  }
})

test('v3 B2: a normal rollback (no privacy writes) restores old content and creates a new revision without a privacy epoch', async () => {
  const env = await makeRepo('dsm-b2-rollback-normal-')
  try {
    const d1 = detail('first normal record', 's1', 1)
    await env.repo.commit((draft) => { draft.details.push(d1) }, { reason: 'r1', now: NOW })
    const d2 = detail('second normal record', 's1', 2)
    const second = await env.repo.commit((draft) => { draft.details.push(d2) }, { reason: 'r2', now: NOW + 10 })
    assertEqual(second.revision, 2)
    const rolled = await env.repo.rollback(1, { reason: 'normal rollback', now: NOW + 20 })
    assertEqual(rolled.revision, 3, 'rollback creates a new revision')
    const after = await env.repo.readCurrent()
    assertEqual(after.store.details.map((record) => record.content), ['first normal record'], 'old revision content restored')
    assertEqual(env.repo.coordination.getMeta(PRIVACY_EPOCH_META_KEY, null), null, 'non-privacy rollback writes no privacy epoch')
  } finally {
    await env.dispose()
  }
})

test('v3 B2: rolling back a forgotten key invalidates runtime pins/caches and serves clean injection', async () => {
  const env = await makePlugin()
  try {
    const SECRET = 'ROLLBACK-PIN-SECRET-77'
    const KEEP = 'KEEP-ROLLBACK-TOKEN-88'
    const dSecret = detail(`My secret plan is ${SECRET}`, 's1', 11)
    const kSecret = key(`My secret plan is ${SECRET}`, [dSecret.id], 'Secret key')
    const dKeep = detail(`Public note ${KEEP}`, 's2', 1)
    const kKeep = key(`Public note ${KEEP}`, [dKeep.id], 'Keep key')
    await env.repo.commit((draft) => {
      draft.details.push(dSecret, dKeep)
      draft.keys.push(kSecret, kKeep)
    }, { baseRevision: 0, reason: 'seed', now: NOW })

    const pinned = await waitFor(() => {
      const value = env.text('s-rb')
      return value.includes(SECRET) && value.includes(KEEP) ? value : null
    })
    assert(pinned !== null, 'pre-forget session is pinned with secret and keep tokens')
    assertEqual(env.runtime.pins.get('s-rb')?.revision, 1)

    const forgot = await env.runtime.forget({ objectId: kSecret.id, mode: 'suppress' })
    assertEqual(forgot.ok, true, JSON.stringify(forgot))
    const afterForget = await waitFor(() => {
      const value = env.text('s-rb')
      return value.includes(KEEP) && !value.includes(SECRET) ? value : null
    })
    assert(afterForget !== null, 'clean post-forget snapshot served')
    assertEqual(env.runtime.pins.get('s-rb')?.revision, 2)
    const epochAfterForget = env.repo.coordination.getMeta(PRIVACY_EPOCH_META_KEY, null)

    const rollback = await env.runtime.rollbackRevision(1)
    assertEqual(rollback.ok, true)
    assertEqual(rollback.revision, 3)
    const epochAfterRollback = env.repo.coordination.getMeta(PRIVACY_EPOCH_META_KEY, null)
    assert(typeof epochAfterRollback === 'string' && epochAfterRollback !== epochAfterForget, 'rollback bumped the epoch')
    assertEqual(env.runtime.pins.get('s-rb'), null, 'rollback invalidated the session pin')
    assertEqual(env.runtime.snapshotCache.has('s-rb'), false, 'rollback dropped the cached session snapshot')

    const immediate = env.text('s-rb')
    assert(!immediate.includes(SECRET), 'stale pre-rollback snapshot is never served after rollback')
    const clean = await waitFor(() => {
      const value = env.text('s-rb')
      return value.includes(KEEP) && !value.includes(SECRET) ? value : null
    })
    assert(clean !== null, 'repinned rollback snapshot is clean')
    assertEqual(env.runtime.pins.get('s-rb')?.revision, 3, 'session repins to the rollback revision')
    assertEqual(env.runtime.getSnapshot('s-rb')?.revision, 3)
    assert(!JSON.stringify(env.runtime.getSnapshot('s-rb')?.text ?? '').includes(SECRET))
  } finally {
    await env.dispose()
  }
})
