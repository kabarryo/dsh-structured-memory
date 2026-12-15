/**
 * v3 migration remediation regressions (audit F13/A3, work package S4):
 *  - migration meta is written inside the same transaction as the generation;
 *  - a deleted meta copy is repaired from the manifest extra.migration copy;
 *  - raw v2 snapshot bytes are backed up verbatim and backup.json hashes match
 *    the actual backup files; a concurrent v2 write aborts before commit;
 *  - reimport represents metadata-only changes as deterministic variant records
 *    (same legacyId, same layer prefix, new id) and is idempotent;
 *  - reconciliation derives expected counts from the mapper (private-only
 *    entries skipped), allows originals+variants, and still rejects L3/L4
 *    invention;
 *  - checkV2Dirty is read-only and can read the manifest fallback.
 *
 * All data is synthetic and lives in temp dirs; the live ~/.dsh store is never
 * touched.
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, assert, assertEqual } from './lib/harness.mjs'
import { normalizeConfig } from '../src/config.js'
import {
  readV2Store, v2Fingerprint, mapV2ToV3, migrateV2Store, checkV2Dirty,
  v2Counts, reconcileV2Migration, legacyVariantId, semanticProjection,
} from '../src/store/migration-v2.js'
import { validateStore } from '../src/schema/invariants.js'
import { nowIso } from '../src/util.js'
import { openRepository } from '../src/store/repository.js'
import { generationDirOf } from '../src/store/generations.js'

const BASE = Date.UTC(2026, 11, 1, 10, 0, 0)
const NOW = BASE + 60_000

async function makeTemp() {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-mig-s4-'))
  return { dir, dispose: () => rm(dir, { recursive: true, force: true }) }
}

function buildFixture() {
  return {
    profile: {
      version: 1,
      updatedAt: BASE + 3000,
      sections: {
        identity: ['[identity] legacy profile point zero (synthetic)'],
        technical: ['[technical] legacy profile point one (synthetic)'],
      },
    },
    sessions: [
      {
        sessionId: 'session-a',
        title: 'Legacy session A',
        memories: [{
          id: 'legacy-a',
          content: 'Legacy A decision: keep one summary per session (synthetic).',
          category: 'decision',
          createdAt: BASE,
          updatedAt: BASE + 500,
          files: [{ path: 'src/a.js', action: 'modified' }],
        }],
        updatedAt: BASE + 500,
      },
      {
        sessionId: 'session-b',
        title: 'Legacy session B',
        memories: [{
          id: 'legacy-b',
          content: 'Legacy B fix: retry capture jobs (synthetic).',
          category: 'bugfix',
          createdAt: BASE + 1000,
          updatedAt: BASE + 1500,
        }],
        updatedAt: BASE + 1500,
      },
    ],
    global: [{
      id: 'g-1',
      sessionId: 'session-a',
      title: 'Global index one',
      keyPoints: 'Global key point one.',
      category: 'general',
      lastActivity: BASE + 800,
    }],
    corrections: [{
      at: BASE + 9000,
      sessionId: 'session-a',
      trigger: 'correction',
      evidence: 'Corrected after review (synthetic).',
      supersedes: ['old conclusion'],
    }],
  }
}

async function writeV2Fixture(memoryDir, fixture = buildFixture()) {
  await mkdir(join(memoryDir, 'sessions'), { recursive: true })
  await writeFile(join(memoryDir, 'profile.json'), JSON.stringify(fixture.profile, null, 2))
  await writeFile(join(memoryDir, 'global.json'), JSON.stringify(fixture.global, null, 2))
  await writeFile(join(memoryDir, 'corrections-log.json'), JSON.stringify(fixture.corrections, null, 2))
  for (const session of fixture.sessions) {
    await writeFile(join(memoryDir, 'sessions', `${session.sessionId}.json`), JSON.stringify(session, null, 2))
  }
  return fixture
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2))
}

async function editSession(memoryDir, sessionId, mutate) {
  const path = join(memoryDir, 'sessions', `${sessionId}.json`)
  const session = await readJson(path)
  await mutate(session)
  await writeJson(path, session)
}

function snapshotHashes(snapshot) {
  const hashes = Object.fromEntries((snapshot.files ?? []).map((file) => [file.relativePath, file.sha256]))
  // The migrator stores file hashes sorted by path (see fileHashMapOf).
  return Object.fromEntries(Object.keys(hashes).sort().map((key) => [key, hashes[key]]))
}

/** Delete the coordination meta copies to simulate the commit-without-meta crash window. */
function deleteMigrationMeta(root) {
  const db = new DatabaseSync(join(root, 'coordination.db'))
  try {
    db.exec("DELETE FROM meta WHERE key IN ('v2_migration', 'v2_fingerprint')")
  } finally {
    db.close()
  }
}

function readMetaJson(root, key) {
  const db = new DatabaseSync(join(root, 'coordination.db'), { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
    return row === undefined ? null : JSON.parse(row.value)
  } finally {
    db.close()
  }
}

/** backup.json.fileHashes must equal the SHA-256 of the actual backup files. */
async function assertBackupHashesMatch(backupDir) {
  const meta = await readJson(join(backupDir, 'backup.json'))
  for (const relativePath of meta.files) {
    const bytes = await readFile(join(backupDir, relativePath))
    const actual = createHash('sha256').update(bytes).digest('hex')
    assertEqual(meta.fileHashes[relativePath], actual, `backup hash mismatch for ${relativePath}`)
  }
  return meta
}

async function openAndRead(root, config) {
  const repo = await openRepository({ root, config })
  try {
    const current = await repo.readCurrent()
    return {
      current,
      meta: repo.coordination.getMeta('v2_migration', null),
      legacyFingerprint: repo.coordination.getMeta('v2_fingerprint', null),
      revision: current.revision,
      revisions: await repo.listRevisions(),
    }
  } finally {
    repo.close()
  }
}

// ---------------------------------------------------------------------------
// raw snapshot + concurrent write
// ---------------------------------------------------------------------------

test('S4 raw snapshot: backup uses snapshot bytes (not live files); concurrent v2 write aborts initial migration before commit', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    await writeV2Fixture(memoryDir)
    const sessionPath = join(memoryDir, 'sessions', 'session-a.json')
    const originalSessionRaw = await readFile(sessionPath, 'utf8')
    const snapshot = await readV2Store(memoryDir)
    const snapshotFingerprint = v2Fingerprint(snapshot)
    assertEqual(snapshot.rawFiles['sessions/session-a.json'], originalSessionRaw, 'readV2Store retains the exact raw file contents')
    assertEqual(snapshot.rawFiles['profile.json'], await readFile(join(memoryDir, 'profile.json'), 'utf8'))
    assertEqual(snapshotHashes(snapshot)['sessions/session-a.json'], createHash('sha256').update(originalSessionRaw).digest('hex'))

    let concurrentBody = null
    const result = await migrateV2Store({
      memoryDir, root, config, now: NOW,
      __testHooks: {
        // Old v2 process writes after our one snapshot read, before backup/commit.
        afterSnapshot: async () => {
          const session = JSON.parse(originalSessionRaw)
          session.title = 'Concurrent title from an old v2 process'
          concurrentBody = JSON.stringify(session, null, 2)
          await writeFile(sessionPath, concurrentBody)
        },
      },
    })
    assertEqual(result.ok, false, JSON.stringify(result))
    assertEqual(result.code, 'v2-changed-during-migration')
    assertEqual(result.migrated, false)
    assertEqual(result.revision, 0, 'aborted migration reports the untouched current revision')
    assert(typeof result.backupDir === 'string' && existsSync(result.backupDir), 'backup was written before the recheck')
    const backupMeta = await assertBackupHashesMatch(result.backupDir)
    assertEqual(backupMeta.fingerprint, snapshotFingerprint, 'backup.json records the snapshot fingerprint')
    assertEqual(await readFile(join(result.backupDir, 'sessions', 'session-a.json'), 'utf8'), originalSessionRaw, 'backup contains the snapshot bytes, not the concurrently changed live file')
    assert(backupMeta.fingerprint !== v2Fingerprint(await readV2Store(memoryDir)), 'live v2 is indeed different now')
    assertEqual(await readFile(sessionPath, 'utf8'), concurrentBody, 'v2 file left untouched by the abort')

    const repoState = await openAndRead(root, config)
    assertEqual(repoState.revision, 0, 'current revision untouched')
    assertEqual(repoState.current.store.details.length, 0)
    assertEqual(repoState.revisions, [])
    assertEqual(repoState.meta, null, 'no migration meta written')
    assertEqual(repoState.legacyFingerprint, null, 'no v2_fingerprint meta written')

    // Once the concurrent write is done, a retry snapshots the new state cleanly.
    const retried = await migrateV2Store({ memoryDir, root, config, now: NOW + 2000 })
    assertEqual(retried.ok, true, JSON.stringify(retried))
    assertEqual(retried.migrated, true)
    assertEqual(retried.revision, 1)
    assertEqual(retried.fingerprint, v2Fingerprint(await readV2Store(memoryDir)))
    const after = await openAndRead(root, config)
    assertEqual(after.revision, 1)
    assertEqual(after.current.store.details.length, 6)
    assertEqual(after.meta.fingerprint, retried.fingerprint)
    assertEqual(after.legacyFingerprint, retried.fingerprint)
  } finally {
    await tmp.dispose()
  }
})

test('S4 fingerprint recheck: initial migration aborts after backup when v2 changes during the backup window', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    await writeV2Fixture(memoryDir)
    const snapshot = await readV2Store(memoryDir)
    const snapshotFingerprint = v2Fingerprint(snapshot)

    const result = await migrateV2Store({
      memoryDir, root, config, now: NOW,
      __testHooks: {
        afterBackup: async () => {
          await editSession(memoryDir, 'session-b', (session) => {
            session.memories[0].content = 'Written while the backup directory was being finalized.'
          })
        },
      },
    })
    assertEqual(result.ok, false, JSON.stringify(result))
    assertEqual(result.code, 'v2-changed-during-migration')
    assertEqual(result.revision, 0)
    const backupMeta = await assertBackupHashesMatch(result.backupDir)
    assertEqual(backupMeta.fingerprint, snapshotFingerprint)
    assertEqual(await readFile(join(result.backupDir, 'sessions', 'session-b.json'), 'utf8'), snapshot.rawFiles['sessions/session-b.json'])
    const repoState = await openAndRead(root, config)
    assertEqual(repoState.revision, 0)
    assertEqual(repoState.meta, null)
    assertEqual(repoState.revisions, [])
  } finally {
    await tmp.dispose()
  }
})

// ---------------------------------------------------------------------------
// atomic meta + recovery from manifest
// ---------------------------------------------------------------------------

test('S4 atomic meta: v2 meta and manifest fileHashes are committed together; deleted meta is repaired from the manifest', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    await writeV2Fixture(memoryDir)
    const before = await readV2Store(memoryDir)
    const fingerprint = v2Fingerprint(before)
    const expectedHashes = snapshotHashes(before)

    const first = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(first.ok, true, JSON.stringify(first))
    assertEqual(first.revision, 1)
    const initial = await openAndRead(root, config)
    assertEqual(initial.meta.fingerprint, fingerprint)
    assertEqual(initial.meta.fileHashes, expectedHashes)
    assertEqual(initial.meta.revision, 1)
    assertEqual(initial.legacyFingerprint, fingerprint)
    const migrationExtra = initial.current.manifest.migration
    assert(migrationExtra !== undefined, 'manifest carries extra.migration')
    assertEqual(migrationExtra.fingerprint, fingerprint)
    assertEqual(migrationExtra.fileHashes, expectedHashes, 'manifest extra.migration carries fileHashes for recovery')
    assertEqual(migrationExtra.revision, undefined)

    // ---- simulate crash after commit, before standalone meta writes: delete meta
    deleteMigrationMeta(root)
    assertEqual(readMetaJson(root, 'v2_migration'), null)

    // checkV2Dirty falls back to the manifest copy, read-only (does not repair).
    let dirty = await checkV2Dirty({ memoryDir, root, now: NOW + 1000 })
    assertEqual(dirty.migrated, true)
    assertEqual(dirty.dirty, false)
    assertEqual(dirty.recordedFingerprint, fingerprint)
    assertEqual(dirty.currentFingerprint, fingerprint)
    assertEqual(dirty.changedFiles, [])
    assertEqual(readMetaJson(root, 'v2_migration'), null, 'checkV2Dirty must not persist a repair')

    // migrate repairs meta from the manifest and reports already-migrated.
    const repaired = await migrateV2Store({ memoryDir, root, config, now: NOW + 2000 })
    assertEqual(repaired.ok, true, JSON.stringify(repaired))
    assertEqual(repaired.migrated, false)
    assertEqual(repaired.reason, 'already-migrated')
    assertEqual(repaired.revision, 1)
    assertEqual(repaired.dirty, false)
    assertEqual(repaired.metaRepaired, true)
    let state = await openAndRead(root, config)
    assertEqual(state.meta.fingerprint, fingerprint, 'meta restored')
    assertEqual(state.meta.fileHashes, expectedHashes, 'restored meta keeps the manifest file hashes')
    assertEqual(state.legacyFingerprint, fingerprint)

    // ---- delete meta again, then change v2: dirty detection still works via manifest
    deleteMigrationMeta(root)
    await editSession(memoryDir, 'session-a', (session) => {
      session.title = 'Changed after cutover while meta was missing'
    })
    dirty = await checkV2Dirty({ memoryDir, root, now: NOW + 3000 })
    assertEqual(dirty.dirty, true)
    assertEqual(dirty.migrated, true)
    assertEqual(dirty.recordedFingerprint, fingerprint, 'recorded fingerprint comes from the manifest fallback')
    assert(dirty.currentFingerprint !== fingerprint)
    assertEqual(dirty.changedFiles, ['sessions/session-a.json'])
    assertEqual(readMetaJson(root, 'v2_migration'), null, 'read-only dirty check still does not write')

    const refused = await migrateV2Store({ memoryDir, root, config, now: NOW + 3500 })
    assertEqual(refused.ok, true, JSON.stringify(refused))
    assertEqual(refused.migrated, false)
    assertEqual(refused.reason, 'v2-dirty-after-cutover')
    assertEqual(refused.dirty, true)
    assertEqual(refused.revision, 1)
    assertEqual(refused.recordedFingerprint, fingerprint)
    assertEqual(refused.changedFiles, ['sessions/session-a.json'])
    assertEqual(refused.metaRepaired, true)
    state = await openAndRead(root, config)
    assertEqual(state.revision, 1, 'dirty refusal does not advance current')
    assertEqual(state.meta.fingerprint, fingerprint, 'repaired meta records the old fingerprint, so dirty stays visible')
    assertEqual(state.meta.fileHashes, expectedHashes)
  } finally {
    await tmp.dispose()
  }
})

test('S4 recovery fallback: a manifest without fileHashes restores the fingerprint and reports any v2 change as dirty', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    await writeV2Fixture(memoryDir)
    const snapshot = await readV2Store(memoryDir)
    const fingerprint = v2Fingerprint(snapshot)
    const first = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(first.ok, true, JSON.stringify(first))

    // Simulate a manifest written before fileHashes was recorded.
    const manifestPath = join(generationDirOf(root, 1), 'manifest.json')
    const manifest = await readJson(manifestPath)
    assert(manifest.migration !== undefined, 'manifest carries the migration record')
    delete manifest.migration.fileHashes
    await writeJson(manifestPath, manifest)
    deleteMigrationMeta(root)

    // Unchanged v2: fingerprint still matches → clean, already-migrated after repair.
    let dirty = await checkV2Dirty({ memoryDir, root, now: NOW + 1000 })
    assertEqual(dirty.migrated, true)
    assertEqual(dirty.dirty, false)
    assertEqual(dirty.recordedFingerprint, fingerprint)
    const repaired = await migrateV2Store({ memoryDir, root, config, now: NOW + 2000 })
    assertEqual(repaired.ok, true, JSON.stringify(repaired))
    assertEqual(repaired.migrated, false)
    assertEqual(repaired.reason, 'already-migrated')
    assertEqual(repaired.metaRepaired, true)
    let state = await openAndRead(root, config)
    assertEqual(state.meta.fingerprint, fingerprint)
    assertEqual(state.meta.fileHashes, null, 'absent manifest fileHashes → no invented hash map (safe fallback)')

    // Changed v2: fingerprint mismatch is dirty, and without historical hashes
    // the safe fallback lists every current v2 file as changed (never clean).
    deleteMigrationMeta(root)
    await editSession(memoryDir, 'session-a', (session) => {
      session.title = 'Changed after a manifest without fileHashes'
    })
    dirty = await checkV2Dirty({ memoryDir, root, now: NOW + 3000 })
    assertEqual(dirty.dirty, true)
    assertEqual(dirty.migrated, true)
    assertEqual(dirty.recordedFingerprint, fingerprint)
    assert(dirty.changedFiles.includes('sessions/session-a.json'))
    assert(dirty.changedFiles.length >= 1)
    const refused = await migrateV2Store({ memoryDir, root, config, now: NOW + 3500 })
    assertEqual(refused.ok, true, JSON.stringify(refused))
    assertEqual(refused.reason, 'v2-dirty-after-cutover')
    assertEqual(refused.dirty, true)
    assertEqual(refused.metaRepaired, true)
    state = await openAndRead(root, config)
    assertEqual(state.revision, 1)
    assertEqual(state.meta.fingerprint, fingerprint)
    assertEqual(state.meta.fileHashes, null)
  } finally {
    await tmp.dispose()
  }
})

// ---------------------------------------------------------------------------
// metadata-only reimport + idempotency
// ---------------------------------------------------------------------------

test('S4 metadata-only reimport: title/category/files/updatedAt produce a deterministic variant; original stays; repeat is idempotent', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    await writeV2Fixture(memoryDir)
    const first = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(first.ok, true, JSON.stringify(first))
    const initialSnapshot = await readV2Store(memoryDir)
    const initialFingerprint = v2Fingerprint(initialSnapshot)
    const initialHashes = snapshotHashes(initialSnapshot)

    const beforeState = await openAndRead(root, config)
    const original = beforeState.current.store.details.find((detail) => detail.legacyId === 'legacy-a' && detail.legacyVariant !== true)
    assert(original !== undefined, 'original migrated detail exists')
    assertEqual(original.title, 'Legacy session A')
    assertEqual(original.kind, 'decision')
    assertEqual(original.files, [{ path: 'src/a.js', action: 'modified' }])
    assertEqual(original.source.at, nowIso(BASE + 500))
    const originalSnapshot = JSON.stringify(original)
    const detailsBefore = beforeState.current.store.details.length
    const keysBefore = beforeState.current.store.keys.length

    const newUpdatedAt = BASE + 9000
    await editSession(memoryDir, 'session-a', (session) => {
      session.title = 'Renamed session A'
      const memory = session.memories[0]
      memory.category = 'bugfix'
      memory.files = [{ path: 'src/b.js', action: 'read' }]
      memory.updatedAt = newUpdatedAt
    })
    const changedV2 = await readV2Store(memoryDir)
    const newFingerprint = v2Fingerprint(changedV2)
    const dirtyBefore = await checkV2Dirty({ memoryDir, root, now: NOW + 1000 })
    assertEqual(dirtyBefore.dirty, true)
    assertEqual(dirtyBefore.changedFiles, ['sessions/session-a.json'])

    const reimported = await migrateV2Store({ memoryDir, root, config, now: NOW + 2000, reimport: true })
    assertEqual(reimported.ok, true, JSON.stringify(reimported))
    assertEqual(reimported.migrated, true)
    assertEqual(reimported.reimported, true)
    assertEqual(reimported.revision, 2)
    assertEqual(reimported.added, { details: 1, keys: 0, experiences: 0, capabilities: 0 })
    assertEqual(reimported.dirty, false)
    assertEqual(reimported.reconcile.ok, true)
    assertEqual(reimported.fingerprint, newFingerprint)

    const afterState = await openAndRead(root, config)
    const store = afterState.current.store
    assertEqual(afterState.revision, 2)
    assertEqual(validateStore(store, { config }).ok, true)
    assertEqual(store.details.length, detailsBefore + 1, 'exactly one variant appended')
    assertEqual(store.keys.length, keysBefore)
    const withLegacy = store.details.filter((detail) => detail.legacyId === 'legacy-a')
    assertEqual(withLegacy.length, 2, 'original + variant share legacyId')
    const originalAfter = withLegacy.find((detail) => detail.id === original.id)
    assert(originalAfter !== undefined, 'old original remains')
    assertEqual(JSON.stringify(originalAfter), originalSnapshot, 'L1 original is untouched (append-only)')
    assertEqual(originalAfter.legacyVariant, undefined)
    const variant = withLegacy.find((detail) => detail.id !== original.id)
    assert(variant !== undefined, 'metadata-only change represented by a variant record')
    assertEqual(variant.legacyVariant, true)
    assertEqual(variant.legacyBaseId, original.id)
    assertEqual(variant.legacyId, 'legacy-a')
    assertEqual(variant.layer, 'detail')
    assert(variant.id.startsWith('d_') && variant.id !== original.id, 'variant uses the same layer prefix with a new id')
    assertEqual(variant.id, legacyVariantId(original.id, semanticProjection(variant)), 'variant id is deterministic (base id + semantic projection)')
    assertEqual(variant.title, 'Renamed session A')
    assertEqual(variant.kind, 'outcome', 'bugfix category maps to outcome kind')
    assert(variant.tags.includes('bugfix') && variant.tags.includes('category:bugfix'), 'category change represented in tags')
    assert(!variant.tags.includes('decision'), 'old category tag is not kept on the variant')
    assertEqual(variant.files, [{ path: 'src/b.js', action: 'read' }])
    assertEqual(variant.source.at, nowIso(newUpdatedAt))
    assertEqual(variant.source.sessionId, 'session-a')
    assertEqual(variant.evidenceGrade, 'checkpoint')
    assertEqual(variant.generatedBy.kind, 'migration')
    // The caller's changed title is visible in the latest variant, while the
    // original historical record is preserved.
    assertEqual(store.details.find((detail) => detail.id === variant.id).title, 'Renamed session A')

    assertEqual(afterState.meta.fingerprint, newFingerprint)
    assertEqual(afterState.meta.fileHashes, snapshotHashes(changedV2))
    assertEqual(afterState.meta.revision, 2)
    assertEqual(afterState.legacyFingerprint, newFingerprint)
    assertEqual(afterState.current.manifest.migration.fileHashes, snapshotHashes(changedV2), 'reimport manifest carries fileHashes')
    assertEqual(afterState.current.manifest.migration.fingerprint, newFingerprint)

    const reconciled = reconcileV2Migration(changedV2, store)
    assertEqual(reconciled.ok, true, `${reconciled.errors.join('; ')} ${reconciled.missing.join(', ')}`)
    assertEqual(reconciled.actual, { details: detailsBefore + 1, keys: keysBefore, experiences: 0, capabilities: 0 })

    // ---- repeated reimport of the same v2 state: zero additions, no new revision
    const second = await migrateV2Store({ memoryDir, root, config, now: NOW + 9000, reimport: true })
    assertEqual(second.ok, true, JSON.stringify(second))
    assertEqual(second.migrated, false)
    assertEqual(second.reimported, false)
    assertEqual(second.revision, 2)
    assertEqual(second.added, { details: 0, keys: 0, experiences: 0, capabilities: 0 })
    assertEqual(second.dirty, false)
    const afterSecond = await openAndRead(root, config)
    assertEqual(afterSecond.revision, 2)
    assertEqual(afterSecond.revisions, [1, 2])
    assertEqual(afterSecond.current.store.details.length, detailsBefore + 1, 'idempotent: no duplicate variant')
    assertEqual(afterSecond.current.store.details.filter((detail) => detail.legacyId === 'legacy-a').length, 2)
    assertEqual(afterSecond.current.manifest.migration.fingerprint, newFingerprint)
    assertEqual(afterSecond.meta.fingerprint, newFingerprint)
    const clean = await checkV2Dirty({ memoryDir, root, now: NOW + 10_000 })
    assertEqual(clean.dirty, false)
    assertEqual(clean.migrated, true)

    // ---- force the "variant already exists" diff branch: make the recorded
    // meta lag behind the v2 state (old fingerprint) while the variant record
    // is present. Reimport must find the existing deterministic variant id and
    // append nothing (metadata-only CAS update of the fingerprint).
    const staleMetaDb = new DatabaseSync(join(root, 'coordination.db'))
    try {
      const row = staleMetaDb.prepare('SELECT value FROM meta WHERE key = ?').get('v2_migration')
      const lagging = JSON.parse(row.value)
      lagging.fingerprint = initialFingerprint
      lagging.fileHashes = initialHashes
      staleMetaDb.prepare('UPDATE meta SET value = ? WHERE key = ?').run(JSON.stringify(lagging), 'v2_migration')
      staleMetaDb.prepare('UPDATE meta SET value = ? WHERE key = ?').run(JSON.stringify(initialFingerprint), 'v2_fingerprint')
    } finally {
      staleMetaDb.close()
    }
    const variantExists = await migrateV2Store({ memoryDir, root, config, now: NOW + 11_000, reimport: true })
    assertEqual(variantExists.ok, true, JSON.stringify(variantExists))
    assertEqual(variantExists.migrated, false)
    assertEqual(variantExists.reimported, false)
    assertEqual(variantExists.revision, 2)
    assertEqual(variantExists.added, { details: 0, keys: 0, experiences: 0, capabilities: 0 }, 'existing variant id is found → no new addition')
    assertEqual(variantExists.dirty, false)
    const afterVariantExists = await openAndRead(root, config)
    assertEqual(afterVariantExists.revision, 2)
    assertEqual(afterVariantExists.current.store.details.length, detailsBefore + 1, 'no duplicate variant appended')
    assertEqual(afterVariantExists.meta.fingerprint, newFingerprint, 'metadata-only reimport updated the lagging fingerprint')
  } finally {
    await tmp.dispose()
  }
})

test('S4 metadata-only reimport: global and profile metadata changes become variants too (keys unchanged)', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    await writeV2Fixture(memoryDir)
    const first = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(first.ok, true, JSON.stringify(first))
    const beforeState = await openAndRead(root, config)
    const detailsBefore = beforeState.current.store.details.length
    const originalGlobal = beforeState.current.store.details.find((detail) => detail.legacyId === 'global:g-1')
    const originalProfileDetails = beforeState.current.store.details.filter((detail) => detail.legacyProfile === true)
    assertEqual(originalProfileDetails.length, 2)

    // global: category + lastActivity change only (content/title unchanged → same id)
    const globalPath = join(memoryDir, 'global.json')
    const globalEntries = await readJson(globalPath)
    globalEntries[0].category = 'decision'
    globalEntries[0].lastActivity = BASE + 7777
    await writeJson(globalPath, globalEntries)
    // profile: updatedAt changes source.at on profile operator-note details
    const profilePath = join(memoryDir, 'profile.json')
    const profile = await readJson(profilePath)
    profile.updatedAt = BASE + 8888
    await writeJson(profilePath, profile)

    const reimported = await migrateV2Store({ memoryDir, root, config, now: NOW + 3000, reimport: true })
    assertEqual(reimported.ok, true, JSON.stringify(reimported))
    assertEqual(reimported.revision, 2)
    assertEqual(reimported.added, { details: 3, keys: 0, experiences: 0, capabilities: 0 }, '1 global variant + 2 profile detail variants')
    assertEqual(reimported.reconcile.ok, true)

    const afterState = await openAndRead(root, config)
    const store = afterState.current.store
    assertEqual(store.details.length, detailsBefore + 3)
    assertEqual(store.keys.length, 2, 'profile keys do not carry source.at and are unchanged')
    const globalVariants = store.details.filter((detail) => detail.legacyId === 'global:g-1')
    assertEqual(globalVariants.length, 2)
    const globalVariant = globalVariants.find((detail) => detail.id !== originalGlobal.id)
    assert(globalVariant !== undefined)
    assertEqual(globalVariant.legacyVariant, true)
    assertEqual(globalVariant.title, originalGlobal.title)
    assert(globalVariant.tags.includes('decision'), 'global category change represented in tags')
    assertEqual(globalVariant.source.at, nowIso(BASE + 7777))
    const profileVariants = store.details.filter((detail) => detail.legacyVariant === true && detail.legacyProfile === true)
    assertEqual(profileVariants.length, 2)
    for (const variant of profileVariants) {
      assertEqual(variant.legacySourceFamily, 'legacy-profile')
      assertEqual(variant.source.at, nowIso(BASE + 8888))
      assert(originalProfileDetails.some((detail) => detail.id !== variant.id && detail.legacyId === variant.legacyId), 'original profile detail remains')
    }
    assertEqual(validateStore(store, { config }).ok, true)
    const changedV2 = await readV2Store(memoryDir)
    const reconciled = reconcileV2Migration(changedV2, store)
    assertEqual(reconciled.ok, true, `${reconciled.errors.join('; ')} ${reconciled.missing.join(', ')}`)
    assertEqual(reconciled.expected.expectedDetails, detailsBefore)
    assertEqual(reconciled.expected.expectedKeys, 2)
  } finally {
    await tmp.dispose()
  }
})

test('S4 reimport no-op: a fingerprint-only change with an identical mapped store updates meta atomically without a new revision', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    await writeV2Fixture(memoryDir)
    const first = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(first.ok, true, JSON.stringify(first))
    const beforeState = await openAndRead(root, config)
    const beforeDetails = JSON.stringify(beforeState.current.store.details)
    const beforeKeys = JSON.stringify(beforeState.current.store.keys)

    // Reformat one file (different bytes, identical parsed records → identical mapping).
    const sessionPath = join(memoryDir, 'sessions', 'session-a.json')
    const session = await readJson(sessionPath)
    await writeFile(sessionPath, `${JSON.stringify(session, null, 4)}\n\n`)
    const changedV2 = await readV2Store(memoryDir)
    const newFingerprint = v2Fingerprint(changedV2)
    assert(newFingerprint !== first.fingerprint, 'raw file rewrite changes the fingerprint')
    const dirtyBefore = await checkV2Dirty({ memoryDir, root, now: NOW + 1000 })
    assertEqual(dirtyBefore.dirty, true)
    assertEqual(dirtyBefore.changedFiles, ['sessions/session-a.json'])

    const reimported = await migrateV2Store({ memoryDir, root, config, now: NOW + 2000, reimport: true })
    assertEqual(reimported.ok, true, JSON.stringify(reimported))
    assertEqual(reimported.migrated, false)
    assertEqual(reimported.reimported, false)
    assertEqual(reimported.revision, 1, 'identical mapped store → no new revision')
    assertEqual(reimported.added, { details: 0, keys: 0, experiences: 0, capabilities: 0 })
    assertEqual(reimported.dirty, false)
    assertEqual(reimported.reconcile.ok, true)
    assertEqual(reimported.fingerprint, newFingerprint)

    const afterState = await openAndRead(root, config)
    assertEqual(afterState.revision, 1)
    assertEqual(afterState.revisions, [1])
    assertEqual(JSON.stringify(afterState.current.store.details), beforeDetails, 'store content unchanged')
    assertEqual(JSON.stringify(afterState.current.store.keys), beforeKeys, 'store content unchanged')
    assertEqual(afterState.meta.fingerprint, newFingerprint, 'fingerprint updated atomically')
    assertEqual(afterState.meta.fileHashes, snapshotHashes(changedV2))
    assertEqual(afterState.meta.revision, 1)
    const clean = await checkV2Dirty({ memoryDir, root, now: NOW + 3000 })
    assertEqual(clean.dirty, false)
    assertEqual(clean.recordedFingerprint, newFingerprint)

    const repeat = await migrateV2Store({ memoryDir, root, config, now: NOW + 4000, reimport: true })
    assertEqual(repeat.ok, true)
    assertEqual(repeat.migrated, false)
    assertEqual(repeat.reason, 'already-migrated')
    assertEqual(repeat.revision, 1)
    assertEqual(repeat.added, { details: 0, keys: 0, experiences: 0, capabilities: 0 })
  } finally {
    await tmp.dispose()
  }
})

// ---------------------------------------------------------------------------
// private-only skip rules + reconcile
// ---------------------------------------------------------------------------

test('S4 reconcile: private-only legacy entries are skipped by expected counts; migration succeeds without fabricating L3/L4', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    await mkdir(join(memoryDir, 'sessions'), { recursive: true })
    await writeFile(join(memoryDir, 'profile.json'), JSON.stringify({
      version: 1,
      updatedAt: BASE,
      sections: { identity: ['<private>hidden profile point</private>'] },
    }, null, 2))
    await writeFile(join(memoryDir, 'sessions', 'session-private.json'), JSON.stringify({
      sessionId: 'session-private',
      title: 'Only private content',
      memories: [{
        id: 'legacy-private',
        content: '<private>hidden memory content</private>',
        category: 'decision',
        createdAt: BASE,
        updatedAt: BASE,
      }],
      updatedAt: BASE,
    }, null, 2))

    const v2 = await readV2Store(memoryDir)
    const rawCounts = v2Counts(v2)
    assertEqual(rawCounts, {
      sessions: 1, memories: 1, globalEntries: 0, profilePoints: 1, corrections: 0,
      expectedDetails: 2, expectedKeys: 1, expectedExperiences: 0, expectedCapabilities: 0,
    }, 'exported v2Counts stays raw/unchanged')
    const mapped = mapV2ToV3(v2, { now: NOW, revision: 1 })
    assertEqual(mapped.details.length, 0, 'private-only memory is skipped by the mapper')
    assertEqual(mapped.keys.length, 0, 'private-only profile point is skipped by the mapper')
    assertEqual(validateStore(mapped, { config }).ok, true)

    const reconciled = reconcileV2Migration(v2, mapped)
    assertEqual(reconciled.ok, true, `${reconciled.errors.join('; ')} ${reconciled.missing.join(', ')}`)
    assertEqual(reconciled.expected, {
      ...rawCounts,
      expectedDetails: 0,
      expectedKeys: 0,
      expectedExperiences: 0,
      expectedCapabilities: 0,
    }, 'expected counts mirror mapper skip rules while keeping the v2Counts shape')
    assertEqual(reconciled.actual, { details: 0, keys: 0, experiences: 0, capabilities: 0 })

    // L3/L4 invention is still rejected.
    const fabricated = structuredClone(mapped)
    fabricated.experiences.push({ id: 'e_fabricated' })
    const bad = reconcileV2Migration(v2, fabricated)
    assertEqual(bad.ok, false)
    assert(bad.errors.includes('migration must not invent L3/L4 objects'), 'fabricated L3 is flagged')

    const result = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.migrated, true)
    assertEqual(result.revision, 0, 'nothing mapped to v3 → metadata-only migration, no empty generation')
    assertEqual(result.counts.details, 0)
    assertEqual(result.counts.keys, 0)
    assertEqual(result.reconcile.ok, true)
    assertEqual(result.dirty, false)
    const state = await openAndRead(root, config)
    assertEqual(state.revisions, [])
    assertEqual(state.current.store.details.length, 0)
    assertEqual(state.meta.fingerprint, v2Fingerprint(v2), 'fingerprint recorded atomically even with an empty mapped store')
    const dirty = await checkV2Dirty({ memoryDir, root, now: NOW + 1000 })
    assertEqual(dirty.dirty, false)
    assertEqual(dirty.migrated, true)
    assertEqual(dirty.recordedFingerprint, v2Fingerprint(v2))
    const again = await migrateV2Store({ memoryDir, root, config, now: NOW + 2000 })
    assertEqual(again.ok, true)
    assertEqual(again.migrated, false)
    assertEqual(again.reason, 'already-migrated')
    assertEqual(again.revision, 0)

    // Mixed store: private-only entries are skipped while normal ones migrate.
    const tmp2 = await makeTemp()
    try {
      const memoryDir2 = join(tmp2.dir, 'memory')
      const root2 = join(memoryDir2, 'v3')
      const config2 = normalizeConfig({ memoryDir: memoryDir2, v3Root: root2 })
      await mkdir(join(memoryDir2, 'sessions'), { recursive: true })
      await writeFile(join(memoryDir2, 'profile.json'), JSON.stringify({
        version: 1,
        updatedAt: BASE,
        sections: { identity: ['<private>hidden point</private>', 'visible profile point'] },
      }, null, 2))
      await writeFile(join(memoryDir2, 'sessions', 'session-mixed.json'), JSON.stringify({
        sessionId: 'session-mixed',
        title: 'Mixed session',
        memories: [
          { id: 'legacy-hidden', content: '<private>hidden</private>', category: 'decision', createdAt: BASE, updatedAt: BASE },
          { id: 'legacy-visible', content: 'Visible memory content.', category: 'decision', createdAt: BASE, updatedAt: BASE },
        ],
        updatedAt: BASE,
      }, null, 2))
      const mixedV2 = await readV2Store(memoryDir2)
      const mixedMapped = mapV2ToV3(mixedV2, { now: NOW, revision: 1 })
      // 1 visible memory + 1 visible profile operator-note detail
      assertEqual(mixedMapped.details.length, 2)
      assertEqual(mixedMapped.keys.length, 1)
      const mixedReconcile = reconcileV2Migration(mixedV2, mixedMapped)
      assertEqual(mixedReconcile.ok, true, `${mixedReconcile.errors.join('; ')} ${mixedReconcile.missing.join(', ')}`)
      assertEqual(mixedReconcile.expected.expectedDetails, 2)
      assertEqual(mixedReconcile.expected.expectedKeys, 1)
      const mixedMigration = await migrateV2Store({ memoryDir: memoryDir2, root: root2, config: config2, now: NOW })
      assertEqual(mixedMigration.ok, true, JSON.stringify(mixedMigration))
      assertEqual(mixedMigration.revision, 1)
      assertEqual(mixedMigration.counts.details, 2)
      assertEqual(mixedMigration.counts.keys, 1)
      assertEqual(mixedMigration.reconcile.ok, true)
    } finally {
      await tmp2.dispose()
    }
  } finally {
    await tmp.dispose()
  }
})

// ---------------------------------------------------------------------------
// concurrent write during reimport
// ---------------------------------------------------------------------------

test('S4 reimport concurrency: v2 changed after backup aborts with consistent backup, untouched current/meta, and dirty stays true', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    await writeV2Fixture(memoryDir)
    const first = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(first.ok, true, JSON.stringify(first))
    const fingerprintBefore = first.fingerprint
    const initial = await openAndRead(root, config)
    const snapshotStore = JSON.stringify(initial.current.store)
    const originalSessionRaw = await readFile(join(memoryDir, 'sessions', 'session-a.json'), 'utf8')

    // Dirty v2 state before the reimport attempt.
    await editSession(memoryDir, 'session-a', (session) => {
      session.title = 'Dirty state before reimport'
    })
    const dirtySnapshot = await readV2Store(memoryDir)
    const dirtySnapshotFingerprint = v2Fingerprint(dirtySnapshot)
    assert(dirtySnapshotFingerprint !== fingerprintBefore)

    const concurrentTitle = 'Concurrent write during reimport'
    const result = await migrateV2Store({
      memoryDir, root, config, now: NOW + 1000, reimport: true,
      __testHooks: {
        afterBackup: async () => {
          await editSession(memoryDir, 'session-a', (session) => {
            session.title = concurrentTitle
          })
        },
      },
    })
    assertEqual(result.ok, false, JSON.stringify(result))
    assertEqual(result.code, 'v2-changed-during-migration')
    assertEqual(result.migrated, false)
    assertEqual(result.revision, 1, 'current revision untouched')
    assertEqual(result.dirty, true)
    assert(typeof result.backupDir === 'string' && existsSync(result.backupDir))
    const backupMeta = await assertBackupHashesMatch(result.backupDir)
    assertEqual(backupMeta.fingerprint, dirtySnapshotFingerprint, 'backup corresponds to the snapshot taken before the concurrent write')
    const backedUpSession = await readJson(join(result.backupDir, 'sessions', 'session-a.json'))
    assertEqual(backedUpSession.title, 'Dirty state before reimport', 'backup is the pre-concurrent-write snapshot')
    assertEqual(await readFile(join(memoryDir, 'sessions', 'session-a.json'), 'utf8') !== originalSessionRaw, true)

    const state = await openAndRead(root, config)
    assertEqual(state.revision, 1)
    assertEqual(state.revisions, [1], 'no generation published by the aborted reimport')
    assertEqual(JSON.stringify(state.current.store), snapshotStore, 'store content untouched')
    assertEqual(state.meta.fingerprint, fingerprintBefore, 'migration meta untouched (not advanced to the dirty snapshot)')
    assertEqual(state.legacyFingerprint, fingerprintBefore)
    const dirtyAfter = await checkV2Dirty({ memoryDir, root, now: NOW + 1500 })
    assertEqual(dirtyAfter.dirty, true, 'live v2 is still dirty after the abort')
    assertEqual(dirtyAfter.recordedFingerprint, fingerprintBefore)
    assertEqual(dirtyAfter.changedFiles, ['sessions/session-a.json'])

    // Retry without concurrency: reimport now appends the concurrent state's variant.
    const retried = await migrateV2Store({ memoryDir, root, config, now: NOW + 2000, reimport: true })
    assertEqual(retried.ok, true, JSON.stringify(retried))
    assertEqual(retried.revision, 2)
    assertEqual(retried.added.details, 1)
    assertEqual(retried.dirty, false)
    const afterState = await openAndRead(root, config)
    const variant = afterState.current.store.details.find((detail) => detail.legacyVariant === true && detail.legacyId === 'legacy-a')
    assert(variant !== undefined)
    assertEqual(variant.title, concurrentTitle)
    assertEqual(afterState.revision, 2)
    const clean = await checkV2Dirty({ memoryDir, root, now: NOW + 2500 })
    assertEqual(clean.dirty, false)
  } finally {
    await tmp.dispose()
  }
})

// ---------------------------------------------------------------------------
// read-only / fresh store behavior preserved
// ---------------------------------------------------------------------------

test('S4 checkV2Dirty: read-only, never creates root/db, unrelated fresh v3 store is not reported migrated/dirty', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    await writeV2Fixture(memoryDir)

    let result = await checkV2Dirty({ memoryDir, root, now: NOW })
    assertEqual(result.dirty, false)
    assertEqual(result.migrated, false)
    assertEqual(result.recordedFingerprint, null)
    assertEqual(result.currentFingerprint, v2Fingerprint(await readV2Store(memoryDir)))
    assertEqual(existsSync(root), false, 'checkV2Dirty does not create the v3 root')
    assertEqual(existsSync(join(root, 'coordination.db')), false)

    // Fresh v3 store built independently: no migration manifest and no meta.
    const repo = await openRepository({ root, config })
    try {
      await repo.commit((draft) => {
        draft.details.push({
          id: 'd_fresh',
          layer: 'detail',
          schemaVersion: 3,
          title: 'fresh',
          content: 'fresh v3 content',
          kind: 'observation',
          status: 'recorded',
          scope: { level: 'global' },
          tags: [],
          createdAt: nowIso(NOW),
          createdRevision: 1,
          derivedFrom: [],
          generatedBy: { kind: 'operator', sessionId: null, dreamId: null },
          trust: 'standard',
          source: { actor: 'operator', at: nowIso(NOW) },
          contentHash: createHash('sha256').update('fresh v3 content', 'utf8').digest('hex'),
          evidenceGrade: 'checkpoint',
        })
      }, { baseRevision: 0, reason: 'seed', now: NOW })
    } finally {
      repo.close()
    }
    result = await checkV2Dirty({ memoryDir, root, now: NOW + 1000 })
    assertEqual(result.dirty, false, 'fresh v3 store is not falsely dirty')
    assertEqual(result.migrated, false)
    assertEqual(result.recordedFingerprint, null)
    assertEqual(result.revision, 1)
  } finally {
    await tmp.dispose()
  }
})

test('S4 profile text change: reimport supersedes the old active key (one active key per legacyId)', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const fixture = buildFixture()
    await writeV2Fixture(memoryDir, fixture)
    const config = normalizeConfig({ memoryDir, v3Root: root })
    const first = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(first.ok, true, JSON.stringify(first))

    const oldText = fixture.profile.sections.identity[0]
    const newText = '[identity] legacy profile point zero CHANGED (synthetic)'
    fixture.profile.sections.identity[0] = newText
    fixture.profile.updatedAt = BASE + 10_000
    await writeV2Fixture(memoryDir, fixture)

    const reimported = await migrateV2Store({ memoryDir, root, config, now: NOW + 2000, reimport: true })
    assertEqual(reimported.ok, true, JSON.stringify(reimported))
    assertEqual(reimported.reimported, true)
    assertEqual(reimported.updatedKeys, 1, 'one stale active profile key must be superseded')
    const repo = await openRepository({ root, config })
    try {
      const current = await repo.readCurrent()
      const profileKeys = current.store.keys.filter((key) => key.kind === 'profile')
      const oldKey = profileKeys.find((key) => key.statement === oldText)
      const newKey = profileKeys.find((key) => key.statement === newText)
      assert(oldKey !== undefined, 'old key should remain for audit (not deleted)')
      assert(newKey !== undefined, 'new profile key should be added')
      assertEqual(oldKey.status, 'superseded', 'old active key must not stay active beside the new one')
      assertEqual(oldKey.supersededBy, newKey.id)
      assertEqual(newKey.status, 'active')
      const activeForLegacy = profileKeys.filter((key) => key.status === 'active' && key.legacyId === 'profile:identity:0')
      assertEqual(activeForLegacy.length, 1)
      assertEqual(activeForLegacy[0].id, newKey.id)
      assertEqual(validateStore(current.store, { config }).ok, true)
      assertEqual(reconcileV2Migration(fixture, current.store).ok, true)
    } finally {
      repo.close()
    }
    const dirty = await checkV2Dirty({ memoryDir, root, now: NOW + 3000 })
    assertEqual(dirty.dirty, false)
    // repeating the same reimport must not add another key/revision
    const again = await migrateV2Store({ memoryDir, root, config, now: NOW + 4000, reimport: true })
    assertEqual(again.ok, true, JSON.stringify(again))
    assertEqual(again.reimported, false)
    assertEqual(again.added.keys, 0)
    assertEqual(again.revision, reimported.revision)
  } finally {
    await tmp.dispose()
  }
})
