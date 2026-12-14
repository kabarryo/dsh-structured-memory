/** v3 model-facing skill: covers the four layers, the retrieval protocol, the
 * two capture entry points, the captureRequestId gate, and the no-dream-tool rule. */
import { test, assert } from './lib/harness.mjs'
import { MEMORY_SKILL, registerMemorySkill } from '../src/skill.js'

test('v3 skill: documents the four layers, tools, capture gate and dream trigger rule', () => {
  assert(MEMORY_SKILL.name === 'structured-memory')
  const text = MEMORY_SKILL.content
  for (const needle of ['L1', 'L2', 'L3', 'L4', '详细情报', '关键信息', '持续经验', '泛化能力']) {
    assert(text.includes(needle), `skill content must mention ${needle}`)
  }
  for (const tool of ['recall_memory', 'get_memory', 'remember', 'note', 'forget_memory', 'save_memory']) {
    assert(text.includes(tool), `skill content must mention ${tool}`)
  }
  assert(text.includes('captureRequestId'), 'skill must explain the one-time capture token gate')
  assert(text.includes('<memory_data>'), 'skill must state the data boundary')
  assert(text.includes('<private>'), 'skill must mention privacy stripping')
  assert(text.includes('capture-extract'), 'skill must explain compaction capture')
  assert(text.includes('没有模型可调用的触发工具'), 'skill must state dreams have no model-callable trigger')
  assert(text.length < 6000, 'skill body should stay compact (loaded on demand)')
})

test('v3 skill: registerMemorySkill registers once and survives a missing/throwing service', () => {
  const calls = []
  let disposed = false
  let disposer = null
  const ctx = {
    get: (key) => key === 'skills' ? {
      register: (entry) => { calls.push(entry); return () => { disposed = true } },
    } : undefined,
    effect: (fn) => { disposer = fn() },
  }
  assert(registerMemorySkill(ctx) === true)
  assert(calls.length === 1)
  assert(calls[0].name === 'structured-memory' && calls[0].source === 'runtime')
  assert(calls[0].invocation.modelInvocable === true && calls[0].invocation.userInvocable === true)
  assert(typeof disposer === 'function', 'skill disposer should be wired through ctx.effect')
  disposer()
  assert(disposed === true, 'disposer should be wired through ctx.effect')

  assert(registerMemorySkill({ get: () => undefined }) === false)
  assert(registerMemorySkill({ get: () => ({ register: () => { throw new Error('duplicate') } }) }) === false)
  assert(registerMemorySkill(undefined) === false)
})
