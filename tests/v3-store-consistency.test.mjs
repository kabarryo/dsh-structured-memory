/**
 * v3 store consistency regressions (audit F1/F2):
 *  - same-process concurrent commits must not join each other's SQLite
 *    transaction (no silent lost updates, no double token consumption);
 *  - commit critical section is synchronous under an in-process write lock;
 *  - heal reads the current pointer under the same write lock as commits and
 *    never removes a live writer's staging directory.
 */

import { test, assert, assertEqual } from './lib/harness.mjs'
import { mkdtemp, rm, readdir, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { normalizeConfig } from '../src/config.js'
import { openRepository, StaleRevisionError } from '../src/store/repository.js'
import { makeDetail } from '../src/schema/layers.js'
import {
  generationsDirOf, generationDirOf, writeStagingGeneration, listGenerationRevisions,
  cleanupOrphans,
} from '../src/store/generations.js'

async function tempRepo(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-consistency-'))
  const config = normalizeConfig({ memoryDir: dir, ...extra })
  const repo = await openRepository({ config, now: () => Date.now() })
  return {
    dir, config, repo,
    dispose: async () => { try { repo.close() } catch { /* */ } await rm(dir, { recursive: true, force: true }) },
  }
}

function detailOf(sessionId, idx, text) {
  const content = text ?? `用户要求记录第 ${idx} 项：端口固定为 ${3000 + idx}`
  return makeDetail({
    title: `记录 ${idx}`,
    content,
    kind: 'decision',
    source: { actor: 'user', sessionId, seq: idx, at: new Date().toISOString() },
    quote: content,
    evidenceGrade: 'primary',
    scope: { level: 'global' },
    tags: ['test'],
  }, { generatedBy: { kind: 'agent', sessionId, dreamId: null } })
}

async function appendDetail(repo, text) {
  return repo.commit((draft) => {
    draft.details.push(detailOf('s1', draft.details.length + 1, text))
  }, { reason: 'test-append' })
}

function captureToken(repo, sessionId, text) {
  return repo.issueCaptureRequest({ sessionId, messageText: text, messageSeq: 1, turn: 1 })
}

function tokenDetail(sessionId, idx, text) {
  return detailOf(sessionId, idx, text)
}

test('v3 consistency: same-process concurrent token-gated commits lose no updates and consume each token once', async () => {
  const { repo, dispose } = await tempRepo()
  try {
    const t1 = captureToken(repo, 's1', '记住：第一个端口固定为 3001')
    const t2 = captureToken(repo, 's1', '记住：第二个端口固定为 3002')
    const [r1, r2] = await Promise.all([
      repo.commit((draft) => { draft.details.push(tokenDetail('s1', 1, '第一个端口固定为 3001')) }, {
        reason: 'remember', token: { id: t1.id, sessionId: 's1', quote: '第一个端口固定为 3001' },
      }),
      repo.commit((draft) => { draft.details.push(tokenDetail('s1', 2, '第二个端口固定为 3002')) }, {
        reason: 'remember', token: { id: t2.id, sessionId: 's1', quote: '第二个端口固定为 3002' },
      }),
    ])
    assertEqual(r1.changed, true)
    assertEqual(r2.changed, true)
    assert(r1.revision !== r2.revision, 'two concurrent commits must get distinct revisions')
    assertEqual([r1.revision, r2.revision].sort((a, b) => a - b), [1, 2])

    const current = await repo.readCurrent()
    assertEqual(current.revision, 2)
    assertEqual(current.store.details.length, 2, 'both records must survive in the current generation')
    const contents = new Set(current.store.details.map((item) => item.content))
    assert(contents.has('第一个端口固定为 3001'), 'first record lost')
    assert(contents.has('第二个端口固定为 3002'), 'second record lost')

    const row1 = repo.getCaptureRequest(t1.id)
    const row2 = repo.getCaptureRequest(t2.id)
    assert(row1.usedAt > 0 && row2.usedAt > 0, 'both tokens consumed')
    assertEqual([row1.usedRevision, row2.usedRevision].sort((a, b) => a - b), [1, 2], 'token usedRevision must match committed revisions')
    const generations = (await readdir(generationsDirOf(repo.root))).filter((name) => /^\d{6}$/.test(name)).sort()
    assertEqual(generations, ['000001', '000002'])
    assert(!(await readdir(generationsDirOf(repo.root))).some((name) => name.startsWith('.staging-')), 'no staging leftovers')
  } finally { await dispose() }
})

test('v3 consistency: concurrent commits sharing a baseRevision give one winner and one stale loser (loser token unused)', async () => {
  const { repo, dispose } = await tempRepo()
  try {
    const t1 = captureToken(repo, 's1', '记住：端口为 3101')
    const t2 = captureToken(repo, 's1', '记住：端口为 3102')
    const results = await Promise.allSettled([
      repo.commit((draft) => { draft.details.push(tokenDetail('s1', 1, '端口为 3101')) }, {
        baseRevision: 0, reason: 'remember', token: { id: t1.id, sessionId: 's1', quote: '端口为 3101' },
      }),
      repo.commit((draft) => { draft.details.push(tokenDetail('s1', 2, '端口为 3102')) }, {
        baseRevision: 0, reason: 'remember', token: { id: t2.id, sessionId: 's1', quote: '端口为 3102' },
      }),
    ])
    const fulfilled = results.filter((item) => item.status === 'fulfilled')
    const rejected = results.filter((item) => item.status === 'rejected')
    assertEqual(fulfilled.length, 1, 'exactly one concurrent baseRevision-0 commit may win')
    assertEqual(rejected.length, 1, 'the other must fail stale')
    assert(rejected[0].reason instanceof StaleRevisionError, `expected StaleRevisionError, got ${rejected[0].reason?.code}`)

    const current = await repo.readCurrent()
    assertEqual(current.revision, 1)
    assertEqual(current.store.details.length, 1, 'only the winner record is in current')
    const rows = [repo.getCaptureRequest(t1.id), repo.getCaptureRequest(t2.id)]
    assertEqual(rows.filter((row) => row.usedAt !== null && row.usedAt !== undefined).length, 1, 'only the winner token is consumed')
    const used = rows.find((row) => row.usedAt !== null && row.usedAt !== undefined)
    assertEqual(used.usedRevision, 1)
    // No leftover staging dir or second generation.
    const entries = await readdir(generationsDirOf(repo.root))
    assertEqual(entries.filter((name) => /^\d{6}$/.test(name)), ['000001'])
    assert(!entries.some((name) => name.startsWith('.staging-')), 'loser staging must be cleaned')
  } finally { await dispose() }
})

test('v3 consistency: a live writer staging directory survives heal; a dead writer staging directory is removed', async () => {
  const { repo, dispose } = await tempRepo()
  try {
    // Staging created by this live process (same pid / same process as the heal).
    const { stagingDir } = await writeStagingGeneration(repo.root, 2, {
      details: [detailOf('s1', 1, 'live staging')], keys: [], experiences: [], capabilities: [], suppressions: [],
    }, { reason: 'live-writer', parent: 1 })
    const result = await repo.healOrphans()
    const afterLive = await readdir(generationsDirOf(repo.root))
    assert(afterLive.includes(stagingDir.split('/').pop()), 'heal must not delete a live writer staging dir')
    assert(result.removedStaging === 0, `expected 0 removed staging dirs, got ${result.removedStaging}`)

    // A staging dir named for a definitely-dead PID is an orphan and should be removed.
    const deadPid = spawnSync(process.execPath, ['-e', '']).pid
    assert(Number.isInteger(deadPid) && deadPid > 0, 'failed to obtain a dead pid')
    const deadDir = join(generationsDirOf(repo.root), `.staging-000003-${deadPid}-dead-test`)
    await mkdir(deadDir, { recursive: true })
    await writeFile(join(deadDir, 'notes.txt'), 'crashed writer')
    const result2 = await repo.healOrphans()
    const afterDead = await readdir(generationsDirOf(repo.root))
    assert(!afterDead.includes(deadDir.split('/').pop()), 'dead writer staging dir should be removed')
    assert(result2.removedStaging === 1, `expected 1 removed staging dir, got ${result2.removedStaging}`)
    // cleanup live staging before leaving
    await rm(stagingDir, { recursive: true, force: true })
  } finally { await dispose() }
})

test('v3 consistency: heal racing with a writer never deletes live staging, quarantines a current generation, or corrupts reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-heal-race-'))
  try {
    const config = normalizeConfig({ memoryDir: dir })
    const writer = await openRepository({ config, heal: false })
    const healer = await openRepository({ config, heal: false })
    try {
      const total = 20
      const writeAll = (async () => {
        for (let i = 0; i < total; i++) await appendDetail(writer, `race-${i}`)
      })()
      const healAll = (async () => {
        for (let i = 0; i < total; i++) {
          await healer.healOrphans()
          await new Promise((resolve) => setTimeout(resolve, i % 3))
        }
      })()
      await Promise.all([writeAll, healAll])

      const current = await writer.readCurrent()
      assertEqual(current.revision, total)
      assertEqual(current.store.details.length, total)
      assertEqual((await healer.readCurrent()).revision, total)
      const entries = await readdir(generationsDirOf(writer.root))
      assert(!entries.some((name) => name.startsWith('.staging-')), 'no staging leftovers after race')
      const revisions = await writer.listRevisions()
      assert(revisions.includes(total), 'current generation present')
    } finally {
      try { writer.close() } catch { /* */ }
      try { healer.close() } catch { /* */ }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('v3 consistency: readCurrent retries when retention prunes the generation it raced to read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-read-race-'))
  try {
    const config = normalizeConfig({ memoryDir: dir, retainGenerations: 1 })
    const writer = await openRepository({ config, heal: false })
    const reader = await openRepository({ config, heal: false })
    try {
      const total = 20
      const errors = []
      let done = false
      const writeAll = (async () => {
        try {
          for (let i = 0; i < total; i++) await appendDetail(writer, `read-race-${i}`)
        } finally {
          done = true
        }
      })()
      const readAll = (async () => {
        let iterations = 0
        while (!done && iterations < 2000) {
          iterations += 1
          try {
            const cur = await reader.readCurrent()
            assert(Number.isInteger(cur.revision), 'revision must be an integer')
          } catch (error) {
            errors.push(error)
          }
          await new Promise((resolve) => setTimeout(resolve, 0))
        }
      })()
      await Promise.all([writeAll, readAll])
      assertEqual(errors.length, 0, `readCurrent must not report transient retention races as corruption: ${errors[0]?.code ?? ''} ${errors[0]?.message ?? ''}`)
      assertEqual((await reader.readCurrent()).revision, total)
    } finally {
      try { writer.close() } catch { /* */ }
      try { reader.close() } catch { /* */ }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})
