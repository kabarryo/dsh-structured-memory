/**
 * Independent privacy/security red-team follow-up regressions.
 * Everything runs in temp dirs; ~/.dsh is never touched.
 */

import { test, assert, assertEqual } from './lib/harness.mjs'
import { mkdtemp, rm, readFile, readdir, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import {
  makeDetail, makeKey, makeExperience, makeCapability, computeContextKey, checkVerbatimGrounding,
} from '../src/schema/layers.js'
import { validateStore, textSubstantivelySupports } from '../src/schema/invariants.js'
import {
  forgetObject, hiddenRecordIds, recordCapabilityValidation, purgeText,
} from '../src/lifecycle.js'
import { recallMemory, getMemory } from '../src/retrieval/expand.js'
import { composeInjectionFromStore } from '../src/retrieval/inject.js'
import { contentGroundedInBoundMessage } from '../src/tools.js'
import {
  extractCompactionEvents, splitShadowedMessages, captureCompaction,
} from '../src/adapters/compaction-capture.js'
import { migrateV2Store } from '../src/store/migration-v2.js'
import { createCommandHandlers, formatValidationFailure } from '../src/commands.js'

const T0 = Date.parse('2026-12-15T04:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()

async function walk(dir, out = []) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await walk(full, out)
    else out.push(full)
  }
  return out
}
async function rawHits(dir, needle) {
  const hits = []
  for (const file of await walk(dir)) {
    try { if ((await readFile(file)).includes(Buffer.from(needle))) hits.push(file) } catch { /* ignore */ }
  }
  return hits
}

async function makeRepo(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const root = join(dir, 'v3')
  const config = normalizeConfig({ memoryDir: dir, v3Root: root })
  const repo = await openRepository({ root, config })
  return {
    dir, root, config, repo,
    async dispose() {
      try { repo.close() } catch { /* ignore */ }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

function detail(id, content, sessionId, extra = {}) {
  return makeDetail({
    title: id, content, kind: 'observation', evidenceGrade: 'primary', trust: 'standard',
    scope: { level: 'global' }, tags: [], source: { actor: 'user', sessionId, at: iso(T0), seq: 1 },
    quote: content, ...extra,
  }, { id, now: T0, revision: 1 })
}

async function seedDeployment(env) {
  const dA = detail('d_a', 'The deployment port is 4100 at the office.', 'sess-a')
  const dB = detail('d_b', 'The backup policy keeps daily snapshots.', 'sess-b')
  const kA = makeKey({ title: 'k_a', statement: 'Deployment uses port 4100 in the office.', kind: 'fact', status: 'active', derivedFrom: ['d_a'], scope: { level: 'global' }, tags: [], importance: 3 }, { id: 'k_a', now: T0, revision: 1 })
  const kB = makeKey({ title: 'k_b', statement: 'The backup policy retains daily snapshots.', kind: 'fact', status: 'active', derivedFrom: ['d_b'], scope: { level: 'global' }, tags: [], importance: 3 }, { id: 'k_b', now: T0, revision: 1 })
  const fam = 'session:sess-a|session:sess-b'
  const e = makeExperience({
    title: 'e', status: 'active', situation: 'When deploying', insight: 'Document the port before shipping.',
    outcome: 'Works', limits: 'Local only.', context: { scopeKey: 'global', family: fam, contextKey: computeContextKey('global', fam) },
    derivedFrom: ['k_a', 'k_b'], trust: 'standard', scope: { level: 'global' }, tags: [],
  }, { id: 'e_ok', now: T0, revision: 1 })
  const cap = makeCapability({
    title: 'cap', principle: 'Document the port before shipping.', trigger: 'When deploying', guardrails: 'Skip nothing',
    limits: 'Local', procedure: ['x'], derivedFrom: ['e_ok'], validations: [], status: 'candidate',
    scope: { level: 'global' }, tags: [], trust: 'standard',
  }, { id: 'c_ok', now: T0, revision: 1 })
  await env.repo.commit((d) => { d.details.push(dA, dB); d.keys.push(kA, kB); d.experiences.push(e); d.capabilities.push(cap) }, { baseRevision: 0, reason: 'seed', now: T0 })
  return { dA, dB, kA, kB, e, cap }
}

// ---------------------------------------------------------------------------
// P1-1 — extended negation / prohibition polarity
// ---------------------------------------------------------------------------

test('privacy-followup P1-1: prohibition/avoidance verbs block support but identical negated sentences still support', () => {
  const pairs = [
    ['禁止在备份中使用明文密码', '在备份中使用明文密码'],
    ['避免在备份中使用明文密码', '在备份中使用明文密码'],
    ['拒绝使用明文密码保存凭据', '使用明文密码保存凭据'],
    ['Prohibit storing plaintext passwords in backups', 'Store plaintext passwords in backups'],
    ['Ban using the legacy port for deployment', 'Use the legacy port for deployment'],
    ['Prevent saving plaintext passwords in backups', 'Save plaintext passwords in backups'],
    ['Reject using the legacy port for deployment', 'Use the legacy port for deployment'],
    ['Never use the legacy port for deployment', 'Use the legacy port for deployment'],
  ]
  for (const [evidence, statement] of pairs) {
    assertEqual(textSubstantivelySupports(statement, evidence), false, `must not support: ${evidence} -> ${statement}`)
    assertEqual(textSubstantivelySupports(evidence, evidence), true, `identical negated sentence must support itself: ${evidence}`)
  }
})

// ---------------------------------------------------------------------------
// P1-2 — forgetting an upper record must not invalidate pre-existing siblings
// ---------------------------------------------------------------------------

test('privacy-followup P1-2/P1-3: forgetting capability/L3 keeps pre-existing keys live and hides operator evidence', async () => {
  const env = await makeRepo('dsm-followup-forget-')
  try {
    await seedDeployment(env)
    const val = await recordCapabilityValidation(env.repo, { capabilityId: 'c_ok', l3Id: 'e_ok', outcome: 'success', note: 'Worked.', sessionId: 'sess-operator', now: T0 + 10000 })
    assertEqual(val.ok, true, JSON.stringify(val))
    const opId = val.evidenceDetailId
    const fCap = await forgetObject(env.repo, { objectId: 'c_ok', mode: 'suppress', now: T0 + 20000 })
    assertEqual(fCap.ok, true, JSON.stringify(fCap))
    let current = await env.repo.readCurrent()
    let store = current.store
    assert(validateStore(store, { config: env.config }).ok, JSON.stringify(validateStore(store, { config: env.config }).errors))
    assert(hiddenRecordIds(store).has(opId), 'forgetting capability hides its operator-validation evidence L1')
    assertEqual((await getMemory(env.repo, opId)).found, false, 'operator evidence is not expandable')
    const recall = await recallMemory(env.repo, { query: 'Document the port' })
    assert(!recall.items.some((item) => item.id === opId), 'default recall hides operator evidence')
    const inj = composeInjectionFromStore(store, { budgetBytes: 12000, config: { retrieval: {} } })
    assert(!inj.text.includes('操作员验证') && !inj.text.includes('Worked.'), 'injection does not leak the operator-validation evidence')

    // Forget the L3 too: dependent capability is archived and the pre-existing
    // active keys remain live (B2 shared-root semantics).
    const fExp = await forgetObject(env.repo, { objectId: 'e_ok', mode: 'suppress', now: T0 + 30000 })
    assertEqual(fExp.ok, true, JSON.stringify(fExp))
    current = await env.repo.readCurrent()
    store = current.store
    assert(validateStore(store, { config: env.config }).ok, JSON.stringify(validateStore(store, { config: env.config }).errors))
    assert(hiddenRecordIds(store).has(opId), 'forgetting L3 hides operator-validation evidence of archived dependent capability')
    assertEqual((await getMemory(env.repo, opId)).found, false)
  } finally {
    await env.dispose()
  }
})

// ---------------------------------------------------------------------------
// P2-1 — grounding must preserve polarity (remember + capture)
// ---------------------------------------------------------------------------

test('privacy-followup P2-1: remember/capture grounding rejects a fragment that drops negation', () => {
  const msg = '请记住：我不喜欢吃辣的食物'
  assertEqual(checkVerbatimGrounding('喜欢吃辣的食物', msg).ok, false, 'capture must reject dropped negation')
  assertEqual(checkVerbatimGrounding('我不喜欢吃辣的食物', msg).ok, true, 'verbatim negated clause is valid')
  assertEqual(contentGroundedInBoundMessage('喜欢吃辣的食物', msg, {}), false, 'remember must reject dropped negation')
  assertEqual(contentGroundedInBoundMessage('我不喜欢吃辣的食物', msg, {}), true, 'remember accepts the verbatim negated clause')
  assertEqual(contentGroundedInBoundMessage(msg, msg, {}), true, 'full message remains grounded')
})

// ---------------------------------------------------------------------------
// P2-2 — capture retry payload must not persist message.source private spans
// ---------------------------------------------------------------------------

test('privacy-followup P2-2: capture retry payload is deeply scrubbed (message.source private spans)', async () => {
  const SECRET = 'CAPSRC-SECRET-followup'
  const BASE_TIME = Date.UTC(2026, 11, 14, 4, 0, 0)
  const NOW = BASE_TIME + 2 * 60 * 60 * 1000
  const dir = await mkdtemp(join(tmpdir(), 'dsm-followup-capsrc-'))
  let repo = null
  try {
    const config = normalizeConfig({ memoryDir: dir, captureModelProvider: '', captureModel: '' })
    repo = await openRepository({ config, now: () => NOW })
    const events = [
      { seq: 0, type: 'user/message', time: BASE_TIME, data: { id: 'u0', role: 'user', content: [{ type: 'text', text: '公开的用户消息内容' }], source: { kind: 'user', quote: `前言<private>${SECRET}</private>`, debugNote: `<private>${SECRET}-2</private>` } } },
      { seq: 1, type: 'compaction/summary', time: BASE_TIME + 1000, data: { compactionId: 'cmp_1', summary: [{ type: 'text', text: 'summary text' }], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 10, provider: 'p', model: 'm', usage: { inputTokens: 1, outputTokens: 1 } } },
      { seq: 2, type: 'compaction/end', time: BASE_TIME + 2000, data: { compactionId: 'cmp_1', turn: null } },
    ]
    const extracted = extractCompactionEvents('cmp_1', events)
    const shadowed = splitShadowedMessages('s_1', events, extracted.shadowedSeqs)
    const res = await captureCompaction({ repo, config, client: null, compaction: { ...extracted, sessionId: 's_1' }, shadowedMessages: shadowed, notes: [], now: NOW })
    assertEqual(res.ok, true, JSON.stringify(res))
    const job = repo.coordination.getJob(res.jobId)
    assert(!JSON.stringify(job).includes(SECRET), 'coordination job payload must not contain the private marker content')
    assertEqual(await rawHits(dir, SECRET), [], 'no raw secret anywhere in the store/coordination db')
  } finally {
    try { repo?.close() } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P2-3 — v2 private metadata must be scrubbed rather than block migration
// ---------------------------------------------------------------------------

test('privacy-followup P2-3: v2 migration scrubs private metadata and succeeds without raw leaks in v3', async () => {
  const SECRET = 'MIGSECRET-followup'
  const dir = await mkdtemp(join(tmpdir(), 'dsm-followup-mig-'))
  const mem = join(dir, 'memory')
  const root = join(dir, 'v3')
  try {
    await mkdir(join(mem, 'sessions'), { recursive: true })
    await writeFile(join(mem, 'profile.json'), JSON.stringify({ version: 1, updatedAt: 1700000000000, sections: { technical: ['normal pref', `<private>${SECRET}-profile</private>`] } }))
    await writeFile(join(mem, 'global.json'), JSON.stringify([{ id: 'g1', sessionId: 'sess1', title: `public title <private>${SECRET}-globaltitle</private>`, keyPoints: 'public key point', category: 'general', lastActivity: 1700000000000 }]))
    await writeFile(join(mem, 'sessions', 'sess1.json'), JSON.stringify({ sessionId: 'sess1', title: `Session title <private>${SECRET}-title</private>`, memories: [{ id: 'm1', content: `public content <private>${SECRET}-content</private>`, category: `<private>${SECRET}-cat</private>`, updatedAt: 1700000000000 }], updatedAt: 1700000000000 }))
    await writeFile(join(mem, 'corrections-log.json'), JSON.stringify([{ at: 1700000000000, sessionId: 'sess1', trigger: `<private>${SECRET}-trig</private>`, evidence: `public evidence <private>${SECRET}-ev</private>`, supersedes: [`<private>${SECRET}-sup</private>`] }]))
    const config = normalizeConfig({ memoryDir: mem, v3Root: root })
    const res = await migrateV2Store({ memoryDir: mem, root, config, now: 1700000000000 })
    assertEqual(res.ok, true, JSON.stringify(res))
    assertEqual(res.migrated, true, 'migration must produce a revision')
    assertEqual(await rawHits(root, SECRET), [], 'v3 store and backups carry no raw private metadata')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P2-4 — purge matches metadata-only secrets (tags/files/externalRefs)
// ---------------------------------------------------------------------------

test('privacy-followup P2-4: text purge finds and erases a secret that only lives in tags/files/externalRefs', async () => {
  const SECRET = 'PURGEEXT-SECRET-followup'
  const env = await makeRepo('dsm-followup-purge-')
  try {
    const d = detail('d_ext', 'Public deployment note.', 's1', {
      tags: [`tag-${SECRET}`],
      externalRefs: [{ url: `https://example.test/cb?token=${SECRET}` }],
      files: [{ path: `/tmp/${SECRET}.txt` }],
    })
    await env.repo.commit((draft) => { draft.details.push(d) }, { baseRevision: 0, reason: 'seed', now: T0 })
    const r = await purgeText(env.repo, { text: SECRET, confirm: true, config: env.config, now: T0 + 1000 })
    assertEqual(r.ok, true, JSON.stringify(r))
    assertEqual(r.residue, [], 'purge reports no residue')
    const cur = await env.repo.readCurrent()
    assert(!JSON.stringify(cur.store).includes(SECRET), 'metadata-only secret is erased from the current store')
    assertEqual(await rawHits(env.root, SECRET), [], 'no raw secret left in the v3 root')
  } finally {
    await env.dispose()
  }
})

// ---------------------------------------------------------------------------
// P2-5 — operator validation must come from a genuinely independent session
// ---------------------------------------------------------------------------

test('privacy-followup P2-5: operator validation rejects a constituent source session and reused sessions', async () => {
  const env = await makeRepo('dsm-followup-opsess-')
  try {
    await seedDeployment(env)
    const overlap = await recordCapabilityValidation(env.repo, { capabilityId: 'c_ok', l3Id: 'e_ok', outcome: 'success', note: 'tested', sessionId: 'sess-a', now: T0 + 10000 })
    assertEqual(overlap.ok, false)
    assertEqual(overlap.code, 'validation-context-overlap')
    assert(formatValidationFailure(overlap).includes('独立'), 'command explains the session is not independent')
    const ok = await recordCapabilityValidation(env.repo, { capabilityId: 'c_ok', l3Id: 'e_ok', outcome: 'success', note: 'tested', sessionId: 'sess-operator', now: T0 + 10000 })
    assertEqual(ok.ok, true, JSON.stringify(ok))
    const reused = await recordCapabilityValidation(env.repo, { capabilityId: 'c_ok', l3Id: 'e_ok', outcome: 'failure', note: 'again', sessionId: 'sess-operator', now: T0 + 20000 })
    assertEqual(reused.ok, false)
    assertEqual(reused.code, 'validation-context-reused')
    const cur = await env.repo.readCurrent()
    assert(validateStore(cur.store, { config: env.config }).ok, JSON.stringify(validateStore(cur.store, { config: env.config }).errors))
  } finally {
    await env.dispose()
  }
})

// ---------------------------------------------------------------------------
// P3 — `/memory purge confirm ...` keeps the word "confirm" in the text
// ---------------------------------------------------------------------------

test('privacy-followup P3: purge only treats literal --confirm as confirmation and keeps search text intact', async () => {
  let repo = null
  const calls = []
  try {
    const env = await makeRepo('dsm-followup-confirm-')
    repo = env.repo
    const runtime = {
      repo,
      config: env.config,
      now: () => T0,
      scopeContextOf: () => ({}),
      purge: async (options) => { calls.push(options); return { ok: true, revision: 7 } },
    }
    const { memory } = createCommandHandlers(runtime)
    assert(typeof memory === 'function', 'memory handler exists')
    const noFlag = await memory({ rawInput: 'purge confirm this token', agent: { id: 'sess-x' } })
    assertEqual(noFlag.kind, 'error', 'without --confirm the command must not purge')
    assertEqual(calls.length, 0)
    const withFlag = await memory({ rawInput: 'purge confirm this token --confirm', agent: { id: 'sess-x' } })
    assertEqual(withFlag.kind, 'success', JSON.stringify(withFlag))
    assertEqual(calls.length, 1)
    assertEqual(calls[0].confirm, true)
    assertEqual(calls[0].text, 'confirm this token', 'the word confirm stays in the purge text')
    await env.dispose()
  } catch (error) {
    try { repo?.close() } catch { /* ignore */ }
    throw error
  }
})
