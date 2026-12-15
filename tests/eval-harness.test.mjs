/**
 * Regression for the B6 evaluation harness (scripts/eval/).
 *
 * - The real-model path must refuse without explicit --real-model, provider,
 *   model, DSH_EVAL_ALLOW_REAL_MODEL=1 and transport env; it must never pick a
 *   model/endpoint by default. No network is attempted in these tests.
 * - The deterministic fake-model suite runs over temp stores, reports every
 *   case as PASS, and its network guard records zero attempts.
 *
 * The suite is split into two filtered spawns so each stays well under the
 * runner's 10s per-test timeout while still covering all 17 deterministic
 * cases.
 */

import { test, assert, assertEqual } from './lib/harness.mjs'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const RUN = fileURLToPath(new URL('../scripts/eval/run.mjs', import.meta.url))
const { validateRealModelGate } = await import('../scripts/eval/real-model.mjs')

async function runHarness(args, extraEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-eval-test-'))
  const out = join(dir, 'report.json')
  const env = { ...process.env }
  delete env.DSH_EVAL_ALLOW_REAL_MODEL
  delete env.DSH_EVAL_LLM_CHAT_COMPLETIONS_URL
  delete env.DSH_EVAL_LLM_BASE_URL
  delete env.DSH_EVAL_LLM_API_KEY
  Object.assign(env, extraEnv)
  const result = spawnSync(process.execPath, [RUN, ...args, '--out', out], {
    encoding: 'utf8', env, timeout: 9000,
  })
  const mdPath = out.replace(/\.json$/, '.md')
  const report = existsSync(out) ? JSON.parse(await readFile(out, 'utf8')) : null
  const markdown = existsSync(mdPath) ? await readFile(mdPath, 'utf8') : null
  return { dir, out, mdPath, result, report, markdown }
}

test('eval harness real-model gate: refuses by default without approval/provider/model/transport; never chooses a model', async () => {
  // No env / no flags: every gate item is reported, including no default model/provider/endpoint.
  const empty = validateRealModelGate({}, {})
  assertEqual(empty.ok, false)
  const emptyErrors = empty.errors.join('\n')
  assert(emptyErrors.includes('DSH_EVAL_ALLOW_REAL_MODEL=1'), emptyErrors)
  assert(emptyErrors.includes('--provider'), emptyErrors)
  assert(emptyErrors.includes('--model'), emptyErrors)
  assert(emptyErrors.includes('transport is not configured'), emptyErrors)

  // Flag + provider/model but no user approval env -> refused.
  const noApproval = validateRealModelGate({ provider: 'p', model: 'm' }, {})
  assertEqual(noApproval.ok, false)
  assert(noApproval.errors.some((item) => item.includes('DSH_EVAL_ALLOW_REAL_MODEL=1')))

  // Approval + full transport, but provider/model omitted -> refused (no defaults).
  const approvedEnv = {
    DSH_EVAL_ALLOW_REAL_MODEL: '1',
    DSH_EVAL_LLM_CHAT_COMPLETIONS_URL: 'https://example.invalid/v1/chat/completions',
    DSH_EVAL_LLM_API_KEY: 'test-key',
  }
  const noModel = validateRealModelGate({}, approvedEnv)
  assertEqual(noModel.ok, false)
  assert(noModel.errors.some((item) => item.includes('--provider')))
  assert(noModel.errors.some((item) => item.includes('--model')))

  // Missing transport env -> refused even with approval flags.
  const noTransport = validateRealModelGate({ provider: 'p', model: 'm' }, { DSH_EVAL_ALLOW_REAL_MODEL: '1' })
  assertEqual(noTransport.ok, false)
  assert(noTransport.errors.some((item) => item.includes('transport is not configured')))

  // Remote endpoint without API key -> refused; local endpoint may omit it.
  const noKey = validateRealModelGate({ provider: 'p', model: 'm' }, {
    DSH_EVAL_ALLOW_REAL_MODEL: '1',
    DSH_EVAL_LLM_CHAT_COMPLETIONS_URL: 'https://example.invalid/v1/chat/completions',
  })
  assertEqual(noKey.ok, false)
  assert(noKey.errors.some((item) => item.includes('DSH_EVAL_LLM_API_KEY')))

  // All explicit + approved: gate passes and preserves the exact user choices.
  const ok = validateRealModelGate({ provider: 'p', model: 'm', reasoningEffort: 'low', maxRealCalls: 5, maxRealTokens: 50000 }, approvedEnv)
  assertEqual(ok.ok, true, JSON.stringify(ok.errors))
  assertEqual(ok.config.provider, 'p')
  assertEqual(ok.config.model, 'm')
  assertEqual(ok.config.reasoningEffort, 'low')
  assertEqual(ok.config.maxCalls, 5)
  assertEqual(ok.config.maxTotalTokens, 50000)

  // CLI: --real-model without approval env exits 2 before writing anything.
  const refused = await runHarness(['--real-model', '--provider', 'p', '--model', 'm'])
  try {
    assertEqual(refused.result.status, 2, refused.result.stderr)
    assert(/refused|DSH_EVAL_ALLOW_REAL_MODEL/.test(refused.result.stderr), refused.result.stderr)
    assertEqual(refused.report, null, 'refused real-model run must not write a report')
    assertEqual(existsSync(refused.out), false)
  } finally {
    await rm(refused.dir, { recursive: true, force: true })
  }

  // CLI: provider/model without --real-model must not silently select a model.
  const surprising = await runHarness(['--provider', 'p', '--model', 'm'])
  try {
    assertEqual(surprising.result.status, 2, surprising.result.stderr)
    assert(String(surprising.result.stderr).includes('--real-model'), surprising.result.stderr)
    assertEqual(surprising.report, null)
  } finally {
    await rm(surprising.dir, { recursive: true, force: true })
  }
})

async function runFakeGroup(ids) {
  const run = await runHarness(['--fake-model', '--cases', ids.join(',')])
  try {
    assertEqual(run.result.status, 0, `${run.result.stderr}\n${run.result.stdout?.split('\n').slice(0, 40).join('\n')}`)
    const report = run.report
    assert(report !== null, 'JSON report must be written')
    assertEqual(report.schema, 'dsm.eval.report/1')
    assertEqual(report.mode, 'fake-model')
    assertEqual(report.summary.fail, 0)
    assertEqual(report.summary.pass, ids.length)
    assertEqual(report.cases.length, ids.length)
    assertEqual(report.network.deterministicGuard.count, 0, 'deterministic suite must attempt zero network calls')
    assertEqual(report.network.realCalls, 0)
    assertEqual(report.network.realModelAllowed, false)
    assertEqual(report.fakeModel.totalCalls > 0, true, 'fake model must be exercised')
    assert(report.meta.git.commit !== null, 'git commit must be recorded')
    assert(report.meta.testCount.staticCount !== null, 'test count must be recorded')
    assert(run.markdown !== null && run.markdown.includes('dsh-structured-memory v3 eval'), 'markdown summary must be written')
    assertEqual(report.limitations.some((item) => item.includes('real-model')), true, 'limitations must say real-model results remain pending')
    for (const item of report.cases) {
      assertEqual(item.status, 'PASS', `${item.id}: ${item.checks.filter((c) => !c.ok).map((c) => c.name).join(', ')}`)
      assert(item.checks.length > 0, `${item.id} must report checks`)
    }
    return report
  } finally {
    await rm(run.dir, { recursive: true, force: true })
  }
}

test('eval harness fake-model suite (capture/evidence/pending): all cases PASS, zero network, expected vs actual recorded', async () => {
  const ids = [
    'capture-grounding', 'capture-concurrency', 'capture-backfill',
    'evidence-weak-support', 'evidence-negation', 'evidence-l4-self-validation',
    'evidence-context-forgery', 'evidence-l4-cross-context',
    'pending-barrier-accept', 'pending-reject-cursor', 'pending-stale-retain',
  ]
  const report = await runFakeGroup(ids)
  assert(report.fakeModel.stagesCovered.includes('capture'), JSON.stringify(report.fakeModel.stagesCovered))
  assert(report.fakeModel.stagesCovered.includes('integrate'), JSON.stringify(report.fakeModel.stagesCovered))
  for (const item of report.cases) {
    assert(item.expected !== null && item.actual !== null, `${item.id} must record expected and actual`)
  }
})

test('eval harness fake-model suite (injection/privacy/scheduler): all cases PASS, zero network, expected vs actual recorded', async () => {
  const ids = [
    'injection-cold-scope-pin', 'privacy-token-redaction', 'privacy-purge', 'privacy-forget-epoch',
    'scheduler-crash-recovery', 'scheduler-rearm',
  ]
  const report = await runFakeGroup(ids)
  assert(report.fakeModel.stagesCovered.includes('integrate'), JSON.stringify(report.fakeModel.stagesCovered))
  for (const item of report.cases) {
    assert(item.expected !== null && item.actual !== null, `${item.id} must record expected and actual`)
  }
})
