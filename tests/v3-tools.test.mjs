/**
 * v3 agent tools: captureRequestId gate (missing/expired/replayed/cross-session/
 * wrong quote), primary L1 write without L2, note drafts (not a memory layer),
 * recall/get/forget, v2 compat save/load, no dream-trigger tool, subagent
 * read-only policy.
 */

import { test, assert, assertEqual, fakeAgent } from './lib/harness.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import {
  setupV3Tools, createNoteStore, isSubagentAgent, mapDetailKind, defaultSessionId,
  NOTE_MAX_PER_SESSION, NOTE_MAX_CHARS,
} from '../src/tools.js'
import { makeDetail, makeKey } from '../src/schema/layers.js'
import { stripPrivateSpans } from '../src/schema/privacy.js'

const MSG = '请记住：部署端口是 8080，目录是 /srv/app'
const QUOTE = '部署端口是 8080'

async function setup(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-tools-'))
  const config = normalizeConfig({ memoryDir: dir, ...extra })
  const repo = await openRepository({ config })
  const pinMap = new Map()
  const runtime = {
    repo,
    config,
    pins: {
      get: (sessionId) => pinMap.get(sessionId) ?? null,
      pin: (sessionId, revision) => { pinMap.set(sessionId, { revision, pinnedAt: Date.now() }) },
      refresh: (sessionId, revision) => { pinMap.set(sessionId, { revision, pinnedAt: Date.now() }) },
      clear: (sessionId) => { pinMap.delete(sessionId) },
      clearAll: () => pinMap.clear(),
    },
    scopeContextOf: (agent) => {
      const cwd = agent?.cwd ?? agent?.session?.header?.cwd
      return typeof cwd === 'string' && cwd.length > 0 ? { workspace: cwd, project: { root: cwd } } : {}
    },
    sessionIdOf: (agent) => {
      if (typeof agent === 'string') return agent
      return agent?.id ?? agent?.session?.header?.id ?? null
    },
  }
  const tools = {}
  const ctx = { tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } } }
  setupV3Tools({ ctx, getRepo: async () => repo, getConfig: () => config, getRuntime: () => runtime })
  return {
    dir, config, repo, runtime, tools, pins: pinMap,
    dispose: async () => { try { repo.close() } catch { /* */ } await rm(dir, { recursive: true, force: true }) },
  }
}

async function issue(repo, { sessionId = 's1', text = MSG, seq = 7, ttlMs = 15 * 60 * 1000 } = {}) {
  return repo.issueCaptureRequest({ sessionId, messageText: text, messageSeq: seq, turn: 1, ttlMs, kind: 'remember' })
}

async function expectToolError(fn, pattern, message = '') {
  let caught = null
  try {
    await fn()
  } catch (error) {
    caught = error
  }
  assert(caught !== null, `${message || 'expected the tool call to be rejected'}`)
  const text = `${caught.message ?? caught}`
  if (pattern instanceof RegExp) assert(pattern.test(text), `${message}: ${text}`)
  return caught
}

function agentOf(sessionId, extraHeader = {}) {
  const agent = fakeAgent(sessionId)
  agent.session.header = { ...extraHeader }
  return agent
}

function makeDetailRecord(text, { sessionId = 's1', seq = 1, kind = 'decision', tags = ['deploy'] } = {}) {
  return makeDetail({
    title: text.slice(0, 30),
    content: text,
    kind,
    evidenceGrade: 'primary',
    source: { actor: 'user', sessionId, seq, at: new Date().toISOString() },
    quote: text,
    scope: { level: 'global' },
    tags,
  }, { generatedBy: { kind: 'agent', sessionId, dreamId: null } })
}

async function seed(repo) {
  await repo.commit((draft, ctx) => {
    const revision = ctx.revision + 1
    const d1 = makeDetail({
      title: '端口 8080',
      content: '部署端口是 8080',
      kind: 'decision',
      evidenceGrade: 'primary',
      source: { actor: 'user', sessionId: 's1', seq: 1, at: new Date(ctx.now).toISOString() },
      quote: '部署端口是 8080',
      scope: { level: 'global' },
      tags: ['deploy'],
    }, { revision, now: ctx.now, generatedBy: { kind: 'agent', sessionId: 's1', dreamId: null } })
    const d2 = makeDetail({
      title: '端口 9090',
      content: '测试环境端口是 9090',
      kind: 'decision',
      evidenceGrade: 'primary',
      source: { actor: 'user', sessionId: 's2', seq: 2, at: new Date(ctx.now).toISOString() },
      quote: '测试环境端口是 9090',
      scope: { level: 'global' },
      tags: ['testing'],
    }, { revision, now: ctx.now, generatedBy: { kind: 'agent', sessionId: 's2', dreamId: null } })
    draft.details.push(d1, d2)
    draft.keys.push(makeKey({
      title: '部署端口',
      statement: '部署端口是 8080',
      kind: 'fact',
      importance: 4,
      status: 'active',
      scope: { level: 'global' },
      tags: ['deploy'],
      derivedFrom: [d1.id],
    }, { revision, now: ctx.now, generatedBy: { kind: 'agent', sessionId: 's1', dreamId: null } }))
    draft.keys.push(makeKey({
      title: '测试环境端口（候选）',
      statement: '测试环境端口是 9090',
      kind: 'fact',
      importance: 2,
      status: 'candidate',
      scope: { level: 'global' },
      tags: ['testing'],
      derivedFrom: [d2.id],
    }, { revision, now: ctx.now, generatedBy: { kind: 'agent', sessionId: 's2', dreamId: null } }))
    return draft
  }, { reason: 'test-seed' })
}

// ---------------------------------------------------------------------------
// registration surface
// ---------------------------------------------------------------------------

test('v3 tools: canonical surface registered; no dream/consolidation trigger tool exists', async () => {
  const env = await setup()
  try {
    const names = Object.keys(env.tools).sort()
    assertEqual(names, ['forget_memory', 'get_memory', 'load_session_memory', 'note', 'recall_memory', 'remember', 'save_memory'])
    for (const name of names) {
      assert(typeof env.tools[name].description === 'string' && env.tools[name].description.length > 20, `${name} has a description`)
      assert(typeof env.tools[name].execute === 'function', `${name} has execute`)
      assert(env.tools[name].parameters !== null && typeof env.tools[name].parameters === 'object', `${name} has parameters`)
    }
    const dreamish = names.filter((name) => /dream|consolidat|run_cycle|run_dream|trigger|maintain/i.test(name))
    assertEqual(dreamish, [], 'no model-callable dream trigger / consolidation tool')
    assert(typeof env.runtime.getNotes === 'function' && typeof env.runtime.clearNotes === 'function', 'notes API attached to runtime')
  } finally { await env.dispose() }
})

test('v3 tools: isSubagentAgent mirrors v2 origin/delegationDepth logic; defaultSessionId helpers', async () => {
  assert(isSubagentAgent({ session: { header: { origin: 'subagent' } } }))
  assert(isSubagentAgent({ session: { header: { delegationDepth: 1 } } }))
  assert(isSubagentAgent({ session: { header: { origin: 'subagent', parentSession: 'p1' } }, id: 'child' }))
  assert(!isSubagentAgent(fakeAgent('normal')))
  assert(!isSubagentAgent({ session: { header: { parentSession: 'p1' } }, id: 'fork' }), 'a normal fork is not a subagent')
  assertEqual(defaultSessionId({}, fakeAgent('abc')), 'abc')
  assertEqual(defaultSessionId({ sessionId: 'ctx-session' }, null), 'ctx-session')
  assertEqual(defaultSessionId({}, null), null)
  assertEqual(mapDetailKind('bugfix'), 'outcome')
  assertEqual(mapDetailKind('security'), 'constraint')
  assertEqual(mapDetailKind('decision'), 'decision')
  assertEqual(mapDetailKind('nonsense'), 'observation')
  const store = createNoteStore()
  store.add('s', 'a'); store.add('s', 'b')
  assertEqual(store.get('s'), ['a', 'b'])
  store.clear('s'); assertEqual(store.get('s'), [])
})

// ---------------------------------------------------------------------------
// remember gate
// ---------------------------------------------------------------------------

test('v3 tools: remember without captureRequestId is rejected as not-user-request and writes nothing', async () => {
  const env = await setup()
  try {
    const agent = agentOf('s1')
    const error = await expectToolError(
      () => env.tools.remember.execute({ content: '部署端口是 8080', quote: QUOTE }, { agent }),
      /not-user-request/, 'missing token must be rejected',
    )
    assertEqual(error.code, 'not-user-request')
    await expectToolError(
      () => env.tools.remember.execute({ content: '部署端口是 8080', captureRequestId: 'cr_guess' }, { agent }),
      /not-user-request/, 'guessed token must be rejected',
    )
    assertEqual(await env.repo.currentRevision(), 0)
    assertEqual((await env.repo.readCurrent()).store.details.length, 0)
  } finally { await env.dispose() }
})

test('v3 tools: remember rejects expired, replayed and cross-session tokens without writing', async () => {
  const env = await setup()
  try {
    const agent = agentOf('s1')
    // expired
    const short = await issue(env.repo, { ttlMs: 1 })
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10))
    await expectToolError(
      () => env.tools.remember.execute({ content: '部署端口是 8080', quote: QUOTE, captureRequestId: short.id }, { agent }),
      /not-user-request|expired/, 'expired token must be rejected',
    )
    assertEqual(env.repo.getCaptureRequest(short.id).usedAt, null)
    // cross-session
    const cross = await issue(env.repo, { sessionId: 's1' })
    await expectToolError(
      () => env.tools.remember.execute({ content: '部署端口是 8080', quote: QUOTE, captureRequestId: cross.id }, { agent: agentOf('s2') }),
      /not-user-request|different session/, 'token bound to s1 must not be usable from s2',
    )
    await expectToolError(
      () => env.tools.remember.execute({ content: '部署端口是 8080', quote: QUOTE, captureRequestId: cross.id, sessionId: 's2' }, { agent }),
      /not-user-request|different session/, 'explicit sessionId cannot override the token binding',
    )
    assertEqual(env.repo.getCaptureRequest(cross.id).usedAt, null, 'cross-session attempt must not consume the token')
    // wrong quote
    await expectToolError(
      () => env.tools.remember.execute({ content: '部署端口是 8080', quote: '完全不同的引用内容', captureRequestId: cross.id }, { agent }),
      /not-user-request|quote does not match/, 'quote must match the bound user message',
    )
    assertEqual(env.repo.getCaptureRequest(cross.id).usedAt, null)
    // valid write, then replay
    const first = await env.tools.remember.execute({ content: '部署端口是 8080', quote: QUOTE, captureRequestId: cross.id }, { agent })
    assertEqual(first.ok, true)
    assertEqual(first.revision, 1)
    assert(first.id.startsWith('d_'), 'a detail id is returned')
    assertEqual(env.repo.getCaptureRequest(cross.id).usedAt !== null, true)
    await expectToolError(
      () => env.tools.remember.execute({ content: '部署端口是 8080', quote: QUOTE, captureRequestId: cross.id }, { agent }),
      /not-user-request|already used/, 'a token is one-time',
    )
    const current = await env.repo.readCurrent()
    assertEqual(current.store.details.length, 1, 'replay wrote nothing')
    assertEqual(current.store.keys.length, 0)
    assertEqual(current.store.experiences.length, 0)
    assertEqual(current.store.capabilities.length, 0)
  } finally { await env.dispose() }
})

test('v3 tools: valid token with matching quote writes a primary L1 detail only (no L2/L3/L4)', async () => {
  const env = await setup()
  try {
    const token = await issue(env.repo)
    const agent = agentOf('s1')
    const result = await env.tools.remember.execute({
      content: '部署端口是 8080，<private>密码是 hunter2</private>',
      quote: QUOTE,
      kind: 'decision',
      tags: ['deploy', 'ops'],
      files: [{ path: 'deploy/config.yml', action: 'modified' }],
      captureRequestId: token.id,
    }, { agent })
    assertEqual(result.ok, true)
    assertEqual(result.stored, true)
    assertEqual(result.layer, 'detail')
    assertEqual(result.evidenceGrade, 'primary')
    assertEqual(result.sessionId, 's1')
    assertEqual(result.kind, 'decision')
    const current = await env.repo.readCurrent()
    assertEqual(current.revision, 1)
    assertEqual(current.store.details.length, 1)
    assertEqual(current.store.keys.length, 0, 'remember must not write L2')
    assertEqual(current.store.experiences.length, 0, 'remember must not write L3')
    assertEqual(current.store.capabilities.length, 0, 'remember must not write L4')
    const detail = current.store.details[0]
    assertEqual(detail.id, result.id)
    assertEqual(detail.evidenceGrade, 'primary')
    assertEqual(detail.source.actor, 'user')
    assertEqual(detail.source.sessionId, 's1')
    assertEqual(detail.quote, QUOTE)
    assertEqual(detail.kind, 'decision')
    assertEqual(detail.tags, ['deploy', 'ops'])
    assertEqual(detail.files, [{ path: 'deploy/config.yml', action: 'modified' }])
    assert(!detail.content.includes('hunter2'), 'private span removed from stored content')
    assert(!JSON.stringify(detail).includes('<private>'), 'no <private> marker stored')
    assert(detail.content.startsWith('部署端口是 8080'))
    assert(detail.contentHash.length === 64)
    // token consumed exactly once
    assert(env.repo.getCaptureRequest(token.id).usedAt !== null)
    assertEqual(env.repo.getCaptureRequest(token.id).usedRevision, 1)
  } finally { await env.dispose() }
})

test('v3 tools: remember accepts messageSeq as the bound locator and stores source.seq; all-private content is rejected', async () => {
  const env = await setup()
  try {
    const agent = agentOf('s1')
    const token = await issue(env.repo, { seq: 42 })
    // all-private content must not create an empty/checkpoint write; token stays unused
    await expectToolError(
      () => env.tools.remember.execute({ content: '<private>只有秘密</private>', quote: QUOTE, captureRequestId: token.id }, { agent }),
      /content-empty/, 'private-only content rejected',
    )
    assertEqual(env.repo.getCaptureRequest(token.id).usedAt, null, 'failed write must not consume the token')
    assertEqual(await env.repo.currentRevision(), 0)
    const result = await env.tools.remember.execute({
      content: '部署端口是 8080', messageSeq: 42, captureRequestId: token.id,
    }, { agent })
    assertEqual(result.evidenceGrade, 'primary')
    const detail = (await env.repo.readCurrent()).store.details[0]
    assertEqual(detail.source.seq, 42)
    assertEqual(detail.quote, undefined, 'no quote was given')
    assertEqual(detail.evidenceGrade, 'primary')
    // wrong messageSeq for a fresh token
    const token2 = await issue(env.repo, { seq: 42 })
    await expectToolError(
      () => env.tools.remember.execute({ content: '部署端口是 8080', messageSeq: 43, captureRequestId: token2.id }, { agent }),
      /not-user-request|messageSeq/, 'wrong messageSeq rejected',
    )
    assertEqual(env.repo.getCaptureRequest(token2.id).usedAt, null)
  } finally { await env.dispose() }
})

test('v3 tools: remember accepts normalized full-message/sentence/clause quotes only (no substring fallback)', async () => {
  const env = await setup()
  try {
    const agent = agentOf('s1')
    const text = '用户要求：端口固定为 3080，以后都这样'
    const token = await issue(env.repo, { text, seq: 9 })
    const result = await env.tools.remember.execute({
      content: '端口固定为 3080',
      quote: '  端口固定为   3080  ',
      captureRequestId: token.id,
    }, { agent })
    assertEqual(result.ok, true)
    assertEqual(result.evidenceGrade, 'primary')
    const detail = (await env.repo.readCurrent()).store.details[0]
    assertEqual(detail.quote, '端口固定为   3080')
    assertEqual(detail.source.actor, 'user')
    assertEqual(detail.source.sessionId, 's1')
    assertEqual(env.repo.getCaptureRequest(token.id).usedAt !== null, true)
    // A partial substring inside a clause is not a valid citation: the ledger
    // no longer keeps messageText, so only full message/sentence/clause hashes
    // can verify a quote.
    const token2 = await issue(env.repo, { text, seq: 9 })
    await expectToolError(
      () => env.tools.remember.execute({ content: '端口固定', quote: '端口固定', captureRequestId: token2.id }, { agent }),
      /not-user-request|quote does not match/, 'partial substring quote rejected',
    )
    assertEqual(env.repo.getCaptureRequest(token2.id).usedAt, null)
    // a 1-character quote is not a valid citation either
    const token1 = await issue(env.repo, { text, seq: 9 })
    await expectToolError(
      () => env.tools.remember.execute({ content: '端', quote: '端', captureRequestId: token1.id }, { agent }),
      /not-user-request|quote does not match/, 'too-short quote rejected',
    )
    assertEqual(env.repo.getCaptureRequest(token1.id).usedAt, null)
    // fabricated quote that is not part of the bound message is rejected
    const token3 = await issue(env.repo, { text, seq: 9 })
    await expectToolError(
      () => env.tools.remember.execute({ content: '端口是 9999', quote: '端口是 9999', captureRequestId: token3.id }, { agent }),
      /not-user-request|quote does not match/, 'fabricated quote rejected',
    )
    assertEqual(await env.repo.currentRevision(), 1)
  } finally { await env.dispose() }
})

test('v3 tools: a removed legacy messageText is not used as a substring quote fallback', async () => {
  const env = await setup()
  try {
    const agent = agentOf('s1')
    const text = '用户要求把端口固定为 3080，以后都这样'
    const token = await issue(env.repo, { text, seq: 9 })
    // Simulate an old ledger row: even if messageText were present, consumeToken
    // and remember must ignore it (only hashes/seq are authoritative).
    env.repo.coordination.db.prepare('UPDATE tokens SET messageText = ? WHERE id = ?').run(text, token.id)
    await expectToolError(
      () => env.tools.remember.execute({ content: '端口固定为 3080', quote: '端口固定为 3080', captureRequestId: token.id }, { agent }),
      /not-user-request|quote does not match/, 'legacy messageText is not a quote fallback',
    )
    // The full message itself is still a valid hash-bound quote.
    const ok = await env.tools.remember.execute({ content: '端口固定为 3080', quote: text, captureRequestId: token.id }, { agent })
    assertEqual(ok.ok, true)
    assertEqual(env.repo.getCaptureRequest(token.id).messageText, null, 'consuming clears any legacy messageText')
  } finally { await env.dispose() }
})

// ---------------------------------------------------------------------------
// note drafts
// ---------------------------------------------------------------------------

test('v3 tools: note is an in-memory session draft only — stripped, bounded, not in store/recall; clearNotes empties it', async () => {
  const env = await setup()
  try {
    const agent = agentOf('s1')
    const input = '先记个草稿：验证端口 8080 <private>口令 secret</private> 稍后整理'
    const result = await env.tools.note.execute({ content: input }, { agent })
    assertEqual(result.noted, true)
    assertEqual(result.memoryLayer, false)
    assertEqual(result.sessionId, 's1')
    assertEqual(env.runtime.getNotes('s1'), [stripPrivateSpans(input).text])
    assert(!env.runtime.getNotes('s1')[0].includes('secret'))
    // not in the store
    assertEqual(await env.repo.currentRevision(), 0)
    assertEqual((await env.repo.readCurrent()).store.details.length, 0)
    // not searchable
    if (env.tools.recall_memory) {
      let searchable = false
      try {
        const recalled = await env.tools.recall_memory.execute({ query: '草稿' }, { agent })
        searchable = recalled.total > 0
      } catch { /* retrieval not ready -> not searchable by construction */ }
      assertEqual(searchable, false, 'note must not be recallable')
    }
    // ring + char limits
    for (let i = 0; i < NOTE_MAX_PER_SESSION + 5; i++) {
      await env.tools.note.execute({ content: `draft ${i}` }, { agent })
    }
    const notes = env.runtime.getNotes('s1')
    assertEqual(notes.length, NOTE_MAX_PER_SESSION)
    assertEqual(notes[notes.length - 1], `draft ${NOTE_MAX_PER_SESSION + 4}`)
    const long = await env.tools.note.execute({ content: 'x'.repeat(NOTE_MAX_CHARS + 500) }, { agent })
    assertEqual(long.chars, NOTE_MAX_CHARS)
    assert(env.runtime.getNotes('s1').at(-1).length <= NOTE_MAX_CHARS)
    // session isolation
    assertEqual(env.runtime.getNotes('s2'), [])
    // clearNotes
    env.runtime.clearNotes('s1')
    assertEqual(env.runtime.getNotes('s1'), [])
    // mismatch + private-only
    await expectToolError(
      () => env.tools.note.execute({ content: 'x', sessionId: 's2' }, { agent }),
      /does not match/, 'note cannot target a different session',
    )
    await expectToolError(
      () => env.tools.note.execute({ content: '<private>全部私密</private>' }, { agent }),
      /content-empty/, 'private-only note rejected',
    )
  } finally { await env.dispose() }
})

// ---------------------------------------------------------------------------
// v2 compatibility adapters
// ---------------------------------------------------------------------------

test('v3 tools: save_memory uses the same token gate, writes L1 only and treats keyPoint as a title hint', async () => {
  const env = await setup()
  try {
    const agent = agentOf('s1')
    await expectToolError(
      () => env.tools.save_memory.execute({ content: '部署端口是 8080', keyPoint: '部署端口 8080' }, { agent }),
      /not-user-request/, 'save_memory without token rejected',
    )
    assertEqual(await env.repo.currentRevision(), 0)
    const token = await issue(env.repo)
    const result = await env.tools.save_memory.execute({
      content: '部署端口是 8080',
      quote: QUOTE,
      keyPoint: '部署端口 8080 提示',
      category: 'bugfix',
      captureRequestId: token.id,
    }, { agent })
    assertEqual(result.ok, true)
    assertEqual(result.stored, true)
    assertEqual(result.kind, 'outcome', 'legacy category bugfix maps to an L1 kind')
    const current = await env.repo.readCurrent()
    assertEqual(current.store.details.length, 1)
    assertEqual(current.store.keys.length, 0, 'keyPoint never becomes L2')
    assertEqual(current.store.experiences.length, 0)
    assertEqual(current.store.capabilities.length, 0)
    assertEqual(current.store.details[0].title, '部署端口 8080 提示')
    assertEqual(result.keyPointHint, 'used-as-title-hint-only')
    // replay through remember with the same token is rejected too
    await expectToolError(
      () => env.tools.remember.execute({ content: '部署端口是 8080', quote: QUOTE, captureRequestId: token.id }, { agent }),
      /already used/, 'token is shared between remember and save_memory',
    )
  } finally { await env.dispose() }
})

test('v3 tools: load_session_memory returns only that session\'s L1 view (readable text + JSON)', async () => {
  const env = await setup()
  try {
    await seed(env.repo)
    const agent = agentOf('s1')
    const view = await env.tools.load_session_memory.execute({ sessionId: 's1' }, { agent })
    assertEqual(view.loaded, true)
    assertEqual(view.sessionId, 's1')
    assertEqual(view.count, 1)
    assertEqual(view.items.length, 1)
    assertEqual(view.items[0].id.startsWith('d_'), true)
    assertEqual(view.items[0].content, '部署端口是 8080')
    assertEqual(view.revision, 1)
    const view2 = await env.tools.load_session_memory.execute({ sessionId: 's2' }, { agent })
    assertEqual(view2.items.length, 1)
    assertEqual(view2.items[0].content, '测试环境端口是 9090')
    const empty = await env.tools.load_session_memory.execute({ sessionId: 'missing' }, { agent })
    assertEqual(empty.loaded, false)
    assertEqual(empty.count, 0)
    // no cross-session leakage
    assert(view.items.every((item) => item.source.sessionId === 's1'))
    const rendered = env.tools.load_session_memory.output.render({}, view)
    assert(Array.isArray(rendered) && rendered.length === 2)
    assert(rendered[0].type === 'text' && rendered[0].text.includes('部署端口是 8080'))
    assert(rendered[1].type === 'text' && JSON.parse(rendered[1].text).sessionId === 's1')
  } finally { await env.dispose() }
})

// ---------------------------------------------------------------------------
// recall / get
// ---------------------------------------------------------------------------

test('v3 tools: recall_memory filters by session/layer/status/tag and annotates newerThanPin', async () => {
  const env = await setup()
  try {
    await seed(env.repo)
    const agent = agentOf('s1')
    // sessionId is a hard filter — no other session's records, including upper layers rooted elsewhere
    const s1 = await env.tools.recall_memory.execute({ sessionId: 's1', layers: ['detail'] }, { agent })
    assertEqual(s1.items.length, 1)
    assertEqual(s1.items[0].content, undefined, 'recall returns cards, not whole records')
    assertEqual(s1.items[0].id.startsWith('d_'), true)
    assertEqual(s1.revision, 1)
    const s1all = await env.tools.recall_memory.execute({ sessionId: 's1' }, { agent })
    const ids = s1all.items.map((item) => item.id).sort()
    assert(ids.length >= 2, 's1 detail + its active key are returned')
    const current = await env.repo.readCurrent()
    const s2Detail = current.store.details.find((detail) => detail.source.sessionId === 's2')
    const s2Key = current.store.keys.find((key) => key.status === 'candidate')
    assert(!ids.includes(s2Detail.id), 's2 detail excluded when sessionId=s1')
    assert(!ids.includes(s2Key.id), 's2 key excluded when sessionId=s1')
    // layer filter
    const keysOnly = await env.tools.recall_memory.execute({ layers: ['key'], status: 'all' }, { agent })
    assert(keysOnly.items.length === 2 && keysOnly.items.every((item) => item.layer === 'key'))
    // status filter (candidate only)
    const candidates = await env.tools.recall_memory.execute({ layers: ['key'], status: 'candidate' }, { agent })
    assertEqual(candidates.items.map((item) => item.id), [s2Key.id])
    // tag filter
    const tagged = await env.tools.recall_memory.execute({ tags: ['testing'] }, { agent })
    assert(tagged.items.length >= 1 && tagged.items.every((item) => item.tags.includes('testing')))
    // query filter
    const q = await env.tools.recall_memory.execute({ query: '8080' }, { agent })
    assert(q.items.some((item) => item.id.startsWith('d_')), 'query hits the L1 detail')
    assert(!q.items.some((item) => item.id === s2Detail.id), 'unrelated session not matched by query')
    // pagination
    const page1 = await env.tools.recall_memory.execute({ status: 'all', limit: 1, cursor: 0 }, { agent })
    assertEqual(page1.items.length, 1)
    assertEqual(page1.nextCursor, 1)
    const page2 = await env.tools.recall_memory.execute({ status: 'all', limit: 1, cursor: 1 }, { agent })
    assertEqual(page2.items.length, 1)
    assert(page2.items[0].id !== page1.items[0].id)
    // pin annotation: pin s1 at revision 1, then commit a new revision
    env.pins.set('s1', { revision: 1, pinnedAt: Date.now() })
    await env.repo.commit((draft) => {
      draft.details.push(makeDetailRecord('新增内容：端口是 8081', { sessionId: 's1', seq: 3 }))
    }, { reason: 'pin-test' })
    const after = await env.tools.recall_memory.execute({ query: '8081' }, { agent })
    assertEqual(after.revision, 2)
    assertEqual(after.pinnedRevision, 1)
    assertEqual(after.newerThanPin, true)
    // readable + JSON blocks
    const blocks = env.tools.recall_memory.output.render({}, after)
    assertEqual(blocks.length, 2)
    assert(blocks[0].text.includes('recall_memory revision 2'))
    assertEqual(JSON.parse(blocks[1].text).revision, 2)
    // invalid layer filter is a tool error
    await expectToolError(
      () => env.tools.recall_memory.execute({ layers: ['bogus'] }, { agent }),
      /invalid-filter|unknown layer/, 'unknown layer rejected',
    )
  } finally { await env.dispose() }
})

test('v3 tools: get_memory expands evidence + children; unknown ids return found:false; pin delta annotated', async () => {
  const env = await setup()
  try {
    await seed(env.repo)
    const agent = agentOf('s1')
    const current = await env.repo.readCurrent()
    const detail = current.store.details.find((item) => item.source.sessionId === 's1')
    const key = current.store.keys.find((item) => item.status === 'active')
    const fromKey = await env.tools.get_memory.execute({ id: key.id }, { agent })
    assertEqual(fromKey.found, true)
    assertEqual(fromKey.layer, 'key')
    assertEqual(fromKey.object.id, key.id)
    assertEqual(fromKey.evidence.rootDetailIds, [detail.id])
    assertEqual(fromKey.evidence.primaryFamilies.length, 1)
    const fromDetail = await env.tools.get_memory.execute({ id: detail.id }, { agent })
    assertEqual(fromDetail.found, true)
    assertEqual(fromDetail.layer, 'detail')
    assert(fromDetail.children.some((child) => child.id === key.id), 'detail lists the key derived from it')
    const missing = await env.tools.get_memory.execute({ id: 'k_does_not_exist' }, { agent })
    assertEqual(missing.found, false)
    const blocks = env.tools.get_memory.output.render({}, fromKey)
    assert(blocks[0].text.includes('root L1 evidence'))
    assertEqual(JSON.parse(blocks[1].text).object.id, key.id)
    // pin delta: pin at 1, commit rev 2 -> newerThanPin true
    env.pins.set('s1', { revision: 1, pinnedAt: Date.now() })
    await env.repo.commit((draft) => {
      draft.details.push(makeDetailRecord('另一条：端口是 8081', { sessionId: 's1', seq: 5 }))
    }, { reason: 'pin-test' })
    const freshDetail = (await env.repo.readCurrent()).store.details.at(-1)
    const expanded = await env.tools.get_memory.execute({ id: freshDetail.id }, { agent })
    assertEqual(expanded.revision, 2)
    assertEqual(expanded.pinnedRevision, 1)
    assertEqual(expanded.newerThanPin, true)
  } finally { await env.dispose() }
})

// ---------------------------------------------------------------------------
// forget_memory
// ---------------------------------------------------------------------------

test('v3 tools: forget_memory defaults to suppression, keeps explicit archive, and refuses privacy purge as operator-only', async () => {
  const env = await setup()
  try {
    await seed(env.repo)
    const agent = agentOf('s1')
    const key = (await env.repo.readCurrent()).store.keys.find((item) => item.status === 'active')
    const candidate = (await env.repo.readCurrent()).store.keys.find((item) => item.status === 'candidate')
    // purge mode is never exposed to the model
    await expectToolError(
      () => env.tools.forget_memory.execute({ id: key.id, mode: 'purge' }, { agent }),
      /operator-only|memory purge/, 'purge is operator-only',
    )
    assertEqual((await env.repo.readCurrent()).store.keys.find((item) => item.id === key.id).status, 'active')
    // explicit archive is the preserve mode: no suppression is written
    const archived = await env.tools.forget_memory.execute({ id: candidate.id, mode: 'archive', reason: 'outdated' }, { agent })
    assertEqual(archived.ok, true)
    assertEqual(archived.mode, 'archive')
    let current = await env.repo.readCurrent()
    assertEqual(current.store.keys.find((item) => item.id === candidate.id).status, 'archived')
    assertEqual(current.store.details.length, 2, 'archive never deletes evidence')
    assertEqual(current.store.suppressions.length, 0, 'archive adds no suppression')
    // default forget = suppression + tombstone
    const suppressed = await env.tools.forget_memory.execute({ id: key.id, reason: 'do not remember' }, { agent })
    assertEqual(suppressed.ok, true)
    assertEqual(suppressed.mode, 'suppress')
    current = await env.repo.readCurrent()
    assertEqual(current.store.keys.find((item) => item.id === key.id).status, 'archived')
    assert(current.store.suppressions.length >= 1, 'suppress writes a suppression record')
    assert(current.store.suppressions.some((item) => item.createdBy === 'user'))
    // invalid mode
    await expectToolError(
      () => env.tools.forget_memory.execute({ id: key.id, mode: 'delete' }, { agent }),
      /invalid-mode/, 'unknown mode rejected',
    )
  } finally { await env.dispose() }
})

// ---------------------------------------------------------------------------
// subagent read-only
// ---------------------------------------------------------------------------

test('v3 tools: subagent writes are read-only guarded; reads and note drafts still work', async () => {
  const env = await setup()
  try {
    await seed(env.repo)
    const child = agentOf('child', { origin: 'subagent' })
    const token = await issue(env.repo, { sessionId: 'child' })
    const key = (await env.repo.readCurrent()).store.keys.find((item) => item.status === 'active')
    await expectToolError(
      () => env.tools.remember.execute({ content: '部署端口是 8080', quote: QUOTE, captureRequestId: token.id }, { agent: child }),
      /read-only/, 'subagent remember refused',
    )
    await expectToolError(
      () => env.tools.save_memory.execute({ content: '部署端口是 8080', quote: QUOTE, captureRequestId: token.id }, { agent: child }),
      /read-only/, 'subagent save_memory refused',
    )
    await expectToolError(
      () => env.tools.forget_memory.execute({ id: key.id }, { agent: child }),
      /read-only/, 'subagent forget_memory refused',
    )
    assertEqual(env.repo.getCaptureRequest(token.id).usedAt, null, 'refused subagent write did not consume the token')
    assertEqual(await env.repo.currentRevision(), 1)
    // reads stay available
    const recalled = await env.tools.recall_memory.execute({ query: '8080' }, { agent: child })
    assert(recalled.items.length > 0)
    const got = await env.tools.get_memory.execute({ id: key.id }, { agent: child })
    assertEqual(got.found, true)
    const view = await env.tools.load_session_memory.execute({ sessionId: 's1' }, { agent: child })
    assertEqual(view.loaded, true)
    // note is a non-memory draft and stays available
    const noted = await env.tools.note.execute({ content: '子 agent 草稿' }, { agent: child })
    assertEqual(noted.noted, true)
    assertEqual(env.runtime.getNotes('child'), ['子 agent 草稿'])
    // config can explicitly turn the guard off
    env.config.subagentMemoryReadOnly = false
    const allowed = await env.tools.remember.execute({ content: '部署端口是 8080', quote: QUOTE, captureRequestId: token.id }, { agent: child })
    assertEqual(allowed.ok, true)
    env.config.subagentMemoryReadOnly = true
  } finally { await env.dispose() }
})
