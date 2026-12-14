#!/usr/bin/env node
/**
 * Offline evaluation harness for structured-memory v3 (plan §8.3).
 *
 * Deterministic, no network / no model calls:
 *   node scripts/eval-v3.mjs --root /path/to/memory/v3 --set eval-set.json [--k 5] [--json]
 *
 * Eval-set format (JSON array):
 *   { "id": "q1", "query": "端口 3080", "layers": ["key"], "expect": ["k_..."],
 *     "negative": ["k_..."], "scope": "default" }
 *
 * Metrics:
 *   - recall@k        |expected ∩ top-k| / |expected|
 *   - top1            whether the first hit is an expected object
 *   - staleLeakRate   fraction of cases whose top-k contains a negative object
 *   - mrr             mean reciprocal rank of the first expected hit
 *   - injectionBytes  metrics of the 12 KiB injection block for the current store
 *   - burden          autonomy burden from cycles/jobs/reviews (when --burden)
 *
 * The eval set is meant to be built from the real (de-identified) library, 30–50
 * questions, with explicit expected ids and negatives. This script only computes
 * the metrics; thresholds are frozen in docs/v3/EVALUATION.md after a baseline.
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { openRepository } from '../src/store/repository.js'
import { search } from '../src/retrieval/search.js'
import { composeInjectionFromStore, createPinRegistry } from '../src/retrieval/inject.js'
import { ensureConfig } from '../src/config.js'
import { startOfLocalDay } from '../src/util.js'

function parseArgs(argv) {
  const out = { root: null, set: null, k: 5, json: false, burden: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--root') out.root = argv[++i]
    else if (arg === '--set') out.set = argv[++i]
    else if (arg === '--k') out.k = Math.max(1, parseInt(argv[++i], 10) || 5)
    else if (arg === '--json') out.json = true
    else if (arg === '--burden') out.burden = true
    else if (arg === '--help' || arg === '-h') out.help = true
  }
  return out
}

function round(value, digits = 4) {
  if (!Number.isFinite(value)) return value
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

async function computeBurden(root, repo) {
  const coord = repo.coordination
  const current = await repo.readCurrent()
  const now = Date.now()
  const jobs = coord.listJobs({ limit: 500 }).filter((job) => job.kind === 'dream')
  const reviews = { pending: 0, accepted: 0, rejected: 0, stale: 0, partial: 0 }
  const ages = []
  try {
    const dirs = await readdir(join(root, 'dreams'), { withFileTypes: true })
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue
      try {
        const review = JSON.parse(await readFile(join(root, 'dreams', entry.name, 'review.json'), 'utf8'))
        const status = review.status ?? 'pending'
        if (status in reviews) reviews[status] += 1
        if (status === 'pending') {
          const created = Number(review.createdAt ?? 0)
          if (created > 0) ages.push(now - created)
        }
      } catch { /* not a review artifact */ }
    }
  } catch { /* no dreams dir */ }
  const applied = jobs.filter((job) => job.status === 'applied').length
  const awaiting = jobs.filter((job) => job.status === 'awaiting_review').length
  const failed = jobs.filter((job) => job.status === 'failed').length
  const cycles = coord.countCyclesSince(0)
  const cyclesToday = coord.countCyclesSince(startOfLocalDay(now))
  const usageToday = coord.usageSince(startOfLocalDay(now))
  const userActions = reviews.accepted + reviews.rejected + reviews.partial
  const newMemories = current.store.details.length + current.store.keys.length + current.store.experiences.length + current.store.capabilities.length
  return {
    revision: current.revision,
    counts: { details: current.store.details.length, keys: current.store.keys.length, experiences: current.store.experiences.length, capabilities: current.store.capabilities.length },
    cycles: { total: cycles, today: cyclesToday },
    jobs: { applied, awaitingReview: awaiting, failed, total: jobs.length },
    reviews,
    autoAppliedRatio: applied + awaiting > 0 ? round(applied / (applied + awaiting)) : null,
    userActions,
    userActionsPer100NewMemories: newMemories > 0 ? round((userActions / newMemories) * 100, 2) : 0,
    pendingQueueAgeMs: ages.length > 0 ? { max: Math.max(...ages), avg: Math.round(ages.reduce((a, b) => a + b, 0) / ages.length), count: ages.length } : { max: 0, avg: 0, count: 0 },
    usageToday,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.root || !args.set) {
    console.log('usage: node scripts/eval-v3.mjs --root <v3 root> --set <eval-set.json> [--k 5] [--json] [--burden]')
    process.exit(args.help ? 0 : 2)
  }
  const config = ensureConfig({})
  const repo = await openRepository({ root: args.root, config })
  try {
    const raw = JSON.parse(await readFile(args.set, 'utf8'))
    const cases = Array.isArray(raw) ? raw : Array.isArray(raw?.cases) ? raw.cases : null
    if (cases === null) throw new Error('eval set must be an array or {cases:[...]}')
    const current = await repo.readCurrent()
    const injections = {}
    const rows = []
    let recallSum = 0
    let top1Count = 0
    let mrrSum = 0
    let leakCases = 0
    let expectedTotal = 0
    for (const item of cases) {
      if (!item || typeof item.query !== 'string') continue
      const params = { query: item.query, limit: args.k, status: item.status ?? 'default' }
      if (Array.isArray(item.layers)) params.layers = item.layers
      if (item.scope !== undefined) params.scope = item.scope
      if (Array.isArray(item.tags)) params.tags = item.tags
      if (item.sessionId) params.sessionId = item.sessionId
      const result = await search(repo, params, item.scopeCtx ?? {})
      const ids = result.items.map((hit) => hit.id)
      const expect = Array.isArray(item.expect) ? item.expect : []
      const negative = Array.isArray(item.negative) ? item.negative : []
      const hits = ids.filter((id) => expect.includes(id))
      const recall = expect.length === 0 ? 1 : hits.length / expect.length
      const top1 = ids.length > 0 && expect.includes(ids[0])
      const rank = ids.findIndex((id) => expect.includes(id))
      const reciprocal = rank >= 0 ? 1 / (rank + 1) : 0
      const leaked = ids.some((id) => negative.includes(id))
      recallSum += recall
      if (top1) top1Count += 1
      mrrSum += reciprocal
      if (leaked) leakCases += 1
      expectedTotal += expect.length
      rows.push({ id: item.id ?? null, query: item.query, recallAtK: round(recall), top1, mrr: round(reciprocal), leaked, expected: expect, got: ids })
    }
    const total = rows.length || 1
    const summary = {
      cases: rows.length,
      k: args.k,
      recallAtK: round(recallSum / total),
      top1Accuracy: round(top1Count / total),
      mrr: round(mrrSum / total),
      staleLeakCaseRate: round(leakCases / total),
      expectedTotal,
      revision: current.revision,
      indexBuiltAt: new Date().toISOString(),
    }
    // Injection accounting for the current store (global scope).
    try {
      const composed = composeInjectionFromStore(current.store, { revision: current.revision, config, scopeCtx: {} })
      injections.total = composed.metrics.totalBytes
      injections.usedBytes = composed.metrics.usedBytes
      injections.tokens = composed.metrics.tokens
      injections.layers = composed.metrics.layers.map((layer) => ({ layer: layer.layer, shown: layer.shown, total: layer.total, bytes: layer.bytes }))
    } catch (error) {
      injections.error = error instanceof Error ? error.message : String(error)
    }
    const burden = args.burden ? await computeBurden(args.root, repo) : null
    const report = { ok: true, summary, injection: injections, burden, rows }
    if (args.json) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(`eval v3 · rev ${summary.revision} · cases ${summary.cases} · k ${summary.k}`)
      console.log(`  recall@k ${summary.recallAtK} · top1 ${summary.top1Accuracy} · mrr ${summary.mrr} · staleLeakCaseRate ${summary.staleLeakCaseRate}`)
      if (injections.usedBytes !== undefined) console.log(`  injection ${injections.usedBytes}/${injections.total} B · ~${injections.tokens?.estimate} tok`)
      for (const row of rows) {
        const mark = row.top1 && !row.leaked ? 'ok ' : 'WARN'
        console.log(`  ${mark} ${row.id ?? '-'} recall=${row.recallAtK} top1=${row.top1} leak=${row.leaked} · ${row.query}`)
      }
      if (burden !== null) console.log(`  burden: userActionsPer100NewMemories=${burden.userActionsPer100NewMemories} · autoAppliedRatio=${burden.autoAppliedRatio} · pending=${burden.reviews.pending}`)
    }
  } finally {
    repo.close()
  }
}

main().catch((error) => {
  console.error('eval failed:', error instanceof Error ? error.stack ?? error.message : String(error))
  process.exit(1)
})
