/**
 * Test entry point used by `npm test` and by the documented
 * `node --import ./tests/lib/register.mjs ./tests/run.mjs` command.
 *
 * The suite itself (`run-suite.mjs`) runs in one child process. Every case
 * prints its own `ok`/`FAIL` line and the run ends with
 * `N/N passed, F failed`, *before* teardown. On macOS a libuv fs threadpool
 * `pread` can occasionally stall during that teardown: all cases have passed
 * and the summary is on stdout, but the process never exits. The old in-process
 * 45s guard then died by SIGKILL (exit 137/1) after reporting the stuck handle.
 *
 * This wrapper streams the child's stdout/stderr verbatim (one run, original
 * order) and watches for that final summary:
 *   - the child gets `DSH_TEST_TEARDOWN_GRACE_MS` (default 5000ms) to exit
 *     naturally after the summary;
 *   - if it is still alive after the grace period, the child is killed with
 *     SIGKILL and the wrapper exits 0 for a successful summary, or 1 when the
 *     summary reports failures;
 *   - a child that exits early / crashes / is killed before printing a summary
 *     propagates a non-zero exit code (an early exit 0 without a summary is
 *     treated as failure too).
 *
 * `TEST_FILE`, `TEST_FILTER` and all other env vars are inherited unchanged.
 * Setting `DSH_TEST_TEARDOWN_GRACE_MS` above ~47000 lets `run-suite.mjs`'s own
 * 45s diagnostic guard print the active handle names before it is killed.
 */
import { spawn } from 'node:child_process'
import { constants as osConstants } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('./', import.meta.url))
const suite = join(here, 'run-suite.mjs')
const register = join(here, 'lib', 'register.mjs')

const DEFAULT_GRACE_MS = 5_000
const graceMs = (() => {
  const raw = process.env.DSH_TEST_TEARDOWN_GRACE_MS
  if (raw === undefined || raw === '') return DEFAULT_GRACE_MS
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_GRACE_MS
})()
const SUMMARY_PATTERN = /(?:^|\n)(\d+)\/(\d+) passed, (\d+) failed(?:\r?\n|$)/

let summary = null
let stdout = ''
let finalized = false
let childClosed = false
let graceTimer = null
let killFallbackTimer = null
let forwardedSignal = null

function stderr(text) {
  try { process.stderr.write(text) } catch { /* diagnostics are best effort */ }
}

function verdictText() {
  return summary === null
    ? 'no final summary was printed'
    : `${summary.passed}/${summary.total} passed, ${summary.failed} failed`
}

function signalExitCode(signal) {
  return 128 + (osConstants.signals[signal] ?? 0)
}

// The child gets the same hook registration `npm test` used for the suite.
// Absolute paths keep this working regardless of the caller's cwd.
const child = spawn(process.execPath, ['--import', register, suite], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: process.env,
})
child.stdout.setEncoding('utf8')
child.stderr.setEncoding('utf8')

child.stdout.on('data', (chunk) => {
  process.stdout.write(chunk)
  stdout += chunk
  if (summary === null) {
    const match = SUMMARY_PATTERN.exec(stdout)
    if (match !== null) onSummary(match)
  }
})
child.stderr.on('data', (chunk) => { process.stderr.write(chunk) })

function onSummary(match) {
  summary = { passed: Number(match[1]), total: Number(match[2]), failed: Number(match[3]) }
  if (childClosed || finalized) return
  if (graceTimer !== null) clearTimeout(graceTimer)
  graceTimer = setTimeout(onGraceTimeout, graceMs)
}

function onGraceTimeout() {
  graceTimer = null
  if (finalized || childClosed) return
  stderr(`\n[tests/run.mjs] 子进程在最终统计（${verdictText()}）之后 ${graceMs}ms 内仍未退出：teardown stall（例如 macOS 上 libuv fs 线程池的 pread 卡住，或测试遗留的活跃句柄）。`
    + `已终止子进程（pid ${child.pid}），按最终统计决定退出码。\n`)
  try { child.kill('SIGKILL') } catch { /* the fallback timer below still finishes */ }
  if (killFallbackTimer === null) {
    killFallbackTimer = setTimeout(() => {
      killFallbackTimer = null
      if (finalized) return
      // Pipes held by a grandchild can keep 'close' from firing; stop waiting
      // for the dead child and let the wrapper exit with the summary verdict.
      try {
        child.stdout?.destroy()
        child.stderr?.destroy()
        child.unref()
      } catch { /* best effort */ }
      finalize(null, null)
    }, 2_000)
  }
}

function finalize(code, signal) {
  if (finalized) return
  finalized = true
  childClosed = true
  if (graceTimer !== null) {
    clearTimeout(graceTimer)
    graceTimer = null
  }
  if (killFallbackTimer !== null) {
    clearTimeout(killFallbackTimer)
    killFallbackTimer = null
  }

  if (summary !== null) {
    const passed = summary.failed === 0 && summary.passed === summary.total
    process.exitCode = passed ? 0 : 1
    if (passed && forwardedSignal !== null) {
      // The user interrupted the wrapper (e.g. Ctrl-C); keep the signal-style
      // exit code even if the summary had already been printed.
      process.exitCode = signalExitCode(forwardedSignal)
    } else if (passed && (code !== 0 || signal !== null)) {
      // A successful summary is authoritative even when the child was killed
      // by the teardown guard (or exited nonzero during teardown). The stall
      // diagnostic was already printed if this wrapper did the killing.
      stderr(`[tests/run.mjs] 最终统计为 ${verdictText()}；子进程随后以 ${signal !== null ? `signal ${signal}` : `exit code ${code}`} 结束，按统计判定为通过。\n`)
    }
    return
  }

  // No final summary: never treat an early exit / spawn failure / crash as a
  // pass. Propagate an explicit non-zero child code, otherwise use 1 (or the
  // signal-style code for an interrupted/signalled run).
  if (forwardedSignal !== null) {
    process.exitCode = signalExitCode(forwardedSignal)
  } else if (typeof code === 'number' && code !== 0) {
    process.exitCode = code
  } else if (signal !== null) {
    process.exitCode = signalExitCode(signal)
  } else {
    process.exitCode = 1
  }
  stderr(`\n[tests/run.mjs] 子进程未打印最终统计即结束（${signal !== null ? `signal ${signal}` : `exit code ${code}`}）。按失败处理，退出码 ${process.exitCode}。\n`)
}

child.on('close', (code, signal) => { finalize(code, signal) })
child.on('error', (error) => {
  stderr(`\n[tests/run.mjs] 无法启动测试子进程：${error?.message ?? error}\n`)
  finalize(1, null)
})

// Ctrl-C / CI cancellation should reach the child, and a child that is itself
// wedged gets a SIGKILL escalation rather than leaving the wrapper behind.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    forwardedSignal = signal
    if (childClosed || finalized) return
    try { child.kill(signal) } catch { /* ignore */ }
    const escalate = setTimeout(() => {
      if (childClosed || finalized) return
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }, 2_000)
    escalate.unref()
  })
}
