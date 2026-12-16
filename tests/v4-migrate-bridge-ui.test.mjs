import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import vm from 'node:vm'
import { DatabaseSync } from 'node:sqlite'
import { test, assert, assertEqual } from './lib/harness.mjs'
import { ensureConfig } from '../src/config.js'
import { Coordinator } from '../src/store/coordinator.js'
import { migrateLegacyToV4 } from '../src/store/migrate.js'
import { isSuppressed } from '../src/privacy/suppressions.js'
import { searchMemory } from '../src/store/fts.js'
import { applyV4 } from '../src/plugin.js'
import { BRIDGE_PATH } from '../src/ui/bridge.js'

function hashDirTree(root, exclude = new Set()) {
  const hash = createHash('sha256')
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (exclude.has(e.name)) continue
      const full = join(dir, e.name)
      const rel = relative(root, full).replace(/\\/g, '/')
      if (e.isDirectory()) { hash.update(`D:${rel}\n`); walk(full) }
      else if (e.isFile()) { hash.update(`F:${rel}:`); hash.update(readFileSync(full)); hash.update('\n') }
    }
  }
  walk(root)
  return hash.digest('hex')
}

test('v4 migrates real-scale v2 (22 sessions / 33 profile points) read-only with 0 byte changes and idempotency', async () => {
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-mig-v2-'))
  try {
    mkdirSync(join(memDir, 'sessions'), { recursive: true })
    const sections = {
      identity: Array.from({ length: 7 }, (_, i) => `Identity point ${i + 1}`),
      work: Array.from({ length: 7 }, (_, i) => `Work point ${i + 1}`),
      personal: Array.from({ length: 6 }, (_, i) => `Personal point ${i + 1}`),
      technical: Array.from({ length: 7 }, (_, i) => `Technical point ${i + 1}: Node 22 sqlite`),
      style: Array.from({ length: 6 }, (_, i) => `Style point ${i + 1}`),
    }
    writeFileSync(join(memDir, 'profile.json'), JSON.stringify({ sections }, null, 2))
    writeFileSync(join(memDir, 'global.json'), JSON.stringify({ entries: [] }, null, 2))
    for (let i = 1; i <= 22; i += 1) {
      writeFileSync(join(memDir, 'sessions', `sess_${i}.json`), JSON.stringify({
        sessionId: `sess_${i}`,
        memories: [{
          id: `m_${i}`,
          category: i % 2 === 0 ? 'bugfix' : 'decision',
          keyPoint: `Session ${i} takeaway`,
          content: `Detailed memory from v2 session ${i} touching src/mod${i}.js`,
          files: [{ path: `src/mod${i}.js`, action: 'modified' }],
          createdAt: `2026-12-${String((i % 15) + 1).padStart(2, '0')}T10:00:00.000Z`,
        }],
      }))
    }

    const beforeHash = hashDirTree(memDir, new Set(['v4']))
    const cfg = ensureConfig({ memoryDir: memDir })
    const coord = new Coordinator(cfg)
    try {
      const preview = await migrateLegacyToV4({ coordinator: coord, config: cfg, from: 'v2', dryRun: true })
      assertEqual(preview.ok, true)
      assertEqual(preview.counts.profilePoints, 33)
      assertEqual(preview.counts.sessions, 22)

      const res = await migrateLegacyToV4({ coordinator: coord, config: cfg, from: 'v2', dryRun: false })
      assertEqual(res.ok, true)
      assertEqual(res.imported.profilePoints, 33)
      assertEqual(res.imported.episodes, 22)

      // Original v2 files have 0 byte changes!
      assertEqual(hashDirTree(memDir, new Set(['v4'])), beforeHash, 'v2 directory must remain 100% untouched')

      // Idempotent re-run skips cleanly
      const again = await migrateLegacyToV4({ coordinator: coord, config: cfg, from: 'v2', dryRun: false })
      assertEqual(again.ok, true)
      assertEqual(again.skipped, true)

      // Searchable immediately
      assert(searchMemory(coord.db, { file: 'src/mod15.js', scope: 'all' }).length >= 1)
    } finally {
      coord.close()
    }
  } finally {
    rmSync(memDir, { recursive: true, force: true })
  }
})

test('v4 migrates v3 read-only preserving pins, suppressions, and 0 byte changes in v3 dir', async () => {
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-mig-v3-'))
  try {
    const v3Dir = join(memDir, 'v3')
    const genDir = join(v3Dir, 'generations', '000003')
    mkdirSync(genDir, { recursive: true })
    const cdb = new DatabaseSync(join(v3Dir, 'coordination.db'))
    cdb.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('current_revision', '3');")
    cdb.close()

    writeFileSync(join(genDir, 'keys.json'), JSON.stringify([
      { id: 'k1', status: 'active', scope: 'global', statement: 'Pinned v3 user rule', pinned: true },
      { id: 'k2', status: 'archived', scope: 'global', statement: 'Archived key should be skipped' },
    ]))
    writeFileSync(join(genDir, 'experiences.json'), JSON.stringify([
      { id: 'e1', status: 'active', workspace: '/tmp/repo-a', title: 'WAL lock insight', summary: 'Use busy_timeout before WAL.' },
    ]))
    writeFileSync(join(genDir, 'capabilities.json'), JSON.stringify([
      { id: 'c1', status: 'active', title: 'Release check', procedure: 'Run npm test before tag.' },
    ]))
    writeFileSync(join(genDir, 'suppressions.json'), JSON.stringify([
      { text: 'Forgotten v3 private fact', scope: 'global' },
    ]))
    writeFileSync(join(genDir, 'details.jsonl'), `${JSON.stringify({ sessionId: 's_v3', title: 'V3 detail', content: 'Archived v3 detail body', files: ['src/x.js'] })}\n`)

    const beforeV3Hash = hashDirTree(v3Dir)
    const cfg = ensureConfig({ memoryDir: memDir })
    const coord = new Coordinator(cfg)
    try {
      const res = await migrateLegacyToV4({ coordinator: coord, config: cfg, from: 'auto', dryRun: false })
      assertEqual(res.ok, true)
      assertEqual(res.source, 'v3')
      assertEqual(res.imported.facts, 1)
      assertEqual(res.imported.suppressions, 1)
      assertEqual(res.imported.details, 1)

      // 0 byte changes in v3 directory
      assertEqual(hashDirTree(v3Dir), beforeV3Hash, 'v3 directory must remain 100% untouched')

      // Suppressions carried over intact
      assertEqual(isSuppressed(coord.db, { text: 'Forgotten v3 private fact', scope: 'global' }), true)
      // Pin preserved
      const pinnedRow = coord.db.prepare("SELECT pinned FROM sections WHERE body LIKE '%Pinned v3 user rule%' LIMIT 1").get()
      assertEqual(pinnedRow.pinned, 1)
    } finally {
      coord.close()
    }
  } finally {
    rmSync(memDir, { recursive: true, force: true })
  }
})

function callBridge(route, { method = 'GET', url = BRIDGE_PATH, headers = {}, body, address = '127.0.0.1' } = {}) {
  const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  const req = {
    method,
    url,
    headers,
    socket: { remoteAddress: address },
    async *[Symbol.asyncIterator]() { if (payload) yield payload },
  }
  const out = { status: 0, headers: null, body: '' }
  const res = {
    writeHead(status, h) { out.status = status; out.headers = h; return res },
    end(chunk) { out.body = chunk === undefined ? '' : String(chunk) },
  }
  return route.handler(req, res).then(() => ({ status: out.status, json: JSON.parse(out.body) }))
}

test('v4 HTTP bridge enforces full security matrix and handles CRUD + export/untrusted import', async () => {
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-br-'))
  const routes = new Map()
  const ctx = {
    systemPrompt: { context: () => () => {} },
    tools: { register: () => () => {} },
    webServer: { register: (r) => { routes.set(r.path, r); return () => { routes.delete(r.path) } } },
    on: () => () => {},
    get: () => undefined,
  }
  const rt = applyV4(ctx, { memoryDir: memDir }, { startScheduler: false })
  await rt.ready
  try {
    const route = routes.get(BRIDGE_PATH)
    assert(route, 'v4 bridge registered')

    // Security matrix rejections
    assertEqual((await callBridge(route, { address: '10.0.0.7', url: `${BRIDGE_PATH}?view=bootstrap` })).json.code, 'loopback_only')
    assertEqual((await callBridge(route, { headers: { host: 'evil.com:3000' }, url: `${BRIDGE_PATH}?view=bootstrap` })).json.code, 'invalid_host')
    assertEqual((await callBridge(route, { headers: { origin: 'https://evil.com' }, url: `${BRIDGE_PATH}?view=bootstrap` })).json.code, 'invalid_origin')
    assertEqual((await callBridge(route, { headers: { 'sec-fetch-site': 'cross-site' }, url: `${BRIDGE_PATH}?view=bootstrap` })).json.code, 'cross_site_blocked')
    assertEqual((await callBridge(route, { url: `${BRIDGE_PATH}?view=state` })).json.code, 'invalid_csrf')

    // Bootstrap succeeds and returns 64-char hex CSRF token
    const boot = await callBridge(route, { url: `${BRIDGE_PATH}?view=bootstrap`, headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-origin' } })
    assertEqual(boot.status, 200)
    assert(/^[0-9a-f]{64}$/.test(boot.json.csrfToken))
    const csrf = boot.json.csrfToken

    // POST without application/json -> 415
    const badCt = await callBridge(route, { method: 'POST', headers: { 'x-dsh-memory-csrf': csrf, 'content-type': 'text/plain' }, body: '{}' })
    assertEqual(badCt.status, 415)

    const post = (body) => callBridge(route, { method: 'POST', headers: { 'x-dsh-memory-csrf': csrf, 'content-type': 'application/json' }, body })

    // Remember -> Search -> File Read/Save -> Export -> Untrusted Import -> Doctor
    const rem = await post({ action: 'remember', content: 'Bridge fact 42', scope: 'global', pin: true })
    assertEqual(rem.json.ok, true)

    const sr = await post({ action: 'search', query: 'Bridge fact 42' })
    assert(sr.json.results.length >= 1)

    const fr = await post({ action: 'file.read', path: 'global/MEMORY.md' })
    assert(fr.json.content.includes('Bridge fact 42'))

    const exp = await post({ action: 'export' })
    assertEqual(exp.json.ok, true)
    assert(exp.json.bundle.checksum)

    const impPrev = await post({ action: 'import', bundle: exp.json.bundle, confirm: false })
    assertEqual(impPrev.json.dryRun, true)

    const doc = await post({ action: 'doctor' })
    assertEqual(doc.json.ok, true)

    // Red-team security regressions:
    // 1. Path traversal projectSlug is rejected with 400
    const badSlug = await post({ action: 'remember', content: 'escape', scope: 'project', projectSlug: '../../etc' })
    assertEqual(badSlug.status, 400)
    assertEqual(badSlug.json.code, 'invalid_project_slug')

    // 2. Malformed JSON returns 400 invalid_json (not 500)
    const badJson = await callBridge(route, { method: 'POST', headers: { 'x-dsh-memory-csrf': csrf, 'content-type': 'application/json' }, body: '{not-valid-json' })
    assertEqual(badJson.status, 400)
    assertEqual(badJson.json.code, 'invalid_json')

    // 3. Fully-private file.save is refused
    const privSave = await post({ action: 'file.save', path: 'global/MEMORY.md', content: '<private>secret</private>' })
    assertEqual(privSave.status, 400)
    assertEqual(privSave.json.code, 'fully_private')

    // 4. Caller-supplied arbitrary projectRoot in suggestion.apply is IGNORED (only server-trusted project.json rootPath is used)
    const evilDir = mkdtempSync(join(tmpdir(), 'dsm-v4-evil-root-'))
    try {
      rt.coordinator.db.prepare(`
        INSERT INTO suggestions (id, scope, project_slug, title, target_kind, proposed_markdown, sources_json, status, created_at, created_rev)
        VALUES ('sug_rt', 'project', 'unregistered-proj', 'Rule', 'agents_md', 'body', '["ep_ok"]', 'open', '2026-12-15', 1)
      `).run()
      const hijack = await post({ action: 'suggestion.apply', id: 'sug_rt', projectRoot: evilDir, confirm: true })
      assertEqual(hijack.json.ok, false)
      assertEqual(hijack.json.reason, 'missing_project_root')
      let evilExists = false
      try { readFileSync(join(evilDir, 'AGENTS.md')); evilExists = true } catch { evilExists = false }
      assertEqual(evilExists, false, 'arbitrary caller projectRoot must never be written')
    } finally {
      rmSync(evilDir, { recursive: true, force: true })
    }
  } finally {
    rt.dispose()
    rmSync(memDir, { recursive: true, force: true })
  }
})

test('v4 client.js loads in VM, registers plugins.row.config slot, and renders all 3 tabs + drawer cleanly', () => {
  const src = readFileSync(join(process.cwd(), 'client.js'), 'utf8')
  let loadedExports = null
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load({ id, factory }) {
          assertEqual(id, 'dsh-structured-memory')
          loadedExports = factory((mod) => {
            if (mod === 'react') return fakeReact
            throw new Error(`unexpected require: ${mod}`)
          })
        },
      },
    },
    fetch: async () => ({ json: async () => ({ ok: true }) }),
  }
  vm.runInNewContext(src, sandbox)
  assert(loadedExports && typeof loadedExports.apply === 'function')

  const registered = []
  loadedExports.apply({
    slots: {
      inject: (_name, fn) => fn(),
      register: (meta, comp) => { registered.push({ meta, comp }); return () => {} },
    },
  })
  assertEqual(registered.length, 1)
  assertEqual(registered[0].meta.key, 'dsh-structured-memory#dsh-structured-memory')

  const { RowConfig, NowTab, HandbookTab, SettingsTab, HistoryDrawer } = loadedExports.__internals
  const mockState = {
    now: { status: { activeBytes: 1200, projectBytes: 800, globalBytes: 400, limitBytes: 10240 }, previewText: 'hello', conflicts: [], suggestions: [], legacy: { hasV3: true, hasV2: true, v3ImportedAt: '2026-12-16T00:51:14.606Z', v2ImportedAt: null } },
    handbook: { globalFiles: ['global/MEMORY.md'], projects: [], sections: [], episodes: [] },
    settings: {
      memoryModel: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
      models: [{ provider: 'opencode-go', providerName: 'OpenCode Go', id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
      autoDream: true, idleMinutes: 15, maxDailyInputTokens: 300000, harvestIdleTranscripts: false,
    },
    history: { snapshots: [], dreamRuns: [], todayUsage: { inputTokens: 0, outputTokens: 0 } },
    dreamProgress: { running: true, phase: 'llm', detail: '(1/1) 调用模型中…', scopeIndex: 1, scopeTotal: 1, startedAt: Date.now() - 2000 },
  }
  assert(RowConfig({ view: 'summary' }).children.includes('v4 Markdown 记忆系统'))
  const nowTree = NowTab({ state: mockState, projectSlug: '', setProjectSlug: () => {}, onReload: () => {}, setMsg: () => {} })
  assert(nowTree && !JSON.stringify(nowTree).includes('检测到旧版 v2/v3'), 'Legacy reminder hides once v3 is imported even when v2 dir still exists')
  assert(HandbookTab({ state: mockState, projectSlug: '', onReload: () => {}, setMsg: () => {} }))
  const settingsTree = SettingsTab({ state: mockState, projectSlug: '', onReload: () => {}, setMsg: () => {} })
  assert(settingsTree)
  const treeJson = JSON.stringify(settingsTree)
  assert(treeJson.includes('optgroup') && treeJson.includes('DeepSeek V4.1 Flash'), 'SettingsTab renders DSH model select optgroup')
  assert(treeJson.includes('"disabled":true') && treeJson.includes('Dream 运行中'), 'Dream button disabled with live status while running')
  assert(HistoryDrawer({ state: mockState, onReload: () => {}, setMsg: () => {} }))
})

test('v4 bridge exposes live GET ?view=dream progress, blocks concurrent dream.run, and lists host models with providerName', async () => {
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-dream-prog-'))
  const routes = new Map()
  let resolveLlm = null
  let llmCalls = 0
  const ctx = {
    systemPrompt: { context: () => () => {} },
    tools: { register: () => () => {} },
    webServer: { register: (r) => { routes.set(r.path, r); return () => { routes.delete(r.path) } } },
    llm: {
      listProviders: () => [{ id: 'opencode-go', name: 'OpenCode Go' }],
      listModels: async (pid) => (pid === 'opencode-go' ? [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }] : []),
    },
    on: () => () => {},
    get: (k) => (k === 'llm' ? ctx.llm : undefined),
  }
  const fakeLlm = {
    complete: () => {
      llmCalls += 1
      return new Promise((resolve) => { resolveLlm = resolve })
    },
  }
  const rt = applyV4(ctx, { memoryDir: memDir, memoryModelProvider: 'opencode-go', memoryModel: 'deepseek-v4.1-flash' }, { startScheduler: false, llmClient: fakeLlm })
  await rt.ready
  try {
    // Seed 1 pending episode so Dream reaches Phase 3 LLM call
    const { appendEpisode } = await import('../src/store/episodes.js')
    await appendEpisode(rt.coordinator, { sessionId: 's_prog', source: 'note', title: 'Test', content: 'Pending fact for dream progress' })

    const route = routes.get(BRIDGE_PATH)
    const boot = await callBridge(route, { url: `${BRIDGE_PATH}?view=bootstrap` })
    const csrf = boot.json.csrfToken
    assertEqual(boot.json.settings.models.length, 1)
    assertEqual(boot.json.settings.models[0].providerName, 'OpenCode Go')
    assertEqual(boot.json.dreamProgress.running, false)

    const post = (body) => callBridge(route, { method: 'POST', headers: { 'x-dsh-memory-csrf': csrf, 'content-type': 'application/json' }, body })

    // Start first Dream run (hangs on fakeLlm until resolved)
    const firstRunP = post({ action: 'dream.run', all: true })
    for (let i = 0; i < 20 && !resolveLlm; i += 1) await new Promise((r) => setTimeout(r, 10))
    assert(resolveLlm, 'LLM call should be in flight')

    // Poll GET ?view=dream while running -> sees live phase='llm'
    const poll = await callBridge(route, { url: `${BRIDGE_PATH}?view=dream`, headers: { 'x-dsh-memory-csrf': csrf } })
    assertEqual(poll.status, 200)
    assertEqual(poll.json.dreamProgress.running, true)
    assertEqual(poll.json.dreamProgress.phase, 'llm')
    assertEqual(poll.json.dreamProgress.scopeTotal, 1)

    // Second concurrent click is rejected immediately without second LLM call
    const dup = await post({ action: 'dream.run', all: true })
    assertEqual(dup.json.ok, false)
    assertEqual(dup.json.code, 'already_running')
    assertEqual(llmCalls, 1)

    // Finish first Dream run -> progress transitions to done
    resolveLlm({ text: JSON.stringify({ summary: 'Consolidated 1', upsertedSections: [], archivedSectionIds: [], coreFacts: [], conflictCards: [], ruleSuggestions: [] }), usage: { inputTokens: 100, outputTokens: 50 } })
    const done = await firstRunP
    assertEqual(done.json.ok, true)
    assertEqual(done.json.dreamProgress.running, false)
    assertEqual(done.json.dreamProgress.phase, 'done')
  } finally {
    rt.dispose()
    rmSync(memDir, { recursive: true, force: true })
  }
})
