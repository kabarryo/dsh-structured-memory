/**
 * v3 panel UI contract test (no browser):
 *  - loads client.js through the real __ModuleLoader__ factory in a vm sandbox;
 *  - renders V3Panel with a minimal hook runtime and a mock v3 bridge;
 *  - checks the redesigned dashboard / layer explorer / dream review / settings
 *    views actually render (migration wizard, quota bars, evidence chain, review
 *    ops, settings sections) and that key actions hit the right bridge actions.
 *
 * It is a render-logic smoke test, not a visual/CSS review.
 */
import { test, assert, assertEqual } from './lib/harness.mjs'
import vm from 'node:vm'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { validatePatchShape } from '../src/dream/patch.js'

const CLIENT_PATH = fileURLToPath(new URL('../client.js', import.meta.url))
const SOURCE = fs.readFileSync(CLIENT_PATH, 'utf8')
const NOW = 1_800_000_000_000

function findAll(tree, pred, out = []) {
  if (tree === null || tree === undefined || typeof tree !== 'object') return out
  if (Array.isArray(tree)) { for (const item of tree) findAll(item, pred, out); return out }
  if (tree.props && pred(tree)) out.push(tree)
  if (tree.children) for (const child of tree.children) findAll(child, pred, out)
  return out
}

function textOf(tree) {
  if (tree === null || tree === undefined || tree === false || tree === true) return ''
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(textOf).join(' ')
  if (typeof tree !== 'object') return ''
  if (typeof tree.type === 'function' || tree.type === 'svg') return ''
  return (tree.children || []).map(textOf).join(' ')
}

function byClass(tree, cls) {
  return findAll(tree, (el) => typeof el.props.className === 'string' && el.props.className.split(' ').includes(cls))
}
function byText(tree, pred, text) {
  return findAll(tree, (el) => typeof el.props.className === 'string' && pred(el) && textOf(el).includes(text))
}

function buildFixtures() {
  const text = '端口固定为 3080，日志目录是 /var/log/dsm'
  const detail = {
    id: 'd_abc123', layer: 'detail', title: '端口固定为 3080', content: text, quote: text, kind: 'decision',
    evidenceGrade: 'primary', status: 'recorded', scope: { level: 'global' }, trust: 'standard', tags: ['e2e'],
    createdAt: new Date(NOW - 3600000).toISOString(), files: [{ path: '/tmp/a.js', action: 'modified' }],
    externalRefs: ['https://example.com/x'], createdRevision: 1, derivedFrom: [],
    source: { actor: 'user', sessionId: 's1', seq: 1, at: new Date(NOW).toISOString(), compactionId: 'c-s1', summarySeq: 10 },
    generatedBy: { kind: 'agent' },
  }
  const key = {
    id: 'k_abc123', layer: 'key', title: '端口固定为 3080', statement: '端口固定为 3080', kind: 'decision', importance: 4,
    status: 'active', scope: { level: 'global' }, trust: 'standard', tags: ['e2e'],
    createdAt: new Date(NOW - 1800000).toISOString(), pin: true, derivedFrom: ['d_abc123'], createdRevision: 2,
    generatedBy: { kind: 'agent' },
  }
  const experience = {
    id: 'e_abc123', layer: 'experience', title: '本地部署服务时', situation: '本地部署服务时', insight: '端口与日志目录应一起固定',
    action: '启动前检查', outcome: '成功', limits: '仅本机', confidence: 'high', status: 'active',
    scope: { level: 'global' }, trust: 'standard', tags: [], createdAt: new Date(NOW - 1200000).toISOString(),
    context: { scopeKey: 'global', family: 'deployment', contextKey: 'ctx1234567890' },
    derivedFrom: ['k_abc123', 'k_def456'], createdRevision: 3, generatedBy: { kind: 'agent' },
  }
  const capability = {
    id: 'c_abc123', layer: 'capability', title: '本地服务启动前核对清单', principle: '本地服务启动前同时核对端口与日志目录',
    procedure: ['确认端口', '确认日志可写'], trigger: '部署本地服务时', guardrails: ['不得跳过权限检查'], limits: '仅本机环境',
    validations: [], confidence: 'medium', status: 'active', scope: { level: 'global' }, trust: 'standard', tags: [],
    createdAt: new Date(NOW - 600000).toISOString(), derivedFrom: ['e_abc123', 'e_def456'], createdRevision: 4,
    generatedBy: { kind: 'agent' },
  }
  const overview = {
    ok: true, revision: 4, generatedAt: new Date(NOW).toISOString(),
    counts: { details: 77, keys: 33, experiences: 2, capabilities: 1, suppressions: 0 },
    statusCounts: { detail: { recorded: 76, corrected: 1 }, key: { active: 32, candidate: 1 }, experience: { active: 2 }, capability: { active: 1 } },
    activeCounts: { keys: 32, experiences: 2, capabilities: 1 },
    injection: {
      sessionId: 's1', mode: 'session-snapshot', pinned: true, revision: 4, pinnedRevision: 4,
      pinRevision: 4, currentRevision: 4, newerThanPin: false,
      scope: { levels: ['global', 'workspace', 'project'], summary: 'global + workspace + project' },
      sessionSnapshot: { available: true, sessionId: 's1', revision: 4, scope: { levels: ['global', 'workspace', 'project'], summary: 'global + workspace + project' } },
      metrics: {
        revision: 4, totalBytes: 12288, reserveBytes: 1024, usedBytes: 1800, contentBytes: 1300,
        layers: [
          { layer: 'capability', chinese: '泛化能力', capBytes: 2048, floorBytes: 1024, quotaBytes: 2048, shown: 1, total: 1, bytes: 200, truncated: false },
          { layer: 'experience', chinese: '持续经验', capBytes: 2048, floorBytes: 1024, quotaBytes: 2048, shown: 2, total: 2, bytes: 400, truncated: false },
          { layer: 'key', chinese: '关键信息', capBytes: 7168, floorBytes: 2048, quotaBytes: 7168, shown: 33, total: 33, bytes: 700, truncated: false },
        ],
        tokens: { estimate: 420, dsh: 300 },
      },
      text: '<memory_data revision="4">...</memory_data>',
    },
    health: { ok: true, issues: [], coordinator: 'ok' },
    lastCompaction: { compactionId: 'c-s1', sessionId: 's1', summarySeq: 10, status: 'captured', capturedAt: NOW - 3600000 },
    catchup: { unavailable: false },
    model: { selected: true, provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    autoMode: 'balanced', autoDream: true, cyclesToday: { count: 1, max: 4 },
    pendingReviewCount: 1, pendingReviews: ['dream_gen_1'],
    migration: {
      v2Present: true, v2Counts: { sessions: 22, memories: 76, profilePoints: 33, globalEntries: 22, corrections: 0 },
      migrated: false, dirty: false, changedFiles: [], v3Empty: true, revision: 4,
    },
    recentRevisions: [
      { revision: 4, parent: 3, reason: 'dream:generalize', revertedTo: null, createdAt: new Date(NOW - 600000).toISOString(), counts: { details: 77, keys: 33, experiences: 2, capabilities: 1 } },
      { revision: 3, parent: 2, reason: 'remember:decision', revertedTo: null, createdAt: new Date(NOW - 1200000).toISOString(), counts: { details: 76, keys: 33, experiences: 2, capabilities: 0 } },
    ],
  }
  const listItem = (layer, obj, extra = {}) => ({
    id: obj.id, layer, title: obj.title, status: obj.status, kind: obj.kind ?? null, scope: obj.scope, tags: obj.tags,
    snippet: obj.statement || obj.insight || obj.principle || obj.content || '', summary: obj.statement || obj.insight || obj.principle || obj.content || '',
    createdAt: obj.createdAt, ...extra,
  })
  const lists = {
    detail: { ok: true, revision: 4, total: 1, nextCursor: null, indexRebuilt: false, items: [listItem('detail', detail, { evidenceGrade: 'primary' })] },
    key: { ok: true, revision: 4, total: 1, nextCursor: 1, indexRebuilt: false, items: [listItem('key', key, { importance: 4, pin: true })] },
    experience: { ok: true, revision: 4, total: 1, nextCursor: null, items: [listItem('experience', experience, { confidence: 'high' })] },
    capability: { ok: true, revision: 4, total: 1, nextCursor: null, items: [listItem('capability', capability, { confidence: 'medium' })] },
  }
  const getResult = (layer, obj) => ({
    ok: true, found: true, revision: 4, layer, object: obj,
    evidence: layer === 'detail'
      ? { directDetailIds: [], details: [], rootDetailIds: [obj.id], families: ['session:s1'], primaryFamilies: ['session:s1'] }
      : { directDetailIds: [detail.id], details: [detail], rootDetailIds: [detail.id], families: ['session:s1'], primaryFamilies: ['session:s1'] },
    children: layer === 'detail' ? [{ id: key.id, layer: 'key', title: key.title, status: 'active' }] : [],
    pinnedRevision: 4, newerThanPin: false,
  })
  const reviewArtifact = {
    ok: true, id: 'dream_gen_1', currentRevision: 4, stale: false, pendingOpIndexes: [0], artifact: {
      job: {
        id: 'dream_gen_1', stage: 'generalize', status: 'awaiting_review', createdAt: NOW - 60000,
        model: 'deepseek-v4.1-flash', provider: 'opencode-go', reasoningEffort: 'high',
        usage: { inputTokens: 400, outputTokens: 200, cacheTokens: 0, totalTokens: 600 },
      },
      base: { baseRevision: 4 },
      patch: {
        schema: 'dsm.dream.patch/1', stage: 'generalize', baseRevision: 4, summary: '跨情境原则',
        ops: [{
          op: 'create_capability', tmpId: 'c1', principle: '本地服务启动前同时核对端口与日志目录', trigger: '部署本地服务时',
          guardrails: ['不得跳过权限检查'], limits: '仅本机环境', procedure: ['确认端口', '确认日志可写'], derivedFrom: ['e_abc123', 'e_def456'],
        }],
      },
      validation: {
        ok: true, errors: [], warnings: [], model: 'deepseek-v4.1-flash', provider: 'opencode-go',
        usage: { inputTokens: 400, outputTokens: 200, cacheTokens: 0, totalTokens: 600 },
        ops: [{ index: 0, op: 'create_capability', decision: 'review', reasons: ['l4-no-migration-validation'] }],
      },
      review: { status: 'pending', baseRevision: 4, createdAt: NOW - 60000, pendingOpIndexes: [0], ops: [{ index: 0, op: 'create_capability', decision: 'review', reasons: ['l4-no-migration-validation'] }] },
    },
    diff: {
      beforeRevision: 4, beforeSource: 'baseRevision', originalBeforeRevision: 4, originalBeforeSource: 'baseRevision',
      ops: [{
        index: 0, op: 'create_capability', targetId: 'c1', targetLayer: null, decision: 'review', pending: true,
        isCreate: true, targetFound: false, beforeSource: 'none', beforeAvailable: true,
        changes: [{ field: 'principle', before: null, after: '本地服务启动前同时核对端口与日志目录', beforeAvailable: true }],
        note: null,
      }],
    },
  }
  const dreams = {
    ok: true,
    currentRevision: 4,
    jobs: [
      { id: 'dream_gen_1', kind: 'dream', stage: 'generalize', status: 'awaiting_review', baseRevision: 3, createdAt: NOW - 60000, updatedAt: NOW - 60000, error: null },
      { id: 'dream_int_1', kind: 'dream', stage: 'integrate', status: 'applied', baseRevision: 2, createdAt: NOW - 120000, updatedAt: NOW - 110000, error: null },
    ],
    pendingReviews: [{ id: 'dream_gen_1', stage: 'generalize', baseRevision: 4, stale: false, createdAt: NOW - 60000, summary: '跨情境原则', opCount: 1, status: 'pending' }],
    cycles: { today: 1, last: { trigger: 'manual', outcome: 'completed', startedAt: NOW - 60000 }, usageToday: { inputTokens: 400, outputTokens: 200, calls: 1 } },
    lock: { held: false },
  }
  const settingsData = {
    ok: true,
    config: {
      root: '/tmp/x/v3', memoryDir: '/tmp/x', autoMode: 'balanced', autoDream: true, idleMinutes: 10, cooldownMinutes: 60,
      maxCyclesPerDay: 4, batchSize: 50, retainGenerations: 20, backupRetainDays: 7,
      injectTotalBytes: 12288, injectReserveBytes: 1024, injectCapabilityBytes: 2048, injectExperienceBytes: 2048, injectKeyBytes: 7168,
      injectCapabilityFloorBytes: 1024, injectExperienceFloorBytes: 1024, injectKeyFloorBytes: 2048,
      memoryModelProvider: 'opencode-go', memoryModel: 'deepseek-v4.1-flash', memoryModelReasoningEffort: 'high',
      captureModelProvider: '', captureModel: '', captureModelReasoningEffort: '', captureEnabled: true,
      maxShadowedMessages: 80, maxInputChars: 160000, maxInputTokensPerCall: 80000, maxOutputTokensPerCall: 24000,
      maxDailyInputTokens: 400000, maxDailyOutputTokens: 160000, minL2Sources: 2, maxActiveTotal: 500, maxActivePerLayer: 300, maxRecordChars: 8000,
    },
    catalog: {
      ok: true,
      providers: [{ id: 'opencode-go', name: 'opencode-go' }, { id: 'opencode-go-2', name: '备用' }],
      models: [{ id: 'deepseek-v4.1-flash', name: 'V4.1 Flash', efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] }],
      provider: 'opencode-go',
    },
  }
  const doctor = {
    ok: true,
    report: { ok: true, node: 'v26.15.0', revision: 4, invariants: { ok: true, errors: [], warnings: [] }, index: { ok: true, errors: [] }, coordinator: 'ok', dirtyV2: { dirty: false }, pendingReviews: ['dream_gen_1'] },
  }
  return { detail, key, experience, capability, overview, lists, getResult, reviewArtifact, dreams, settingsData, doctor }
}

/** Boot the client module with a tiny hooks runtime and a mock v3 bridge. */
function loadPanel(mutate) {
  const fixtures = buildFixtures()
  if (typeof mutate === 'function') mutate(fixtures)
  const calls = []
  const getCalls = []
  let captured = null
  const hooks = []
  const effectSlots = []
  let cursor = 0
  let pendingEffects = []
  let dirty = false
  const react = {
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    useState(init) {
      const i = cursor++
      if (i >= hooks.length) hooks[i] = typeof init === 'function' ? init() : init
      const set = (value) => {
        const next = typeof value === 'function' ? value(hooks[i]) : value
        if (!Object.is(next, hooks[i])) { hooks[i] = next; dirty = true }
      }
      return [hooks[i], set]
    },
    useEffect(fn, deps) { pendingEffects.push({ fn, deps }) },
  }
  const fakeDocument = {
    getElementById: () => null,
    createElement: () => ({ style: {}, appendChild() {}, setAttribute() {}, click() {}, remove() {} }),
    head: { appendChild() {} },
    body: { appendChild() {} },
  }
  const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj })
  async function fakeFetch(url, init) {
    const method = (init && init.method) || 'GET'
    const u = new URL(url, 'http://127.0.0.1')
    const view = u.searchParams.get('view')
    if (method === 'GET') {
      if (view !== 'bootstrap') getCalls.push({ view, params: Object.fromEntries(u.searchParams.entries()) })
      if (view === 'bootstrap') return json({ ok: true, token: 'testtoken' })
      if (view === 'overview') return json(fixtures.overview)
      if (view === 'list') return json(fixtures.lists[u.searchParams.get('layer')] || { ok: true, items: [], total: 0, revision: 4 })
      if (view === 'get') {
        const id = u.searchParams.get('id')
        if (id === fixtures.detail.id) return json(fixtures.getResult('detail', fixtures.detail))
        if (id === fixtures.key.id) return json(fixtures.getResult('key', fixtures.key))
        if (id === fixtures.experience.id) return json(fixtures.getResult('experience', fixtures.experience))
        return json(fixtures.getResult('capability', fixtures.capability))
      }
      if (view === 'dreams') return json(fixtures.dreams)
      if (view === 'review') return json(fixtures.reviewArtifact)
      if (view === 'settings') return json(fixtures.settingsData)
      if (view === 'doctor') return json(fixtures.doctor)
    }
    if (method === 'POST') {
      const body = JSON.parse(init.body || '{}')
      calls.push({ action: body.action, body })
      if (body.action === 'dream.run') return json({ ok: true, status: 'completed', stages: [{ stage: 'integrate', status: 'applied' }], pending: [] })
      if (body.action === 'review.accept') return json({ ok: true, status: 'accepted', revision: 5 })
      if (body.action === 'review.reject') return json({ ok: true, status: 'rejected' })
      if (body.action === 'settings.save') return json({ ok: true, field: body.field, value: body.value })
      if (body.action === 'migration.run') return json({ ok: true, revision: 1, counts: { details: 77, keys: 33, experiences: 0, capabilities: 0 } })
      if (body.action === 'export') return json({ ok: true, format: 2, filename: 'export.json', bundle: { kind: 'x', payload: {} }, revision: 4, size: 10 })
      if (body.action === 'import.preview') return json({ ok: true, format: 2, preview: { ok: true, dryRun: true, imported: { details: 1 } } })
      if (body.action === 'feedback' || body.action === 'forget' || body.action === 'purge') return json({ ok: true, revision: 5 })
      if (body.action === 'refresh') return json({ ok: true, revision: 4 })
      if (body.action === 'remember') return json({
        ok: true,
        id: 'd_remembered_1',
        revision: 5,
        layer: 'detail',
        item: { id: 'd_remembered_1', layer: 'detail', content: body.content, scope: { level: 'global' } },
        redacted: 0,
      })
      if (body.action === 'captures.backfill') {
        if (body.confirm === true) {
          return json({
            ok: true, dryRun: false, confirm: true, confirmed: true, total: 1, processed: 1,
            captured: 1, detailsAppended: 2, failed: 0, skipped: 0, duplicate: 0, budgetPaused: 0,
            remaining: 1, results: [{ jobId: 'job_a', status: 'captured', detailIds: ['d_new_1', 'd_new_2'], revision: 5 }],
          })
        }
        return json({
          ok: true, dryRun: true, confirm: false, confirmed: false, total: 2, retryableCount: 1,
          estimatedInputTokens: 1200, remaining: 2,
          pending: [
            { jobId: 'job_a', sessionId: 's1', compactionId: 'cmp_a', mode: 'backfill', retryable: true, reason: null, inputSource: 'session-log', estimatedInputTokens: 1200 },
            { jobId: 'job_b', sessionId: 's2', compactionId: 'cmp_b', mode: 'retry', retryable: false, reason: 'missing-retry-inputs', inputSource: null, estimatedInputTokens: null },
          ],
        })
      }
      if (body.action === 'capabilities.validate') {
        return json({
          ok: true, capabilityId: body.capabilityId, l3Id: body.l3Id, outcome: body.outcome,
          status: body.outcome === 'success' ? 'active' : 'contested', revision: 5,
          evidenceDetailId: 'd_operator_1',
          validation: { l3Id: body.l3Id, outcome: body.outcome, createdBy: 'operator', contextKey: 'ctx-op' },
        })
      }
      return json({ ok: true })
    }
    throw new Error('unexpected fetch ' + method + ' ' + url)
  }
  const sandbox = {
    window: { __ModuleLoader__: { load: (def) => { captured = def } } },
    document: fakeDocument,
    URLSearchParams, fetch: fakeFetch, console, setTimeout, clearTimeout,
    Blob: class {}, URL: { createObjectURL: () => 'blob:', revokeObjectURL() {} },
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'client.js' })
  if (captured === null) throw new Error('module loader was not called')
  const mod = captured.factory((name) => { if (name === 'react') return react; throw new Error('unexpected require ' + name) })
  function depsChanged(a, b) {
    if (a === undefined || b === undefined) return true
    if (a.length !== b.length) return true
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return true
    return false
  }
  async function render(Component, props = {}) {
    for (let guard = 0; guard < 80; guard++) {
      cursor = 0
      pendingEffects = []
      dirty = false
      const tree = Component(props)
      const toRun = []
      for (let i = 0; i < pendingEffects.length; i++) {
        const eff = pendingEffects[i]
        if (!effectSlots[i] || depsChanged(effectSlots[i].deps, eff.deps)) { effectSlots[i] = eff; toRun.push(eff) }
      }
      for (const eff of toRun) {
        const result = eff.fn()
        if (result && typeof result.then === 'function') await result
      }
      await new Promise((resolve) => setTimeout(resolve, 15))
      if (!dirty) return tree
    }
    throw new Error('render loop limit exceeded')
  }
  return { mod, render, calls, getCalls, fixtures }
}

function mustInclude(text, labels, label) {
  for (const needle of labels) assert(text.includes(needle), `${label}: missing "${needle}"`)
}

test('v3 ui: client module loads via __ModuleLoader__, registers the row-config slot and exposes the panel', () => {
  const ui = loadPanel()
  assert(typeof ui.mod.apply === 'function')
  assertEqual(ui.mod.inject, ['slots'])
  assert(typeof ui.mod.__internals.V3Panel === 'function')
  assert(typeof ui.mod.__internals.RowConfig === 'function')
  assert(typeof ui.mod.__internals.V3_CSS === 'string' && ui.mod.__internals.V3_CSS.includes('--dsw-alias-'), 'CSS should use DSH theme tokens')
  assert(ui.mod.__internals.V3_CSS.includes('@media (max-width:900px)'), 'panel CSS should be responsive')
  const registered = []
  ui.mod.apply({ slots: { inject: (_name, fn) => fn(), register: (key, comp) => { registered.push({ key, comp }); return () => {} } } })
  assertEqual(registered.length, 1)
  assertEqual(registered[0].key.name, 'plugins.row.config')
  assertEqual(registered[0].key.key, 'dsh-structured-memory#dsh-structured-memory')
  assert(typeof registered[0].comp === 'function')
})

test('v3 ui: overview renders KPIs, injection quota, migration wizard, timeline and ops', async () => {
  const ui = loadPanel()
  const tree = await ui.render(ui.mod.__internals.V3Panel)
  const txt = textOf(tree)
  mustInclude(txt, ['结构化记忆', 'v3 · 四层模型', '概览', '详细情报', '关键信息', '持续经验', '泛化能力', '梦境与复核', '设置与数据'], 'hero/tabs')
  mustInclude(txt, ['注入配额', '1,800 B / 12,288 B', '33/33 条', '2/2 条', '1/1 条', '已 pin 会话快照', 'rev 4', '会话 s1', 'scope global + workspace + project', 'L1 详细情报默认不注入'], 'injection')
  mustInclude(txt, ['自动梦境与当前状态', '今日 cycle', '模型', 'opencode-go/deepseek-v4.1-flash', '刷新注入快照', '运行 doctor'], 'ops')
  mustInclude(txt, ['修订时间线', '梦境 · generalize', '用户记住'], 'timeline')
  mustInclude(txt, ['检测到 v2 记忆数据，尚未迁移到 v3', '22 个会话', '33 个画像要点', '备份并迁移到 v3'], 'migration banner')
  mustInclude(txt, ['L1 详细情报', '77', 'active 32', 'active 2', 'active 1'], 'kpis')
  // 4 KPI cards, 7 tabs, migration action in banner
  assertEqual(byClass(tree, 'dsv-kpi').length, 4)
  assertEqual(byClass(tree, 'dsv-tab').length, 7)
  assert(byClass(tree, 'dsv-alert').length >= 1, 'migration banner should be an alert')
  // migration wizard two-step: arm → confirm calls migration.run {confirm:true}
  const arm = byText(tree, (el) => el.props.className === 'dsv-btn primary', '备份并迁移到 v3')[0]
  assert(arm && typeof arm.props.onClick === 'function')
  arm.props.onClick()
  const armed = await ui.render(ui.mod.__internals.V3Panel)
  const confirm = byText(armed, (el) => el.props.className === 'dsv-btn primary', '确认迁移（自动备份 v2）')[0]
  assert(confirm, 'armed migration should show confirm button')
  confirm.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  const after = await ui.render(ui.mod.__internals.V3Panel)
  assert(ui.calls.some((c) => c.action === 'migration.run' && c.body.confirm === true), 'confirm should call migration.run')
  assert(textOf(after).length > 0)
})

test('v3 ui: layer explorer lists items, opens evidence detail and fires feedback/forget actions', async () => {
  const ui = loadPanel()
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  const keyKpi = byClass(tree, 'dsv-kpi').find((el) => textOf(el).includes('关键信息'))
  assert(keyKpi, 'key KPI card expected')
  keyKpi.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  let txt = textOf(tree)
  mustInclude(txt, ['端口固定为 3080', '生效中', '权重 4', 'pin', '共 1 条'], 'key list')
  assertEqual(byClass(tree, 'dsv-item').length, 1)
  byClass(tree, 'dsv-item')[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  txt = textOf(tree)
  mustInclude(txt, ['证据链', '根证据 1', 'primary 来源族 1', 'primary', '原话', '派生它的对象', '用户反馈', '有用', '没用', '已过期', '已纠正', '遗忘（抑制重抽取）', '仅归档（保留，不抑制）', '隐私硬擦除'], 'detail')
  assertEqual(byClass(tree, 'dsv-evidence').length, 1)
  // feedback action
  const useful = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn'), '有用')[0]
  assert(useful, 'useful feedback button expected')
  useful.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  await ui.render(ui.mod.__internals.V3Panel)
  assert(ui.calls.some((c) => c.action === 'feedback' && c.body.objectId === 'k_abc123' && c.body.result === 'useful'), 'feedback action should be posted')
  // forget action
  tree = await ui.render(ui.mod.__internals.V3Panel)
  // explicit preserve mode stays available but is clearly labelled as archive-only
  const archiveButton = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn'), '仅归档（保留，不抑制）')[0]
  assert(archiveButton, 'explicit archive button expected')
  archiveButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert(ui.calls.some((c) => c.action === 'forget' && c.body.objectId === 'k_abc123' && c.body.mode === 'archive'), 'explicit archive should post mode=archive')
  // reopen the detail and use the default forget button (suppression)
  tree = await ui.render(ui.mod.__internals.V3Panel)
  byClass(tree, 'dsv-item')[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  const forgetButton = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn'), '遗忘（抑制重抽取）')[0]
  assert(forgetButton, 'default forget button expected')
  forgetButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert(ui.calls.some((c) => c.action === 'forget' && c.body.objectId === 'k_abc123' && c.body.mode === 'suppress'), 'default UI forget should post suppression')
  // switch to L1: detail view shows source/compaction metadata and files
  tree = await ui.render(ui.mod.__internals.V3Panel)
  const detailTab = findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('详细情报'))[0]
  detailTab.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  byClass(tree, 'dsv-item')[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  txt = textOf(tree)
  mustInclude(txt, ['primary · 一手', 'c-s1', 'summarySeq 10', '/tmp/a.js', 'https://example.com/x', '派生它的对象（1）'], 'L1 detail')
})

test('v3 ui: dreams review shows structured ops/validator reasons and posts accept; settings save diffs only', async () => {
  const ui = loadPanel()
  // Q1 producer shape: the review fixture's patch must be accepted by the
  // production dream-patch validator and carry no envelope fields.
  const fixturePatch = ui.fixtures.reviewArtifact.artifact.patch
  const shape = validatePatchShape(fixturePatch, { stage: 'generalize', baseRevision: 4 })
  assertEqual(shape.ok, true, `UI review patch fixture must pass validatePatchShape: ${JSON.stringify(shape.errors)}`)
  assert(!Object.prototype.hasOwnProperty.call(fixturePatch, 'usage') && !Object.prototype.hasOwnProperty.call(fixturePatch, 'model'), 'patch fixture must not contain usage/model')
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  const dreamsTab = findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('梦境与复核'))[0]
  dreamsTab.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  let txt = textOf(tree)
  mustInclude(txt, ['手动梦境', '立即运行梦境', '待复核提案', '最近作业', '跨情境原则', 'dream_gen_1', '已应用'], 'dreams')
  // run dream
  const run = byText(tree, (el) => el.props.className === 'dsv-btn primary', '立即运行梦境')[0]
  assert(run, 'run dream button expected')
  run.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  assert(!ui.calls.some((c) => c.action === 'dream.run'), 'with an actionable pending review, the first click only warns')
  assert(textOf(tree).includes('还有 1 个可处理的待复核提案'), 'run confirmation should explain the stale risk')
  const runConfirm = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn primary'), '仍然运行梦境')[0]
  assert(runConfirm, 'confirm-run button expected')
  runConfirm.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  await ui.render(ui.mod.__internals.V3Panel)
  assert(ui.calls.some((c) => c.action === 'dream.run'), 'dream.run should be posted')
  // open pending review
  tree = await ui.render(ui.mod.__internals.V3Panel)
  const pending = byClass(tree, 'dsv-item')[0]
  assert(pending, 'pending review item expected')
  pending.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  txt = textOf(tree)
  mustInclude(txt, ['新增泛化能力', '本地服务启动前同时核对端口与日志目录', '无迁移验证的 L4 需要人工确认', 'validator accept 0', 'review 1', '全部接受', '接受所选', '拒绝提案', '原始 op JSON'], 'review')
  // U2: real artifact usage/model (job/validation, never patch) and old→new diff.
  mustInclude(txt, ['opencode-go/deepseek-v4.1-flash', 'in 400', 'out 200', '合计 600 tokens', '旧值 → 新值（新建，旧值 ∅）', '旧：∅'], 'review usage/model + diff')
  assertEqual(byClass(tree, 'dsv-op').length, 1)
  // accept selected (all selected → null opIndexes)
  const accept = byText(tree, (el) => el.props.className === 'dsv-btn primary', '全部接受')[0]
  accept.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  await ui.render(ui.mod.__internals.V3Panel)
  assert(ui.calls.some((c) => c.action === 'review.accept' && c.body.id === 'dream_gen_1'), 'review.accept should be posted')

  // settings: switch mode -> dirty bar -> save posts settings.save for changed field
  tree = await ui.render(ui.mod.__internals.V3Panel)
  const settingsTab = findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('设置与数据'))[0]
  settingsTab.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  txt = textOf(tree)
  mustInclude(txt, ['记忆模型（用户选择）', '自主模式与调度', '注入预算（UTF-8 字节）', '捕获、预算与校验阈值', 'v2 → v3 迁移', '导出 / 导入与诊断', 'balanced', 'conservative', 'autonomous', '所有设置已保存'], 'settings')
  const conservative = byClass(tree, 'dsv-seg-opt').find((el) => textOf(el).includes('conservative'))
  assert(conservative, 'conservative mode option expected')
  conservative.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  txt = textOf(tree)
  mustInclude(txt, ['有 1 项未保存修改', '保存设置', '放弃'], 'dirty bar')
  const save = byText(tree, (el) => el.props.className === 'dsv-btn primary', '保存设置')[0]
  save.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 120))
  const saved = ui.calls.filter((c) => c.action === 'settings.save')
  assertEqual(saved.length, 1)
  assertEqual(saved[0].body.field, 'autoMode')
  assertEqual(saved[0].body.value, 'conservative')
})

test('v3 ui: panel CSS defines theme-aware tokens, responsive layout and accessible focus styles', () => {
  const css = loadPanel().mod.__internals.V3_CSS
  for (const token of ['--dsw-alias-bg-base', '--dsw-alias-bg-layer-2', '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-border-l1', '--dsw-alias-brand-primary', '--dsw-alias-state-success-primary', '--dsw-alias-state-warn-primary', '--dsw-alias-state-error-primary']) {
    assert(css.includes(token), `CSS should use ${token}`)
  }
  assert(css.includes(':focus-visible'), 'focus-visible styles should exist')
  assert(css.includes('@media (max-width:900px)') && css.includes('@media (max-width:560px)'), 'responsive breakpoints expected')
  assert(css.includes('.dsv-kpi') && css.includes('.dsv-injection-bar') && css.includes('.dsv-evidence') && css.includes('.dsv-op'))
})

test('v3 ui: review with auto-applied ops only allows selecting pending ops and sends only pending indexes', async () => {
  const ui = loadPanel((fixtures) => {
    const artifact = fixtures.reviewArtifact.artifact
    artifact.patch.stage = 'integrate'
    artifact.patch.ops = [
      { op: 'create_key', tmpId: 'ck1', statement: '已自动应用的命题', kind: 'fact', title: '自动', derivedFrom: ['d_abc123'] },
      { op: 'create_key', tmpId: 'ck2', statement: '待确认命题一', kind: 'fact', title: '待一', derivedFrom: ['d_abc123'] },
      { op: 'create_key', tmpId: 'ck3', statement: '待确认命题二', kind: 'fact', title: '待二', derivedFrom: ['d_abc123'] },
    ]
    artifact.validation.ops = [
      { index: 0, op: 'create_key', decision: 'accept', reasons: [] },
      { index: 1, op: 'create_key', decision: 'review', reasons: ['checkpoint-only-evidence'] },
      { index: 2, op: 'create_key', decision: 'review', reasons: ['checkpoint-only-evidence'] },
    ]
    artifact.review.pendingOpIndexes = [1, 2]
    artifact.review.ops = [
      { index: 0, op: 'create_key', decision: 'accept' },
      { index: 1, op: 'create_key', decision: 'review' },
      { index: 2, op: 'create_key', decision: 'review' },
    ]
    fixtures.reviewArtifact.pendingOpIndexes = [1, 2]
    fixtures.dreams.pendingReviews[0].opCount = 3
  })
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('梦境与复核'))[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  byClass(tree, 'dsv-item')[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  let txt = textOf(tree)
  mustInclude(txt, ['已自动应用', '待人工确认 2 项 · 已勾选 2 项', '接受所选（2）', '全部接受'], 'mixed review header')

  const boxes = findAll(tree, (el) => el.type === 'input' && el.props.type === 'checkbox')
  assertEqual(boxes.length, 2, 'only the two pending ops are selectable, not the auto-applied op')
  const labels = boxes.map((el) => el.props['aria-label'])
  assert(!labels.some((label) => label.includes('op 0')), `auto-applied op 0 must not be selectable: ${JSON.stringify(labels)}`)
  assert(labels.some((label) => label.includes('op 1')) && labels.some((label) => label.includes('op 2')), `pending ops should be selectable: ${JSON.stringify(labels)}`)

  // Uncheck op 1 → only op 2 remains selected → the request must carry [2], never the applied index 0.
  boxes.find((el) => el.props['aria-label'].includes('op 1')).props.onChange({ target: { checked: false } })
  tree = await ui.render(ui.mod.__internals.V3Panel)
  txt = textOf(tree)
  mustInclude(txt, ['已勾选 1 项', '接受所选（1）'], 'after unchecking op 1')
  byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn soft'), '接受所选（1）')[0].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  let accepts = ui.calls.filter((call) => call.action === 'review.accept')
  assertEqual(accepts.length, 1)
  assertEqual(accepts[0].body.id, 'dream_gen_1')
  assertEqual(JSON.stringify(accepts[0].body.opIndexes), JSON.stringify([2]), 'only the pending op index may be sent')

  // Reopen the (fake, still pending) review and use 全部接受: no explicit indexes → backend accepts all pending.
  tree = await ui.render(ui.mod.__internals.V3Panel)
  const item = byClass(tree, 'dsv-item')[0]
  assert(item, 'pending review should still be listed')
  item.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  byText(tree, (el) => el.props.className === 'dsv-btn primary', '全部接受')[0].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  accepts = ui.calls.filter((call) => call.action === 'review.accept')
  assertEqual(accepts.length, 2)
  assert(!('opIndexes' in accepts[1].body), '全部接受 should let the backend default to all pending ops')
})

test('v3 ui: a stale review is flagged, cannot be accepted, and can be rejected/closed; stale list items are marked', async () => {
  const ui = loadPanel((fixtures) => {
    fixtures.reviewArtifact.currentRevision = 5
    fixtures.reviewArtifact.stale = true
    fixtures.reviewArtifact.artifact.review.baseRevision = 4
    fixtures.dreams.currentRevision = 5
    fixtures.dreams.pendingReviews[0].stale = true
    fixtures.dreams.pendingReviews[0].baseRevision = 4
  })
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('梦境与复核'))[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  let txt = textOf(tree)
  mustInclude(txt, ['1 项已过期', '1 个待复核提案已过期', '已过期 · base 4', '0 项可处理'], 'stale pending list')
  byClass(tree, 'dsv-item')[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  txt = textOf(tree)
  mustInclude(txt, ['此复核已过期（stale），不能再接受', 'baseRevision', '4 / 当前 5', '拒绝并关闭'], 'stale review panel')
  assertEqual(byText(tree, (el) => el.props.className === 'dsv-btn primary', '全部接受').length, 0, 'stale review must not offer accept')
  assertEqual(byText(tree, (el) => el.props.className === 'dsv-btn soft', '接受所选').length, 0, 'stale review must not offer accept-selected')
  const reject = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn danger'), '拒绝并关闭')[0]
  assert(reject, 'stale review should offer reject-and-close')
  reject.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert(ui.calls.some((call) => call.action === 'review.reject' && call.body.id === 'dream_gen_1'), 'reject should be posted for a stale review')
  assert(!ui.calls.some((call) => call.action === 'review.accept'), 'no accept may be attempted for a stale review')
})

test('v3 ui: review panel marks un-acceptable ops (证据不足，不可激活), keeps protection visible and sends only acceptable ops', async () => {
  const ui = loadPanel((fixtures) => {
    const artifact = fixtures.reviewArtifact.artifact
    artifact.patch.stage = 'integrate'
    artifact.patch.ops = [
      { op: 'update_key', id: 'k_abc123', statement: '更新后的命题', tags: ['rename'] },
      { op: 'flag_review', id: 'k_abc123', layer: 'key', reason: '需要人工看这条记录' },
    ]
    artifact.validation.ops = [
      { index: 0, op: 'update_key', decision: 'review', reasons: ['protected-update'], protectedTarget: true },
      { index: 1, op: 'flag_review', decision: 'review', reasons: ['flagged-for-review'] },
    ]
    artifact.review.pendingOpIndexes = [0, 1]
    artifact.review.acceptableOpIndexes = [0]
    artifact.review.notAcceptableOpIndexes = [1]
    artifact.review.ops = [
      { index: 0, op: 'update_key', decision: 'review', reasons: ['protected-update'], protectedTarget: true },
      { index: 1, op: 'flag_review', decision: 'review', reasons: ['flagged-for-review'] },
    ]
    fixtures.reviewArtifact.pendingOpIndexes = [0, 1]
    fixtures.reviewArtifact.acceptableOpIndexes = [0]
    fixtures.reviewArtifact.notAcceptableOpIndexes = [1]
    fixtures.dreams.pendingReviews[0].opCount = 2
  })
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('梦境与复核'))[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  byClass(tree, 'dsv-item')[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  const text = textOf(tree)
  mustInclude(text, [
    '可接受 1 项', '不可接受 1 项', '不可接受（证据不足，不可激活）',
    '受保护记录', '受保护记录的内容修改需人工确认', '证据不足，不可激活',
  ], 'review acceptability + protection')

  const boxes = findAll(tree, (el) => el.type === 'input' && el.props.type === 'checkbox')
  assertEqual(boxes.length, 1, 'only the acceptable pending op is selectable')
  assert(boxes[0].props['aria-label'].includes('op 0'), boxes[0].props['aria-label'])

  const allButton = byText(tree, (el) => el.props.className === 'dsv-btn primary', '全部接受')[0]
  assert(allButton, '全部接受 should exist while an op is acceptable')
  assertEqual(allButton.props.disabled, false)
  allButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  const accepts = ui.calls.filter((call) => call.action === 'review.accept')
  assertEqual(accepts.length, 1)
  assert(!('opIndexes' in accepts[0].body), '全部接受 relies on the backend to filter acceptable pending ops')
})

test('v3 ui: a review with no acceptable ops disables accept, explains why and can still be rejected', async () => {
  const ui = loadPanel((fixtures) => {
    const artifact = fixtures.reviewArtifact.artifact
    artifact.patch.stage = 'maintain'
    artifact.patch.ops = [{ op: 'flag_review', id: 'k_abc123', layer: 'key', reason: '需要人工看这条记录' }]
    artifact.validation.ops = [{ index: 0, op: 'flag_review', decision: 'review', reasons: ['flagged-for-review'] }]
    artifact.review.pendingOpIndexes = [0]
    artifact.review.acceptableOpIndexes = []
    artifact.review.notAcceptableOpIndexes = [0]
    artifact.review.ops = [{ index: 0, op: 'flag_review', decision: 'review', reasons: ['flagged-for-review'] }]
    fixtures.reviewArtifact.pendingOpIndexes = [0]
    fixtures.reviewArtifact.acceptableOpIndexes = []
    fixtures.reviewArtifact.notAcceptableOpIndexes = [0]
  })
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('梦境与复核'))[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  byClass(tree, 'dsv-item')[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  const text = textOf(tree)
  mustInclude(text, [
    '这条复核没有可接受的 ops（证据不足，不可激活）',
    '接受按钮已禁用', '不可接受（证据不足，不可激活）', '拒绝并关闭',
  ], 'un-acceptable review explanation')
  assertEqual(findAll(tree, (el) => el.type === 'input' && el.props.type === 'checkbox').length, 0, 'an un-acceptable op is not selectable')
  const allButton = byText(tree, (el) => el.props.className === 'dsv-btn primary', '全部接受')[0]
  assert(allButton, '全部接受 button exists but must be disabled')
  assertEqual(allButton.props.disabled, true, 'accept must be disabled when nothing is acceptable')
  const selectedButton = byText(tree, (el) => el.props.className === 'dsv-btn soft', '接受所选')[0]
  assert(selectedButton, '接受所选 exists but must be disabled')
  assertEqual(selectedButton.props.disabled, true)
  const reject = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn danger'), '拒绝提案')[0]
  assert(reject, 'reject must stay available as the legal next action')
  reject.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert(ui.calls.some((call) => call.action === 'review.reject' && call.body.id === 'dream_gen_1'), 'reject is posted')
  assert(!ui.calls.some((call) => call.action === 'review.accept'), 'no accept may be attempted')
})

test('v3 ui: evidence-gate card and overview alert explain zero L3/L4 when all L1 are checkpoint-only', async () => {
  const ui = loadPanel((fixtures) => {
    fixtures.overview.activeCounts.experiences = 0
    fixtures.overview.activeCounts.capabilities = 0
    fixtures.overview.counts.experiences = 0
    fixtures.overview.counts.capabilities = 0
    fixtures.overview.evidence = {
      details: { primary: 0, checkpoint: 87 },
      activeKeys: { total: 49, primaryRooted: 0, checkpointOnly: 49, primaryFamilies: [] },
      activeExperiences: 0, eligibleExperiences: 0, activeCapabilities: 0,
      experienceContexts: 0, derivedContextKeys: [], operatorValidations: 0, operatorSuccessBasis: false, minFamilies: 2,
      gate: {
        distill: { willRun: false, canActivate: false, reason: 'no-primary-evidence' },
        generalize: {
          willRun: false, canActivate: false, reason: 'no-new-experiences',
          basis: { contexts: 0, operatorValidation: false, eligibleExperiences: 0 },
        },
      },
      hint: 'primary-missing',
    }
  })
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  let txt = textOf(tree)
  mustInclude(txt, [
    'L3 / L4 仍为 0：缺少一手证据（primary L1）', '87 条 L1 全为 checkpoint', '49 条 active L2 没有 primary 根源',
    'distill 跳过（no-new-keys）', '查看证据门槛',
  ], 'overview evidence alert')
  const openGate = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn soft'), '查看证据门槛')[0]
  assert(openGate, 'evidence-gate link button expected')
  openGate.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  txt = textOf(tree)
  mustInclude(txt, [
    '为什么 L3 / L4 还是 0？（证据门槛）', 'L1 primary 0', 'L1 checkpoint 87', 'active L2 有一手根源 0 / 共 49',
    '来源族 0 / 需要 ≥2', '等待一手证据', '没有 primary-rooted 的 active L2 → distill 跳过（no-new-keys）',
    '满足证据的 active L3 0 / 共 0', '派生情境 0', '操作员验证 0',
    '没有 active L3 经验 → generalize 跳过（no-new-experiences）', 'validator / store 不变式不允许仅由压缩摘要支撑 active L3/L4',
    '反复运行梦境或接受 checkpoint-only 候选不会解锁', 'capture-extract',
  ], 'evidence gate card')
})

test('v3 ui: evidence-gate card shows honest derived-context/operator-validation counts (stored context claims do not count)', async () => {
  // Two active L3s that *claim* different stored contexts (ctx-claimed-a/b)
  // but derive from the same session families: the backend reports 1 derived
  // context and a closed gate; the card must mirror that honestly.
  const ui = loadPanel((fixtures) => {
    fixtures.overview.activeCounts.experiences = 2
    fixtures.overview.counts.experiences = 2
    fixtures.overview.evidence = {
      details: { primary: 4, checkpoint: 0 },
      activeKeys: {
        total: 4, primaryRooted: 4, checkpointOnly: 0,
        primaryFamilies: ['session:s1', 'session:s2', 'session:s3', 'session:s4'],
      },
      activeExperiences: 2, eligibleExperiences: 2, activeCapabilities: 0,
      experienceContexts: 1, derivedContextKeys: ['ctx-one'], operatorValidations: 0, operatorSuccessBasis: false, minFamilies: 2,
      gate: {
        distill: { willRun: true, canActivate: true, reason: 'ready' },
        generalize: {
          willRun: false, canActivate: false, reason: 'no-cross-context',
          basis: { contexts: 1, operatorValidation: false, eligibleExperiences: 2 },
        },
      },
      hint: 'single-context',
    }
  })
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  const dreamsTab = findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('梦境与复核'))[0]
  assert(dreamsTab, 'dreams tab expected')
  dreamsTab.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  let txt = textOf(tree)
  mustInclude(txt, [
    '为什么 L3 / L4 还是 0？（证据门槛）',
    '满足证据的 active L3 2 / 共 2', '派生情境 1', '操作员验证 0',
    '缺少跨情境 L3（no-cross-context）：派生情境 1 / 需要 ≥2',
    '已有 2 条满足证据的 active L3，但插件按来源 session 派生的情境只有 1 个（需要 ≥2）',
    'context.contextKey 里的「不同情境」不算数',
  ], 'honest single-context gate card')
  assert(!txt.includes('满足证据的 active L3 2 条 · 派生情境 1 个 → generalize 可运行'), 'must not claim generalize can activate across contexts')
  assert(!txt.includes('已有 2 条跨 1 个情境的 active L3'), 'must not reuse the old claimed-context wording')

  // Operator-signed success validation opens the stage gate but a NEW L4 still
  // needs two derived contexts: willRun=true / canActivate=false is rendered
  // explicitly instead of a fake "ready".
  const ui2 = loadPanel((fixtures) => {
    fixtures.overview.activeCounts.experiences = 1
    fixtures.overview.counts.experiences = 1
    fixtures.overview.evidence = {
      details: { primary: 5, checkpoint: 0 },
      activeKeys: {
        total: 4, primaryRooted: 4, checkpointOnly: 0,
        primaryFamilies: ['session:s1', 'session:s2', 'session:s3', 'session:s4'],
      },
      activeExperiences: 1, eligibleExperiences: 1, activeCapabilities: 0,
      experienceContexts: 1, derivedContextKeys: ['ctx-one'], operatorValidations: 1, operatorSuccessBasis: true, minFamilies: 2,
      gate: {
        distill: { willRun: true, canActivate: true, reason: 'ready' },
        generalize: {
          willRun: true, canActivate: false, reason: 'operator-validation-basis',
          basis: { contexts: 1, operatorValidation: true, eligibleExperiences: 1 },
        },
      },
      hint: 'operator-validation-basis',
    }
  })
  let tree2 = await ui2.render(ui2.mod.__internals.V3Panel)
  const dreamsTab2 = findAll(tree2, (el) => el.props.role === 'tab' && textOf(el).includes('梦境与复核'))[0]
  dreamsTab2.props.onClick()
  tree2 = await ui2.render(ui2.mod.__internals.V3Panel)
  txt = textOf(tree2)
  mustInclude(txt, [
    '满足证据的 active L3 1 / 共 1', '派生情境 1', '操作员验证 1',
    'generalize 可运行（操作员验证基础），但新 L4 仍缺 ≥2 个派生情境（当前 1 个）',
    '已有操作员签名的成功验证（1 条）',
  ], 'operator-validation-basis gate card')
})

test('v3 ui: "记住此条" entry shows an empty-input error, posts remember, and refreshes list + overview', async () => {
  const ui = loadPanel()
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  // Open the L1 (详细情报) tab.
  const detailTab = findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('详细情报'))[0]
  assert(detailTab, 'L1 tab expected')
  detailTab.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  let txt = textOf(tree)
  mustInclude(txt, ['记住此条', '直接写入 primary L1'], 'L1 remember entry')

  const input = findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '手动记住内容')[0]
  assert(input !== undefined, 'remember content input expected')
  assert(String(input.props.placeholder).includes('手动记住此条'), 'input placeholder explains the entry')
  const button = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn primary'), '记住此条')[0]
  assert(button !== undefined, '记住此条 button expected')

  // Empty content: no bridge call, visible error.
  button.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  assertEqual(ui.calls.filter((call) => call.action === 'remember').length, 0, 'empty content must not post remember')
  assert(textOf(tree).includes('请先输入要记住的内容'), 'empty content shows a visible error')

  // Type content and submit.
  input.props.onChange({ target: { value: '面板记住此条 PANEL-REMEMBER-1' } })
  tree = await ui.render(ui.mod.__internals.V3Panel)
  const filled = findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '手动记住内容')[0]
  assertEqual(filled.props.value, '面板记住此条 PANEL-REMEMBER-1', 'input is controlled by panel state')
  const beforeGets = ui.getCalls.length
  byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn primary'), '记住此条')[0].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 120))
  tree = await ui.render(ui.mod.__internals.V3Panel)

  const rememberCalls = ui.calls.filter((call) => call.action === 'remember')
  assertEqual(rememberCalls.length, 1, 'click posts exactly one remember action')
  assertEqual(rememberCalls[0].body.content, '面板记住此条 PANEL-REMEMBER-1')
  assertEqual(rememberCalls[0].body.sessionId, 's1', 'remember is attributed to the resolved session when known')

  // List + overview are reloaded after the successful write.
  const getsAfter = ui.getCalls.slice(beforeGets)
  assert(getsAfter.some((call) => call.view === 'list' && call.params.layer === 'detail'), 'L1 list is reloaded after remember')
  assert(getsAfter.some((call) => call.view === 'overview'), 'overview is reloaded after remember')

  // Success notice names the new id/revision; input is cleared.
  txt = textOf(tree)
  mustInclude(txt, ['已记住', 'd_remembered_1', '修订 5'], 'success notice')
  const cleared = findAll(tree, (el) => el.type === 'input' && el.props['aria-label'] === '手动记住内容')[0]
  assertEqual(cleared.props.value, '', 'input is cleared after a successful remember')
})

test('v3 ui: unpinned injection card explicitly says 未 pin and never claims a pinned session snapshot', async () => {
  const ui = loadPanel((fixtures) => {
    fixtures.overview.injection = {
      ...fixtures.overview.injection,
      mode: 'live-preview', pinned: false, pinnedRevision: null, pinRevision: 4,
      currentRevision: 5, revision: 5, newerThanPin: true,
      scope: { levels: ['global'], summary: 'global' },
      sessionSnapshot: { available: false, sessionId: 's1', revision: null, scope: null },
    }
  })
  const tree = await ui.render(ui.mod.__internals.V3Panel)
  const txt = textOf(tree)
  mustInclude(txt, ['注入配额', '未 pin · 以当前修订 rev 5 为准', '非会话 pin · 预览', '已有 pin 登记 rev 4，但会话快照尚未组装'], 'unpinned injection')
  assert(!txt.includes('已 pin 会话快照'), 'unpinned live preview must not be labelled as a pinned snapshot')
})

test('v3 ui: pinned injection card shows the pinned snapshot revision/scope, not the current revision', async () => {
  const ui = loadPanel((fixtures) => {
    fixtures.overview.injection = {
      ...fixtures.overview.injection,
      mode: 'session-snapshot', pinned: true, pinnedRevision: 4, pinRevision: 4,
      revision: 4, currentRevision: 5, newerThanPin: true,
      scope: { levels: ['global', 'workspace'], summary: 'global + workspace' },
      sessionSnapshot: { available: true, sessionId: 's1', revision: 4, scope: { levels: ['global', 'workspace'], summary: 'global + workspace' } },
    }
  })
  const tree = await ui.render(ui.mod.__internals.V3Panel)
  const txt = textOf(tree)
  mustInclude(txt, ['已 pin 会话快照：rev 4', '会话 s1', 'scope global + workspace', '当前 rev 5，有新修订'], 'pinned injection')
  assert(!txt.includes('未 pin'), 'a real cached session snapshot is pinned')
})

test('v3 ui: pending update review renders old→new diff values for changed fields', async () => {
  const ui = loadPanel((fixtures) => {
    const artifact = fixtures.reviewArtifact.artifact
    artifact.patch.stage = 'integrate'
    artifact.patch.ops = [{ op: 'update_key', id: 'k_abc123', statement: '端口改为 3081' }]
    artifact.validation.ops = [{ index: 0, op: 'update_key', decision: 'review', reasons: ['protected-update'], protectedTarget: true }]
    artifact.review.ops = [{ index: 0, op: 'update_key', decision: 'review', reasons: ['protected-update'], protectedTarget: true }]
    artifact.review.pendingOpIndexes = [0]
    artifact.review.acceptableOpIndexes = [0]
    artifact.review.notAcceptableOpIndexes = []
    fixtures.reviewArtifact.pendingOpIndexes = [0]
    fixtures.reviewArtifact.acceptableOpIndexes = [0]
    fixtures.reviewArtifact.notAcceptableOpIndexes = []
    fixtures.reviewArtifact.diff = {
      beforeRevision: 4, beforeSource: 'baseRevision', originalBeforeRevision: 4, originalBeforeSource: 'baseRevision',
      ops: [{
        index: 0, op: 'update_key', targetId: 'k_abc123', targetLayer: 'key', decision: 'review', pending: true,
        isCreate: false, targetFound: true, beforeSource: 'baseRevision', beforeAvailable: true,
        changes: [
          { field: 'statement', before: '端口固定为 3080', after: '端口改为 3081', beforeAvailable: true },
          { field: 'tags', before: ['e2e'], after: ['e2e', 'rename'], beforeAvailable: true },
        ],
        note: null,
      }],
    }
    fixtures.dreams.pendingReviews[0].opCount = 1
  })
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('梦境与复核'))[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  byClass(tree, 'dsv-item')[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  const txt = textOf(tree)
  mustInclude(txt, [
    '旧值 → 新值', '命题', '旧：「端口固定为 3080」', '新：「端口改为 3081」',
    '标签', '旧：["e2e"]', '新：["e2e","rename"]', '受保护记录', '可接受 1 项',
  ], 'pending update diff')
  assertEqual(byClass(tree, 'dsv-op-diff').length, 1, 'one diff block for the pending op')
})

test('v3 ui: a review artifact without usage renders — honestly, never a fabricated in 0 / out 0', async () => {
  const ui = loadPanel((fixtures) => {
    const artifact = fixtures.reviewArtifact.artifact
    delete artifact.job.usage
    delete artifact.validation.usage
  })
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('梦境与复核'))[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  byClass(tree, 'dsv-item')[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  const txt = textOf(tree)
  mustInclude(txt, ['用量', '—（artifact 未记录用量）'], 'missing usage')
  assert(!txt.includes('in 0'), 'missing usage must not be shown as fabricated zero tokens')
  assert(!txt.includes('out 0'), 'missing usage must not be shown as fabricated zero tokens')
})

test('v3 ui: settings data card previews pending capture backfill and only writes after an explicit confirm', async () => {
  const ui = loadPanel()
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  const settingsTab = findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('设置与数据'))[0]
  assert(settingsTab, 'settings tab expected')
  settingsTab.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  let txt = textOf(tree)
  mustInclude(txt, ['回填未捕获的压缩（operator）', '预览待回填压缩', '/memory backfill-captures'], 'backfill card')

  const preview = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn'), '预览待回填压缩')[0]
  assert(preview, 'preview backfill button expected')
  preview.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  tree = await ui.render(ui.mod.__internals.V3Panel)
  txt = textOf(tree)
  assert(ui.calls.some((c) => c.action === 'captures.backfill' && c.body.confirm !== true), 'preview must not confirm')
  mustInclude(txt, [
    '待回填 2 个（可重试 1）', '估算 input ≈ 1200 tokens', '剩余待处理捕获作业 2 个', '未写入任何数据',
    '确认回填（调用记忆模型）', 'job_a', 'job_b', 'session-log', 'missing-retry-inputs',
  ], 'backfill preview')

  const confirm = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn primary'), '确认回填（调用记忆模型）')[0]
  assert(confirm, 'explicit confirm button expected after preview')
  confirm.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  tree = await ui.render(ui.mod.__internals.V3Panel)
  txt = textOf(tree)
  assert(ui.calls.some((c) => c.action === 'captures.backfill' && c.body.confirm === true), 'confirm click must post confirm:true')
  mustInclude(txt, ['回填完成：捕获 1', '追加 L1 2', '剩余待处理 1'], 'backfill result')
  assert(!txt.includes('确认回填（调用记忆模型）'), 'after a confirmed run the arm-state confirm button is gone')
})

test('v3 ui: capability detail exposes the operator validation entry and posts only after an explicit confirm', async () => {
  const ui = loadPanel()
  let tree = await ui.render(ui.mod.__internals.V3Panel)
  const capabilityTab = findAll(tree, (el) => el.props.role === 'tab' && textOf(el).includes('泛化能力'))[0]
  assert(capabilityTab, 'capability tab expected')
  capabilityTab.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  byClass(tree, 'dsv-item')[0].props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  let txt = textOf(tree)
  mustInclude(txt, [
    '操作员验证（E3）', '模型不可写', '记录验证成功…', '记录验证失败…',
    '/memory validate <capabilityId> <l3Id> <success|failure>',
  ], 'capability operator validation entry')
  assertEqual(ui.calls.filter((c) => c.action === 'capabilities.validate').length, 0, 'opening the detail must not validate anything')

  // two-step arm -> confirm for success
  const armSuccess = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn'), '记录验证成功…')[0]
  assert(armSuccess, 'success arm button expected')
  armSuccess.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  txt = textOf(tree)
  mustInclude(txt, ['确认记录成功', '将写入 operator 签名 L1 并尝试激活该能力'], 'success confirm step')
  assertEqual(ui.calls.filter((c) => c.action === 'capabilities.validate').length, 0, 'arming must not post')
  let confirm = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn primary'), '确认记录成功')[0]
  assert(confirm, 'success confirm button expected')
  confirm.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  tree = await ui.render(ui.mod.__internals.V3Panel)
  assert(ui.calls.some((c) => c.action === 'capabilities.validate' &&
    c.body.capabilityId === 'c_abc123' && c.body.l3Id === 'e_abc123' && c.body.outcome === 'success'), 'success validation posted with the selected L3')
  mustInclude(textOf(tree), ['已记录操作员验证（成功）', '能力状态 active', '修订 5'], 'success notice')

  // failure path (demote active -> contested) is a separate explicit confirm
  tree = await ui.render(ui.mod.__internals.V3Panel)
  const armFailure = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn'), '记录验证失败…')[0]
  assert(armFailure, 'failure arm button expected')
  armFailure.props.onClick()
  tree = await ui.render(ui.mod.__internals.V3Panel)
  mustInclude(textOf(tree), ['确认记录失败', '将把 active 能力降为 contested'], 'failure confirm step')
  confirm = byText(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('dsv-btn primary'), '确认记录失败')[0]
  assert(confirm, 'failure confirm button expected')
  confirm.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 80))
  await ui.render(ui.mod.__internals.V3Panel)
  assert(ui.calls.some((c) => c.action === 'capabilities.validate' && c.body.outcome === 'failure'), 'failure validation posted')
})
