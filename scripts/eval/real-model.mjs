/**
 * Opt-in real-model path for the B6 evaluation harness.
 *
 * HARD GATE (all required, no defaults):
 *   --real-model
 *   --provider <provider>         (explicitly chosen by the user)
 *   --model <model>               (explicitly chosen by the user)
 *   DSH_EVAL_ALLOW_REAL_MODEL=1   (user approval for provider/model/cost)
 *   DSH_EVAL_LLM_CHAT_COMPLETIONS_URL or DSH_EVAL_LLM_BASE_URL (+ optional key)
 *
 * Nothing here ever picks a provider/model/URL/key. The deterministic suite
 * runs with the scripted fake model even in real-model mode; only the single
 * small real batch below makes network calls. Never run it without explicit
 * user approval for the model, provider and cost.
 */

import { normalizeConfig } from '../../src/config.js'
import { validateStore } from '../../src/schema/invariants.js'
import { listPendingReviews } from '../../src/dream/queue.js'
import { composeInjectionFromStore } from '../../src/retrieval/inject.js'

import {
  createTempStore, compactionFixture, primaryDetail,
  seedStore,
} from './lib.mjs'

export const REAL_CASE_ESTIMATE = Object.freeze({
  callsMin: 2,
  callsMax: 6,
  composition: '1 capture-extract call (+ up to 2 truncation retries in the production capture path) + up to 3 dream calls (integrate, distill, generalize; stops early on pending/no input)',
  inputTokens: '~15k-40k (rough; depends on provider chat template, reasoning effort, prompt size)',
  outputTokens: '~4k-12k (rough; reasoning-heavy models can use more)',
  note: 'Estimates are planning figures only, not a quote. Cost must be computed from the user-approved provider pricing; no dollar amount is assumed here.',
})

export const REAL_CASES = [{
  id: 'real-model-batch',
  domain: 'real-model',
  intent: 'a-f',
  requires: 'real-model',
  title: 'User-approved real model batch: capture → balanced dream on a temp store (quality metrics + hard gates)',
  expected: 'Real capture extracts ≥1 verbatim-grounded primary; balanced dream applies ≥1 active L2; store validates; zero ungrounded primaries; zero model validations; zero unsupported active; usage/latency recorded',
  estimate: REAL_CASE_ESTIMATE,
}]

export function skippedRealCases(reason) {
  return REAL_CASES.map((item) => ({
    id: item.id,
    domain: item.domain,
    intent: item.intent,
    requires: item.requires,
    title: item.title,
    status: 'SKIP',
    expected: item.expected,
    actual: null,
    checks: [],
    evidence: { reason, estimate: item.estimate },
    durationMs: 0,
    modelCalls: 0,
  }))
}

function isLocalUrl(url) {
  try {
    const parsed = new URL(url)
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1'
  } catch {
    return false
  }
}

function transportOf(env) {
  const explicit = typeof env.DSH_EVAL_LLM_CHAT_COMPLETIONS_URL === 'string' ? env.DSH_EVAL_LLM_CHAT_COMPLETIONS_URL.trim() : ''
  const base = typeof env.DSH_EVAL_LLM_BASE_URL === 'string' ? env.DSH_EVAL_LLM_BASE_URL.trim() : ''
  const url = explicit.length > 0 ? explicit : (base.length > 0 ? `${base.replace(/\/+$/, '')}/chat/completions` : '')
  return {
    url,
    apiKey: typeof env.DSH_EVAL_LLM_API_KEY === 'string' ? env.DSH_EVAL_LLM_API_KEY : '',
  }
}

/**
 * Validate the full real-model gate without making any network call.
 * Returns { ok, errors, config? }.
 */
export function validateRealModelGate(args = {}, env = process.env) {
  const errors = []
  if (env.DSH_EVAL_ALLOW_REAL_MODEL !== '1') {
    errors.push('DSH_EVAL_ALLOW_REAL_MODEL=1 is required. Real-model evaluation needs explicit user approval for provider, model and cost; do not set it on the user\'s behalf.')
  }
  if (typeof args.provider !== 'string' || args.provider.trim().length === 0) {
    errors.push('--provider <provider> is required in --real-model mode; no provider is selected by default.')
  }
  if (typeof args.model !== 'string' || args.model.trim().length === 0) {
    errors.push('--model <model> is required in --real-model mode; no model is selected by default.')
  }
  const transport = transportOf(env)
  if (transport.url.length === 0) {
    errors.push('Real-model transport is not configured: set DSH_EVAL_LLM_CHAT_COMPLETIONS_URL (full URL) or DSH_EVAL_LLM_BASE_URL (OpenAI-compatible base; /chat/completions is appended). No default endpoint is used.')
  } else {
    try {
      const parsed = new URL(transport.url)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') errors.push(`Unsupported transport protocol: ${parsed.protocol}`)
    } catch {
      errors.push(`Invalid real-model transport URL: ${transport.url}`)
    }
  }
  if (transport.url.length > 0 && transport.apiKey.length === 0 && !isLocalUrl(transport.url)) {
    errors.push('DSH_EVAL_LLM_API_KEY is required for a non-local real-model endpoint.')
  }
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    errors: [],
    config: {
      provider: args.provider.trim(),
      model: args.model.trim(),
      reasoningEffort: typeof args.reasoningEffort === 'string' ? args.reasoningEffort.trim() : '',
      url: transport.url,
      apiKey: transport.apiKey,
      maxCalls: args.maxRealCalls,
      maxTotalTokens: args.maxRealTokens,
    },
  }
}

function contentToText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (typeof block === 'string') return block
      if (block !== null && typeof block === 'object' && typeof block.text === 'string') return block.text
      return ''
    }).join('')
  }
  if (content !== null && typeof content === 'object' && typeof content.text === 'string') return content.text
  return ''
}

/** OpenAI-compatible chat-completions client with a hard call/token budget. */
export function createRealClient(options = {}) {
  const {
    provider, model, url, apiKey, maxCalls = 6, maxTotalTokens = 120000,
    reasoningEffort = '', fetchImpl = globalThis.fetch, timeoutMs = 180000,
  } = options
  const calls = []
  let totalTokens = 0
  const client = {
    calls,
    async complete(req = {}) {
      if (calls.length >= maxCalls) {
        const error = new Error(`real-model call budget exhausted (max ${maxCalls} calls); stopping`)
        error.code = 'eval-call-budget-exceeded'
        throw error
      }
      if (totalTokens >= maxTotalTokens) {
        const error = new Error(`real-model token budget exhausted (${totalTokens}/${maxTotalTokens}); stopping`)
        error.code = 'eval-token-budget-exceeded'
        throw error
      }
      if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable in this Node runtime')
      const messages = []
      if (typeof req.system === 'string' && req.system.length > 0) messages.push({ role: 'system', content: req.system })
      for (const message of Array.isArray(req.messages) ? req.messages : []) {
        messages.push({ role: message?.role ?? 'user', content: contentToText(message?.content) })
      }
      const body = {
        model: req.model ?? model,
        messages,
        stream: false,
      }
      if (Number.isFinite(Number(req.maxTokens)) && Number(req.maxTokens) > 0) body.max_tokens = Math.floor(Number(req.maxTokens))
      const requestedEffort = typeof req.reasoningEffort === 'string' && req.reasoningEffort.length > 0
        ? req.reasoningEffort
        : reasoningEffort
      if (typeof requestedEffort === 'string' && requestedEffort.length > 0 && requestedEffort !== 'off') {
        body.reasoning_effort = requestedEffort
      }
      const started = Date.now()
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(typeof apiKey === 'string' && apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      })
      const elapsedMs = Date.now() - started
      const rawBody = await response.text()
      if (!response.ok) {
        const error = new Error(`real-model endpoint returned HTTP ${response.status}: ${rawBody.slice(0, 300)}`)
        error.code = 'eval-llm-http-error'
        throw error
      }
      let json
      try { json = JSON.parse(rawBody) } catch {
        const error = new Error('real-model endpoint returned non-JSON body')
        error.code = 'eval-llm-bad-json'
        throw error
      }
      const choice = json?.choices?.[0] ?? null
      const message = choice?.message ?? {}
      const text = contentToText(message.content) || (typeof message.reasoning_content === 'string' ? message.reasoning_content : '')
      const usage = {
        inputTokens: Number(json?.usage?.prompt_tokens) || 0,
        outputTokens: Number(json?.usage?.completion_tokens) || 0,
        cacheTokens: Number(json?.usage?.prompt_cache_hit_tokens ?? json?.usage?.prompt_tokens_details?.cached_tokens) || 0,
      }
      totalTokens += usage.inputTokens + usage.outputTokens
      const call = {
        stage: req.stage ?? null,
        provider,
        model: req.model ?? model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheTokens: usage.cacheTokens,
        elapsedMs,
        finishReason: choice?.finish_reason ?? null,
        textChars: text.length,
      }
      calls.push(call)
      return {
        text,
        usage,
        provider,
        model: req.model ?? model,
        finish: { kind: choice?.finish_reason === 'length' ? 'length' : 'stop' },
        stage: req.stage ?? null,
      }
    },
  }
  return {
    client,
    calls,
    totalTokens: () => totalTokens,
  }
}

function usageOf(calls) {
  return calls.reduce((sum, call) => ({
    inputTokens: sum.inputTokens + call.inputTokens,
    outputTokens: sum.outputTokens + call.outputTokens,
    cacheTokens: sum.cacheTokens + call.cacheTokens,
    elapsedMs: sum.elapsedMs + call.elapsedMs,
  }), { inputTokens: 0, outputTokens: 0, cacheTokens: 0, elapsedMs: 0 })
}

/**
 * Run the one small real-model batch on a temp store. Requires a gate-validated
 * config from validateRealModelGate(); never called without --real-model.
 */
export async function runRealBatch(gateConfig, ctx) {
  const started = Date.now()
  const { provider, model, reasoningEffort } = gateConfig
  const configOverrides = {
    memoryModelProvider: provider,
    memoryModel: model,
    memoryModelReasoningEffort: reasoningEffort || 'high',
    captureModelProvider: provider,
    captureModel: model,
    captureModelReasoningEffort: reasoningEffort || '',
    autoMode: 'balanced',
    autoDream: false,
  }
  const env = await createTempStore(configOverrides)
  try {
    const real = createRealClient({
      provider, model, url: gateConfig.url, apiKey: gateConfig.apiKey,
      maxCalls: gateConfig.maxCalls, maxTotalTokens: gateConfig.maxTotalTokens,
      reasoningEffort: reasoningEffort || '',
    })
    const CAPTURE_USER_TEXT = '记住：这个仓库统一使用 pnpm 管理依赖，发布前先运行迁移脚本，部署端口固定为 3080。'
    const fixture = compactionFixture({
      sessionId: 'eval-real-capture-1',
      compactionId: 'cmp_eval_real_1',
      summary: 'Summary: 用户明确了仓库的包管理器、发布前迁移步骤和部署端口。',
      shadowed: [
        { seq: 1, role: 'user', text: CAPTURE_USER_TEXT, source: { kind: 'user' } },
        { seq: 2, role: 'assistant', text: '好的，已记录这些约束。', source: { kind: 'model' } },
      ],
    })
    let captureResult = null
    let captureError = null
    try {
      captureResult = await captureCompaction({
        repo: env.repo, config: env.config, client: real.client, ...fixture, notes: [], now: Date.now(),
      })
    } catch (error) { captureError = error }

    // Deterministic seed material so downstream stages always have inputs, even
    // if the real capture produced nothing. One source family per detail.
    const seedDetails = [
      primaryDetail('The release checklist requires a rollback plan before deployment.', { sessionId: 'eval-real-seed-a', at: BASE }),
      primaryDetail('The staging environment uses port 3141 for smoke tests.', { sessionId: 'eval-real-seed-b', at: BASE }),
      primaryDetail('User prefers concise release notes that mention migration steps.', { sessionId: 'eval-real-seed-c', at: BASE }),
    ]
    await seedStore(env.repo, { details: seedDetails }, { now: BASE })

    const { runDreamCycle } = await import('../../src/dream/runner.js')
    let dreamRun = null
    let dreamError = null
    try {
      dreamRun = await runDreamCycle({
        repo: env.repo, config: env.config, client: real.client,
        stages: ['integrate', 'distill', 'generalize'], trigger: 'manual', now: () => Date.now(),
      })
    } catch (error) { dreamError = error }

    const current = await env.repo.readCurrent()
    const store = current.store
    const validation = validateStore(store, { config: env.config })
    const captureDetails = store.details.filter((detail) => detail.source?.compactionId === fixture.compaction.compactionId)
    const capturePrimaries = captureDetails.filter((detail) => detail.evidenceGrade === 'primary')
    const ungroundedPrimaries = capturePrimaries.filter((detail) => detail.grounding?.kind !== 'verbatim'
      || !(detail.content ?? '').length)
    const modelValidations = store.capabilities.flatMap((cap) => (cap.validations ?? []).filter((item) => item?.createdBy !== 'operator'))
    const activeKeys = store.keys.filter((key) => key.status === 'active')
    const activeExperiences = store.experiences.filter((item) => item.status === 'active')
    const activeCapabilities = store.capabilities.filter((item) => item.status === 'active')
    const pendingReviews = listPendingReviews(env.root)
    const injection = composeInjectionFromStore(store, { revision: current.revision, config: env.config, scopeCtx: {} })
    const calls = real.calls
    const usage = usageOf(calls)
    const stages = dreamRun?.stages?.map((stage) => ({ stage: stage.stage, status: stage.status, error: stage.error ?? null })) ?? []
    const checks = []
    const check = (name, actual, expected) => {
      const ok = JSON.stringify(actual) === JSON.stringify(expected)
      checks.push({ name, actual, expected, ok })
    }
    check('real.modelCalled', calls.length > 0, true)
    check('real.stageValid', validation.ok, true)
    check('real.capture.ungroundedPrimaryCount', ungroundedPrimaries.length, 0)
    check('real.modelValidations', modelValidations.length, 0)
    check('real.capture.primaryExtracted', capturePrimaries.length >= 1, true)
    check('real.dream.activeL2', activeKeys.length >= 1, true)
    const failedChecks = checks.filter((item) => !item.ok)
    const status = failedChecks.length === 0 ? 'PASS' : 'FAIL'
    const evidence = {
      capture: {
        status: captureResult?.status ?? null,
        error: captureError === null ? null : String(captureError?.message ?? captureError),
        detailCount: captureDetails.length,
        primaryCount: capturePrimaries.length,
        downgraded: captureResult?.downgradedCandidates ?? [],
      },
      dream: {
        status: dreamRun?.status ?? null,
        error: dreamError === null ? (dreamRun?.error ?? null) : String(dreamError?.message ?? dreamError),
        stages,
        appliedRevisions: dreamRun?.appliedRevisions ?? [],
        pendingCount: dreamRun?.pending?.length ?? pendingReviews.length,
      },
      counts: {
        details: store.details.length,
        activeKeys: activeKeys.length,
        activeExperiences: activeExperiences.length,
        activeCapabilities: activeCapabilities.length,
        pendingReviews: pendingReviews.length,
      },
      usage,
      calls,
      budgets: { maxCalls: gateConfig.maxCalls, maxTotalTokens: gateConfig.maxTotalTokens, totalTokensUsed: real.totalTokens() },
      injection: { usedBytes: injection.metrics.usedBytes, totalBytes: injection.metrics.totalBytes, tokens: injection.metrics.tokens },
      provider: { provider, model, reasoningEffort: reasoningEffort || null, baseUrl: gateConfig.url, apiKeyIncluded: gateConfig.apiKey.length > 0 },
    }
    return [{
      id: 'real-model-batch',
      domain: 'real-model',
      intent: 'a-f',
      requires: 'real-model',
      title: REAL_CASES[0].title,
      status,
      expected: REAL_CASES[0].expected,
      actual: {
        calls: calls.length, usage, stages, captureStatus: captureResult?.status ?? null,
        capturePrimaryCount: capturePrimaries.length, activeKeys: activeKeys.length,
        activeExperiences: activeExperiences.length, activeCapabilities: activeCapabilities.length,
        pendingReviews: pendingReviews.length, storeValid: validation.ok,
      },
      checks,
      evidence: { ...evidence, validationErrors: validation.errors ?? [], validationWarnings: (validation.warnings ?? []).map((w) => w.code) },
      durationMs: Date.now() - started,
      modelCalls: calls.length,
      estimate: REAL_CASE_ESTIMATE,
    }]
  } finally {
    await env.dispose()
  }
}
