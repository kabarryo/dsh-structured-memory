import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, assert, assertEqual } from './lib/harness.mjs'
import { apply } from '../index.js'
import { Coordinator } from '../src/store/coordinator.js'
import { appendEpisode } from '../src/store/episodes.js'
import { purgeMemory } from '../src/privacy/suppressions.js'
import { clearScopeCache, resolveProjectScope } from '../src/context/scope.js'
import { utf8Bytes } from '../src/store/markdown.js'

function createFakeHost() {
  const promptContexts = []
  const tools = {}
  const commands = {}
  const skills = {}
  const listeners = new Map()
  const effects = []

  const ctx = {
    systemPrompt: {
      context(spec) {
        promptContexts.push(spec)
        return () => {
          const i = promptContexts.indexOf(spec)
          if (i >= 0) promptContexts.splice(i, 1)
        }
      },
    },
    tools: {
      register(def) {
        tools[def.name] = def
        return () => { delete tools[def.name] }
      },
    },
    commands: {
      register(def) {
        commands[def.name] = def
        return () => { delete commands[def.name] }
      },
    },
    skills: {
      register(def) {
        skills[def.name] = def
        return () => { delete skills[def.name] }
      },
    },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const arr = listeners.get(event)
        if (!arr) return
        const i = arr.indexOf(fn)
        if (i >= 0) arr.splice(i, 1)
      }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effects.push(cleanup)
    },
    get: () => undefined,
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    },
  }
  return { ctx, promptContexts, tools, commands, skills, effects }
}

test('v4 injection performs 0 sync SQLite/disk IO on turn 1, prioritizes project over global, and enforces 10 KiB cap', async () => {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-inj-mem-'))
  const repoDir = mkdtempSync(join(tmpdir(), 'dsm-v4-inj-repo-'))
  mkdirSync(join(repoDir, '.git'), { recursive: true })
  const subDir = join(repoDir, 'packages', 'app')
  mkdirSync(subDir, { recursive: true })

  let runtime = null
  try {
    const scope = resolveProjectScope(subDir)
    assertEqual(scope.rootPath, repoDir, 'nested subdir resolves to git root')

    // Seed large global (~7 KiB) + project (~5 KiB) + unconsolidated episode
    const seedCoord = new Coordinator({ memoryDir: memDir })
    const bigGlobalFacts = Array.from({ length: 80 }, (_, i) => `- Global preference item #${i}: always write concise Chinese docs. <!-- dsm:id=g_${i} -->`).join('\n')
    const bigProjFacts = [
      '- [pinned] Project critical rule: zero external runtime dependencies. <!-- dsm:id=p_pin pinned=true -->',
      ...Array.from({ length: 50 }, (_, i) => `- Project detail #${i}: module architecture invariant. <!-- dsm:id=p_${i} -->`),
    ].join('\n')

    await seedCoord.commitWrite({ actor: 'seed', summary: 'seed global & project' }, (tx) => {
      tx.writeFile('global/MEMORY.md', `# Global Memory\n\n## Core Facts & Constraints\n${bigGlobalFacts}\n`)
      tx.writeFile(`projects/${scope.slug}/MEMORY.md`, `# Project Memory: repo\n\n## Core Facts & Constraints\n${bigProjFacts}\n`)
    })
    const ep = await appendEpisode(seedCoord, {
      sessionId: 'sess_prev',
      projectSlug: scope.slug,
      title: 'Fixed volatile settings writeback',
      content: 'Use .volatile() on schemastery fields.',
    })
    seedCoord.close()

    const host = createFakeHost()
    runtime = apply(host.ctx, { memoryDir: memDir })
    await runtime.ready
    await runtime.injector.warmScope(subDir)

    assertEqual(host.promptContexts.length, 1)
    assertEqual(host.promptContexts[0].order, 130)
    assertEqual(host.promptContexts[0].interpolate, false)

    // Monkey-patch db.prepare to throw during text(context) to prove 0 sync SQLite IO!
    const origPrepare = runtime.coordinator.db.prepare.bind(runtime.coordinator.db)
    runtime.coordinator.db.prepare = () => { throw new Error('sync SQLite IO forbidden in text(context)!') }
    let turn1Text = ''
    let turn2Text = ''
    try {
      const fakeContext = { session: { id: 'sess_live_1', header: { cwd: subDir } } }
      turn1Text = host.promptContexts[0].text(fakeContext)
      turn2Text = host.promptContexts[0].text(fakeContext)
    } finally {
      runtime.coordinator.db.prepare = origPrepare
    }

    assert(turn1Text.startsWith('<memory_context note='), 'wrapped in <memory_context>')
    assert(turn1Text.endsWith('</memory_context>'))
    assert(utf8Bytes(turn1Text) <= 10240, `must fit <= 10240 B, got ${utf8Bytes(turn1Text)}`)
    assert(turn1Text.includes('Project critical rule: zero external runtime dependencies'))
    assert(turn1Text.includes('Global preference item #0'))
    assert(turn1Text.includes(ep.episode.id), 'recent unconsolidated episode pointer included')
    assert(
      turn1Text.indexOf('Project critical rule') < turn1Text.indexOf('Global preference item #0'),
      'project block must precede global block',
    )
    // Byte-identical across turns (LLM prefix cache stability)
    assertEqual(turn2Text, turn1Text)
  } finally {
    runtime?.dispose()
    rmSync(memDir, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('v4 injection stays byte-stable across normal commits and invalidates immediately on privacy_epoch bump (local & cross-process)', async () => {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-epoch-mem-'))
  const projDir = mkdtempSync(join(tmpdir(), 'dsm-v4-epoch-proj-'))
  let runtime = null
  let otherProcCoord = null

  try {
    const host = createFakeHost()
    runtime = apply(host.ctx, { memoryDir: memDir })
    await runtime.ready

    // Remember two facts via /remember (zero model calls)
    const r1 = await host.commands.remember.handler({ rawInput: 'Always use pnpm --global', session: { id: 's1', header: { cwd: projDir } } })
    assertEqual(r1.kind, 'success')
    const r2 = await host.commands.remember.handler({ rawInput: 'SecretCodeAlpha991 --global', session: { id: 's1', header: { cwd: projDir } } })
    assertEqual(r2.kind, 'success')

    const sessCtx = { session: { id: 'sess_pin_test', header: { cwd: projDir } } }
    const pinnedText = host.promptContexts[0].text(sessCtx)
    assert(pinnedText.includes('Always use pnpm'))
    assert(pinnedText.includes('SecretCodeAlpha991'))

    // Ordinary non-privacy commit does NOT break session pin (prefix cache stays stable!)
    await host.commands.remember.handler({ rawInput: 'New normal fact added later --global', session: { id: 's2', header: { cwd: projDir } } })
    const afterNormalCommit = host.promptContexts[0].text(sessCtx)
    assertEqual(afterNormalCommit, pinnedText, 'ordinary commit must not disturb pinned session text')

    // Simulate ANOTHER process running hard purgeMemory on SecretCodeAlpha991
    otherProcCoord = new Coordinator({ memoryDir: memDir })
    const purgeRes = await purgeMemory(otherProcCoord, { query: 'SecretCodeAlpha991', confirm: true })
    assertEqual(purgeRes.ok, true)

    // Turn boundary triggers lightweight async epoch sync -> pin immediately invalidated!
    await runtime.injector.syncEpochAndWarm(projDir)
    const afterPurgeText = host.promptContexts[0].text(sessCtx)
    assert(!afterPurgeText.includes('SecretCodeAlpha991'), 'purged secret must vanish immediately after privacy_epoch bump')
    assert(afterPurgeText.includes('Always use pnpm'), 'unrelated memory remains injected')

    // Local /forget also invalidates pin immediately
    const fRes = await host.commands.forget.handler({ rawInput: 'Always use pnpm', session: { id: 'sess_pin_test', header: { cwd: projDir } } })
    assertEqual(fRes.kind, 'success')
    const afterForgetText = host.promptContexts[0].text(sessCtx)
    assert(!afterForgetText.includes('Always use pnpm'), 'forgotten fact must vanish immediately')
  } finally {
    otherProcCoord?.close()
    runtime?.dispose()
    rmSync(memDir, { recursive: true, force: true })
    rmSync(projDir, { recursive: true, force: true })
  }
})

test('v4 injection never goes blank on a cold directory: falls back to global then upgrades when project warms', async () => {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-cold-mem-'))
  const coldRepo = mkdtempSync(join(tmpdir(), 'dsm-v4-cold-repo-'))
  let runtime = null

  try {
    const scope = resolveProjectScope(coldRepo)
    const seed = new Coordinator({ memoryDir: memDir })
    await seed.commitWrite({ actor: 'seed', summary: 'seed global and cold project' }, (tx) => {
      tx.writeFile('global/MEMORY.md', '# Global\n\n## Core Facts & Constraints\n- User speaks Chinese <!-- dsm:id=g1 -->\n')
      tx.writeFile(`projects/${scope.slug}/MEMORY.md`, '# Cold Repo\n\n## Core Facts & Constraints\n- Cold repo invariant <!-- dsm:id=p1 -->\n')
    })
    seed.close()

    // Clear scope cache so `coldRepo` is genuinely cold on first turn
    clearScopeCache()
    const host = createFakeHost()
    runtime = apply(host.ctx, { memoryDir: memDir })
    // Warm ONLY global (simulating cold directory not yet in top 5)
    await runtime.injector.warmScope('')

    const coldCtx = { session: { id: 'sess_cold', header: { cwd: coldRepo } } }
    const turn1 = host.promptContexts[0].text(coldCtx)
    assert(turn1.includes('User speaks Chinese'), 'turn 1 must not lose global profile on cold dir')

    // After background microtask finishes warming coldRepo, next call seamlessly upgrades to include project!
    await runtime.injector.warmScope(coldRepo)
    const turn2 = host.promptContexts[0].text(coldCtx)
    assert(turn2.includes('Cold repo invariant'), 'upgrades cleanly once cold project warms')
    assert(turn2.includes('User speaks Chinese'))
  } finally {
    runtime?.dispose()
    rmSync(memDir, { recursive: true, force: true })
    rmSync(coldRepo, { recursive: true, force: true })
  }
})
