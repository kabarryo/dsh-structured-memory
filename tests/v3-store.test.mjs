/**
 * v3 store tests: generation commit protocol, CAS, L1 immutability, one-time
 * tokens, crash windows, rollback, retention, backup/restore, cross-process
 * serialization and checksum integrity.
 */

import { test, assert, assertEqual } from './lib/harness.mjs'
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { normalizeConfig } from '../src/config.js'
import { openRepository, StaleRevisionError, ValidationError, RepositoryError } from '../src/store/repository.js'
import { Coordination, CoordinationError } from '../src/store/coordination.js'
import { makeDetail, makeKey } from '../src/schema/layers.js'
import {
  generationsDirOf, generationDirOf, readGeneration, writeStagingGeneration,
  publishGeneration, quarantineDirOf, listGenerationRevisions, checksumFiles,
} from '../src/store/generations.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const rootPath = resolve(here, '..')

async function tempRepo(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-store-'))
  const config = normalizeConfig({ memoryDir: dir, ...extra })
  const repo = await openRepository({ config, now: () => Date.now() })
  return { dir, config, repo, dispose: async () => { try { repo.close() } catch { /* */ } await rm(dir, { recursive: true, force: true }) } }
}

function detailOf(sessionId, idx, text = null) {
  const content = text ?? `用户要求记录第 ${idx} 项：端口固定为 ${3000 + idx}，来源 session ${sessionId}`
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

async function appendDetail(repo, text, opts = {}) {
  return repo.commit((draft, ctx) => {
    draft.details.push(detailOf(opts.sessionId ?? 's1', draft.details.length + 1, text))
  }, { reason: opts.reason ?? 'test-append', ...(opts.extra ?? {}) })
}

test('v3 store: commit publishes an immutable generation with manifest checksums', async () => {
  const { dir, config, repo, dispose } = await tempRepo()
  try {
    assertEqual(await repo.currentRevision(), 0)
    const r1 = await appendDetail(repo, '第一条：端口固定为 3080')
    assertEqual(r1.revision, 1)
    assertEqual(r1.changed, true)
    const dir1 = generationDirOf(config.root, 1)
    const manifest = JSON.parse(await readFile(join(dir1, 'manifest.json'), 'utf8'))
    assertEqual(manifest.revision, 1)
    assertEqual(manifest.parent, 0)
    assertEqual(manifest.schemaVersion, 3)
    assertEqual(manifest.counts.details, 1)
    assert(manifest.checksums['details.jsonl'].length === 64)
    const raw = await readFile(join(dir1, 'details.jsonl'), 'utf8')
    assert(raw.trim().split('\n').length === 1)
    const loaded = await readGeneration(config.root, 1)
    assertEqual(loaded.store.details.length, 1)
    assertEqual(loaded.store.details[0].content, '第一条：端口固定为 3080')
    // a new generation never mutates the previous one
    const r2 = await appendDetail(repo, '第二条：日志目录为 /tmp/dsm')
    assertEqual(r2.revision, 2)
    const again = await readGeneration(config.root, 1)
    assertEqual(again.store.details.length, 1)
    assertEqual(again.manifest.revision, 1)
    const cur = await repo.readCurrent()
    assertEqual(cur.revision, 2)
    assertEqual(cur.store.details.length, 2)
    const manifests = await readdir(generationsDirOf(config.root))
    assert(manifests.includes('000001') && manifests.includes('000002'))
  } finally { await dispose() }
})

test('v3 store: stale baseRevision is refused and leaves the current store untouched', async () => {
  const { repo, dispose } = await tempRepo()
  try {
    await appendDetail(repo, '基线')
    let error = null
    try {
      await repo.commit(() => {}, { baseRevision: 0, reason: 'stale' })
    } catch (caught) { error = caught }
    assert(error instanceof StaleRevisionError, 'expected StaleRevisionError')
    assertEqual(error.code, 'stale-revision')
    assertEqual(error.baseRevision, 0)
    assertEqual(error.currentRevision, 1)
    assertEqual(await repo.currentRevision(), 1)
    // a matching baseRevision still works
    const r = await appendDetail(repo, '新内容')
    assertEqual(r.revision, 2)
  } finally { await dispose() }
})

test('v3 store: L1 is append-only; only recorded->corrected is editable', async () => {
  const { repo, dispose } = await tempRepo()
  try {
    const r1 = await appendDetail(repo, '旧结论：端口为 8080')
    const detail = r1.store.details[0]
    // mutating content is refused
    let error = null
    try {
      await repo.commit((draft) => { draft.details[0].content = '被篡改' }, { reason: 'tamper' })
    } catch (caught) { error = caught }
    assert(error instanceof RepositoryError, 'expected RepositoryError')
    assertEqual(error.code, 'l1-immutable')
    // deleting is refused
    error = null
    try {
      await repo.commit((draft) => { draft.details = [] }, { reason: 'delete' })
    } catch (caught) { error = caught }
    assertEqual(error?.code, 'l1-immutable')
    // appending a correction + marking the old one corrected is allowed
    const r2 = await repo.commit((draft, ctx) => {
      const old = draft.details[0]
      old.status = 'corrected'
      draft.details.push(makeDetail({
        title: '纠正端口',
        content: '纠正：端口改为 3080',
        kind: 'correction',
        source: { actor: 'user', sessionId: 's1', seq: 2, at: new Date().toISOString() },
        quote: '纠正：端口改为 3080',
        evidenceGrade: 'primary',
        scope: { level: 'global' },
        tags: [],
        corrects: [old.id],
      }, { revision: 2, now: ctx.now, generatedBy: { kind: 'agent', sessionId: 's1', dreamId: null } }))
    }, { reason: 'correction' })
    assertEqual(r2.store.details.length, 2)
    assertEqual(r2.store.details[0].status, 'corrected')
    assertEqual(r2.store.details[1].corrects[0], detail.id)
  } finally { await dispose() }
})

test('v3 store: invalid store is rejected before publishing; current stays intact', async () => {
  const { config, repo, dispose } = await tempRepo()
  try {
    const r1 = await appendDetail(repo, 'checkpoint 来源')
    const detail = r1.store.details[0]
    // checkpoint-only active L2 is an invariant violation
    let error = null
    try {
      await repo.commit((draft, ctx) => {
        draft.details[0] = makeDetail({
          title: '摘要', content: '摘要内容', kind: 'observation',
          source: { actor: 'agent', sessionId: 's1', compactionId: 'c1', summarySeq: 3, shadowedSeqs: [1], summaryModel: 'm', verbatim: false },
          evidenceGrade: 'checkpoint', scope: { level: 'global' }, tags: [],
        }, { revision: 1, now: ctx.now, id: detail.id, generatedBy: { kind: 'agent', sessionId: 's1', dreamId: null } })
        draft.keys.push(makeKey({ title: 'K', statement: '端口为 8080', kind: 'fact', importance: 3, status: 'active', scope: { level: 'global' }, tags: [], derivedFrom: [detail.id] }, { revision: 2, now: ctx.now }))
      }, { reason: 'bad', allowDetailMutation: true })
    } catch (caught) { error = caught }
    assert(error instanceof ValidationError, 'expected ValidationError')
    assert(error.errors.some((item) => item.code === 'checkpoint-only-active'), 'expected checkpoint-only-active')
    assertEqual(await repo.currentRevision(), 1)
    // no staging dirs left behind and no generation 2
    const entries = await readdir(generationsDirOf(config.root))
    assert(!entries.some((name) => name.startsWith('.staging-')), 'no staging leftovers')
    assertEqual(entries.filter((name) => /^\d{6}$/.test(name)).length, 1)
  } finally { await dispose() }
})

test('v3 store: capture token is one-time, session-bound and quote-verified', async () => {
  const { repo, dispose } = await tempRepo()
  try {
    const token = repo.issueCaptureRequest({ sessionId: 's1', messageText: '用户要求：端口固定为 3080，以后都这样', messageSeq: 7, turn: 2 })
    assert(token.id.startsWith('cr_'))
    // wrong session is rejected before staging
    let error = null
    try {
      await repo.commit((draft) => { draft.details.push(detailOf('s1', 1)) }, {
        reason: 'remember', token: { id: token.id, sessionId: 's2', quote: '端口固定为 3080' },
      })
    } catch (caught) { error = caught }
    assertEqual(error?.code, 'not-user-request')
    assertEqual(await repo.currentRevision(), 0)
    // wrong quote is rejected
    error = null
    try {
      await repo.commit((draft) => { draft.details.push(detailOf('s1', 1)) }, {
        reason: 'remember', token: { id: token.id, sessionId: 's1', quote: '完全无关的话' },
      })
    } catch (caught) { error = caught }
    assertEqual(error?.code, 'not-user-request')
    // the token is still unused (previous failures did not consume it)
    assertEqual(repo.getCaptureRequest(token.id).usedAt, null)
    // a sentence/clause quote of the original message is accepted and consumed atomically
    const r1 = await repo.commit((draft) => { draft.details.push(detailOf('s1', 1, '端口固定为 3080')) }, {
      reason: 'remember', token: { id: token.id, sessionId: 's1', quote: '端口固定为 3080', messageSeq: 7 },
    })
    assertEqual(r1.revision, 1)
    assertEqual(repo.getCaptureRequest(token.id).usedAt > 0, true)
    // replay is rejected
    error = null
    try {
      await repo.commit((draft) => { draft.details.push(detailOf('s1', 2)) }, {
        reason: 'replay', token: { id: token.id, sessionId: 's1', quote: '端口固定为 3080' },
      })
    } catch (caught) { error = caught }
    assertEqual(error?.code, 'not-user-request')
    assertEqual(await repo.currentRevision(), 1)
    // expired token rejected
    const short = repo.issueCaptureRequest({ sessionId: 's3', messageText: '短时消息', ttlMs: 1 })
    await new Promise((resolve) => setTimeout(resolve, 10))
    error = null
    try {
      await repo.commit((draft) => { draft.details.push(detailOf('s3', 3)) }, {
        reason: 'remember', token: { id: short.id, sessionId: 's3', quote: '短时消息' },
      })
    } catch (caught) { error = caught }
    assertEqual(error?.code, 'not-user-request')
    // seq binding works even without a quote
    const seqToken = repo.issueCaptureRequest({ sessionId: 's4', messageText: '记住：用 pnpm', messageSeq: 11 })
    const r2 = await repo.commit((draft) => { draft.details.push(detailOf('s4', 4, '用 pnpm')) }, {
      reason: 'remember', token: { id: seqToken.id, sessionId: 's4', messageSeq: 11 },
    })
    assertEqual(r2.revision, 2)
  } finally { await dispose() }
})

test('v3 store: a failed commit (stale or invalid) does not consume the token', async () => {
  const { repo, dispose } = await tempRepo()
  try {
    await appendDetail(repo, '基线')
    const token = repo.issueCaptureRequest({ sessionId: 's1', messageText: '用户说：记住端口 3080' })
    // stale base: token stays unused
    let error = null
    try {
      await repo.commit((draft) => { draft.details.push(detailOf('s1', 2)) }, {
        baseRevision: 0, reason: 'remember', token: { id: token.id, sessionId: 's1', quote: '记住端口 3080' },
      })
    } catch (caught) { error = caught }
    assertEqual(error?.code, 'stale-revision')
    assertEqual(repo.getCaptureRequest(token.id).usedAt, null)
    // invalid mutation: token stays unused
    error = null
    try {
      await repo.commit((draft) => { draft.details[0].content = '篡改' }, {
        reason: 'remember', token: { id: token.id, sessionId: 's1', quote: '记住端口 3080' },
      })
    } catch (caught) { error = caught }
    assertEqual(error?.code, 'l1-immutable')
    assertEqual(repo.getCaptureRequest(token.id).usedAt, null)
    // and the same token still works afterwards
    const ok = await repo.commit((draft) => { draft.details.push(detailOf('s1', 2)) }, {
      reason: 'remember', token: { id: token.id, sessionId: 's1', quote: '记住端口 3080' },
    })
    assertEqual(ok.revision, 2)
  } finally { await dispose() }
})

test('v3 store: crash after publish but before COMMIT leaves an orphan that is quarantined, never read', async () => {
  const { config, repo, dispose } = await tempRepo()
  try {
    await appendDetail(repo, '已提交的基线')
    // simulate the pre-COMMIT crash window: stage + publish generation 2, no DB pointer update
    const { stagingDir } = await writeStagingGeneration(config.root, 2, { details: [detailOf('x', 9)], keys: [], experiences: [], capabilities: [], suppressions: [] }, { reason: 'crashed', parent: 1 })
    await publishGeneration(config.root, stagingDir, 2)
    assert((await listGenerationRevisions(config.root)).includes(2))
    // a reader still sees revision 1 (pointer did not move)
    assertEqual((await repo.readCurrent()).revision, 1)
    // reopening heals: generation 2 is quarantined, current still 1
    repo.close()
    const repo2 = await openRepository({ config })
    assertEqual((await repo2.readCurrent()).revision, 1)
    assert(!(await listGenerationRevisions(config.root)).includes(2), 'orphan must not remain in generations/')
    const quarantined = await readdir(quarantineDirOf(config.root))
    assert(quarantined.some((name) => name.startsWith('000002')), 'orphan should be moved to quarantine')
    // retry now publishes revision 2 cleanly
    const retry = await repo2.commit((draft) => { draft.details.push(detailOf('x', 9)) }, { reason: 'retry' })
    assertEqual(retry.revision, 2)
    repo2.close()
  } finally { await dispose() }
})

test('v3 store: rollback creates a new revision; old proposals become stale and numbers do not collide', async () => {
  const { repo, dispose } = await tempRepo()
  try {
    await appendDetail(repo, 'r1')
    await appendDetail(repo, 'r2')
    await appendDetail(repo, 'r3')
    const current = await repo.readCurrent()
    // simulate an old pending proposal based on revision 2
    const staleBase = 2
    const rolled = await repo.rollback(2, { reason: 'test rollback' })
    assertEqual(rolled.revision, 4)
    assertEqual(rolled.manifest.revertedTo, 2)
    assertEqual(rolled.store.details.length, 2)
    // old generation 3 is still on disk and unchanged
    assertEqual((await readGeneration(repo.root, 3)).revision, 3)
    assertEqual((await readGeneration(repo.root, 4)).manifest.revertedTo, 2)
    // the stale proposal is refused
    let error = null
    try {
      await repo.commit(() => {}, { baseRevision: staleBase })
    } catch (caught) { error = caught }
    assertEqual(error?.code, 'stale-revision')
    // a new write gets revision 5, never reusing 4 or 3
    const next = await appendDetail(repo, 'r4')
    assertEqual(next.revision, 5)
    const revs = await listGenerationRevisions(repo.root)
    assertEqual(revs.slice(-3), [3, 4, 5])
  } finally { await dispose() }
})

test('v3 store: retention prunes old generations but never the current one', async () => {
  const { config, repo, dispose } = await tempRepo({ retainGenerations: 2 })
  try {
    for (let i = 0; i < 5; i++) await appendDetail(repo, `r${i + 1}`)
    const revs = await listGenerationRevisions(config.root)
    assertEqual(revs, [4, 5])
    assertEqual((await repo.readCurrent()).revision, 5)
    assertEqual((await readGeneration(config.root, 5)).store.details.length, 5)
  } finally { await dispose() }
})

test('v3 store: backup captures db + generations consistently and restore rewinds', async () => {
  const { config, repo, dispose } = await tempRepo()
  try {
    await appendDetail(repo, 'backup r1')
    await appendDetail(repo, 'backup r2')
    const backup = await repo.backup({ label: 'unit' })
    const bmeta = JSON.parse(await readFile(join(backup.dir, 'backup.json'), 'utf8'))
    assertEqual(bmeta.revision, 2)
    assert((await readdir(backup.dir)).includes('coordination.db'))
    // more writes after the backup
    await appendDetail(repo, 'after backup r3')
    await appendDetail(repo, 'after backup r4')
    assertEqual((await repo.readCurrent()).revision, 4)
    // restore to a temp root via repository.restoreBackup (stops using the old connection)
    const restoredDir = join(config.memoryDir, 'restored')
    const restoredConfig = normalizeConfig({ memoryDir: config.memoryDir, v3Root: restoredDir })
    const restored = await openRepository({ config: restoredConfig })
    const restoredCurrent = await restored.restoreBackup(backup.dir)
    assertEqual(restoredCurrent.revision, 2)
    assertEqual(restoredCurrent.store.details.length, 2)
    assertEqual(restoredCurrent.store.details[1].content, 'backup r2')
    const listed = await restored.listBackups()
    assertEqual(listed.length, 0)
    restored.close()
  } finally { await dispose() }
})

test('v3 store: checksum corruption in the current generation is reported, not silently served', async () => {
  const { config, repo, dispose } = await tempRepo()
  try {
    await appendDetail(repo, '原始内容')
    const file = join(generationDirOf(config.root, 1), 'details.jsonl')
    const content = await readFile(file, 'utf8')
    await writeFile(file, content.replace('原始内容', '被改内容'))
    let error = null
    try { await repo.readCurrent() } catch (caught) { error = caught }
    assert(error !== null, 'expected an error')
    assertEqual(error?.code, 'corrupt-current-generation')
  } finally { await dispose() }
})

test('v3 store: node:sqlite failure surfaces as coordinator-unavailable (no silent fallback)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-nosqlite-'))
  try {
    class BrokenDb { constructor() { throw new Error('simulated missing sqlite') } }
    const coord = new Coordination(join(dir, 'coordination.db'), { DatabaseSyncImpl: BrokenDb })
    let error = null
    try { coord.open() } catch (caught) { error = caught }
    assert(error instanceof CoordinationError, 'expected CoordinationError')
    assertEqual(error.code, 'coordinator-unavailable')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('v3 store: two child processes committing concurrently lose no updates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-concurrent-'))
  const root = join(dir, 'v3')
  try {
    const repoMod = `file://${rootPath}/src/store/repository.js`
    const layersMod = `file://${rootPath}/src/schema/layers.js`
    const childCode = [
      `import { openRepository, StaleRevisionError } from ${JSON.stringify(repoMod)}`,
      `import { makeDetail } from ${JSON.stringify(layersMod)}`,
      `const root = ${JSON.stringify(root)}`,
      `const tag = process.argv[1]`,
      `const repo = await openRepository({ config: { v3Root: root }, heal: false })`,
      `let done = 0, attempts = 0`,
      `while (done < 5 && attempts < 40) {`,
      `  attempts++`,
      `  try {`,
      `    const cur = await repo.readCurrent()`,
      `    await repo.commit((draft, ctx) => {`,
      `      const text = tag + '-' + done + '-端口-' + (3000 + done)`,
      `      draft.details.push(makeDetail({ title: 'c-' + tag + '-' + done, content: text, kind: 'decision', source: { actor: 'user', sessionId: 'child-' + tag, seq: done, at: new Date().toISOString() }, quote: text, evidenceGrade: 'primary', scope: { level: 'global' }, tags: [tag] }, { revision: cur.revision + 1, now: ctx.now, generatedBy: { kind: 'agent', sessionId: 'child-' + tag, dreamId: null } }))`,
      `    }, { baseRevision: cur.revision, reason: 'concurrent-' + tag })`,
      `    done++`,
      `  } catch (error) {`,
      `    if (error?.code !== 'stale-revision') throw error`,
      `    await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 20)))`,
      `  }`,
      `}`,
      `repo.close()`,
      `if (done !== 5) { console.error('child did not finish', tag, done, attempts); process.exit(1) }`,
      `process.stdout.write('ok:' + tag + ':' + done)`,
    ].join('\n')

    const runChild = (tag) => new Promise((resolvePromise, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, tag], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code === 0) resolvePromise(stdout)
        else reject(new Error(`child ${tag} exited ${code}: ${stderr.slice(0, 800)}`))
      })
    })

    const results = await Promise.all([runChild('a'), runChild('b')])
    assert(results.every((r) => r.startsWith('ok:')), 'both children finished')
    const repo = await openRepository({ config: { v3Root: root }, heal: false })
    const cur = await repo.readCurrent()
    assertEqual(cur.store.details.length, 10)
    assertEqual(cur.revision, 10)
    const tags = new Set(cur.store.details.map((d) => d.tags[0]))
    assert(tags.has('a') && tags.has('b'))
    repo.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
