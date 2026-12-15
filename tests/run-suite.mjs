/**
 * The actual test suite, spawned as a child by tests/run.mjs. It imports every
 * tests/*.test.mjs (which register cases through harness.test), then runs them
 * with a 10s timeout. tests/run.mjs is responsible for the process exit code
 * and for surviving a teardown stall after the final summary; this file still
 * works directly after `--import ./tests/lib/register.mjs`.
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { writeSync } from 'node:fs'
import { registered } from './lib/harness.mjs'

const here = fileURLToPath(new URL('./', import.meta.url))
// Optional filters for parallel development: TEST_FILE=<substr> only imports
// matching test files, TEST_FILTER=<substr> only executes matching case names.
// Unset, behaviour is unchanged: every *.test.mjs runs.
const fileFilter = process.env.TEST_FILE
const caseFilter = process.env.TEST_FILTER
const files = (await readdir(here))
  .filter((name) => name.endsWith('.test.mjs'))
  .filter((name) => fileFilter === undefined || fileFilter.length === 0 || name.includes(fileFilter))
  .sort()
for (const file of files) await import(pathToFileURL(join(here, file)).href)

const cases = registered().filter(({ name }) => caseFilter === undefined || caseFilter.length === 0 || name.includes(caseFilter))
// Fault injection used only by tests/runner-self-test.mjs to prove the wrapper's
// exit-code handling. Normal runs never set DSH_TEST_RUNNER_SELF_TEST.
const selfTest = new Set(String(process.env.DSH_TEST_RUNNER_SELF_TEST ?? '')
  .split(',').map((flag) => flag.trim()).filter(Boolean))
if (selfTest.has('fail')) {
  cases.push({
    name: '[runner self-test] forced failure',
    fn: () => { throw new Error('forced failure (DSH_TEST_RUNNER_SELF_TEST=fail)') },
  })
}
let passed = 0
const failures = []

for (const { name, fn } of cases) {
  const started = Date.now()
  let timer
  try {
    await Promise.race([
      fn(),
      // Cleared in `finally`: a pending timer would otherwise keep the process
      // alive for its full duration after the last test finished.
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout after 10s')), 10_000) }),
    ])
    passed += 1
    console.log(`ok   ${name} (${Date.now() - started}ms)`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`FAIL ${name}`)
    const lines = String(error?.stack ?? error).split('\n').slice(0, 6)
    for (const line of lines) console.log(`     ${line}`)
  } finally {
    clearTimeout(timer)
  }
}

// Self-test probes run after the real cases but before the summary, so the
// wrapper sees "all cases printed, no summary" as an early crash.
if (selfTest.has('crash')) process.exit(2)
if (selfTest.has('early-exit-0')) process.exit(0)

console.log(`\n${passed}/${cases.length} passed, ${failures.length} failed`)
if (failures.length > 0) process.exitCode = 1

if (selfTest.has('stall')) {
  // Keep a referenced handle alive after the final summary. From the wrapper's
  // point of view this is the same observable stall as a libuv fs threadpool
  // `pread` that never returns: summary already printed, process never exits.
  setInterval(() => {}, 1000)
}

// Teardown safety net: every case already ran and printed its verdict, so a
// lingering handle (e.g. a child process/socket a disposable forgot to close)
// must not hang CI for minutes after the suite finished. Normally the loop
// drains and the process exits on its own; if it does not, report the leaked
// handle names and exit with the real code. `unref()` keeps this timer from
// being the reason the process stays alive. tests/run.mjs normally SIGKILLs the
// child after a much shorter grace period once the final summary is seen.
const teardownGuard = setTimeout(() => {
  const handles = (typeof process._getActiveHandles === 'function' ? process._getActiveHandles() : [])
    .map((handle) => handle?.constructor?.name ?? typeof handle)
  const requests = (typeof process._getActiveRequests === 'function' ? process._getActiveRequests() : [])
    .map((request) => request?.constructor?.name ?? typeof request)
  try {
    writeSync(2, `\n[tests/run-suite.mjs] 测试用例已全部执行完毕，但事件循环仍被以下句柄占用：handles=${JSON.stringify(handles)} requests=${JSON.stringify(requests)}。`
      + '这通常意味着某个用例没有清理子进程/未等待的 fs 操作；本次按结束码强制退出，不再让 CI 挂住。\n')
  } catch { /* diagnostics are best effort */ }
  // `process.exit()` joins libuv's threadpool and can itself block forever when
  // a worker thread is stuck in a kernel I/O call (observed on macOS: a `pread`
  // that never returns). A detached watchdog guarantees termination.
  try {
    const watchdog = spawn(process.execPath, ['-e', `setTimeout(() => { try { process.kill(${process.pid}, 'SIGKILL') } catch {} }, 2000)`], {
      detached: true,
      stdio: 'ignore',
    })
    watchdog.unref()
  } catch { /* fall through to process.exit */ }
  try { process.exit(process.exitCode ?? 0) } catch { /* watchdog finishes the job */ }
}, 45_000)
teardownGuard.unref()
