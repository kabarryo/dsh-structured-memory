/**
 * v3 backup/restore regressions (audit F3/A3):
 *  - backups are uniquely named, assembled in a private temp dir, fully
 *    validated, and published with an atomic rename;
 *  - a backup taken while another process commits (and prunes history) is
 *    consistent: DB snapshot pointer == backup.json == copied current
 *    generation, and every copied generation verifies;
 *  - invalid candidates (missing backup.json, missing generation, corrupt
 *    checksum, DB/backup.json mismatch) are rejected before the live root is
 *    touched and leave the repository usable;
 *  - restore on a live root rewinds content, keeps backups/sibling dirs, and
 *    leaves the repository usable; restore into a brand-new root works;
 *  - startup auto-backup failures are surfaced through runtime.health and
 *    runtime.doctor(), and backupsOnStartup only becomes true on success.
 */

import { test, assert, assertEqual } from './lib/harness.mjs'
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir, stat, utimes } from 'node:fs/promises'
import { existsSync, cpSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { normalizeConfig } from '../src/config.js'
import { openRepository, GenerationError } from '../src/store/repository.js'
import { Coordination } from '../src/store/coordination.js'
import { makeDetail } from '../src/schema/layers.js'
import {
  backupDirOf, generationsDirOf, generationDirOf, readGeneration,
  listBackups, validateBackup, restoreBackup, pruneBackups,
} from '../src/store/generations.js'
import { apply as applyV3 } from '../src/plugin.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const rootPath = resolve(here, '..')

async function tempRepo(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-backup-'))
  const config = normalizeConfig({ memoryDir: dir, ...extra })
  const repo = await openRepository({ config, now: () => Date.now() })
  return { dir, config, repo, dispose: async () => { try { repo.close() } catch { /* */ } await rm(dir, { recursive: true, force: true }) } }
}

function detailOf(sessionId, idx, text = null) {
  const content = text ?? `用户要求记录第 ${idx} 项：端口固定为 ${3000 + idx}`
  return makeDetail({
    title: `记录 ${idx}`,
    content,
    kind: 'decision',
    source: { actor: 'user', sessionId, seq: idx, at: new Date().toISOString() },
    quote: content,
    evidenceGrade: 'primary',
    scope: { level: 'global' },
    tags: ['backup-test'],
  }, { generatedBy: { kind: 'agent', sessionId, dreamId: null } })
}

async function appendDetail(repo, text, opts = {}) {
  return repo.commit((draft) => {
    draft.details.push(detailOf(opts.sessionId ?? 's1', draft.details.length + 1, text))
  }, { reason: opts.reason ?? 'test-append', ...(opts.extra ?? {}) })
}

function backupDbCurrent(dir) {
  const coordinator = new Coordination(join(dir, 'coordination.db'), { readOnly: true })
  coordinator.open()
  try {
    return coordinator.getCurrent()
  } finally {
    coordinator.close()
  }
}

/** Assert that one backup dir is self-consistent and fully valid. */
async function assertBackupConsistent(dir) {
  const meta = JSON.parse(await readFile(join(dir, 'backup.json'), 'utf8'))
  const current = backupDbCurrent(dir)
  assertEqual(current.revision, meta.revision, 'backup DB revision == backup.json revision')
  assertEqual(current.generation ?? 0, meta.generation ?? 0, 'backup DB generation == backup.json generation')
  const validated = await validateBackup(dir)
  if (meta.revision > 0) {
    assert(validated.generations.includes(Number(meta.generation)), 'current generation dir is present in backup')
    const gen = await readGeneration(dir, meta.generation)
    assertEqual(gen.manifest.revision, meta.revision, 'current generation manifest revision == backup.json revision')
    assert(existsSync(gen.dir), 'current generation dir exists')
  }
  return meta
}

/** No hidden temp dirs, and every non-hidden backup dir is listable. */
async function assertCleanBackupDir(root) {
  const dir = backupDirOf(root)
  if (!existsSync(dir)) return
  const entries = await readdir(dir, { withFileTypes: true })
  const dirs = entries.filter((entry) => entry.isDirectory())
  for (const entry of dirs) {
    assert(!entry.name.startsWith('.tmp-'), `leftover backup temp dir ${entry.name}`)
  }
  const visible = dirs.filter((entry) => !entry.name.startsWith('.'))
  for (const entry of visible) {
    assert(existsSync(join(dir, entry.name, 'backup.json')), `backup dir ${entry.name} is missing backup.json`)
  }
  const listed = await listBackups(root)
  assertEqual(listed.length, visible.length, 'every final backup directory is listed')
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
    get: (key) => undefined,
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  }
  const ctx = {
    tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } },
    systemPrompt: { context: (entry) => { contexts.push(entry); return () => {} } },
    on: (name, handler) => { listeners[name] = handler; return () => {} },
    inject: (_deps, callback) => { callback(webCtx) },
    get: (key) => undefined,
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  }
  return { ctx, tools, routes, contexts, commands, listeners, disposers }
}

function detailsContents(current) {
  return current.store.details.map((detail) => detail.content)
}

test('v3 backup: same-second same-label backups both succeed with unique listable dirs', async () => {
  const { config, repo, dispose } = await tempRepo()
  try {
    await appendDetail(repo, 'backup seed r1')
    await appendDetail(repo, 'backup seed r2')
    const fixedNow = 1_800_000_123_456
    // Same label, same `now` (same millisecond): both must still succeed.
    const [first, second] = await Promise.all([
      repo.backup({ label: 'same', now: fixedNow }),
      repo.backup({ label: 'same', now: fixedNow }),
    ])
    assert(first.dir !== second.dir, 'same-second same-label backups must use distinct dirs')
    const dirs = await readdir(backupDirOf(config.root))
    assertEqual(dirs.filter((name) => name.startsWith('.tmp-')), [], 'no temp dirs left after success')
    assertEqual(dirs.filter((name) => !name.startsWith('.')).length, 2)
    const listed = await listBackups(config.root)
    assertEqual(listed.length, 2)
    for (const created of [first, second]) {
      const meta = await assertBackupConsistent(created.dir)
      assertEqual(meta.revision, 2)
      assertEqual(meta.generation, 2)
      assertEqual(meta.label, 'same')
      assertEqual((await readGeneration(created.dir, 2)).store.details.length, 2)
    }
    assertEqual(
      listed.map((item) => item.name).sort(),
      dirs.filter((name) => !name.startsWith('.')).sort(),
      'listBackups returns exactly the two new backup dirs',
    )
  } finally { await dispose() }
})

test('v3 backup: backups stay consistent while a child process commits and prunes history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-backup-live-'))
  const root = join(dir, 'v3')
  const repo = await openRepository({ config: { memoryDir: dir, v3Root: root, retainGenerations: 5 }, heal: false })
  try {
    await appendDetail(repo, 'seed before concurrent child commits')
    const repoMod = `file://${rootPath}/src/store/repository.js`
    const layersMod = `file://${rootPath}/src/schema/layers.js`
    const childCode = [
      `import { openRepository } from ${JSON.stringify(repoMod)}`,
      `import { makeDetail } from ${JSON.stringify(layersMod)}`,
      `const root = ${JSON.stringify(root)}`,
      `const repo = await openRepository({ config: { v3Root: root, retainGenerations: 5 }, heal: false })`,
      `const total = 20`,
      `let done = 0, attempts = 0`,
      `while (done < total && attempts < 100) {`,
      `  attempts++`,
      `  try {`,
      `    const cur = await repo.readCurrent()`,
      `    const text = 'child-' + done + '-端口-' + (4000 + done)`,
      `    await repo.commit((draft, ctx) => {`,
      `      draft.details.push(makeDetail({ title: 'c-' + done, content: text, kind: 'decision', source: { actor: 'user', sessionId: 'child', seq: done, at: new Date().toISOString() }, quote: text, evidenceGrade: 'primary', scope: { level: 'global' }, tags: ['child'] }, { revision: cur.revision + 1, now: ctx.now, generatedBy: { kind: 'agent', sessionId: 'child', dreamId: null } }))`,
      `    }, { baseRevision: cur.revision, reason: 'child-' + done })`,
      `    done++`,
      `  } catch (error) {`,
      `    if (error?.code !== 'stale-revision') throw error`,
      `    await new Promise((r) => setTimeout(r, 2))`,
      `  }`,
      `  await new Promise((r) => setTimeout(r, 5))`,
      `}`,
      `repo.close()`,
      `if (done !== total) { console.error('child finished only', done, 'of', total); process.exit(1) }`,
      `process.stdout.write('ok:' + done)`,
    ].join('\n')
    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const childDone = new Promise((resolvePromise, reject) => {
      child.on('error', reject)
      child.on('close', (code) => (code === 0
        ? resolvePromise(stdout)
        : reject(new Error(`child exited ${code}: ${stderr.slice(0, 800)}`))))
    })

    const baseNow = 1_800_000_200_000
    const backups = []
    // 30 backups while the child keeps committing (and its own retention keeps
    // pruning old generations out from under the copies).
    for (let i = 0; i < 30; i++) {
      const created = await repo.backup({ label: 'live', now: baseNow + i * 1000 })
      backups.push(created)
      const meta = await assertBackupConsistent(created.dir)
      assert(meta.revision >= 1, 'backup revision is at least the seed revision')
      // A snapshot's revision must never exceed what the live store had at the
      // time of the backup: the DB pointer and its generation must agree.
      const snapCurrent = backupDbCurrent(created.dir)
      assertEqual(snapCurrent.revision, meta.revision)
      assertEqual(snapCurrent.generation, meta.generation)
    }
    assert((await childDone).startsWith('ok:'), 'child committed all details')

    // Concurrent child commits were neither lost nor clobbered by backups/prune.
    const current = await repo.readCurrent()
    assertEqual(current.revision, 21, 'seed + 20 child commits')
    assertEqual(current.store.details.length, 21)
    assertEqual(current.store.details.filter((detail) => (detail.tags ?? []).includes('child')).length, 20)
    // Prune did run during the child's commits: history is bounded.
    const liveGens = (await readdir(generationsDirOf(root))).filter((name) => /^\d{6}$/.test(name))
    assert(liveGens.length <= 5, `retention pruned live history during the run (${liveGens.length} generations kept)`)

    const listed = await listBackups(root)
    assertEqual(listed.length, 30, 'all 30 backups succeeded and are listed')
    for (const created of backups) {
      await assertBackupConsistent(created.dir)
      assert(existsSync(join(created.dir, 'backup.json')))
    }
    await assertCleanBackupDir(root)
    assertEqual(await repo.listRevisions(), (await readdir(generationsDirOf(root))).filter((name) => /^\d{6}$/.test(name)).map(Number).sort((a, b) => a - b))
  } finally {
    try { repo.close() } catch { /* */ }
    await rm(dir, { recursive: true, force: true })
  }
})

test('v3 backup: backup and pruneHistory from separate Repository instances on one root do not race', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-backup-prune-'))
  const config = normalizeConfig({ memoryDir: dir, v3Root: join(dir, 'v3'), retainGenerations: 3 })
  const writer = await openRepository({ config, heal: false })
  const backuper = await openRepository({ config, heal: false })
  try {
    const backups = []
    const baseNow = 1_800_000_300_000
    const commitLoop = (async () => {
      for (let i = 0; i < 14; i++) {
        await appendDetail(writer, `prune-race r${i + 1}`, { reason: 'prune-race' })
      }
    })()
    const backupLoop = (async () => {
      for (let i = 0; i < 6; i++) {
        const created = await backuper.backup({ label: 'prune-race', now: baseNow + i * 1000 })
        backups.push(created)
        // The first backup may race ahead of the writer's first commit and
        // legitimately snapshot revision 0 (empty store).
        await assertBackupConsistent(created.dir)
      }
    })()
    await Promise.all([commitLoop, backupLoop])

    const current = await writer.readCurrent()
    assertEqual(current.revision, 14)
    assertEqual(current.store.details.length, 14)
    // The writer's retention actually pruned live history while backups ran.
    const liveGens = (await readdir(generationsDirOf(config.root))).filter((name) => /^\d{6}$/.test(name)).map(Number).sort((a, b) => a - b)
    assert(liveGens.length <= 3, `writer retention kept at most 3 generations (got ${liveGens.length})`)
    assert(liveGens.includes(14), 'current generation survived concurrent pruning/backup')
    assertEqual(backups.length, 6)
    assertEqual((await listBackups(config.root)).length, 6)
    for (const created of backups) await assertBackupConsistent(created.dir)
    await assertCleanBackupDir(config.root)
    // Backuper repository remains usable after the race.
    assertEqual((await backuper.readCurrent()).revision, 14)
  } finally {
    try { writer.close() } catch { /* */ }
    try { backuper.close() } catch { /* */ }
    await rm(dir, { recursive: true, force: true })
  }
})

test('v3 backup: invalid candidates are rejected before the live root is touched', async () => {
  const { dir, config, repo, dispose } = await tempRepo()
  try {
    await appendDetail(repo, '原始 r1')
    await appendDetail(repo, '原始 r2')
    const good = await repo.backup({ label: 'good' })
    const rootEntriesBefore = (await readdir(config.root)).sort()
    const liveBefore = await repo.readCurrent()
    const candidates = join(dir, 'candidates')
    await mkdir(candidates, { recursive: true })

    const clone = (name) => {
      const target = join(candidates, name)
      cpSync(good.dir, target, { recursive: true })
      return target
    }
    const bad = []
    const missingMeta = clone('missing-backup-json')
    rmSync(join(missingMeta, 'backup.json'))
    bad.push({ dir: missingMeta, code: 'invalid-backup', label: 'missing backup.json' })

    const missingDb = clone('missing-db')
    rmSync(join(missingDb, 'coordination.db'))
    bad.push({ dir: missingDb, code: 'invalid-backup', label: 'missing coordination.db' })

    const missingGen = clone('missing-generation')
    rmSync(generationDirOf(missingGen, 2), { recursive: true, force: true })
    bad.push({ dir: missingGen, code: 'corrupt-backup', label: 'missing current generation' })

    const corruptChecksum = clone('corrupt-checksum')
    const detailsPath = join(generationDirOf(corruptChecksum, 1), 'details.jsonl')
    writeFileSync(detailsPath, (await readFile(detailsPath, 'utf8')).replace('原始 r1', '被篡改 r1'))
    bad.push({ dir: corruptChecksum, code: 'corrupt-backup', label: 'generation checksum mismatch' })

    const corruptHistory = clone('corrupt-history')
    const historyPath = join(generationDirOf(corruptHistory, 1), 'manifest.json')
    const historyManifest = JSON.parse(await readFile(historyPath, 'utf8'))
    historyManifest.revision = 99
    writeFileSync(historyPath, JSON.stringify(historyManifest, null, 2))
    bad.push({ dir: corruptHistory, code: 'corrupt-backup', label: 'historical manifest revision mismatch' })

    const dbMismatch = clone('db-meta-mismatch')
    const metaPath = join(dbMismatch, 'backup.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8'))
    meta.revision = 3
    meta.generation = 3
    writeFileSync(metaPath, JSON.stringify(meta, null, 2))
    bad.push({ dir: dbMismatch, code: 'corrupt-backup', label: 'backup.json/db mismatch' })

    for (const candidate of bad) {
      let error = null
      try {
        await repo.restoreBackup(candidate.dir)
      } catch (caught) { error = caught }
      assert(error instanceof GenerationError, `${candidate.label}: expected GenerationError, got ${error?.stack ?? error}`)
      assertEqual(error.code, candidate.code, `${candidate.label}: error code`)
      // The live store is still readable, unchanged, and the repository open.
      const current = await repo.readCurrent()
      assertEqual(current.revision, liveBefore.revision, `${candidate.label}: revision unchanged`)
      assertEqual(detailsContents(current), ['原始 r1', '原始 r2'], `${candidate.label}: content unchanged`)
      assertEqual(await repo.listRevisions(), [1, 2], `${candidate.label}: generations unchanged`)
      assertEqual((await repo.listBackups()).length, 1, `${candidate.label}: backups unchanged`)
      assertEqual((await readdir(config.root)).sort(), rootEntriesBefore, `${candidate.label}: root entries unchanged`)
      assertEqual((await readdir(dir)).filter((name) => /^\.v3\.(restore|old)-/.test(name)), [], `${candidate.label}: no restore leftovers`)
    }
    // Still fully usable after all rejected restores.
    const next = await appendDetail(repo, '拒绝坏备份后仍可提交 r3')
    assertEqual(next.revision, 3)
    assertEqual((await repo.readCurrent()).store.details.length, 3)
  } finally { await dispose() }
})

test('v3 backup: restore on a live root rewinds, keeps backups/sibling dirs, and stays usable', async () => {
  const { dir, config, repo, dispose } = await tempRepo()
  try {
    await appendDetail(repo, 'v1')
    await appendDetail(repo, 'v2')
    const backup = await repo.backup({ label: 'snap' })
    // Post-snapshot store state that must disappear after restoring the backup.
    await appendDetail(repo, 'v3')
    await appendDetail(repo, 'v4')
    await mkdir(join(config.root, 'dreams'), { recursive: true })
    await writeFile(join(config.root, 'dreams', 'keep-me.json'), '{"keep":true}\n')
    const laterBackup = await repo.backup({ label: 'later' })
    assertEqual((await repo.listBackups()).length, 2)

    const restored = await repo.restoreBackup(backup.dir)
    assertEqual(restored.revision, 2)
    assertEqual(detailsContents(restored), ['v1', 'v2'])
    // Repository is usable and points at the restored store.
    const current = await repo.readCurrent()
    assertEqual(current.revision, 2)
    assertEqual(current.store.details.length, 2)
    // Restored snapshot history is readable; post-snapshot generations are gone.
    assertEqual(await repo.listRevisions(), [1, 2])
    assertEqual((await readGeneration(config.root, 1)).store.details.length, 1)
    assertEqual((await readGeneration(config.root, 2)).store.details.length, 2)
    assert(!existsSync(generationDirOf(config.root, 3)), 'post-snapshot generation 3 removed')
    assert(!existsSync(generationDirOf(config.root, 4)), 'post-snapshot generation 4 removed')
    // Backups and sibling dirs of the old root were preserved.
    const listed = await repo.listBackups()
    assertEqual(listed.length, 2, 'backups directory preserved across restore')
    assert(listed.some((item) => item.name === basename(backup.dir)), 'restored-from backup dir still listed')
    assert(listed.some((item) => item.name === basename(laterBackup.dir)), 'post-snapshot backup dir still listed')
    assertEqual(JSON.parse(await readFile(join(config.root, 'dreams', 'keep-me.json'), 'utf8')), { keep: true })
    await assertBackupConsistent(backup.dir)
    await validateBackup(join(config.root, 'backups', basename(backup.dir)))
    // No restore/old temp siblings left next to the root.
    assertEqual((await readdir(dir)).filter((name) => /\.(restore|old)-/.test(name)), [], 'no restore temp siblings')
    // New commits continue from the restored revision.
    const next = await repo.commit((draft) => {
      draft.details.push(detailOf('s1', 3, 'v5 after restore'))
    }, { baseRevision: 2, reason: 'after-restore' })
    assertEqual(next.revision, 3)
    assertEqual(detailsContents(await repo.readCurrent()), ['v1', 'v2', 'v5 after restore'])

    // Direct restoreBackup into a root that does not exist yet.
    const freshRoot = join(dir, 'fresh-v3')
    assert(!existsSync(freshRoot), 'fresh target root does not exist yet')
    const direct = await restoreBackup(backup.dir, { root: freshRoot })
    assertEqual(direct.revision, 2)
    const fresh = await openRepository({ config: { memoryDir: config.memoryDir, v3Root: freshRoot }, heal: false })
    try {
      const freshCurrent = await fresh.readCurrent()
      assertEqual(freshCurrent.revision, 2)
      assertEqual(detailsContents(freshCurrent), ['v1', 'v2'])
      assertEqual(await fresh.listBackups(), [])
      assertEqual(await fresh.listRevisions(), [1, 2])
    } finally { fresh.close() }
  } finally { await dispose() }
})

test('v3 backup: listBackups ignores incomplete dirs and pruneBackups removes stale leftovers', async () => {
  const { config, repo, dispose } = await tempRepo()
  try {
    await appendDetail(repo, 'prune seed')
    const good = await repo.backup({ label: 'keep' })
    const backupsRoot = backupDirOf(config.root)
    const now = Date.now()
    const old = new Date(now - 2 * 60 * 60 * 1000)

    // Legacy/incomplete final dir: no backup.json at all.
    const noMeta = join(backupsRoot, '20260101-000000-000-broken')
    await mkdir(noMeta, { recursive: true })
    await writeFile(join(noMeta, 'coordination.db'), 'not a database')
    await utimes(noMeta, old, old)

    // Incomplete v3 dir: backup.json present but coordination.db missing.
    const noDb = join(backupsRoot, '20260101-000001-000-partial')
    await mkdir(noDb, { recursive: true })
    await writeFile(join(noDb, 'backup.json'), JSON.stringify({ schemaVersion: 3, revision: 1, generation: 1, createdAt: new Date(now - 2 * 60 * 60 * 1000).toISOString() }))
    await utimes(noDb, old, old)

    // Fresh incomplete final dir (e.g. legacy crash): removed by default too,
    // because our own writers only ever publish complete dirs atomically.
    const freshIncomplete = join(backupsRoot, '20260101-000002-000-fresh-broken')
    await mkdir(freshIncomplete, { recursive: true })

    // Stale temp dir from a dead process / unlikely PID.
    const deadPid = 2 ** 31 - 1
    const deadTmp = join(backupsRoot, `.tmp-${deadPid}-deadbeef-0011223344`)
    await mkdir(deadTmp, { recursive: true })
    await writeFile(join(deadTmp, 'coordination.db'), 'partial')

    // Temp dir owned by this live process must be left alone (in-flight backup).
    const liveTmp = join(backupsRoot, `.tmp-${process.pid}-livebeef-5566778899`)
    await mkdir(liveTmp, { recursive: true })

    const listedBefore = await listBackups(config.root)
    assertEqual(listedBefore.length, 1, 'incomplete/temp dirs are not listed')
    assertEqual(listedBefore[0].name, basename(good.dir))

    const removed = await pruneBackups(config.root, { retainDays: 7, now, tempMaxAgeMs: 60 * 60 * 1000 })
    assert(removed.includes(basename(noMeta)), 'stale incomplete dir without backup.json removed')
    assert(removed.includes(basename(noDb)), 'stale incomplete v3 dir without coordination.db removed')
    assert(removed.includes(basename(freshIncomplete)), 'fresh incomplete dir without backup.json removed')
    assert(removed.includes(basename(deadTmp)), 'temp dir of a dead writer removed')
    assert(!removed.includes(basename(liveTmp)), 'live writer temp dir must not be removed')
    assert(!removed.includes(basename(good.dir)), 'valid backup kept')
    assert(!existsSync(noMeta) && !existsSync(noDb) && !existsSync(freshIncomplete) && !existsSync(deadTmp))
    assert(existsSync(liveTmp), 'in-flight temp dir still present')
    assertEqual((await listBackups(config.root)).map((item) => item.name), [basename(good.dir)])
    await assertBackupConsistent(good.dir)
    await rm(liveTmp, { recursive: true, force: true })
  } finally { await dispose() }
})

test('v3 backup: startup auto-backup failure is visible through runtime.health and doctor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-backup-startup-'))
  const config = normalizeConfig({ memoryDir: dir, v3Enabled: true })
  const seedRepo = await openRepository({ config, heal: false })
  try {
    await appendDetail(seedRepo, 'startup r1')
    await appendDetail(seedRepo, 'startup r2')
  } finally { seedRepo.close() }
  // Corrupt a *historical* generation so the current store (rev 2) still
  // reads fine and doctor can report the backup failure instead of bailing
  // out on a corrupt current generation.
  writeFileSync(join(generationDirOf(config.root, 1), 'details.jsonl'), '{"tampered":true}\n')

  const fake = fakePluginCtx()
  const originalError = console.error
  const logged = []
  console.error = (...args) => { logged.push(args.map(String).join(' ')) }
  let runtime = null
  try {
    runtime = applyV3(fake.ctx, { memoryDir: dir, v3Enabled: true })
    await runtime.initialized
    await runtime.startupBackup
  } finally {
    console.error = originalError
  }
  try {
    assert(runtime.health.backup.status === 'error', `health.backup.status should be error, got ${runtime.health.backup.status}`)
    assert(String(runtime.health.backup.error).length > 0, 'health.backup.error is populated')
    assertEqual(runtime.health.backup.revision, 2)
    assertEqual(runtime.backupsOnStartup, false, 'backupsOnStartup must stay false on failure')
    assert(logged.some((line) => line.includes('startup backup failed')), 'startup backup failure must be logged')
    const doctor = await runtime.doctor()
    assertEqual(doctor.ok, false, 'doctor.ok is false when startup backup failed')
    assertEqual(doctor.backup.status, 'error')
    assertEqual(doctor.backup.error, runtime.health.backup.error)
    assertEqual(doctor.backup.code, 'corrupt-backup')
    assertEqual(doctor.backupsOnStartup, false)
    assertEqual(doctor.invariants.ok, true, 'current store itself is still readable')
    // No partial/half-written backup dir survives the failed attempt.
    const backupsRoot = backupDirOf(config.root)
    const leftover = existsSync(backupsRoot) ? (await readdir(backupsRoot)).filter((name) => !name.startsWith('.')) : []
    assertEqual(leftover, [], 'failed startup backup leaves no listed backup dir')
    const tempLeftover = existsSync(backupsRoot) ? (await readdir(backupsRoot)).filter((name) => name.startsWith('.tmp-')) : []
    assertEqual(tempLeftover, [], 'failed startup backup leaves no temp dir')
    assertEqual((await listBackups(config.root)).length, 0)
    const result = await runtime.startupBackup
    assertEqual(result.ok, false)
    assertEqual(result.error, runtime.health.backup.error)
  } finally {
    try { fake.disposers.forEach((dispose) => { try { dispose() } catch { /* */ } }) } catch { /* */ }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50))
    await rm(dir, { recursive: true, force: true })
  }
})

test('v3 backup: successful startup auto-backup sets health/doctor ok and is skipped once fresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-backup-startup-ok-'))
  const config = normalizeConfig({ memoryDir: dir, v3Enabled: true })
  const seedRepo = await openRepository({ config, heal: false })
  try {
    await appendDetail(seedRepo, 'startup ok r1')
    await appendDetail(seedRepo, 'startup ok r2')
  } finally { seedRepo.close() }

  const fake = fakePluginCtx()
  let runtime = null
  try {
    runtime = applyV3(fake.ctx, { memoryDir: dir, v3Enabled: true })
    await runtime.initialized
    const result = await runtime.startupBackup
    assertEqual(result.ok, true)
    assertEqual(runtime.backupsOnStartup, true, 'backupsOnStartup true after a successful startup backup')
    assertEqual(runtime.health.backup.status, 'ok')
    assertEqual(runtime.health.backup.error, null)
    assertEqual(runtime.health.backup.revision, 2)
    const listed = await listBackups(config.root)
    assertEqual(listed.length, 1)
    assertEqual(listed[0].label, 'auto')
    await assertBackupConsistent(listed[0].dir)
    const doctor = await runtime.doctor()
    assertEqual(doctor.ok, true)
    assertEqual(doctor.backup.status, 'ok')
    assertEqual(doctor.backupsOnStartup, true)
  } finally {
    try { fake.disposers.forEach((dispose) => { try { dispose() } catch { /* */ } }) } catch { /* */ }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50))
  }

  // Second startup: the latest backup is fresh, so no new backup is taken.
  const fake2 = fakePluginCtx()
  let runtime2 = null
  try {
    runtime2 = applyV3(fake2.ctx, { memoryDir: dir, v3Enabled: true })
    await runtime2.initialized
    const result2 = await runtime2.startupBackup
    assertEqual(result2.skipped, true)
    assertEqual(runtime2.backupsOnStartup, false, 'no startup backup was taken this time')
    assertEqual(runtime2.health.backup.status, 'idle')
    assertEqual((await listBackups(config.root)).length, 1, 'fresh backup not duplicated')
    const doctor2 = await runtime2.doctor()
    assertEqual(doctor2.ok, true)
    assertEqual(doctor2.backupsOnStartup, false)
  } finally {
    try { fake2.disposers.forEach((dispose) => { try { dispose() } catch { /* */ } }) } catch { /* */ }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50))
    await rm(dir, { recursive: true, force: true })
  }
})
