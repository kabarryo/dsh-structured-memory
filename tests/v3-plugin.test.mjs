/**
 * v3 plugin entry tests: v2/v3 mode dispatch, host wiring (tools, commands,
 * context injection, bridge route, event listeners), command handlers, the
 * captureRequestId natural-language token path through plugin runtime, and the
 * public status/doctor surfaces.
 */

import { test, assert, assertEqual } from './lib/harness.mjs'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, shouldUseV3, v3StorePresent, v2DataPresent } from '../index.js'
import { apply as applyV3 } from '../src/plugin.js'
import { normalizeConfig, applyConfigField } from '../src/config.js'
import { openRepository } from '../src/store/repository.js'
import { makeDetail } from '../src/schema/layers.js'

function fakePluginCtx({ services = {} } = {}) {
  const tools = {}
  const routes = []
  const contexts = []
  const commands = {}
  const listeners = {}
  const disposers = []
  const webCtx = {
    webServer: { register(route) { routes.push(route); return () => {} } },
    commands: { register(definition) { commands[definition.name] = definition; return () => {} } },
    get: (key) => services[key],
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  }
  const ctx = {
    tools: { register: (definition) => { tools[definition.name] = definition; return () => {} } },
    systemPrompt: { context: (entry) => { contexts.push(entry); return () => {} } },
    on: (name, handler) => { listeners[name] = handler; return () => {} },
    inject: (_deps, callback) => { callback(webCtx) },
    get: (key) => services[key],
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  }
  return { ctx, tools, routes, contexts, commands, listeners, disposers, services }
}

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-v3-plugin-'))
  return { dir, dispose: () => rm(dir, { recursive: true, force: true }) }
}

async function commitOneDetail(dir) {
  const config = normalizeConfig({ memoryDir: dir })
  const repo = await openRepository({ config })
  try {
    const detail = makeDetail({
      title: '端口固定', content: '端口固定为 3080', kind: 'decision', quote: '端口固定为 3080',
      evidenceGrade: 'primary', source: { actor: 'user', sessionId: 's1', seq: 1, at: new Date().toISOString() },
      scope: { level: 'global' }, tags: [],
    }, { generatedBy: { kind: 'agent', sessionId: 's1', dreamId: null } })
    await repo.commit((draft) => { draft.details.push(detail) }, { reason: 'seed' })
  } finally {
    repo.close()
  }
}

test('v3 plugin: shouldUseV3 dispatch keeps v2 until migration, enables v3 for fresh/migrated stores', async () => {
  const tmp = await tempDir()
  try {
    // fresh directory: no data
    assertEqual(shouldUseV3({ memoryDir: tmp.dir }), false)
    assertEqual(shouldUseV3({ memoryDir: tmp.dir, v3Enabled: true }), true)
    assertEqual(shouldUseV3({ memoryDir: tmp.dir, v3Enabled: false }), false)

    // v2 data only: unset v3Enabled keeps legacy v2; explicit v3Enabled mounts v3
    // (the v3 panel then shows the migration wizard until the operator migrates).
    await mkdir(join(tmp.dir, 'sessions'), { recursive: true })
    await writeFile(join(tmp.dir, 'profile.json'), JSON.stringify({ version: 1, sections: { identity: [] } }))
    assertEqual(v2DataPresent({ memoryDir: tmp.dir }), true)
    assertEqual(v3StorePresent({ memoryDir: tmp.dir }), false)
    assertEqual(shouldUseV3({ memoryDir: tmp.dir, v3Enabled: true }), true)
    assertEqual(shouldUseV3({ memoryDir: tmp.dir }), false)

    // migrated v3 store present → v3 is used automatically (unless explicitly disabled)
    await commitOneDetail(tmp.dir)
    assertEqual(v3StorePresent({ memoryDir: tmp.dir }), true)
    assertEqual(shouldUseV3({ memoryDir: tmp.dir }), true)
    assertEqual(shouldUseV3({ memoryDir: tmp.dir, v3Enabled: true }), true)
    assertEqual(shouldUseV3({ memoryDir: tmp.dir, v3Enabled: false }), false)
  } finally {
    await tmp.dispose()
  }
})

test('v3 plugin: apply wires tools, commands, injection contexts, bridge route and event listeners', async () => {
  const tmp = await tempDir()
  const fake = fakePluginCtx()
  try {
    const runtime = applyV3(fake.ctx, { memoryDir: tmp.dir, v3Enabled: true })
    await runtime.initialized
    assertEqual(Object.keys(fake.tools).sort(), ['forget_memory', 'get_memory', 'load_session_memory', 'note', 'recall_memory', 'remember', 'save_memory'])
    assert(fake.routes.some((route) => route.path === '/api/dsh-structured-memory-v3'), 'v3 bridge route must be registered')
    assert(fake.commands.dream !== undefined && fake.commands.memory !== undefined, 'both commands must be registered')
    assert(fake.contexts.some((entry) => entry.name === 'dsh-structured-memory'), 'memory injection context registered')
    assert(fake.contexts.some((entry) => entry.name === 'dsh-structured-memory-capture'), 'capture token context registered')
    for (const eventName of ['session/event', 'agent/status', 'agent/turn-stopping']) {
      assert(typeof fake.listeners[eventName] === 'function', `listener ${eventName} must be installed`)
    }

    const status = await runtime.inspectStatus()
    assertEqual(status.revision, 0)
    assertEqual(status.model, null)
    assertEqual(status.injection.metrics.usedBytes, 0)
    const doctor = await runtime.doctor()
    assertEqual(doctor.ok, true)
    assertEqual(doctor.invariants.ok, true)

    // /memory status + /dream status reflect the empty v3 store and "no model chosen"
    const agent = { id: 's1', session: { header: { cwd: '/tmp/project' } } }
    const memStatus = await fake.commands.memory.handler({ rawInput: 'status', agent })
    assertEqual(memStatus.kind, 'success')
    assert(memStatus.text.includes('结构化记忆 v3') && memStatus.text.includes('修订 0'))
    assert(memStatus.text.includes('未选择'), 'must say no memory model is selected')
    const dreamStatus = await fake.commands.dream.handler({ rawInput: 'status', agent })
    assertEqual(dreamStatus.kind, 'success')
    assert(dreamStatus.text.includes('梦境状态') && dreamStatus.text.includes('未选择'))
    const dreamNow = await fake.commands.dream.handler({ rawInput: 'now', agent })
    assertEqual(dreamNow.kind, 'error')
    assert(String(dreamNow.text).includes('未配置记忆模型'))
    const recall = await fake.commands.memory.handler({ rawInput: 'recall 端口', agent })
    assertEqual(recall.kind, 'success')
    assert(String(recall.text).includes('无命中'))

    // natural-language explicit remember → one-time captureRequestId → remember tool writes primary L1
    const text = '请记住：端口固定为 3080，以后都这样'
    const token = await runtime.handleUserMessage({ sessionId: 's1', text, seq: 8, turn: 1 })
    assert(token !== null && token.id.startsWith('cr_'), 'token must be issued for an explicit remember request')
    const contextText = runtime.captureContextText('s1')
    assert(contextText.includes(token.id), 'capture token must be exposed via the temporary runtime context')
    const write = await fake.tools.remember.execute({
      content: '端口固定为 3080', kind: 'decision', quote: '端口固定为 3080', captureRequestId: token.id,
    }, { agent })
    assertEqual(write.ok, true)
    assertEqual(write.layer, 'detail')
    assertEqual(write.evidenceGrade, 'primary')
    assertEqual(runtime.captureContextText('s1'), '', 'a used token must disappear from the temporary context')
    const current = await runtime.repo.readCurrent()
    assertEqual(current.store.details.length, 1)
    assertEqual(current.store.details[0].source.sessionId, 's1')
    assertEqual(current.store.keys.length, 0, 'remember must not write L2-L4 directly')

    // a message that is not an explicit remember request issues no token
    assertEqual(await runtime.handleUserMessage({ sessionId: 's1', text: '你还记得端口是多少吗？', seq: 9, turn: 2 }), null)
  } finally {
    try { fake.disposers.forEach((dispose) => { try { dispose() } catch { /* */ } }) } catch { /* */ }
    await tmp.dispose()
  }
})

test('v3 plugin: index apply dispatches to v3 for fresh stores and keeps v2 for legacy stores', async () => {
  const tmpV3 = await tempDir()
  const tmpV2 = await tempDir()
  const fakeV3 = fakePluginCtx()
  const fakeV2 = fakePluginCtx()
  try {
    const runtime = apply(fakeV3.ctx, { memoryDir: tmpV3.dir, v3Enabled: true })
    await runtime.initialized
    assert(fakeV3.tools.remember !== undefined && fakeV3.tools.note !== undefined, 'v3 surface must be mounted')
    assert(fakeV3.routes.some((route) => route.path === '/api/dsh-structured-memory-v3'), 'v3 bridge must be mounted')
    assert(!fakeV3.routes.some((route) => route.path === '/api/dsh-structured-memory-store'), 'v3 mount must not register the legacy v2 store bridge')

    apply(fakeV2.ctx, { memoryDir: tmpV2.dir })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert(fakeV2.tools.save_memory !== undefined && fakeV2.tools.recall_memory !== undefined, 'legacy v2 surface must be mounted')
    assert(fakeV2.tools.note === undefined && fakeV2.tools.remember === undefined, 'v2 mount must not mount v3-only tools')
    assert(fakeV2.routes.some((route) => route.path === '/api/dsh-structured-memory-store'), 'v2 legacy bridge must be mounted')
    assert(!fakeV2.routes.some((route) => route.path === '/api/dsh-structured-memory-v3'), 'v2 mount must not register the v3 bridge')
  } finally {
    try { fakeV3.disposers.forEach((dispose) => { try { dispose() } catch { /* */ } }) } catch { /* */ }
    await new Promise((resolve) => setTimeout(resolve, 50))
    await tmpV3.dispose()
    await tmpV2.dispose()
  }
})

test('v3 plugin: v3Enabled mounts v3 on an unmigrated v2 store, reports migration status, and migrates from /memory migrate', async () => {
  const tmp = await tempDir()
  const fake = fakePluginCtx()
  try {
    const profile = { version: 1, updatedAt: 1800000000000, sections: { identity: ['Ryo 测试用户'], work: ['负责实践教学'], personal: [], technical: [], style: [] } }
    const profileText = JSON.stringify(profile, null, 2)
    await writeFile(join(tmp.dir, 'profile.json'), profileText)
    await writeFile(join(tmp.dir, 'global.json'), '[]\n')

    // v3Enabled true → v3 mounts immediately even before migration; migration status is visible
    const runtime = apply(fake.ctx, { memoryDir: tmp.dir, v3Enabled: true })
    await runtime.initialized
    assert(fake.tools.remember !== undefined && fake.tools.note !== undefined, 'v3 tools must mount when v3Enabled is true')
    assert(fake.routes.some((route) => route.path === '/api/dsh-structured-memory-v3'), 'v3 bridge must be available for the migration wizard')
    const before = await runtime.migrationStatus()
    assertEqual(before.v2Present, true)
    assertEqual(before.v3Empty, true)
    assertEqual(before.migrated, false)
    assertEqual(before.v2Counts.profilePoints, 2)
    const statusBefore = await runtime.inspectStatus()
    assertEqual(statusBefore.migration.v2Present, true)
    assertEqual(statusBefore.migration.v3Empty, true)

    // /memory migrate without --confirm is refused and writes nothing
    const noConfirm = await fake.commands.memory.handler({ rawInput: 'migrate', agent: { id: 's1' } })
    assertEqual(noConfirm.kind, 'error')
    assert(String(noConfirm.text).includes('--confirm'))
    assertEqual(v3StorePresent({ memoryDir: tmp.dir }), false, 'no migration without confirmation')

    // confirm → v3 store is created and the SAME running runtime sees the data (no restart)
    const migrated = await fake.commands.memory.handler({ rawInput: 'migrate --confirm', agent: { id: 's1' } })
    assertEqual(migrated.kind, 'success')
    assert(String(migrated.text).includes('迁移完成'))
    assertEqual(v3StorePresent({ memoryDir: tmp.dir }), true)
    assertEqual(await (await import('node:fs/promises')).readFile(join(tmp.dir, 'profile.json'), 'utf8'), profileText, 'v2 files must stay untouched')
    const current = await runtime.repo.readCurrent()
    assertEqual(current.revision, 1)
    assert(current.store.keys.filter((k) => k.status === 'active' && k.kind === 'profile').length >= 2, 'migrated profile keys must be active L2')
    const doctor = await runtime.doctor()
    assertEqual(doctor.ok, true)
    assertEqual(doctor.dirtyV2.dirty, false)
    const after = await runtime.migrationStatus()
    assertEqual(after.migrated, true)
    assertEqual(after.v3Empty, false)
    assertEqual(after.dirty, false)
  } finally {
    try { fake.disposers.forEach((dispose) => { try { dispose() } catch { /* */ } }) } catch { /* */ }
    await new Promise((resolve) => setTimeout(resolve, 50))
    await tmp.dispose()
  }
})

test('v3 plugin: unset v3Enabled falls back to v2 for an unmigrated store, exposes /memory migrate, then switches after restart', async () => {
  const tmp = await tempDir()
  const fakeV2 = fakePluginCtx()
  const fakeAfter = fakePluginCtx()
  try {
    const profile = { version: 1, updatedAt: 1800000000000, sections: { identity: ['Ryo 测试用户'], work: ['负责实践教学'], personal: [], technical: [], style: [] } }
    await writeFile(join(tmp.dir, 'profile.json'), JSON.stringify(profile))
    await writeFile(join(tmp.dir, 'global.json'), '[]\n')

    apply(fakeV2.ctx, { memoryDir: tmp.dir })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert(fakeV2.tools.save_memory !== undefined, 'legacy tools should be active in the fallback state')
    assert(fakeV2.tools.remember === undefined, 'v3 tools must not mount in unset-v3Enabled fallback')
    assert(fakeV2.commands.memory !== undefined, 'the /memory migration helper must be registered in v2 fallback mode')

    const status = await fakeV2.commands.memory.handler({ rawInput: 'status', agent: { id: 's1' } })
    assertEqual(status.kind, 'success')
    assert(String(status.text).includes('v2 兼容模式'))
    const migrated = await fakeV2.commands.memory.handler({ rawInput: 'migrate --confirm', agent: { id: 's1' } })
    assertEqual(migrated.kind, 'success')
    assertEqual(v3StorePresent({ memoryDir: tmp.dir }), true)

    // next start: v3 auto-detected because a migrated v3 store exists
    const runtime = apply(fakeAfter.ctx, { memoryDir: tmp.dir })
    await runtime.initialized
    assert(fakeAfter.tools.remember !== undefined && fakeAfter.tools.note !== undefined, 'v3 tools should mount after migration')
    assertEqual((await runtime.repo.readCurrent()).revision, 1)
  } finally {
    try { fakeV2.disposers.forEach((dispose) => { try { dispose() } catch { /* */ } }) } catch { /* */ }
    try { fakeAfter.disposers.forEach((dispose) => { try { dispose() } catch { /* */ } }) } catch { /* */ }
    await new Promise((resolve) => setTimeout(resolve, 50))
    await tmp.dispose()
  }
})

test('v3 config: applyConfigField handles flat volatile writes and a provider/model pair saved one field at a time', () => {
  const config = normalizeConfig({ memoryDir: '/tmp/dsm-config-test' })
  assertEqual(config.memoryModel, null)
  // provider saved before model (the page saves each field separately) must not be lost
  applyConfigField(config, 'memoryModelProvider', 'prov-1')
  assertEqual(config.memoryModel, null, 'half pair is not materialised')
  assertEqual(config._memoryModelDraft.provider, 'prov-1')
  applyConfigField(config, 'memoryModel', 'model-a')
  assertEqual(config.memoryModel, { provider: 'prov-1', model: 'model-a', reasoningEffort: 'high' })
  applyConfigField(config, 'memoryModelReasoningEffort', 'max')
  assertEqual(config.memoryModel.reasoningEffort, 'max')
  // capture model override behaves the same and inherits the memory effort by default
  applyConfigField(config, 'captureModelProvider', 'prov-c')
  applyConfigField(config, 'captureModel', 'model-c')
  assertEqual(config.captureModel, { provider: 'prov-c', model: 'model-c', reasoningEffort: 'max' })
  // ordinary flat fields
  applyConfigField(config, 'autoMode', 'conservative'); assertEqual(config.autoMode, 'conservative')
  applyConfigField(config, 'autoDream', false); assertEqual(config.autoDream, false)
  applyConfigField(config, 'captureEnabled', false); assertEqual(config.capture.enabled, false)
  applyConfigField(config, 'injectTotalBytes', 14336); assertEqual(config.budgets.totalBytes, 14336)
  applyConfigField(config, 'injectCapabilityFloorBytes', 99999); assertEqual(config.budgets.floors.capability, config.budgets.caps.capability, 'floor is clamped to cap')
  applyConfigField(config, 'maxActivePerLayer', 12); assertEqual(config.validation.maxActivePerLayer, 12)
  applyConfigField(config, 'maxDailyOutputTokens', 12345); assertEqual(config.budget.maxDailyOutputTokens, 12345)
  // clearing a provider clears both the pair and the draft half (no stale model)
  applyConfigField(config, 'memoryModelProvider', '')
  assertEqual(config.memoryModel, null)
  assertEqual(config._memoryModelDraft.provider, '')
  assertEqual(config._memoryModelDraft.model, '')
  applyConfigField(config, 'captureModel', '')
  assertEqual(config.captureModel, null)
})

test('v3 config: every page-writable setting is declared volatile in the plugin Config schema', async () => {
  const { readFile } = await import('node:fs/promises')
  const bridgeSource = await readFile(new URL('../src/adapters/bridge.js', import.meta.url), 'utf8')
  const pluginSource = await readFile(new URL('../src/plugin.js', import.meta.url), 'utf8')
  const start = bridgeSource.indexOf('const ALLOWED_SETTINGS = Object.freeze({')
  const end = bridgeSource.indexOf('\n})', start)
  assert(start >= 0 && end > start, 'ALLOWED_SETTINGS block not found')
  const block = bridgeSource.slice(start, end)
  const fields = [...block.matchAll(/^\s{2}([A-Za-z0-9_]+):\s*\{/gm)].map((match) => match[1])
  assert(fields.length >= 20, `expected >=20 writable settings, got ${fields.length}`)
  for (const field of fields) {
    const pattern = new RegExp(`${field}:\\s*z\\.[^\\n,]*\\.volatile\\(\\)`)
    assert(pattern.test(pluginSource), `Config field "${field}" must be .volatile() or DSH settings.mutate will reject it ("is not volatile")`)
  }
})
