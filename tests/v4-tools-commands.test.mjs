import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, assert, assertEqual } from './lib/harness.mjs'
import { apply } from '../index.js'
import { clearScopeCache } from '../src/context/scope.js'
import { isGenuineUserMessage } from '../src/plugin.js'
import { registerMemorySkill } from '../src/tools/skill.js'

function createHost() {
  const tools = {}
  const commands = {}
  const skills = {}
  const listeners = new Map()
  const ctx = {
    systemPrompt: { context: () => () => {} },
    tools: { register: (d) => { tools[d.name] = d; return () => { delete tools[d.name] } } },
    commands: { register: (d) => { commands[d.name] = d; return () => { delete commands[d.name] } } },
    skills: { register: (d) => { skills[d.name] = d; return () => { delete skills[d.name] } } },
    on(ev, fn) {
      const arr = listeners.get(ev) ?? []
      arr.push(fn)
      listeners.set(ev, arr)
      return () => { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1) }
    },
    get: () => undefined,
    emit(ev, ...args) { for (const fn of listeners.get(ev) ?? []) fn(...args) },
  }
  return { ctx, tools, commands, skills }
}

test('v4 registers 4 compact tools (<= 600 tokens) + aliases + memory skill with graceful degradation', async () => {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-tools-'))
  let runtime = null
  try {
    const host = createHost()
    runtime = apply(host.ctx, { memoryDir: memDir })
    await runtime.ready

    for (const name of ['memory_search', 'memory_read', 'memory_note', 'memory_update', 'recall_memory', 'get_memory']) {
      assert(host.tools[name], `tool ${name} registered`)
    }
    const coreSchemas = ['memory_search', 'memory_read', 'memory_note', 'memory_update'].map((n) => ({
      name: host.tools[n].name,
      description: host.tools[n].description,
      parameters: host.tools[n].parameters,
    }))
    const heuristicTokens = Math.ceil(JSON.stringify(coreSchemas).length / 4) + 4
    assert(heuristicTokens <= 600, `4-tool schema must be <= 600 tokens, got ${heuristicTokens}`)

    assert(host.skills.memory, 'memory skill registered')
    // Graceful degradation when ctx.skills is absent
    assertEqual(registerMemorySkill({}).registered, false)
  } finally {
    runtime?.dispose()
    rmSync(memDir, { recursive: true, force: true })
  }
})

test('v4 short 3-turn session memory_note persists durably and subagents are strictly read-only', async () => {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-note-'))
  const projDir = mkdtempSync(join(tmpdir(), 'dsm-v4-note-proj-'))
  let runtime = null
  try {
    const host = createHost()
    runtime = apply(host.ctx, { memoryDir: memDir })
    await runtime.ready

    const mainAgent = { id: 'sess_short_3', session: { id: 'sess_short_3', header: { cwd: projDir } } }
    const subAgent = { id: 'sess_sub_1', options: { subagentDepth: 1 }, session: { id: 'sess_sub_1', header: { cwd: projDir, delegationDepth: 1 } } }

    // Main agent writes 2 notes in a short uncompacted session
    const n1 = await host.tools.memory_note.execute({
      title: 'Fix SQLite busy_timeout',
      content: 'Set PRAGMA busy_timeout = 5000 before WAL mode.',
      kind: 'bugfix',
      files: ['src/store/coordinator.js'],
      keywords: ['sqlite', 'lock'],
    }, { agent: mainAgent })
    assertEqual(n1.ok, true)

    const n2 = await host.tools.memory_note.execute({
      title: 'Verify atomic rename',
      content: 'Write sibling tmp file then fsync and rename.',
      kind: 'architecture',
      files: ['src/store/coordinator.js'],
    }, { agent: mainAgent })
    assertEqual(n2.ok, true)

    // Subagent CAN search & read, but CANNOT note or update!
    const subSearch = await host.tools.memory_search.execute({ file: 'coordinator.js' }, { agent: subAgent })
    assertEqual(subSearch.ok, true)
    assertEqual(subSearch.count, 2)

    const subRead = await host.tools.memory_read.execute({ target: n2.episode.id, around: 1 }, { agent: subAgent })
    assertEqual(subRead.ok, true)
    assert(subRead.text.includes('Fix SQLite busy_timeout'), 'around=1 includes neighbor note')

    const subNote = await host.tools.memory_note.execute({ title: 'nope', content: 'blocked' }, { agent: subAgent })
    assertEqual(subNote.ok, false)
    assertEqual(subNote.code, 'subagent_readonly')

    const subUpd = await host.tools.memory_update.execute({ action: 'remember', content: 'blocked' }, { agent: subAgent })
    assertEqual(subUpd.ok, false)
    assertEqual(subUpd.code, 'subagent_readonly')
  } finally {
    runtime?.dispose()
    rmSync(memDir, { recursive: true, force: true })
    rmSync(projDir, { recursive: true, force: true })
  }
})

test('v4 memory_update enforces genuine user turn gate (rejects synthetic/background turns, accepts user turn)', async () => {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-turn-'))
  const projDir = mkdtempSync(join(tmpdir(), 'dsm-v4-turn-proj-'))
  let runtime = null
  try {
    const host = createHost()
    runtime = apply(host.ctx, { memoryDir: memDir })
    await runtime.ready

    const session = { id: 'sess_turn_1', header: { cwd: projDir } }
    const agent = { id: 'sess_turn_1', session }

    // 1. Before any user message -> rejected
    const noTurn = await host.tools.memory_update.execute({ action: 'remember', content: 'Use pnpm' }, { agent })
    assertEqual(noTurn.ok, false)
    assertEqual(noTurn.code, 'user_turn_required')

    // 2. Synthetic runtime-context and compact-checkpoint events do NOT unlock memory_update
    const synthRuntime = { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', source: { kind: 'runtime-context' } } }
    const synthCheckpoint = { type: 'user/message', seq: 2, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, data: { role: 'user', source: { kind: 'compact-checkpoint' } } }
    assertEqual(isGenuineUserMessage(synthRuntime), false)
    assertEqual(isGenuineUserMessage(synthCheckpoint), false)
    host.ctx.emit('session/event', session, synthRuntime)
    host.ctx.emit('session/event', session, synthCheckpoint)
    const stillBlocked = await host.tools.memory_update.execute({ action: 'remember', content: 'Use pnpm' }, { agent })
    assertEqual(stillBlocked.ok, false)
    assertEqual(stillBlocked.code, 'user_turn_required')

    // 3. Genuine human user/message unlocks memory_update (remember, pin, forget)
    const genuine = { type: 'user/message', seq: 3, time: Date.now(), surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '以后这个项目统一用 pnpm' }] } }
    assertEqual(isGenuineUserMessage(genuine), true)
    host.ctx.emit('session/event', session, genuine)

    const rem = await host.tools.memory_update.execute({ action: 'remember', scope: 'project', topic: 'conventions', content: 'Always use pnpm in this repo.' }, { agent })
    assertEqual(rem.ok, true)
    assert(rem.id.startsWith('top_'))

    const readBack = await host.tools.memory_read.execute({ target: 'topics/conventions.md' }, { agent })
    assertEqual(readBack.ok, true)
    assert(readBack.text.includes('session:sess_turn_1#seq:3'), 'records source session#seq')

    const pinRes = await host.tools.memory_update.execute({ action: 'pin', targetId: rem.id }, { agent })
    assertEqual(pinRes.ok, true)
    assertEqual(pinRes.pinned, true)

    const forgetRes = await host.tools.memory_update.execute({ action: 'forget', targetId: rem.id }, { agent })
    assertEqual(forgetRes.ok, true)
    assert(forgetRes.privacyEpoch >= 1)

    // 4. After turn/end -> locked again
    host.ctx.emit('session/event', session, { type: 'turn/end', seq: 4, data: { turn: 1 } })
    const afterEnd = await host.tools.memory_update.execute({ action: 'remember', content: 'Background write' }, { agent })
    assertEqual(afterEnd.ok, false)
    assertEqual(afterEnd.code, 'user_turn_required')
  } finally {
    runtime?.dispose()
    rmSync(memDir, { recursive: true, force: true })
    rmSync(projDir, { recursive: true, force: true })
  }
})

test('v4 slash commands (/remember, /forget, /memory, /dream) work cleanly with zero memoryModel', async () => {
  clearScopeCache()
  const memDir = mkdtempSync(join(tmpdir(), 'dsm-v4-cmd-'))
  const projDir = mkdtempSync(join(tmpdir(), 'dsm-v4-cmd-proj-'))
  let runtime = null
  try {
    const host = createHost()
    runtime = apply(host.ctx, { memoryDir: memDir })
    await runtime.ready

    const inv = (rawInput) => ({ rawInput, session: { id: 'sess_cmd', header: { cwd: projDir } } })

    const r1 = await host.commands.remember.handler(inv('Use Node 22+ built-in StorageSecret881 --project --pin'))
    assertEqual(r1.kind, 'success')
    const r2 = await host.commands.remember.handler(inv('Prefer concise responses --global'))
    assertEqual(r2.kind, 'success')

    const st = await host.commands.memory.handler(inv('status'))
    assertEqual(st.kind, 'success')
    assert(st.text.includes('Injection:'))

    const sr = await host.commands.memory.handler(inv('search StorageSecret881'))
    assertEqual(sr.kind, 'success')
    assert(sr.text.includes('Use Node 22+'))

    const doc = await host.commands.memory.handler(inv('doctor'))
    assertEqual(doc.kind, 'success')
    assert(doc.text.includes('HEALTHY'))

    const drSt = await host.commands.dream.handler(inv('status'))
    assertEqual(drSt.kind, 'success')
    assert(drSt.text.includes('blocked_no_model'))

    const drNow = await host.commands.dream.handler(inv('now'))
    assertEqual(drNow.kind, 'error')
    assert(drNow.text.includes('blocked_no_model'))

    const undoRes = await host.commands.memory.handler(inv('undo'))
    assertEqual(undoRes.kind, 'success')
    assert(undoRes.text.includes('已回滚'))

    const purgeNoConfirm = await host.commands.memory.handler(inv('purge StorageSecret881'))
    assertEqual(purgeNoConfirm.kind, 'error')
    const purgeConfirm = await host.commands.memory.handler(inv('purge StorageSecret881 --confirm'))
    assertEqual(purgeConfirm.kind, 'success')
    assert(purgeConfirm.text.includes('residue=0'))
  } finally {
    runtime?.dispose()
    rmSync(memDir, { recursive: true, force: true })
    rmSync(projDir, { recursive: true, force: true })
  }
})
