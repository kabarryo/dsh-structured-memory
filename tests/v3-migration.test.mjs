/**
 * v3 migration (v2 -> v3) + transfer (format 2 export/import, v2 export
 * compatibility) tests. All data is synthetic and lives in temp dirs; the live
 * ~/.dsh store is never touched.
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, assert, assertEqual } from './lib/harness.mjs'
import { normalizeConfig } from '../src/config.js'
import {
  readV2Store, isV2StorePresent, v2Fingerprint, mapV2ToV3, migrateV2Store,
  checkV2Dirty, v2Counts, reconcileV2Migration,
} from '../src/store/migration-v2.js'
import {
  validateStore, evidenceFor, getRecord, emptyStore,
} from '../src/schema/invariants.js'
import {
  hashNormalizedText, sha256Hex,
} from '../src/schema/privacy.js'
import {
  makeDetail, makeKey, makeExperience, makeCapability, computeContextKey,
} from '../src/schema/layers.js'
import { stableStringify, nowIso } from '../src/util.js'
import { openRepository } from '../src/store/repository.js'
import { buildExportBundle as buildV2ExportBundle } from '../legacy/v2.js'
import {
  exportBundle, exportToFile, parseExportBundle, parseV2ExportBundle, importBundle,
  importV2Bundle, EXPORT_FORMAT, EXPORT_KIND,
} from '../src/transfer.js'

const BASE = Date.UTC(2026, 10, 1, 10, 0, 0)
const NOW = BASE + 60_000

async function makeTemp(prefix = 'dsm-v3-mig-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  return { dir, dispose: () => rm(dir, { recursive: true, force: true }) }
}

// ---------------------------------------------------------------------------
// synthetic v2 fixture: 22 sessions / 22 memories / 33 profile points /
// 22 global entries / 2 corrections (the real install's shape, synthetic data)
// ---------------------------------------------------------------------------

const PROFILE_COUNTS = { identity: 1, work: 2, personal: 2, technical: 19, style: 9 }
const SESSION_CATEGORIES = ['decision', 'bugfix', 'security', 'preference', 'project', 'general']

function buildV2Fixture() {
  const sections = {}
  let pointIndex = 0
  for (const [section, count] of Object.entries(PROFILE_COUNTS)) {
    sections[section] = Array.from({ length: count }, (_, i) => {
      const text = `[${section}] legacy profile point ${pointIndex} about the user (synthetic): value ${i}`
      pointIndex += 1
      return text
    })
  }
  const profile = { version: 1, updatedAt: BASE + 3000, source: 'synthetic-v2-fixture', sections }

  const sessions = []
  for (let i = 0; i < 22; i++) {
    const sid = `session-s${String(i + 1).padStart(2, '0')}`
    const category = SESSION_CATEGORIES[i % SESSION_CATEGORIES.length]
    const createdAt = BASE + i * 1000
    const memory = {
      id: `legacy-memory-${String(i + 1).padStart(2, '0')}`,
      content: `Legacy session ${i + 1} conclusion: the v2 store kept one summary per session (synthetic ${sid}).`,
      category,
      createdAt,
      updatedAt: createdAt + 500,
      mergedCount: 1,
    }
    if (i % 4 === 0) memory.files = [{ path: `src/module-${i + 1}.js`, action: 'modified' }]
    sessions.push({
      sessionId: sid,
      title: `Legacy session title ${String(i + 1).padStart(2, '0')}`,
      summary: null,
      memories: [memory],
      updatedAt: createdAt + 500,
      origin: { lastWriter: sid },
    })
  }

  const global = sessions.map((session, i) => ({
    id: `g-${String(i + 1).padStart(2, '0')}`,
    sessionId: session.sessionId,
    title: `Global index title ${String(i + 1).padStart(2, '0')}`,
    keyPoints: `Global index key point ${i + 1} for ${session.sessionId}.`,
    keywords: [],
    lastActivity: BASE + i * 1000 + 800,
    category: SESSION_CATEGORIES[i % SESSION_CATEGORIES.length],
  }))

  const corrections = [
    {
      at: BASE + 9000,
      sessionId: 'session-s01',
      trigger: 'correction',
      evidence: '实时复核后更正：先前的摘要结论已经过期，以新的决定为准。',
      supersedes: ['old conclusion that no longer holds'],
      removedLines: 1,
      beforeChars: 120,
      afterChars: 90,
      snapshot: 'memory-backup/corrections/example.json',
      correctingSession: 'session-s22',
    },
    {
      at: BASE + 9500,
      sessionId: 'session-s02',
      trigger: 'user-request',
      evidence: '',
      supersedes: ['stale fragment'],
      removedLines: 1,
      beforeChars: 80,
      afterChars: 70,
      snapshot: null,
      correctingSession: 'session-s22',
    },
  ]

  return { profile, global, sessions, corrections }
}

async function writeV2Fixture(memoryDir, fixture = buildV2Fixture()) {
  await mkdir(join(memoryDir, 'sessions'), { recursive: true })
  await writeFile(join(memoryDir, 'profile.json'), JSON.stringify(fixture.profile, null, 2))
  await writeFile(join(memoryDir, 'global.json'), JSON.stringify(fixture.global, null, 2))
  await writeFile(join(memoryDir, 'corrections-log.json'), JSON.stringify(fixture.corrections, null, 2))
  for (const session of fixture.sessions) {
    await writeFile(join(memoryDir, 'sessions', `${session.sessionId}.json`), JSON.stringify(session, null, 2))
  }
  return fixture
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

// ---------------------------------------------------------------------------
// migration tests
// ---------------------------------------------------------------------------

test('v2 fixture: readV2Store reads 22 sessions, 22 memories, 33 profile points, 22 globals, corrections', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    assertEqual(isV2StorePresent(memoryDir), false, 'missing dir is not a v2 store')
    await mkdir(memoryDir, { recursive: true })
    assertEqual(isV2StorePresent(memoryDir), false, 'empty dir is not a v2 store')
    const fixture = await writeV2Fixture(memoryDir)
    assertEqual(isV2StorePresent(memoryDir), true)

    const v2 = await readV2Store(memoryDir)
    assertEqual(v2.sessions.length, 22)
    assertEqual(v2.sessions.reduce((n, s) => n + s.memories.length, 0), 22)
    assertEqual(Object.values(v2.profile.sections).reduce((n, p) => n + p.length, 0), 33)
    assertEqual(v2.global.length, 22)
    assertEqual(v2.corrections.length, 2)
    assertEqual(v2.files.length, 1 + 1 + 22 + 1, 'profile + global + 22 sessions + corrections')
    for (const file of v2.files) {
      assert(typeof file.sha256 === 'string' && file.sha256.length === 64, 'file hash recorded')
      assert(existsSync(file.path), 'file stat path exists')
    }
    assertEqual(v2Counts(v2), {
      sessions: 22, memories: 22, globalEntries: 22, profilePoints: 33, corrections: 2,
      expectedDetails: 79, expectedKeys: 33, expectedExperiences: 0, expectedCapabilities: 0,
    })

    // fingerprint is stable across reads and changes when any file changes
    const fp1 = v2Fingerprint(v2)
    const fp2 = v2Fingerprint(await readV2Store(memoryDir))
    assertEqual(fp1, fp2)
    assert(/^[0-9a-f]{64}$/.test(fp1))
    const sessionPath = join(memoryDir, 'sessions', 'session-s03.json')
    const original = JSON.parse(await readFile(sessionPath, 'utf8'))
    original.memories[0].content += ' (updated by an old v2 process)'
    await writeFile(sessionPath, JSON.stringify(original, null, 2))
    const fp3 = v2Fingerprint(await readV2Store(memoryDir))
    assert(fp3 !== fp1, 'fingerprint must change when a v2 file changes')
    assertEqual(fixture.sessions.length, 22)
  } finally {
    await tmp.dispose()
  }
})

test('mapV2ToV3: counts, legacy fields, content hashes, active profile keys, one legacy-profile family', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const fixture = await writeV2Fixture(memoryDir)
    const v2 = await readV2Store(memoryDir)
    const config = normalizeConfig({ memoryDir, v3Root: join(memoryDir, 'v3') })
    const store = mapV2ToV3(v2, { now: NOW, revision: 1 })

    assertEqual(store.details.length, 79)
    assertEqual(store.keys.length, 33)
    assertEqual(store.experiences.length, 0)
    assertEqual(store.capabilities.length, 0)
    assertEqual(store.suppressions.length, 0)

    const validation = validateStore(store, { config })
    assertEqual(validation.ok, true, `mapped store must validate: ${validation.errors.map((e) => `${e.code}:${e.message}`).join('; ')}`)

    // --- session memories -> L1 checkpoint details ---------------------------
    const byLegacyId = new Map(store.details.map((detail) => [detail.legacyId, detail]))
    const kindByCategory = { decision: 'decision', bugfix: 'outcome', security: 'constraint', preference: 'observation', project: 'observation', general: 'observation' }
    fixture.sessions.forEach((session, i) => {
      const memory = session.memories[0]
      const detail = byLegacyId.get(memory.id)
      assert(detail !== undefined, `memory ${memory.id} mapped`)
      assertEqual(detail.layer, 'detail')
      assertEqual(detail.kind, kindByCategory[memory.category], `category ${memory.category} -> detail kind`)
      assert(detail.tags.includes(memory.category), 'legacy category kept in tags')
      assertEqual(detail.evidenceGrade, 'checkpoint')
      assertEqual(detail.legacySummary, true)
      assertEqual(detail.legacyId, memory.id)
      assertEqual(detail.source.sessionId, session.sessionId)
      assertEqual(detail.source.actor, 'import')
      assertEqual(detail.source.at, nowIso(memory.updatedAt))
      assertEqual(detail.scope, { level: 'global' })
      assertEqual(detail.derivedFrom, [])
      assertEqual(detail.contentHash, sha256Hex(detail.content))
      assertEqual(detail.trust, 'standard')
      assertEqual(detail.status, 'recorded')
      assertEqual(detail.generatedBy.kind, 'migration')
      if (i % 4 === 0) assertEqual(detail.files, [{ path: `src/module-${i + 1}.js`, action: 'modified' }], 'v2 files preserved')
    })

    // --- global entries -> L1 summary hints -----------------------------------
    const global0 = fixture.global[0]
    const gdetail = byLegacyId.get(`global:${global0.id}`)
    assert(gdetail !== undefined, 'global entry mapped')
    assertEqual(gdetail.kind, 'observation')
    assertEqual(gdetail.evidenceGrade, 'checkpoint')
    assertEqual(gdetail.legacySummary, true)
    assertEqual(gdetail.source.sessionId, global0.sessionId)
    assertEqual(gdetail.source.actor, 'import')
    assert(gdetail.content.includes(global0.title) && gdetail.content.includes(global0.keyPoints), 'global content from title+keyPoints')
    assertEqual(store.details.filter((d) => String(d.legacyId).startsWith('global:')).length, 22)

    // --- profile points -> operator-note L1 + active L2 profile key -----------
    const profileDetails = store.details.filter((d) => d.legacyProfile === true)
    assertEqual(profileDetails.length, 33)
    for (const detail of profileDetails) {
      assertEqual(detail.kind, 'operator-note')
      assertEqual(detail.evidenceGrade, 'checkpoint')
      assertEqual(detail.legacySourceFamily, 'legacy-profile')
      assertEqual(detail.source.actor, 'operator')
      assertEqual(detail.source.sessionId, 'legacy-profile')
      assertEqual(detail.trust, 'standard')
      assertEqual(detail.scope, { level: 'global' })
    }
    for (const family of new Set(profileDetails.map((d) => d.source.sessionId))) assertEqual(family, 'legacy-profile')
    for (const detail of profileDetails) {
      assertEqual(evidenceFor(store, 'detail', detail.id).families[0], 'legacy-profile')
    }

    const profileKeys = store.keys.filter((k) => k.kind === 'profile')
    assertEqual(profileKeys.length, 33)
    assertEqual(profileKeys.filter((k) => k.status === 'active').length, 33)
    let profilePointIndex = 0
    for (const [section, points] of Object.entries(fixture.profile.sections)) {
      for (let sectionIndex = 0; sectionIndex < points.length; sectionIndex++) {
        const point = points[sectionIndex]
        const key = profileKeys[profilePointIndex]
        assertEqual(key.layer, 'key')
        assertEqual(key.statement, point)
        assertEqual(key.profileSection, section)
        assertEqual(key.kind, 'profile')
        assertEqual(key.status, 'active')
        assertEqual(key.migrationAccepted, true)
        assertEqual(key.legacyComposite, true)
        assertEqual(key.trust, 'standard')
        assertEqual(key.importance, 4)
        assertEqual(key.scope, { level: 'global' })
        assertEqual(key.derivedFrom.length, 1)
        assertEqual(key.legacyId, `profile:${section}:${sectionIndex}`)
        const linked = getRecord(store, 'detail', key.derivedFrom[0])
        assert(linked !== null && linked.legacyProfile === true, 'key derives from its operator-note detail')
        assertEqual(linked.content, point)
        profilePointIndex += 1
      }
    }

    // --- profile details all share one family; they never count as primary ----
    const families = new Set(profileDetails.map((detail) => detailSourceFamilyOf(detail)))
    assertEqual([...families], ['legacy-profile'], 'all 33 migrated profile points are one source family')
    for (const key of profileKeys) {
      const evidence = evidenceFor(store, 'key', key.id)
      assertEqual(evidence.families, ['legacy-profile'])
      assertEqual(evidence.primaryFamilies, [])
      assertEqual(evidence.primaryDetails.length, 0)
      assertEqual(evidence.checkpointOnly, true)
    }

    // legacy profile can never satisfy the L3 independent-family threshold
    const clone = structuredClone(store)
    const context = { scopeKey: 'global', family: 'profile-claims' }
    const badL3 = makeExperience({
      title: 'legacy-profile only experience',
      situation: 'when relying on old profile points',
      insight: 'migrated profile points should not count as independent sources',
      outcome: 'validation must reject this active experience',
      limits: 'always',
      context: { ...context, contextKey: computeContextKey('global', 'profile-claims') },
      derivedFrom: [profileKeys[0].id, profileKeys[1].id],
      status: 'active',
      trust: 'standard',
    }, { revision: 1, now: NOW })
    clone.experiences.push(badL3)
    const badValidation = validateStore(clone, { config })
    assertEqual(badValidation.ok, false, 'L3 from only legacy-profile keys must not be active-valid')
    assert(badValidation.errors.some((error) => error.code === 'l3-insufficient-families'), 'error is l3-insufficient-families')
    void fixture

    // --- corrections -> extra L1 correction details ---------------------------
    const correctionDetails = store.details.filter((d) => d.kind === 'correction')
    assertEqual(correctionDetails.length, 2)
    for (const detail of correctionDetails) {
      assertEqual(detail.evidenceGrade, 'checkpoint')
      assert(String(detail.legacyId).startsWith('correction:'))
      assertEqual(detail.source.actor, 'operator')
      assertEqual(detail.trust, 'standard')
    }
    const firstCorrection = correctionDetails.find((d) => d.legacyId === 'correction:0:' + fixture.corrections[0].at)
    assert(firstCorrection !== undefined, 'correction legacyId format')
    assert(firstCorrection.content.includes(fixture.corrections[0].evidence), 'correction evidence preserved')
    assert(Array.isArray(firstCorrection.corrects) && firstCorrection.corrects.length === 1, 'correction points at the corrected session memory detail')
    assertEqual(getRecord(store, 'detail', firstCorrection.corrects[0]).legacyId, fixture.sessions[0].memories[0].id)
    const secondCorrection = correctionDetails.find((d) => d.legacyId === 'correction:1:' + fixture.corrections[1].at)
    assert(secondCorrection.content.includes('stale fragment'), 'supersedes fragments preserved when evidence is empty')

    // full reconciliation helper
    const reconciled = reconcileV2Migration(v2, store)
    assertEqual(reconciled.ok, true, `reconciliation: ${reconciled.errors.join('; ')} ${reconciled.missing.join(', ')}`)
    assertEqual(reconciled.actual, { details: 79, keys: 33, experiences: 0, capabilities: 0 })
    // old profile fits the L2 injection cap (6642 B in the real install)
    const profileBytes = Buffer.byteLength(profileKeys.map((k) => k.statement).join('\n'), 'utf8')
    assert(profileBytes < config.budgets.caps.key, `migrated profile fits the L2 cap (${profileBytes} < ${config.budgets.caps.key})`)
  } finally {
    await tmp.dispose()
  }
})

function detailSourceFamilyOf(detail) {
  // mirrors invariants.detailSourceFamily without importing a private helper
  if (detail.legacyProfile === true || detail.legacySourceFamily === 'legacy-profile') return 'legacy-profile'
  if (typeof detail.source?.sessionId === 'string') return `session:${detail.source.sessionId}`
  return 'unknown'
}

test('mapV2ToV3 is deterministic across calls (stable ids, independent of now/revision)', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    await writeV2Fixture(memoryDir)
    const v2 = await readV2Store(memoryDir)
    const a = mapV2ToV3(v2, { now: NOW, revision: 1 })
    const b = mapV2ToV3(v2, { now: NOW + 999_999, revision: 7 })
    assertEqual(a.details.map((d) => d.id), b.details.map((d) => d.id), 'detail ids deterministic')
    assertEqual(a.keys.map((k) => k.id), b.keys.map((k) => k.id), 'key ids deterministic')
    assertEqual(new Set(a.details.map((d) => d.id)).size, a.details.length, 'detail ids unique')
    assertEqual(new Set(a.keys.map((k) => k.id)).size, a.keys.length, 'key ids unique')
    assertEqual(a.details[0].id, b.details[0].id)
    // no duplicate ids across layers
    const all = [...a.details, ...a.keys].map((r) => r.id)
    assertEqual(new Set(all).size, all.length)
    assertEqual(mapV2ToV3({}, { now: NOW }).details.length, 0, 'empty v2 maps to an empty store')
  } finally {
    await tmp.dispose()
  }
})

test('migrateV2Store: backs up v2 files first, commits rev 1 from empty, reconciles and stores fingerprint', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const fixture = await writeV2Fixture(memoryDir)
    const config = normalizeConfig({ memoryDir, v3Root: root })
    const before = await readV2Store(memoryDir)
    const fingerprint = v2Fingerprint(before)

    const result = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(result.ok, true, JSON.stringify(result))
    assertEqual(result.migrated, true)
    assertEqual(result.revision, 1)
    assertEqual(result.fingerprint, fingerprint)
    assertEqual(result.counts.details, 79)
    assertEqual(result.counts.keys, 33)
    assertEqual(result.counts.sessions, 22)
    assertEqual(result.counts.memories, 22)
    assertEqual(result.counts.profilePoints, 33)
    assertEqual(result.counts.globalEntries, 22)
    assertEqual(result.counts.corrections, 2)
    assertEqual(result.counts.experiences, 0)
    assertEqual(result.counts.capabilities, 0)

    // backup exists under <root>/backups/v2-<timestamp>/ with every v2 file
    assert(typeof result.backupDir === 'string' && result.backupDir.startsWith(join(root, 'backups', 'v2-')), 'backup dir is <root>/backups/v2-<timestamp>')
    assert(existsSync(result.backupDir), 'backup directory exists')
    const backedUp = await listFilesRecursive(result.backupDir)
    assert(backedUp.includes('profile.json'))
    assert(backedUp.includes('global.json'))
    assert(backedUp.includes('corrections-log.json'))
    assertEqual(backedUp.filter((name) => name.startsWith('sessions/')).length, 22)
    const backupMeta = JSON.parse(await readFile(join(result.backupDir, 'backup.json'), 'utf8'))
    assertEqual(backupMeta.kind, 'v2-backup')
    assertEqual(backupMeta.fingerprint, fingerprint)
    assertEqual(backupMeta.revision, 0)
    assertEqual(JSON.parse(await readFile(join(result.backupDir, 'profile.json'), 'utf8')).sections.identity.length, 1)

    // v2 source files are untouched (read-only migration)
    assertEqual(v2Fingerprint(await readV2Store(memoryDir)), fingerprint, 'v2 files unchanged by migration')

    // v3 current is the migrated store, fully valid
    const repo = await openRepository({ root, config })
    try {
      const current = await repo.readCurrent()
      assertEqual(current.revision, 1)
      assertEqual(current.manifest.revision, 1)
      assertEqual(current.manifest.createdBy, 'migration')
      assertEqual(current.manifest.reason, 'migration:v2')
      assertEqual(current.store.details.length, 79)
      assertEqual(current.store.keys.length, 33)
      assertEqual(validateStore(current.store, { config }).ok, true)
      const stored = repo.coordination.getMeta('v2_migration', null)
      assert(stored !== null && stored.fingerprint === fingerprint, 'v2 fingerprint stored in coordination meta')
      assertEqual(repo.coordination.getMeta('v2_fingerprint', null), fingerprint)

      // every session memory + profile point is retrievable by legacy id
      const legacyKeys = new Set(current.store.keys.map((k) => k.legacyId))
      for (const point of Object.values(fixture.profile.sections).flat()) {
        assert([...legacyKeys].some((legacyId) => legacyId !== undefined && current.store.keys.some((k) => k.legacyId === legacyId && k.statement === point)), 'profile point retrievable')
      }
      assertEqual(current.store.keys.filter((k) => k.status === 'active').length, 33, 'migrated profile is active immediately')

      // dirty check right after migration: clean
      const dirty = await checkV2Dirty({ memoryDir, root, now: NOW })
      assertEqual(dirty.dirty, false)
      assertEqual(dirty.recordedFingerprint, fingerprint)
      assertEqual(dirty.currentFingerprint, fingerprint)
      assertEqual(dirty.changedFiles, [])
      assertEqual(dirty.migrated, true)
    } finally {
      repo.close()
    }
  } finally {
    await tmp.dispose()
  }
})

test('migrateV2Store: a second run is idempotent (same revision, no new backup, no store change)', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    await writeV2Fixture(memoryDir)
    const config = normalizeConfig({ memoryDir, v3Root: root })
    const first = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(first.ok, true)
    assertEqual(first.migrated, true)
    const backupsBefore = (await readdir(join(root, 'backups'))).sort()

    let repo = await openRepository({ root, config })
    const beforeStore = JSON.stringify((await repo.readCurrent()).store)
    repo.close()

    const second = await migrateV2Store({ memoryDir, root, config, now: NOW + 5000 })
    assertEqual(second.ok, true)
    assertEqual(second.migrated, false)
    assertEqual(second.reason, 'already-migrated')
    assertEqual(second.revision, 1)
    assertEqual(second.dirty, false)
    assertEqual(second.backupDir, first.backupDir, 'existing backup reported')

    const backupsAfter = (await readdir(join(root, 'backups'))).sort()
    assertEqual(backupsAfter, backupsBefore, 'no extra migration backup on repeat')
    repo = await openRepository({ root, config })
    try {
      const current = await repo.readCurrent()
      assertEqual(current.revision, 1, 'no new revision created')
      assertEqual(JSON.stringify(current.store), beforeStore, 'store unchanged')
      assertEqual(await repo.listRevisions(), [1])
    } finally {
      repo.close()
    }
    const third = await migrateV2Store({ memoryDir, root, config, now: NOW + 9000 })
    assertEqual(third.reason, 'already-migrated')
    assertEqual(third.revision, 1)
  } finally {
    await tmp.dispose()
  }
})

test('checkV2Dirty: writes from an old v2 process after cutover are detected; migration refuses; user reimport appends', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const fixture = await writeV2Fixture(memoryDir)
    const config = normalizeConfig({ memoryDir, v3Root: root })
    const first = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(first.migrated, true)

    // an old v2 process writes after cutover: mutate session-s03 + add session-s23
    const sessionPath = join(memoryDir, 'sessions', 'session-s03.json')
    const session3 = JSON.parse(await readFile(sessionPath, 'utf8'))
    session3.memories[0].content = 'Rewritten by an old v2 process after cutover (synthetic).'
    session3.updatedAt = NOW + 1000
    await writeFile(sessionPath, JSON.stringify(session3, null, 2))
    await writeFile(join(memoryDir, 'sessions', 'session-s23.json'), JSON.stringify({
      sessionId: 'session-s23',
      title: 'New session written after cutover',
      memories: [{ id: 'legacy-memory-23', content: 'A brand new v2 memory after cutover.', category: 'decision', createdAt: NOW, updatedAt: NOW }],
      updatedAt: NOW,
    }, null, 2))
    // a global rewrite also counts
    const globalPath = join(memoryDir, 'global.json')
    const globalEntries = JSON.parse(await readFile(globalPath, 'utf8'))
    globalEntries.push({ id: 'g-23', sessionId: 'session-s23', title: 'Global 23', keyPoints: 'new after cutover', category: 'decision', lastActivity: NOW })
    await writeFile(globalPath, JSON.stringify(globalEntries, null, 2))

    const dirty = await checkV2Dirty({ memoryDir, root, now: NOW + 2000 })
    assertEqual(dirty.dirty, true)
    assert(dirty.currentFingerprint !== dirty.recordedFingerprint)
    assert(dirty.changedFiles.includes('sessions/session-s03.json'), 'changed session flagged')
    assert(dirty.changedFiles.includes('sessions/session-s23.json'), 'added session flagged')
    assert(dirty.changedFiles.includes('global.json'), 'changed global flagged')
    assertEqual(dirty.changedFiles.includes('profile.json'), false, 'untouched profile not flagged')
    assertEqual(dirty.migrated, true)

    // default migration refuses to silently ignore the diff, current unchanged
    const refused = await migrateV2Store({ memoryDir, root, config, now: NOW + 2000 })
    assertEqual(refused.ok, true)
    assertEqual(refused.migrated, false)
    assertEqual(refused.reason, 'v2-dirty-after-cutover')
    assertEqual(refused.dirty, true)
    assertEqual(refused.revision, 1)
    assert(refused.changedFiles.includes('sessions/session-s23.json'))

    let repo = await openRepository({ root, config })
    assertEqual((await repo.readCurrent()).revision, 1, 'dirty v2 files are not auto-imported')
    assertEqual((await repo.readCurrent()).store.details.length, 79)
    repo.close()

    // after explicit user confirmation, reimport appends only the new records
    const reimported = await migrateV2Store({ memoryDir, root, config, now: NOW + 3000, reimport: true })
    assertEqual(reimported.ok, true, JSON.stringify(reimported))
    assertEqual(reimported.migrated, true)
    assertEqual(reimported.reimported, true)
    assertEqual(reimported.revision, 2)
    assertEqual(reimported.added.details, 3, 'new session memory + new global entry + rewritten memory content')
    assertEqual(reimported.added.keys, 0)
    assert(existsSync(reimported.backupDir), 'reimport backed up the changed v2 state first')

    const after = await checkV2Dirty({ memoryDir, root, now: NOW + 4000 })
    assertEqual(after.dirty, false)
    assertEqual(after.recordedFingerprint, after.currentFingerprint)

    repo = await openRepository({ root, config })
    try {
      const current = await repo.readCurrent()
      assertEqual(current.revision, 2)
      assertEqual(current.store.details.length, 82)
      assertEqual(current.store.keys.length, 33)
      assertEqual(validateStore(current.store, { config }).ok, true)
      assert(current.store.details.some((d) => d.content === 'A brand new v2 memory after cutover.'))
      assert(current.store.details.some((d) => d.legacyId === 'legacy-memory-23'))
    } finally {
      repo.close()
    }
    void fixture
  } finally {
    await tmp.dispose()
  }
})

test('migrateV2Store: failure never advances current (unreadable v2 on first run; corrupted reimport keeps rev 1)', async () => {
  const tmp = await makeTemp()
  try {
    // --- first-run failure: malformed session JSON ---------------------------
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    await writeV2Fixture(memoryDir)
    const config = normalizeConfig({ memoryDir, v3Root: root })
    await writeFile(join(memoryDir, 'sessions', 'session-s05.json'), '{ this is not json')
    const failed = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(failed.ok, false)
    assertEqual(failed.migrated, false)
    assertEqual(failed.code, 'v2-unreadable')
    assert(failed.error.includes('session-s05.json'))
    let repo = await openRepository({ root, config })
    assertEqual(await repo.currentRevision(), 0, 'first-run failure: current stays at revision 0')
    assertEqual((await repo.readCurrent()).store.details.length, 0)
    assertEqual(await repo.listRevisions(), [])
    repo.close()

    // --- successful migration to rev 1, then a broken reimport attempt --------
    const tmp2 = await makeTemp()
    try {
      const memoryDir2 = join(tmp2.dir, 'memory')
      const root2 = join(memoryDir2, 'v3')
      await writeV2Fixture(memoryDir2)
      const config2 = normalizeConfig({ memoryDir: memoryDir2, v3Root: root2 })
      const first = await migrateV2Store({ memoryDir: memoryDir2, root: root2, config: config2, now: NOW })
      assertEqual(first.ok, true)
      assertEqual(first.revision, 1)
      repo = await openRepository({ root: root2, config: config2 })
      const snapshot = JSON.stringify((await repo.readCurrent()).store)
      repo.close()

      // dirty the v2 store with unreadable JSON, then try a confirmed reimport
      await writeFile(join(memoryDir2, 'sessions', 'session-s08.json'), 'not-json-at-all')
      const failedReimport = await migrateV2Store({ memoryDir: memoryDir2, root: root2, config: config2, now: NOW + 1000, reimport: true })
      assertEqual(failedReimport.ok, false)
      assertEqual(failedReimport.migrated, false)
      assertEqual(failedReimport.code, 'v2-unreadable')
      repo = await openRepository({ root: root2, config: config2 })
      try {
        const current = await repo.readCurrent()
        assertEqual(current.revision, 1, 'failed reimport keeps current revision')
        assertEqual(JSON.stringify(current.store), snapshot, 'failed reimport leaves current content intact')
        assertEqual(validateStore(current.store, { config: config2 }).ok, true)
        assertEqual(await repo.listRevisions(), [1], 'no new generation published')
      } finally {
        repo.close()
      }
    } finally {
      await tmp2.dispose()
    }
  } finally {
    await tmp.dispose()
  }
})

test('migrateV2Store: a non-empty v3 store not created by migration is never overwritten', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    await writeV2Fixture(memoryDir)
    const config = normalizeConfig({ memoryDir, v3Root: root })
    const repo = await openRepository({ root, config })
    try {
      await repo.commit((draft) => {
        draft.details.push(makeDetail({
          title: 'fresh v3 note', content: 'fresh v3 note that already exists', kind: 'observation',
          scope: { level: 'global' }, tags: [], trust: 'standard', evidenceGrade: 'checkpoint',
          source: { actor: 'operator', at: nowIso(NOW) },
        }, { revision: 1, now: NOW }))
      }, { baseRevision: 0, reason: 'seed', now: NOW })
    } finally {
      repo.close()
    }
    const result = await migrateV2Store({ memoryDir, root, config, now: NOW })
    assertEqual(result.ok, false)
    assertEqual(result.migrated, false)
    assertEqual(result.code, 'v3-already-initialized')
    assertEqual(result.revision, 1)
    const check = await openRepository({ root, config })
    try {
      const current = await check.readCurrent()
      assertEqual(current.revision, 1)
      assertEqual(current.store.details.length, 1, 'existing v3 content untouched')
      assertEqual(current.store.keys.length, 0)
    } finally {
      check.close()
    }
    // and checkV2Dirty without any recorded migration fingerprint is not dirty
    const dirty = await checkV2Dirty({ memoryDir, root, now: NOW })
    assertEqual(dirty.dirty, false)
    assertEqual(dirty.recordedFingerprint, null)
    assertEqual(dirty.migrated, false)
  } finally {
    await tmp.dispose()
  }
})

test('checkV2Dirty on an unmigrated / missing v2 store is clean and read-only', async () => {
  const tmp = await makeTemp()
  try {
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    let result = await checkV2Dirty({ memoryDir, root, now: NOW })
    assertEqual(result.dirty, false)
    assertEqual(result.currentFingerprint, null)
    assertEqual(result.recordedFingerprint, null)
    assertEqual(result.changedFiles, [])
    assertEqual(existsSync(root), false, 'checkV2Dirty does not create the v3 root')
    await writeV2Fixture(memoryDir)
    result = await checkV2Dirty({ memoryDir, root, now: NOW })
    assertEqual(result.dirty, false)
    assertEqual(result.migrated, false)
    assert(typeof result.currentFingerprint === 'string' && result.currentFingerprint.length === 64)
    assertEqual(result.recordedFingerprint, null)
    assertEqual(existsSync(join(root, 'coordination.db')), false, 'checkV2Dirty opens nothing when no db exists')
    void config
  } finally {
    await tmp.dispose()
  }
})

// ---------------------------------------------------------------------------
// v2 export compatibility (format 1)
// ---------------------------------------------------------------------------

function v2ExportFromFixture(fixture) {
  return buildV2ExportBundle({
    version: '2.22.0',
    profile: fixture.profile,
    entries: fixture.global,
    sessions: fixture.sessions,
    options: {},
    at: NOW,
  })
}

test('v2 export bundle: parseV2ExportBundle verifies checksum; parseExportBundle rejects it as wrong format', async () => {
  const fixture = buildV2Fixture()
  const v2bundle = v2ExportFromFixture(fixture)
  assertEqual(v2bundle.kind, EXPORT_KIND)
  assertEqual(v2bundle.format, 1)
  const text = JSON.stringify(v2bundle)

  const parsed = parseV2ExportBundle(text)
  assertEqual(parsed.ok, true)
  assertEqual(parsed.format, 1)
  assertEqual(parsed.bundle.sessions.length, 22)
  assertEqual(parsed.bundle.global.length, 22)

  // v3 parser rejects the v2 file with a clear wrong-format error
  const wrong = parseExportBundle(text)
  assertEqual(wrong.ok, false)
  assertEqual(wrong.code, 'wrong-format')

  // tampering fails the v2 checksum
  const tampered = JSON.parse(text)
  tampered.sessions[0].memories[0].content = 'tampered v2 content'
  const bad = parseV2ExportBundle(JSON.stringify(tampered))
  assertEqual(bad.ok, false)
  assertEqual(bad.code, 'checksum-mismatch')

  const notJson = parseV2ExportBundle('{ nope')
  assertEqual(notJson.ok, false)
  assertEqual(notJson.code, 'unparsable')

  // a v3 bundle is rejected by the v2 parser (wrong format)
  const v3parsed = parseExportBundle(JSON.stringify({ kind: EXPORT_KIND, format: 2, payload: { details: [], keys: [], experiences: [], capabilities: [] }, checksum: '' }))
  assertEqual(v3parsed.ok, false)
  assertEqual(parseV2ExportBundle(JSON.stringify({ kind: EXPORT_KIND, format: 2 })).code, 'wrong-format')
})

test('importV2Bundle: v2 export imports into empty or non-empty v3 as untrusted candidates with refs intact', async () => {
  const tmp = await makeTemp()
  try {
    const fixture = buildV2Fixture()
    const v2bundle = v2ExportFromFixture(fixture)
    const memoryDir = join(tmp.dir, 'memory')
    const root = join(memoryDir, 'v3')
    const config = normalizeConfig({ memoryDir, v3Root: root })
    const repo = await openRepository({ root, config })
    try {
      // dry run first: nothing written
      const planned = await importV2Bundle(repo, v2bundle, { now: NOW, dryRun: true })
      assertEqual(planned.ok, true)
      assertEqual(planned.dryRun, true)
      assertEqual(planned.imported.details, 77, '22 memories + 22 global + 33 profile points')
      assertEqual(planned.imported.keys, 33)
      assertEqual(planned.imported.capabilities, 0)
      assertEqual(await repo.currentRevision(), 0)
      assertEqual(await repo.listRevisions(), [])

      const result = await importV2Bundle(repo, JSON.stringify(v2bundle), { now: NOW })
      assertEqual(result.ok, true, JSON.stringify(result.errors ?? result))
      assertEqual(result.imported.details, 77)
      assertEqual(result.imported.keys, 33)
      assertEqual(result.imported.experiences, 0)
      assertEqual(result.imported.capabilities, 0)
      assertEqual(result.imported.skipped, 0)
      assertEqual(result.revision, 1)
      assertEqual(result.v2.memories, 22)

      const current = await repo.readCurrent()
      const { store } = current
      assertEqual(validateStore(store, { config }).ok, true, 'imported store must validate')
      assertEqual(store.details.length, 77)
      assertEqual(store.keys.length, 33)
      assertEqual(store.suppressions.length, 0, 'v2 exports have no suppressions')

      // import is never trusted: all records untrusted, all upper objects candidates
      for (const detail of store.details) {
        assertEqual(detail.trust, 'untrusted')
        assertEqual(detail.evidenceGrade, 'checkpoint')
        assertEqual(detail.source.actor, 'import')
      }
      for (const key of store.keys) {
        assertEqual(key.status, 'candidate', 'migrated profile keys are candidates after v2 export import')
        assertEqual(key.trust, 'untrusted')
        assertEqual(key.kind, 'profile')
        assertEqual(key.migrationAccepted, undefined, 'migrationAccepted cleared on import')
        assertEqual(key.legacyComposite, true)
        assertEqual(key.derivedFrom.length, 1)
        const rootDetail = getRecord(store, 'detail', key.derivedFrom[0])
        assert(rootDetail !== null, 'key derivedFrom remapped to imported detail')
        assertEqual(rootDetail.content, key.statement)
      }
      assertEqual(store.keys.filter((k) => k.status === 'active').length, 0, 'no active profile after v2 export import')

      // original legacy ids preserved in legacyId
      const legacyDetails = new Map(store.details.map((d) => [d.legacyId, d]))
      assert(legacyDetails.has('legacy-memory-01'), 'session memory legacyId preserved')
      assert(legacyDetails.has('global:g-01'), 'global legacyId preserved')
      assert(legacyDetails.has('profile:technical:0'), 'profile legacyId preserved')
      assertEqual(legacyDetails.get('legacy-memory-01').content, fixture.sessions[0].memories[0].content)

      // importing the same v2 export again appends (non-empty store is safe)
      const second = await importV2Bundle(repo, v2bundle, { now: NOW + 1000 })
      assertEqual(second.ok, true)
      assertEqual(second.imported.details, 77)
      assertEqual(second.revision, 2)
      const after = await repo.readCurrent()
      assertEqual(after.store.details.length, 154)
      assertEqual(after.store.keys.length, 66)
      assertEqual(validateStore(after.store, { config }).ok, true)
      // first batch untouched by the second import
      for (const detail of store.details) assert(after.store.details.some((d) => d.id === detail.id), 'existing ids preserved by append import')

      // trust can be raised to standard at most (never trusted)
      const tmp2 = await makeTemp()
      try {
        const root2 = join(tmp2.dir, 'v3')
        const config2 = normalizeConfig({ memoryDir: join(tmp2.dir, 'memory'), v3Root: root2 })
        const repo2 = await openRepository({ root: root2, config: config2 })
        try {
          const standard = await importV2Bundle(repo2, v2bundle, { now: NOW, trust: 'standard' })
          assertEqual(standard.ok, true)
          const stored = (await repo2.readCurrent()).store
          for (const detail of stored.details) assertEqual(detail.trust, 'standard')
          for (const key of stored.keys) {
            assertEqual(key.trust, 'standard')
            assertEqual(key.status, 'candidate')
          }
        } finally {
          repo2.close()
        }
      } finally {
        await tmp2.dispose()
      }
    } finally {
      repo.close()
    }
  } finally {
    await tmp.dispose()
  }
})

// ---------------------------------------------------------------------------
// format 2 export / import
// ---------------------------------------------------------------------------

function computeChecksum(payload) {
  return createHash('sha256').update(stableStringify(payload)).digest('hex')
}

/** Seed a v3 store with active L2/L3/L4, candidates, trusted/untrusted and a suppression. */
async function seedV3Store(root, config, now = NOW) {
  const repo = await openRepository({ root, config })
  const at = nowIso(now)
  const dA = makeDetail({
    title: 'Alpha decision evidence', content: 'Alpha decision: choose SQLite for the v3 control plane.',
    kind: 'decision', scope: { level: 'global' }, tags: ['storage'], trust: 'standard',
    evidenceGrade: 'primary', quote: 'choose SQLite',
    source: { sessionId: 'sess-1', seq: 1, actor: 'user', at },
  }, { revision: 1, now })
  const dB = makeDetail({
    title: 'Beta workspace evidence', content: 'Beta observation: the workspace port is 3080.',
    kind: 'observation', scope: { level: 'global' }, tags: ['workspace'], trust: 'standard',
    evidenceGrade: 'primary', quote: 'workspace port is 3080',
    source: { sessionId: 'sess-2', seq: 2, actor: 'user', at },
  }, { revision: 1, now })
  const dC = makeDetail({
    title: 'Gamma checkpoint evidence', content: 'Gamma checkpoint: a migrated note about tooling.',
    kind: 'operator-note', scope: { level: 'global' }, tags: ['legacy'], trust: 'standard',
    evidenceGrade: 'checkpoint',
    source: { sessionId: 'sess-3', seq: 3, actor: 'operator', at },
  }, { revision: 1, now })
  const dT = makeDetail({
    title: 'Trusted user evidence', content: 'Trusted user statement: always keep the backup before migration.',
    kind: 'constraint', scope: { level: 'global' }, tags: ['backup'], trust: 'trusted',
    evidenceGrade: 'primary', quote: 'always keep the backup before migration',
    source: { sessionId: 'sess-4', seq: 4, actor: 'user', at },
  }, { revision: 1, now })
  const dU = makeDetail({
    title: 'Untrusted import evidence', content: 'Untrusted note from an external page about memory schemas.',
    kind: 'observation', scope: { level: 'global' }, tags: ['import'], trust: 'untrusted',
    evidenceGrade: 'checkpoint',
    source: { sessionId: 'sess-5', seq: 5, actor: 'agent', at },
  }, { revision: 1, now })

  const kA = makeKey({
    title: 'SQLite control plane', statement: 'The v3 control plane uses SQLite', kind: 'fact',
    importance: 4, subjectKey: 'storage.engine', status: 'active', derivedFrom: [dA.id],
    scope: { level: 'global' }, tags: ['storage'], trust: 'standard',
  }, { revision: 1, now })
  const kB = makeKey({
    title: 'Workspace port', statement: 'The workspace port is 3080', kind: 'fact',
    importance: 4, subjectKey: 'workspace.port', status: 'active', derivedFrom: [dB.id],
    scope: { level: 'global' }, tags: ['workspace'], trust: 'standard', pin: true,
  }, { revision: 1, now })
  const kC = makeKey({
    title: 'Gamma candidate', statement: 'Gamma is only a checkpoint candidate', kind: 'fact',
    importance: 3, status: 'candidate', derivedFrom: [dC.id],
    scope: { level: 'global' }, tags: ['legacy'], trust: 'standard',
  }, { revision: 1, now })
  const kD = makeKey({
    title: 'Migrated profile point', statement: 'Migrated profile point about tooling.', kind: 'profile',
    profileSection: 'technical', importance: 4, status: 'active', derivedFrom: [dC.id],
    scope: { level: 'global' }, tags: ['legacy'], trust: 'standard',
    migrationAccepted: true, legacyComposite: true,
  }, { revision: 1, now })
  const kT = makeKey({
    title: 'Backup constraint', statement: 'Always keep the backup before migration', kind: 'constraint',
    importance: 5, status: 'active', derivedFrom: [dT.id],
    scope: { level: 'global' }, tags: ['backup'], trust: 'trusted',
  }, { revision: 1, now })
  const kU = makeKey({
    title: 'Untrusted candidate', statement: 'Untrusted note about memory schemas', kind: 'fact',
    importance: 2, status: 'candidate', derivedFrom: [dU.id],
    scope: { level: 'global' }, tags: ['import'], trust: 'untrusted',
  }, { revision: 1, now })

  const eA = makeExperience({
    title: 'Storage experience', situation: 'When choosing a control plane for local memory',
    insight: 'SQLite transactions keep current pointer and token ledger consistent',
    action: 'Use one BEGIN IMMEDIATE transaction', outcome: 'No lost updates in stress tests',
    limits: 'Only applies to a single local profile',
    context: { scopeKey: 'global', family: 'storage' },
    derivedFrom: [kA.id, kB.id], status: 'active',
    scope: { level: 'global' }, tags: ['storage'], trust: 'standard',
  }, { revision: 1, now })
  const eB = makeExperience({
    title: 'Candidate experience', situation: 'When a migrated note appears',
    insight: 'Checkpoint-only notes stay candidates', outcome: 'No automatic promotion',
    limits: 'Legacy only', context: { scopeKey: 'global', family: 'legacy' },
    derivedFrom: [kC.id], status: 'candidate',
    scope: { level: 'global' }, tags: ['legacy'], trust: 'standard',
  }, { revision: 1, now })

  // Operator-signed validation evidence: a real operator L1 detail in a
  // different context. Model-supplied validations are never accepted.
  const dOp = makeDetail({
    title: 'Operator validation rehearsal',
    content: 'Operator validation: SQLite transactions kept the v3 control plane consistent during rehearsal.',
    kind: 'outcome', scope: { level: 'global' }, tags: ['operator-validation'], trust: 'trusted',
    evidenceGrade: 'primary', quote: 'SQLite transactions kept the v3 control plane consistent during rehearsal',
    source: { sessionId: 'operator-rehearsal', seq: 1, actor: 'operator', at },
  }, { revision: 1, now })
  const cA = makeCapability({
    title: 'Transactional store capability', principle: 'Keep pointer and ledger atomic',
    trigger: 'When committing a memory revision', guardrails: 'Never hold a write transaction across a model call',
    limits: 'Single local profile', procedure: ['Stage files', 'BEGIN IMMEDIATE', 'Publish', 'COMMIT'],
    derivedFrom: [eA.id],
    validations: [{
      l3Id: eA.id, contextKey: computeContextKey('global', 'session:operator-rehearsal'), outcome: 'success',
      createdBy: 'operator', evidenceDetailId: dOp.id, createdAt: at,
    }],
    status: 'active', scope: { level: 'global' }, tags: ['storage'], trust: 'standard',
  }, { revision: 1, now })
  const cB = makeCapability({
    title: 'Candidate capability', principle: 'Do not promote untrusted imports',
    trigger: 'When importing a bundle', guardrails: 'Imported trust never becomes trusted',
    limits: 'Imports only', derivedFrom: [eB.id], validations: [],
    status: 'candidate', scope: { level: 'global' }, tags: ['import'], trust: 'standard',
  }, { revision: 1, now })

  const suppression = {
    id: 'sup_seed', normalizedTextHash: hashNormalizedText('a secret already forgotten'),
    scope: { level: 'global' }, createdAt: at, createdBy: 'user',
  }

  await repo.commit((draft) => {
    draft.details.push(dA, dB, dC, dT, dU, dOp)
    draft.keys.push(kA, kB, kC, kD, kT, kU)
    draft.experiences.push(eA, eB)
    draft.capabilities.push(cA, cB)
    draft.suppressions.push(suppression)
  }, { baseRevision: 0, reason: 'seed', now })

  return {
    repo, ids: {
      details: [dA.id, dB.id, dC.id, dT.id, dU.id],
      keys: [kA.id, kB.id, kC.id, kD.id, kT.id, kU.id],
      experiences: [eA.id, eB.id], capabilities: [cA.id, cB.id],
    },
    dA, dB, dC, dT, dU, kA, kB, kC, kD, kT, kU, eA, eB, cA, cB,
  }
}

test('exportBundle (format 2): four layers only, checksum over stable payload, counts and revision', async () => {
  const tmp = await makeTemp()
  try {
    const root = join(tmp.dir, 'v3')
    const config = normalizeConfig({ memoryDir: tmp.dir, v3Root: root })
    const seed = await seedV3Store(root, config)
    try {
      const bundle = await exportBundle(seed.repo, { now: NOW, pluginVersion: '3.0.0' })
      assertEqual(bundle.kind, 'dsh-structured-memory-export')
      assertEqual(bundle.format, EXPORT_FORMAT)
      assertEqual(bundle.format, 2)
      assertEqual(bundle.version, '3.0.0')
      assertEqual(bundle.revision, 1)
      assertEqual(bundle.exportedAt, nowIso(NOW))
      assertEqual(Object.keys(bundle.payload).sort(), ['capabilities', 'details', 'experiences', 'keys'])
      assertEqual(bundle.payload.suppressions, undefined, 'runtime suppressions never exported')
      assertEqual(bundle.payload.details.length, 6)
      assertEqual(bundle.payload.keys.length, 6)
      assertEqual(bundle.payload.experiences.length, 2)
      assertEqual(bundle.payload.capabilities.length, 2)
      assertEqual(bundle.counts, { details: 6, keys: 6, experiences: 2, capabilities: 2 })
      assertEqual(bundle.checksum, computeChecksum(bundle.payload), 'checksum = sha256(stableStringify(payload))')
      assert(/^[0-9a-f]{64}$/.test(bundle.checksum))

      const parsed = parseExportBundle(JSON.stringify(bundle))
      assertEqual(parsed.ok, true)
      assertEqual(parsed.format, 2)
      assertEqual(parsed.bundle.checksum, bundle.checksum)

      // active-only export: active uppers + their L1 roots
      const activeOnly = await exportBundle(seed.repo, { includeInactive: false, now: NOW })
      assertEqual(activeOnly.payload.keys.length, 4, 'kA, kB, kD, kT are active')
      assertEqual(activeOnly.payload.experiences.length, 1)
      assertEqual(activeOnly.payload.capabilities.length, 1)
      assertEqual(activeOnly.payload.details.length, 5, 'roots of the active objects: dA, dB, dC, dT + operator validation evidence dOp')
      assertEqual(parseExportBundle(JSON.stringify(activeOnly)).ok, true)
      assert(activeOnly.payload.keys.every((k) => k.status === 'active'))
      assert(activeOnly.payload.experiences.every((e) => e.status === 'active'))
      assert(activeOnly.payload.capabilities.every((c) => c.status === 'active'))

      // exportToFile writes parseable JSON
      const outPath = join(tmp.dir, 'export.json')
      const written = await exportToFile(seed.repo, outPath, { now: NOW })
      assertEqual(written.ok, true)
      assertEqual(written.path, outPath)
      assertEqual(written.checksum, bundle.checksum)
      const fromFile = parseExportBundle(await readFile(outPath, 'utf8'))
      assertEqual(fromFile.ok, true)
      assertEqual(fromFile.bundle.payload.details.length, 6)
    } finally {
      seed.repo.close()
    }
  } finally {
    await tmp.dispose()
  }
})

test('parseExportBundle rejects tampered checksum, wrong kind/format and malformed payloads', async () => {
  const tmp = await makeTemp()
  try {
    const root = join(tmp.dir, 'v3')
    const config = normalizeConfig({ memoryDir: tmp.dir, v3Root: root })
    const seed = await seedV3Store(root, config)
    let bundle
    try {
      bundle = await exportBundle(seed.repo, { now: NOW })
    } finally {
      seed.repo.close()
    }

    // tampered payload, old checksum
    const tampered = JSON.parse(JSON.stringify(bundle))
    tampered.payload.keys[0].statement = 'tampered statement'
    const bad = parseExportBundle(JSON.stringify(tampered))
    assertEqual(bad.ok, false)
    assertEqual(bad.code, 'checksum-mismatch')

    // tampered checksum
    const badChecksum = JSON.parse(JSON.stringify(bundle))
    badChecksum.checksum = '0'.repeat(64)
    assertEqual(parseExportBundle(JSON.stringify(badChecksum)).code, 'checksum-mismatch')

    // wrong kind / format
    assertEqual(parseExportBundle(JSON.stringify({ ...bundle, kind: 'something-else' })).code, 'wrong-kind')
    assertEqual(parseExportBundle(JSON.stringify({ ...bundle, format: 3 })).code, 'wrong-format')
    assertEqual(parseExportBundle('not json').code, 'unparsable')
    assertEqual(parseExportBundle(JSON.stringify({ ...bundle, payload: { details: [] } })).code, 'malformed')

    // a v2 export is refused by the v3 parser
    const v2 = v2ExportFromFixture(buildV2Fixture())
    assertEqual(parseExportBundle(JSON.stringify(v2)).code, 'wrong-format')
  } finally {
    await tmp.dispose()
  }
})

test('importBundle: round-trip remaps every id, keeps legacyId, repairs refs, downgrades trust, candidates only', async () => {
  const tmp = await makeTemp()
  try {
    const root = join(tmp.dir, 'v3')
    const config = normalizeConfig({ memoryDir: tmp.dir, v3Root: root })
    const seed = await seedV3Store(root, config)
    let bundle
    try {
      bundle = await exportBundle(seed.repo, { now: NOW })
    } finally {
      seed.repo.close()
    }

    // import into a fresh store: default trust = untrusted
    const freshRoot = join(tmp.dir, 'fresh-v3')
    const freshConfig = normalizeConfig({ memoryDir: tmp.dir, v3Root: freshRoot })
    const fresh = await openRepository({ root: freshRoot, config: freshConfig })
    try {
      const result = await importBundle(fresh, bundle, { now: NOW + 1000 })
      assertEqual(result.ok, true, JSON.stringify(result.errors ?? result))
      assertEqual(result.dryRun, false)
      assertEqual(result.imported.details, 6)
      assertEqual(result.imported.keys, 6)
      assertEqual(result.imported.experiences, 2)
      assertEqual(result.imported.capabilities, 2)
      assertEqual(result.imported.skipped, 0)
      assertEqual(result.revision, 1)

      const current = await fresh.readCurrent()
      const store = current.store
      assertEqual(validateStore(store, { config: freshConfig }).ok, true, `imported store invalid: ${validateStore(store, { config: freshConfig }).errors.map((e) => e.code).join(',')}`)

      // all ids are fresh and do not overlap with the source ids
      const sourceIds = new Set([...seed.ids.details, ...seed.ids.keys, ...seed.ids.experiences, ...seed.ids.capabilities])
      const importedIds = [...store.details, ...store.keys, ...store.experiences, ...store.capabilities].map((r) => r.id)
      assertEqual(new Set(importedIds).size, importedIds.length, 'imported ids unique')
      for (const id of importedIds) assert(!sourceIds.has(id), `id ${id} must be fresh`)
      assertEqual(importedIds.length, 16)

      // legacyId keeps the original id on every imported record
      const byLegacy = new Map()
      for (const layer of ['details', 'keys', 'experiences', 'capabilities']) {
        for (const record of store[layer]) byLegacy.set(record.legacyId, record)
      }
      for (const oldId of sourceIds) assert(byLegacy.has(oldId), `legacyId ${oldId} preserved`)

      // trust downgraded to untrusted by default (even originally trusted records)
      for (const record of [...store.details, ...store.keys, ...store.experiences, ...store.capabilities]) {
        assertEqual(record.trust, 'untrusted', `${record.layer} ${record.id} trust must be untrusted`)
      }

      // L1: checkpoint + source.actor import; contentHash still matches
      for (const detail of store.details) {
        assertEqual(detail.evidenceGrade, 'checkpoint')
        assertEqual(detail.source.actor, 'import')
        assertEqual(detail.contentHash, sha256Hex(detail.content))
        assertEqual(detail.status, 'recorded')
      }
      assertEqual(getRecord(store, 'detail', byLegacy.get(seed.dT.id).id).content, seed.dT.content)

      // upper objects: candidate; pin / userAccepted / migrationAccepted cleared
      for (const layer of ['keys', 'experiences', 'capabilities']) {
        for (const record of store[layer]) {
          assertEqual(record.status, 'candidate', `${layer} ${record.id} imported as candidate`)
          assertEqual(record.pin, undefined, 'pin cleared')
          assertEqual(record.userAccepted, undefined, 'userAccepted cleared')
          assertEqual(record.migrationAccepted, undefined, 'migrationAccepted cleared')
        }
      }
      assertEqual(store.keys.filter((k) => k.status === 'active').length, 0)
      assertEqual(store.experiences.filter((e) => e.status === 'active').length, 0)
      assertEqual(store.capabilities.filter((c) => c.status === 'active').length, 0, 'never an active L4 on import')
      assertEqual(byLegacy.get(seed.kB.id).pin, undefined, 'pinned source key loses pin')
      assertEqual(byLegacy.get(seed.kD.id).status, 'candidate', 'migrationAccepted key is candidate')
      assertEqual(byLegacy.get(seed.kD.id).legacyComposite, true, 'legacyComposite marker preserved')
      assertEqual(byLegacy.get(seed.kB.id).subjectKey, 'workspace.port', 'non-ref fields preserved')

      // refs remapped to fresh ids: keys -> details, experiences -> keys, capabilities -> experiences
      for (const key of store.keys) {
        for (const ref of key.derivedFrom) assertEqual(getRecord(store, 'detail', ref) !== null, true, 'key derivedFrom remapped')
      }
      const newKA = byLegacy.get(seed.kA.id)
      const newKB = byLegacy.get(seed.kB.id)
      const newEA = byLegacy.get(seed.eA.id)
      const newEB = byLegacy.get(seed.eB.id)
      const newCA = byLegacy.get(seed.cA.id)
      const newCB = byLegacy.get(seed.cB.id)
      assertEqual(newEA.derivedFrom.sort(), [newKA.id, newKB.id].sort(), 'experience derivedFrom remapped to new key ids')
      assertEqual(newEA.status, 'candidate')
      assertEqual(newEA.support, undefined, 'stale support projection dropped')
      assertEqual(newEA.context.contextKey, seed.eA.context.contextKey, 'context preserved')
      assertEqual(newCB.derivedFrom, [byLegacy.get(seed.eB.id).id])
      assertEqual(newCA.derivedFrom, [newEA.id], 'capability derivedFrom remapped to new experience id')
      assertEqual(newCA.validations.length, 1)
      assertEqual(newCA.validations[0].l3Id, newEA.id, 'validation l3Id remapped')
      assertEqual(newCA.validations[0].contextKey, seed.cA.validations[0].contextKey)
      assertEqual(newCA.validations[0].outcome, 'success')
      assertEqual(newCA.validations[0].createdBy, 'operator')
      const mappedEvidence = byLegacy.get(seed.cA.validations[0].evidenceDetailId)
      assert(mappedEvidence === undefined || typeof newCA.validations[0].evidenceDetailId === 'string')
      assertEqual(byLegacy.get(seed.cB.id).validations, [], 'no validations invented')

      // second import into the same (non-empty) store appends, revision advances
      const again = await importBundle(fresh, bundle, { now: NOW + 2000 })
      assertEqual(again.ok, true)
      assertEqual(again.revision, 2)
      const after = await fresh.readCurrent()
      assertEqual(after.store.details.length, 12)
      assertEqual(after.store.keys.length, 12)
      assertEqual(after.store.experiences.length, 4)
      assertEqual(after.store.capabilities.length, 4)
      assertEqual(validateStore(after.store, { config: freshConfig }).ok, true)
      for (const record of store.keys) assert(after.store.keys.some((k) => k.id === record.id), 'previous import untouched')
    } finally {
      fresh.close()
    }

    // requested trust: standard is the maximum; trusted is clamped, untrusted originals stay untrusted
    const stdRoot = join(tmp.dir, 'std-v3')
    const stdConfig = normalizeConfig({ memoryDir: tmp.dir, v3Root: stdRoot })
    const stdRepo = await openRepository({ root: stdRoot, config: stdConfig })
    try {
      const result = await importBundle(stdRepo, bundle, { trust: 'standard', now: NOW })
      assertEqual(result.ok, true)
      const store = (await stdRepo.readCurrent()).store
      const byLegacy = new Map(store.keys.map((k) => [k.legacyId, k]))
      const detailsByLegacy = new Map(store.details.map((d) => [d.legacyId, d]))
      assertEqual(detailsByLegacy.get(seed.dA.id).trust, 'standard', 'standard source stays standard')
      assertEqual(detailsByLegacy.get(seed.dT.id).trust, 'standard', 'trusted source is downgraded to standard')
      assertEqual(detailsByLegacy.get(seed.dU.id).trust, 'untrusted', 'untrusted source stays untrusted')
      assertEqual(byLegacy.get(seed.kT.id).trust, 'standard', 'trusted key is downgraded to standard')
      assertEqual(byLegacy.get(seed.kU.id).trust, 'untrusted', 'untrusted key stays untrusted')
      for (const record of [...store.details, ...store.keys, ...store.experiences, ...store.capabilities]) {
        assert(record.trust !== 'trusted', 'import can never grant trusted')
      }
      assertEqual(store.capabilities.filter((c) => c.status === 'active').length, 0, 'standard-trust import still never active L4')
    } finally {
      stdRepo.close()
    }

    // requesting 'trusted' is clamped (never trusted)
    const trRoot = join(tmp.dir, 'trusted-v3')
    const trConfig = normalizeConfig({ memoryDir: tmp.dir, v3Root: trRoot })
    const trRepo = await openRepository({ root: trRoot, config: trConfig })
    try {
      const result = await importBundle(trRepo, bundle, { trust: 'trusted', now: NOW })
      assertEqual(result.ok, true)
      const store = (await trRepo.readCurrent()).store
      for (const record of [...store.details, ...store.keys, ...store.experiences, ...store.capabilities]) {
        assert(record.trust !== 'trusted', 'trust:trusted request must not produce trusted records')
      }
      assertEqual(store.details.find((d) => d.legacyId === seed.dT.id).trust, 'standard')
    } finally {
      trRepo.close()
    }
  } finally {
    await tmp.dispose()
  }
})

test('importBundle: tampered bundle / invalid records are rejected; dryRun and noop do not write', async () => {
  const tmp = await makeTemp()
  try {
    const root = join(tmp.dir, 'v3')
    const config = normalizeConfig({ memoryDir: tmp.dir, v3Root: root })
    const seed = await seedV3Store(root, config)
    let bundle
    try { bundle = await exportBundle(seed.repo, { now: NOW }) } finally { seed.repo.close() }

    const importRoot = join(tmp.dir, 'import-v3')
    const importConfig = normalizeConfig({ memoryDir: tmp.dir, v3Root: importRoot })
    const repo = await openRepository({ root: importRoot, config: importConfig })
    try {
      // checksum tamper on the object itself (no re-hash)
      const tampered = JSON.parse(JSON.stringify(bundle))
      tampered.payload.keys[0].statement = 'tampered after export'
      const bad = await importBundle(repo, tampered, { now: NOW })
      assertEqual(bad.ok, false)
      assertEqual(bad.code, 'checksum-mismatch')
      assertEqual(await repo.currentRevision(), 0)

      // same tamper but a recomputed checksum: schema-invalid records rejected
      const invalid = JSON.parse(JSON.stringify(bundle))
      invalid.payload.details[0].content = 'changed content without updating contentHash'
      invalid.checksum = computeChecksum(invalid.payload)
      const invalidResult = await importBundle(repo, invalid, { now: NOW })
      assertEqual(invalidResult.ok, false)
      assertEqual(invalidResult.code, 'invalid-bundle')
      assert(invalidResult.errors.some((error) => error.code === 'content-hash'), 'content hash mismatch reported')
      assertEqual(await repo.currentRevision(), 0)

      // private markers inside a validly-checksummed bundle are rejected
      const priv = JSON.parse(JSON.stringify(bundle))
      priv.payload.details[0].content += ' <private>do not store</private>'
      priv.payload.details[0].contentHash = sha256Hex(priv.payload.details[0].content)
      priv.checksum = computeChecksum(priv.payload)
      const privResult = await importBundle(repo, priv, { now: NOW })
      assertEqual(privResult.ok, false)
      assert(privResult.errors.some((error) => error.code === 'private-leak'), 'private marker rejected')
      assertEqual(await repo.currentRevision(), 0)

      // wrong format / wrong kind
      assertEqual((await importBundle(repo, { ...bundle, format: 1 }, { now: NOW })).code, 'wrong-format')
      assertEqual((await importBundle(repo, { ...bundle, kind: 'other' }, { now: NOW })).code, 'wrong-kind')

      // dryRun reports what would happen but writes nothing
      const dry = await importBundle(repo, bundle, { now: NOW, dryRun: true })
      assertEqual(dry.ok, true)
      assertEqual(dry.dryRun, true)
      assertEqual(dry.imported.details, 6)
      assertEqual(dry.imported.keys, 6)
      assertEqual(dry.revision, 0)
      assertEqual(dry.wouldRevision, 1)
      assertEqual(await repo.currentRevision(), 0)
      assertEqual(await repo.listRevisions(), [])

      // real import then another dryRun: current revision is not advanced
      const real = await importBundle(repo, bundle, { now: NOW })
      assertEqual(real.ok, true)
      assertEqual(real.revision, 1)
      const dry2 = await importBundle(repo, bundle, { now: NOW + 1000, dryRun: true })
      assertEqual(dry2.ok, true)
      assertEqual(dry2.revision, 1)
      assertEqual(dry2.wouldRevision, 2)
      assertEqual(await repo.currentRevision(), 1)
      assertEqual(await repo.listRevisions(), [1])

      // import into non-empty store keeps existing active records untouched
      const before = await repo.readCurrent()
      const second = await importBundle(repo, bundle, { now: NOW + 2000 })
      assertEqual(second.ok, true)
      assertEqual(second.revision, 2)
      const after = await repo.readCurrent()
      assertEqual(after.store.details.length, before.store.details.length + 6)
      const collOf = { detail: 'details', key: 'keys', experience: 'experiences', capability: 'capabilities' }
      for (const record of [...before.store.details, ...before.store.keys, ...before.store.experiences, ...before.store.capabilities]) {
        assert(after.store[collOf[record.layer]].some((item) => item.id === record.id), 'existing object preserved')
      }
    } finally {
      repo.close()
    }
  } finally {
    await tmp.dispose()
  }
})

test('importBundle: broken references are repaired/dropped deterministically (no dangling ids)', async () => {
  const tmp = await makeTemp()
  try {
    // build a hand-made bundle: a key whose derivedFrom is missing, an experience
    // whose key target is missing, and a capability with a validation for a
    // missing experience.
    const at = nowIso(NOW)
    const detail = makeDetail({
      title: 'kept detail', content: 'A detail that is actually present in the bundle.',
      kind: 'observation', scope: { level: 'global' }, tags: [], trust: 'standard',
      evidenceGrade: 'checkpoint', source: { sessionId: 's1', seq: 1, actor: 'operator', at },
    }, { revision: 1, now: NOW })
    const key = makeKey({
      title: 'kept key', statement: 'A key that points at the present detail', kind: 'fact',
      importance: 3, status: 'active', derivedFrom: [detail.id],
      scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { revision: 1, now: NOW })
    const orphanKey = makeKey({
      title: 'dropped key', statement: 'A key whose only evidence is missing', kind: 'fact',
      importance: 3, status: 'active', derivedFrom: ['d_does_not_exist'],
      scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { revision: 1, now: NOW })
    const keyWithRefs = makeKey({
      title: 'refs to orphan', statement: 'A key that merged from a dropped key', kind: 'fact',
      importance: 3, status: 'candidate', derivedFrom: [detail.id],
      mergedFrom: [orphanKey.id], contradicts: [orphanKey.id], supersededBy: orphanKey.id,
      scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { revision: 1, now: NOW })
    const experience = makeExperience({
      title: 'kept experience', situation: 's', insight: 'i', outcome: 'o', limits: 'l',
      context: { scopeKey: 'global', family: 'f' }, derivedFrom: [key.id],
      status: 'active', scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { revision: 1, now: NOW })
    const orphanExperience = makeExperience({
      title: 'dropped experience', situation: 's', insight: 'i', outcome: 'o', limits: 'l',
      context: { scopeKey: 'global', family: 'f' }, derivedFrom: [orphanKey.id],
      status: 'candidate', scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { revision: 1, now: NOW })
    const capability = makeCapability({
      title: 'kept capability', principle: 'p', trigger: 't', guardrails: 'g', limits: 'l',
      derivedFrom: [experience.id],
      validations: [
        { l3Id: experience.id, contextKey: computeContextKey('global', 'other'), outcome: 'success' },
        { l3Id: orphanExperience.id, contextKey: computeContextKey('global', 'other'), outcome: 'success' },
      ],
      status: 'active', scope: { level: 'global' }, tags: [], trust: 'standard',
    }, { revision: 1, now: NOW })
    const payload = {
      details: [detail], keys: [key, orphanKey, keyWithRefs], experiences: [experience, orphanExperience], capabilities: [capability],
    }
    const bundle = {
      kind: EXPORT_KIND, format: 2, version: '3.0.0', exportedAt: at, revision: 9,
      counts: { details: 1, keys: 3, experiences: 2, capabilities: 1 },
      payload, checksum: computeChecksum(payload),
    }
    // Export normally would never contain dangling refs; import must repair them.
    const root = join(tmp.dir, 'v3')
    const config = normalizeConfig({ memoryDir: tmp.dir, v3Root: root })
    const repo = await openRepository({ root, config })
    try {
      const result = await importBundle(repo, bundle, { now: NOW })
      assertEqual(result.ok, true, JSON.stringify(result.errors ?? result))
      assertEqual(result.imported.details, 1)
      assertEqual(result.imported.keys, 2, 'key with no resolvable evidence dropped; the valid key (even with refs to the dropped key) survives')
      assertEqual(result.imported.experiences, 1, 'experience whose only key was dropped is dropped')
      assertEqual(result.imported.capabilities, 1)
      assertEqual(result.imported.skipped, 2)
      assertEqual(result.imported.skippedByLayer.keys, 1)
      assertEqual(result.imported.skippedByLayer.experiences, 1)

      const store = (await repo.readCurrent()).store
      assertEqual(validateStore(store, { config }).ok, true)
      const importedExperience = store.experiences[0]
      const importedCapability = store.capabilities[0]
      assertEqual(importedCapability.derivedFrom, [importedExperience.id])
      assertEqual(importedCapability.validations.length, 1, 'validation for the dropped experience removed')
      assertEqual(importedCapability.validations[0].l3Id, importedExperience.id)
      assertEqual(store.keys[0].derivedFrom.length, 1)
      assertEqual(store.keys[0].derivedFrom[0], store.details[0].id)
      // key-to-key refs pointing at a dropped key are removed, not left dangling
      const importedKeyWithRefs = store.keys.find((item) => item.legacyId === keyWithRefs.id)
      assert(importedKeyWithRefs !== undefined, 'valid key with refs to the dropped key was imported')
      assertEqual(importedKeyWithRefs.mergedFrom, undefined, 'mergedFrom to a dropped key removed')
      assertEqual(importedKeyWithRefs.contradicts, undefined, 'contradicts to a dropped key removed')
      assertEqual(importedKeyWithRefs.supersededBy, undefined, 'supersededBy to a dropped key removed')
      assertEqual(importedKeyWithRefs.derivedFrom, [store.details[0].id])
      // every remaining record's legacyId is the original id
      assertEqual(store.details[0].legacyId, detail.id)
      assertEqual(store.keys[0].legacyId, key.id)
      assertEqual(store.experiences[0].legacyId, experience.id)
      assertEqual(store.capabilities[0].legacyId, capability.id)
    } finally {
      repo.close()
    }
  } finally {
    await tmp.dispose()
  }
})

test('importBundle: legacyId chain is preserved across repeated export/import and refs stay intact', async () => {
  const tmp = await makeTemp()
  try {
    const root1 = join(tmp.dir, 'r1')
    const config1 = normalizeConfig({ memoryDir: tmp.dir, v3Root: root1 })
    const seed = await seedV3Store(root1, config1)
    const bundle1 = await exportBundle(seed.repo, { now: NOW })
    seed.repo.close()

    const root2 = join(tmp.dir, 'r2')
    const config2 = normalizeConfig({ memoryDir: tmp.dir, v3Root: root2 })
    const repo2 = await openRepository({ root: root2, config: config2 })
    const imported = await importBundle(repo2, bundle1, { now: NOW })
    assertEqual(imported.ok, true)
    const bundle2 = await exportBundle(repo2, { now: NOW + 1000 })
    const legacy1 = new Map((await repo2.readCurrent()).store.details.map((d) => [d.legacyId, d.id]))
    repo2.close()

    const root3 = join(tmp.dir, 'r3')
    const config3 = normalizeConfig({ memoryDir: tmp.dir, v3Root: root3 })
    const repo3 = await openRepository({ root: root3, config: config3 })
    try {
      const reimported = await importBundle(repo3, bundle2, { now: NOW + 2000 })
      assertEqual(reimported.ok, true)
      assertEqual(reimported.imported.details, 6)
      const store = (await repo3.readCurrent()).store
      assertEqual(validateStore(store, { config: config3 }).ok, true)
      // original legacyIds survive the second hop; ids are fresh again
      for (const oldId of seed.ids.details) assert(store.details.some((d) => d.legacyId === oldId), `legacyId ${oldId} survived two imports`)
      for (const detail of store.details) assertEqual(legacy1.has(detail.legacyId), true, 'second hop keeps the first original legacyId')
      const andAgain = new Set(store.details.map((d) => d.id))
      for (const id of legacy1.values()) assert(!andAgain.has(id), 'ids remapped fresh on every import')
    } finally {
      repo3.close()
    }
  } finally {
    await tmp.dispose()
  }
})
