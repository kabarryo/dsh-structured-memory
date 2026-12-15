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
  negationCount,
} from '../src/schema/layers.js'
import { validateStore, textSubstantivelySupports } from '../src/schema/invariants.js'
import { validateDreamPatch } from '../src/dream/validators.js'
import { PATCH_SCHEMA } from '../src/dream/patch.js'
import {
  forgetObject, hiddenRecordIds, recordCapabilityValidation, purgeText,
} from '../src/lifecycle.js'
import { recallMemory, getMemory } from '../src/retrieval/expand.js'
import { composeInjectionFromStore } from '../src/retrieval/inject.js'
import { contentGroundedInBoundMessage } from '../src/tools.js'
import {
  extractCompactionEvents, splitShadowedMessages, captureCompaction,
} from '../src/adapters/compaction-capture.js'
import { CAPTURE_SCHEMA } from '../src/dream/capture-prompt.js'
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

test('privacy-followup P1-1b: negation scope is compared per clause, not by total count', () => {
  const cfg = normalizeConfig({ memoryDir: join(tmpdir(), 'dsm-privacy-followup-unused') })
  const bypassPairs = [
    ['禁止在备份中使用明文密码', '在备份中使用明文密码，禁止使用弱口令'],
    ['Prohibit storing plaintext passwords in backups', 'Store plaintext passwords in backups, prohibit weak passwords'],
    ['Do not use the legacy port for deployment', 'Use the legacy port, not the new port'],
    ['不要使用旧端口进行部署', '使用旧端口进行部署，不要使用新端口'],
  ]
  for (const [evidence, statement] of bypassPairs) {
    assertEqual(textSubstantivelySupports(statement, evidence), false, `must not support across clauses: ${evidence} -> ${statement}`)
    assertEqual(textSubstantivelySupports(evidence, evidence), true, `identical prohibition must still support itself: ${evidence}`)

    const d = detail('d_scope', evidence, 'sess-scope', { quote: evidence })
    const store = { details: [d], keys: [], experiences: [], capabilities: [], suppressions: [] }
    const patch = {
      schema: PATCH_SCHEMA, stage: 'integrate', baseRevision: 1, summary: 'scope probe',
      ops: [{ op: 'create_key', tmpId: 'n1', statement, kind: 'fact', derivedFrom: [d.id] }],
    }
    const res = validateDreamPatch({ store, revision: 1, patch, stage: 'integrate', config: cfg })
    assert(res.ops?.[0]?.decision !== 'accept', `dream must not accept scope bypass: ${statement} -> ${JSON.stringify(res.ops?.[0])}`)
    assert(res.ops?.[0]?.status !== 'active', `dream must not activate scope bypass: ${statement}`)

    const activeKey = makeKey({
      title: 'k_scope', statement, kind: 'fact', status: 'active', derivedFrom: [d.id],
      scope: { level: 'global' }, tags: [], importance: 3,
    }, { id: 'k_scope', now: T0, revision: 1 })
    const check = validateStore({ ...store, keys: [activeKey] }, { config: cfg })
    assertEqual(check.ok, false, `validateStore must reject a scope-bypass statement: ${statement}`)
    assert(
      check.errors.some((item) => item.code === 'key-primary-evidence-not-supporting'),
      JSON.stringify(check.errors),
    )
  }
})

test('privacy-followup P1-1c: inflected and synonym prohibitions are recognised and block contrary support', () => {
  const pairs = [
    ['Store plaintext passwords in backups', 'Avoided storing plaintext passwords in backups'],
    ['Store plaintext passwords in backups', 'Avoiding storing plaintext passwords in backups'],
    ['Use the legacy port for deployment', 'Forbidding using the legacy port for deployment'],
    ['Use the legacy port for deployment', 'Denied using the legacy port for deployment'],
    ['Use the legacy port for deployment', 'Refused using the legacy port for deployment'],
    ['Use the legacy port for deployment', 'Disallowed using the legacy port for deployment'],
    ['Use the legacy port for deployment', 'Blocked using the legacy port for deployment'],
    ['Use the legacy port for deployment', 'Non-use of the legacy port for deployment'],
    ['在备份中使用明文密码', '防止在备份中使用明文密码'],
    ['使用旧端口进行部署', '阻止使用旧端口进行部署'],
    ['使用旧端口进行部署', '抵制使用旧端口进行部署'],
  ]
  for (const [statement, evidence] of pairs) {
    assert(negationCount(evidence.toLowerCase()) > 0, `negation marker must be detected: ${evidence}`)
    assertEqual(textSubstantivelySupports(statement, evidence), false, `must not support contrary statement: ${evidence} -> ${statement}`)
    assertEqual(textSubstantivelySupports(evidence, evidence), true, `identical negated sentence must support itself: ${evidence}`)
  }
  // Non-negating compounds containing 非/未/无 must stay affirmative.
  assertEqual(negationCount('用户非常喜欢蓝色主题'), 0, '非常 is not a negation')
  assertEqual(negationCount('未来的备份策略保留每日快照'), 0, '未来 is not a negation')
  assertEqual(textSubstantivelySupports('用户非常喜欢蓝色主题', '用户非常喜欢蓝色主题'), true)
})

test('privacy-followup P1-1d: double negation stays rejected while full verbatim negated clauses remain grounded', () => {
  assertEqual(textSubstantivelySupports('他不喜欢吃辣的食物', '他不是不喜欢吃辣的食物'), false, 'double negation must not support the single negation')
  assertEqual(checkVerbatimGrounding('不喜欢吃辣的食物', '他不是不喜欢吃辣的食物').ok, false, 'grounding rejects dropping one of two negations')

  const msg = '请记住：防止在备份中使用明文密码'
  assertEqual(checkVerbatimGrounding('在备份中使用明文密码', msg).ok, false, 'capture rejects a fragment that drops 防止')
  assertEqual(checkVerbatimGrounding('防止在备份中使用明文密码', msg).ok, true, 'full verbatim negated capture clause is admitted')
  assertEqual(contentGroundedInBoundMessage('在备份中使用明文密码', msg, {}), false, 'remember rejects the dropped-prohibition fragment')
  assertEqual(contentGroundedInBoundMessage('防止在备份中使用明文密码', msg, {}), true, 'remember accepts the full verbatim negated clause')
  const doubleMsg = '请记住：他不是不喜欢吃辣的食物'
  assertEqual(contentGroundedInBoundMessage('他不喜欢吃辣的食物', doubleMsg, {}), false, 'remember rejects dropping one negation of a double negative')
  assertEqual(contentGroundedInBoundMessage('他不是不喜欢吃辣的食物', doubleMsg, {}), true, 'full double-negative clause is admitted verbatim')
})

test('privacy-followup P1-1e: capture downgrades a dropped-prohibition candidate and accepts the full negated clause', async () => {
  const BASE = Date.UTC(2026, 11, 14, 4, 0, 0)
  const NOW = BASE + 2 * 60 * 60 * 1000
  const MSG = '请记住：防止在备份中使用明文密码'
  const dir = await mkdtemp(join(tmpdir(), 'dsm-followup-capneg-'))
  let repo = null
  try {
    const config = normalizeConfig({ memoryDir: dir, captureModelProvider: 'test-provider', captureModel: 'capture-model' })
    repo = await openRepository({ config, now: () => NOW })
    const events = [
      { seq: 0, type: 'user/message', time: BASE, data: { id: 'u0', role: 'user', content: [{ type: 'text', text: MSG }], source: { kind: 'user' } } },
      { seq: 1, type: 'compaction/summary', time: BASE + 1000, data: { compactionId: 'cmp_1', summary: [{ type: 'text', text: 'summary text' }], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 10, provider: 'p', model: 'm', usage: { inputTokens: 1, outputTokens: 1 } } },
      { seq: 2, type: 'compaction/end', time: BASE + 2000, data: { compactionId: 'cmp_1', turn: null } },
    ]
    const candidates = [
      { tmpId: 'c1', kind: 'constraint', content: '在备份中使用明文密码', title: 'dropped', quote: MSG, messageSeq: 0 },
      { tmpId: 'c2', kind: 'constraint', content: '防止在备份中使用明文密码', title: 'verbatim', quote: MSG, messageSeq: 0 },
    ]
    const client = {
      async complete() {
        return {
          text: JSON.stringify({ schema: CAPTURE_SCHEMA, candidates }),
          usage: { inputTokens: 10, outputTokens: 10 }, provider: 'test-provider', model: 'capture-model',
        }
      },
    }
    const ext = extractCompactionEvents('cmp_1', events)
    const shadowed = splitShadowedMessages('s_1', events, ext.shadowedSeqs)
    const res = await captureCompaction({ repo, config, client, compaction: { ...ext, sessionId: 's_1' }, shadowedMessages: shadowed, notes: [], now: NOW })
    assertEqual(res.ok, true, JSON.stringify(res))
    const store = (await repo.readCurrent()).store
    const stored = store.details.filter((item) => (res.detailIds ?? []).includes(item.id))
    assertEqual(stored.length, 2, JSON.stringify(stored.map((item) => [item.content, item.evidenceGrade])))
    const dropped = stored.find((item) => item.content === '在备份中使用明文密码')
    const verbatim = stored.find((item) => item.content === '防止在备份中使用明文密码')
    assert(dropped !== undefined && verbatim !== undefined, 'both candidates were persisted')
    assertEqual(dropped.evidenceGrade, 'checkpoint', 'a fragment that drops 防止 must not become primary evidence')
    assertEqual(dropped.grounding, undefined, 'the downgraded candidate carries no verbatim grounding marker')
    assertEqual(verbatim.evidenceGrade, 'primary', 'the full verbatim negated clause remains primary')
    assertEqual(verbatim.grounding?.kind, 'verbatim')
    const check = validateStore(store, { config })
    assert(check.ok, JSON.stringify(check.errors))
  } finally {
    try { repo?.close() } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true })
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

test('privacy-followup P2-3b: mixed-case <PRIVATE> spans are scrubbed from every raw v2 backup file', async () => {
  const SECRET = 'MIGUPPER-SECRET-followup'
  const dir = await mkdtemp(join(tmpdir(), 'dsm-followup-mig-upper-'))
  const mem = join(dir, 'memory')
  const root = join(dir, 'v3')
  try {
    await mkdir(join(mem, 'sessions'), { recursive: true })
    const profile = JSON.stringify({
      version: 1, updatedAt: 1700000000000,
      sections: { technical: ['normal pref', `<PRIVATE>${SECRET}-profile</PRIVATE>`] },
    })
    const global = JSON.stringify([{
      id: 'g1', sessionId: 'sess1', title: `public title <PRIVATE>${SECRET}-globaltitle</PRIVATE>`,
      keyPoints: 'public key point', category: 'general', lastActivity: 1700000000000,
    }])
    const session = JSON.stringify({
      sessionId: 'sess1', title: `Session title <PRIVATE>${SECRET}-title</PRIVATE>`,
      memories: [{ id: 'm1', content: `public content <PRIVATE>${SECRET}-content</PRIVATE>`, category: `<PRIVATE>${SECRET}-cat</PRIVATE>`, updatedAt: 1700000000000 }],
      updatedAt: 1700000000000,
    })
    const corrections = JSON.stringify([{
      at: 1700000000000, sessionId: 'sess1', trigger: `<PRIVATE>${SECRET}-trig</PRIVATE>`,
      evidence: `public evidence <PRIVATE>${SECRET}-ev</PRIVATE>`, supersedes: [`<PRIVATE>${SECRET}-sup</PRIVATE>`],
    }])
    // A marker-free session stays byte-identical, proving rollback fidelity
    // is preserved for files the sanitizer has no reason to touch.
    const cleanSession = JSON.stringify({
      sessionId: 'clean', title: 'Clean session',
      memories: [{ id: 'cm1', content: 'public clean content', category: 'general', updatedAt: 1700000000000 }],
      updatedAt: 1700000000000,
    })
    await writeFile(join(mem, 'profile.json'), profile)
    await writeFile(join(mem, 'global.json'), global)
    await writeFile(join(mem, 'sessions', 'sess1.json'), session)
    await writeFile(join(mem, 'sessions', 'clean.json'), cleanSession)
    await writeFile(join(mem, 'corrections-log.json'), corrections)
    const config = normalizeConfig({ memoryDir: mem, v3Root: root })
    const res = await migrateV2Store({ memoryDir: mem, root, config, now: 1700000000000 })
    assertEqual(res.ok, true, JSON.stringify(res))
    assertEqual(res.migrated, true, 'migration must produce a revision')
    assertEqual(await rawHits(root, SECRET), [], 'the store, generations and backup all carry no raw mixed-case secret')

    const backupsRoot = join(root, 'backups')
    const backupDirs = (await readdir(backupsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('v2-'))
      .map((entry) => join(backupsRoot, entry.name))
    assert(backupDirs.length >= 1, 'migration must leave a v2 backup directory')
    const backupDir = backupDirs[0]
    for (const file of await walk(backupDir)) {
      const text = await readFile(file, 'utf8')
      assert(!/<private/i.test(text), `backup file still carries a case-insensitive private marker: ${file}`)
    }
    const backedProfile = JSON.parse(await readFile(join(backupDir, 'profile.json'), 'utf8'))
    assertEqual(backedProfile.sections.technical[0], 'normal pref', 'sanitized backup keeps non-private content')
    assertEqual(await readFile(join(backupDir, 'sessions', 'clean.json'), 'utf8'), cleanSession, 'marker-free v2 bytes stay identical in the backup')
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
