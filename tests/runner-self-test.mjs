/**
 * Focused regression checks for tests/run.mjs's teardown-stall wrapper.
 *
 * Run with: node tests/runner-self-test.mjs
 *
 * Not named *.test.mjs on purpose: these probes spawn the real wrapper and
 * must not change the 490-case suite count or runtime. They use a tiny
 * `TEST_FILE=contracts.test.mjs` run plus fault-injection env flags read by
 * tests/run-suite.mjs:
 *   - stall: keep a referenced handle alive after the final summary;
 *   - fail: inject one failing case before the summary;
 *   - crash: exit 2 before printing the summary;
 *   - early-exit-0: exit 0 before printing the summary.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

const here = fileURLToPath(new URL('./', import.meta.url))
const repo = join(here, '..')
const wrapper = join(here, 'run.mjs')
const register = join(here, 'lib', 'register.mjs')
const DOCUMENTED = ['--import', register, wrapper]

function run(args, envOverrides = {}) {
  const env = { ...process.env }
  for (const key of ['TEST_FILE', 'TEST_FILTER', 'DSH_TEST_TEARDOWN_GRACE_MS', 'DSH_TEST_RUNNER_SELF_TEST']) delete env[key]
  Object.assign(env, { TEST_FILE: 'contracts.test.mjs', DSH_TEST_TEARDOWN_GRACE_MS: '300' }, envOverrides)
  const started = performance.now()
  const result = spawnSync(process.execPath, args, { cwd: repo, env, encoding: 'utf8', timeout: 30_000 })
  const elapsedMs = Math.round(performance.now() - started)
  assert.equal(result.error, undefined, `runner did not finish within 30s: ${result.error?.message}`)
  assert.equal(result.signal, null, `runner died by signal ${result.signal} (status=${result.status})`)
  return { ...result, elapsedMs }
}

const occurrences = (text, needle) => text.split(needle).length - 1
const checks = []
const check = (name, fn) => { checks.push({ name, fn }) }

check('filtered run exits 0, prints one summary and keeps stdout order', () => {
  const r = run(DOCUMENTED)
  assert.equal(r.status, 0, r.stderr)
  const summary = '2/2 passed, 0 failed'
  assert.equal(occurrences(r.stdout, summary), 1, `expected exactly one summary\n${r.stdout}`)
  const first = r.stdout.indexOf('ok   the plugin module loads outside DSH')
  const second = r.stdout.indexOf('ok   a second save folds into the ONE memory of the session')
  const tail = r.stdout.indexOf(summary)
  assert.ok(first >= 0 && second > first && tail > second, `unexpected stdout order\n${r.stdout}`)
  assert.doesNotMatch(r.stderr, /teardown stall/, 'no stall diagnostic on a clean run')
})

check('TEST_FILTER still selects matching cases', () => {
  const r = run(DOCUMENTED, { TEST_FILTER: 'second save' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(occurrences(r.stdout, '1/1 passed, 0 failed'), 1, r.stdout)
  assert.match(r.stdout, /^ok   a second save folds into the ONE memory of the session/m)
  assert.doesNotMatch(r.stdout, /^ok   the plugin module loads/m)
})

check('stuck child after a successful summary exits 0', () => {
  const r = run(DOCUMENTED, { DSH_TEST_RUNNER_SELF_TEST: 'stall' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(occurrences(r.stdout, '2/2 passed, 0 failed'), 1, r.stdout)
  assert.match(r.stderr, /teardown stall/, 'wrapper should report the stalled teardown')
  assert.ok(r.elapsedMs < 10_000, `stall path took too long: ${r.elapsedMs}ms`)
})

check('a failed case makes the wrapper exit 1', () => {
  const r = run(DOCUMENTED, { DSH_TEST_RUNNER_SELF_TEST: 'fail' })
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stdout, /^FAIL \[runner self-test\] forced failure/m)
  assert.equal(occurrences(r.stdout, '2/3 passed, 1 failed'), 1, r.stdout)
  assert.match(r.stdout, /forced failure \(DSH_TEST_RUNNER_SELF_TEST=fail\)/)
})

check('a failing summary is not masked by a teardown stall', () => {
  const r = run(DOCUMENTED, { DSH_TEST_RUNNER_SELF_TEST: 'fail,stall' })
  assert.equal(r.status, 1, r.stderr)
  assert.equal(occurrences(r.stdout, '2/3 passed, 1 failed'), 1, r.stdout)
  assert.match(r.stderr, /teardown stall/)
})

check('an early crash before the summary propagates its non-zero code', () => {
  const r = run(DOCUMENTED, { DSH_TEST_RUNNER_SELF_TEST: 'crash' })
  assert.equal(r.status, 2, `expected child exit code 2\n${r.stderr}`)
  assert.equal(occurrences(r.stdout, 'passed, 0 failed'), 0, r.stdout)
  assert.match(r.stderr, /未打印最终统计/)
})

check('an early exit 0 without a summary is still a failure', () => {
  const r = run(DOCUMENTED, { DSH_TEST_RUNNER_SELF_TEST: 'early-exit-0' })
  assert.equal(r.status, 1, `expected wrapper exit code 1\n${r.stderr}`)
  assert.equal(occurrences(r.stdout, 'passed, 0 failed'), 0, r.stdout)
  assert.match(r.stderr, /未打印最终统计/)
})

check('direct node tests/run.mjs works without the caller passing --import', () => {
  const r = run([wrapper])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(occurrences(r.stdout, '2/2 passed, 0 failed'), 1, r.stdout)
})

let failed = 0
for (const { name, fn } of checks) {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}`)
    for (const line of String(error?.stack ?? error).split('\n')) console.log(`     ${line}`)
  }
}

console.log(`\n${checks.length - failed}/${checks.length} runner self-checks passed`)
if (failed > 0) process.exitCode = 1
