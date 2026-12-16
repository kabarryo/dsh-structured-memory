/**
 * DSH slash command handlers: `/remember`, `/forget`, `/memory`, `/dream` (§4.2).
 *
 * All commands work cleanly with zero LLM calls when no `memoryModel` is configured.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { requireModel } from '../config.js'
import { purgeMemory } from '../privacy/suppressions.js'
import { searchMemory } from '../store/fts.js'
import { listEpisodes } from '../store/episodes.js'
import { resolveProjectScope } from '../context/scope.js'
import { forgetCurated, rememberCurated } from './memory-tools.js'

function rawInputOf(invocation) {
  return String(invocation?.rawInput ?? invocation?.input ?? invocation?.args ?? '').trim()
}

function sessionContextOf(invocation) {
  const session = invocation?.session ?? invocation?.agent?.session ?? null
  const sessionId = session?.id ?? invocation?.sessionId ?? invocation?.agent?.id ?? ''
  const cwd = session?.header?.cwd ?? invocation?.cwd ?? ''
  const projectScope = cwd ? resolveProjectScope(cwd) : null
  return { sessionId, cwd, projectScope }
}

function parseRememberArgs(raw) {
  let scope = 'project'
  let pin = false
  const tokens = raw.split(/\s+/).filter(Boolean)
  const kept = []
  for (const t of tokens) {
    if (t === '--global') { scope = 'global'; continue }
    if (t === '--project') { scope = 'project'; continue }
    if (t === '--pin') { pin = true; continue }
    kept.push(t)
  }
  return { content: kept.join(' ').trim(), scope, pin }
}

function todayUsage(db) {
  const day = new Date().toISOString().slice(0, 10)
  const row = db.prepare(`
    SELECT COALESCE(SUM(input_tokens), 0) AS inp, COALESCE(SUM(output_tokens), 0) AS outp
    FROM usage_ledger WHERE day = ?
  `).get(day)
  return { day, inputTokens: row?.inp ?? 0, outputTokens: row?.outp ?? 0 }
}

function runDoctor(coordinator, config, health = {}) {
  const db = coordinator.db
  const checks = []
  let ok = true
  try {
    const integrity = db.prepare('PRAGMA integrity_check;').get()
    const pass = Object.values(integrity ?? {})[0] === 'ok'
    checks.push(`SQLite integrity: ${pass ? 'ok' : 'FAILED'}`)
    if (!pass) ok = false
  } catch (err) {
    ok = false
    checks.push(`SQLite integrity: ERROR (${err.message})`)
  }

  const secCount = db.prepare('SELECT COUNT(*) AS c FROM sections').get().c
  const ftsSecCount = db.prepare('SELECT COUNT(*) AS c FROM sections_fts').get().c
  const epCount = db.prepare('SELECT COUNT(*) AS c FROM episodes_idx WHERE hidden = 0').get().c
  const ftsEpCount = db.prepare('SELECT COUNT(*) AS c FROM episodes_fts').get().c
  checks.push(`Sections: ${secCount} (FTS5: ${ftsSecCount})`)
  checks.push(`Episodes: ${epCount} active (FTS5: ${ftsEpCount})`)
  if (secCount !== ftsSecCount || epCount !== ftsEpCount) {
    ok = false
    checks.push('WARNING: FTS5 row count mismatch detected')
  }

  const tracked = db.prepare('SELECT rel_path FROM tracked_files').all()
  const missing = tracked.filter((r) => !existsSync(join(coordinator.root, r.rel_path)))
  checks.push(`Tracked files: ${tracked.length} (${missing.length} missing on disk)`)
  if (missing.length > 0) ok = false

  const modelCheck = requireModel(config)
  checks.push(`Memory model: ${modelCheck.ok ? `${modelCheck.model.provider}/${modelCheck.model.model}` : 'not configured (blocked_no_model; baseline works normally)'}`)
  if (health.catchupUnavailable) checks.push('Capture catch-up: catchup-unavailable (sessionQuery/sessionPersistence absent)')
  return { ok, text: `Memory Doctor (${ok ? 'HEALTHY' : 'WARNINGS'}):\n${checks.map((c) => `- ${c}`).join('\n')}` }
}

/** Register `/remember`, `/forget`, `/memory`, `/dream` commands on `ctx.commands`. */
export function registerMemoryCommands({ ctx, coordinator, injector, config, runtime = {} }) {
  const commands = (typeof ctx?.get === 'function' ? ctx.get('commands') : undefined) ?? (typeof ctx?.inject === 'function' ? undefined : ctx?.commands)
  if (!commands || typeof commands.register !== 'function') {
    return () => {}
  }

  const disposers = []
  const reg = (def) => {
    const d = commands.register(def)
    if (typeof d === 'function') disposers.push(d)
  }

  // 1. /remember <content> [--global|--project] [--pin]
  reg({
    definitionId: 'dsh-structured-memory-remember',
    name: 'remember',
    description: '直接写入精选记忆 MEMORY.md（零模型调用；支持 --global / --project / --pin）',
    input: { hint: '<内容> [--global|--project] [--pin]' },
    handler: async (invocation) => {
      const { projectScope } = sessionContextOf(invocation)
      const { content, scope, pin } = parseRememberArgs(rawInputOf(invocation))
      if (!content) return { kind: 'error', text: '用法：/remember <内容> [--global|--project] [--pin]' }
      const res = await rememberCurated({
        coordinator, injector, content, scope, projectScope, pin, actor: 'command-remember',
      })
      if (!res.ok) return { kind: 'error', text: `未能写入记忆：${res.reason}` }
      return {
        kind: 'success',
        text: `已记住 [${res.id}] → ${res.path}（rev ${res.revision}${pin ? '，已置顶' : ''}）`,
      }
    },
  })

  // 2. /forget <keyword-or-id> [--all]
  reg({
    definitionId: 'dsh-structured-memory-forget',
    name: 'forget',
    description: '从精选记忆与会话笔记中遗忘指定条目并写入抑制表（可 /memory undo 撤销）',
    input: { hint: '<关键词或ID> [--all]' },
    handler: async (invocation) => {
      const { projectScope } = sessionContextOf(invocation)
      const raw = rawInputOf(invocation)
      const forceAll = /\s--all(?:\s|$)/.test(` ${raw}`)
      const target = raw.replace(/(?:^|\s)--all(?=\s|$)/g, ' ').trim()
      if (!target) return { kind: 'error', text: '用法：/forget <关键词或ID> [--all]' }

      const isId = /^(?:sec|mem|top|ep)_[A-Za-z0-9_]+$/.test(target)
      if (!isId && !forceAll) {
        const hits = searchMemory(coordinator.db, {
          query: target, scope: 'all', projectSlug: projectScope?.slug || '', limit: 10,
        })
        if (hits.length === 0) return { kind: 'error', text: `未找到与 "${target}" 匹配的记忆。` }
        if (hits.length > 1) {
          const list = hits.map((h) => `- [${h.id}] (${h.source}/${h.scope}) ${h.heading}`).join('\n')
          return {
            kind: 'success',
            text: `找到 ${hits.length} 条匹配，请用 \`/forget <ID>\` 精确删除，或加 \`--all\` 全部遗忘：\n${list}`,
          }
        }
        const res = await forgetCurated({
          coordinator, injector, targetId: hits[0].id, query: target,
          scope: 'all', projectSlug: projectScope?.slug || '', actor: 'command-forget',
        })
        return res.ok
          ? { kind: 'success', text: `已遗忘 [${hits[0].id}]（rev ${res.revision}，privacy_epoch ${res.privacyEpoch}）。` }
          : { kind: 'error', text: `遗忘失败：${res.reason}` }
      }

      const res = await forgetCurated({
        coordinator, injector,
        targetId: isId ? target : '',
        query: isId ? '' : target,
        scope: 'all',
        projectSlug: projectScope?.slug || '',
        actor: 'command-forget',
      })
      if (!res.ok) return { kind: 'error', text: `未找到可遗忘的条目（${res.reason}）。` }
      return {
        kind: 'success',
        text: `已遗忘 ${res.removed} 条记忆并更新抑制表（rev ${res.revision}，privacy_epoch ${res.privacyEpoch}）。`,
      }
    },
  })

  // 3. /memory <status|search|refresh|undo|purge|import-legacy|doctor>
  reg({
    definitionId: 'dsh-structured-memory-memory',
    name: 'memory',
    description: '记忆管理：status | search <词> | refresh | undo [rev] | purge <词> --confirm | import-legacy | doctor',
    input: { hint: 'status | search <词> | refresh | undo [rev] | purge <词> --confirm | doctor' },
    handler: async (invocation) => {
      const { sessionId, cwd, projectScope } = sessionContextOf(invocation)
      const raw = rawInputOf(invocation)
      const [subRaw = 'status', ...restParts] = raw.split(/\s+/).filter(Boolean)
      const sub = subRaw.toLowerCase()
      const rest = restParts.join(' ').trim()

      if (sub === 'status') {
        const st = injector.getStatus(projectScope?.slug || '')
        const secCount = coordinator.db.prepare('SELECT COUNT(*) AS c FROM sections').get().c
        const pendingEp = listEpisodes(coordinator.db, { unconsolidatedOnly: true, limit: 500 }).length
        const lastDream = coordinator.db.prepare('SELECT status, finished_at, summary FROM dream_runs ORDER BY started_at DESC LIMIT 1').get()
        const usage = todayUsage(coordinator.db)
        return {
          kind: 'success',
          text: [
            `Project: ${projectScope?.slug || '(global only)'}`,
            `Injection: ${st.activeBytes} B / ${st.limitBytes} B (project ${st.projectBytes} B, global ${st.globalBytes} B, recent ${st.recentBytes} B)`,
            `Curated sections: ${secCount} | Unconsolidated episodes: ${pendingEp} | Rev: ${st.revision} (epoch ${st.privacyEpoch})`,
            `Last Dream: ${lastDream ? `${lastDream.status} (${lastDream.finished_at || 'running'}) ${lastDream.summary}` : 'never'}`,
            `Today tokens (${usage.day}): in=${usage.inputTokens}, out=${usage.outputTokens}`,
          ].join('\n'),
        }
      }

      if (sub === 'search') {
        if (!rest) return { kind: 'error', text: '用法：/memory search <关键词>' }
        const hits = searchMemory(coordinator.db, {
          query: rest, scope: 'project', projectSlug: projectScope?.slug || '', limit: 10,
        })
        if (hits.length === 0) return { kind: 'success', text: `未找到与 "${rest}" 相关的记忆。` }
        return {
          kind: 'success',
          text: hits.map((h) => `- [${h.id}] (${h.source}/${h.scope}) ${h.heading} — ${h.snippet}`).join('\n'),
        }
      }

      if (sub === 'refresh') {
        const compiled = await injector.refreshSession(sessionId, cwd)
        return { kind: 'success', text: `已刷新当前会话记忆快照（rev ${compiled.revision}，${compiled.bytes} B）。` }
      }

      if (sub === 'undo') {
        const targetRev = rest ? Number(rest) : null
        if (rest && (!Number.isInteger(targetRev) || targetRev < 0)) {
          return { kind: 'error', text: '用法：/memory undo [版本号]' }
        }
        const res = await coordinator.undo(targetRev)
        if (!res.ok) return { kind: 'error', text: `回滚失败：${res.reason}` }
        await injector.syncEpochAndWarm(cwd)
        return { kind: 'success', text: `已回滚 ${res.revertedCount} 个变更，新版本号 rev ${res.revision}（影响 ${res.changedFiles.length} 个文件）。` }
      }

      if (sub === 'purge') {
        const confirmed = /(?:^|\s)--confirm(?:\s|$)/.test(rest)
        const target = rest.replace(/(?:^|\s)--confirm(?=\s|$)/g, ' ').trim()
        if (!target || !confirmed) {
          return { kind: 'error', text: '物理擦除不可逆，请确认后执行：/memory purge <文本或ID> --confirm' }
        }
        const isId = /^(?:sec|mem|top|ep)_[A-Za-z0-9_]+$/.test(target)
        const res = await purgeMemory(coordinator, {
          id: isId ? target : '',
          query: isId ? '' : target,
          confirm: true,
        })
        await injector.syncEpochAndWarm(cwd)
        return {
          kind: res.ok ? 'success' : 'error',
          text: `物理擦除完成：移除 ${res.removedCount} 处、清理 ${res.snapshotsTouched} 个快照、epoch=${res.privacyEpoch}、residue=${res.residue.length}。`,
        }
      }

      if (sub === 'promote') {
        const confirmed = /(?:^|\s)--confirm(?:\s|$)/.test(rest)
        const sugId = rest.replace(/(?:^|\s)--confirm(?=\s|$)/g, ' ').trim()
        if (!sugId) {
          const open = coordinator.db.prepare("SELECT id, title, target_kind FROM suggestions WHERE status = 'open' ORDER BY created_rev DESC LIMIT 10").all()
          if (open.length === 0) return { kind: 'success', text: '暂无待确认的规则/Skill 晋升建议。' }
          return {
            kind: 'success',
            text: `待确认晋升建议（用 \`/memory promote <ID>\` 预览，加 \`--confirm\` 写入）：\n${open.map((s) => `- [${s.id}] (${s.target_kind}) ${s.title}`).join('\n')}`,
          }
        }
        const dshHome = process.env.DSH_HOME || join(config.memoryDir, '..')
        const pOpts = { projectRoot: projectScope?.rootPath || '', dshHome, confirm: confirmed }
        if (!confirmed) {
          const prev = runtime.previewPromotion?.(sugId, pOpts)
          if (!prev?.ok) return { kind: 'error', text: `无法预览晋升建议：${prev?.reason || 'unavailable'}` }
          return {
            kind: 'success',
            text: `晋升预览（尚未写入）→ 目标路径：${prev.targetPath}\n${prev.diffPreview}\n确认写入请执行：/memory promote ${sugId} --confirm`,
          }
        }
        const res = runtime.applyPromotion?.(sugId, pOpts)
        if (!res?.ok) return { kind: 'error', text: `晋升写入失败：${res?.reason || 'unavailable'}` }
        return { kind: 'success', text: `已将建议 [${sugId}] 写入：${res.targetPath}` }
      }

      if (sub === 'import-legacy') {
        if (typeof runtime.importLegacy === 'function') {
          return runtime.importLegacy(rest, { projectScope })
        }
        return { kind: 'error', text: '旧版只读迁移器将在 M4 阶段上线（当前 v2/v3 目录 100% 保持原样）。' }
      }

      if (sub === 'doctor') {
        const doc = runDoctor(coordinator, config, runtime.health)
        return { kind: doc.ok ? 'success' : 'error', text: doc.text }
      }

      return { kind: 'error', text: `未知子命令：${sub}。可用：status | search | refresh | undo | purge | import-legacy | doctor` }
    },
  })

  // 4. /dream <status|now|history>
  reg({
    definitionId: 'dsh-structured-memory-dream',
    name: 'dream',
    description: '后台记忆整理：status | now [--project|--all] | history',
    input: { hint: 'status | now [--project|--all] | history' },
    handler: async (invocation) => {
      const { projectScope } = sessionContextOf(invocation)
      const raw = rawInputOf(invocation)
      const [subRaw = 'status', ...restParts] = raw.split(/\s+/).filter(Boolean)
      const sub = subRaw.toLowerCase()
      const rest = restParts.join(' ').trim()

      if (sub === 'status') {
        const modelCheck = requireModel(config)
        const pending = listEpisodes(coordinator.db, { unconsolidatedOnly: true, limit: 500 })
        const pendingCompactions = pending.filter((e) => e.source === 'compaction').length
        const usage = todayUsage(coordinator.db)
        return {
          kind: 'success',
          text: [
            `Auto Dream: ${config.autoDream ? 'enabled' : 'disabled'} | Model: ${modelCheck.ok ? `${modelCheck.model.provider}/${modelCheck.model.model}` : 'blocked_no_model'}`,
            `Pending: ${pending.length} episodes (${pendingCompactions} compactions) | Threshold: >=${config.minPendingEpisodes} ep or >=${config.minPendingCompactions} cmp`,
            `Budget (${usage.day}): in ${usage.inputTokens}/${config.budget.maxDailyInputTokens}, out ${usage.outputTokens}/${config.budget.maxDailyOutputTokens}`,
          ].join('\n'),
        }
      }

      if (sub === 'now') {
        const modelCheck = requireModel(config)
        if (!modelCheck.ok) {
          return { kind: 'error', text: '尚未配置记忆模型（blocked_no_model），请先在插件设置中选择 provider 与 model。' }
        }
        if (typeof runtime.runDreamNow === 'function') {
          return runtime.runDreamNow({ all: rest.includes('--all'), projectSlug: projectScope?.slug || '' })
        }
        return { kind: 'error', text: 'Auto Dream 整理引擎将在 M2 阶段接入。' }
      }

      if (sub === 'history') {
        const rows = coordinator.db.prepare(
          'SELECT rev, project_slug, status, summary, input_tokens, output_tokens, finished_at FROM dream_runs ORDER BY started_at DESC LIMIT 10',
        ).all()
        if (rows.length === 0) return { kind: 'success', text: '暂无 Dream 整理历史。' }
        return {
          kind: 'success',
          text: rows.map((r) => `- rev=${r.rev ?? '-'} [${r.status}] (${r.project_slug || 'global'}) in=${r.input_tokens}/out=${r.output_tokens} ${r.summary}`).join('\n'),
        }
      }

      return { kind: 'error', text: `未知子命令：${sub}。可用：status | now | history` }
    },
  })

  return () => { for (const d of disposers) { try { d() } catch { /* ignore */ } } }
}
