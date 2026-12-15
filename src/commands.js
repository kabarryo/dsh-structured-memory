/**
 * `/dream` and `/memory` chat command handlers.
 *
 * The handlers only talk to the plugin runtime (which owns the repository,
 * runner, lifecycle helpers). That keeps them testable with a fake runtime and
 * keeps every privileged write behind a user-initiated command.
 *
 * There is intentionally NO model-callable tool that triggers dreams: these
 * commands (and the page buttons, which use the same runtime methods) are the
 * only manual trigger surface.
 */

import { listPendingReviews, readDreamArtifacts, pendingOpAcceptability } from './dream/queue.js'
import { recallMemory, getMemory } from './retrieval/expand.js'
import { findRecord } from './schema/invariants.js'
import { recordCapabilityValidation } from './lifecycle.js'
import { setRecordPin } from './operator-actions.js'
import { startOfLocalDay } from './util.js'
import { resolve, join, isAbsolute } from 'node:path'
import {
  reviewMetaOf, reviewModelLabel, formatReviewUsage, loadReviewDiff,
  buildReviewDiff, formatReviewDiffValue, DIFF_FIELD_LABELS,
} from './review-view.js'

export const DREAM_STAGES = ['integrate', 'distill', 'generalize', 'maintain']

export function sessionIdOfAgent(agent) {
  if (agent === null || agent === undefined) return null
  if (typeof agent === 'string') return agent
  if (typeof agent.id === 'string' && agent.id.length > 0) return agent.id
  if (agent.session !== undefined && agent.session !== null) {
    if (typeof agent.session.id === 'string' && agent.session.id.length > 0) return agent.session.id
    if (typeof agent.session.sessionId === 'string' && agent.session.sessionId.length > 0) return agent.session.sessionId
    if (typeof agent.session.header?.id === 'string' && agent.session.header.id.length > 0) return agent.session.header.id
  }
  if (typeof agent.sessionId === 'string' && agent.sessionId.length > 0) return agent.sessionId
  return null
}

export function scopeContextOfAgent(agent) {
  const cwd = agent?.cwd ?? agent?.session?.header?.cwd ?? agent?.session?.cwd ?? null
  if (typeof cwd !== 'string' || cwd.length === 0) return {}
  return { workspace: cwd, project: { root: cwd } }
}

function fmtTime(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return '—'
  return new Date(Number(ms)).toLocaleString()
}

function argText(rawInput) {
  return String(rawInput ?? '').trim()
}

/** Compact scope label without leaking workspace/project paths into chat text. */
export function scopeSummaryOf(scopeCtx) {
  if (scopeCtx === null || scopeCtx === undefined || typeof scopeCtx !== 'object') {
    return { levels: ['global'], summary: 'global' }
  }
  const levels = ['global']
  if (typeof scopeCtx.workspace === 'string' && scopeCtx.workspace.length > 0) levels.push('workspace')
  const project = scopeCtx.project
  const hasProject = typeof project === 'string'
    ? project.length > 0
    : (project !== null && project !== undefined && typeof project === 'object' &&
      ((typeof project.root === 'string' && project.root.length > 0) || (typeof project.remote === 'string' && project.remote.length > 0)))
  if (hasProject) levels.push('project')
  return { levels, summary: levels.join(' + ') }
}

function injectionSnapshotLine(injection, revision) {
  if (injection !== null && injection !== undefined && injection.pinned === true) {
    const scope = injection.scope && injection.scope.summary
      ? injection.scope.summary
      : (Array.isArray(injection.scope && injection.scope.levels) ? injection.scope.levels.join(' + ') : null)
    return `注入快照：已 pin 会话 ${injection.sessionId ?? '?'} 的 rev ${injection.revision ?? '?'}${scope ? ` · scope ${scope}` : ''}`
  }
  return `注入快照：未 pin · 以当前修订 rev ${revision === null || revision === undefined ? '—' : revision} 为准（非会话 pin；当前显示为最近一次组装/实时预览）`
}

export function memoryStatusText({ repo, config, revision, counts, active, injection, model, now = Date.now() }) {
  const lines = [
    `结构化记忆 v3 · 修订 ${revision}`,
    `L1 详细情报 ${counts.details ?? 0} 条（默认不注入，按需 recall/get）`,
    `L2 关键信息 ${counts.keys ?? 0} 条（active ${active?.keys ?? '?'}）· L3 持续经验 ${counts.experiences ?? 0} 条（active ${active?.experiences ?? '?'}）· L4 泛化能力 ${counts.capabilities ?? 0} 条（active ${active?.capabilities ?? '?'}）`,
    `注入预算：总 ${config.budgets.totalBytes} B · 本次组装显示 ${injection !== null && injection !== undefined && injection.metrics !== null && injection.metrics !== undefined && Array.isArray(injection.metrics.layers) ? injection.metrics.layers.map((layer) => `${layer.chinese} ${layer.shown}/${layer.total}`).join(' · ') : '未组装'}`,
    injectionSnapshotLine(injection, revision),
    model === null || model === undefined
      ? '记忆模型：未选择 —— capture-extract / dream 不会运行；到 插件页 → 设置 里由你选择 provider/model（本插件不会借用当前会话模型）'
      : `记忆模型：${model.provider}/${model.model}${model.reasoningEffort ? ` · 档位 ${model.reasoningEffort}` : ''}`,
    `自动模式：${config.autoMode} · 空闲门槛 ${config.idleMinutes} 分钟 · 冷却 ${config.cooldownMinutes} 分钟 · 每日上限 ${config.maxCyclesPerDay} 个 cycle`,
    `时间：${fmtTime(now)}`,
  ]
  return lines.join('\n')
}

export function formatDreamResult(result) {
  if (result === null || typeof result !== 'object') return '梦境未返回结果。'
  if (result.status === 'busy') return '已有梦境作业在运行（dream.lock 被占用）；稍后重试。'
  if (result.status === 'blocked_no_model') return '未配置记忆模型：请到 插件页 → 设置 里由你选择 provider/model 后再试。不会借用当前会话模型。'
  if (result.status === 'paused_budget') return '已达到今日模型用量预算上限，本次未调用模型（paused_budget）。'
  const lines = [`梦境（${result.trigger ?? 'manual'}）：${result.status ?? (result.ok ? 'completed' : 'failed')}${result.cycleId ? ` · cycle ${result.cycleId}` : ''}`]
  for (const stage of result.stages ?? []) {
    const bits = [`${stage.stage}: ${stage.status}`]
    if (stage.dreamId) bits.push(`dream=${stage.dreamId}`)
    if (stage.revision !== undefined && stage.revision !== null) bits.push(`rev=${stage.revision}`)
    if (Array.isArray(stage.pendingOpIndexes) && stage.pendingOpIndexes.length > 0) bits.push(`待复核 ops=${stage.pendingOpIndexes.join(',')}`)
    if (stage.error) bits.push(`error=${typeof stage.error === 'string' ? stage.error : (stage.error.message ?? stage.error.code ?? 'error')}`)
    lines.push(`  - ${bits.join(' · ')}`)
  }
  if (Array.isArray(result.pending) && result.pending.length > 0) lines.push(`待复核梦境：${result.pending.join('、')}（用 /dream review <id> 查看，/dream apply <id> 接受）`)
  if (Array.isArray(result.appliedRevisions) && result.appliedRevisions.length > 0) lines.push(`已生成修订：${result.appliedRevisions.join(' → ')}`)
  const usage = result.usage ?? {}
  if ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) > 0) {
    lines.push(`模型用量：input ${usage.inputTokens ?? 0} · output ${usage.outputTokens ?? 0} tokens`)
  }
  if (result.error) lines.push(`错误：${typeof result.error === 'string' ? result.error : (result.error.message ?? result.error.code ?? JSON.stringify(result.error))}`)
  return lines.join('\n')
}

export function formatReviewArtifact(artifact, id = null, options = {}) {
  if (artifact === null || artifact === undefined) return `没有找到待复核的梦境 ${id ?? ''}。`
  const review = artifact.review ?? {}
  const patch = artifact.patch ?? {}
  const validation = artifact.validation ?? {}
  const ops = Array.isArray(patch.ops) ? patch.ops : []
  const verdicts = {}
  if (Array.isArray(validation.ops)) for (const entry of validation.ops) if (Number.isInteger(entry?.index)) verdicts[entry.index] = entry
  const revOps = {}
  if (Array.isArray(review.ops)) for (const entry of review.ops) if (Number.isInteger(entry?.index)) revOps[entry.index] = entry
  // Same acceptance computation as the bridge/UI (pendingOpAcceptability):
  // only pending ops can be acceptable; legacy artifacts without the field
  // treat every pending op as acceptable.
  const acceptability = pendingOpAcceptability(review)
  const pendingIndexes = acceptability.pendingOpIndexes
  const acceptableOpIndexes = acceptability.acceptableOpIndexes
  const acceptableSet = new Set(acceptableOpIndexes)
  const pendingSet = new Set(pendingIndexes)
  const pending = review.status === 'pending' || review.status === 'partial'
  // U2: usage/model live on artifact.job / artifact.validation — never on the
  // 5-field dream patch. Missing usage is rendered as "—", never as a fake 0.
  const meta = reviewMetaOf(artifact)
  const diff = options.diff !== undefined
    ? options.diff
    : buildReviewDiff(artifact, {
        baseStore: options.baseStore ?? null,
        originalStore: options.originalStore ?? null,
        baseSource: options.baseSource,
        originalSource: options.originalSource,
      })
  const diffOps = new Map((diff && Array.isArray(diff.ops) ? diff.ops : []).map((entry) => [entry.index, entry]))
  const lines = [
    `梦境 ${id ?? artifact.id ?? '?'} · 阶段 ${patch.stage ?? validation.stage ?? '?'} · 状态 ${review.status ?? 'pending'}`,
    `baseRevision：${review.baseRevision ?? patch.baseRevision ?? '?'} · 模型：${reviewModelLabel(meta)}${meta.reasoningEffort ? ` · 档位 ${meta.reasoningEffort}` : ''}`,
    `模型用量：${formatReviewUsage(meta.usage)}`,
    `理由：${patch.summary ?? '（无）'}`,
    `待复核 ops（${ops.length} 条）：`,
  ]
  if (pending) {
    lines.push(`可接受 ${acceptableOpIndexes.length} 项 · 不可接受 ${pendingIndexes.length - acceptableOpIndexes.length} 项（不可接受 = 用户确认也无法应用；只能拒绝/关闭）`)
  }
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    const verdict = verdicts[i]
    const revOp = revOps[i]
    const label = op.tmpId ?? op.id ?? op.target ?? ''
    const why = verdict && Array.isArray(verdict.reasons) && verdict.reasons.length > 0 ? ` · ${verdict.reasons.join(',')}` : ''
    const flags = []
    if (pending && pendingSet.has(i)) flags.push(acceptableSet.has(i) ? '可接受' : '不可接受（证据不足，不可激活）')
    // Match the UI: protected-target may be recorded on the validation verdict
    // and/or the review op copy; either one is enough to surface protection.
    if (verdict?.protectedTarget === true || revOp?.protectedTarget === true) flags.push('受保护记录')
    const flagText = flags.length > 0 ? ` · ${flags.join(' · ')}` : ''
    lines.push(`  [${i}] ${op.op} ${label}${why}${flagText}`)
    const detail = op.statement ?? op.principle ?? op.insight ?? op.to ?? ''
    if (detail) lines.push(`      ${String(detail).replace(/\s+/g, ' ').slice(0, 220)}`)
    const diffOp = diffOps.get(i) ?? null
    if (diffOp !== null && Array.isArray(diffOp.changes) && diffOp.changes.length > 0) {
      const sourceNote = diffOp.isCreate
        ? '（新建，旧值 ∅）'
        : (diffOp.beforeSource === 'current'
          ? '（旧值取自当前库；base 修订不可读）'
          : (diffOp.beforeSource === 'unavailable' ? '（旧值不可读）' : ''))
      lines.push(`      变更${sourceNote}：`)
      for (const change of diffOp.changes) {
        const fieldLabel = DIFF_FIELD_LABELS[change.field] ?? change.field
        const beforeText = change.beforeAvailable === false ? '旧值不可读' : formatReviewDiffValue(change.before)
        const afterText = formatReviewDiffValue(change.after)
        const proposedText = change.proposed !== undefined ? `（拟议值 ${formatReviewDiffValue(change.proposed)}）` : ''
        lines.push(`        ${fieldLabel}：${beforeText} → ${afterText}${proposedText}${change.note ? `（${change.note}）` : ''}`)
      }
    } else if (diffOp !== null && diffOp.note) {
      lines.push(`      ${diffOp.note}`)
    }
  }
  return lines.join('\n')
}

function formatRecallResult(result, { max = 12 } = {}) {
  if (result === null || typeof result !== 'object') return '检索失败。'
  if (result.items.length === 0) return `检索「${result.query}」无命中（revision ${result.revision}）。`
  const lines = [`检索「${result.query}」· revision ${result.revision} · 命中 ${result.total} 条${result.newerThanPin === true ? ' · 比本会话 pin 新' : ''}`]
  for (const item of result.items.slice(0, max)) {
    lines.push(`- [${item.layer}] ${item.id} · ${item.title}（${item.status}）${item.summary ? `\n  ${String(item.summary).replace(/\s+/g, ' ').slice(0, 200)}` : ''}`)
  }
  if (result.total > max) lines.push(`…还有 ${result.total - max} 条，用 get_memory({ id }) 展开证据。`)
  return lines.join('\n')
}

function formatGetResult(expanded) {
  if (!expanded?.found) return '没有找到该 ID 对应的记忆对象。'
  const obj = expanded.object
  const lines = [
    `[${expanded.layer}] ${obj.id} · revision ${expanded.revision} · ${obj.status}`,
    `标题：${obj.title}`,
    `范围：${JSON.stringify(obj.scope)} · trust ${obj.trust}`,
  ]
  if (obj.statement) lines.push(`命题：${obj.statement}`)
  if (obj.content) lines.push(`内容：${obj.content}`)
  if (obj.situation) lines.push(`情境：${obj.situation}\n洞见：${obj.insight}\n做法：${obj.action ?? ''}\n结果：${obj.outcome}\n边界：${obj.limits}`)
  if (obj.principle) lines.push(`原则：${obj.principle}\n触发：${obj.trigger}\n护栏：${JSON.stringify(obj.guardrails)}\n边界：${obj.limits}`)
  lines.push(`派生自：${(obj.derivedFrom ?? []).join(', ') || '（无）'}`)
  lines.push(`证据（根 L1，${expanded.evidence.rootDetailIds?.length ?? 0} 条）：${(expanded.evidence.primaryFamilies ?? []).join(', ') || '（无 primary）'}`)
  for (const detail of (expanded.evidence.details ?? []).slice(0, 8)) {
    lines.push(`  - ${detail.id} ${detail.evidenceGrade} · ${detail.title}${detail.quote ? ` · 原话「${detail.quote}」` : ''}`)
  }
  if (expanded.children.length > 0) lines.push(`派生它的对象：${expanded.children.map((child) => `${child.id}(${child.layer})`).join(', ')}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Operator entry helpers (B4-C2 backfill / E3 validation / pin-unpin)
// ---------------------------------------------------------------------------

const PIN_LAYER_LABEL = Object.freeze({ key: 'L2 关键信息', experience: 'L3 持续经验', capability: 'L4 泛化能力' })

/**
 * `/memory backfill-captures [--confirm] [--limit N] [--id <jobId|compactionId>]`
 * → `retryPendingCaptures` options. Dry-run is the default; `--confirm` is the
 * only way to write, and the command never adds it on the operator's behalf.
 */
export function parseBackfillCapturesArgs(tokens) {
  const options = { confirm: false, limit: null, ids: [] }
  const list = Array.isArray(tokens) ? tokens : []
  for (let index = 0; index < list.length; index += 1) {
    const token = String(list[index] ?? '')
    if (token === '--confirm' || token === 'confirm') { options.confirm = true; continue }
    if (token === '--id' || token.startsWith('--id=')) {
      const value = token.startsWith('--id=') ? token.slice('--id='.length) : String(list[++index] ?? '')
      const trimmed = value.trim()
      if (trimmed.length === 0) return { error: '--id 需要一个 jobId 或 compactionId。' }
      for (const id of trimmed.split(',').map((item) => item.trim()).filter((item) => item.length > 0)) options.ids.push(id)
      continue
    }
    if (token === '--limit' || token.startsWith('--limit=')) {
      const value = token.startsWith('--limit=') ? token.slice('--limit='.length) : String(list[++index] ?? '')
      const limit = Number(value)
      if (!Number.isInteger(limit) || limit <= 0) return { error: '--limit 需要正整数（本次最多回填多少个目标）。' }
      options.limit = limit
      continue
    }
    return { error: `未知参数「${token}」。用法：/memory backfill-captures [--confirm] [--limit N] [--id <jobId|compactionId>]` }
  }
  return options
}

function backfillTargetLine(target) {
  const bits = [
    `${target.jobId ?? '?'}`,
    target.sessionId ? `session=${target.sessionId}` : null,
    target.compactionId ? `compaction=${target.compactionId}` : null,
    target.mode ? `mode=${target.mode}` : null,
    `retryable=${target.retryable === true ? '是' : '否'}`,
    target.reason ? `reason=${target.reason}` : null,
    target.inputSource ? `inputSource=${target.inputSource}` : null,
    target.estimatedInputTokens !== undefined && target.estimatedInputTokens !== null ? `估算 inputTokens≈${target.estimatedInputTokens}` : null,
    target.attempts !== undefined && target.attempts !== null && target.maxAttempts ? `attempts=${target.attempts}/${target.maxAttempts}` : null,
    target.nextRunAt ? `nextRunAt=${fmtTime(target.nextRunAt)}` : null,
    target.error ? `error=${target.error}` : null,
  ].filter(Boolean)
  return `- ${bits.join(' · ')}`
}

/** Dry-run text: lists pending targets with retryability/reason/input source/estimate. */
export function formatBackfillPreview(result, options = {}) {
  const pending = Array.isArray(result?.pending) ? result.pending : (Array.isArray(result?.targets) ? result.targets : [])
  const total = Number(result?.total ?? pending.length) || 0
  const retryable = Number(result?.retryableCount ?? result?.wouldRetry ?? 0) || 0
  const estimated = Number(result?.estimatedInputTokens ?? result?.estimatedTokens ?? 0) || 0
  const remaining = Number(result?.remaining ?? 0) || 0
  const ids = Array.isArray(options?.ids) ? options.ids.filter((id) => typeof id === 'string' && id.length > 0) : []
  const filterNote = ids.length > 0 ? `（本次按 --id 过滤：${ids.join(', ')}）` : ''
  if (total === 0) {
    const extra = remaining > 0 ? `（仍有 ${remaining} 个 capture_pending 作业，但当前没有可回填目标：缺少原始输入或已达到最大重试次数）` : ''
    return `没有待回填的压缩捕获：capture_pending / checkpoint-only 压缩都已处理，无需回填。${extra}${filterNote}`
  }
  const lines = [`待回填压缩捕获：共 ${total} 个（可重试 ${retryable}）· 估算 input ≈ ${estimated} tokens · 当前待处理捕获作业 ${remaining} 个${filterNote}`]
  for (const target of pending.slice(0, 40)) lines.push(backfillTargetLine(target))
  if (pending.length > 40) lines.push(`…另有 ${pending.length - 40} 个目标未列出（可用 --limit 分批）。`)
  lines.push('未写入任何数据（dry-run）。确认回填请显式追加 --confirm；命令不会自动确认，回填会调用你选择的记忆模型重新抽取 primary L1。')
  return lines.join('\n')
}

/** Confirmed text: captured/detailsAppended/failed/remaining (+ per-target failures). */
export function formatBackfillConfirmed(result) {
  const captured = Number(result?.captured ?? 0) || 0
  const appended = Number(result?.detailsAppended ?? 0) || 0
  const failed = Number(result?.failed ?? 0) || 0
  const skipped = Number(result?.skipped ?? 0) || 0
  const duplicate = Number(result?.duplicate ?? 0) || 0
  const budgetPaused = Number(result?.budgetPaused ?? 0) || 0
  const remaining = Number(result?.remaining ?? 0) || 0
  const lines = [
    `回填完成：捕获 ${captured} · 追加 L1 ${appended} · 失败 ${failed} · 跳过 ${skipped} · 重复 ${duplicate} · 预算暂停 ${budgetPaused} · 剩余待处理 ${remaining}`,
  ]
  const budget = result?.budget ?? null
  if (budget !== null && typeof budget === 'object') {
    const bits = []
    if (budget.callsUsed !== undefined) bits.push(`调用 ${budget.callsUsed}/${budget.maxCalls ?? '—'}`)
    if (budget.estimatedTokensUsed !== undefined) bits.push(`估算 tokens ${budget.estimatedTokensUsed}/${budget.maxTokens ?? '—'}`)
    if (budget.exhausted === true) bits.push(`预算用尽（${budget.reason ?? 'budget'}）`)
    if (bits.length > 0) lines.push(`预算：${bits.join(' · ')}`)
  }
  const problems = Array.isArray(result?.results)
    ? result.results.filter((item) => item && (item.status === 'failed' || item.status === 'pending' || item.status === 'error'))
    : []
  if (problems.length > 0) {
    lines.push('未成功的条目：')
    for (const item of problems.slice(0, 20)) {
      const bits = [item.jobId ?? '?', item.status, item.reason ? `reason=${item.reason}` : null, item.error ? `error=${item.error}` : null].filter(Boolean)
      lines.push(`- ${bits.join(' · ')}`)
    }
    if (problems.length > 20) lines.push(`…另有 ${problems.length - 20} 条未列出。`)
  }
  if (captured > 0) lines.push('已追加 primary L1（或 checkpoint 兜底）：可用 /memory recall 或 get_memory 查看，下一轮梦境会消费这些新证据。')
  return lines.join('\n')
}

/** Operator-facing explanation for a rejected `recordCapabilityValidation` call. */
export function formatValidationFailure(result, { capabilityId, l3Id, outcome } = {}) {
  const code = result?.code ?? 'operator-validation-failed'
  const message = result?.message ? String(result.message) : ''
  const usage = '用法：/memory validate <capabilityId> <l3Id> <success|failure> [--note <text>]'
  switch (code) {
    case 'invalid-outcome':
      return `验证失败：结果必须是 success 或 failure（收到「${outcome ?? ''}」）。${usage}`
    case 'invalid-target':
      return `验证失败：需要能力 ID 与 L3 ID。${usage}`
    case 'not-found':
      return `验证失败：找不到目标${message ? `（${message}）` : ''}。能力必须存在，且 L3 必须出现在该能力的 derivedFrom 中。`
    case 'l3-not-derived':
      return `验证失败：L3 ${l3Id ?? '?'} 不在能力 ${capabilityId ?? '?'} 的 derivedFrom 中（操作员只能验证该能力自身的来源经验）。`
    case 'l3-not-active':
      return `验证失败：L3 ${l3Id ?? '?'} 不是 active。只有 active、且由 ≥2 个来源族 primary L1 支撑的 L3 才能作为验证来源。`
    case 'l3-not-rooted':
      return `验证失败：L3 ${l3Id ?? '?'} 的证据不足（需要 ≥2 个不同来源族的 live primary L1，且没有失效的下层记录）。`
    case 'validation-context-same':
      return '验证失败：这次的独立情境与源 L3 的插件派生情境相同（同一批 session 来源）。请在另一个会话/情境中完成验证后再记录。'
    case 'validation-context-overlap':
      return `验证失败：当前会话是源 L3 ${l3Id ?? '?'} 的来源 session 之一，不能算作独立情境。请在另一个与 L3 证据来源无关的宿主会话中重新运行 /memory validate。${usage}`
    case 'validation-context-reused':
      return `验证失败：当前会话已被该能力的另一条操作员验证使用；每条验证必须来自彼此独立的会话/情境。请换一个未使用过的独立会话。${usage}`
    default:
      return `验证失败（${code}）${message ? `：${message}` : ''}。`
  }
}

/**
 * Build the two command handlers. `runtime` must provide:
 * repo, config, now(), inspectStatus(), runCycle({trigger, stages}),
 * acceptProposal({dreamId, opIndexes}), rejectProposal({dreamId, reason}),
 * rollbackDream({dreamId}), refreshSession(sessionId), migrateV2(),
 * purge({objectId, text, confirm}), forget({objectId, mode, reason}),
 * feedback({objectId, result, note, sessionId}), doctor(),
 * recall({query, sessionId, scopeCtx}), get({id}), scopeContextOf(sessionId),
 * rememberDirect({content, scope, scopeCtx, sessionId}) for `/remember`,
 * backfillCaptures({confirm, limit, ids}) for
 * `/memory backfill-captures`. `/memory validate` calls
 * `lifecycle.recordCapabilityValidation(repo, …)` directly and
 * `/memory pin|unpin` calls `operator-actions.setRecordPin(repo, …)`; both are
 * operator-only entries with no model tool.
 */
export function createCommandHandlers(runtime) {
  const repoOf = () => runtime.repo

  async function dreamHandler(invocation) {
    const raw = argText(invocation?.rawInput)
    const [verb = 'status', ...rest] = raw.length === 0 ? ['status'] : raw.split(/\s+/)
    const verbLower = verb.toLowerCase()
    try {
      if (verbLower === 'status' || verbLower === '') {
        const status = await runtime.inspectStatus()
        const pending = await listPendingReviews(runtime.config.root)
        const lines = [await dreamStatusText(runtime, status)]
        if (pending.length > 0) lines.push(`待复核梦境（${pending.length}）：${pending.map((item) => item.id).join('、')}`)
        lines.push('用法：/dream now [integrate|distill|generalize|maintain] · /dream review <id> · /dream apply <id> [ops] · /dream reject <id> [reason] · /dream rollback <id>')
        return { kind: 'success', text: lines.join('\n') }
      }
      if (verbLower === 'now' || verbLower === 'run') {
        const stage = rest[0]?.toLowerCase()
        if (stage !== undefined && !DREAM_STAGES.includes(stage)) {
          return { kind: 'error', text: `未知阶段「${stage}」：可用 integrate | distill | generalize | maintain。` }
        }
        const result = await runtime.runCycle({ trigger: 'manual', stages: stage === undefined ? null : [stage] })
        return result.ok === false && result.status !== 'skipped'
          ? { kind: result.status === 'busy' ? 'error' : 'error', text: formatDreamResult(result) }
          : { kind: 'success', text: formatDreamResult(result) }
      }
      if (verbLower === 'review') {
        const id = rest[0]
        if (!id) return { kind: 'error', text: '用法：/dream review <id>' }
        const artifact = await readDreamArtifacts(runtime.config.root, id)
        if (artifact === null) return { kind: 'error', text: `没有找到梦境 ${id}。` }
        // U2: old values come from the generation at review.baseRevision
        // (falling back to the current store with a visible source label).
        let diff = null
        try {
          diff = await loadReviewDiff(artifact, runtime.repo ?? null)
        } catch { diff = null }
        return { kind: 'success', text: formatReviewArtifact(artifact, id, { diff: diff ?? undefined }) }
      }
      if (verbLower === 'apply' || verbLower === 'accept') {
        const id = rest[0]
        if (!id) return { kind: 'error', text: '用法：/dream apply <id> [opIndexes，如 0,1]' }
        let opIndexes = null
        if (rest[1] !== undefined) {
          const parsed = rest[1].split(',').map((item) => Number(item)).filter((n) => Number.isInteger(n) && n >= 0)
          if (parsed.length === 0) return { kind: 'error', text: 'opIndexes 需为逗号分隔的非负整数，如 0,1。' }
          opIndexes = parsed
        }
        const result = await runtime.acceptProposal({ dreamId: id, opIndexes })
        const firstError = Array.isArray(result.errors) ? result.errors[0] : result.errors
        const errorCode = firstError !== null && typeof firstError === 'object' ? firstError.code : null
        const errorText = firstError !== null && typeof firstError === 'object'
          ? (firstError.message || firstError.code)
          : (firstError === undefined || firstError === null ? '' : String(firstError))
        const header = errorCode === 'insufficient-evidence'
          ? `证据不足，不可激活：`
          : (errorCode === 'unacceptable-op-indexes' ? `所选 ops 不可接受：` : '')
        const text = result.ok === true
          ? `已接受梦境 ${id}${result.status === 'partial' ? '（部分 ops）' : ''}，生成修订 ${result.revision}。可运行 /dream now 继续下游阶段。`
          : `未能接受梦境 ${id}：${header}${result.status}${result.message ? ` · ${result.message}` : ''}${errorText ? ` · ${errorText}` : ''}`
        return { kind: result.ok === true ? 'success' : 'error', text }
      }
      if (verbLower === 'reject') {
        const id = rest[0]
        if (!id) return { kind: 'error', text: '用法：/dream reject <id> [reason]' }
        const reason = rest.slice(1).join(' ')
        const result = await runtime.rejectProposal({ dreamId: id, reason })
        return result.ok === true
          ? { kind: 'success', text: `已拒绝梦境 ${id}。` }
          : { kind: 'error', text: `未能拒绝梦境 ${id}：${result.status}` }
      }
      if (verbLower === 'rollback') {
        const id = rest[0]
        if (!id) return { kind: 'error', text: '用法：/dream rollback <dreamId>' }
        const result = await runtime.rollbackDream({ dreamId: id })
        return result.ok === true
          ? { kind: 'success', text: `已回滚梦境 ${id}：生成新修订 ${result.revision}（旧编号不复用，旧提案全部 stale）。` }
          : { kind: 'error', text: `未能回滚梦境 ${id}：${result.status ?? result.message ?? 'error'}` }
      }
      return { kind: 'error', text: `未知参数「${raw}」。可用：status | now [stage] | review <id> | apply <id> | reject <id> | rollback <id>。` }
    } catch (error) {
      return { kind: 'error', text: `梦境命令失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  async function memoryHandler(invocation) {
    const raw = argText(invocation?.rawInput)
    const [verb = 'status', ...rest] = raw.length === 0 ? ['status'] : raw.split(/\s+/)
    const verbLower = verb.toLowerCase()
    const sessionId = sessionIdOfAgent(invocation?.agent)
    const scopeCtx = runtime.scopeContextOf(invocation?.agent)
    try {
      if (verbLower === 'status' || verbLower === '') {
        const status = await runtime.inspectStatus()
        // U2 injection honesty: inspectStatus assembles the latest snapshot,
        // not necessarily the session's pinned snapshot. Read the cache-only
        // session snapshot (getSnapshot) and label which one is shown.
        let injection = status.injection ?? null
        if (injection !== null && typeof injection === 'object' && typeof sessionId === 'string' && sessionId.length > 0) {
          let snapshot = null
          try {
            if (typeof runtime.getSnapshot === 'function') snapshot = runtime.getSnapshot(sessionId)
          } catch { snapshot = null }
          if (snapshot !== null && snapshot !== undefined) {
            let scope = snapshot.scopeCtx ?? snapshot.scope ?? null
            if (scope === null && runtime.sessionContexts !== undefined && typeof runtime.sessionContexts.get === 'function') {
              scope = runtime.sessionContexts.get(sessionId) ?? null
            }
            injection = {
              ...injection,
              pinned: true,
              mode: 'session-snapshot',
              sessionId,
              revision: snapshot.revision,
              metrics: snapshot.metrics ?? null,
              text: typeof snapshot.text === 'string' ? snapshot.text : '',
              scope: scopeSummaryOf(scope ?? scopeCtx),
            }
          } else {
            injection = { ...injection, pinned: false, mode: 'latest-snapshot', sessionId }
          }
        } else if (injection !== null && typeof injection === 'object') {
          injection = { ...injection, pinned: false }
        }
        return { kind: 'success', text: memoryStatusText({ ...status, injection, config: runtime.config, now: runtime.now() }) }
      }
      if (verbLower === 'recall' || verbLower === 'search') {
        const query = rest.join(' ').trim()
        if (query.length === 0) return { kind: 'error', text: '用法：/memory recall <关键词>' }
        const result = await recallMemory(repoOf(), { query }, scopeCtx)
        return { kind: 'success', text: formatRecallResult(result) }
      }
      if (verbLower === 'get') {
        const id = rest[0]
        if (!id) return { kind: 'error', text: '用法：/memory get <id>' }
        const result = await getMemory(repoOf(), id)
        return { kind: 'success', text: formatGetResult(result) }
      }
      if (verbLower === 'refresh') {
        if (!sessionId) return { kind: 'error', text: '无法确定当前会话，不能 refresh 注入修订。' }
        // R1: pass the resolved scope through — /memory refresh re-pins to the
        // current revision AND recomputes the snapshot with the current scope.
        const result = await runtime.refreshSession(sessionId, scopeCtx)
        return { kind: 'success', text: `已把会话 ${sessionId} 的注入修订刷新到 ${result.revision}，并应用当前 scope（下次组装即用新快照）。` }
      }
      if (verbLower === 'feedback') {
        const id = rest[0]
        const result = rest[1]
        const note = rest.slice(2).join(' ')
        if (!id || !['useful', 'useless', 'expired', 'corrected'].includes(result)) {
          return { kind: 'error', text: '用法：/memory feedback <id> <useful|useless|expired|corrected> [说明]' }
        }
        const applied = await runtime.feedback({ objectId: id, result, note, sessionId })
        const cascadedCount = Array.isArray(applied.cascaded) ? applied.cascaded.length : 0
        return {
          kind: applied.ok === true ? 'success' : 'error',
          text: applied.ok === true
            ? `已记录用户反馈并生成修订 ${applied.revision}${cascadedCount > 0 ? `；连带把 ${cascadedCount} 条下游记录标记为 contested（不再注入/计入证据，可用 /memory get 查看）` : ''}。`
            : `反馈失败：${applied.message ?? applied.code ?? 'error'}`,
        }
      }
      if (verbLower === 'forget') {
        const id = rest[0]
        const requestedMode = typeof rest[1] === 'string' ? rest[1].toLowerCase() : ''
        const mode = requestedMode === '' || requestedMode === 'suppress' || requestedMode === 'tombstone' || requestedMode === 'forget'
          ? 'suppress'
          : (requestedMode === 'archive' ? 'archive' : null)
        if (!id) return { kind: 'error', text: '用法：/memory forget <id> [suppress|archive]（默认 suppress：遗忘并抑制重抽取）' }
        if (mode === null) return { kind: 'error', text: `未知模式「${rest[1]}」：可用 suppress（默认，遗忘+抑制）或 archive（显式保留，不写抑制、不物理删除）。` }
        const applied = await runtime.forget({ objectId: id, mode, reason: 'user /memory forget' })
        if (applied.ok !== true) return { kind: 'error', text: `未能遗忘：${applied.message ?? applied.code ?? 'error'}` }
        return {
          kind: 'success',
          text: mode === 'suppress'
            ? `已遗忘并抑制 ${id}（目标、派生对象与根证据已从默认检索/注入隐藏；后续捕获与梦境不会重新抽取；不物理删除）。`
            : `已归档 ${id}（显式保留模式：不写抑制，默认检索/注入仍隐藏；不物理删除，可 operator 审计）。`,
        }
      }
      if (verbLower === 'purge') {
        // Only the literal `--confirm` flag confirms; the word "confirm" may
        // be part of the purge text itself and must stay intact.
        const confirmed = rest.includes('--confirm')
        const text = rest.filter((token) => token !== '--confirm').join(' ')
        if (text.length === 0) return { kind: 'error', text: '用法：/memory purge <id 或文本> --confirm（隐私硬擦除，不可恢复；普通忘记请用 /memory forget）' }
        if (!confirmed) return { kind: 'error', text: '隐私硬擦除需要二次确认：请追加 --confirm。此操作会删除所有层、索引、梦境草稿与备份中的相关正文。' }
        // Resolve a known object id first; otherwise purge by text. Passing a
        // text value as `objectId` made every `/memory purge <text>` fail with
        // not-found (F10b).
        let knownId = null
        try {
          // Inspect the raw store so a tombstoned/archived (hidden) object can
          // still be hard-erased by id; getMemory hides forgotten records.
          const repo = repoOf()
          if (repo !== null && repo !== undefined && typeof repo.readCurrent === 'function') {
            const current = await repo.readCurrent()
            if (findRecord(current.store, text) !== null) knownId = text
          }
        } catch { /* fall through */ }
        try {
          if (knownId === null && typeof runtime.get === 'function') {
            const found = await runtime.get(text)
            if (found?.found === true) knownId = text
          }
        } catch { /* treat as text */ }
        const applied = knownId !== null
          ? await runtime.purge({ objectId: knownId, confirm: true })
          : await runtime.purge({ objectId: null, text, confirm: true })
        return { kind: applied.ok === true ? 'success' : 'error', text: applied.ok === true ? `已执行隐私硬擦除并生成修订 ${applied.revision}。注意：DSH 自己的会话日志不会被删除，如需清除请使用 DSH 的会话删除功能。` : `硬擦除失败：${applied.message ?? applied.code ?? 'error'}` }
      }
      if (verbLower === 'migrate') {
        const confirmed = rest.includes('--confirm') || rest.includes('confirm')
        if (!confirmed) {
          return { kind: 'error', text: 'v2 → v3 迁移会先备份 v2 数据并创建 v3 修订。请先退出所有其他 DSH 实例/停止 v2 写入者，然后运行 /memory migrate --confirm。' }
        }
        const result = await runtime.migrateV2()
        if (result.ok !== true) return { kind: 'error', text: `迁移失败（current 未切换）：${result.message ?? result.code ?? 'error'}` }
        return { kind: 'success', text: result.migrated === false ? 'v3 存储已存在，未重复迁移。' : `迁移完成：修订 ${result.revision} · 备份 ${result.backupDir ?? '—'} · ${JSON.stringify(result.counts ?? {})}` }
      }
      if (verbLower === 'export') {
        const result = await runtime.exportToTransfer()
        if (result?.ok === false) return { kind: 'error', text: `导出失败：${result.message ?? result.code ?? 'error'}` }
        return { kind: 'success', text: `已导出 format 2 bundle：${result.path ?? result.file}（revision ${result.revision ?? '?'}${result.counts ? ` · ${JSON.stringify(result.counts)}` : ''}）。导出包不含 current 指针/令牌账本；导入时 trust 会降级。` }
      }
      if (verbLower === 'import') {
        const target = rest.find((token) => !token.startsWith('--'))
        const confirmed = rest.includes('--confirm')
        const trustArg = rest.find((token) => token.startsWith('--trust='))
        const trust = trustArg ? trustArg.slice('--trust='.length) : 'untrusted'
        if (!target) return { kind: 'error', text: '用法：/memory import <file> [--confirm] [--trust=standard]（相对名从 memoryDir/transfer 读取，或给绝对路径）' }
        const file = isAbsolute(target) ? target : (target.includes('/') ? resolve(target) : join(runtime.config.memoryDir, 'transfer', target))
        const result = await runtime.importFromFile(file, { confirm: confirmed, trust })
        if (result?.ok !== true) return { kind: 'error', text: `导入${confirmed ? '' : '预览'}失败：${result?.message ?? result?.code ?? JSON.stringify(result?.errors ?? '')}` }
        if (!confirmed) return { kind: 'success', text: `导入预览（未写入；确认请加 --confirm）：${JSON.stringify(result.imported ?? result)}` }
        return { kind: 'success', text: `导入完成，生成修订 ${result.revision}；导入对象为候选、trust 已降级，不会自动成为 active L4。` }
      }
      if (verbLower === 'doctor') {
        const report = await runtime.doctor()
        return { kind: 'success', text: JSON.stringify(report, null, 2) }
      }
      if (verbLower === 'backfill-captures' || verbLower === 'backfill') {
        const parsed = parseBackfillCapturesArgs(rest)
        if (parsed.error) return { kind: 'error', text: parsed.error }
        const backfill = typeof runtime.backfillCaptures === 'function'
          ? runtime.backfillCaptures
          : (typeof runtime.retryPendingCaptures === 'function' ? runtime.retryPendingCaptures : null)
        if (backfill === null) {
          return { kind: 'error', text: '回填失败：当前运行时未提供 backfillCaptures 入口（backfill-unavailable）。' }
        }
        const options = { confirm: parsed.confirm === true }
        if (parsed.limit !== null) options.limit = parsed.limit
        if (parsed.ids.length > 0) options.ids = parsed.ids
        const result = await backfill.call(runtime, options)
        if (result === null || result === undefined || typeof result !== 'object') {
          return { kind: 'error', text: '回填失败：runtime.backfillCaptures 未返回结果。' }
        }
        if (result.ok !== true) {
          return { kind: 'error', text: `回填失败：${result.error ?? result.message ?? result.code ?? 'error'}` }
        }
        // Never treat a non-confirmed call as a write: the runtime defaults to
        // dry-run and the command only reports capture counts after confirm.
        if (options.confirm !== true || result.dryRun === true) {
          return { kind: 'success', text: formatBackfillPreview(result, options) }
        }
        return { kind: 'success', text: formatBackfillConfirmed(result) }
      }
      if (verbLower === 'validate') {
        const positional = []
        let note = ''
        for (let index = 0; index < rest.length; index += 1) {
          const token = rest[index]
          if (token === '--note' || token.startsWith('--note=')) {
            note = token.startsWith('--note=') ? token.slice('--note='.length) : rest.slice(index + 1).join(' ')
            break
          }
          if (token.startsWith('--')) return { kind: 'error', text: `未知参数「${token}」。用法：/memory validate <capabilityId> <l3Id> <success|failure> [--note <text>]` }
          positional.push(token)
        }
        if (positional.length < 3) {
          return { kind: 'error', text: '用法：/memory validate <capabilityId> <l3Id> <success|failure> [--note <text>]（操作员入口；模型没有这个工具）' }
        }
        const [capabilityId, l3Id] = positional
        const outcomeRaw = String(positional[2] ?? '').toLowerCase()
        if (outcomeRaw !== 'success' && outcomeRaw !== 'failure') {
          return { kind: 'error', text: `验证失败：结果必须是 success 或 failure（收到「${positional[2]}」）。用法：/memory validate <capabilityId> <l3Id> <success|failure> [--note <text>]` }
        }
        const result = await recordCapabilityValidation(repoOf(), {
          capabilityId,
          l3Id,
          outcome: outcomeRaw,
          note,
          sessionId: sessionId ?? null,
          now: typeof runtime.now === 'function' ? Number(runtime.now()) : Date.now(),
        })
        if (result?.ok !== true) {
          return { kind: 'error', text: formatValidationFailure(result, { capabilityId, l3Id, outcome: outcomeRaw }) }
        }
        const label = outcomeRaw === 'success' ? '成功' : '失败'
        const contextKey = result.validation?.contextKey ? String(result.validation.contextKey).slice(0, 12) : '—'
        const noteText = result.validation?.note ? ` · 备注：${result.validation.note}` : ''
        return {
          kind: 'success',
          text: `已记录操作员验证（${label}）：能力 ${result.capabilityId ?? capabilityId} · L3 ${result.l3Id ?? l3Id} · 验证后状态 ${result.status ?? '?'} · 修订 ${result.revision} · 证据 L1 ${result.evidenceDetailId ?? '—'} · 独立情境 ${contextKey}${noteText}。验证由操作员签名（模型梦境无法写入），并已生成新修订。`,
        }
      }
      if (verbLower === 'pin' || verbLower === 'unpin') {
        const wantPin = verbLower === 'pin'
        const id = rest[0]
        if (!id || rest.length > 1) {
          return { kind: 'error', text: `用法：/memory ${wantPin ? 'pin' : 'unpin'} <id>（只对 active 的 L2/L3/L4 记录有效；L1 不能 pin）` }
        }
        const result = await setRecordPin(repoOf(), {
          id,
          pin: wantPin,
          now: typeof runtime.now === 'function' ? Number(runtime.now()) : Date.now(),
          reason: `command:${wantPin ? 'pin' : 'unpin'}`,
        })
        if (result.ok !== true) {
          if (result.code === 'not-found') return { kind: 'error', text: `没有找到记录 ${id}。` }
          return { kind: 'error', text: `${wantPin ? 'pin' : 'unpin'} 失败：${result.message ?? result.code ?? 'error'}` }
        }
        const layerLabel = PIN_LAYER_LABEL[result.layer] ?? result.layer ?? '记录'
        if (result.changed === false) {
          return { kind: 'success', text: `${result.message ?? id}（修订 ${result.revision} 未变）。` }
        }
        return {
          kind: 'success',
          text: wantPin
            ? `已 pin ${id}（${layerLabel} · 状态 ${result.status ?? '?'} · 修订 ${result.revision}）。pin 会提升该记录在注入中的优先级并标记为受保护记录；模型梦境不能写 pin，撤销请用 /memory unpin ${id}。`
            : `已取消 pin ${id}（${layerLabel} · 修订 ${result.revision}）。`,
        }
      }
      return { kind: 'error', text: `未知参数「${raw}」。可用：status | recall <q> | get <id> | refresh | feedback … | forget … | purge … --confirm | migrate --confirm | export | import <file> [--confirm] | doctor | backfill-captures [--confirm] [--limit N] [--id <id>] | validate <capabilityId> <l3Id> <success|failure> [--note <text>] | pin <id> | unpin <id>。` }
    } catch (error) {
      return { kind: 'error', text: `记忆命令失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /**
   * `/remember <text> [--global|--workspace|--project]` — direct operator/user
   * write of one primary L1. No capture token is required: the user command is
   * the authorisation. `<private>` spans are removed by the shared writer.
   * Default scope: the current session's workspace when a cwd is known,
   * otherwise global; explicit flags override.
   */
  async function rememberHandler(invocation) {
    const raw = argText(invocation?.rawInput)
    const sessionId = sessionIdOfAgent(invocation?.agent)
    let scopeCtx = {}
    try {
      if (typeof runtime.scopeContextOf === 'function') scopeCtx = runtime.scopeContextOf(invocation?.agent) ?? {}
    } catch { scopeCtx = {} }
    try {
      let content = raw
      let scopeFlag = null
      const flagMatch = content.match(/(?:^|\s)--(global|workspace|project)\s*$/i)
      if (flagMatch !== null) {
        scopeFlag = flagMatch[1].toLowerCase()
        content = content.slice(0, flagMatch.index).trim()
      }
      if (content.length === 0) {
        return {
          kind: 'error',
          text: '用法：/remember <要记住的内容> [--global|--workspace|--project]。空内容不会写入；<private>…</private> 内容会在写入前移除。',
        }
      }
      if (typeof runtime.rememberDirect !== 'function') {
        return { kind: 'error', text: '记住失败：当前运行时未提供 remember 入口（remember-unavailable）。' }
      }
      let scope
      if (scopeFlag === 'global') scope = { level: 'global' }
      else if (scopeFlag === 'project') scope = { level: 'project' }
      else if (scopeFlag === 'workspace') scope = { level: 'workspace' }
      else if (typeof scopeCtx?.workspace === 'string' && scopeCtx.workspace.trim().length > 0) scope = { level: 'workspace' }
      else scope = { level: 'global' }
      const result = await runtime.rememberDirect({
        content,
        kind: 'observation',
        scope,
        scopeCtx,
        sessionId,
        reason: 'command:remember',
      })
      const storedScope = result?.record?.scope ?? {}
      const scopeText = storedScope.level === 'workspace'
        ? `workspace ${storedScope.path ?? ''}`.trim()
        : (storedScope.level === 'project'
          ? `project ${storedScope.path ?? storedScope.remote ?? ''}`.trim()
          : 'global')
      const removed = result?.redacted > 0 ? `；已移除 ${result.redacted} 处 <private> 内容` : ''
      return {
        kind: 'success',
        text: `已记住 ${result.id}（L1 primary · 修订 ${result.revision} · 范围 ${scopeText}${removed}）。用户命令直接写入，不需要模型 token；L1 默认不注入，可用 /memory recall 或 get_memory 展开。`,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { kind: 'error', text: `记住失败：${message}` }
    }
  }

  return { dream: dreamHandler, memory: memoryHandler, remember: rememberHandler }
}

async function dreamStatusText(runtime, status) {
  const config = runtime.config
  const model = runtime.modelInfo ? await runtime.modelInfo() : null
  const lines = [
    '梦境状态',
    model === null
      ? '记忆模型：未选择（到 插件页 → 设置 选择 provider/model；本插件不会自行挑选）'
      : `记忆模型：${model.provider}/${model.model}${model.reasoningEffort ? ` · 档位 ${model.reasoningEffort}` : ''}`,
    `自动模式：${config.autoMode} · 自动空闲调度 ${config.autoDream ? '开启' : '关闭'} · 空闲门槛 ${config.idleMinutes} 分钟 · 冷却 ${config.cooldownMinutes} 分钟 · 每日上限 ${config.maxCyclesPerDay}`,
    `当前修订：${status.revision} · 待处理新 L1：${status.unprocessedDetails ?? '?'} · 未处理 active L2：${status.unprocessedKeys ?? '?'} · 未处理 active L3：${status.unprocessedExperiences ?? '?'}`,
  ]
  if (status.lastCycle) {
    lines.push(`最近 cycle：${status.lastCycle.trigger} · ${fmtTime(status.lastCycle.startedAt)} · 结果 ${status.lastCycle.outcome ?? '—'} · 修订 ${status.lastCycle.revision ?? '—'}`)
  } else {
    lines.push('最近 cycle：无')
  }
  if (status.usageToday) lines.push(`今日模型用量：input ${status.usageToday.inputTokens} · output ${status.usageToday.outputTokens} tokens · ${status.usageToday.calls} 次调用`)
  if (status.lock?.held) lines.push(`dream.lock：${status.lock.owner?.holder ?? '占用中'} · 到期 ${fmtTime(status.lock.owner?.expiresAt)}`)
  else lines.push('dream.lock：空闲')
  if (status.dirtyV2?.dirty) lines.push('⚠ 检测到 v2 存储在切换后又被写入（v2-dirty-after-cutover）：自动 dream 已暂停，请 /memory doctor 查看并按需重新导入差异。')
  return lines.join('\n')
}

export { startOfLocalDay }
