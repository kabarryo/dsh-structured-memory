#!/usr/bin/env node
/**
 * B6 evaluation harness for dsh-structured-memory v3.
 *
 * Dry-run / fake-model by default (zero network):
 *   node scripts/eval/run.mjs                      # dry-run (default)
 *   node scripts/eval/run.mjs --fake-model         # explicit fake-model run
 *   node scripts/eval/run.mjs --list               # list evaluation cases
 *   node scripts/eval/run.mjs --cases capture-grounding,injection-cold-scope-pin
 *
 * Real model (disabled by default, requires explicit flags + user approval via
 * DSH_EVAL_ALLOW_REAL_MODEL=1; never selects a model by default):
 *   DSH_EVAL_ALLOW_REAL_MODEL=1 \
 *   DSH_EVAL_LLM_CHAT_COMPLETIONS_URL=https://<approved-endpoint>/chat/completions \
 *   DSH_EVAL_LLM_API_KEY=<key> \
 *   node scripts/eval/run.mjs --real-model --provider <provider> --model <model>
 *
 * Outputs (default under /tmp):
 *   /tmp/dsh-eval-v3-<mode>.json   machine-readable report
 *   /tmp/dsh-eval-v3-<mode>.md     concise markdown summary
 *
 * No live ~/.dsh access: every case creates its own mkdtemp store. Deterministic
 * cases use the scripted in-process fake model; the real-model batch is the only
 * path that may use the network and only after the hard gate passes.
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// Register local DSH stubs BEFORE any dynamic import of src/.
import './register.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)))

function parseArgs(argv) {
  const out = {
    dryRun: false,
    fakeModel: false,
    realModel: false,
    provider: '',
    model: '',
    reasoningEffort: '',
    out: null,
    cases: [],
    list: false,
    help: false,
    testCount: null,
    maxRealCalls: 6,
    maxRealTokens: 120000,
  }
  const take = (index, flag) => {
    if (index + 1 >= argv.length) throw new Error(`${flag} requires a value`)
    return argv[index + 1]
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--fake-model') out.fakeModel = true
    else if (arg === '--real-model') out.realModel = true
    else if (arg === '--provider') { out.provider = take(i, arg); i += 1 }
    else if (arg === '--model') { out.model = take(i, arg); i += 1 }
    else if (arg === '--reasoning-effort') { out.reasoningEffort = take(i, arg); i += 1 }
    else if (arg === '--out') { out.out = take(i, arg); i += 1 }
    else if (arg === '--cases') {
      const value = take(i, arg)
      out.cases.push(...value.split(',').map((item) => item.trim()).filter(Boolean))
      i += 1
    } else if (arg === '--case') { out.cases.push(take(i, arg)); i += 1 }
    else if (arg === '--list') out.list = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--test-count') { out.testCount = Number(take(i, arg)); i += 1 }
    else if (arg === '--max-real-calls') { out.maxRealCalls = Math.max(1, Math.floor(Number(take(i, arg)) || 0)); i += 1 }
    else if (arg === '--max-real-tokens') { out.maxRealTokens = Math.max(1000, Math.floor(Number(take(i, arg)) || 0)); i += 1 }
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

function helpText() {
  return [
    'dsh-structured-memory v3 B6 evaluation harness',
    '',
    'Usage: node scripts/eval/run.mjs [options]',
    '',
    'Modes (default: --dry-run, deterministic fake model, zero network):',
    '  --dry-run           deterministic scenario suite (default; scripted fake model, no network)',
    '  --fake-model        explicit deterministic fake-model run (same suite; no network)',
    '  --real-model        opt-in real-model batch; REQUIRES --provider, --model and',
    '                      DSH_EVAL_ALLOW_REAL_MODEL=1 (user approval) plus transport env',
    '',
    'Options:',
    '  --provider <id>     provider label for the user-approved real model (no default)',
    '  --model <id>        model id for the user-approved real model (no default)',
    '  --reasoning-effort <effort>   optional; passed only when explicitly set',
    '  --out <path>        JSON output path (.md writes markdown; default /tmp/dsh-eval-v3-<mode>.json)',
    '  --cases <a,b>       run only these case ids (also --case <id>)',
    '  --list              list case ids and exit',
    '  --test-count <n>    override reported test count (also scanned from tests/)',
    '  --max-real-calls <n>  hard real-model call cap (default 6)',
    '  --max-real-tokens <n> hard real-model input+output token cap (default 120000)',
    '  --help, -h',
    '',
    'Real-model transport (no defaults; set only for an approved endpoint):',
    '  DSH_EVAL_LLM_CHAT_COMPLETIONS_URL   full OpenAI-compatible chat-completions URL, or',
    '  DSH_EVAL_LLM_BASE_URL               base URL; /chat/completions is appended',
    '  DSH_EVAL_LLM_API_KEY                bearer token (required for non-local endpoints)',
    '',
    'Real-model runs are NEVER implicit: without --real-model + explicit provider/model +',
    'DSH_EVAL_ALLOW_REAL_MODEL=1 the harness stops before any network call.',
    'See docs/v3/eval-protocol.md for the protocol, estimates and limitations.',
  ].join('\n')
}

function safeOutPaths(outArg, mode) {
  let jsonPath
  let mdPath
  if (outArg !== null && typeof outArg === 'string' && outArg.length > 0) {
    const abs = resolve(outArg)
    const ext = extname(abs).toLowerCase()
    if (ext === '.md') {
      mdPath = abs
      jsonPath = `${abs.slice(0, -3)}.json`
    } else if (ext === '.json') {
      jsonPath = abs
      mdPath = `${abs.slice(0, -5)}.md`
    } else {
      jsonPath = `${abs}.json`
      mdPath = `${abs}.md`
    }
  } else {
    jsonPath = join('/tmp', `dsh-eval-v3-${mode}.json`)
    mdPath = join('/tmp', `dsh-eval-v3-${mode}.md`)
  }
  const liveDsh = resolve(homedir(), '.dsh')
  for (const target of [jsonPath, mdPath]) {
    if (target === liveDsh || target.startsWith(liveDsh + sep)) {
      throw new Error(`refusing to write eval output under ~/.dsh (live data): ${target}`)
    }
    if (target === REPO_ROOT || target.startsWith(REPO_ROOT + sep)) {
      throw new Error(`refusing to write eval output inside the repo (keep results in /tmp; paste an approved summary into docs/v3/eval-baseline.md later): ${target}`)
    }
  }
  return { jsonPath, mdPath }
}

function fmtJson(value) {
  return JSON.stringify(value)
}

function short(value, max = 220) {
  const text = typeof value === 'string' ? value : fmtJson(value)
  if (text === undefined) return ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

async function runDeterministic({ casesToRun, createFakeModel, guard }) {
  const results = []
  const allFakeCalls = []
  for (const item of casesToRun) {
    const started = Date.now()
    const checks = []
    const fakeModels = []
    const ctx = {
      evidence: {},
      eq(name, actual, expected) {
        let ok = false
        try { ok = JSON.stringify(actual) === JSON.stringify(expected) } catch { ok = Object.is(actual, expected) }
        checks.push({ name, actual, expected, ok })
      },
      ok(name, actual, expected = true) {
        checks.push({ name, actual, expected, ok: Boolean(actual) === Boolean(expected) })
      },
      fakeModel(handlers) {
        const model = createFakeModel(handlers)
        fakeModels.push(model)
        return model
      },
    }
    let expected = null
    let actual = null
    let error = null
    try {
      const returned = await item.run(ctx)
      if (returned !== null && typeof returned === 'object') {
        expected = returned.expected ?? null
        actual = returned.actual ?? null
      }
    } catch (caught) {
      error = caught instanceof Error ? `${caught.message}` : String(caught)
    }
    const calls = fakeModels.flatMap((model) => model.calls)
    allFakeCalls.push(...calls)
    const failed = checks.filter((check) => check.ok !== true)
    const status = error === null && checks.length > 0 && failed.length === 0 ? 'PASS' : 'FAIL'
    results.push({
      id: item.id,
      domain: item.domain,
      intent: item.intent,
      requires: 'fake-model',
      title: item.title,
      status,
      expected,
      actual: error === null ? actual : { error },
      checks,
      evidence: ctx.evidence,
      error,
      durationMs: Date.now() - started,
      modelCalls: calls.length,
      modelStages: calls.map((call) => call.stage),
    })
  }
  return { results, allFakeCalls }
}

function fakeStats(allFakeCalls) {
  const byStage = {}
  for (const call of allFakeCalls) {
    const stage = call.stage ?? 'unknown'
    if (!(stage in byStage)) byStage[stage] = { calls: 0, inputTokens: 0, outputTokens: 0 }
    byStage[stage].calls += 1
    byStage[stage].inputTokens += call.inputTokens ?? 0
    byStage[stage].outputTokens += call.outputTokens ?? 0
  }
  const usage = allFakeCalls.reduce((sum, call) => ({
    inputTokens: sum.inputTokens + (call.inputTokens ?? 0),
    outputTokens: sum.outputTokens + (call.outputTokens ?? 0),
  }), { inputTokens: 0, outputTokens: 0 })
  return {
    totalCalls: allFakeCalls.length,
    stagesCovered: Object.keys(byStage).sort(),
    byStage,
    usage,
    networkCalls: 0,
  }
}

function makeMarkdown(report) {
  const lines = []
  lines.push(`# dsh-structured-memory v3 eval — ${report.mode}`)
  lines.push('')
  lines.push(`- generated: ${report.generatedAt}`)
  lines.push(`- git: \`${report.meta.git.shortCommit ?? 'unknown'}\`${report.meta.git.dirty ? ` (dirty: ${report.meta.git.dirtyPathCount} path(s))` : ' (clean)'} · branch \`${report.meta.git.branch ?? 'unknown'}\``)
  lines.push(`- test count: ${report.meta.testCount.reported} static (\`tests/README.md\` documented: ${report.meta.testCount.documented ?? 'n/a'}; ${report.meta.testCount.files} test files scanned; harness does not run \`npm test\`)`)
  lines.push(`- mode: ${report.mode} · deterministic fake model · network calls: ${report.network.realCalls}`)
  lines.push(`- result: **${report.summary.status}** — ${report.summary.pass} pass, ${report.summary.fail} fail, ${report.summary.skip} skip (${report.summary.total} cases)`)
  lines.push('')
  lines.push('## Cases')
  lines.push('')
  lines.push('| case | domain | result | checks | expected → actual |')
  lines.push('|---|---|---|---|---|')
  for (const item of report.cases) {
    const total = item.checks?.length ?? 0
    const passed = (item.checks ?? []).filter((check) => check.ok).length
    const pair = item.status === 'SKIP'
      ? `— → ${short(item.evidence?.reason ?? 'skipped', 160)}`
      : `${short(item.expected, 150)} → ${short(item.actual, 180)}`
    lines.push(`| \`${item.id}\` | ${item.domain} | ${item.status} | ${total > 0 ? `${passed}/${total}` : '—'} | ${pair.replace(/\|/g, '\\|')} |`)
  }
  lines.push('')
  const failed = report.cases.filter((item) => item.status === 'FAIL')
  if (failed.length > 0) {
    lines.push('## Failures')
    lines.push('')
    for (const item of failed) {
      lines.push(`### \`${item.id}\``)
      if (item.error) lines.push(`- error: ${String(item.error).replace(/\n/g, ' ')}`)
      for (const check of (item.checks ?? []).filter((c) => !c.ok)) {
        lines.push(`- ${check.name}: expected \`${short(check.expected, 160)}\`, got \`${short(check.actual, 160)}\``)
      }
      lines.push('')
    }
  }
  lines.push('## Fake model / deterministic coverage')
  lines.push('')
  lines.push(`- fake calls: ${report.fakeModel.totalCalls} · stages: ${report.fakeModel.stagesCovered.join(', ') || '(none)'} · usage: in ${report.fakeModel.usage.inputTokens} / out ${report.fakeModel.usage.outputTokens} (scripted, not billed)`)
  for (const [stage, info] of Object.entries(report.fakeModel.byStage)) {
    lines.push(`- \`${stage}\`: ${info.calls} call(s)`)
  }
  lines.push('')
  lines.push('## Network / safety')
  lines.push('')
  lines.push(`- deterministic network guard: ${report.network.deterministicGuard.count} attempt(s) ${report.network.deterministicGuard.count === 0 ? '(zero network)' : '(BLOCKED attempts — investigate)'}`)
  lines.push(`- real-model allowed: ${report.network.realModelAllowed} · real calls: ${report.network.realCalls}`)
  lines.push('- temp stores only (mkdtemp); no live ~/.dsh access; output kept outside the repo')
  lines.push('')
  lines.push('## Limitations')
  lines.push('')
  for (const limitation of report.limitations) lines.push(`- ${limitation}`)
  lines.push('')
  lines.push('Real-model evaluation and live DSH smoke remain pending explicit user approval; this report is not a substitute for them.')
  lines.push('')
  return lines.join('\n')
}

async function main() {
  let args
  try { args = parseArgs(process.argv.slice(2)) } catch (error) {
    console.error(`eval harness: ${error.message}`)
    process.exit(2)
  }
  if (args.help) {
    console.log(helpText())
    return
  }

  // Dynamic imports happen after register.mjs installed the DSH stubs.
  const lib = await import('./lib.mjs')
  const { cases } = await import('./cases.mjs')
  const real = await import('./real-model.mjs')

  if (args.list) {
    console.log('id\tdomain\trequires\ttitle')
    for (const item of [...cases, ...real.REAL_CASES]) {
      console.log(`${item.id}\t${item.domain}\t${item.run ? 'fake-model' : 'real-model'}\t${item.title}`)
    }
    return
  }

  const modesChosen = [args.dryRun, args.fakeModel, args.realModel].filter(Boolean).length
  if (modesChosen > 1) {
    console.error('eval harness: choose exactly one of --dry-run, --fake-model, --real-model')
    process.exit(2)
  }
  const mode = args.realModel ? 'real-model' : (args.fakeModel ? 'fake-model' : 'dry-run')

  // Explicit provider/model without --real-model is never a silent model choice.
  if (!args.realModel && (args.provider.length > 0 || args.model.length > 0)) {
    console.error('eval harness: --provider/--model are only valid with --real-model. Deterministic modes use the scripted fake model; no model is selected by default.')
    process.exit(2)
  }

  // Real-model hard gate: refuse before any run/network if the user approval is incomplete.
  let gate = null
  if (mode === 'real-model') {
    gate = real.validateRealModelGate(args, process.env)
    if (!gate.ok) {
      console.error('eval harness: real-model evaluation refused (no network call was made):')
      for (const message of gate.errors) console.error(`  - ${message}`)
      console.error('  Required: --real-model --provider <provider> --model <model> + DSH_EVAL_ALLOW_REAL_MODEL=1 (explicit user approval) + transport env. See docs/v3/eval-protocol.md.')
      process.exit(2)
    }
  }

  // Validate --cases against known ids.
  const knownIds = [...cases.map((item) => item.id), ...real.REAL_CASES.map((item) => item.id)]
  for (const id of args.cases) {
    if (!knownIds.includes(id)) {
      console.error(`eval harness: unknown case id "${id}". Use --list to see ids.`)
      process.exit(2)
    }
  }
  const filter = args.cases.length > 0 ? new Set(args.cases) : null
  const casesToRun = filter === null ? cases : cases.filter((item) => filter.has(item.id))
  const includeReal = filter === null || real.REAL_CASES.some((item) => filter.has(item.id))

  let outPaths
  try { outPaths = safeOutPaths(args.out, mode) } catch (error) {
    console.error(`eval harness: ${error.message}`)
    process.exit(2)
  }

  const startedAt = new Date()
  const guard = lib.installNetworkGuard()
  let deterministic
  try {
    deterministic = await runDeterministic({ casesToRun, createFakeModel: lib.createFakeModel, guard })
  } finally {
    guard.restore()
  }
  const deterministicNetwork = { attempts: [...guard.attempts], count: guard.attempts.length }

  let realResults = []
  let realNetwork = { allowed: mode === 'real-model', calls: 0, provider: null, model: null, maxCalls: null, maxTotalTokens: null }
  let realSkipReason = 'requires --real-model + explicit --provider/--model + DSH_EVAL_ALLOW_REAL_MODEL=1 (user approval) and transport env; no model is selected by default'
  if (mode === 'real-model') {
    const realStarted = Date.now()
    try {
      realResults = await real.runRealBatch(gate.config, {})
    } catch (error) {
      realResults = [{
        id: 'real-model-batch',
        domain: 'real-model',
        intent: 'a-f',
        requires: 'real-model',
        title: real.REAL_CASES[0].title,
        status: 'FAIL',
        expected: real.REAL_CASES[0].expected,
        actual: { error: String(error?.stack ?? error?.message ?? error) },
        checks: [],
        evidence: {},
        error: String(error?.message ?? error),
        durationMs: Date.now() - realStarted,
        modelCalls: 0,
      }]
    }
    const totalCalls = realResults.reduce((sum, item) => sum + (item.modelCalls ?? 0), 0)
    realNetwork = {
      allowed: true,
      calls: totalCalls,
      provider: gate.config.provider,
      model: gate.config.model,
      maxCalls: gate.config.maxCalls,
      maxTotalTokens: gate.config.maxTotalTokens,
    }
  } else if (includeReal) {
    realResults = real.skippedRealCases(realSkipReason)
  }

  const allResults = [...deterministic.results, ...realResults]
  const pass = allResults.filter((item) => item.status === 'PASS').length
  const fail = allResults.filter((item) => item.status === 'FAIL').length
  const skip = allResults.filter((item) => item.status === 'SKIP').length
  const status = fail > 0 ? 'FAIL' : (pass > 0 ? 'PASS' : 'SKIP')
  const finishedAt = new Date()

  const report = {
    schema: 'dsm.eval.report/1',
    harness: 'dsh-structured-memory-v3-eval',
    mode,
    ok: fail === 0,
    status,
    generatedAt: finishedAt.toISOString(),
    startedAt: startedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    meta: {
      git: lib.gitMeta(REPO_ROOT),
      testCount: await lib.testCountMeta(REPO_ROOT, args.testCount),
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      harnessVersion: 1,
      liveDshTouched: false,
    },
    summary: {
      status,
      total: allResults.length,
      pass,
      fail,
      skip,
      deterministicCases: deterministic.results.length,
      realCases: realResults.length,
    },
    network: {
      deterministicGuard: { installed: true, ...deterministicNetwork },
      deterministicZeroNetwork: deterministicNetwork.count === 0,
      realModelAllowed: mode === 'real-model',
      realCalls: realNetwork.calls,
      real: realNetwork,
    },
    fakeModel: fakeStats(deterministic.allFakeCalls),
    realModel: {
      requested: mode === 'real-model',
      gate: gate === null ? { required: ['--real-model', '--provider', '--model', 'DSH_EVAL_ALLOW_REAL_MODEL=1'] } : { passed: true, provider: gate.config.provider, model: gate.config.model },
      estimate: real.REAL_CASE_ESTIMATE,
    },
    cases: allResults,
    limitations: [
      'Deterministic cases validate the harness, gates and invariants with a scripted fake model. They do not measure real-model extraction, generalization, latency or cost quality.',
      'The real-model batch is disabled by default, has not been run here, and requires explicit user approval of provider, model and cost; it uses an OpenAI-compatible endpoint the user provides.',
      'This harness is not a substitute for live DSH smoke (real /compact timing, tokenMeter, dual-process/home wiring) or the 30–50 case de-identified retrieval eval in docs/v3/EVALUATION.md.',
      'The fake model and fixtures are synthetic and temp-only; no live ~/.dsh data was read and no real memory content is included.',
      'The harness does not run npm test; test counts are scanned statically and documented in tests/README.md. The operator records the actual npm test count for the baseline commit.',
      'Real-model quality thresholds are not frozen from this run; record the first user-approved baseline before setting gates.',
      'Existing scripts/eval-v3.mjs remains the separate offline retrieval/eval-set metrics script; this harness focuses on v3 behavior gates and real-model protocol.',
    ],
  }

  const markdown = makeMarkdown(report)
  await mkdir(dirname(outPaths.jsonPath), { recursive: true })
  await mkdir(dirname(outPaths.mdPath), { recursive: true })
  await writeFile(outPaths.jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  await writeFile(outPaths.mdPath, markdown, 'utf8')

  console.log(markdown)
  console.log(`JSON report: ${outPaths.jsonPath}`)
  console.log(`Markdown summary: ${outPaths.mdPath}`)

  if (fail > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error('eval harness failed:', error instanceof Error ? error.stack ?? error.message : String(error))
  process.exit(1)
})
