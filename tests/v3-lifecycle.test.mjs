/**
 * v3 lifecycle tests: user feedback, forget/tombstone + suppression, privacy
 * hard purge (no residue across generations/index/dreams/backups/coordination),
 * re-capture suppression helpers and read-only maintenance scanning.
 *
 * Everything runs in temp dirs with synthetic data; ~/.dsh is never touched.
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, assert, assertEqual } from './lib/harness.mjs'
import { normalizeConfig } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import { migrateV2Store, checkV2Dirty } from '../src/store/migration-v2.js'
import {
  makeDetail, makeKey, makeExperience, makeCapability, isPrimaryDetail,
} from '../src/schema/layers.js'
import {
  validateStore, getRecord, emptyStore,
} from '../src/schema/invariants.js'
import { hashNormalizedText, sha256Hex } from '../src/schema/privacy.js'
import { nowIso } from '../src/util.js'
import {
  feedback, forgetObject, purgeObject, purgeText, maintenanceScan,
  isSuppressed, filterSuppressions, isTombstoned,
} from '../src/lifecycle.js'
import {
  generationDirOf, indexDirOf, backupDirOf, dreamsDirOf, capturesDirOf, quarantineDirOf,
} from '../src/store/generations.js'

const BASE = Date.UTC(2026, 11, 1, 12, 0, 0)
const NOW = BASE + 60_000

async function makeTempDir(prefix = 'dsm-v3-legacy-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  return { dir, dispose: () => rm(dir, { recursive: true, force: true }) }
}

async function makeRepo(prefix = 'dsm-v3-life-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const root = join(dir, 'v3')
  const config = normalizeConfig({ memoryDir: dir, v3Root: root })
  const repo = await openRepository({ root, config })
  return {
    dir, root, config, repo,
    dispose: async () => {
      try { repo.close() } catch { /* already closed */ }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

function listFilesRecursive(dir, base = dir, out = []) {
  return readdir(dir, { withFileTypes: true }).then(async (entries) => {
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await listFilesRecursive(full, base, out)
      else out.push(full.slice(base.length + 1).split('\\').join('/'))
    }
    return out
  })
}

const MEMORY_TEXT_FIELDS = ['content', 'quote', 'statement', 'situation', 'insight', 'action', 'outcome', 'limits', 'principle', 'trigger', 'procedure', 'guardrails']

/** Only the human-readable memory text fields of a record (not ids/enums). */
function memoryTexts(record) {
  const out = []
  const add = (value) => {
    if (typeof value === 'string') out.push(value)
    else if (Array.isArray(value)) for (const item of value) if (typeof item === 'string') out.push(item)
  }
  for (const field of MEMORY_TEXT_FIELDS) add(record[field])
  return out
}

function bufferContains(buffer, needle) {
  if (buffer.includes(Buffer.from(needle, 'utf8'))) return true
  const escaped = JSON.stringify(needle).slice(1, -1)
  return escaped.length > 0 && escaped !== needle && buffer.toString('utf8').includes(escaped)
}

async function rootContainsAny(root, needles) {
  const files = await listFilesRecursive(root)
  const hits = []
  for (const relative of files) {
    const buffer = await readFile(join(root, relative))
    for (const needle of needles) {
      if (typeof needle === 'string' && needle.length >= 4 && bufferContains(buffer, needle)) {
        hits.push({ file: relative, needle: needle.slice(0, 40) })
        break
      }
    }
  }
  return hits
}

// ---------------------------------------------------------------------------
// shared core seed: active L2/L3, candidate L2/L3/L4
// ---------------------------------------------------------------------------

async function seedCore(repo, now = NOW) {
  const at = nowIso(now)
  const dA = makeDetail({
    title: 'Concise replies preference evidence',
    content: 'User said: keep replies concise and structured.',
    kind: 'observation', scope: { level: 'global' }, tags: ['preference'], trust: 'standard',
    evidenceGrade: 'primary', quote: 'keep replies concise and structured',
    source: { sessionId: 'sess-A', seq: 1, actor: 'user', at },
  }, { revision: 1, now })
  const dB = makeDetail({
    title: 'Test suite evidence',
    content: 'Tool output: the test suite runs with node --test.',
    kind: 'outcome', scope: { level: 'global' }, tags: ['testing'], trust: 'standard',
    evidenceGrade: 'primary', quote: 'the test suite runs with node --test',
    source: { sessionId: 'sess-B', seq: 2, actor: 'tool', toolCallId: 'tc-1', at },
  }, { revision: 1, now })
  const dC = makeDetail({
    title: 'Checkpoint evidence',
    content: 'Checkpoint summary: something to keep in mind.',
    kind: 'checkpoint', scope: { level: 'global' }, tags: ['legacy'], trust: 'standard',
    evidenceGrade: 'checkpoint',
    source: { sessionId: 'sess-C', seq: 3, actor: 'operator', at },
  }, { revision: 1, now })

  const kA = makeKey({
    title: 'Reply style', statement: 'User prefers concise structured replies', kind: 'preference',
    importance: 4, subjectKey: 'user.reply_style', status: 'active', derivedFrom: [dA.id],
    scope: { level: 'global' }, tags: ['preference'], trust: 'standard',
  }, { revision: 1, now })
  const kB = makeKey({
    title: 'Test command', statement: 'The test suite runs with node --test', kind: 'fact',
    importance: 4, subjectKey: 'test.command', status: 'active', derivedFrom: [dB.id],
    scope: { level: 'global' }, tags: ['testing'], trust: 'standard',
  }, { revision: 1, now })
  const kC = makeKey({
    title: 'Checkpoint-only key', statement: 'Gamma checkpoint candidate only', kind: 'fact',
    importance: 2, status: 'candidate', derivedFrom: [dC.id],
    scope: { level: 'global' }, tags: ['legacy'], trust: 'standard',
  }, { revision: 1, now })

  const eA = makeExperience({
    title: 'Structured reply experience',
    situation: 'When the user asks for an explanation',
    insight: 'Concise structured replies work better for this user',
    action: 'Lead with the conclusion',
    outcome: 'User found the answers easier to follow',
    limits: 'Not for exploratory brainstorming',
    context: { scopeKey: 'global', family: 'memory' },
    derivedFrom: [kA.id, kB.id], status: 'active',
    scope: { level: 'global' }, tags: ['preference'], trust: 'standard',
  }, { revision: 1, now })
  const eB = makeExperience({
    title: 'Checkpoint experience candidate',
    situation: 'When a checkpoint-only key is the only material',
    insight: 'Checkpoint-only evidence cannot promote an experience',
    outcome: 'It stays candidate',
    limits: 'Legacy only',
    context: { scopeKey: 'global', family: 'legacy' },
    derivedFrom: [kC.id], status: 'candidate',
    scope: { level: 'global' }, tags: ['legacy'], trust: 'standard',
  }, { revision: 1, now })
  const cA = makeCapability({
    title: 'Explain-concisely capability (candidate)',
    principle: 'Lead with the conclusion before the details',
    trigger: 'When explaining a decision to this user',
    guardrails: 'Do not omit the tradeoff',
    limits: 'Only for this user',
    procedure: ['State the conclusion', 'Give the reason'],
    derivedFrom: [eA.id], validations: [], status: 'candidate',
    scope: { level: 'global' }, tags: ['preference'], trust: 'standard',
  }, { revision: 1, now })

  await repo.commit((draft) => {
    draft.details.push(dA, dB, dC)
    draft.keys.push(kA, kB, kC)
    draft.experiences.push(eA, eB)
    draft.capabilities.push(cA)
  }, { baseRevision: 0, reason: 'seed:core', now })

  return { dA, dB, dC, kA, kB, kC, eA, eB, cA }
}

// ===========================================================================
// suppression helpers (pure)
// ===========================================================================

test('isSuppressed / filterSuppressions: hash, subjectKey and sourceRefs matching (sync, pure)', async () => {
  const store = emptyStore()
  assertEqual(isSuppressed(store, 'anything'), false, 'no suppressions => false')
  assertEqual(isSuppressed(undefined, 'anything'), false, 'undefined store is safe')
  assertEqual(filterSuppressions(store, ['a', 'b']), ['a', 'b'])

  store.suppressions.push(
    {
      id: 'sup_1', normalizedTextHash: hashNormalizedText('forget me please'),
      subjectKey: 'user.food', sourceRefs: [{ sessionId: 's1', seq: 7 }],
      scope: { level: 'global' }, createdAt: nowIso(NOW), createdBy: 'user',
    },
    {
      id: 'sup_2', normalizedTextHash: hashNormalizedText('second secret text'),
      sourceRefs: [{ sessionId: 's2' }],
      scope: { level: 'global' }, createdAt: nowIso(NOW), createdBy: 'user',
    },
  )

  // normalized-text hash matching (case / whitespace / NFKC insensitive)
  assertEqual(isSuppressed(store, 'forget me please'), true)
  assertEqual(isSuppressed(store, '  FORGET   me   PLEASE '), true)
  assertEqual(isSuppressed(store, 'forget something else'), false)
  assertEqual(isSuppressed(store, 'second secret text'), true)

  // candidate object shapes accepted
  assertEqual(isSuppressed(store, { content: 'Forget Me Please' }), true)
  assertEqual(isSuppressed(store, { statement: 'second secret text' }), true)
  assertEqual(isSuppressed(store, { quote: 'forget me please' }), true)

  // subjectKey matching
  assertEqual(isSuppressed(store, 'any new statement', { subjectKey: 'user.food' }), true)
  assertEqual(isSuppressed(store, { content: 'any new statement', subjectKey: 'user.food' }), true)
  assertEqual(isSuppressed(store, 'any new statement', { subjectKey: 'user.other' }), false)

  // sourceRefs matching: same session + seq; same session without seq matches anything in that session
  assertEqual(isSuppressed(store, { content: 'paraphrased entirely', sourceRefs: [{ sessionId: 's1', seq: 7 }] }), true)
  assertEqual(isSuppressed(store, { content: 'paraphrased entirely', sourceRefs: [{ sessionId: 's1', seq: 8 }] }), false)
  assertEqual(isSuppressed(store, { content: 'paraphrased entirely', sessionId: 's1', seq: 7 }), true)
  assertEqual(isSuppressed(store, { content: 'paraphrased entirely', sessionId: 's2', messageSeq: 99 }), true, 'entry with only a sessionId blocks that session')
  assertEqual(isSuppressed(store, { content: 'paraphrased entirely', sessionId: 's3', seq: 7 }), false)
  assertEqual(isSuppressed(store, 'plain text with an option ref', { sourceRefs: [{ sessionId: 's1', seq: 7 }] }), true)
  assertEqual(isSuppressed(store, 'plain text', { sessionId: 's1', seq: 7 }), true)

  // filter keeps order and drops only suppressed candidates
  const candidates = [
    'forget me please',
    { content: 'other words', sessionId: 's1', seq: 7 },
    'keep this candidate',
    { statement: 'keep this one too', sessionId: 's4', seq: 1 },
    { content: 'also suppressed by subject', subjectKey: 'user.food' },
    { content: 'suppressed by session', sourceRefs: [{ sessionId: 's2' }] },
  ]
  const kept = filterSuppressions(store, candidates)
  assertEqual(kept.length, 2)
  assertEqual(kept[0], 'keep this candidate')
  assertEqual(kept[1].statement, 'keep this one too')
  assertEqual(filterSuppressions(store, null), [])

  // tombstoned detection
  assertEqual(isTombstoned({ status: 'archived' }), true)
  assertEqual(isTombstoned({ tombstoned: true, status: 'active' }), true)
  assertEqual(isTombstoned({ status: 'active' }), false)
  assertEqual(isTombstoned(null), false)
})

// ===========================================================================
// feedback
// ===========================================================================

test('feedback useful: appends a primary operator outcome and sets verifiedAt/lastValidatedAt without auto-scoring', async () => {
  const env = await makeRepo()
  try {
    const seed = await seedCore(env.repo)
    const note = 'This preference explained the last three replies correctly.'
    const result = await feedback(env.repo, { objectId: seed.kA.id, result: 'useful', note, sessionId: 'sess-F', now: NOW })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.revision, 2)
    assertEqual(result.target, seed.kA.id)
    assertEqual(result.targetLayer, 'key')
    assertEqual(result.newStatus, 'active')

    const current = await env.repo.readCurrent()
    const store = current.store
    assertEqual(validateStore(store, { config: env.config }).ok, true)
    const detail = getRecord(store, 'detail', result.detailId)
    assert(detail !== null, 'feedback detail appended')
    assertEqual(detail.kind, 'outcome')
    assertEqual(detail.evidenceGrade, 'primary')
    assertEqual(isPrimaryDetail(detail), true, 'operator quote makes it primary')
    assertEqual(detail.source.actor, 'operator')
    assertEqual(detail.source.sessionId, 'sess-F')
    assertEqual(detail.quote, note)
    assert(detail.content.includes(note), 'content records the user feedback text')
    assertEqual(detail.trust, 'trusted')
    assertEqual(detail.status, 'recorded')
    assertEqual(detail.generatedBy.kind, 'operator')

    const key = getRecord(store, 'key', seed.kA.id)
    assertEqual(key.status, 'active', 'useful keeps the target active')
    assertEqual(key.verifiedAt, nowIso(NOW), 'L2 verifiedAt set')
    assertEqual(key.importance, seed.kA.importance, 'importance is NOT auto-scored')
    assertEqual(key.confidence, undefined, 'no confidence score invented')
    assertEqual(key.trust, 'standard', 'trust is not silently raised')
    assertEqual(key.statement, seed.kA.statement)
    assertEqual(key.derivedFrom, seed.kA.derivedFrom)
    assertEqual(key.lastFeedbackDetailId, result.detailId)

    // useful on L3 -> lastValidatedAt, still active, no score bump
    const eResult = await feedback(env.repo, { objectId: seed.eA.id, result: 'useful', now: NOW + 1000 })
    assertEqual(eResult.ok, true)
    assertEqual(eResult.newStatus, 'active')
    const store2 = (await env.repo.readCurrent()).store
    const experience = getRecord(store2, 'experience', seed.eA.id)
    assertEqual(experience.lastValidatedAt, nowIso(NOW + 1000))
    assertEqual(experience.confidence, undefined, 'experience confidence is not fabricated')
    assertEqual(experience.support, undefined, 'support projection is not fabricated')
    const eDetail = getRecord(store2, 'detail', eResult.detailId)
    assertEqual(eDetail.quote, '用户反馈：这条记忆有用', 'default quote when no note is given')
    assertEqual(eDetail.kind, 'outcome')

    // useful on L4 (candidate here) -> lastValidatedAt, status unchanged
    const cResult = await feedback(env.repo, { objectId: seed.cA.id, result: 'useful', note: 'helpful', now: NOW + 2000 })
    assertEqual(cResult.ok, true)
    assertEqual(cResult.newStatus, 'candidate')
    const store3 = (await env.repo.readCurrent()).store
    assertEqual(getRecord(store3, 'capability', seed.cA.id).lastValidatedAt, nowIso(NOW + 2000))
    assertEqual(validateStore(store3, { config: env.config }).ok, true)
  } finally {
    await env.dispose()
  }
})

test('feedback useless/expired/corrected: degrades target to contested/expired with reason and appends outcome/correction L1', async () => {
  const env = await makeRepo()
  try {
    const seed = await seedCore(env.repo)

    // useless key -> contested (not deleted)
    const useless = await feedback(env.repo, { objectId: seed.kB.id, result: 'useless', note: 'The command changed after the tool upgrade.', sessionId: 'sess-F', now: NOW })
    assertEqual(useless.ok, true, JSON.stringify(useless))
    assertEqual(useless.newStatus, 'contested')
    let store = (await env.repo.readCurrent()).store
    let key = getRecord(store, 'key', seed.kB.id)
    assert(key !== null, 'key not deleted')
    assertEqual(key.status, 'contested')
    assertEqual(key.needsReview, true)
    assertEqual(key.reviewReason, 'The command changed after the tool upgrade.')
    assertEqual(key.reviewRequestedAt, nowIso(NOW))
    assertEqual(key.degradedBy.feedbackDetailId, useless.detailId)
    assertEqual(key.degradedBy.result, 'useless')
    let detail = getRecord(store, 'detail', useless.detailId)
    assertEqual(detail.kind, 'outcome')
    assertEqual(detail.evidenceGrade, 'primary')
    assertEqual(detail.source.actor, 'operator')
    assertEqual(validateStore(store, { config: env.config }).ok, true)
    // untouched neighbour key stays active; the dependent active L3 is demoted
    // to contested because one of its supporting keys is no longer active (E1/E6)
    assertEqual(getRecord(store, 'key', seed.kA.id).status, 'active')
    assertEqual(getRecord(store, 'experience', seed.eA.id).status, 'contested')
    assertEqual(getRecord(store, 'experience', seed.eA.id).needsReview, true)

    // expired key -> expired (user-confirmed expiry), correction detail points at its L1 root
    const expired = await feedback(env.repo, { objectId: seed.kA.id, result: 'expired', note: 'This is no longer true.', now: NOW + 1000 })
    assertEqual(expired.ok, true)
    assertEqual(expired.newStatus, 'expired')
    store = (await env.repo.readCurrent()).store
    key = getRecord(store, 'key', seed.kA.id)
    assertEqual(key.status, 'expired')
    assertEqual(key.expiredAt, nowIso(NOW + 1000))
    assertEqual(key.needsReview, true)
    detail = getRecord(store, 'detail', expired.detailId)
    assertEqual(detail.kind, 'correction')
    assertEqual(detail.source.actor, 'operator')
    assertEqual(detail.corrects, [seed.dA.id], 'correction detail cites the root L1 it corrects')
    assertEqual(validateStore(store, { config: env.config }).ok, true)

    // corrected experience -> contested with correction detail citing both L1 roots
    const corrected = await feedback(env.repo, { objectId: seed.eA.id, result: 'corrected', note: 'The insight was wrong: structure mattered, not brevity.', now: NOW + 2000 })
    assertEqual(corrected.ok, true)
    assertEqual(corrected.newStatus, 'contested')
    store = (await env.repo.readCurrent()).store
    const experience = getRecord(store, 'experience', seed.eA.id)
    assertEqual(experience.status, 'contested')
    assertEqual(experience.needsReview, true)
    assertEqual(experience.reviewReason, 'The insight was wrong: structure mattered, not brevity.')
    detail = getRecord(store, 'detail', corrected.detailId)
    assertEqual(detail.kind, 'correction')
    assertEqual(detail.corrects.sort(), [seed.dA.id, seed.dB.id].sort(), 'experience correction cites its root details')
    assertEqual(validateStore(store, { config: env.config }).ok, true)

    // expired experience/capability -> contested; candidate capability stays non-active
    const cExpired = await feedback(env.repo, { objectId: seed.cA.id, result: 'expired', now: NOW + 3000 })
    assertEqual(cExpired.ok, true)
    assertEqual(cExpired.newStatus, 'contested', 'candidate capability -> contested (allowed transition)')
    store = (await env.repo.readCurrent()).store
    assertEqual(getRecord(store, 'capability', seed.cA.id).status, 'contested')
    assertEqual(validateStore(store, { config: env.config }).ok, true)
  } finally {
    await env.dispose()
  }
})

test('feedback: input validation, private note scrubbing, and no write for invalid targets', async () => {
  const env = await makeRepo()
  try {
    const seed = await seedCore(env.repo)
    const revBefore = await env.repo.currentRevision()

    assertEqual((await feedback(env.repo, { objectId: seed.kA.id, result: 'amazing' })).code, 'invalid-result')
    assertEqual((await feedback(env.repo, { objectId: 'k_missing', result: 'useful' })).code, 'not-found')
    assertEqual((await feedback(env.repo, { objectId: seed.dA.id, result: 'useful' })).code, 'invalid-target')
    assertEqual((await feedback(env.repo, { result: 'useful' })).code, 'invalid-target')
    assertEqual(await env.repo.currentRevision(), revBefore, 'invalid feedback calls write nothing')

    const note = 'Very useful <private>TOP-SECRET-NOTE-77</private> for my workflow'
    const result = await feedback(env.repo, { objectId: seed.kA.id, result: 'useful', note, now: NOW })
    assertEqual(result.ok, true)
    const store = (await env.repo.readCurrent()).store
    const detail = getRecord(store, 'detail', result.detailId)
    assertEqual(detail.quote.includes('TOP-SECRET-NOTE-77'), false, 'quote scrubbed')
    assertEqual(detail.content.includes('TOP-SECRET-NOTE-77'), false, 'content scrubbed')
    assertEqual(detail.quote.includes('Very useful'), true)
    assertEqual(JSON.stringify(store).includes('TOP-SECRET-NOTE-77'), false, 'private span never reaches the store')
    assertEqual(validateStore(store, { config: env.config }).ok, true)
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// forget / suppression
// ===========================================================================

test('forgetObject archive: tombstone + cascading archive, no physical delete, old generation still has it', async () => {
  const env = await makeRepo()
  try {
    const seed = await seedCore(env.repo)
    const result = await forgetObject(env.repo, { objectId: seed.kA.id, mode: 'archive', reason: 'no longer applicable', now: NOW })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.revision, 2)
    assertEqual(result.mode, 'archive')
    assertEqual(result.suppressed, 0)
    assertEqual(result.status, 'archived')
    assertEqual(result.archived.sort(), [seed.kA.id, seed.eA.id, seed.cA.id].sort(), 'target + dependent experience + capability archived')

    const current = await env.repo.readCurrent()
    const store = current.store
    assertEqual(validateStore(store, { config: env.config }).ok, true)
    assertEqual(store.keys.length, 3, 'records are tombstoned, not deleted')
    assertEqual(store.experiences.length, 2)
    assertEqual(store.capabilities.length, 1)
    assertEqual(store.suppressions.length, 0, 'archive mode does not create suppressions')

    const key = getRecord(store, 'key', seed.kA.id)
    assertEqual(key.status, 'archived')
    assertEqual(key.tombstoned, true)
    assertEqual(key.tombstoneMode, 'archive')
    assertEqual(key.tombstoneReason, 'no longer applicable')
    assertEqual(key.tombstonedAt, nowIso(NOW))
    assertEqual(isTombstoned(key), true)
    const experience = getRecord(store, 'experience', seed.eA.id)
    assertEqual(experience.status, 'archived')
    assertEqual(experience.tombstoned, true)
    assertEqual(experience.tombstoneReason, `forgotten-dependency:${seed.kA.id}`)
    const capability = getRecord(store, 'capability', seed.cA.id)
    assertEqual(capability.status, 'archived')
    assertEqual(capability.tombstoneReason, `forgotten-dependency:${seed.kA.id}`)
    // unrelated record untouched
    assertEqual(getRecord(store, 'key', seed.kB.id).status, 'active')

    // NOT a physical delete: the old generation still holds the active key
    assertEqual(existsSync(generationDirOf(env.root, 1)), true, 'generation 1 still exists')
    assertEqual(await env.repo.listRevisions(), [1, 2])
    const old = await env.repo.readRevision(1)
    assertEqual(getRecord(old.store, 'key', seed.kA.id).status, 'active', 'old generation still has the active record')
    assertEqual(old.store.suppressions.length, 0)
  } finally {
    await env.dispose()
  }
})

test('forgetObject archive on an L1 detail: tombstone flag on the detail + cascade; details are not deleted', async () => {
  const env = await makeRepo()
  try {
    const seed = await seedCore(env.repo)
    const result = await forgetObject(env.repo, { objectId: seed.dC.id, mode: 'archive', now: NOW })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.targetLayer, 'detail')
    assertEqual(result.archived.sort(), [seed.dC.id, seed.kC.id, seed.eB.id].sort(), 'detail + dependent candidate key + its experience')

    const store = (await env.repo.readCurrent()).store
    assertEqual(validateStore(store, { config: env.config }).ok, true)
    assertEqual(store.details.length, 3, 'L1 detail is not deleted')
    const detail = getRecord(store, 'detail', seed.dC.id)
    assertEqual(detail.status, 'recorded', 'L1 status stays recorded (only tombstone flag)')
    assertEqual(detail.tombstoned, true)
    assertEqual(detail.tombstonedAt, nowIso(NOW))
    assertEqual(detail.content, seed.dC.content, 'L1 content/contentHash untouched')
    assertEqual(detail.contentHash, sha256Hex(seed.dC.content))
    assertEqual(getRecord(store, 'key', seed.kC.id).status, 'archived')
    assertEqual(getRecord(store, 'experience', seed.eB.id).status, 'archived')
    assertEqual(getRecord(store, 'key', seed.kA.id).status, 'active')
    assertEqual(getRecord(store, 'experience', seed.eA.id).status, 'active')
  } finally {
    await env.dispose()
  }
})

test('forgetObject suppress: writes hash/sourceRef/subjectKey-only suppressions, archives, and blocks re-capture', async () => {
  const env = await makeRepo()
  try {
    const seed = await seedCore(env.repo)
    const result = await forgetObject(env.repo, { objectId: seed.kB.id, mode: 'suppress', reason: 'do not remember this command', now: NOW })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.mode, 'suppress')
    assertEqual(result.suppressed > 0, true)
    assertEqual(result.suppressionIds.length, result.suppressed)
    assertEqual(result.status, 'archived')
    assertEqual(result.archived.sort(), [seed.kB.id, seed.eA.id, seed.cA.id].sort())

    const current = await env.repo.readCurrent()
    const store = current.store
    assertEqual(validateStore(store, { config: env.config }).ok, true)
    assertEqual(store.suppressions.length, result.suppressed)

    const findSupp = (text) => store.suppressions.find((entry) => entry.normalizedTextHash === hashNormalizedText(text))
    const statementSupp = findSupp(seed.kB.statement)
    assert(statementSupp !== undefined, 'suppression for the key statement')
    assertEqual(statementSupp.createdBy, 'user')
    assertEqual(statementSupp.createdAt, nowIso(NOW))
    assertEqual(statementSupp.scope, { level: 'global' })
    assertEqual(statementSupp.subjectKey, 'test.command')
    assert(statementSupp.sourceRefs.some((ref) => ref.sessionId === 'sess-B' && ref.seq === 2), 'suppression carries the root detail sourceRef')
    assert(findSupp(seed.dB.content) !== undefined, 'suppression for the root L1 evidence content')
    assert(findSupp(seed.dB.quote) !== undefined, 'suppression for the root L1 evidence quote')
    assert(findSupp(seed.eA.insight) !== undefined, 'suppression for archived descendant text')

    // suppressions never store the forgotten text itself
    const serializedSuppressions = JSON.stringify(store.suppressions)
    for (const text of [seed.kB.statement, seed.dB.content, seed.dB.quote, seed.eA.insight]) {
      assertEqual(serializedSuppressions.includes(text), false, 'suppression entries must not contain memory text')
      assertEqual(serializedSuppressions.includes(text.slice(0, 20)), false)
    }
    for (const entry of store.suppressions) {
      assertEqual(typeof entry.id, 'string')
      assert(/^[0-9a-f]{64}$/.test(entry.normalizedTextHash))
      assertEqual(entry.content, undefined)
      assertEqual(entry.text, undefined)
      assertEqual(entry.quote, undefined)
    }

    // archived (tombstoned), not deleted
    assertEqual(getRecord(store, 'key', seed.kB.id).status, 'archived')
    assertEqual(getRecord(store, 'key', seed.kB.id).tombstoned, true)
    assertEqual(getRecord(store, 'experience', seed.eA.id).status, 'archived')
    assertEqual(getRecord(store, 'capability', seed.cA.id).status, 'archived')
    assertEqual(getRecord(store, 'key', seed.kA.id).status, 'active')

    // --- capture / dream second path: suppression filter drops re-extraction ---
    assertEqual(isSuppressed(store, seed.kB.statement), true, 'same statement suppressed')
    assertEqual(isSuppressed(store, seed.dB.content), true, 'same evidence content suppressed')
    assertEqual(isSuppressed(store, 'a paraphrase that does not match any hash'), false)
    assertEqual(isSuppressed(store, { content: 'a paraphrase that does not match any hash', sessionId: 'sess-B', seq: 2 }), true, 'same sourceRefs suppressed')
    assertEqual(isSuppressed(store, { content: 'a paraphrase that does not match any hash', sessionId: 'sess-B', seq: 3 }), false, 'different seq in the same session is not suppressed by hash')
    assertEqual(isSuppressed(store, 'whatever the model writes', { subjectKey: 'test.command' }), true, 'subjectKey suppression')
    assertEqual(isSuppressed(store, { content: 'tries a different statement', subjectKey: 'test.command' }), true)

    const captureCandidates = [
      { tmpId: 'c1', content: seed.kB.statement, quote: seed.kB.statement, messageSeq: 2 },
      { tmpId: 'c2', content: 'A completely new fact from another session', messageSeq: 9 },
      { tmpId: 'c3', content: 'A paraphrase of the forgotten command', sessionId: 'sess-B', messageSeq: 2 },
      { tmpId: 'c4', content: seed.dB.content },
    ]
    const kept = filterSuppressions(store, captureCandidates)
    assertEqual(kept.length, 1, 'only the unrelated candidate survives the suppression filter')
    assertEqual(kept[0].tmpId, 'c2')
    // a second pass over filtered candidates still yields the same result (idempotent)
    assertEqual(filterSuppressions(store, kept).length, 1)

    // repeating forget suppress adds no duplicate hashes and archives nothing new
    const revBefore = await env.repo.currentRevision()
    const again = await forgetObject(env.repo, { objectId: seed.kB.id, mode: 'suppress', now: NOW + 1000 })
    assertEqual(again.ok, true)
    assertEqual(again.suppressed, 0, 'no duplicate suppression entries')
    const storeAfter = (await env.repo.readCurrent()).store
    assertEqual(storeAfter.suppressions.length, store.suppressions.length)
    assert(await env.repo.currentRevision() >= revBefore)
    assertEqual(validateStore(storeAfter, { config: env.config }).ok, true)
  } finally {
    await env.dispose()
  }
})

test('forgetObject: invalid mode / missing object return errors without writing', async () => {
  const env = await makeRepo()
  try {
    const seed = await seedCore(env.repo)
    const before = await env.repo.currentRevision()
    assertEqual((await forgetObject(env.repo, { objectId: seed.kA.id, mode: 'purge' })).code, 'invalid-mode')
    assertEqual((await forgetObject(env.repo, { objectId: 'k_nope' })).code, 'not-found')
    assertEqual((await forgetObject(env.repo, { mode: 'archive' })).code, 'invalid-target')
    assertEqual(await env.repo.currentRevision(), before)
    assertEqual((await env.repo.readCurrent()).store.keys.find((key) => key.id === seed.kA.id).status, 'active')
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// privacy hard purge
// ===========================================================================

const PURGE_TOKEN = 'PURGE-ME-7f3a9c'

async function seedPurgeWorld(env, now = NOW) {
  const { repo, root } = env
  const at = nowIso(now)

  // ---- rev 1: public baseline (so an old generation exists that is clean) ----
  const d1 = makeDetail({
    title: 'Coffee focus note', content: 'Public ordinary note about coffee and focus.',
    kind: 'observation', scope: { level: 'global' }, tags: ['public'], trust: 'standard',
    evidenceGrade: 'primary', quote: 'coffee and focus',
    source: { sessionId: 'sess-public', seq: 1, actor: 'user', at },
  }, { revision: 1, now })
  const k1 = makeKey({
    title: 'Coffee focus', statement: 'Public ordinary note about coffee and focus.', kind: 'fact',
    importance: 3, status: 'active', derivedFrom: [d1.id],
    scope: { level: 'global' }, tags: ['public'], trust: 'standard',
  }, { revision: 1, now })
  await repo.commit((draft) => { draft.details.push(d1); draft.keys.push(k1) }, { baseRevision: 0, reason: 'seed:public', now })
  const cleanBackup = await repo.backup({ label: 'clean', now })

  // ---- rev 2: the secret world ---------------------------------------------
  const d2 = makeDetail({
    title: 'Vault password detail',
    content: `The vault password is ${PURGE_TOKEN} and must never be shared.`,
    kind: 'constraint', scope: { level: 'global' }, tags: ['vault'], trust: 'standard',
    evidenceGrade: 'primary', quote: `The vault password is ${PURGE_TOKEN}`,
    source: { sessionId: 'sess-secret', seq: 4, actor: 'user', at },
  }, { revision: 2, now })
  const d3 = makeDetail({
    title: 'Vault rotation detail',
    content: 'Vault rotation happens every Friday for the team.',
    kind: 'observation', scope: { level: 'global' }, tags: ['vault'], trust: 'standard',
    evidenceGrade: 'primary', quote: 'rotation happens every Friday',
    source: { sessionId: 'sess-public', seq: 2, actor: 'user', at },
  }, { revision: 2, now })
  const k2 = makeKey({
    title: 'Vault password', statement: `The vault password is ${PURGE_TOKEN}`, kind: 'constraint',
    importance: 5, subjectKey: 'vault.password', status: 'candidate', derivedFrom: [d2.id],
    scope: { level: 'global' }, tags: ['vault'], trust: 'standard',
  }, { revision: 2, now })
  const k3 = makeKey({
    title: 'Vault rotation with password', statement: `Vault password ${PURGE_TOKEN} rotation happens every Friday`, kind: 'fact',
    importance: 4, status: 'candidate', derivedFrom: [d2.id, d3.id],
    scope: { level: 'global' }, tags: ['vault'], trust: 'standard',
  }, { revision: 2, now })
  const k4 = makeKey({
    title: 'Vault rotation schedule', statement: 'Vault rotation happens every Friday', kind: 'fact',
    importance: 3, status: 'active', derivedFrom: [d3.id],
    scope: { level: 'global' }, tags: ['vault'], trust: 'standard',
  }, { revision: 2, now })
  const e2 = makeExperience({
    title: 'Vault rotation experience',
    situation: 'When rotating the vault',
    insight: `${PURGE_TOKEN} must be used with Friday rotation`,
    action: 'Rotate on Friday',
    outcome: 'Secret rotated safely',
    limits: `Never share ${PURGE_TOKEN}`,
    context: { scopeKey: 'global', family: 'vault' },
    derivedFrom: [k2.id, k3.id], status: 'candidate',
    scope: { level: 'global' }, tags: ['vault'], trust: 'standard',
  }, { revision: 2, now })
  const c2 = makeCapability({
    title: 'Secret rotation capability',
    principle: 'Guard secrets during rotation',
    trigger: 'When rotating',
    guardrails: `Never share ${PURGE_TOKEN}`,
    limits: 'Vault only',
    procedure: ['Rotate on Friday', 'Share only with the vault'],
    derivedFrom: [e2.id], validations: [], status: 'candidate',
    scope: { level: 'global' }, tags: ['vault'], trust: 'standard',
  }, { revision: 2, now })
  const k5 = makeKey({
    title: 'Do not write down the password', statement: `The vault password is ${PURGE_TOKEN}`, kind: 'constraint',
    importance: 3, status: 'candidate', derivedFrom: [d3.id],
    scope: { level: 'global' }, tags: ['vault'], trust: 'standard',
  }, { revision: 2, now })
  await repo.commit((draft) => {
    draft.details.push(d2, d3)
    draft.keys.push(k2, k3, k4, k5)
    draft.experiences.push(e2)
    draft.capabilities.push(c2)
  }, { baseRevision: 1, reason: 'seed:secret', now })

  // ---- rev 3: more public content + a stale suppression for the secret ------
  const d4 = makeDetail({
    title: 'Docs follow-up detail', content: 'Public follow-up note about documentation.',
    kind: 'observation', scope: { level: 'global' }, tags: ['public'], trust: 'standard',
    evidenceGrade: 'primary', quote: 'follow-up note',
    source: { sessionId: 'sess-public', seq: 3, actor: 'user', at },
  }, { revision: 3, now })
  const k6 = makeKey({
    title: 'Docs follow release', statement: 'Public follow-up note about documentation', kind: 'fact',
    importance: 3, status: 'active', derivedFrom: [d4.id],
    scope: { level: 'global' }, tags: ['public'], trust: 'standard',
  }, { revision: 3, now })
  const supSecretOld = {
    id: 'sup_secret_old', normalizedTextHash: hashNormalizedText(d2.content),
    scope: { level: 'global' }, createdAt: at, createdBy: 'user',
  }
  const supOther = {
    id: 'sup_other', normalizedTextHash: hashNormalizedText('an unrelated forgotten thing'),
    scope: { level: 'global' }, createdAt: at, createdBy: 'user',
  }
  await repo.commit((draft) => {
    draft.details.push(d4)
    draft.keys.push(k6)
    draft.suppressions.push(supSecretOld, supOther)
  }, { baseRevision: 2, reason: 'seed:public-2', now })

  // ---- artifacts that can contain the text ---------------------------------
  const indexDir = indexDirOf(root)
  await mkdir(indexDir, { recursive: true })
  await writeFile(join(indexDir, '000001.sqlite'), 'clean index for revision 1')
  await writeFile(join(indexDir, '000002.sqlite'), `index payload\n${d2.content}\n`)
  await writeFile(join(indexDir, '000003.sqlite'), 'clean index for revision 3')

  await mkdir(join(dreamsDirOf(root), 'dream-secret'), { recursive: true })
  await writeFile(join(dreamsDirOf(root), 'dream-secret', 'job.json'), JSON.stringify({ stage: 'integrate', baseRevision: 3, payload: { note: d2.content } }))
  await mkdir(join(dreamsDirOf(root), 'dream-public'), { recursive: true })
  await writeFile(join(dreamsDirOf(root), 'dream-public', 'job.json'), JSON.stringify({ stage: 'maintain', note: 'clean dream artifacts' }))

  await mkdir(capturesDirOf(root), { recursive: true })
  await writeFile(join(capturesDirOf(root), 'cap-secret.json'), JSON.stringify({ captured: d2.content }))
  await writeFile(join(capturesDirOf(root), 'cap-public.json'), JSON.stringify({ captured: 'public capture' }))

  await mkdir(join(quarantineDirOf(root), 'old-secret'), { recursive: true })
  await writeFile(join(quarantineDirOf(root), 'old-secret', 'payload.json'), JSON.stringify({ leaked: d2.content }))
  await mkdir(join(quarantineDirOf(root), 'old-clean'), { recursive: true })
  await writeFile(join(quarantineDirOf(root), 'old-clean', 'payload.json'), JSON.stringify({ ok: true }))

  // a v2-style migration backup inside backups/ (plain JSON)
  await mkdir(join(backupDirOf(root), 'v2-20261215-000000'), { recursive: true })
  await writeFile(join(backupDirOf(root), 'v2-20261215-000000', 'profile.json'), JSON.stringify({ sections: { work: [d2.content] } }))
  await writeFile(join(backupDirOf(root), 'v2-20261215-000000', 'backup.json'), JSON.stringify({ kind: 'v2-backup', fingerprint: 'test' }))

  // ---- coordination rows -----------------------------------------------------
  const secretToken = repo.issueCaptureRequest({ sessionId: 'sess-secret', messageText: `The vault password is ${PURGE_TOKEN}` })
  const publicToken = repo.issueCaptureRequest({ sessionId: 'sess-public', messageText: 'Public message about coffee' })
  repo.coordination.insertJob({ id: 'job-secret', kind: 'dream', stage: 'integrate', status: 'queued', payload: { note: d2.content }, now })
  repo.coordination.insertJob({ id: 'job-clean', kind: 'dream', stage: 'maintain', status: 'queued', payload: { note: 'clean job' }, now })
  repo.coordination.recordCompaction({ sessionId: 'sess-secret', compactionId: 'cmp-secret', detailId: d2.id, capturedAt: now })
  repo.coordination.recordCycle({ trigger: 'manual', startedAt: now, error: d2.content })

  // the pre-purge backup also contains the secret generation + coordination db
  const preBackup = await repo.backup({ label: 'pre-purge', now: now + 1000 })

  return {
    d1, k1, d2, d3, k2, k3, k4, e2, c2, k5, d4, k6,
    cleanBackup, preBackup, secretToken, publicToken, supOther,
  }
}

test('purgeObject requires confirm:true and refuses to write without it', async () => {
  const env = await makeRepo()
  try {
    const seed = await seedPurgeWorld(env)
    const before = await env.repo.currentRevision()
    const beforeStore = JSON.stringify((await env.repo.readCurrent()).store)

    const missing = await purgeObject(env.repo, { objectId: seed.d2.id })
    assertEqual(missing.ok, false)
    assertEqual(missing.code, 'confirm-required')
    assertEqual(missing.revision, before)
    const falseConfirm = await purgeObject(env.repo, { objectId: seed.d2.id, confirm: false })
    assertEqual(falseConfirm.ok, false)
    assertEqual(falseConfirm.code, 'confirm-required')
    const textNoConfirm = await purgeText(env.repo, { text: 'public' })
    assertEqual(textNoConfirm.ok, false)
    assertEqual(textNoConfirm.code, 'confirm-required')

    assertEqual(await env.repo.currentRevision(), before, 'no revision created without confirm')
    assertEqual(JSON.stringify((await env.repo.readCurrent()).store), beforeStore, 'store untouched without confirm')
    assertEqual(existsSync(join(env.root, 'audit', 'purge.jsonl')), false, 'no audit line without confirm')

    // errors with confirm:true and no matching object / no input write nothing
    const notFound = await purgeObject(env.repo, { text: 'this-text-does-not-exist-anywhere', confirm: true, now: NOW })
    assertEqual(notFound.ok, false)
    assertEqual(notFound.code, 'not-found')
    const noInput = await purgeObject(env.repo, { confirm: true, now: NOW })
    assertEqual(noInput.ok, false)
    assertEqual(noInput.code, 'invalid-argument')
    assertEqual(await env.repo.currentRevision(), before)
  } finally {
    await env.dispose()
  }
})

test('purgeObject by objectId: cascades, cleans generations/index/dreams/backups/captures/quarantine/coordination, leaves no residue', async () => {
  const env = await makeRepo()
  try {
    const seed = await seedPurgeWorld(env)
    const before = await env.repo.readCurrent()
    const beforeStore = before.store
    const removedIds = [seed.d2.id, seed.k2.id, seed.k3.id, seed.k5.id, seed.e2.id, seed.c2.id]
    const removedRecordStrings = []
    for (const layer of ['details', 'keys', 'experiences', 'capabilities']) {
      for (const record of beforeStore[layer]) {
        if (removedIds.includes(record.id)) removedRecordStrings.push(...memoryTexts(record))
      }
    }
    assert(removedRecordStrings.includes(seed.d2.content))
    assert(removedRecordStrings.includes(seed.e2.insight))

    const purgeNow = NOW + 5000
    const result = await purgeObject(env.repo, { objectId: seed.d2.id, confirm: true, now: purgeNow })
    assertEqual(result.ok, true, JSON.stringify({ residue: result.residue, errors: result.validationErrors }))
    assertEqual(result.currentValid, true)
    assertEqual(result.residue, [])
    assertEqual(result.revision, 4)
    assertEqual(result.removed.details, 1, 'the secret detail')
    assertEqual(result.removed.keys, 3, 'k2 + k3 (rooted in the detail) + k5 (text closure)')
    assertEqual(result.removed.experiences, 1)
    assertEqual(result.removed.capabilities, 1)
    assertEqual(result.removed.total, 6)
    assertEqual(result.removed.details + result.removed.keys + result.removed.experiences + result.removed.capabilities, 6)
    assertEqual(result.removed.suppressionsAdded, result.hashes.length)
    assert(result.removed.suppressionsRemoved >= 1, 'the stale suppression whose hash matched was replaced')
    assertEqual(result.removedIds.details, [seed.d2.id])
    assertEqual(result.removedIds.keys.sort(), [seed.k2.id, seed.k3.id, seed.k5.id].sort())
    assertEqual(result.removedIds.experiences, [seed.e2.id])
    assertEqual(result.removedIds.capabilities, [seed.c2.id])

    // no config.memoryDir on this direct call => legacy scrub skips gracefully
    assertEqual(result.legacyV2.skipped, true)
    assertEqual(result.legacyV2.reason, 'no-memory-dir')

    // ---- current store: clean + valid; public objects survive ----------------
    const current = await env.repo.readCurrent()
    const store = current.store
    assertEqual(current.revision, 4)
    assertEqual(validateStore(store, { config: env.config }).ok, true, JSON.stringify(validateStore(store, { config: env.config }).errors.slice(0, 3)))
    assertEqual(store.details.map((d) => d.id).sort(), [seed.d1.id, seed.d3.id, seed.d4.id].sort())
    assertEqual(store.keys.map((k) => k.id).sort(), [seed.k1.id, seed.k4.id, seed.k6.id].sort())
    assertEqual(store.experiences.length, 0)
    assertEqual(store.capabilities.length, 0)
    for (const id of removedIds) {
      assertEqual(getRecord(store, 'detail', id), null)
      assertEqual(getRecord(store, 'key', id), null)
      assertEqual(getRecord(store, 'experience', id), null)
      assertEqual(getRecord(store, 'capability', id), null)
    }
    assertEqual(getRecord(store, 'key', seed.k4.id).status, 'active', 'unrelated active key untouched')
    assertEqual(JSON.stringify(store).includes(PURGE_TOKEN), false, 'current store has no purge token')

    // suppressions: hash-only, includes new purge entries + untouched old one
    const secretHash = hashNormalizedText(seed.d2.content)
    const secretSupp = store.suppressions.find((entry) => entry.normalizedTextHash === secretHash)
    assert(secretSupp !== undefined, 'purge adds a suppression for the purged text hash')
    assertEqual(secretSupp.createdBy, 'user')
    assertEqual(secretSupp.reason, 'privacy-purge')
    assertEqual(secretSupp.subjectKey, 'vault.password')
    assert(secretSupp.sourceRefs.some((ref) => ref.sessionId === 'sess-secret' && ref.seq === 4), 'sourceRefs from the purged detail')
    assertEqual(store.suppressions.some((entry) => entry.id === 'sup_secret_old'), false, 'old matching suppression replaced')
    assertEqual(store.suppressions.some((entry) => entry.id === 'sup_other'), true, 'unrelated suppression kept')
    for (const entry of store.suppressions) {
      for (const text of removedRecordStrings) {
        if (typeof text === 'string' && text.length >= 4) assertEqual(JSON.stringify(entry).includes(text), false, 'suppression stores hashes only')
      }
    }
    for (const hash of result.hashes) {
      assert(store.suppressions.some((entry) => entry.normalizedTextHash === hash), 'every purged hash has a suppression')
    }
    // re-capture is blocked for the erased content AND its source session
    assertEqual(isSuppressed(store, seed.d2.content), true)
    assertEqual(isSuppressed(store, { content: 'a brand new paraphrase from the same message', sessionId: 'sess-secret', seq: 4 }), true)
    assertEqual(isSuppressed(store, { content: 'queued re-extraction from the same session', sessionId: 'sess-secret' }), true)
    assertEqual(isSuppressed(store, 'Public follow-up note about documentation.'), false)
    const recapture = filterSuppressions(store, [
      { content: seed.d2.content },
      { content: 'A new secret paraphrase', sessionId: 'sess-secret', seq: 4 },
      { content: 'Public follow-up note about documentation.' },
    ])
    assertEqual(recapture.length, 1, 'recapture filter drops the purged candidates')
    assertEqual(recapture[0].content, 'Public follow-up note about documentation.')

    // ---- old generations: secret-bearing ones removed, clean rev 1 kept -------
    assertEqual(result.generationsRemoved.sort(), [2, 3])
    assertEqual(result.generationsRewritten, 2)
    assertEqual(existsSync(generationDirOf(env.root, 1)), true, 'clean old generation kept')
    assertEqual(existsSync(generationDirOf(env.root, 2)), false)
    assertEqual(existsSync(generationDirOf(env.root, 3)), false)
    assertEqual(existsSync(generationDirOf(env.root, 4)), true, 'current generation exists')
    assertEqual(await env.repo.listRevisions(), [1, 4])
    assertEqual(validateStore((await env.repo.readRevision(1)).store, { config: env.config }).ok, true, 'clean old generation still valid')
    let rolledBackMissing = false
    try { await env.repo.readRevision(2) } catch { rolledBackMissing = true }
    assert(rolledBackMissing, 'rollback range shortened: removed generations are gone')

    // ---- derived artifacts ----------------------------------------------------
    // indexes 2 and 3 were removed together with their generations; the sweep
    // removes the remaining clean index 1 (all index files are derived).
    assertEqual(result.indexFilesRemoved, 1)
    assertEqual((await readdir(indexDirOf(env.root))).length, 0, 'all index files removed')

    assertEqual(result.dreamsRemoved, 1)
    assertEqual(result.dreamIds, ['dream-secret'])
    assertEqual(existsSync(join(dreamsDirOf(env.root), 'dream-secret')), false)
    assertEqual(existsSync(join(dreamsDirOf(env.root), 'dream-public', 'job.json')), true)

    assertEqual(result.capturesRemoved, 1)
    assertEqual(existsSync(join(capturesDirOf(env.root), 'cap-secret.json')), false)
    assertEqual(existsSync(join(capturesDirOf(env.root), 'cap-public.json')), true)

    assertEqual(result.quarantineRemoved, 1)
    assertEqual(existsSync(join(quarantineDirOf(env.root), 'old-secret')), false)
    assertEqual(existsSync(join(quarantineDirOf(env.root), 'old-clean', 'payload.json')), true)

    assertEqual(result.backupsRemoved, 2, 'pre-purge backup + v2-style backup removed')
    assert(result.backupNames.some((name) => name.endsWith('-pre-purge')))
    assert(result.backupNames.includes('v2-20261215-000000'))
    const remainingBackups = await readdir(backupDirOf(env.root))
    assertEqual(remainingBackups.length, 1, 'only the clean pre-secret backup remains')
    assert(remainingBackups[0].endsWith('-clean'))
    assertEqual(existsSync(join(backupDirOf(env.root), 'v2-20261215-000000')), false)

    // ---- coordination: tokens/jobs/cycles/compaction --------------------------
    assertEqual(env.repo.coordination.getToken(seed.secretToken.id), null, 'token for the purged session removed')
    assert(env.repo.coordination.getToken(seed.publicToken.id) !== null, 'unrelated token kept')
    assertEqual(env.repo.coordination.getJob('job-secret'), null, 'secret-bearing job row removed')
    assert(env.repo.coordination.getJob('job-clean') !== null, 'clean job kept')
    const compactions = env.repo.coordination.listCompactions('sess-secret')
    assertEqual(compactions.length, 1, 'compaction ledger row kept to prevent catch-up recapture')
    assertEqual(compactions[0].detailId, null, 'compaction row no longer references the purged detail')
    assert(result.coordination.tokensRemoved >= 1)
    assert(result.coordination.jobsRemoved >= 1)
    assert(result.coordination.compactionsCleared >= 1)

    // ---- audit line: hash/count/time only, no content --------------------------
    const auditPath = join(env.root, 'audit', 'purge.jsonl')
    assertEqual(result.auditPath, auditPath)
    assert(existsSync(auditPath), 'audit/purge.jsonl written')
    const lines = (await readFile(auditPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assertEqual(lines.length, 1)
    const audit = lines[0]
    assertEqual(audit.kind, 'privacy-purge')
    assertEqual(audit.revision, 4)
    assertEqual(audit.at, nowIso(purgeNow))
    assert(Array.isArray(audit.hashes) && audit.hashes.length === result.hashes.length)
    assert(audit.hashes.every((hash) => /^[0-9a-f]{64}$/.test(hash)))
    assert(audit.counts.details === 1 && audit.counts.keys === 3 && audit.counts.experiences === 1 && audit.counts.capabilities === 1)
    assertEqual(audit.residue, 0)
    const auditText = JSON.stringify(audit)
    assertEqual(auditText.includes(PURGE_TOKEN), false, 'audit has no content')
    for (const text of removedRecordStrings) {
      if (typeof text === 'string' && text.length >= 4) assertEqual(auditText.includes(text), false, 'audit only stores hashes/counts/time')
    }

    // ---- raw residue scan over the whole root (including current gen + db) ----
    const needles = [...new Set([...removedRecordStrings, PURGE_TOKEN, ...removedIds])]
    const hits = await rootContainsAny(env.root, needles)
    assertEqual(hits, [], `residue found: ${JSON.stringify(hits.slice(0, 5))}`)

    // ---- system still writable and valid --------------------------------------
    const after = await env.repo.commit((draft) => {
      draft.details.push(makeDetail({
        title: 'Post-purge note', content: 'A new note written after the privacy purge.',
        kind: 'observation', scope: { level: 'global' }, tags: ['public'], trust: 'standard',
        evidenceGrade: 'checkpoint', source: { sessionId: 'sess-public', seq: 9, actor: 'operator', at: nowIso(purgeNow) },
      }, { revision: 5, now: purgeNow }))
    }, { baseRevision: 4, reason: 'seed:post-purge', now: purgeNow })
    assertEqual(after.revision, 5)
    assertEqual(validateStore(after.store, { config: env.config }).ok, true)
    void seed.supOther
    void seed.cleanBackup
    void seed.preBackup
  } finally {
    await env.dispose()
  }
})

test('purgeText: erases every occurrence of the text across layers, older generations and artifacts', async () => {
  const env = await makeRepo()
  try {
    const at = nowIso(NOW)
    const TOKEN = 'MAGIC-ERASE-TOKEN-55aa'
    const d1 = makeDetail({
      title: 'Project intro', content: 'The project is documented in the README.',
      kind: 'observation', scope: { level: 'global' }, tags: ['public'], trust: 'standard',
      evidenceGrade: 'primary', quote: 'The project is documented in the README.',
      source: { sessionId: 'sess-p', seq: 1, actor: 'user', at },
    }, { revision: 1, now: NOW })
    const k1 = makeKey({
      title: 'Project docs', statement: 'The project is documented in the README', kind: 'fact',
      importance: 3, status: 'active', derivedFrom: [d1.id], scope: { level: 'global' }, tags: ['public'], trust: 'standard',
    }, { revision: 1, now: NOW })
    await env.repo.commit((draft) => { draft.details.push(d1); draft.keys.push(k1) }, { baseRevision: 0, reason: 'seed:r1', now: NOW })

    const d2 = makeDetail({
      title: 'Secret erase detail', content: `The erase token is ${TOKEN} and must be erased.`,
      kind: 'constraint', scope: { level: 'global' }, tags: ['secret'], trust: 'standard',
      evidenceGrade: 'primary', quote: `${TOKEN} must be erased`,
      source: { sessionId: 'sess-x', seq: 1, actor: 'user', at },
    }, { revision: 2, now: NOW })
    const k2 = makeKey({
      title: 'Erase token key', statement: `The erase token is ${TOKEN}`, kind: 'constraint',
      importance: 4, status: 'active', derivedFrom: [d2.id], scope: { level: 'global' }, tags: ['secret'], trust: 'standard',
    }, { revision: 2, now: NOW })
    await env.repo.commit((draft) => { draft.details.push(d2); draft.keys.push(k2) }, { baseRevision: 1, reason: 'seed:r2', now: NOW })

    const d3 = makeDetail({
      title: 'Another public note', content: 'Another public note that should survive.',
      kind: 'observation', scope: { level: 'global' }, tags: ['public'], trust: 'standard',
      evidenceGrade: 'primary', quote: 'Another public note that should survive',
      source: { sessionId: 'sess-p', seq: 2, actor: 'user', at },
    }, { revision: 3, now: NOW })
    const k3 = makeKey({
      title: 'Another public key', statement: 'Another public note that should survive.', kind: 'fact',
      importance: 3, status: 'active', derivedFrom: [d3.id], scope: { level: 'global' }, tags: ['public'], trust: 'standard',
    }, { revision: 3, now: NOW })
    await env.repo.commit((draft) => { draft.details.push(d3); draft.keys.push(k3) }, { baseRevision: 2, reason: 'seed:r3', now: NOW })

    // artifacts containing the token
    const indexDir = indexDirOf(env.root)
    await mkdir(indexDir, { recursive: true })
    await writeFile(join(indexDir, '000001.sqlite'), 'clean index for revision 1')
    await writeFile(join(indexDir, '000002.sqlite'), `fts ${TOKEN}`)
    await mkdir(join(dreamsDirOf(env.root), 'dream-erase'), { recursive: true })
    await writeFile(join(dreamsDirOf(env.root), 'dream-erase', 'patch.json'), JSON.stringify({ ops: [{ content: `The erase token is ${TOKEN}` }] }))
    await env.repo.backup({ label: 'with-token', now: NOW + 500 })

    // confirm gate
    const refused = await purgeText(env.repo, { text: TOKEN, confirm: false, now: NOW })
    assertEqual(refused.ok, false)
    assertEqual(refused.code, 'confirm-required')
    assertEqual(await env.repo.currentRevision(), 3)

    const result = await purgeText(env.repo, { text: TOKEN, confirm: true, now: NOW + 1000 })
    assertEqual(result.ok, true, JSON.stringify({ residue: result.residue }))
    assertEqual(result.residue, [])
    assertEqual(result.currentValid, true)
    assertEqual(result.revision, 4)
    assertEqual(result.removed.details, 1, 'the detail containing the token')
    assertEqual(result.removed.keys, 1, 'the key containing the token')
    assertEqual(result.removed.experiences, 0)
    assertEqual(result.removed.capabilities, 0)

    const store = (await env.repo.readCurrent()).store
    assertEqual(validateStore(store, { config: env.config }).ok, true)
    assertEqual(store.details.map((d) => d.id).sort(), [d1.id, d3.id].sort(), 'public details survive')
    assertEqual(store.keys.map((k) => k.id).sort(), [k1.id, k3.id].sort(), 'public keys survive')
    for (const needle of [`${TOKEN}`, 'This detail contains', 'must be erased', 'The erase token is']) {
      assertEqual(JSON.stringify(store).includes(needle), false, `current store clean of ${needle}`)
    }
    assertEqual(isSuppressed(store, d2.content), true, 'purged content is suppressed from re-capture')
    assert(store.suppressions.some((entry) => entry.normalizedTextHash === hashNormalizedText(d2.content)))

    // generations: rev2 & rev3 contained the token and are gone; clean rev1 kept; current rev4
    assertEqual(existsSync(generationDirOf(env.root, 1)), true)
    assertEqual(existsSync(generationDirOf(env.root, 2)), false)
    assertEqual(existsSync(generationDirOf(env.root, 3)), false)
    assertEqual(existsSync(generationDirOf(env.root, 4)), true)
    assertEqual(await env.repo.listRevisions(), [1, 4])
    assertEqual(result.generationsRemoved.sort(), [2, 3])

    assertEqual(result.indexFilesRemoved, 1)
    assertEqual((await readdir(indexDir)).length, 0)
    assertEqual(result.dreamsRemoved, 1)
    assertEqual(result.backupsRemoved, 1)
    assertEqual((await readdir(backupDirOf(env.root))).length, 0)

    // whole-root raw residue scan
    const hits = await rootContainsAny(env.root, [TOKEN, d2.content, k2.statement, d2.id, k2.id])
    assertEqual(hits, [], `residue found: ${JSON.stringify(hits.slice(0, 5))}`)

    // audit line is hash-only
    const audit = JSON.parse((await readFile(join(env.root, 'audit', 'purge.jsonl'), 'utf8')).trim().split('\n')[0])
    assertEqual(audit.revision, 4)
    assertEqual(JSON.stringify(audit).includes(TOKEN), false)
    assert(audit.hashes.includes(hashNormalizedText(d2.content)))

    // no write when the text does not exist
    const revBefore = await env.repo.currentRevision()
    const none = await purgeText(env.repo, { text: 'TOKEN-THAT-DOES-NOT-EXIST-1234', confirm: true, now: NOW + 2000 })
    assertEqual(none.ok, false)
    assertEqual(none.code, 'not-found')
    assertEqual(await env.repo.currentRevision(), revBefore)
  } finally {
    await env.dispose()
  }
})

// ===========================================================================
// privacy hard erase also covers the legacy v2 memory dir (config.memoryDir)
// ===========================================================================

test('purgeText also scrubs the legacy v2 memory dir + memory-backup snapshots when config.memoryDir is provided', async () => {
  const env = await makeRepo()
  try {
    const TOKEN = 'LEGACY-VAULT-TOKEN-9c1d'
    const at = nowIso(NOW)

    // ---- v3 store: public rev1, secret rev2, public rev3 ---------------------
    const d0 = makeDetail({
      title: 'Public layout note', content: 'Public note about the workspace layout.',
      kind: 'observation', scope: { level: 'global' }, tags: ['public'], trust: 'standard',
      evidenceGrade: 'primary', quote: 'Public note about the workspace layout',
      source: { sessionId: 'sess-public', seq: 1, actor: 'user', at },
    }, { revision: 1, now: NOW })
    const k0 = makeKey({
      title: 'Public layout', statement: 'The workspace layout is public', kind: 'fact',
      importance: 3, status: 'active', derivedFrom: [d0.id], scope: { level: 'global' }, tags: ['public'], trust: 'standard',
    }, { revision: 1, now: NOW })
    await env.repo.commit((draft) => { draft.details.push(d0); draft.keys.push(k0) }, { baseRevision: 0, reason: 'seed:r1', now: NOW })

    const d1 = makeDetail({
      title: 'Legacy vault secret detail', content: `The legacy vault secret is ${TOKEN} and must be erased.`,
      kind: 'constraint', scope: { level: 'global' }, tags: ['legacy'], trust: 'standard',
      evidenceGrade: 'primary', quote: `legacy vault secret is ${TOKEN}`,
      source: { sessionId: 'sess-v3', seq: 2, actor: 'user', at },
    }, { revision: 2, now: NOW })
    const k1 = makeKey({
      title: 'Legacy vault secret key', statement: `The legacy vault secret is ${TOKEN}`, kind: 'constraint',
      importance: 5, status: 'active', derivedFrom: [d1.id], scope: { level: 'global' }, tags: ['legacy'], trust: 'standard',
    }, { revision: 2, now: NOW })
    await env.repo.commit((draft) => { draft.details.push(d1); draft.keys.push(k1) }, { baseRevision: 1, reason: 'seed:r2', now: NOW })

    const d2 = makeDetail({
      title: 'Another public note', content: 'Another public note that stays after the purge.',
      kind: 'observation', scope: { level: 'global' }, tags: ['public'], trust: 'standard',
      evidenceGrade: 'primary', quote: 'Another public note that stays after the purge',
      source: { sessionId: 'sess-public', seq: 3, actor: 'user', at },
    }, { revision: 3, now: NOW })
    const k2 = makeKey({
      title: 'Another public note key', statement: 'Another public note stays', kind: 'fact',
      importance: 3, status: 'active', derivedFrom: [d2.id], scope: { level: 'global' }, tags: ['public'], trust: 'standard',
    }, { revision: 3, now: NOW })
    await env.repo.commit((draft) => { draft.details.push(d2); draft.keys.push(k2) }, { baseRevision: 2, reason: 'seed:r3', now: NOW })

    // ---- legacy v2 dir kept read-only for rollback (memoryDir = env.dir) -----
    const profile = {
      version: 1, updatedAt: NOW,
      sections: {
        identity: ['Unrelated identity point stays.'],
        technical: [`Legacy profile point with ${TOKEN} in it.`, 'Unrelated technical point stays.'],
      },
    }
    const globalEntries = [
      { id: 'g-secret', sessionId: 'session-legacy-1', title: 'Legacy secret session', keyPoints: `Old key point with ${TOKEN} inside.`, keywords: [], lastActivity: NOW - 1000, category: 'general' },
      { id: 'g-clean', sessionId: 'session-legacy-2', title: 'Clean legacy session', keyPoints: 'Unrelated global key point stays.', keywords: [], lastActivity: NOW - 2000, category: 'decision' },
    ]
    const sessionSecret = {
      sessionId: 'session-legacy-1', title: 'Legacy secret session', summary: null,
      memories: [{ id: 'legacy-mem-secret', content: `Old memory with ${TOKEN} inside.`, category: 'constraint', createdAt: NOW - 3000, updatedAt: NOW - 2000 }],
      updatedAt: NOW - 2000,
    }
    const sessionClean = {
      sessionId: 'session-legacy-2', title: 'Clean legacy session', summary: null,
      memories: [{ id: 'legacy-mem-clean', content: 'Unrelated legacy memory that must survive.', category: 'general', createdAt: NOW - 4000, updatedAt: NOW - 3000 }],
      updatedAt: NOW - 3000,
    }
    const corrections = [
      { at: NOW - 100, sessionId: 'session-legacy-1', trigger: 'correction', evidence: `corrected mention of ${TOKEN}`, supersedes: ['old fragment'], removedLines: 1 },
      { at: NOW - 200, sessionId: 'session-legacy-2', trigger: 'correction', evidence: 'unrelated correction that survives', supersedes: ['other fragment'], removedLines: 1 },
    ]
    const consolidation = [{ at: NOW, ok: true, provider: 'p', model: 'm', reasoningEffort: 'high', outputTokens: 1, totalTokens: 2, elapsedMs: 3 }]
    const migratedV1 = [
      { id: 'm1', content: `migrated v1 memory with ${TOKEN}` },
      { id: 'm2', content: 'migrated v1 memory unrelated' },
    ]
    const backupProfile = {
      version: 1,
      sections: {
        technical: [`Backup profile point with ${TOKEN}`, 'Backup unrelated point stays.'],
      },
    }

    await writeFile(join(env.dir, 'profile.json'), JSON.stringify(profile, null, 2) + '\n')
    await writeFile(join(env.dir, 'global.json'), JSON.stringify(globalEntries, null, 2) + '\n')
    await writeFile(join(env.dir, 'corrections-log.json'), JSON.stringify(corrections, null, 2) + '\n')
    await writeFile(join(env.dir, 'consolidation-log.json'), JSON.stringify(consolidation, null, 2) + '\n')
    await writeFile(join(env.dir, 'memories.json.migrated-123.json'), JSON.stringify(migratedV1, null, 2) + '\n')
    await writeFile(join(env.dir, 'memory.db'), `SQLite format 3\u0000fake derived v2 index ${TOKEN}\u0000`)
    await mkdir(join(env.dir, 'sessions'), { recursive: true })
    await writeFile(join(env.dir, 'sessions', 'session-legacy-1.json'), JSON.stringify(sessionSecret, null, 2) + '\n')
    await writeFile(join(env.dir, 'sessions', 'session-legacy-2.json'), JSON.stringify(sessionClean, null, 2) + '\n')
    await mkdir(join(env.dir, 'transfer'), { recursive: true })
    await writeFile(join(env.dir, 'transfer', 'v2-bundle.json'), JSON.stringify({ kind: 'dsh-structured-memory-export', format: 1, sessions: [{ content: `export with ${TOKEN}` }], checksum: 'sha256:test' }))

    const backupDay = join(env.dir, 'memory-backup', '2026-12-14')
    await mkdir(backupDay, { recursive: true })
    await writeFile(join(backupDay, 'session-legacy-1.json'), JSON.stringify(sessionSecret, null, 2) + '\n')
    await writeFile(join(backupDay, 'session-legacy-2.json'), JSON.stringify(sessionClean, null, 2) + '\n')
    const backupImport = join(env.dir, 'memory-backup', 'import-1')
    await mkdir(backupImport, { recursive: true })
    await writeFile(join(backupImport, 'profile.json'), JSON.stringify(backupProfile, null, 2) + '\n')
    const manifestRaw = JSON.stringify({ createdAt: at, files: ['profile.json'] }, null, 2) + '\n'
    await writeFile(join(backupImport, 'manifest.json'), manifestRaw)
    await writeFile(join(env.dir, 'memory-backup', 'note-secret.txt'), `raw text file with ${TOKEN}\n`)
    await writeFile(join(env.dir, 'memory-backup', 'clean-note.txt'), 'unrelated raw backup note\n')

    const revBefore = await env.repo.currentRevision()
    assertEqual(revBefore, 3)

    const result = await purgeText(env.repo, { text: TOKEN, confirm: true, now: NOW + 1000, config: env.config })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.residue, [])
    assertEqual(result.currentValid, true)
    assertEqual(result.revision, 4)
    assertEqual(result.removed.details, 1)
    assertEqual(result.removed.keys, 1)

    // ---- legacyV2 summary -----------------------------------------------------
    const legacy = result.legacyV2
    assertEqual(legacy.skipped, false)
    assertEqual(legacy.reason, null)
    assertEqual(legacy.memoryDir, env.dir)
    assert(legacy.filesScanned >= 12, `scanned legacy files (${legacy.filesScanned})`)
    assert(legacy.filesRewritten >= 4, `rewrote profile/global/corrections/migrated (${legacy.filesRewritten})`)
    assert(legacy.entriesRemoved >= 6, `removed legacy entries (${legacy.entriesRemoved})`)
    assert(legacy.backupsRemoved >= 2, `removed sensitive backup copies (${legacy.backupsRemoved})`)
    assert(legacy.backupsRewritten >= 1, `rewrote profile backup (${legacy.backupsRewritten})`)
    assert(legacy.indexFilesRemoved >= 1, 'removed the derived v2 memory.db containing the text')
    assert(legacy.filesRemoved >= 1, 'removed the v2 export bundle')

    // ---- no residue anywhere under memoryDir (v3 root + legacy dir) ----------
    const hits = await rootContainsAny(env.dir, [TOKEN, d1.content, k1.statement, d1.id, k1.id])
    assertEqual(hits, [], `residue found: ${JSON.stringify(hits.slice(0, 5))}`)
    const allFiles = await listFilesRecursive(env.dir)
    assertEqual(allFiles.some((name) => name.includes('.purge-')), false, 'no leftover atomic-rewrite temp files')

    // ---- unrelated legacy entries / files survive ----------------------------
    const profileAfter = JSON.parse(await readFile(join(env.dir, 'profile.json'), 'utf8'))
    assertEqual(profileAfter.sections.technical, ['Unrelated technical point stays.'])
    assertEqual(profileAfter.sections.identity, ['Unrelated identity point stays.'])
    const globalAfter = JSON.parse(await readFile(join(env.dir, 'global.json'), 'utf8'))
    assertEqual(globalAfter.length, 1)
    assertEqual(globalAfter[0].id, 'g-clean')
    assertEqual(globalAfter[0].keyPoints, 'Unrelated global key point stays.')

    const sessionFiles = (await readdir(join(env.dir, 'sessions'))).sort()
    assertEqual(sessionFiles, ['session-legacy-2.json'], 'session whose only memory was erased is dropped; clean session survives')
    const cleanSession = JSON.parse(await readFile(join(env.dir, 'sessions', 'session-legacy-2.json'), 'utf8'))
    assertEqual(cleanSession.memories[0].content, 'Unrelated legacy memory that must survive.')
    assertEqual(cleanSession.title, 'Clean legacy session')

    const correctionsAfter = JSON.parse(await readFile(join(env.dir, 'corrections-log.json'), 'utf8'))
    assertEqual(correctionsAfter.length, 1)
    assertEqual(correctionsAfter[0].evidence, 'unrelated correction that survives')

    assertEqual(await readFile(join(env.dir, 'consolidation-log.json'), 'utf8'), JSON.stringify(consolidation, null, 2) + '\n', 'metadata-only audit log untouched')

    const migratedAfter = JSON.parse(await readFile(join(env.dir, 'memories.json.migrated-123.json'), 'utf8'))
    assertEqual(migratedAfter.length, 1)
    assertEqual(migratedAfter[0].id, 'm2')

    // backups: sensitive copies removed/rewritten, unrelated snapshots survive
    assertEqual((await readdir(backupDay)).sort(), ['session-legacy-2.json'], 'sensitive session backup removed; clean backup kept')
    const backupProfileAfter = JSON.parse(await readFile(join(backupImport, 'profile.json'), 'utf8'))
    assertEqual(backupProfileAfter.sections.technical, ['Backup unrelated point stays.'])
    assertEqual(await readFile(join(backupImport, 'manifest.json'), 'utf8'), manifestRaw, 'clean backup manifest untouched')
    assertEqual(existsSync(join(env.dir, 'memory-backup', 'note-secret.txt')), false)
    assertEqual(existsSync(join(env.dir, 'memory-backup', 'clean-note.txt')), true)

    // derived v2 index and exported v2 bundle are removed
    assertEqual(existsSync(join(env.dir, 'memory.db')), false)
    assertEqual(existsSync(join(env.dir, 'transfer', 'v2-bundle.json')), false)

    // ---- v3 side: clean, valid, suppression by explicit text hash -------------
    const current = await env.repo.readCurrent()
    const store = current.store
    assertEqual(validateStore(store, { config: env.config }).ok, true)
    assertEqual(store.details.map((detail) => detail.id).sort(), [d0.id, d2.id].sort())
    assertEqual(store.keys.map((key) => key.id).sort(), [k0.id, k2.id].sort())
    assertEqual(isSuppressed(store, TOKEN), true, 'explicit purge text is itself suppressed')
    assert(store.suppressions.some((entry) => entry.normalizedTextHash === hashNormalizedText(TOKEN)), 'suppression for the purged text hash')
    assertEqual(JSON.stringify(store).includes(TOKEN), false)
    // gen 2 & 3 contained the secret; gen 1 (clean) is kept; current is gen 4
    assertEqual(await env.repo.listRevisions(), [1, 4])
    assertEqual(result.generationsRemoved.sort(), [2, 3])

    // audit line carries counts only (including legacyV2 counts), never the text
    const audit = JSON.parse((await readFile(join(env.root, 'audit', 'purge.jsonl'), 'utf8')).trim().split('\n').pop())
    assertEqual(JSON.stringify(audit).includes(TOKEN), false)
    assertEqual(audit.legacyV2.filesRewritten, legacy.filesRewritten)
    assert(audit.hashes.includes(hashNormalizedText(TOKEN)))
  } finally {
    await env.dispose()
  }
})

test('purgeObject by objectId also scrubs the matching legacy v2 entries (migrated store + config.memoryDir)', async () => {
  const tmp = await makeTempDir('dsm-v3-legacy-')
  try {
    const memoryDir = join(tmp.dir, 'legacy')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    const TOKEN = 'LEGACY-ERASE-42b7'
    const secretPoint = `Legacy technical point ${TOKEN} must be erased.`

    const profile = {
      version: 1, updatedAt: NOW,
      sections: {
        identity: ['Unrelated identity point stays.'],
        technical: [secretPoint, 'Unrelated technical point stays.'],
      },
    }
    const globalEntries = [{ id: 'g1', sessionId: 's1', title: 'Clean session title', keyPoints: 'Clean key point that stays.', lastActivity: NOW - 1000, category: 'general' }]
    const session = {
      sessionId: 's1', title: 'Clean session title', summary: null,
      memories: [{ id: 'm1', content: 'Clean session memory that stays.', category: 'general', createdAt: NOW - 2000, updatedAt: NOW - 2000 }],
      updatedAt: NOW - 2000,
    }
    await mkdir(join(memoryDir, 'sessions'), { recursive: true })
    await writeFile(join(memoryDir, 'profile.json'), JSON.stringify(profile, null, 2) + '\n')
    await writeFile(join(memoryDir, 'global.json'), JSON.stringify(globalEntries, null, 2) + '\n')
    await writeFile(join(memoryDir, 'sessions', 's1.json'), JSON.stringify(session, null, 2) + '\n')
    // a memory-backup snapshot with the same profile point + an unrelated point
    const backupDir = join(memoryDir, 'memory-backup', 'import-1')
    await mkdir(backupDir, { recursive: true })
    await writeFile(join(backupDir, 'profile.json'), JSON.stringify({
      version: 1,
      sections: { technical: [secretPoint, 'Unrelated backup point stays.'] },
    }, null, 2) + '\n')

    const globalRawBefore = await readFile(join(memoryDir, 'global.json'), 'utf8')
    const sessionRawBefore = await readFile(join(memoryDir, 'sessions', 's1.json'), 'utf8')

    const migrated = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(migrated.ok, true)
    assertEqual(migrated.migrated, true)
    assertEqual(migrated.revision, 1)

    const repo = await openRepository({ root, config })
    try {
      const before = await repo.readCurrent()
      const secretKey = before.store.keys.find((key) => key.statement.includes(TOKEN))
      assert(secretKey !== undefined, 'migrated profile key exists')
      assertEqual(secretKey.legacyId, 'profile:technical:0')

      const result = await purgeObject(repo, { objectId: secretKey.id, confirm: true, now: NOW + 1000, config })
      assertEqual(result.ok, true, JSON.stringify(result))
      assertEqual(result.residue, [])
      assertEqual(result.revision, 2)
      assertEqual(result.removed.keys, 1)
      assertEqual(result.removed.details, 1, 'the profile operator-note root detail is removed too')
      assertEqual(result.legacyV2.skipped, false)
      assert(result.legacyV2.entriesRemoved >= 2, `profile point removed from profile.json + backup snapshot (${result.legacyV2.entriesRemoved})`)
      assert(result.legacyV2.filesRewritten >= 1, 'profile.json rewritten')
      assert(result.legacyV2.backupsRewritten >= 1, 'backup profile rewritten')

      // profile.json + backup profile scrubbed; unrelated points survive
      const profileAfter = JSON.parse(await readFile(join(memoryDir, 'profile.json'), 'utf8'))
      assertEqual(profileAfter.sections.technical, ['Unrelated technical point stays.'])
      assertEqual(profileAfter.sections.identity, ['Unrelated identity point stays.'])
      const backupAfter = JSON.parse(await readFile(join(backupDir, 'profile.json'), 'utf8'))
      assertEqual(backupAfter.sections.technical, ['Unrelated backup point stays.'])

      // files with no matching text are untouched
      assertEqual(await readFile(join(memoryDir, 'global.json'), 'utf8'), globalRawBefore)
      assertEqual(await readFile(join(memoryDir, 'sessions', 's1.json'), 'utf8'), sessionRawBefore)
      const hits = await rootContainsAny(memoryDir, [TOKEN, secretPoint, secretKey.id])
      assertEqual(hits, [], `residue found: ${JSON.stringify(hits.slice(0, 5))}`)

      // our own scrub refreshed the recorded v2 fingerprint: no false dirty-after-cutover
      const dirtyAfter = await checkV2Dirty({ memoryDir, root, now: NOW + 2000 })
      assertEqual(dirtyAfter.dirty, false, 'purge scrub must not look like an old v2 writer')
      assertEqual(dirtyAfter.migrated, true)
      assertEqual(dirtyAfter.recordedFingerprint, dirtyAfter.currentFingerprint)

      // v3 current: the secret profile key/detail gone; unrelated migrated objects stay active/valid
      const after = await repo.readCurrent()
      assertEqual(validateStore(after.store, { config }).ok, true)
      assertEqual(after.store.keys.length, 2, 'unrelated technical + identity profile keys survive')
      assert(after.store.keys.some((key) => key.statement.includes('Unrelated technical point')))
      assert(after.store.keys.some((key) => key.statement.includes('Unrelated identity point')))
      assertEqual(after.store.details.length, 4, '3 profile details + global + session detail -> one profile detail removed')
      assertEqual(JSON.stringify(after.store).includes(TOKEN), false)
    } finally {
      repo.close()
    }
  } finally {
    await tmp.dispose()
  }
})

// ===========================================================================
// maintenance scan
// ===========================================================================

test('maintenanceScan: reports reviewAfter-due and orphan ids read-only; never auto-deletes or auto-expires', async () => {
  const env = await makeRepo()
  try {
    const seed = await seedCore(env.repo)
    const past = '2020-01-01T00:00:00.000Z'
    const future = '2032-01-01T00:00:00.000Z'

    // add: reviewAfter due/future, an archived key, an unreferenced detail, and
    // then create orphans (a candidate key rooted in a tombstoned detail and a
    // candidate experience whose only key is archived).
    const dUnused = makeDetail({
      title: 'Unreferenced detail', content: 'A detail nothing derives from yet.',
      kind: 'observation', scope: { level: 'global' }, tags: [], trust: 'standard',
      evidenceGrade: 'primary', quote: 'nothing derives from yet',
      source: { sessionId: 'sess-U', seq: 1, actor: 'user', at: nowIso(NOW) },
    }, { revision: 2, now: NOW })
    const kDue = makeKey({
      title: 'Due key', statement: 'A detail nothing derives from yet', kind: 'fact',
      importance: 3, status: 'active', derivedFrom: [dUnused.id], reviewAfter: past,
      scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { revision: 2, now: NOW })
    const kFuture = makeKey({
      title: 'Future key', statement: 'User prefers concise structured replies', kind: 'fact',
      importance: 3, status: 'active', derivedFrom: [seed.dA.id], reviewAfter: future,
      scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { revision: 2, now: NOW })
    const kPastArchived = makeKey({
      title: 'Archived due key', statement: 'An archived key with a past review date', kind: 'fact',
      importance: 2, status: 'archived', derivedFrom: [seed.dB.id], reviewAfter: past,
      scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { revision: 2, now: NOW })
    // overdue by reviewAfter on an active experience: eA
    const eDue = makeExperience({
      title: 'Due experience', situation: 'When reviewing', insight: 'Review due insight',
      outcome: 'Review due outcome', limits: 'Review due limits',
      context: { scopeKey: 'global', family: 'review' }, derivedFrom: [seed.kA.id, seed.kB.id],
      status: 'active',
      scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { revision: 2, now: NOW })
    eDue.reviewAfter = past // makeExperience does not copy optional reviewAfter; set it explicitly

    await env.repo.commit((draft) => {
      draft.details.push(dUnused)
      draft.keys.push(kDue, kFuture, kPastArchived)
      draft.experiences.push(eDue)
    }, { baseRevision: 1, reason: 'seed:due', now: NOW })

    // forget detail dC -> tombstone dC + archive kC; then add orphans:
    // kOrphan derives from the tombstoned dC; eOrphan derives from the archived kC.
    const forgot = await forgetObject(env.repo, { objectId: seed.dC.id, now: NOW })
    assertEqual(forgot.ok, true)
    const kOrphan = makeKey({
      title: 'Orphan key', statement: 'A candidate key rooted only in a tombstoned detail', kind: 'fact',
      importance: 2, status: 'candidate', derivedFrom: [seed.dC.id],
      scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { revision: 4, now: NOW })
    const eOrphan = makeExperience({
      title: 'Orphan experience', situation: 's', insight: 'i', outcome: 'o', limits: 'l',
      context: { scopeKey: 'global', family: 'orphan' }, derivedFrom: [seed.kC.id],
      status: 'candidate', scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { revision: 4, now: NOW })
    await env.repo.commit((draft) => {
      draft.keys.push(kOrphan)
      draft.experiences.push(eOrphan)
    }, { baseRevision: 3, reason: 'seed:orphans', now: NOW })

    const before = await env.repo.readCurrent()
    const beforeJson = JSON.stringify(before.store)
    const revisionsBefore = await env.repo.listRevisions()
    const revBefore = before.revision

    const scan = await maintenanceScan(env.repo, { now: NOW + 10_000, config: env.config })
    assertEqual(scan.ok, true)
    assertEqual(scan.readOnly, true)
    assertEqual(scan.revision, revBefore)
    assertEqual(scan.expiredCandidateIds.sort(), [kDue.id, eDue.id].sort(), 'only non-terminal records with reviewAfter <= now are due')
    assertEqual(scan.expiredCandidates.length, 2)
    assertEqual(scan.expiredCandidateIds.includes(kFuture.id), false, 'future reviewAfter not due')
    assertEqual(scan.expiredCandidateIds.includes(kPastArchived.id), false, 'terminal archived record not a candidate')
    assert(scan.expiredCandidates.every((item) => item.overdueMs > 0 && typeof item.layer === 'string'))
    assertEqual(scan.expiredCandidates.find((item) => item.id === kDue.id).layer, 'key')

    assertEqual(scan.orphanIds.sort(), [kOrphan.id, eOrphan.id].sort(), 'tombstoned-root key + archived-dependency experience are orphans')
    assertEqual(scan.orphans.find((item) => item.id === kOrphan.id).reason, 'all-roots-tombstoned')
    assertEqual(scan.orphans.find((item) => item.id === eOrphan.id).reason, 'all-dependencies-inactive')
    assertEqual(scan.orphanIds.includes(seed.kA.id), false, 'healthy active key is not an orphan')
    assertEqual(scan.orphanIds.includes(eDue.id), false, 'healthy active experience is not an orphan')

    assertEqual(scan.unreferencedDetailIds.includes(dUnused.id), false, 'dUnused is referenced by kDue')
    assertEqual(scan.tombstonedDetailIds, [seed.dC.id])
    assert(scan.contestedIds.length === 0)
    assertEqual(scan.counts.details, before.store.details.length)
    assertEqual(scan.counts.keys, before.store.keys.length)
    assertEqual(scan.budget.exceeded, false)
    assertEqual(scan.reviewRecommended, true)

    // low budget config is reported, not enforced by deleting anything
    const tight = await maintenanceScan(env.repo, { now: NOW + 10_000, config: { ...env.config, validation: { ...env.config.validation, maxActiveTotal: 1, maxActivePerLayer: 1 } } })
    assertEqual(tight.budget.exceeded, true)
    assert(tight.budget.activeTotal > 1)

    // read-only: no new revision, no store mutation, no auto-expiry / auto-delete
    const after = await env.repo.readCurrent()
    assertEqual(after.revision, revBefore, 'maintenanceScan creates no revision')
    assertEqual(JSON.stringify(after.store), beforeJson, 'maintenanceScan mutates nothing')
    assertEqual(await env.repo.listRevisions(), revisionsBefore, 'no new generation')
    assertEqual(getRecord(after.store, 'key', kDue.id).status, 'active', 'due record is NOT auto-expired')
    assertEqual(getRecord(after.store, 'experience', eDue.id).status, 'active', 'due experience is NOT auto-expired')
    assert(getRecord(after.store, 'key', kOrphan.id) !== null, 'orphan still exists (never auto-deleted)')
    assert(getRecord(after.store, 'experience', eOrphan.id) !== null, 'orphan experience still exists')
    assertEqual(getRecord(after.store, 'key', seed.kC.id).status, 'archived')

    // a second scan returns the same result (deterministic)
    const scan2 = await maintenanceScan(env.repo, { now: NOW + 10_000, config: env.config })
    assertEqual(scan2.expiredCandidateIds, scan.expiredCandidateIds)
    assertEqual(scan2.orphanIds, scan.orphanIds)
  } finally {
    await env.dispose()
  }
})
