/**
 * dsh-structured-memory client half (v2.5): the memory store editor shown as this plugin's
 * row configuration on the Plugins page.
 *
 * Written in the module-loader format the browser half expects, so the bundle
 * needs no build step: `window.__ModuleLoader__.load({ id, factory })` with
 * `require` for the shared client packages. The row config slot is keyed by
 * `<package name>#<row id from cordis.patch.yml>` (see ui-plugin-manager's
 * rowConfigKey), i.e. "dsh-structured-memory#dsh-structured-memory".
 *
 * All reads and writes go to the plugin's own loopback bridge
 * (/api/dsh-structured-memory-store); memory JSON stays the single source of truth.
 */
window.__ModuleLoader__.load({
  id: 'dsh-structured-memory',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const react = require('react')
    const h = react.createElement

    const BRIDGE = '/api/dsh-structured-memory-store'
    const CONSOLIDATE = '/api/dsh-structured-memory-consolidate'
    const TRANSFER = '/api/dsh-structured-memory-transfer'
    const SECTIONS = [
      ['identity', '身份'],
      ['work', '工作'],
      ['personal', '个人'],
      ['technical', '技术'],
      ['style', '风格'],
    ]
    const STYLE_ID = 'dsh-structured-memory-config-style'

    const CSS = [
      '.dshmem{font-family:-apple-system,"SF Pro Text","PingFang SC",system-ui,sans-serif;font-size:13px;line-height:1.55;display:flex;flex-direction:column;gap:10px;color:inherit}',
      '.dshmem-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dshmem-tabs{display:flex;gap:6px}',
      '.dshmem-tab{cursor:pointer;border:1px solid rgba(127,127,127,.28);background:transparent;color:inherit;font:inherit;padding:4px 12px;border-radius:999px}',
      '.dshmem-tab[data-on="1"]{background:rgba(127,127,127,.16);border-color:rgba(127,127,127,.5);font-weight:600}',
      '.dshmem-sec{border:1px solid rgba(127,127,127,.2);border-radius:10px;padding:8px 10px;margin-bottom:8px}',
      '.dshmem-sec>header{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px}',
      '.dshmem-sec h4{margin:0;font-size:12px;letter-spacing:.04em;opacity:.75;text-transform:uppercase}',
      '.dshmem-row{display:flex;gap:8px;align-items:flex-start;margin-bottom:6px}',
      '.dshmem-row textarea,.dshmem-field input,.dshmem-field textarea{width:100%;box-sizing:border-box;font:inherit;color:inherit;background:rgba(127,127,127,.06);border:1px solid rgba(127,127,127,.28);border-radius:8px;padding:6px 8px;resize:vertical}',
      '.dshmem-entry{border:1px solid rgba(127,127,127,.2);border-radius:10px;padding:8px 10px;margin-bottom:8px;display:flex;flex-direction:column;gap:6px}',
      '.dshmem-field{display:flex;gap:8px;align-items:baseline}',
      '.dshmem-field>label{flex:0 0 44px;opacity:.65}',
      '.dshmem-meta{opacity:.6}',
      '.dshmem-btn{cursor:pointer;font:inherit;color:inherit;background:transparent;border:1px solid rgba(127,127,127,.32);border-radius:8px;padding:3px 10px}',
      '.dshmem-btn:disabled{opacity:.45;cursor:default}',
      '.dshmem-btn.primary{background:rgba(127,127,127,.16);font-weight:600}',
      '.dshmem-del{color:#c0392b;border-color:rgba(192,57,43,.35)}',
      '.dshmem-err{color:#c0392b}',
      '.dshmem-ok{opacity:.7}',
      '.dshmem-empty{opacity:.55;padding:6px 0}',
      '.dshmem-tbl{width:100%;border-collapse:collapse;margin:6px 0}',
      '.dshmem-tbl th,.dshmem-tbl td{text-align:right;padding:3px 6px;border-bottom:1px solid rgba(127,127,127,.16);font-variant-numeric:tabular-nums}',
      '.dshmem-tbl th:first-child,.dshmem-tbl td:first-child{text-align:left}',
      '.dshmem-tbl th{font-weight:600;opacity:.62;font-size:11px;letter-spacing:.04em}',
      '.dshmem-num{width:120px;font:inherit;color:inherit;background:rgba(127,127,127,.06);border:1px solid rgba(127,127,127,.28);border-radius:8px;padding:4px 8px}',
      '.dshmem-warn{color:#b7791f}',
      '.dshmem-split{display:flex;gap:10px;align-items:flex-start;flex-wrap:wrap}',
      '.dshmem-list{flex:1 1 320px;min-width:260px;max-height:min(52vh,420px);overflow:auto;border:1px solid rgba(127,127,127,.2);border-radius:10px;padding:6px}',
      '.dshmem-detail{flex:1 1 380px;min-width:280px;max-height:min(60vh,520px);overflow:auto}',
      '.dshmem-row.sel{background:rgba(127,127,127,.14);border-radius:8px}',
      '.dshmem-row{border:1px solid transparent}',
      '.dshmem-hit{border:1px solid rgba(127,127,127,.55);background:rgba(127,127,127,.14)}',
    ].join('\n')

    function ensureStyle() {
      if (typeof document === 'undefined') return
      if (document.getElementById(STYLE_ID) !== null) return
      const el = document.createElement('style')
      el.id = STYLE_ID
      el.textContent = CSS
      document.head.appendChild(el)
    }

/** Rough export size estimate. Measured JSON/正文 ratio is about 1.33. */
const EXPORT_BYTES_PER_CONTENT = 1.33
const EXPORT_OVERHEAD_BYTES = 2048

function estimateExport(sessionRows, pickedIds, includeProfile, profilePoints) {
  const rows = Array.isArray(sessionRows) ? sessionRows : []
  const wanted = Array.isArray(pickedIds) && pickedIds.length > 0 ? new Set(pickedIds) : null
  const picked = wanted === null ? rows : rows.filter((row) => wanted.has(row.sessionId))
  const memories = picked.reduce((total, row) => total + (Number(row.count) || 0), 0)
  const content = picked.reduce((total, row) => total + (Number(row.bytes) || 0), 0)
  const profileBytes = includeProfile === true ? (Number(profilePoints) || 0) * 240 : 0
  return {
    sessions: picked.length,
    memories,
    contentBytes: content,
    estimateBytes: Math.round((content + profileBytes) * EXPORT_BYTES_PER_CONTENT + EXPORT_OVERHEAD_BYTES),
  }
}

/** Human lines for an import preview report. */
function describeImportPlan(plan) {
  if (plan === null || typeof plan !== 'object') return []
  const list = (value) => (Array.isArray(value) ? value : [])
  const sessions = list(plan.sessions)
  const byMode = (mode) => sessions.filter((row) => row.mode === mode).length
  const lines = [
    `画像：新增 ${list(plan.profileAdds).length} · 跳过 ${list(plan.profileSkips).length}`,
    `会话：新建 ${byMode('create')} · 合并 ${byMode('merge')} · 跳过 ${byMode('skip')} · 替换 ${byMode('replace')}`,
    `将补建索引条目 ${list(plan.entriesToBuild).length} 个`,
  ]
  const rejected = list(plan.rejectedEntries)
  if (rejected.length > 0) {
    lines.push(`拒绝的孤儿条目 ${rejected.length} 个（${rejected.map((entry) => entry.title || entry.id).join('、')}）`)
  }
  return lines
}

/** Client-side pre-check for a destination path (the server enforces the rule). */
function destHint(value) {
  const text = String(value ?? '').trim()
  if (text.length === 0) return ''
  if (!text.startsWith('/') && !text.startsWith('~')) return '路径需为绝对路径（以 / 或 ~ 开头）'
  if (!text.endsWith('.json')) return '文件名需以 .json 结尾'
  return '服务端还会校验：须位于家目录或 /tmp 内，且默认不覆盖已存在文件'
}

    async function api(method, body, query, base) {
      const init = { method }
      if (body !== undefined) {
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(body)
      }
      const res = await fetch((base || BRIDGE) + (query || ''), init)
      let data = null
      try {
        data = await res.json()
      } catch {
        data = null
      }
      if (data === null) throw new Error(`HTTP ${res.status}`)
      return data
    }

    function draftOf(view) {
      const sections = {}
      for (const [key] of SECTIONS) {
        sections[key] = Array.isArray(view.profile.sections[key]) ? view.profile.sections[key].slice() : []
      }
      return {
        sections,
        global: view.global.map((entry) => ({
          id: entry.id,
          sessionId: entry.sessionId,
          title: entry.title,
          keyPoints: entry.keyPoints,
          category: entry.category,
        })),
      }
    }

    function MemoryPage() {
      const [state, setState] = react.useState({ phase: 'loading' })
      const [draft, setDraft] = react.useState(null)
      const [removed, setRemoved] = react.useState([])
      const [tab, setTab] = react.useState('profile')
      const [injectCfg, setInjectCfg] = react.useState({ injectLimit: 20, maxInjectBytes: 8192 })
      const [injection, setInjection] = react.useState(null)
      const [previewing, setPreviewing] = react.useState(false)
      const [cfgStatus, setCfgStatus] = react.useState('')
      const [tidyDraft, setTidyDraft] = react.useState(null)
      const [tidyStatus, setTidyStatus] = react.useState('')
      const [tidyBusy, setTidyBusy] = react.useState(false)
      const [lastRun, setLastRun] = react.useState(null)
      const [providers, setProviders] = react.useState([])
      const [catalogModels, setCatalogModels] = react.useState([])
      const [modelCfg, setModelCfg] = react.useState({ provider: '', model: '', reasoningEffort: '' })
      const [modelStatus, setModelStatus] = react.useState('')
      const [savedCfg, setSavedCfg] = react.useState({ provider: '', model: '', reasoningEffort: '' })
      const [commandReady, setCommandReady] = react.useState(false)
      const [history, setHistory] = react.useState([])
      const [sessionList, setSessionList] = react.useState(null)
      const [sessionDetail, setSessionDetail] = react.useState(null)
      const [memoryRemovals, setMemoryRemovals] = react.useState([])
      const [sessionRemovals, setSessionRemovals] = react.useState([])
      const [sessionStatus, setSessionStatus] = react.useState('')
      const [sessionDraft, setSessionDraft] = react.useState(null)
      const [sessionDraftStatus, setSessionDraftStatus] = react.useState('')
      const [dreamBusy, setDreamBusy] = react.useState(false)
      const [rewriteDraft, setRewriteDraft] = react.useState(null)
      const [rewriteKeyPoint, setRewriteKeyPoint] = react.useState('')
      const [rewriteArm, setRewriteArm] = react.useState(false)
      const [transferFiles, setTransferFiles] = react.useState(null)
      const [snapshots, setSnapshots] = react.useState(null)
      const [transferNote, setTransferNote] = react.useState('')
      const [transferBusy, setTransferBusy] = react.useState(false)
      const [exportCfg, setExportCfg] = react.useState({ scope: 'all', picked: [], profile: true, query: '', destMode: 'transfer', dest: '', overwrite: false, reveal: true })
      const [exportResult, setExportResult] = react.useState(null)
      const [importPick, setImportPick] = react.useState({ mode: 'transfer', file: '', path: '' })
      const [importCfg, setImportCfg] = react.useState({ onExisting: 'merge', remapSessions: false, replaceProfile: false })
      const [importPlan, setImportPlan] = react.useState(null)
      const [importArm, setImportArm] = react.useState(false)
      const [importResult, setImportResult] = react.useState(null)

      const [audit, setAudit] = react.useState(null)
      const [auditBusy, setAuditBusy] = react.useState(false)
      const [auditNote, setAuditNote] = react.useState('')
      const [status, setStatus] = react.useState('')
      const [busy, setBusy] = react.useState(false)

      const load = react.useCallback(async () => {
        try {
          const view = await api('GET')
          if (view.ok !== true) throw new Error(view.message || 'unavailable')
          setState({ phase: 'ready', view })
          setDraft(draftOf(view))
          setRemoved([])
          setStatus('')
          setInjectCfg({ injectLimit: view.limits.injectLimit, maxInjectBytes: view.limits.maxInjectBytes })
          setInjection(view.injection)
          setCfgStatus('')
        } catch (error) {
          setState({ phase: 'error', error: String((error && error.message) || error) })
        }
      }, [])

      react.useEffect(() => {
        ensureStyle()
        void load()
        api('GET', undefined, undefined, CONSOLIDATE)
          .then((status) => {
            if (status === null || status.ok !== true) return
            setLastRun(status.lastRun ?? null)
            setCommandReady(status.commandRegistered === true)
            setHistory(Array.isArray(status.history) ? status.history : [])
            setProviders(status.providers ?? [])
            const current = {
              provider: status.configured?.provider ?? '',
              model: status.configured?.model ?? '',
              reasoningEffort: status.configured?.reasoningEffort ?? '',
            }
            setModelCfg(current)
            setSavedCfg(current)
            if (current.provider.length > 0) void loadCatalog(current.provider, current.model)
          })
          .catch(() => {})
      }, [load])

      const patchSection = (key, points) =>
        setDraft((current) => ({ ...current, sections: { ...current.sections, [key]: points } }))

      const patchEntry = (id, field, value) =>
        setDraft((current) => ({
          ...current,
          global: current.global.map((entry) => (entry.id === id ? { ...entry, [field]: value } : entry)),
        }))

      const removeEntry = (id) => {
        setDraft((current) => ({ ...current, global: current.global.filter((entry) => entry.id !== id) }))
        setRemoved((current) => (current.includes(id) ? current : [...current, id]))
      }

      function buildOps() {
        const view = state.view
        const ops = []
        for (const [key] of SECTIONS) {
          const before = view.profile.sections[key] || []
          const after = draft.sections[key] || []
          if (JSON.stringify(before) !== JSON.stringify(after)) {
            ops.push({ op: 'profile.replace', section: key, points: after })
          }
        }
        for (const entry of draft.global) {
          const before = view.global.find((candidate) => candidate.id === entry.id)
          if (before === undefined) continue
          if (before.title !== entry.title || before.keyPoints !== entry.keyPoints || before.category !== entry.category) {
            ops.push({
              op: 'global.update',
              id: entry.id,
              title: entry.title,
              keyPoints: entry.keyPoints,
              category: entry.category,
            })
          }
        }
        for (const id of removed) ops.push({ op: 'global.remove', id })
        for (const row of memoryRemovals) ops.push({ op: 'memory.remove', sessionId: row.sessionId, memoryId: row.memoryId })
        for (const sessionId of sessionRemovals) ops.push({ op: 'session.remove', sessionId })
        return ops
      }

      const metrics = injection !== null ? injection : (state.view === undefined ? null : state.view.injection)

      async function previewConfig() {
        setPreviewing(true)
        setCfgStatus('预览中…')
        try {
          const query = `?limit=${encodeURIComponent(injectCfg.injectLimit)}&bytes=${encodeURIComponent(injectCfg.maxInjectBytes)}`
          const view = await api('GET', undefined, query)
          if (view.ok !== true) {
            setCfgStatus(`预览失败：${view.message || view.code}`)
            return
          }
          setInjection(view.injection)
          setCfgStatus('预览（未保存）')
        } catch (error) {
          setCfgStatus(`预览失败：${String((error && error.message) || error)}`)
        } finally {
          setPreviewing(false)
        }
      }

      async function saveConfig() {
        const view = state.view
        const ops = []
        if (injectCfg.injectLimit !== view.limits.injectLimit) {
          ops.push({ op: 'config.set', field: 'injectLimit', value: Number(injectCfg.injectLimit) })
        }
        if (injectCfg.maxInjectBytes !== view.limits.maxInjectBytes) {
          ops.push({ op: 'config.set', field: 'maxInjectBytes', value: Number(injectCfg.maxInjectBytes) })
        }
        if (ops.length === 0) {
          setCfgStatus('配置无改动')
          return
        }
        setPreviewing(true)
        setCfgStatus('写入 profile patch…')
        try {
          const next = await api('POST', { ops })
          if (next.ok !== true) {
            setCfgStatus(`已拒绝：${next.message || next.code}`)
            return
          }
          setState({ phase: 'ready', view: next })
          setDraft(draftOf(next))
          setRemoved([])
          setInjectCfg({ injectLimit: next.limits.injectLimit, maxInjectBytes: next.limits.maxInjectBytes })
          setInjection(next.injection)
          setCfgStatus('已写入 profile patch（即时生效）')
        } catch (error) {
          setCfgStatus(`写入失败：${String((error && error.message) || error)}`)
        } finally {
          setPreviewing(false)
        }
      }

      async function loadCatalog(provider, keepModel) {
        if (typeof provider !== 'string' || provider.length === 0) {
          setCatalogModels([])
          return
        }
        setModelStatus('正在读取该路由的模型目录…')
        try {
          const catalog = await api('GET', undefined, `?catalog=${encodeURIComponent(provider)}`, CONSOLIDATE)
          if (catalog.ok !== true) {
            setCatalogModels([])
            setModelStatus(`目录读取失败：${catalog.message || catalog.code}`)
            return
          }
          setCatalogModels(catalog.models ?? [])
          setModelStatus(`该路由共 ${(catalog.models ?? []).length} 个模型`)
          if (typeof keepModel === 'string' && keepModel.length > 0) {
            const hit = (catalog.models ?? []).find((entry) => entry.id === keepModel)
            if (hit !== undefined) setModelCfg((current) => ({ ...current, reasoningEffort: hit.efforts.some((e) => e.id === current.reasoningEffort) ? current.reasoningEffort : '' }))
          }
        } catch (error) {
          setModelStatus(`目录读取失败：${String((error && error.message) || error)}`)
        }
      }

      async function saveModel() {
        setTidyBusy(true)
        setModelStatus('正在写入 profile patch…')
        try {
          const ops = []
          if (modelCfg.provider !== savedCfg.provider) ops.push({ op: 'config.set', field: 'consolidationProvider', value: modelCfg.provider })
          if (modelCfg.model !== savedCfg.model) ops.push({ op: 'config.set', field: 'consolidationModel', value: modelCfg.model })
          if (modelCfg.reasoningEffort !== savedCfg.reasoningEffort) ops.push({ op: 'config.set', field: 'consolidationReasoningEffort', value: modelCfg.reasoningEffort })
          if (ops.length === 0) {
            setModelStatus('模型选择无改动')
            return
          }
          const next = await api('POST', { ops })
          if (next.ok !== true) {
            setModelStatus(`写入被拒：${next.message || next.code}`)
            return
          }
          setState({ phase: 'ready', view: next })
          setDraft(draftOf(next))
          const applied = { provider: modelCfg.provider, model: modelCfg.model, reasoningEffort: modelCfg.reasoningEffort }
          setSavedCfg(applied)
          setModelStatus('已保存（后续整理都用这个模型）')
        } catch (error) {
          setModelStatus(`写入失败：${String((error && error.message) || error)}`)
        } finally {
          setTidyBusy(false)
        }
      }

      async function loadSessions() {
        setSessionStatus('读取会话列表…')
        try {
          const result = await api('GET', undefined, '?sessions=1')
          if (result.ok !== true) {
            setSessionStatus(`读取失败：${result.message || result.code}`)
            return
          }
          setSessionList(result.sessions ?? [])
          setSessionStatus(`共 ${(result.sessions ?? []).length} 个会话记忆文件`)
        } catch (error) {
          setSessionStatus(`读取失败：${String((error && error.message) || error)}`)
        }
      }

      async function loadSession(sessionId) {
        setSessionStatus(`读取 ${sessionId} …`)
        try {
          const result = await api('GET', undefined, `?session=${encodeURIComponent(sessionId)}`)
          if (result.ok !== true) {
            setSessionDetail(null)
            setSessionStatus(`读取失败：${result.message || result.code}`)
            return
          }
          setSessionDetail(result)
          setSessionStatus(`${result.memories.length} 条记忆`)
        } catch (error) {
          setSessionStatus(`读取失败：${String((error && error.message) || error)}`)
        }
      }

      function queueMemoryRemoval(sessionId, memoryId) {
        setMemoryRemovals((current) => (current.some((row) => row.memoryId === memoryId) ? current : [...current, { sessionId, memoryId }]))
      }

      function queueSessionRemoval(sessionId) {
        setSessionRemovals((current) => (current.includes(sessionId) ? current : [...current, sessionId]))
      }

      async function makeSessionDraft(sessionId) {
        setDreamBusy(true)
        setSessionDraftStatus('正在调用模型整理该会话…')
        try {
          const result = await api('POST', { scope: 'session', sessionId }, undefined, CONSOLIDATE)
          if (result.ok !== true) {
            setSessionDraft(null)
            setSessionDraftStatus(`未生成：${result.message || result.code}`)
            return
          }
          setSessionDraft(result)
          setSessionDraftStatus(`已生成建议（output ${result.usage?.outputTokens ?? '?'} tokens · ${(result.elapsedMs / 1000).toFixed(1)}s）`)
        } catch (error) {
          setSessionDraftStatus(`调用失败：${String((error && error.message) || error)}`)
        } finally {
          setDreamBusy(false)
        }
      }

      async function applySessionDraft() {
        if (sessionDraft === null) return
        setDreamBusy(true)
        setSessionDraftStatus('正在应用…')
        try {
          const next = await api('POST', undefined, `?apply=${encodeURIComponent(sessionDraft.token)}`, CONSOLIDATE)
          if (next.ok !== true) {
            setSessionDraftStatus(`未应用：${next.message || next.code}`)
            return
          }
          setSessionDraftStatus(`已应用；原文件快照于 ${next.snapshot}`)
          setSessionDraft(null)
          void loadSessions()
          if (sessionDetail !== null) void loadSession(sessionDetail.sessionId)
        } catch (error) {
          setSessionDraftStatus(`应用失败：${String((error && error.message) || error)}`)
        } finally {
          setDreamBusy(false)
        }
      }

      async function discardSessionDraft() {
        if (sessionDraft === null) return
        try {
          await api('POST', undefined, `?discard=${encodeURIComponent(sessionDraft.token)}`, CONSOLIDATE)
        } catch {
          /* discarding is best effort */
        }
        setSessionDraft(null)
        setSessionDraftStatus('已丢弃建议')
      }

      async function runAudit() {
        setAuditBusy(true)
        setAuditNote('正在校验…')
        try {
          const result = await api('GET', undefined, '?doctor=1')
          setAudit(result)
          const multi = result.multiMemorySessions?.length ?? 0
          const attrs = result.attributeMismatches?.length ?? 0
          const problems = (result.missingEntries?.length ?? 0) + (result.orphanEntries?.length ?? 0) + (result.emptySessions?.length ?? 0) + (result.duplicateEntries?.length ?? 0) + multi + attrs
          setAuditNote(problems === 0
            ? `一致：${result.counts.sessions} 个会话 ↔ ${result.counts.entries} 条索引，且每会话恰好 1 条记忆`
            : `发现 ${problems} 处不一致：缺条目 ${result.missingEntries.length}、孤儿条目 ${result.orphanEntries.length}、空会话 ${result.emptySessions.length}、重复条目 ${result.duplicateEntries.length}、多记忆会话 ${multi}、标题/分类分歧 ${attrs}`)
        } catch (error) {
          setAuditNote(`校验失败：${String((error && error.message) || error)}`)
        } finally {
          setAuditBusy(false)
        }
      }

      async function repairLinks() {
        setAuditBusy(true)
        try {
          const result = await api('POST', { ops: [{ op: 'doctor.repair' }] })
          if (result.ok !== true) {
            setAuditNote(`修复被拒：${result.message || result.code}`)
            return
          }
          setState({ phase: 'ready', view: result })
          setDraft(draftOf(result))
          setAuditNote((result.actions ?? []).length === 0 ? '无需修复' : `已修复 ${result.actions.length} 处：${result.actions.join('；')}`)
          void runAudit()
        } catch (error) {
          setAuditNote(`修复失败：${String((error && error.message) || error)}`)
        } finally {
          setAuditBusy(false)
        }
      }

      async function loadTransfer() {
        setTransferBusy(true)
        setTransferNote('读取交换目录…')
        try {
          const [files, snaps] = await Promise.all([
            api('GET', undefined, '?list=1', TRANSFER),
            api('GET', undefined, '?snapshots=1', TRANSFER),
          ])
          const rows = files.ok === true ? (files.files ?? []) : []
          const snapRows = snaps.ok === true ? (snaps.snapshots ?? []) : []
          setTransferFiles(rows)
          setSnapshots(snapRows)
          setTransferNote(`${rows.length} 个 bundle · ${snapRows.length} 个快照 · ${files.dir ?? ''}`)
        } catch (error) {
          setTransferNote(`读取失败：${String((error && error.message) || error)}`)
        } finally {
          setTransferBusy(false)
        }
      }

      async function runExport() {
        setTransferBusy(true)
        setTransferNote('导出中…')
        setExportResult(null)
        try {
          const body = { profile: exportCfg.profile }
          if (exportCfg.scope === 'sessions' && exportCfg.picked.length > 0) body.sessionIds = exportCfg.picked
          if (exportCfg.query.trim().length > 0) body.query = exportCfg.query.trim()
          if (exportCfg.destMode === 'custom' && exportCfg.dest.trim().length > 0) body.dest = exportCfg.dest.trim()
          if (exportCfg.overwrite) body.overwrite = true
          if (exportCfg.reveal) body.reveal = true
          const result = await api('POST', body, '?export=1', TRANSFER)
          if (result.ok !== true) {
            setTransferNote(`导出失败：${result.message || result.code}`)
            return
          }
          setExportResult(result)
          setTransferNote(`已导出 ${result.file}`)
          void loadTransfer()
        } catch (error) {
          setTransferNote(`导出失败：${String((error && error.message) || error)}`)
        } finally {
          setTransferBusy(false)
        }
      }

      function importSpec() {
        return importPick.mode === 'transfer' ? importPick.file : importPick.path.trim()
      }

      async function checkImport() {
        const spec = importSpec()
        if (spec.length === 0) {
          setTransferNote('请先选择或填写要导入的 bundle')
          return
        }
        setTransferBusy(true)
        setTransferNote('检查中…')
        setImportPlan(null)
        setImportArm(false)
        setImportResult(null)
        try {
          const result = await api('GET', undefined, `?preview=${encodeURIComponent(spec)}&onExisting=${importCfg.onExisting}`, TRANSFER)
          if (result.ok !== true) {
            setTransferNote(`检查失败：${result.message || result.code}`)
            return
          }
          setImportPlan(result)
          setTransferNote('检查通过（未写入任何数据）')
        } catch (error) {
          setTransferNote(`检查失败：${String((error && error.message) || error)}`)
        } finally {
          setTransferBusy(false)
        }
      }

      async function runImport() {
        if (importPlan === null) return
        if (!importArm) {
          setImportArm(true)
          setTransferNote('再点一次以确认写入（写入前会自动快照）')
          return
        }
        const spec = importSpec()
        setTransferBusy(true)
        setTransferNote('导入中…')
        try {
          const result = await api('POST', {
            confirm: true,
            onExisting: importCfg.onExisting,
            remapSessions: importCfg.remapSessions,
            replaceProfile: importCfg.replaceProfile,
          }, `?import=${encodeURIComponent(spec)}`, TRANSFER)
          if (result.ok !== true) {
            setTransferNote(`导入失败：${result.message || result.code}`)
            setImportArm(false)
            return
          }
          setImportResult(result)
          setImportPlan(null)
          setImportArm(false)
          setTransferNote(`导入完成 · 快照 ${result.snapshot}`)
          void load()
          void loadSessions()
          void loadTransfer()
        } catch (error) {
          setTransferNote(`导入失败：${String((error && error.message) || error)}`)
        } finally {
          setTransferBusy(false)
        }
      }

      async function rollbackTransfer(snapshot) {
        setTransferBusy(true)
        setTransferNote(`回滚 ${snapshot} …`)
        try {
          const result = await api('POST', {}, `?rollback=${encodeURIComponent(snapshot)}`, TRANSFER)
          setTransferNote(result.ok === true
            ? `已回滚：还原 ${result.restored.length} 个文件 · 删除 ${result.removed.length} 个`
            : `回滚失败：${result.message || result.code}`)
          void load()
          void loadSessions()
          void loadTransfer()
        } catch (error) {
          setTransferNote(`回滚失败：${String((error && error.message) || error)}`)
        } finally {
          setTransferBusy(false)
        }
      }

      async function submitRewrite(sessionId) {
        if (rewriteDraft === null) return
        if (!rewriteArm) {
          setRewriteArm(true)
          setSessionDraftStatus('再点一次以确认重写这一条（会先快照吗：不会，重写前请自行确认内容）')
          return
        }
        setDreamBusy(true)
        setSessionDraftStatus('正在重写…')
        try {
          const result = await api('POST', {
            ops: [{ op: 'memory.replace', sessionId, content: rewriteDraft, keyPoint: rewriteKeyPoint.trim().length > 0 ? rewriteKeyPoint.trim() : undefined }],
          })
          if (result.ok !== true) {
            setSessionDraftStatus(`重写被拒：${result.message || result.code}`)
            setRewriteArm(false)
            return
          }
          setState({ phase: 'ready', view: result })
          setDraft(draftOf(result))
          setSessionDraftStatus((result.actions ?? []).join('；') || '已重写')
          setRewriteDraft(null)
          setRewriteKeyPoint('')
          setRewriteArm(false)
          void loadSessions()
          void loadSession(sessionId)
        } catch (error) {
          setSessionDraftStatus(`重写失败：${String((error && error.message) || error)}`)
        } finally {
          setDreamBusy(false)
        }
      }

      async function makeDraft() {
        setTidyBusy(true)
        setTidyStatus('正在调用模型生成建议…')
        try {
          const result = await api('POST', {}, undefined, CONSOLIDATE)
          if (result.ok !== true) {
            setTidyDraft(null)
            setTidyStatus(`未生成：${result.message || result.code}`)
            return
          }
          setTidyDraft(result)
          const u = result.usage
          const cost = u === null || u === undefined
            ? ''
            : `；本次消耗 input ${u.inputTokens} / output ${u.outputTokens} tokens，缓存读入 ${u.cacheReadTokens ?? 0}，耗时 ${(result.elapsedMs / 1000).toFixed(1)}s`
          setTidyStatus(`已生成建议（模型 ${result.target.provider}/${result.target.model}，来源 ${result.target.source}）${cost}`)
        } catch (error) {
          setTidyStatus(`调用失败：${String((error && error.message) || error)}`)
        } finally {
          setTidyBusy(false)
        }
      }

      async function applyDraft() {
        if (tidyDraft === null) return
        setTidyBusy(true)
        setTidyStatus('正在应用…')
        try {
          const next = await api('POST', undefined, `?apply=${encodeURIComponent(tidyDraft.token)}`, CONSOLIDATE)
          if (next.ok !== true) {
            setTidyStatus(`未应用：${next.message || next.code}`)
            return
          }
          setState({ phase: 'ready', view: next })
          setTidyDraft(draftOf(next))
          setRemoved([])
          setInjectCfg({ injectLimit: next.limits.injectLimit, maxInjectBytes: next.limits.maxInjectBytes })
          setInjection(next.injection)
          setTidyDraft(null)
          setTidyStatus(`已应用；原文件快照于 ${next.snapshot}`)
        } catch (error) {
          setTidyStatus(`应用失败：${String((error && error.message) || error)}`)
        } finally {
          setTidyBusy(false)
        }
      }

      async function discardDraft() {
        if (tidyDraft === null) return
        try {
          await api('POST', undefined, `?discard=${encodeURIComponent(tidyDraft.token)}`, CONSOLIDATE)
        } catch {
          /* discarding is best effort */
        }
        setTidyDraft(null)
        setTidyStatus('已丢弃建议')
      }

      async function save() {
        const ops = buildOps()
        if (ops.length === 0) {
          setStatus('没有改动')
          return
        }
        setBusy(true)
        setStatus('保存中…')
        try {
          const view = await api('POST', { ops })
          if (view.ok !== true) {
            setStatus(`已拒绝：${view.message || view.code}`)
            return
          }
          setState({ phase: 'ready', view })
          setDraft(draftOf(view))
          setRemoved([])
          const touched = memoryRemovals.length + sessionRemovals.length
          setMemoryRemovals([])
          setSessionRemovals([])
          setStatus(`已保存（${view.changed} 处改动${touched > 0 ? `，含 ${touched} 处会话记忆删除` : ''}）`)
          if (touched > 0) {
            void loadSessions()
            if (sessionDetail !== null) void loadSession(sessionDetail.sessionId)
          }
        } catch (error) {
          setStatus(`失败：${String((error && error.message) || error)}`)
        } finally {
          setBusy(false)
        }
      }

      if (state.phase === 'loading') return h('div', { className: 'dshmem' }, '正在读取记忆库…')
      if (state.phase === 'error') {
        return h('div', { className: 'dshmem' }, h('div', { className: 'dshmem-err' }, `读取失败：${state.error}`))
      }

      const view = state.view
      const dirty = buildOps().length > 0
      const info = h(
        'span',
        { className: 'dshmem-meta' },
        `画像 ${view.stats.profilePoints} 点 · 全局索引 ${view.stats.globalEntries} 条 · 注入上限 ${view.limits.injectLimit}`,
      )

      const header = h(
        'div',
        { className: 'dshmem-bar' },
        h('div', { className: 'dshmem-tabs' }, [
          h('button', { key: 'p', className: 'dshmem-tab', 'data-on': tab === 'profile' ? '1' : '0', onClick: () => setTab('profile') }, '用户画像'),
          h('button', { key: 'g', className: 'dshmem-tab', 'data-on': tab === 'global' ? '1' : '0', onClick: () => setTab('global') }, '全局索引'),
          h('button', { key: 'i', className: 'dshmem-tab', 'data-on': tab === 'inject' ? '1' : '0', onClick: () => setTab('inject') }, '注入控制'),
          h('button', { key: 't', className: 'dshmem-tab', 'data-on': tab === 'tidy' ? '1' : '0', onClick: () => setTab('tidy') }, '整理'),
          h(
            'button',
            {
              key: 's',
              className: 'dshmem-tab',
              'data-on': tab === 'sessions' ? '1' : '0',
              onClick: () => {
                setTab('sessions')
                if (sessionList === null) void loadSessions()
              },
            },
            '会话记忆',
          ),
          h(
            'button',
            {
              key: 'd',
              className: 'dshmem-tab',
              'data-on': tab === 'transfer' ? '1' : '0',
              onClick: () => {
                setTab('transfer')
                if (transferFiles === null) void loadTransfer()
                if (sessionList === null) void loadSessions()
              },
            },
            '数据',
          ),
        ]),
        info,
        h('span', { style: { flex: 1 } }),
        h('button', { className: 'dshmem-btn', onClick: () => void load(), disabled: busy }, '重新载入'),
      )

      const profileBody = h(
        'div',
        null,
        SECTIONS.map(([key, label]) => {
          const points = draft.sections[key] || []
          return h(
            'section',
            { className: 'dshmem-sec', key },
            h(
              'header',
              null,
              h('h4', null, `${label} · ${points.length}`),
              h(
                'button',
                { className: 'dshmem-btn', onClick: () => patchSection(key, [...points, '']) },
                '＋ 新增要点',
              ),
            ),
            points.length === 0
              ? h('div', { className: 'dshmem-empty' }, '（空）')
              : points.map((point, index) =>
                  h(
                    'div',
                    { className: 'dshmem-row', key: `${key}-${index}` },
                    h('textarea', {
                      value: point,
                      rows: Math.min(6, Math.max(1, Math.ceil(point.length / 90))),
                      onChange: (event) => {
                        const next = points.slice()
                        next[index] = event.target.value
                        patchSection(key, next)
                      },
                    }),
                    h(
                      'button',
                      {
                        className: 'dshmem-btn dshmem-del',
                        title: '删除该要点',
                        onClick: () => patchSection(key, points.filter((_, i) => i !== index)),
                      },
                      '删除',
                    ),
                  ),
                ),
          )
        }),
      )

      const globalBody = h(
        'div',
        null,
        h(
          'section',
          { className: 'dshmem-sec' },
          h('header', null, h('h4', null, '索引 ↔ 会话记忆关联'), h('span', { className: 'dshmem-meta' }, auditNote)),
          h(
            'div',
            { className: 'dshmem-bar' },
            h('button', { className: 'dshmem-btn', onClick: () => void runAudit(), disabled: auditBusy }, '校验关联'),
            h('button', { className: 'dshmem-btn', onClick: () => void repairLinks(), disabled: auditBusy }, '修复不一致'),
            h('span', { className: 'dshmem-meta' }, '约定：每个会话记忆文件恰好对应一条索引条目，且**每会话只保留 1 条记忆**（保存只改写这一条）；条目不可单独删除，删整会话会一并删除条目'),
          ),
          audit === null
            ? null
            : h(
                'div',
                { className: 'dshmem-meta' },
                [
                  audit.missingEntries.length > 0 ? `缺条目：${audit.missingEntries.map((row) => row.sessionId.slice(0, 16)).join('、')}` : null,
                  audit.orphanEntries.length > 0 ? `孤儿条目：${audit.orphanEntries.map((entry) => entry.id.slice(0, 12)).join('、')}` : null,
                  audit.emptySessions.length > 0 ? `空会话：${audit.emptySessions.map((id) => id.slice(0, 16)).join('、')}` : null,
                  audit.duplicateEntries.length > 0 ? `重复条目：${audit.duplicateEntries.map((row) => row.sessionId.slice(0, 16)).join('、')}` : null,
                  (audit.multiMemorySessions?.length ?? 0) > 0 ? `多记忆会话（应为 1 条）：${audit.multiMemorySessions.map((row) => `${row.sessionId.slice(0, 16)}(${row.count})`).join('、')}` : null,
                  (audit.attributeMismatches?.length ?? 0) > 0
                    ? `标题/分类分歧（索引 vs 会话记录）：${audit.attributeMismatches.map((row) => `${row.sessionId.slice(0, 16)}「${row.entryTitle ?? '—'}」/「${row.docTitle ?? '—'}」`).join('、')}`
                    : null,
                ].filter(Boolean).join(' ｜ ') || '（无异常）',
              ),
        ),
        draft.global.length === 0
          ? h('div', { className: 'dshmem-empty' }, '（全局索引为空）')
          : draft.global.map((entry) =>
              h(
                'div',
                { className: 'dshmem-entry', key: entry.id },
                h(
                  'div',
                  { className: 'dshmem-field' },
                  h('label', null, '标题'),
                  h('input', {
                    value: entry.title,
                    onChange: (event) => patchEntry(entry.id, 'title', event.target.value),
                  }),
                ),
                h(
                  'div',
                  { className: 'dshmem-field' },
                  h('label', null, '要点'),
                  h('textarea', {
                    value: entry.keyPoints,
                    rows: 2,
                    onChange: (event) => patchEntry(entry.id, 'keyPoints', event.target.value),
                  }),
                ),
                h(
                  'div',
                  { className: 'dshmem-field' },
                  h('label', null, '分类'),
                  h('input', {
                    value: entry.category,
                    onChange: (event) => patchEntry(entry.id, 'category', event.target.value),
                  }),
                ),
                h(
                  'div',
                  { className: 'dshmem-bar' },
                  h('span', { className: 'dshmem-meta' }, `${entry.sessionId} · 每会话 1 条，注入按最近活动排序`),
                  h('span', { style: { flex: 1 } }),
                  entry.linked === false
                    ? h('button', { className: 'dshmem-btn dshmem-del', onClick: () => removeEntry(entry.id) }, '删除孤儿条目')
                    : h('span', { className: 'dshmem-meta' }, '已关联会话：如需删除请到「会话记忆 → 删除整会话」'),
                ),
              ),
            ),
      )

      const num = (field, value) => h('input', {
        className: 'dshmem-num',
        type: 'number',
        value,
        onChange: (event) => {
          const raw = event.target.value
          setInjectCfg((current) => ({ ...current, [field]: raw === '' ? '' : Number(raw) }))
        },
      })

      const metricRow = (label, block) =>
        h(
          'tr',
          { key: label },
          h('td', null, label),
          h('td', null, block.chars.toLocaleString('en-US')),
          h('td', null, block.bytes.toLocaleString('en-US')),
          h('td', null, `~${block.tokens.toLocaleString('en-US')}`),
          h('td', { className: 'dshmem-meta' }, `~${block.dshTokens.toLocaleString('en-US')}`),
        )

      const injectBody =
        metrics === null
          ? h('div', { className: 'dshmem-empty' }, '（暂无注入数据）')
          : h(
              'div',
              null,
              h(
                'section',
                { className: 'dshmem-sec' },
                h('header', null, h('h4', null, '注入预算')),
                h(
                  'div',
                  { className: 'dshmem-field' },
                  h('label', null, '带要点条数'),
                  num('injectLimit', injectCfg.injectLimit),
                  h('span', { className: 'dshmem-meta' }, `生效 ${view.limits.injectLimit} · 可填 1–500。全部条目始终都会被列出；该值只决定前 N 条（按最近活动）显示要点，其余仅列标题`),
                ),
                h(
                  'div',
                  { className: 'dshmem-field' },
                  h('label', null, '字节预算'),
                  num('maxInjectBytes', injectCfg.maxInjectBytes),
                  h('span', { className: 'dshmem-meta' }, `生效 ${view.limits.maxInjectBytes} · 超预算时逐级降级：要点截断 → 仅标题 → 一行计数提示（索引不会被整块丢弃），画像才退化为首尾行`),
                ),
                h(
                  'div',
                  { className: 'dshmem-bar' },
                  h('button', { className: 'dshmem-btn', onClick: () => void previewConfig(), disabled: busy || previewing }, '预览'),
                  h('button', { className: 'dshmem-btn primary', onClick: () => void saveConfig(), disabled: busy || previewing }, '保存配置'),
                  h('span', { className: 'dshmem-meta' }, cfgStatus),
                ),
              ),
              h(
                'section',
                { className: 'dshmem-sec' },
                h(
                  'header',
                  null,
                  h('h4', null, '消耗估算'),
                  h('span', { className: 'dshmem-meta' }, `按条数 ${metrics.injectLimit} / 预算 ${metrics.maxInjectBytes} 计算`),
                ),
                h(
                  'table',
                  { className: 'dshmem-tbl' },
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      h('th', null, '区块'),
                      h('th', null, '字符'),
                      h('th', null, '字节'),
                      h('th', null, '估算 tokens'),
                      h('th', null, 'DSH 口径'),
                    ),
                  ),
                  h(
                    'tbody',
                    null,
                    metricRow('用户画像', metrics.profile),
                    metricRow(`全局索引（${metrics.index.entriesShown}/${metrics.index.entriesTotal} 条）`, metrics.index),
                    metricRow('实际注入合计', metrics.total),
                  ),
                ),
                h(
                  'div',
                  { className: 'dshmem-bar' },
                  h('span', { className: 'dshmem-meta' }, `占字节预算 ${(metrics.total.budgetShare * 100).toFixed(1)}%`),
                  metrics.trimmed
                    ? h('span', { className: 'dshmem-warn' }, '⚠ 已触发裁剪：索引块被丢弃或画像被截断')
                    : h('span', { className: 'dshmem-ok' }, '未触发裁剪'),
                ),
                h(
                  'div',
                  { className: 'dshmem-meta' },
                  '「估算 tokens」按 CJK≈0.7 token/字、其他 4 字符/token 折算；「DSH 口径」是 harness 自身 len/4 的固定密度估计（对中文偏低），用于与界面上的上下文占用对齐。',
                ),
              ),
            )

      const delta = (before, after) => {
        const diff = after - before
        const sign = diff === 0 ? '±0' : (diff > 0 ? '+' : '') + diff
        return `${before.toLocaleString('en-US')} → ${after.toLocaleString('en-US')} (${sign})`
      }

      const tidyBody =
        tidyDraft === null
          ? h(
              'section',
              { className: 'dshmem-sec' },
              h('header', null, h('h4', null, '整理模型（必须由你选择）')),
              h(
                'div',
                { className: 'dshmem-bar' },
                h(
                  'select',
                  {
                    className: 'dshmem-num',
                    value: modelCfg.provider,
                    onChange: (event) => {
                      const provider = event.target.value
                      setModelCfg({ provider, model: '', reasoningEffort: '' })
                      void loadCatalog(provider, '')
                    },
                  },
                  [h('option', { key: 'p0', value: '' }, '选择 provider…'), ...providers.map((p) => h('option', { key: p.id, value: p.id }, `${p.name} (${p.id})`))],
                ),
                h(
                  'select',
                  {
                    className: 'dshmem-num',
                    value: modelCfg.model,
                    disabled: catalogModels.length === 0,
                    onChange: (event) => {
                      const model = event.target.value
                      const hit = catalogModels.find((entry) => entry.id === model)
                      setModelCfg((current) => ({ ...current, model, reasoningEffort: '' }))
                      if (hit !== undefined) setModelStatus(`efforts: ${hit.efforts.map((e) => e.id).join(' / ') || '无（不提供档位）'}`)
                    },
                  },
                  [h('option', { key: 'm0', value: '' }, catalogModels.length === 0 ? '先选 provider' : '选择 model…'), ...catalogModels.map((m) => h('option', { key: m.id, value: m.id }, `${m.name} (${m.id})`))],
                ),
                h(
                  'select',
                  {
                    className: 'dshmem-num',
                    value: modelCfg.reasoningEffort,
                    onChange: (event) => setModelCfg((current) => ({ ...current, reasoningEffort: event.target.value })),
                  },
                  [
                    h('option', { key: 'e0', value: '' }, '推理档位：默认（不指定）'),
                    ...(catalogModels.find((m) => m.id === modelCfg.model)?.efforts ?? []).map((e) => h('option', { key: e.id, value: e.id }, `${e.name} (${e.id})`)),
                  ],
                ),
                h('button', { className: 'dshmem-btn', onClick: () => void saveModel(), disabled: tidyBusy }, '保存模型'),
                h('span', { className: 'dshmem-meta' }, modelStatus),
              ),
              h(
                'div',
                { className: 'dshmem-meta' },
                '档位来自该路由的模型目录：例如 deepseek-v4.1-flash 只提供 low / high / max（无 off），要彻底关掉推理需选声明了 off 的模型。对话里可用 /dream 生成建议、/dream apply 写入、/dream status 查看。',
              ),
              h(
                'div',
                { className: 'dshmem-meta' },
                commandReady ? '/dream 命令已注册' : '/dream 命令未注册（本组合没有 commands 服务）',
              ),
              h(
                'div',
                { className: 'dshmem-meta' },
                lastRun === null
                  ? '尚未整理过（推理型模型单次约 1.8 万 output tokens，建议为整理配置非推理模型）'
                  : `上次整理：${lastRun.ok ? '成功' : `失败(${lastRun.code})`} · output ${lastRun.outputTokens ?? '?'} tokens · 耗时 ${(lastRun.elapsedMs / 1000).toFixed(1)}s · ${new Date(lastRun.at).toLocaleString()}`,
              ),
              history.length === 0
                ? null
                : h(
                    'section',
                    { className: 'dshmem-sec' },
                    h('header', null, h('h4', null, '整理历史'), h('span', { className: 'dshmem-meta' }, `${history.length} 次（落盘 consolidation-log.json）`)),
                    h(
                      'table',
                      { className: 'dshmem-tbl' },
                      h(
                        'thead',
                        null,
                        h(
                          'tr',
                          null,
                          h('th', null, '时间'),
                          h('th', null, '模型 · 档位'),
                          h('th', null, 'output'),
                          h('th', null, '耗时'),
                          h('th', null, '注入 before→after'),
                          h('th', null, '结果'),
                        ),
                      ),
                      h(
                        'tbody',
                        null,
                        history.map((row) =>
                          h(
                            'tr',
                            { key: String(row.at) },
                            h('td', null, new Date(row.at).toLocaleString()),
                            h('td', null, `${row.model ?? '?'}${row.reasoningEffort === null || row.reasoningEffort === undefined ? '' : ` · ${row.reasoningEffort}`}`),
                            h('td', null, row.outputTokens === null || row.outputTokens === undefined ? '—' : Number(row.outputTokens).toLocaleString('en-US')),
                            h('td', null, `${(row.elapsedMs / 1000).toFixed(1)}s`),
                            h(
                              'td',
                              null,
                              row.beforeTokens === null || row.afterTokens === null
                                ? '—'
                                : `${row.beforeTokens} → ${row.afterTokens}（${(((row.afterTokens - row.beforeTokens) / row.beforeTokens) * 100).toFixed(0)}%）`,
                            ),
                            h('td', { className: row.ok ? 'dshmem-ok' : 'dshmem-warn' }, row.ok ? '成功' : `失败(${row.code ?? 'error'})`),
                          ),
                        ),
                      ),
                    ),
                  ),
              h(
                'div',
                { className: 'dshmem-bar' },
                h(
                  'button',
                  {
                    className: 'dshmem-btn primary',
                    onClick: () => void makeDraft(),
                    disabled: tidyBusy || savedCfg.provider.length === 0 || savedCfg.model.length === 0,
                  },
                  tidyBusy ? '生成中…' : '生成整理建议',
                ),
                savedCfg.provider.length === 0 || savedCfg.model.length === 0
                  ? h('span', { className: 'dshmem-warn' }, '先选择并保存整理模型')
                  : null,
                h('span', { className: 'dshmem-meta' }, tidyStatus),
              ),
            )
          : h(
              'div',
              null,
              h(
                'section',
                { className: 'dshmem-sec' },
                h(
                  'header',
                  null,
                  h('h4', null, '整理建议'),
                  h('span', { className: 'dshmem-meta' }, `${tidyDraft.target.provider}/${tidyDraft.target.model} · 来源 ${tidyDraft.target.source}`),
                ),
                h(
                  'table',
                  { className: 'dshmem-tbl' },
                  h(
                    'thead',
                    null,
                    h('tr', null, h('th', null, '指标'), h('th', null, '整理前 → 后')),
                  ),
                  h(
                    'tbody',
                    null,
                    h('tr', null, h('td', null, '画像 tokens'), h('td', null, delta(tidyDraft.evaluation.metrics.before.profile.tokens, tidyDraft.evaluation.metrics.after.profile.tokens))),
                    h('tr', null, h('td', null, '索引 tokens'), h('td', null, delta(tidyDraft.evaluation.metrics.before.index.tokens, tidyDraft.evaluation.metrics.after.index.tokens))),
                    h('tr', null, h('td', null, '注入合计 tokens'), h('td', null, delta(tidyDraft.evaluation.metrics.before.total.tokens, tidyDraft.evaluation.metrics.after.total.tokens))),
                    h('tr', null, h('td', null, '画像要点数'), h('td', null, `${tidyDraft.evaluation.counts.beforePoints} → ${tidyDraft.evaluation.counts.afterPoints}`)),
                    h('tr', null, h('td', null, '索引条目数'), h('td', null, `${tidyDraft.evaluation.counts.beforeEntries} → ${tidyDraft.evaluation.counts.afterEntries}`)),
                  ),
                ),
                tidyDraft.evaluation.merged.length > 0
                  ? h('div', { className: 'dshmem-meta' }, `合并：${tidyDraft.evaluation.merged.map((m) => `${m.title}（并入 ${m.from.length} 条）`).join('；')}`)
                  : null,
                tidyDraft.evaluation.removed.length > 0
                  ? h('div', { className: 'dshmem-meta' }, `丢弃索引条目：${tidyDraft.evaluation.removed.map((r) => r.title).join('；')}`)
                  : null,
                (tidyDraft.evaluation.removed.length > 0 || tidyDraft.evaluation.merged.length > 0)
                  ? h(
                      'div',
                      { className: 'dshmem-warn' },
                      `⚠ 建议稿会丢弃 ${tidyDraft.evaluation.removed.length} 条、合并 ${tidyDraft.evaluation.merged.length} 条索引条目——这会断开对应会话记忆与索引的关联，服务端会拒绝应用（索引与会话记忆必须一一对应）`,
                    )
                  : null,
                tidyDraft.evaluation.regression
                  ? h('div', { className: 'dshmem-warn' }, '⚠ 注入量未下降，将被拒绝应用')
                  : null,
                tidyDraft.evaluation.lostCritical.length > 0
                  ? h('div', { className: 'dshmem-warn' }, `⚠ 会丢失关键标识，将被拒绝应用：${tidyDraft.evaluation.lostCritical.slice(0, 6).join('、')}`)
                  : h('div', { className: 'dshmem-ok' }, '关键标识（路径/URL/编号/数字）校验通过'),
                h(
                  'div',
                  { className: 'dshmem-bar' },
                  h(
                    'button',
                    {
                      className: 'dshmem-btn primary',
                      onClick: () => void applyDraft(),
                      disabled: tidyBusy || tidyDraft.evaluation.regression || tidyDraft.evaluation.lostCritical.length > 0,
                    },
                    '应用',
                  ),
                  h('button', { className: 'dshmem-btn', onClick: () => void discardDraft(), disabled: tidyBusy }, '丢弃'),
                  h('button', { className: 'dshmem-btn', onClick: () => void makeDraft(), disabled: tidyBusy }, '重新生成'),
                  h('span', { className: 'dshmem-meta' }, tidyStatus),
                ),
              ),
            )

      const proposedRow = sessionDraft !== null && Array.isArray(sessionDraft.proposed) && sessionDraft.proposed.length > 0 ? sessionDraft.proposed[0] : null
      const proposedText = proposedRow === null ? '' : String(proposedRow.content ?? '')
      const absorbedCount = sessionDraft === null ? 0 : sessionDraft.evaluation.removed.length
      const choiceBtn = (key, label, active, onClick) => h(
        'button',
        { key, className: active ? 'dshmem-btn primary' : 'dshmem-btn', onClick, disabled: transferBusy },
        label,
      )
      const profilePointTotal = Object.values(draft.sections ?? {}).reduce((total, list) => total + (Array.isArray(list) ? list.length : 0), 0)
      const exportEstimate = estimateExport(
        sessionList ?? [],
        exportCfg.scope === 'sessions' ? exportCfg.picked : null,
        exportCfg.profile,
        profilePointTotal,
      )
      const planLines = describeImportPlan(importPlan === null ? null : importPlan.plan)
      const kb = (bytes) => `${(Number(bytes || 0) / 1024).toFixed(1)} KB`

      const transferBody = h(
        'div',
        null,
        h('div', { className: transferBusy ? 'dshmem-warn' : 'dshmem-meta' }, transferNote),

        h(
          'section',
          { className: 'dshmem-sec' },
          h('header', null, h('h4', null, '导出'), h('span', { className: 'dshmem-meta' }, '写出一个带校验和的 JSON bundle')),
          h(
            'div',
            { className: 'dshmem-bar' },
            choiceBtn('scope-all', '全量', exportCfg.scope === 'all', () => setExportCfg({ ...exportCfg, scope: 'all' })),
            choiceBtn('scope-profile', '仅画像', exportCfg.scope === 'profile', () => setExportCfg({ ...exportCfg, scope: 'profile' })),
            choiceBtn('scope-sessions', '仅会话', exportCfg.scope === 'sessions', () => {
              setExportCfg({ ...exportCfg, scope: 'sessions' })
              if (sessionList === null) void loadSessions()
            }),
            h('label', { className: 'dshmem-meta' }, h('input', {
              type: 'checkbox',
              checked: exportCfg.profile,
              onChange: (event) => setExportCfg({ ...exportCfg, profile: event.target.checked }),
            }), ' 包含画像'),
            h('input', {
              placeholder: '关键词（可选）',
              value: exportCfg.query,
              onChange: (event) => setExportCfg({ ...exportCfg, query: event.target.value }),
              style: { width: '160px' },
            }),
          ),
          exportCfg.scope === 'sessions'
            ? h(
                'div',
                { className: 'dshmem-list', style: { maxHeight: '180px' } },
                (sessionList ?? []).length === 0
                  ? h('div', { className: 'dshmem-empty' }, sessionList === null ? '（正在读取会话列表…）' : '（没有会话）')
                  : (sessionList ?? []).map((row) => h(
                      'label',
                      { className: 'dshmem-row', key: row.sessionId },
                      h('input', {
                        type: 'checkbox',
                        checked: exportCfg.picked.includes(row.sessionId),
                        onChange: (event) => setExportCfg({
                          ...exportCfg,
                          picked: event.target.checked
                            ? [...exportCfg.picked, row.sessionId]
                            : exportCfg.picked.filter((id) => id !== row.sessionId),
                        }),
                      }),
                      h('span', { className: 'dshmem-meta' }, ` ${row.title ?? '(无标题)'} · ${row.count} 条 · ${kb(row.bytes)} · ${row.sessionId.slice(0, 16)}`),
                    )),
              )
            : null,
          h(
            'div',
            { className: 'dshmem-bar' },
            h('span', { className: 'dshmem-meta' }, `预估：${exportEstimate.sessions} 个会话 · ${exportEstimate.memories} 条记忆 · 正文 ${kb(exportEstimate.contentBytes)} → 包体约 ${kb(exportEstimate.estimateBytes)}`),
            h('button', { className: 'dshmem-btn', onClick: () => void loadSessions(), disabled: transferBusy }, '刷新会话列表'),
          ),
          h(
            'div',
            { className: 'dshmem-bar' },
            choiceBtn('dest-transfer', '保存到交换目录', exportCfg.destMode === 'transfer', () => setExportCfg({ ...exportCfg, destMode: 'transfer' })),
            choiceBtn('dest-custom', '自定义路径', exportCfg.destMode === 'custom', () => setExportCfg({ ...exportCfg, destMode: 'custom' })),
            exportCfg.destMode === 'custom'
              ? h('input', {
                  placeholder: '~/Desktop/mem.json',
                  value: exportCfg.dest,
                  onChange: (event) => setExportCfg({ ...exportCfg, dest: event.target.value }),
                  style: { width: '260px' },
                })
              : h('span', { className: 'dshmem-meta' }, '导入可直接按文件名引用'),
          ),
          exportCfg.destMode === 'custom' && destHint(exportCfg.dest).length > 0
            ? h('div', { className: 'dshmem-meta' }, destHint(exportCfg.dest))
            : null,
          h(
            'div',
            { className: 'dshmem-bar' },
            h('label', { className: 'dshmem-meta' }, h('input', {
              type: 'checkbox',
              checked: exportCfg.overwrite,
              onChange: (event) => setExportCfg({ ...exportCfg, overwrite: event.target.checked }),
            }), ' 覆盖已存在文件'),
            h('label', { className: 'dshmem-meta' }, h('input', {
              type: 'checkbox',
              checked: exportCfg.reveal,
              onChange: (event) => setExportCfg({ ...exportCfg, reveal: event.target.checked }),
            }), ' 导出后在访达中定位'),
            h('span', { style: { flex: 1 } }),
            h('button', { className: 'dshmem-btn primary', onClick: () => void runExport(), disabled: transferBusy }, transferBusy ? '处理中…' : '生成导出'),
          ),
          exportResult === null
            ? null
            : h(
                'div',
                { className: 'dshmem-entry' },
                h('div', { className: 'dshmem-ok' }, `已导出 ${exportResult.file}`),
                h('div', { className: 'dshmem-meta' }, exportResult.path),
                h('div', { className: 'dshmem-meta' }, `${kb(exportResult.bytes)} · ${exportResult.counts.sessions} 会话 / ${exportResult.counts.memories} 记忆 / ${exportResult.counts.globalEntries} 条目${exportResult.revealed ? ' · 已在访达中定位' : ''}`),
                h('div', { className: 'dshmem-meta' }, exportResult.checksum),
                h('div', { className: 'dshmem-bar' },
                  h('button', {
                    className: 'dshmem-btn',
                    onClick: () => {
                      try { void navigator.clipboard.writeText(exportResult.path) } catch { /* clipboard may be unavailable */ }
                      setTransferNote('路径已复制到剪贴板')
                    },
                  }, '复制路径'),
                ),
              ),
        ),

        h(
          'section',
          { className: 'dshmem-sec' },
          h('header', null, h('h4', null, '导入'), h('span', { className: 'dshmem-meta' }, '先检查、后确认；写入前自动快照')),
          h(
            'div',
            { className: 'dshmem-bar' },
            choiceBtn('src-transfer', '交换目录', importPick.mode === 'transfer', () => setImportPick({ ...importPick, mode: 'transfer' })),
            choiceBtn('src-path', '绝对路径', importPick.mode === 'path', () => setImportPick({ ...importPick, mode: 'path' })),
            importPick.mode === 'transfer'
              ? h(
                  'select',
                  {
                    value: importPick.file,
                    onChange: (event) => { setImportPick({ ...importPick, file: event.target.value }); setImportPlan(null); setImportArm(false) },
                    style: { minWidth: '280px' },
                  },
                  [h('option', { key: '', value: '' }, '（选择 bundle）'), ...(transferFiles ?? []).map((file) => h('option', { key: file.file, value: file.file }, `${file.file} · ${kb(file.size)}`))],
                )
              : h('input', {
                  placeholder: '~/Desktop/mem.json',
                  value: importPick.path,
                  onChange: (event) => { setImportPick({ ...importPick, path: event.target.value }); setImportPlan(null); setImportArm(false) },
                  style: { width: '300px' },
                }),
            h('button', { className: 'dshmem-btn', onClick: () => void loadTransfer(), disabled: transferBusy }, '刷新列表'),
          ),
          h(
            'div',
            { className: 'dshmem-bar' },
            h('span', { className: 'dshmem-meta' }, '已存在会话时：'),
            choiceBtn('on-merge', '合并', importCfg.onExisting === 'merge', () => { setImportCfg({ ...importCfg, onExisting: 'merge' }); setImportPlan(null); setImportArm(false) }),
            choiceBtn('on-skip', '跳过', importCfg.onExisting === 'skip', () => { setImportCfg({ ...importCfg, onExisting: 'skip' }); setImportPlan(null); setImportArm(false) }),
            choiceBtn('on-replace', '替换', importCfg.onExisting === 'replace', () => { setImportCfg({ ...importCfg, onExisting: 'replace' }); setImportPlan(null); setImportArm(false) }),
            h('label', { className: 'dshmem-meta' }, h('input', {
              type: 'checkbox',
              checked: importCfg.remapSessions,
              onChange: (event) => { setImportCfg({ ...importCfg, remapSessions: event.target.checked }); setImportPlan(null); setImportArm(false) },
            }), ' 重映射 sessionId（并存）'),
            h('label', { className: 'dshmem-meta' }, h('input', {
              type: 'checkbox',
              checked: importCfg.replaceProfile,
              onChange: (event) => setImportCfg({ ...importCfg, replaceProfile: event.target.checked }),
            }), ' 整块替换画像'),
          ),
          h(
            'div',
            { className: 'dshmem-bar' },
            h('button', { className: 'dshmem-btn', onClick: () => void checkImport(), disabled: transferBusy }, '检查'),
            h('button', {
              className: importArm ? 'dshmem-btn dshmem-del' : 'dshmem-btn primary',
              onClick: () => void runImport(),
              disabled: transferBusy || importPlan === null,
            }, importArm ? '确认导入' : '导入'),
            h('span', { className: 'dshmem-meta' }, importPlan === null ? '需先「检查」' : '检查通过，可导入'),
          ),
          importPlan === null
            ? null
            : h(
                'div',
                { className: 'dshmem-entry' },
                h('div', { className: 'dshmem-meta' }, `来源 ${importPlan.source.plugin} ${importPlan.source.version} · 导出于 ${importPlan.exportedAt}`),
                h('div', { className: 'dshmem-meta' }, `计数：${importPlan.counts.sessions} 会话 / ${importPlan.counts.memories} 记忆 / ${importPlan.counts.globalEntries} 条目 · 校验和通过`),
                ...planLines.map((line, index) => h('div', { className: 'dshmem-meta', key: `plan-${index}` }, line)),
              ),
          importResult === null
            ? null
            : h(
                'div',
                { className: 'dshmem-entry' },
                h('div', { className: 'dshmem-ok' }, `导入完成 · 快照 ${importResult.snapshot}`),
                h('div', { className: 'dshmem-meta' }, `新建 ${importResult.report.created.length} · 合并 ${importResult.report.merged.length} · 跳过 ${importResult.report.skipped.length} · 替换 ${importResult.report.replaced.length} · 拒绝 ${importResult.report.rejected.length}`),
                h('div', { className: 'dshmem-meta' }, `画像：新增 ${importResult.report.profileAdded} · 跳过 ${importResult.report.profileSkipped}${importResult.report.profileReplaced ? ' · 已整块替换' : ''} · 补建条目 ${importResult.report.entriesBuilt.length} · 重映射 ${importResult.report.remapped.length}`),
                h('div', { className: importResult.audit.missingEntries + importResult.audit.orphanEntries === 0 ? 'dshmem-ok' : 'dshmem-warn' }, `契约校验：缺条目 ${importResult.audit.missingEntries} · 孤儿 ${importResult.audit.orphanEntries}`),
                ...importResult.report.rejected.map((row, index) => h('div', { className: 'dshmem-warn', key: `rej-${index}` }, `拒绝 ${row.sessionId}：${row.reason}`)),
                h('div', { className: 'dshmem-bar' },
                  h('button', { className: 'dshmem-btn dshmem-del', onClick: () => void rollbackTransfer(importResult.snapshot), disabled: transferBusy }, '回滚本次导入'),
                ),
              ),
        ),

        h(
          'section',
          { className: 'dshmem-sec' },
          h('header', null, h('h4', null, '导入快照'), h('span', { className: 'dshmem-meta' }, '可回滚；写入前生成')),
          (snapshots ?? []).length === 0
            ? h('div', { className: 'dshmem-empty' }, snapshots === null ? '（正在读取…）' : '（暂无快照）')
            : (snapshots ?? []).map((row) => h(
                'div',
                { className: 'dshmem-row', key: row.snapshot },
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', null, row.snapshot),
                  h('div', { className: 'dshmem-meta' }, `${row.at === null ? '—' : new Date(row.at).toLocaleString()} · ${row.files} 个文件 · 含 ${row.sessions} 个会话 · 新建 ${row.created}`),
                ),
                row.rollbackable
                  ? h('button', { className: 'dshmem-btn', onClick: () => void rollbackTransfer(row.snapshot), disabled: transferBusy }, '回滚')
                  : h('span', { className: 'dshmem-meta' }, '不可回滚（无 manifest）'),
              )),
        ),
      )

      const pendingMemoryIds = new Set(memoryRemovals.map((row) => row.memoryId))
      const pendingSessionIds = new Set(sessionRemovals)

      const sessionsBody = h(
        'div',
        null,
        h(
          'section',
          { className: 'dshmem-sec' },
          h('header', null, h('h4', null, '会话记忆'), h('span', { className: 'dshmem-meta' }, sessionStatus)),
          h(
            'div',
            { className: 'dshmem-bar' },
            h('button', { className: 'dshmem-btn', onClick: () => void loadSessions() }, '刷新列表'),
            h(
              'span',
              { className: pendingMemoryIds.size + pendingSessionIds.size > 0 ? 'dshmem-warn' : 'dshmem-meta' },
              `待删除：${memoryRemovals.length} 条记忆 / ${sessionRemovals.length} 个会话（点底部「保存修改」提交，删除前请确认）`,
            ),
          ),
          h(
            'div',
            { className: 'dshmem-split' },
            h(
              'div',
              { className: 'dshmem-list' },
              sessionList === null
                ? h('div', { className: 'dshmem-empty' }, '（尚未加载）')
                : sessionList.map((row) =>
                h(
                  'div',
                  {
                    className: `dshmem-row${sessionDetail !== null && sessionDetail.sessionId === row.sessionId ? ' sel' : ''}`,
                    key: row.sessionId,
                  },
                  h(
                    'button',
                    {
                      className: `dshmem-btn${sessionDetail !== null && sessionDetail.sessionId === row.sessionId ? ' primary' : ''}`,
                      onClick: () => void loadSession(row.sessionId),
                    },
                    '查看',
                  ),
                  h(
                    'div',
                    { style: { flex: 1, minWidth: 0 } },
                    h('div', null, row.title === null ? '（无标题）' : row.title),
                    h(
                      'div',
                      { className: 'dshmem-meta' },
                      `${row.sessionId} · ${row.count} 条 · ${(row.bytes / 1024).toFixed(1)} KB · ${row.updatedAt === null ? '—' : new Date(row.updatedAt).toLocaleString()}`,
                    ),
                  ),
                  pendingSessionIds.has(row.sessionId)
                    ? h('span', { className: 'dshmem-warn' }, '待删除')
                    : h('button', { className: 'dshmem-btn dshmem-del', onClick: () => queueSessionRemoval(row.sessionId) }, '删除整会话'),
                ),
              ),
            ),
            h(
              'div',
              { className: 'dshmem-detail' },
              sessionDetail === null
                ? h('div', { className: 'dshmem-empty' }, '点左侧「查看」在此显示该会话的记忆')
                : h(
              'div',
              null,
              h(
                'header',
                null,
                h('h4', null, `记忆明细 · ${sessionDetail.memories.length} 条`),
                h('span', { className: 'dshmem-meta' }, sessionDetail.sessionId),
              ),
              h(
                'div',
                { className: 'dshmem-bar' },
                h(
                  'button',
                  {
                    className: 'dshmem-btn primary',
                    onClick: () => void makeSessionDraft(sessionDetail.sessionId),
                    // 单条也需要整理：合并式保存会把新事实追加进这一条，久了就该压缩重写。
                    disabled: dreamBusy || sessionDetail.memories.length === 0,
                  },
                  dreamBusy ? '生成中…' : '整理该会话（模型压缩）',
                ),
                h(
                  'button',
                  {
                    className: 'dshmem-btn',
                    onClick: () => {
                      const content = sessionDetail.memories[0]?.content ?? ''
                      const entry = (draft.global ?? []).find((row) => row.sessionId === sessionDetail.sessionId)
                      setRewriteDraft(content)
                      setRewriteKeyPoint(typeof entry?.keyPoints === 'string' ? entry.keyPoints : '')
                      setRewriteArm(false)
                      setSessionDraftStatus(`将重写该会话的唯一一条记忆（当前 ${Array.from(content).length} 字）`)
                    },
                    disabled: dreamBusy || sessionDetail.memories.length === 0,
                  },
                  '重写这条',
                ),
                sessionDetail.memories.length > 1
                  ? h(
                  'button',
                  {
                    className: 'dshmem-btn',
                    onClick: async () => {
                      setSessionDraftStatus('正在折叠…')
                      const result = await api('POST', { ops: [{ op: 'session.collapse', sessionId: sessionDetail.sessionId }] })
                      if (result.ok !== true) {
                        setSessionDraftStatus(`折叠被拒：${result.message || result.code}`)
                        return
                      }
                      setState({ phase: 'ready', view: result })
                      setDraft(draftOf(result))
                      setSessionDraftStatus((result.actions ?? []).join('；') || '已是单条')
                      void loadSessions()
                      void loadSession(sessionDetail.sessionId)
                    },
                    disabled: dreamBusy,
                  },
                  `折叠为一条（不调用模型，当前 ${sessionDetail.memories.length} 条）`,
                )
                  : null,
                h('span', { className: 'dshmem-meta' }, '合并同主题、删除重复与已被推翻/过时的内容；应用前自动快照，可回滚'),
              ),
              sessionDraftStatus.length === 0 ? null : h('div', { className: 'dshmem-meta' }, sessionDraftStatus),
              rewriteDraft === null
                ? null
                : h(
                    'div',
                    { className: 'dshmem-entry' },
                    h('div', { className: 'dshmem-meta' }, `重写为（当前 ${Array.from(rewriteDraft).length} 字，上限 16000）`),
                    h('textarea', {
                      value: rewriteDraft,
                      rows: 10,
                      style: { width: '100%' },
                      onChange: (event) => setRewriteDraft(event.target.value),
                    }),
                    h(
                      'div',
                      { className: 'dshmem-field' },
                      h('label', null, '索引摘要（keyPoint，留空自动推导）'),
                      h('input', {
                        value: rewriteKeyPoint,
                        onChange: (event) => setRewriteKeyPoint(event.target.value),
                      }),
                    ),
                    h(
                      'div',
                      { className: 'dshmem-bar' },
                      h('button', {
                        className: rewriteArm ? 'dshmem-btn dshmem-del' : 'dshmem-btn primary',
                        onClick: () => void submitRewrite(sessionDetail.sessionId),
                        disabled: dreamBusy || rewriteDraft.trim().length === 0,
                      }, rewriteArm ? '确认重写' : '重写'),
                      h('button', {
                        className: 'dshmem-btn',
                        onClick: () => { setRewriteDraft(null); setRewriteKeyPoint(''); setRewriteArm(false); setSessionDraftStatus('已取消重写') },
                        disabled: dreamBusy,
                      }, '取消'),
                    ),
                  ),
              sessionDraft === null
                ? null
                : h(
                    'div',
                    { className: 'dshmem-sec' },
                    h(
                      'header',
                      null,
                      h('h4', null, '会话整理建议'),
                      h('span', { className: 'dshmem-meta' }, `${sessionDraft.target.provider}/${sessionDraft.target.model}${sessionDraft.target.reasoningEffort === null ? '' : ` · ${sessionDraft.target.reasoningEffort}`}`),
                    ),
                    h(
                      'table',
                      { className: 'dshmem-tbl' },
                      h('thead', null, h('tr', null, h('th', null, '指标'), h('th', null, '整理前 → 后'))),
                      h(
                        'tbody',
                        null,
                        h('tr', null, h('td', null, '记忆条数'), h('td', null, `${sessionDraft.evaluation.counts.beforeMemories} → ${sessionDraft.evaluation.counts.afterMemories}`)),
                        h('tr', null, h('td', null, '字符'), h('td', null, `${sessionDraft.evaluation.metrics.before.total.chars} → ${sessionDraft.evaluation.metrics.after.total.chars}`)),
                        h('tr', null, h('td', null, '字节'), h('td', null, `${sessionDraft.evaluation.metrics.before.total.bytes} → ${sessionDraft.evaluation.metrics.after.total.bytes}`)),
                        h('tr', null, h('td', null, '估算 tokens'), h('td', null, `${sessionDraft.evaluation.metrics.before.total.tokens} → ${sessionDraft.evaluation.metrics.after.total.tokens}`)),
                      ),
                    ),
                    h(
                      'div',
                      { className: 'dshmem-meta' },
                      `由 ${sessionDraft.evaluation.counts.beforeMemories} 条合成 1 条：新增 0 条、合并 ${absorbedCount} 个来源、删除过时或被推翻的旧值`,
                    ),
                    h(
                      'div',
                      { className: 'dshmem-entry' },
                      h('div', { className: 'dshmem-meta' }, '建议内容（应用后成为该会话唯一的记忆）'),
                      h(
                        'div',
                        { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '260px', overflow: 'auto' } },
                        proposedText.length === 0 ? '（模型未返回 content）' : proposedText,
                      ),
                    ),
                    absorbedCount > 0
                      ? h(
                          'div',
                          { className: 'dshmem-meta' },
                          `被合并的来源 ${absorbedCount} 条：${sessionDraft.evaluation.removed.map((r) => r.title.replace(/\s+/g, ' ').slice(0, 34)).join('；')}`,
                        )
                      : null,
                    sessionDraft.evaluation.lostCritical.length > 0
                      ? h('div', { className: 'dshmem-warn' }, `随丢弃一并移除的标识：${sessionDraft.evaluation.lostCritical.slice(0, 6).join('、')}（会话整理允许丢弃过时内容；不认可就丢弃本次建议）`)
                      : h('div', { className: 'dshmem-ok' }, '未丢失标识'),
                    sessionDraft.evaluation.regression
                      ? h('div', { className: 'dshmem-warn' }, '⚠ 体积未下降，将被拒绝应用')
                      : null,
                    h(
                      'div',
                      { className: 'dshmem-bar' },
                      h(
                        'button',
                        {
                          className: 'dshmem-btn primary',
                          onClick: () => void applySessionDraft(),
                          disabled: dreamBusy || sessionDraft.evaluation.regression,
                        },
                        '应用',
                      ),
                      h('button', { className: 'dshmem-btn', onClick: () => void discardSessionDraft(), disabled: dreamBusy }, '丢弃'),
                      h('button', { className: 'dshmem-btn', onClick: () => void makeSessionDraft(sessionDetail.sessionId), disabled: dreamBusy }, '重新生成'),
                    ),
                  ),
              sessionDetail.memories.length === 0
                ? h('div', { className: 'dshmem-empty' }, '（空）')
                : sessionDetail.memories.map((memory) =>
                    h(
                      'div',
                      { className: 'dshmem-entry', key: memory.id },
                      h(
                        'div',
                        { className: 'dshmem-meta' },
                        `${memory.category} · ${memory.createdAt === null ? '—' : new Date(memory.createdAt).toLocaleString()} · ${String(memory.id).slice(0, 8)}`,
                      ),
                      h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, memory.content),
                      h(
                        'div',
                        { className: 'dshmem-bar' },
                        h('span', { style: { flex: 1 } }),
                        pendingMemoryIds.has(memory.id)
                          ? h('span', { className: 'dshmem-warn' }, '待删除')
                          : h('button', { className: 'dshmem-btn dshmem-del', onClick: () => queueMemoryRemoval(sessionDetail.sessionId, memory.id) }, '删除该条'),
                      ),
                    ),
                  ),
              ),
            ),
          ),
        ),
      )

      return h(
        'div',
        { className: 'dshmem' },
        header,
        tab === 'profile'
          ? profileBody
          : tab === 'global'
            ? globalBody
            : tab === 'inject'
              ? injectBody
              : tab === 'sessions'
                ? sessionsBody
                : tab === 'transfer'
                  ? transferBody
                  : tidyBody,
        h(
          'div',
          { className: 'dshmem-bar' },
          h('button', { className: 'dshmem-btn primary', onClick: () => void save(), disabled: busy || !dirty }, busy ? '保存中…' : '保存修改'),
          h('span', { className: dirty ? 'dshmem-ok' : 'dshmem-meta' }, dirty ? '有未保存的改动' : '无未保存改动'),
          h('span', { style: { flex: 1 } }),
          h('span', { className: 'dshmem-ok' }, status),
        ),
        h('div', { className: 'dshmem-meta' }, `存储：${view.root}（JSON 为唯一事实源；保存后写入纳入与模型 save_memory 相同的串行锁）`),
      )
    }

    /* ============================ v3 panel (redesign) ============================ */
    // The v3 four-layer "memory studio": dashboard + per-layer explorer + dream
    // review + settings/data. Styled with DSH theme tokens so it follows the
    // host's light/dark theme; the legacy v2 page below stays as a rollback UI.
    const V3_BRIDGE = '/api/dsh-structured-memory-v3'
    const V3_STYLE_ID = 'dsh-structured-memory-v3-style'
    const V3_CSS = [
      '.dsv{--dsv-bg:var(--dsw-alias-bg-base,#ffffff);--dsv-panel:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.065));--dsv-panel-2:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.11));--dsv-border:var(--dsw-alias-border-l1,rgba(127,127,127,.24));--dsv-border-strong:var(--dsw-alias-border-l2,rgba(127,127,127,.42));--dsv-text:var(--dsw-alias-label-primary,#1f2328);--dsv-muted:var(--dsw-alias-label-secondary,#667085);--dsv-faint:var(--dsw-alias-label-tertiary,#98a2b3);--dsv-accent:var(--dsw-alias-brand-primary,#3b82f6);--dsv-ok:var(--dsw-alias-state-success-primary,#12b76a);--dsv-warn:var(--dsw-alias-state-warn-primary,#f79009);--dsv-err:var(--dsw-alias-state-error-primary,#f04438);--dsv-info:var(--dsw-alias-state-business-primary,#2e90fa);--dsv-l1:#64748b;--dsv-l2:#0d9488;--dsv-l3:#d97706;--dsv-l4:#7c3aed;display:flex;flex-direction:column;gap:12px;width:100%;max-width:1180px;margin:0 auto;color:var(--dsv-text);font-family:inherit;font-size:13px;line-height:1.55;box-sizing:border-box}',
      '.dsv *,.dsv *::before,.dsv *::after{box-sizing:border-box}',
      '.dsv button{font-family:inherit}',
      '.dsv-hero{position:relative;overflow:hidden;border:1px solid var(--dsv-border);border-radius:16px;padding:18px 20px 14px;background:var(--dsv-panel);background:linear-gradient(135deg,color-mix(in srgb,var(--dsv-accent) 11%,var(--dsv-panel)) 0%,var(--dsv-panel) 52%,color-mix(in srgb,var(--dsv-l4) 9%,var(--dsv-panel)) 100%)}',
      '.dsv-hero::after{content:"";position:absolute;right:-70px;top:-90px;width:240px;height:240px;border-radius:50%;background:radial-gradient(circle,color-mix(in srgb,var(--dsv-accent) 18%,transparent) 0%,transparent 68%);pointer-events:none}',
      '.dsv-hero-main{position:relative;display:flex;justify-content:space-between;align-items:flex-start;gap:14px;flex-wrap:wrap}',
      '.dsv-brand{display:flex;align-items:center;gap:12px;min-width:0}',
      '.dsv-logo{flex:0 0 auto;width:42px;height:42px;border-radius:12px;display:flex;align-items:center;justify-content:center;color:#fff;background:linear-gradient(135deg,var(--dsv-l2),var(--dsv-l3) 48%,var(--dsv-l4));box-shadow:0 6px 16px color-mix(in srgb,var(--dsv-l4) 25%,transparent)}',
      '.dsv-title{font-size:20px;font-weight:700;letter-spacing:-.01em;line-height:1.25;display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dsv-ver{font-size:10.5px;font-weight:650;padding:2px 8px;border-radius:999px;background:color-mix(in srgb,var(--dsv-accent) 13%,transparent);color:var(--dsv-accent);border:1px solid color-mix(in srgb,var(--dsv-accent) 30%,transparent);letter-spacing:.02em}',
      '.dsv-sub{font-size:12px;color:var(--dsv-muted);margin-top:3px}',
      '.dsv-hero-side{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-top:3px}',
      '.dsv-tabs{position:relative;display:flex;gap:4px;flex-wrap:wrap;margin-top:14px}',
      '.dsv-tab{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 11px;border:1px solid transparent;border-radius:9px;background:transparent;color:var(--dsv-muted);font:inherit;font-size:12.5px;cursor:pointer;transition:background .12s,color .12s,border-color .12s;white-space:nowrap}',
      '.dsv-tab:hover{color:var(--dsv-text);background:var(--dsv-panel-2)}',
      '.dsv-tab[data-on="1"]{color:var(--dsv-text);background:var(--dsv-bg);border-color:var(--dsv-border);box-shadow:0 1px 4px rgba(0,0,0,.08);font-weight:650}',
      '.dsv-tab-badge{min-width:17px;height:17px;padding:0 4px;border-radius:999px;background:var(--dsv-panel-2);color:var(--dsv-muted);font-size:10px;line-height:17px;text-align:center;font-variant-numeric:tabular-nums}',
      '.dsv-tab[data-on="1"] .dsv-tab-badge{background:color-mix(in srgb,var(--dsv-accent) 14%,transparent);color:var(--dsv-accent)}',
      '.dsv-tab-badge[data-tone="warn"]{background:color-mix(in srgb,var(--dsv-warn) 18%,transparent);color:var(--dsv-warn)}',
      '.dsv-alert{display:flex;align-items:flex-start;gap:10px;border:1px solid var(--dsv-border);border-radius:12px;padding:11px 13px;font-size:12.5px;line-height:1.55;background:var(--dsv-panel)}',
      '.dsv-alert .dsv-alert-body{flex:1;min-width:0}',
      '.dsv-alert.warn{border-color:color-mix(in srgb,var(--dsv-warn) 42%,var(--dsv-border));background:color-mix(in srgb,var(--dsv-warn) 9%,var(--dsv-panel))}',
      '.dsv-alert.err{border-color:color-mix(in srgb,var(--dsv-err) 42%,var(--dsv-border));background:color-mix(in srgb,var(--dsv-err) 8%,var(--dsv-panel));color:var(--dsv-err)}',
      '.dsv-alert.ok{border-color:color-mix(in srgb,var(--dsv-ok) 38%,var(--dsv-border));background:color-mix(in srgb,var(--dsv-ok) 8%,var(--dsv-panel))}',
      '.dsv-alert.info{border-color:color-mix(in srgb,var(--dsv-info) 38%,var(--dsv-border));background:color-mix(in srgb,var(--dsv-info) 8%,var(--dsv-panel))}',
      '.dsv-alert-title{font-weight:650;margin-bottom:2px}',
      '.dsv-alert-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}',
      '.dsv-toast{display:flex;align-items:flex-start;gap:8px;border-radius:10px;padding:8px 11px;font-size:12px;line-height:1.5}',
      '.dsv-toast.ok{background:color-mix(in srgb,var(--dsv-ok) 10%,transparent);color:var(--dsv-ok);border:1px solid color-mix(in srgb,var(--dsv-ok) 30%,transparent)}',
      '.dsv-toast.err{background:color-mix(in srgb,var(--dsv-err) 9%,transparent);color:var(--dsv-err);border:1px solid color-mix(in srgb,var(--dsv-err) 32%,transparent)}',
      '.dsv-card{border:1px solid var(--dsv-border);border-radius:14px;background:var(--dsv-panel);padding:14px 16px;min-width:0}',
      '.dsv-card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;flex-wrap:wrap}',
      '.dsv-card-title{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:650;letter-spacing:.01em}',
      '.dsv-card-title svg{opacity:.7}',
      '.dsv-card-sub{font-size:11.5px;color:var(--dsv-muted)}',
      '.dsv-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}',
      '.dsv-kpi{position:relative;overflow:hidden;display:block;width:100%;text-align:left;border:1px solid var(--dsv-border);border-radius:14px;background:var(--dsv-panel);color:inherit;font:inherit;padding:13px 14px 12px 16px;cursor:pointer;transition:transform .12s,box-shadow .12s,border-color .12s;--kpi-color:var(--dsv-accent);--kpi-soft:color-mix(in srgb,var(--kpi-color) 12%,transparent)}',
      '.dsv-kpi:hover{transform:translateY(-1px);border-color:color-mix(in srgb,var(--kpi-color) 55%,var(--dsv-border));box-shadow:0 8px 20px rgba(0,0,0,.10)}',
      '.dsv-kpi::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--kpi-color)}',
      '.dsv-kpi-top{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsv-muted);letter-spacing:.03em}',
      '.dsv-kpi-num{font-size:26px;font-weight:700;line-height:1.15;margin:6px 0 1px;font-variant-numeric:tabular-nums;letter-spacing:-.02em}',
      '.dsv-kpi-num small{font-size:12px;font-weight:500;color:var(--dsv-faint);margin-left:3px}',
      '.dsv-kpi-meta{font-size:11.5px;color:var(--dsv-muted)}',
      '.dsv-kpi-bar{display:flex;height:4px;border-radius:999px;overflow:hidden;background:var(--dsv-panel-2);margin-top:9px;gap:1px}',
      '.dsv-kpi-bar span{display:block;height:100%;border-radius:999px}',
      '.dsv-ltag{display:inline-flex;align-items:center;justify-content:center;min-width:24px;height:18px;padding:0 5px;border-radius:5px;font-size:10px;font-weight:700;letter-spacing:.03em;color:#fff;background:var(--dsv-l1)}',
      '.dsv-ltag[data-layer="detail"]{background:var(--dsv-l1)}',
      '.dsv-ltag[data-layer="key"]{background:var(--dsv-l2)}',
      '.dsv-ltag[data-layer="experience"]{background:var(--dsv-l3)}',
      '.dsv-ltag[data-layer="capability"]{background:var(--dsv-l4)}',
      '.dsv-chip{display:inline-flex;align-items:center;gap:4px;padding:1px 8px;border-radius:999px;border:1px solid var(--dsv-border);background:transparent;color:var(--dsv-muted);font-size:10.5px;line-height:1.65;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis;vertical-align:middle}',
      '.dsv-chip.ok{color:var(--dsv-ok);border-color:color-mix(in srgb,var(--dsv-ok) 34%,transparent);background:color-mix(in srgb,var(--dsv-ok) 9%,transparent)}',
      '.dsv-chip.warn{color:var(--dsv-warn);border-color:color-mix(in srgb,var(--dsv-warn) 34%,transparent);background:color-mix(in srgb,var(--dsv-warn) 10%,transparent)}',
      '.dsv-chip.err{color:var(--dsv-err);border-color:color-mix(in srgb,var(--dsv-err) 34%,transparent);background:color-mix(in srgb,var(--dsv-err) 9%,transparent)}',
      '.dsv-chip.info{color:var(--dsv-info);border-color:color-mix(in srgb,var(--dsv-info) 34%,transparent);background:color-mix(in srgb,var(--dsv-info) 9%,transparent)}',
      '.dsv-chip.accent{color:var(--dsv-accent);border-color:color-mix(in srgb,var(--dsv-accent) 36%,transparent);background:color-mix(in srgb,var(--dsv-accent) 9%,transparent)}',
      '.dsv-chip.solid{background:var(--dsv-panel-2);color:var(--dsv-text);border-color:transparent}',
      '.dsv-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:28px;padding:0 10px;border:1px solid var(--dsv-border);border-radius:8px;background:var(--dsv-bg);color:var(--dsv-text);font:inherit;font-size:12px;line-height:1;cursor:pointer;transition:background .12s,border-color .12s,color .12s,filter .12s;white-space:nowrap;text-decoration:none}',
      '.dsv-btn:hover{background:var(--dsv-panel-2);border-color:var(--dsv-border-strong)}',
      '.dsv-btn:disabled{opacity:.45;cursor:default;pointer-events:none}',
      '.dsv-btn:focus-visible,.dsv-tab:focus-visible,.dsv-kpi:focus-visible,.dsv-item:focus-visible,.dsv-seg-opt:focus-visible,.dsv-input:focus-visible,.dsv-select:focus-visible,.dsv-textarea:focus-visible,.dsv-toggle:focus-visible{outline:2px solid var(--dsv-accent);outline-offset:1px}',
      '.dsv-btn.primary{background:var(--dsv-accent);border-color:var(--dsv-accent);color:#fff}',
      '.dsv-btn.primary:hover{filter:brightness(.94);background:var(--dsv-accent)}',
      '.dsv-btn.soft{background:color-mix(in srgb,var(--dsv-accent) 10%,var(--dsv-bg));border-color:color-mix(in srgb,var(--dsv-accent) 30%,transparent);color:var(--dsv-accent)}',
      '.dsv-btn.ghost{border-color:transparent;background:transparent;color:var(--dsv-muted)}',
      '.dsv-btn.ghost:hover{color:var(--dsv-text);background:var(--dsv-panel-2)}',
      '.dsv-btn.danger{color:var(--dsv-err);border-color:color-mix(in srgb,var(--dsv-err) 34%,transparent);background:transparent}',
      '.dsv-btn.danger:hover{background:color-mix(in srgb,var(--dsv-err) 9%,transparent)}',
      '.dsv-btn.sm{height:24px;padding:0 7px;font-size:11px;border-radius:7px}',
      '.dsv-input,.dsv-select,.dsv-textarea{font:inherit;font-size:12.5px;color:var(--dsv-text);background:var(--dsv-bg);border:1px solid var(--dsv-border);border-radius:8px;padding:5px 9px;outline:none;min-width:0;transition:border-color .12s,box-shadow .12s}',
      '.dsv-input:focus,.dsv-select:focus,.dsv-textarea:focus{border-color:var(--dsv-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsv-accent) 17%,transparent)}',
      '.dsv-input::placeholder,.dsv-textarea::placeholder{color:var(--dsv-faint)}',
      '.dsv-textarea{resize:vertical;width:100%;line-height:1.5;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}',
      '.dsv-grid-2{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,.85fr);gap:12px;align-items:start}',
      '.dsv-grid-2.even{grid-template-columns:repeat(2,minmax(0,1fr))}',
      '.dsv-stack{display:flex;flex-direction:column;gap:12px;min-width:0}',
      '.dsv-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
      '.dsv-spacer{flex:1 1 auto}',
      '.dsv-muted{color:var(--dsv-muted)}',
      '.dsv-faint{color:var(--dsv-faint)}',
      '.dsv-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;letter-spacing:-.01em}',
      '.dsv-sep{height:1px;background:var(--dsv-border);border:0;margin:10px 0}',
      '.dsv-pre{margin:0;padding:9px 10px;border-radius:9px;background:var(--dsv-bg);border:1px solid var(--dsv-border);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;max-height:260px;overflow:auto;color:var(--dsv-muted)}',
      '.dsv-injection-bar{display:flex;height:10px;border-radius:999px;overflow:hidden;background:var(--dsv-panel-2);gap:2px;margin:8px 0 10px}',
      '.dsv-injection-bar span{display:block;height:100%}',
      '.dsv-legend{display:flex;flex-direction:column;gap:5px}',
      '.dsv-legend-row{display:flex;align-items:center;gap:8px;font-size:12px}',
      '.dsv-dot{width:8px;height:8px;border-radius:3px;flex:0 0 auto}',
      '.dsv-legend-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsv-legend-num{font-variant-numeric:tabular-nums;color:var(--dsv-muted);font-size:11.5px;text-align:right;white-space:nowrap}',
      '.dsv-meter{height:6px;border-radius:999px;background:var(--dsv-panel-2);overflow:hidden}',
      '.dsv-meter>span{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,var(--dsv-accent),var(--dsv-l4))}',
      '.dsv-timeline{display:flex;flex-direction:column}',
      '.dsv-tl-item{display:flex;gap:10px;padding:6px 0;position:relative}',
      '.dsv-tl-item+.dsv-tl-item{border-top:1px dashed var(--dsv-border)}',
      '.dsv-tl-rev{flex:0 0 46px;font-size:11px;font-weight:650;color:var(--dsv-accent);font-variant-numeric:tabular-nums}',
      '.dsv-tl-body{flex:1;min-width:0;font-size:12px}',
      '.dsv-tl-meta{font-size:10.5px;color:var(--dsv-faint);margin-top:1px}',
      '.dsv-browser{display:grid;grid-template-columns:minmax(250px,360px) minmax(0,1fr);gap:12px;align-items:start}',
      '.dsv-list{display:flex;flex-direction:column;gap:6px;max-height:min(68vh,660px);overflow:auto;padding:1px 3px 1px 1px}',
      '.dsv-item{position:relative;display:block;width:100%;text-align:left;font:inherit;color:inherit;border:1px solid var(--dsv-border);border-radius:11px;background:var(--dsv-bg);padding:9px 11px 9px 14px;cursor:pointer;transition:border-color .12s,background .12s,box-shadow .12s;--item-color:var(--dsv-accent)}',
      '.dsv-item::before{content:"";position:absolute;left:0;top:9px;bottom:9px;width:3px;border-radius:0 3px 3px 0;background:var(--item-color);opacity:.55}',
      '.dsv-item:hover{border-color:var(--dsv-border-strong);background:var(--dsv-panel-2)}',
      '.dsv-item[data-sel="1"]{border-color:color-mix(in srgb,var(--dsv-accent) 55%,var(--dsv-border));background:color-mix(in srgb,var(--dsv-accent) 7%,var(--dsv-bg));box-shadow:0 0 0 1px color-mix(in srgb,var(--dsv-accent) 22%,transparent)}',
      '.dsv-item-meta{display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:10.5px;color:var(--dsv-faint);margin-bottom:2px}',
      '.dsv-item-title{font-size:12.8px;font-weight:600;line-height:1.4;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      '.dsv-item-snippet{font-size:11.5px;color:var(--dsv-muted);margin-top:3px;line-height:1.5;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      '.dsv-detail{border:1px solid var(--dsv-border);border-radius:14px;background:var(--dsv-panel);padding:14px 16px;min-height:240px;min-width:0}',
      '.dsv-detail-title{font-size:15px;font-weight:650;line-height:1.45;overflow-wrap:anywhere;margin:5px 0 6px}',
      '.dsv-content{font-size:12.8px;line-height:1.75;white-space:pre-wrap;overflow-wrap:anywhere}',
      '.dsv-kv{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px 14px;font-size:11.5px;margin-top:4px}',
      '.dsv-kv-item{display:flex;gap:5px;min-width:0}',
      '.dsv-kv-label{color:var(--dsv-faint);flex:0 0 auto;white-space:nowrap}',
      '.dsv-kv-val{color:var(--dsv-muted);overflow-wrap:anywhere;min-width:0}',
      '.dsv-section{margin-top:14px;min-width:0}',
      '.dsv-section-title{display:flex;align-items:center;gap:6px;font-size:10.5px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--dsv-faint);margin-bottom:6px}',
      '.dsv-evidence{border:1px solid var(--dsv-border);border-radius:10px;padding:8px 10px;background:var(--dsv-bg);margin-bottom:6px;min-width:0}',
      '.dsv-evidence-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:3px;font-size:10.5px;color:var(--dsv-faint)}',
      '.dsv-evidence-title{font-size:12px;font-weight:600;margin-bottom:2px;overflow-wrap:anywhere}',
      '.dsv-evidence-text{font-size:12px;line-height:1.6;color:var(--dsv-muted);white-space:pre-wrap;overflow-wrap:anywhere}',
      '.dsv-quote{margin-top:4px;padding-left:8px;border-left:2px solid color-mix(in srgb,var(--dsv-accent) 45%,transparent);font-size:11.5px;color:var(--dsv-muted);white-space:pre-wrap;overflow-wrap:anywhere}',
      '.dsv-actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:12px}',
      '.dsv-actions+.dsv-actions{padding-top:10px;border-top:1px dashed var(--dsv-border)}',
      '.dsv-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;text-align:center;padding:30px 16px;color:var(--dsv-muted);font-size:12px}',
      '.dsv-empty-icon{width:38px;height:38px;border-radius:12px;display:flex;align-items:center;justify-content:center;background:var(--dsv-panel-2);color:var(--dsv-muted);margin-bottom:2px}',
      '.dsv-empty-title{font-size:13px;font-weight:650;color:var(--dsv-text)}',
      '.dsv-empty-hint{max-width:420px;line-height:1.6;font-size:11.5px;color:var(--dsv-muted)}',
      '.dsv-dream-grid{display:grid;grid-template-columns:minmax(270px,370px) minmax(0,1fr);gap:12px;align-items:start}',
      '.dsv-op{border:1px solid var(--dsv-border);border-radius:10px;background:var(--dsv-bg);padding:9px 10px;margin-bottom:6px;display:flex;gap:8px;align-items:flex-start;transition:border-color .12s}',
      '.dsv-op[data-picked="1"]{border-color:color-mix(in srgb,var(--dsv-accent) 40%,var(--dsv-border))}',
      '.dsv-op-body{flex:1;min-width:0}',
      '.dsv-op-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px}',
      '.dsv-op-type{font-size:10px;font-weight:700;padding:1px 6px;border-radius:5px;background:var(--dsv-panel-2);color:var(--dsv-text);letter-spacing:.01em}',
      '.dsv-op-kv{display:grid;grid-template-columns:68px minmax(0,1fr);gap:3px 8px;font-size:11.5px;line-height:1.55}',
      '.dsv-op-kv dt{color:var(--dsv-faint)}',
      '.dsv-op-kv dd{margin:0;color:var(--dsv-text);overflow-wrap:anywhere;white-space:pre-wrap}',
      '.dsv-op-more{margin-top:5px;font-size:10.5px;color:var(--dsv-muted)}',
      '.dsv-op-more summary{cursor:pointer;outline:none}',
      '.dsv-op-diff{margin-top:6px;padding:6px 8px;border:1px solid var(--dsv-border);border-radius:8px;background:var(--dsv-panel-2);font-size:11px;line-height:1.55}',
      '.dsv-op-diff-title{font-weight:650;color:var(--dsv-muted);font-size:10.5px;margin-bottom:3px}',
      '.dsv-op-change{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:baseline;padding:2px 0}',
      '.dsv-op-change+.dsv-op-change{border-top:1px dashed var(--dsv-border)}',
      '.dsv-op-change-field{font-weight:650;color:var(--dsv-muted);min-width:58px}',
      '.dsv-op-change-before{color:var(--dsv-faint);overflow-wrap:anywhere}',
      '.dsv-op-change-after{color:var(--dsv-text);overflow-wrap:anywhere}',
      '.dsv-op-change-note{flex:1 1 100%;color:var(--dsv-faint);font-size:10.5px;overflow-wrap:anywhere}',
      '.dsv-op-diff-note{margin-top:5px;font-size:10.5px;color:var(--dsv-muted)}',
      '.dsv-table{display:flex;flex-direction:column;gap:0}',
      '.dsv-table-row{display:flex;align-items:center;gap:8px;padding:6px 0;border-top:1px dashed var(--dsv-border);font-size:11.5px;flex-wrap:wrap}',
      '.dsv-table-row:first-child{border-top:0}',
      '.dsv-settings-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start}',
      '.dsv-form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 12px}',
      '.dsv-form-grid.three{grid-template-columns:repeat(3,minmax(0,1fr))}',
      '.dsv-field{display:flex;flex-direction:column;gap:3px;min-width:0}',
      '.dsv-field>label{font-size:10.5px;color:var(--dsv-muted);letter-spacing:.01em}',
      '.dsv-field .dsv-input,.dsv-field .dsv-select{width:100%}',
      '.dsv-field-hint{font-size:10px;color:var(--dsv-faint);line-height:1.4}',
      '.dsv-toggle{position:relative;flex:0 0 auto;width:34px;height:20px;border-radius:999px;border:1px solid var(--dsv-border);background:var(--dsv-panel-2);cursor:pointer;padding:0;transition:background .15s,border-color .15s}',
      '.dsv-toggle::after{content:"";position:absolute;left:2px;top:2px;width:14px;height:14px;border-radius:50%;background:var(--dsv-bg);box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s}',
      '.dsv-toggle[data-on="1"]{background:var(--dsv-accent);border-color:var(--dsv-accent)}',
      '.dsv-toggle[data-on="1"]::after{transform:translateX(14px);background:#fff}',
      '.dsv-seg{display:flex;gap:6px;flex-wrap:wrap}',
      '.dsv-seg-opt{flex:1 1 120px;min-width:110px;text-align:left;font:inherit;color:inherit;border:1px solid var(--dsv-border);border-radius:10px;background:var(--dsv-bg);padding:8px 10px;cursor:pointer;transition:border-color .12s,background .12s}',
      '.dsv-seg-opt:hover{border-color:var(--dsv-border-strong)}',
      '.dsv-seg-opt[data-on="1"]{border-color:var(--dsv-accent);background:color-mix(in srgb,var(--dsv-accent) 8%,var(--dsv-bg));box-shadow:inset 0 0 0 1px var(--dsv-accent)}',
      '.dsv-seg-name{display:flex;align-items:center;gap:5px;font-size:12px;font-weight:650}',
      '.dsv-seg-desc{font-size:10.5px;line-height:1.45;color:var(--dsv-muted);margin-top:3px}',
      '.dsv-savebar{position:sticky;bottom:8px;z-index:5;display:flex;align-items:center;gap:8px;flex-wrap:wrap;border:1px solid color-mix(in srgb,var(--dsv-accent) 35%,var(--dsv-border));border-radius:12px;padding:8px 12px;background:var(--dsv-bg);box-shadow:0 6px 22px rgba(0,0,0,.14)}',
      '.dsv-spin{display:inline-block;width:12px;height:12px;border:2px solid var(--dsv-border);border-top-color:var(--dsv-accent);border-radius:50%;animation:dsvspin .8s linear infinite;vertical-align:-2px}',
      '@keyframes dsvspin{to{transform:rotate(360deg)}}',
      '.dsv-pagination{display:flex;align-items:center;gap:8px;justify-content:space-between;flex-wrap:wrap;margin-top:10px;font-size:11.5px;color:var(--dsv-muted)}',
      '.dsv-pagination .dsv-row{gap:6px}',
      '.dsv-pin{font-size:11px;color:var(--dsv-muted);margin-top:8px;line-height:1.5}',
      '.dsv-ev-chips{display:flex;gap:5px;flex-wrap:wrap;margin-bottom:6px}',
      '.dsv-kv .dsv-kv-item.wide{grid-column:1 / -1}',
      '@media (max-width:900px){.dsv-grid-2,.dsv-grid-2.even,.dsv-browser,.dsv-dream-grid,.dsv-settings-grid{grid-template-columns:minmax(0,1fr)}.dsv-list{max-height:42vh}.dsv-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '@media (max-width:560px){.dsv-hero{padding:14px 13px 11px}.dsv-title{font-size:17px}.dsv-kpis{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.dsv-form-grid,.dsv-form-grid.three,.dsv-kv{grid-template-columns:minmax(0,1fr)}.dsv-card,.dsv-detail{padding:11px 12px}}',
    ].join('\n')

    function ensureV3Style() {
      if (typeof document === 'undefined') return
      if (document.getElementById(V3_STYLE_ID) !== null) return
      const el = document.createElement('style')
      el.id = V3_STYLE_ID
      el.textContent = V3_CSS
      document.head.appendChild(el)
    }

    const V3_LAYER_META = {
      detail: { code: 'L1', name: '详细情报', color: 'var(--dsv-l1)', countKey: 'details', countLabel: '条', desc: '当时的观察、决定、失败与结果——带出处的一手证据，追加式写入，不被整理改写。' },
      key: { code: 'L2', name: '关键信息', color: 'var(--dsv-l2)', countKey: 'keys', countLabel: '条', desc: '现在仍然成立的原子事实、偏好与约束；去重、可冲突、可失效。' },
      experience: { code: 'L3', name: '持续经验', color: 'var(--dsv-l3)', countKey: 'experiences', countLabel: '条', desc: '在什么条件下什么做法有效或无效——有情境、有结果、有边界。' },
      capability: { code: 'L4', name: '泛化能力', color: 'var(--dsv-l4)', countKey: 'capabilities', countLabel: '条', desc: '从跨情境经验中抽象出的原则、检查表和可执行流程。' },
    }
    const V3_LAYERS = ['detail', 'key', 'experience', 'capability']
    const V3_STATUS_LABEL = {
      active: '生效中', candidate: '候选', contested: '有争议', superseded: '已被取代', expired: '已过期',
      rejected: '已拒绝', archived: '已归档', recorded: '已记录', corrected: '已纠正', partial: '部分接受',
    }
    const V3_STATUS_TONE = {
      active: 'ok', recorded: 'ok', candidate: 'info', corrected: 'info', contested: 'warn', expired: 'warn',
      superseded: 'muted', rejected: 'muted', archived: 'muted', partial: 'warn',
    }
    const V3_DETAIL_KIND_LABEL = {
      observation: '观察', decision: '决定', constraint: '约束', failure: '失败', outcome: '结果',
      correction: '纠正', artifact: '产物', 'operator-note': '人工笔记', checkpoint: '压缩检查点',
    }
    const V3_KEY_KIND_LABEL = { fact: '事实', preference: '偏好', decision: '决定', constraint: '约束', state: '状态', profile: '画像' }
    const V3_PROFILE_LABEL = { identity: '身份', work: '工作', personal: '个人', technical: '技术', style: '风格' }
    const V3_SCOPE_LABEL = { global: '全局', workspace: '工作区', project: '项目', unscoped: '未定范围' }
    const V3_TRUST_LABEL = { trusted: '可信', standard: '标准', untrusted: '不可信' }
    const V3_STAGE_LABEL = {
      integrate: '整合 L1 → L2', distill: '提炼 L2 → L3', generalize: '泛化 L3 → L4', maintain: '维护扫描',
    }
    const V3_STAGE_TONE = { integrate: 'info', distill: 'warn', generalize: 'accent', maintain: 'muted' }
    const V3_JOB_STATUS_LABEL = {
      running: '运行中', applied: '已应用', awaiting_review: '待复核', failed: '失败', rejected: '已拒绝',
      rolled_back: '已回滚', blocked_no_model: '缺模型', paused_budget: '预算暂停', skipped: '跳过', queued: '排队中',
    }
    const V3_JOB_STATUS_TONE = {
      running: 'info', applied: 'ok', awaiting_review: 'warn', failed: 'err', rejected: 'muted',
      rolled_back: 'muted', blocked_no_model: 'warn', paused_budget: 'warn', skipped: 'muted', queued: 'muted',
    }
    const V3_REASON_LABEL = {
      'conservative-step-confirmation': 'conservative 模式需逐步确认',
      'l4-no-migration-validation': 'L4 尚无成功迁移验证',
      'checkpoint-only-evidence': '仅有 checkpoint 证据',
      'untrusted-evidence': '来源不可信',
      'low-confidence': '证据强度不足',
      'unresolved-conflict': '存在未解冲突',
      'protected-supersede': '受保护对象被取代，需人工裁决',
      'protected-demotion': '受保护对象被降级，需人工裁决',
      'protected-update': '受保护记录的内容修改需人工确认',
      'anchor-review': '关键锚点可能丢失',
      'supersede-not-newer': '新证据不比旧证据新',
      'superseded-not-newer': '新证据不比旧证据新',
      'duplicate-experience': '与已有经验重复',
      'insufficient-evidence': '证据不足，不可激活',
      'l3-inactive-source': '引用了非 active 的上层记录',
      'l3-evidence-regression': '会让 active L3 失去证据（已拒绝）',
      'l4-evidence-regression': '会让 active L4 失去证据（已拒绝）',
      'l4-insufficient-evidence': 'L4 证据不足',
      'flagged-for-review': '模型请求人工复核（只能拒绝/关闭）',
      'pin-not-writable': '模型不能设置 pin（已拒绝该 op）',
      'suppressed': '已被用户抑制',
    }
    const V3_SKIP_REASON_LABEL = {
      'no-new-details': '没有新的 L1 待整合',
      'no-new-keys': '没有一手证据支撑的 active L2（需 primary L1）',
      'no-new-experiences': '没有 active L3 经验',
      'no-cross-context': '缺少跨情境 L3（需 ≥2 个 context）',
      'no-new-input': '没有新材料',
    }
    const V3_MODE_META = {
      balanced: { name: 'balanced', desc: '默认。validator 通过的低风险变更自动应用；受保护冲突、无迁移验证的 L4 进复核。' },
      conservative: { name: 'conservative', desc: '每个提案都等用户 accept；在第一个待审处停下。' },
      autonomous: { name: 'autonomous', desc: '允许低风险 L4/冲突自动处理；需显式开启（建议先评测）。' },
    }
    const V3_NUMBER_FIELDS = [
      'idleMinutes', 'cooldownMinutes', 'maxCyclesPerDay', 'batchSize',
      'injectTotalBytes', 'injectReserveBytes', 'injectCapabilityBytes', 'injectExperienceBytes', 'injectKeyBytes',
      'injectCapabilityFloorBytes', 'injectExperienceFloorBytes', 'injectKeyFloorBytes',
      'maxShadowedMessages', 'maxInputChars', 'maxDailyInputTokens', 'maxDailyOutputTokens',
      'minL2Sources', 'maxActiveTotal', 'maxActivePerLayer', 'maxRecordChars', 'retainGenerations', 'backupRetainDays',
    ]
    const V3_TEXT_FIELDS = [
      'memoryModelProvider', 'memoryModel', 'memoryModelReasoningEffort',
      'captureModelProvider', 'captureModel', 'captureModelReasoningEffort',
    ]
    const V3_BOOL_FIELDS = ['autoDream', 'captureEnabled']

    function v3Icon(name, size) {
      const s = size || 15
      const common = { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' }
      switch (name) {
        case 'overview': return h('svg', common, [h('rect', { key: 'a', x: 3, y: 3, width: 7, height: 7, rx: 1.5 }), h('rect', { key: 'b', x: 14, y: 3, width: 7, height: 7, rx: 1.5 }), h('rect', { key: 'c', x: 14, y: 14, width: 7, height: 7, rx: 1.5 }), h('rect', { key: 'd', x: 3, y: 14, width: 7, height: 7, rx: 1.5 })])
        case 'layers': return h('svg', common, [h('path', { key: 'a', d: 'M12 2 2 7l10 5 10-5-10-5z' }), h('path', { key: 'b', d: 'M2 12l10 5 10-5' }), h('path', { key: 'c', d: 'M2 17l10 5 10-5' })])
        case 'dream': return h('svg', common, [h('path', { key: 'a', d: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z' }), h('path', { key: 'b', d: 'M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9z' })])
        case 'settings': return h('svg', common, [h('circle', { key: 'a', cx: 12, cy: 12, r: 3 }), h('path', { key: 'b', d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z' })])
        case 'search': return h('svg', common, [h('circle', { key: 'a', cx: 11, cy: 11, r: 7 }), h('path', { key: 'b', d: 'M21 21l-4.3-4.3' })])
        case 'refresh': return h('svg', common, [h('path', { key: 'a', d: 'M21 12a9 9 0 1 1-2.6-6.3' }), h('path', { key: 'b', d: 'M21 3v6h-6' })])
        case 'play': return h('svg', Object.assign({}, common, { fill: 'currentColor', stroke: 'none' }), [h('path', { key: 'a', d: 'M7 4.5v15l13-7.5z' })])
        case 'check': return h('svg', common, [h('path', { key: 'a', d: 'M20 6 9 17l-5-5' })])
        case 'x': return h('svg', common, [h('path', { key: 'a', d: 'M18 6 6 18M6 6l12 12' })])
        case 'archive': return h('svg', common, [h('rect', { key: 'a', x: 3, y: 4, width: 18, height: 4, rx: 1 }), h('path', { key: 'b', d: 'M5 8v12h14V8M9 12h6' })])
        case 'trash': return h('svg', common, [h('path', { key: 'a', d: 'M3 6h18M8 6V4h8v2M6 6l1 15h10l1-15M10 11v6M14 11v6' })])
        case 'shield': return h('svg', common, [h('path', { key: 'a', d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }), h('path', { key: 'b', d: 'M9 12l2 2 4-4' })])
        case 'download': return h('svg', common, [h('path', { key: 'a', d: 'M12 3v12M7 10l5 5 5-5M4 21h16' })])
        case 'upload': return h('svg', common, [h('path', { key: 'a', d: 'M12 21V9M7 14l5-5 5 5M4 3h16' })])
        case 'alert': return h('svg', common, [h('path', { key: 'a', d: 'M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z' })])
        case 'stethoscope': return h('svg', common, [h('path', { key: 'a', d: 'M4 3v6a5 5 0 0 0 5 5 5 5 0 0 0 5-5V3' }), h('path', { key: 'b', d: 'M9 14v2a5 5 0 0 0 5 5 4 4 0 0 0 4-4v-2' }), h('circle', { key: 'c', cx: 18, cy: 11, r: 2 })])
        case 'clock': return h('svg', common, [h('circle', { key: 'a', cx: 12, cy: 12, r: 9 }), h('path', { key: 'b', d: 'M12 7v5l3 2' })])
        case 'edit': return h('svg', common, [h('path', { key: 'a', d: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z' })])
        case 'db': return h('svg', common, [h('ellipse', { key: 'a', cx: 12, cy: 5, rx: 8, ry: 3 }), h('path', { key: 'b', d: 'M4 5v14c0 1.7 4 3 9 3s9-1.3 9-3V5' }), h('path', { key: 'c', d: 'M4 12c0 1.7 4 3 9 3s9-1.3 9-3' })])
        case 'chevron-left': return h('svg', common, [h('path', { key: 'a', d: 'M15 18l-6-6 6-6' })])
        case 'chevron-right': return h('svg', common, [h('path', { key: 'a', d: 'M9 18l6-6-6-6' })])
        case 'arrow-right': return h('svg', common, [h('path', { key: 'a', d: 'M5 12h14M13 6l6 6-6 6' })])
        case 'lock': return h('svg', common, [h('rect', { key: 'a', x: 4, y: 11, width: 16, height: 10, rx: 2 }), h('path', { key: 'b', d: 'M8 11V7a4 4 0 0 1 8 0v4' })])
        case 'spark': return h('svg', common, [h('path', { key: 'a', d: 'M12 2v4M12 18v4M4.9 4.9l2.8 2.8M16.3 16.3l2.8 2.8M2 12h4M18 12h4M4.9 19.1l2.8-2.8M16.3 7.7l2.8-2.8' })])
        default: return h('svg', common, [h('circle', { key: 'a', cx: 12, cy: 12, r: 8 })])
      }
    }

    function v3Time(value) {
      if (value === null || value === undefined || value === '') return '—'
      const ms = typeof value === 'number' ? value : Date.parse(String(value))
      if (!Number.isFinite(ms)) return String(value)
      try {
        return new Date(ms).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      } catch { return String(value) }
    }

    function v3Short(value, max) {
      const text = String(value === null || value === undefined ? '' : value).replace(/\s+/g, ' ').trim()
      const limit = max || 80
      if (text.length <= limit) return text
      return text.slice(0, limit - 1) + '…'
    }

    function v3Bytes(n) {
      if (typeof n !== 'number' || !Number.isFinite(n)) return '—'
      return n.toLocaleString('en-US') + ' B'
    }

    function v3Tokens(n) {
      if (typeof n !== 'number' || !Number.isFinite(n)) return '—'
      return Math.round(n).toLocaleString('en-US') + ' tok'
    }

    function v3ScopeText(scope) {
      if (!scope || typeof scope !== 'object') return '—'
      const label = V3_SCOPE_LABEL[scope.level] || scope.level || '—'
      if (scope.path) return label + ' · ' + scope.path
      if (scope.remote) return label + ' · ' + scope.remote
      return label
    }

    function v3ReasonText(code) {
      return V3_REASON_LABEL[code] || String(code)
    }

    function v3ReasonLabel(reason) {
      if (typeof reason !== 'string' || reason.length === 0) return '提交'
      if (reason.startsWith('dream:')) return '梦境 · ' + reason.slice(6)
      if (reason.startsWith('remember')) return '用户记住'
      if (reason === 'migrate-v2') return 'v2 迁移'
      if (reason.startsWith('reimport')) return 'v2 补充导入'
      if (reason.startsWith('rollback')) return '回滚'
      if (reason === 'import' || reason.startsWith('import:')) return '导入'
      if (reason.startsWith('correction')) return '纠正'
      if (reason.startsWith('feedback')) return '用户反馈'
      if (reason.startsWith('forget')) return '遗忘'
      return reason
    }

    function v3OpFields(op) {
      const out = []
      const push = (label, value) => {
        if (value === undefined || value === null || value === '') return
        let text
        if (Array.isArray(value)) text = value.map((item) => (typeof item === 'object' ? JSON.stringify(item) : String(item))).join('、')
        else if (typeof value === 'object') text = JSON.stringify(value)
        else text = String(value)
        if (text.length > 0) out.push([label, text])
      }
      switch (op.op) {
        case 'create_key':
        case 'update_key':
          push('命题', op.statement); push('标题', op.title); push('类型', V3_KEY_KIND_LABEL[op.kind] || op.kind)
          push('重要度', op.importance); push('范围', op.scope ? v3ScopeText(op.scope) : ''); push('主题键', op.subjectKey)
          push('派生自', op.derivedFrom); push('取代', op.supersedes); push('反驳', op.contradicts); push('理由', op.reason)
          break
        case 'merge_key':
          push('目标', op.target); push('并入', op.from); push('补充证据', op.derivedFrom); push('理由', op.reason)
          break
        case 'transition_key':
        case 'transition_experience':
        case 'transition_capability':
          push('对象', op.id); push('转为', V3_STATUS_LABEL[op.to] || op.to); push('依据', op.by); push('理由', op.reason)
          break
        case 'create_experience':
        case 'update_experience':
          push('情境', op.situation); push('洞见', op.insight); push('做法', op.action); push('结果', op.outcome)
          push('边界', op.limits); push('上下文', op.context && op.context.family ? op.context.family : ''); push('派生自', op.derivedFrom); push('理由', op.reason)
          break
        case 'create_capability':
        case 'update_capability':
          push('原则', op.principle); push('触发', op.trigger); push('护栏', op.guardrails); push('边界', op.limits)
          push('步骤', op.procedure); push('派生自', op.derivedFrom)
          if (Array.isArray(op.validations) && op.validations.length > 0) {
            push('验证', op.validations.map((v) => (v.outcome === 'success' ? '成功' : '失败') + ' · ' + String(v.contextKey || '').slice(0, 8) + ' · ' + v.l3Id).join('；'))
          }
          push('理由', op.reason)
          break
        case 'flag_review':
          push('对象', op.id); push('层', op.layer); push('理由', op.reason)
          break
        default:
          push('参数', JSON.stringify(op))
      }
      return out
    }

    function v3OpLabel(op) {
      const map = {
        create_key: '新增关键信息', update_key: '更新关键信息', merge_key: '合并关键信息', transition_key: '状态迁移',
        create_experience: '新增持续经验', update_experience: '更新持续经验', transition_experience: '经验状态迁移',
        create_capability: '新增泛化能力', update_capability: '更新泛化能力', transition_capability: '能力状态迁移',
        flag_review: '提交复核',
      }
      return map[op && op.op] || (op && op.op) || 'op'
    }

    const V3_DIFF_FIELD_LABEL = {
      statement: '命题', title: '标题', kind: '类型', importance: '重要度', scope: '范围', tags: '标签',
      subjectKey: '主题键', profileSection: '画像分区', derivedFrom: '派生自',
      situation: '情境', insight: '洞见', action: '做法', outcome: '结果', limits: '边界',
      principle: '原则', trigger: '触发', guardrails: '护栏', procedure: '步骤',
      validations: '验证记录', context: '情境上下文', status: '状态', mergedFrom: '合并来源', from: '并入条目',
    }

    // U2: production dream patches never carry usage/model. Real values live
    // on artifact.job / artifact.validation (bridge also lifts them to the
    // review view top level; both are accepted here, artifact fields first).
    function v3ReviewMeta(artifact, top) {
      const job = (artifact && artifact.job) || {}
      const validation = (artifact && artifact.validation) || {}
      const payload = job && job.payload && typeof job.payload === 'object' ? job.payload : {}
      const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : 0 }
      const pickUsage = (raw) => {
        if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null
        const inputTokens = num(raw.inputTokens !== undefined ? raw.inputTokens : raw.input)
        const outputTokens = num(raw.outputTokens !== undefined ? raw.outputTokens : raw.output)
        const cacheTokens = raw.cacheTokens !== undefined
          ? num(raw.cacheTokens)
          : num(raw.cacheReadTokens) + num(raw.cacheWriteTokens)
        const totalTokens = raw.totalTokens !== undefined && Number(raw.totalTokens) > 0
          ? num(raw.totalTokens)
          : inputTokens + outputTokens + cacheTokens
        return { inputTokens, outputTokens, cacheTokens, totalTokens }
      }
      const rawUsage = [job.usage, validation.usage, top && top.usage]
        .find((u) => u !== null && typeof u === 'object' && !Array.isArray(u) &&
          ['inputTokens', 'input', 'outputTokens', 'output', 'cacheTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']
            .some((field) => u[field] !== undefined && u[field] !== null)) || null
      const usage = pickUsage(rawUsage)
      const str = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : '')
      const model = str(job.model) || str(validation.model) || str(payload.model) || str(top && top.model) || null
      const provider = str(job.provider) || str(validation.provider) || str(payload.provider) || str(top && top.provider) || null
      const reasoningEffort = str(job.reasoningEffort) || str(validation.reasoningEffort) || str(top && top.reasoningEffort) || null
      return { usage, model, provider, reasoningEffort }
    }

    function v3ReviewUsageText(usage) {
      if (usage === null || usage === undefined) return '—（artifact 未记录用量）'
      const bits = ['in ' + (usage.inputTokens || 0), 'out ' + (usage.outputTokens || 0)]
      if ((usage.cacheTokens || 0) > 0) bits.push('cache ' + usage.cacheTokens)
      bits.push('合计 ' + (usage.totalTokens || 0) + ' tokens')
      return bits.join(' · ')
    }

    function v3ReviewModelText(meta) {
      if (!meta || (!meta.model && !meta.provider)) return '—（artifact 未记录模型）'
      const base = meta.provider ? (meta.provider + '/' + (meta.model || '?')) : meta.model
      return base + (meta.reasoningEffort ? ' · 档位 ' + meta.reasoningEffort : '')
    }

    function v3DiffValue(value) {
      if (value === null || value === undefined) return '∅'
      let text
      if (typeof value === 'string') text = value.length === 0 ? '（空）' : '「' + value + '」'
      else if (typeof value === 'number' || typeof value === 'boolean') text = String(value)
      else text = JSON.stringify(value)
      text = String(text).replace(/\s+/g, ' ')
      return text.length > 180 ? text.slice(0, 179) + '…' : text
    }

    let v3Csrf = null
    async function v3Api(method, options) {
      const opts = options || {}
      let qs = ''
      if (opts.view) {
        const sp = new URLSearchParams()
        sp.set('view', opts.view)
        for (const key of Object.keys(opts.params || {})) {
          const value = opts.params[key]
          if (value !== undefined && value !== null && value !== '') sp.set(key, String(value))
        }
        qs = '?' + sp.toString()
      }
      if (!v3Csrf) {
        const boot = await fetch(V3_BRIDGE + '?view=bootstrap')
        const bj = await boot.json().catch(() => null)
        if (bj === null || bj.ok !== true || typeof bj.token !== 'string') throw new Error('v3 bridge unavailable')
        v3Csrf = bj.token
      }
      const headers = { 'x-dsh-memory-csrf': v3Csrf }
      const init = { method, headers }
      if (method !== 'GET') {
        headers['content-type'] = 'application/json'
        init.body = JSON.stringify(opts.body || {})
      }
      const res = await fetch(V3_BRIDGE + qs, init)
      const data = await res.json().catch(() => null)
      if (data === null) throw new Error('HTTP ' + res.status)
      if (res.status === 403 || (data.ok === false && (data.code === 'forbidden' || data.code === 'csrf' || data.code === 'unauthorized'))) v3Csrf = null
      return data
    }

    function V3Panel() {
      ensureV3Style()
      const [tab, setTab] = react.useState('overview')
      const [overview, setOverview] = react.useState(null)
      const [overviewBusy, setOverviewBusy] = react.useState(false)
      const [list, setList] = react.useState(null)
      const [query, setQuery] = react.useState('')
      const [statusFilter, setStatusFilter] = react.useState('all')
      const [cursor, setCursor] = react.useState(0)
      const [cursorStack, setCursorStack] = react.useState([])
      const [selected, setSelected] = react.useState(null)
      const [listBusy, setListBusy] = react.useState(false)
      const [dreams, setDreams] = react.useState(null)
      const [dreamBusy, setDreamBusy] = react.useState(false)
      const [dreamStage, setDreamStage] = react.useState('')
      const [review, setReview] = react.useState(null)
      const [reviewPick, setReviewPick] = react.useState({})
      const [runArm, setRunArm] = react.useState(false)
      const [rollbackArm, setRollbackArm] = react.useState(null)
      const [settings, setSettings] = react.useState(null)
      const [form, setForm] = react.useState({})
      const [baseline, setBaseline] = react.useState({})
      const [settingsBusy, setSettingsBusy] = react.useState(false)
      const [modelCatalog, setModelCatalog] = react.useState({ providers: [], models: [], provider: '' })
      const [doctor, setDoctor] = react.useState(null)
      const [doctorBusy, setDoctorBusy] = react.useState(false)
      const [migrateArm, setMigrateArm] = react.useState(false)
      const [reimportArm, setReimportArm] = react.useState(false)
      const [importText, setImportText] = react.useState('')
      const [importName, setImportName] = react.useState('')
      const [importPreview, setImportPreview] = react.useState(null)
      const [importBusy, setImportBusy] = react.useState(false)
      const [armPurge, setArmPurge] = react.useState(null)
      const [rememberText, setRememberText] = react.useState('')
      const [rememberBusy, setRememberBusy] = react.useState(false)
      const [notice, setNotice] = react.useState('')
      const [error, setError] = react.useState('')
      const [snapshotOpen, setSnapshotOpen] = react.useState(false)
      const [rawOpen, setRawOpen] = react.useState({})
      const [backfillPreview, setBackfillPreview] = react.useState(null)
      const [backfillResult, setBackfillResult] = react.useState(null)
      const [backfillBusy, setBackfillBusy] = react.useState(false)
      const [validateL3, setValidateL3] = react.useState('')
      const [validateNote, setValidateNote] = react.useState('')
      const [validateArm, setValidateArm] = react.useState(null)
      const [validateBusy, setValidateBusy] = react.useState(false)

      function ok(text) { setNotice(text || ''); setError('') }
      function fail(e) { setError(e && e.message ? e.message : String(e)); setNotice('') }

      async function loadOverview(silent) {
        if (silent !== true) setOverviewBusy(true)
        try {
          const data = await v3Api('GET', { view: 'overview' })
          if (data.ok === false) throw new Error(data.message || data.code || '概览加载失败')
          setOverview(data)
        } catch (e) { fail(e) } finally { if (silent !== true) setOverviewBusy(false) }
      }

      async function loadList(layer, q, st, startCursor, keepSelected) {
        setListBusy(true)
        try {
          const data = await v3Api('GET', { view: 'list', params: { layer, status: st || 'all', q, limit: 40, cursor: startCursor || 0 } })
          if (data.ok === false) throw new Error(data.message || data.code || '列表加载失败')
          setList(data)
          if (keepSelected !== true) setSelected(null)
        } catch (e) { fail(e) } finally { setListBusy(false) }
      }

      async function loadDreams() {
        setDreamBusy(true)
        try {
          const data = await v3Api('GET', { view: 'dreams' })
          if (data.ok === false) throw new Error(data.message || data.code || '梦境数据加载失败')
          setDreams(data)
        } catch (e) { fail(e) } finally { setDreamBusy(false) }
      }

      async function loadSettings(providerOverride) {
        setSettingsBusy(true)
        try {
          const params = {}
          if (typeof providerOverride === 'string' && providerOverride.length > 0) params.provider = providerOverride
          const data = await v3Api('GET', { view: 'settings', params })
          if (data.ok === false) throw new Error(data.message || data.code || '设置加载失败')
          setSettings(data)
          const cfg = data.config || {}
          const next = {}
          for (const f of V3_NUMBER_FIELDS) next[f] = cfg[f] === undefined || cfg[f] === null ? '' : cfg[f]
          for (const f of V3_TEXT_FIELDS) next[f] = cfg[f] === undefined || cfg[f] === null ? '' : cfg[f]
          next.autoMode = cfg.autoMode || 'balanced'
          next.autoDream = cfg.autoDream !== false
          next.captureEnabled = cfg.captureEnabled !== false
          setForm(next)
          setBaseline(next)
          if (data.catalog) {
            setModelCatalog({
              providers: Array.isArray(data.catalog.providers) ? data.catalog.providers : [],
              models: Array.isArray(data.catalog.models) ? data.catalog.models : [],
              provider: data.catalog.provider || '',
            })
          }
          if (typeof providerOverride !== 'string' || providerOverride.length === 0) {
            const prov = cfg.memoryModelProvider || cfg.captureModelProvider || ''
            if (prov.length > 0) void refreshModels(prov)
          }
        } catch (e) { fail(e) } finally { setSettingsBusy(false) }
      }

      async function refreshModels(provider) {
        if (typeof provider !== 'string' || provider.trim().length === 0) {
          setModelCatalog((prev) => ({ providers: prev.providers, models: [], provider: '' }))
          return
        }
        try {
          const data = await v3Api('GET', { view: 'settings', params: { provider: provider.trim() } })
          if (data.ok === true && data.catalog) {
            setModelCatalog((prev) => ({
              providers: Array.isArray(data.catalog.providers) && data.catalog.providers.length > 0 ? data.catalog.providers : prev.providers,
              models: Array.isArray(data.catalog.models) ? data.catalog.models : [],
              provider: data.catalog.provider || provider.trim(),
            }))
          }
        } catch { /* catalog is optional */ }
      }

      async function openItem(id) {
        setListBusy(true)
        try {
          const data = await v3Api('GET', { view: 'get', params: { id } })
          if (data.ok === false) throw new Error(data.message || data.code || '读取失败')
          if (data.found !== true) throw new Error('未找到该记忆对象')
          setValidateArm(null)
          setValidateL3('')
          setValidateNote('')
          setSelected(data)
        } catch (e) { fail(e); setSelected(null) } finally { setListBusy(false) }
      }

      async function openReview(id) {
        setDreamBusy(true)
        try {
          const data = await v3Api('GET', { view: 'review', params: { id } })
          if (data.ok === false) throw new Error(data.message || data.code || '读取复核提案失败')
          setReview(data)
          // Only *pending* ops are selectable. Ops the policy already applied
          // (or rejected) must never be sent back to review.accept: the backend
          // answers "op-index-not-pending" for any non-pending index.
          const artifact = data.artifact || {}
          const patchOps = artifact.patch && Array.isArray(artifact.patch.ops) ? artifact.patch.ops : []
          const validationOps = artifact.validation && Array.isArray(artifact.validation.ops) ? artifact.validation.ops : []
          let pendingIndexes = Array.isArray(data.pendingOpIndexes)
            ? data.pendingOpIndexes
            : (artifact.review && Array.isArray(artifact.review.pendingOpIndexes) ? artifact.review.pendingOpIndexes : null)
          if (pendingIndexes === null) pendingIndexes = validationOps.filter((entry) => entry && entry.decision === 'review').map((entry) => entry.index)
          const pendingSet = new Set(pendingIndexes)
          // E4: only acceptable pending ops are pre-selected; un-acceptable ones
          // stay visible with a reason but must never be sent to review.accept.
          const acceptable = Array.isArray(data.acceptableOpIndexes)
            ? data.acceptableOpIndexes
            : (Array.isArray(artifact.review && artifact.review.acceptableOpIndexes)
              ? artifact.review.acceptableOpIndexes
              : pendingIndexes)
          const acceptableSet = new Set(acceptable)
          const picks = {}
          for (let i = 0; i < patchOps.length; i++) picks[i] = pendingSet.has(i) && acceptableSet.has(i)
          setReviewPick(picks)
          if (data.currentRevision === undefined || data.currentRevision === null) void loadOverview(true)
        } catch (e) { fail(e) } finally { setDreamBusy(false) }
      }

      async function post(actionName, body, after) {
        const data = await v3Api('POST', { body: Object.assign({ action: actionName }, body || {}) })
        if (data.ok === false) {
          const extra = Array.isArray(data.errors) && data.errors.length > 0 ? '：' + data.errors.map((item) => (item && (item.message || item.code)) || String(item)).join('；') : ''
          throw new Error((data.message || data.code || (actionName + ' failed')) + extra)
        }
        if (after) await after(data)
        return data
      }

      async function withBusy(setter, fn) {
        setter(true)
        try { await fn() } catch (e) { fail(e) } finally { setter(false) }
      }

      async function runDream() {
        setRunArm(false)
        await withBusy(setDreamBusy, async () => {
          const body = dreamStage ? { stages: [dreamStage] } : {}
          const data = await post('dream.run', body)
          const stages = Array.isArray(data.stages) ? data.stages : []
          const brief = stages.map((s) => {
            const stageName = V3_STAGE_LABEL[s.stage] ? V3_STAGE_LABEL[s.stage].split(' ')[0] : s.stage
            const detail = s.error
              ? '（' + (s.error.message || s.error.code || s.error) + '）'
              : (s.status === 'skipped' && s.reason ? '（' + (V3_SKIP_REASON_LABEL[s.reason] || s.reason) + '）' : '')
            return stageName + '：' + (V3_JOB_STATUS_LABEL[s.status] || s.status) + detail
          }).join(' · ')
          ok('梦境 ' + (data.status === 'completed' ? '完成' : (data.status || '结束')) + (brief.length > 0 ? ' · ' + brief : '') + (Array.isArray(data.pending) && data.pending.length > 0 ? ' · 待复核 ' + data.pending.length + ' 项' : ''))
          await loadDreams()
          await loadOverview(true)
        })
      }

      async function submitReview(accept, opIndexes) {
        if (review === null || !review.id) return
        await withBusy(setDreamBusy, async () => {
          const body = accept ? { id: review.id, ...(opIndexes ? { opIndexes } : {}) } : { id: review.id, reason: '' }
          const data = await post(accept ? 'review.accept' : 'review.reject', body)
          if (accept) {
            const status = data.status || ''
            if (status === 'partial') {
              const appliedCount = Array.isArray(data.appliedOpIndexes) ? data.appliedOpIndexes.length : 0
              const remainingCount = Array.isArray(data.remainingOpIndexes) ? data.remainingOpIndexes.length : 0
              ok('已接受 ' + appliedCount + ' 项' + (data.revision ? ' → 修订 ' + data.revision : '') + '；仍有 ' + remainingCount + ' 项待复核')
              // Keep the refreshed proposal open so the user can review the rest.
              await openReview(review.id)
            } else {
              ok('已接受 ' + review.id + (data.revision ? ' → 修订 ' + data.revision : ''))
              setReview(null)
            }
          } else {
            ok('已拒绝 ' + review.id)
            setReview(null)
          }
          await loadDreams()
          await loadOverview(true)
        })
      }

      async function feedback(objectId, result) {
        await withBusy(setListBusy, async () => {
          const data = await post('feedback', { objectId, result, note: '' })
          ok('已记录用户反馈「' + result + '」' + (data.revision ? '，生成修订 ' + data.revision : ''))
          const data2 = await v3Api('GET', { view: 'get', params: { id: objectId } })
          if (data2 && data2.found === true) setSelected(data2)
          await loadList(tab, query.trim(), statusFilter, cursor, true)
          await loadOverview(true)
        })
      }

      async function forget(objectId, mode) {
        const effective = mode === 'archive' ? 'archive' : 'suppress'
        await withBusy(setListBusy, async () => {
          await post('forget', { objectId, mode: effective, reason: 'ui' })
          ok(effective === 'suppress'
            ? '已遗忘并抑制该对象（目标、派生与根证据从默认检索/注入隐藏；后续捕获/梦境不会重新抽取；不物理删除）'
            : '已归档该对象（显式保留模式：不写抑制，默认检索/注入隐藏；不物理删除，可审计）')
          setSelected(null)
          await loadList(tab, query.trim(), statusFilter, cursor)
          await loadOverview(true)
        })
      }

      async function purge(objectId, text) {
        await withBusy(setListBusy, async () => {
          const body = { confirm: true }
          if (objectId) body.objectId = objectId
          else body.text = text
          const data = await post('purge', body)
          setArmPurge(null)
          ok('隐私硬擦除完成' + (data.revision ? '（修订 ' + data.revision + '）' : '') + '：已覆盖四层/索引/梦境草稿/备份与旧代（DSH 会话日志需另行在 DSH 删除）')
          setSelected(null)
          await loadList(tab, query.trim(), statusFilter, cursor)
          await loadOverview(true)
        })
      }

      async function rollbackDream(dreamId) {
        await withBusy(setDreamBusy, async () => {
          const data = await post('rollback', { dreamId })
          setRollbackArm(null)
          ok('已回滚梦境 ' + dreamId + (data.revision ? ' → 新修订 ' + data.revision : '') + '（旧提案全部 stale）')
          setReview(null)
          await loadDreams()
          await loadOverview(true)
        })
      }

      async function doMigrate() {
        await withBusy(setOverviewBusy, async () => {
          const data = await post('migration.run', { confirm: true })
          setMigrateArm(false)
          const counts = data.counts ? ' · L1 ' + data.counts.details + ' / L2 ' + data.counts.keys + ' / L3 ' + data.counts.experiences + ' / L4 ' + data.counts.capabilities : ''
          ok('v2 → v3 迁移完成' + (data.revision ? '（修订 ' + data.revision + '）' : '') + counts + '；v2 原文件已保留为只读副本')
          await loadOverview()
          if (tab === 'settings') await loadSettings()
        })
      }

      async function doReimport() {
        await withBusy(setOverviewBusy, async () => {
          const data = await post('migration.run', { confirm: true, reimport: true })
          setReimportArm(false)
          ok('已重新导入 v2 差异' + (data.revision ? ' → 修订 ' + data.revision : ''))
          await loadOverview()
          if (tab === 'settings') await loadSettings()
        })
      }

      async function runDoctor() {
        await withBusy(setDoctorBusy, async () => {
          const data = await v3Api('GET', { view: 'doctor' })
          if (data.ok === false) throw new Error(data.message || data.code || 'doctor 失败')
          setDoctor(data.report || data)
        })
      }

      async function doExport() {
        await withBusy(setSettingsBusy, async () => {
          const data = await post('export', { includeInactive: true })
          try {
            const blob = new Blob([JSON.stringify(data.bundle, null, 2)], { type: 'application/json' })
            const a = document.createElement('a')
            a.href = URL.createObjectURL(blob)
            a.download = data.filename || 'dsh-structured-memory-v3-export.json'
            document.body.appendChild(a)
            a.click()
            a.remove()
            setTimeout(() => { try { URL.revokeObjectURL(a.href) } catch { /* ignore */ } }, 1000)
          } catch (e) { throw new Error('下载失败，请使用 /memory export 落盘：' + (e && e.message ? e.message : e)) }
          ok('已导出 ' + (data.filename || 'bundle') + (data.revision !== undefined ? '（rev ' + data.revision + '）' : '') + ' · format 2 · 不含指针/令牌账本')
        })
      }

      async function doImportPreview() {
        if (importText.trim().length === 0) { fail(new Error('请选择或粘贴导出包 JSON')); return }
        await withBusy(setImportBusy, async () => {
          const data = await post('import.preview', { text: importText })
          setImportPreview(data)
          ok('导入预览完成（未写入）：确认无误后点「确认导入」')
        })
      }

      async function doImportApply() {
        if (importText.trim().length === 0) { fail(new Error('请选择或粘贴导出包 JSON')); return }
        await withBusy(setImportBusy, async () => {
          const data = await post('import', { text: importText, confirm: true })
          setImportPreview(null); setImportText(''); setImportName('')
          ok('导入完成' + (data.revision ? '（修订 ' + data.revision + '）' : '') + '：导入对象按不可信候选保存，不会自动成为 active L4')
          await loadOverview(true)
          await loadSettings()
        })
      }

      async function refreshSession() {
        const sid = overview && overview.injection ? overview.injection.sessionId : null
        await withBusy(setOverviewBusy, async () => {
          await post('refresh', sid ? { sessionId: sid } : {})
          ok('已将当前会话的注入快照刷新到最新修订')
          await loadOverview(true)
        })
      }

      /**
       * B4-C2 operator backfill (data card): preview first (dry-run writes
       * nothing), then an explicit confirm click is the only path that calls
       * the memory model and appends primary L1.
       */
      async function runBackfill(confirm) {
        await withBusy(setBackfillBusy, async () => {
          const data = await post('captures.backfill', confirm === true ? { confirm: true } : {})
          if (confirm === true) {
            setBackfillPreview(null)
            setBackfillResult(data)
            ok('回填完成：捕获 ' + (data.captured || 0) + ' · 追加 L1 ' + (data.detailsAppended || 0) + ' · 失败 ' + (data.failed || 0) + ' · 剩余待处理 ' + (data.remaining || 0))
            await loadOverview(true)
          } else {
            setBackfillPreview(data)
            setBackfillResult(null)
            const pending = Array.isArray(data.pending) ? data.pending : []
            ok(pending.length === 0
              ? '没有待回填的压缩捕获'
              : '待回填 ' + pending.length + ' 个（可重试 ' + (data.retryableCount || 0) + '）：确认后才会调用记忆模型写入')
          }
        })
      }

      /**
       * E3 operator L4 validation (capability detail): never a model tool.
       * Two-step arm → confirm; the backend writes the operator-signed L1 and
       * the validation in one revision.
       */
      async function submitCapabilityValidation(objectId, outcome, l3Id) {
        const targetL3 = typeof l3Id === 'string' && l3Id.length > 0 ? l3Id : validateL3
        if (targetL3.length === 0) { fail(new Error('请选择要验证的来源 L3')); return }
        await withBusy(setValidateBusy, async () => {
          const data = await post('capabilities.validate', { capabilityId: objectId, l3Id: targetL3, outcome, note: validateNote.trim() })
          setValidateArm(null)
          setValidateNote('')
          ok('已记录操作员验证（' + (outcome === 'success' ? '成功' : '失败') + '）：能力状态 ' + (data.status || '?') + ' · 修订 ' + (data.revision === undefined ? '?' : data.revision))
          try {
            const detail = await v3Api('GET', { view: 'get', params: { id: objectId } })
            if (detail && detail.found === true) setSelected(detail)
          } catch { /* keep the stale detail open; the notice already reports success */ }
          await loadList(tab, query.trim(), statusFilter, cursor, true)
          await loadOverview(true)
        })
      }

      /**
       * "记住此条" (U1): direct L1 write through the bridge `remember` action.
       * Scrubbing, scope filling and the primary/operator L1 write happen on
       * the backend; after success the L1 list and overview are refreshed.
       */
      async function submitRemember() {
        const content = rememberText.trim()
        if (content.length === 0) {
          fail(new Error('请先输入要记住的内容（空内容不会写入）'))
          return
        }
        const sid = overview && overview.injection ? overview.injection.sessionId : null
        await withBusy(setRememberBusy, async () => {
          const data = await post('remember', { content, ...(sid ? { sessionId: sid } : {}) })
          setRememberText('')
          ok('已记住 ' + (data.id || '') + ' · 修订 ' + (data.revision ?? '?') + '（L1 primary，默认不注入，按需 recall/get）' + (data.redacted > 0 ? '；已移除 ' + data.redacted + ' 处 <private> 内容' : ''))
          await loadList(tab, query.trim(), statusFilter, cursor)
          await loadOverview(true)
        })
      }

      function fieldChanged(field) {
        const a = form[field]
        const b = baseline[field]
        if (V3_BOOL_FIELDS.includes(field)) return Boolean(a) !== Boolean(b)
        if (V3_NUMBER_FIELDS.includes(field)) return Number(a) !== Number(b)
        return String(a === undefined || a === null ? '' : a) !== String(b === undefined || b === null ? '' : b)
      }
      const dirtyFields = [...V3_NUMBER_FIELDS, ...V3_TEXT_FIELDS, 'autoMode', ...V3_BOOL_FIELDS].filter(fieldChanged)

      async function saveSettings() {
        if (dirtyFields.length === 0) return
        await withBusy(setSettingsBusy, async () => {
          for (const field of dirtyFields) {
            let value = form[field]
            if (V3_NUMBER_FIELDS.includes(field)) {
              value = Number(value)
              if (!Number.isFinite(value)) throw new Error(field + ' 必须是有效数字')
            } else if (V3_BOOL_FIELDS.includes(field)) {
              value = Boolean(value)
            } else {
              value = String(value === undefined || value === null ? '' : value).trim()
            }
            await post('settings.save', { field, value })
          }
          ok('已保存 ' + dirtyFields.length + ' 项设置')
          await loadSettings()
          await loadOverview(true)
        })
      }

      function setField(field, value) {
        setForm((prev) => Object.assign({}, prev, { [field]: value }))
      }

      react.useEffect(() => {
        if (tab === 'overview') void loadOverview()
        else if (tab === 'dreams') void loadDreams()
        else if (tab === 'settings') void loadSettings()
        else {
          setQuery(''); setStatusFilter('all'); setCursor(0); setCursorStack([]); setSelected(null)
          void loadList(tab, '', 'all', 0)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [tab])

      function doSearch() {
        setCursor(0); setCursorStack([])
        void loadList(tab, query.trim(), statusFilter, 0)
      }
      function nextPage() {
        if (!list || list.nextCursor === null || list.nextCursor === undefined) return
        setCursorStack(cursorStack.concat([cursor]))
        setCursor(list.nextCursor)
        void loadList(tab, query.trim(), statusFilter, list.nextCursor)
      }
      function prevPage() {
        if (cursorStack.length === 0) return
        const prev = cursorStack[cursorStack.length - 1]
        setCursorStack(cursorStack.slice(0, -1))
        setCursor(prev)
        void loadList(tab, query.trim(), statusFilter, prev)
      }

      /* ----------------------------- pieces ----------------------------- */

      function chip(text, tone, extra) {
        return h('span', Object.assign({ className: 'dsv-chip' + (tone ? ' ' + tone : '') }, extra || {}), text)
      }
      function layerTag(layer) {
        const meta = V3_LAYER_META[layer] || { code: '?' }
        return h('span', { className: 'dsv-ltag', 'data-layer': layer }, meta.code)
      }
      function statusChip(status) {
        return h('span', { className: 'dsv-chip ' + (V3_STATUS_TONE[status] || 'solid') }, V3_STATUS_LABEL[status] || status || '—')
      }

      function renderHero() {
        const revision = overview ? overview.revision : null
        const model = overview && overview.model ? overview.model : null
        const mode = overview ? overview.autoMode : 'balanced'
        const pendingCount = overview && typeof overview.pendingReviewCount === 'number' ? overview.pendingReviewCount : 0
        const counts = overview && overview.counts ? overview.counts : null
        return h('div', { className: 'dsv-hero' }, [
          h('div', { key: 'main', className: 'dsv-hero-main' }, [
            h('div', { key: 'brand', className: 'dsv-brand' }, [
              h('div', { key: 'logo', className: 'dsv-logo' }, v3Icon('layers', 22)),
              h('div', { key: 'txt' }, [
                h('div', { key: 't', className: 'dsv-title' }, ['结构化记忆', h('span', { key: 'v', className: 'dsv-ver' }, 'v3 · 四层模型')]),
                h('div', { key: 's', className: 'dsv-sub' }, '详细情报 → 关键信息 → 持续经验 → 泛化能力 · 逐层提炼，证据可追溯'),
              ]),
            ]),
            h('div', { key: 'side', className: 'dsv-hero-side' }, [
              revision !== null ? h('span', { key: 'rev', className: 'dsv-chip accent', title: '当前已提交修订' }, 'rev ' + revision) : null,
              overview ? h('span', { key: 'mode', className: 'dsv-chip ' + (mode === 'balanced' ? 'ok' : (mode === 'conservative' ? 'info' : 'warn')) }, '模式 · ' + mode) : null,
              overview ? h('span', { key: 'model', className: 'dsv-chip ' + (model && model.selected ? 'solid' : 'warn'), title: model && model.selected ? ('记忆模型 ' + model.provider + '/' + model.model) : '尚未选择记忆模型' }, model && model.selected ? ('模型 · ' + model.provider + '/' + model.model) : '未选择模型') : null,
              overview && model && model.selected && model.reasoningEffort ? h('span', { key: 'effort', className: 'dsv-chip solid' }, '档位 · ' + model.reasoningEffort) : null,
            ]),
          ]),
          h('div', { key: 'tabs', className: 'dsv-tabs', role: 'tablist', 'aria-label': '记忆面板' }, [
            (function () {
              const items = [['overview', '概览', 'overview'], ['detail', '详细情报', 'layers'], ['key', '关键信息', 'layers'], ['experience', '持续经验', 'layers'], ['capability', '泛化能力', 'layers'], ['dreams', '梦境与复核', 'dream'], ['settings', '设置与数据', 'settings']]
              return items.map((item) => h('button', {
                key: item[0],
                type: 'button',
                role: 'tab',
                'aria-selected': tab === item[0] ? 'true' : 'false',
                className: 'dsv-tab',
                'data-on': tab === item[0] ? '1' : '0',
                onClick: () => { setTab(item[0]); setSelected(null); setReview(null); setNotice(''); setError('') },
              }, [
                h('span', { key: 'i', style: { display: 'inline-flex', opacity: 0.75 } }, v3Icon(item[2], 14)),
                h('span', { key: 'l' }, item[1]),
                item[0] === 'dreams' && pendingCount > 0 ? h('span', { key: 'b', className: 'dsv-tab-badge', 'data-tone': 'warn' }, String(pendingCount)) : null,
                item[0] === 'detail' && counts ? h('span', { key: 'b', className: 'dsv-tab-badge' }, String(counts.details || 0)) : null,
                item[0] === 'key' && counts ? h('span', { key: 'b', className: 'dsv-tab-badge' }, String(counts.keys || 0)) : null,
                item[0] === 'experience' && counts ? h('span', { key: 'b', className: 'dsv-tab-badge' }, String(counts.experiences || 0)) : null,
                item[0] === 'capability' && counts ? h('span', { key: 'b', className: 'dsv-tab-badge' }, String(counts.capabilities || 0)) : null,
              ]))
            })(),
          ]),
        ])
      }

      function renderAlerts() {
        const nodes = []
        if (error.length > 0) {
          nodes.push(h('div', { key: 'err', className: 'dsv-toast err' }, [v3Icon('alert', 14), h('span', { key: 't', style: { flex: 1 } }, error), h('button', { key: 'x', type: 'button', className: 'dsv-btn ghost sm', onClick: () => setError('') }, '关闭')]))
        }
        if (notice.length > 0) {
          nodes.push(h('div', { key: 'ok', className: 'dsv-toast ok' }, [v3Icon('check', 14), h('span', { key: 't', style: { flex: 1 } }, notice), h('button', { key: 'x', type: 'button', className: 'dsv-btn ghost sm', onClick: () => setNotice('') }, '关闭')]))
        }
        const migration = overview && overview.migration ? overview.migration : null
        if (migration && migration.v2Present === true && migration.v3Empty === true && migration.migrated !== true) {
          const c = migration.v2Counts || {}
          const summary = [
            c.sessions !== undefined ? c.sessions + ' 个会话' : null,
            c.memories !== undefined ? c.memories + ' 条会话记忆' : null,
            c.profilePoints !== undefined ? c.profilePoints + ' 个画像要点' : null,
            c.globalEntries !== undefined ? c.globalEntries + ' 条索引' : null,
          ].filter(Boolean).join(' · ')
          nodes.push(h('div', { key: 'mig', className: 'dsv-alert warn' }, [
            h('span', { key: 'i', style: { marginTop: '1px' } }, v3Icon('alert', 16)),
            h('div', { key: 'b', className: 'dsv-alert-body' }, [
              h('div', { key: 't', className: 'dsv-alert-title' }, '检测到 v2 记忆数据，尚未迁移到 v3'),
              h('div', { key: 'd' }, '发现 ' + (summary || 'v2 记忆文件') + '。迁移不会改写 v2 文件，并会自动备份；迁移完成后本面板与工具立即看到四层数据。请先退出其他正在使用同一 ~/.dsh 的 DSH 实例。'),
              h('div', { key: 'a', className: 'dsv-alert-actions' }, migrateArm
                ? [
                    h('button', { key: 'go', type: 'button', className: 'dsv-btn primary', disabled: overviewBusy, onClick: () => void doMigrate() }, overviewBusy ? '迁移中…' : '确认迁移（自动备份 v2）'),
                    h('button', { key: 'c', type: 'button', className: 'dsv-btn', disabled: overviewBusy, onClick: () => setMigrateArm(false) }, '取消'),
                  ]
                : h('button', { key: 'arm', type: 'button', className: 'dsv-btn primary', disabled: overviewBusy, onClick: () => setMigrateArm(true) }, '备份并迁移到 v3')),
            ]),
          ]))
        }
        if (migration && migration.v2Present === true && migration.migrated === true && migration.dirty === true) {
          nodes.push(h('div', { key: 'dirty', className: 'dsv-alert warn' }, [
            h('span', { key: 'i', style: { marginTop: '1px' } }, v3Icon('alert', 16)),
            h('div', { key: 'b', className: 'dsv-alert-body' }, [
              h('div', { key: 't', className: 'dsv-alert-title' }, '迁移后检测到 v2 文件又被写入（v2-dirty-after-cutover）'),
              h('div', { key: 'd' }, '自动梦境已暂停，避免漏掉或覆盖新增内容。' + (Array.isArray(migration.changedFiles) && migration.changedFiles.length > 0 ? ' 变化的文件：' + migration.changedFiles.slice(0, 6).join('、') : '') + ' 确认旧写者已退出后，可把差异重新导入为新的 L1（旧记录保留）。'),
              h('div', { key: 'a', className: 'dsv-alert-actions' }, reimportArm
                ? [
                    h('button', { key: 'go', type: 'button', className: 'dsv-btn primary', disabled: overviewBusy, onClick: () => void doReimport() }, overviewBusy ? '导入中…' : '确认重新导入 v2 差异'),
                    h('button', { key: 'c', type: 'button', className: 'dsv-btn', disabled: overviewBusy, onClick: () => setReimportArm(false) }, '取消'),
                  ]
                : h('button', { key: 'arm', type: 'button', className: 'dsv-btn primary', disabled: overviewBusy, onClick: () => setReimportArm(true) }, '重新导入 v2 差异')),
            ]),
          ]))
        }
        if (overview && (!overview.model || overview.model.selected !== true)) {
          nodes.push(h('div', { key: 'nomodel', className: 'dsv-alert info' }, [
            h('span', { key: 'i', style: { marginTop: '1px' } }, v3Icon('spark', 16)),
            h('div', { key: 'b', className: 'dsv-alert-body' }, [
              h('div', { key: 't', className: 'dsv-alert-title' }, '尚未选择记忆模型'),
              h('div', { key: 'd' }, 'capture-extract 与 dream 不会调用模型（压缩捕获会回退保存 checkpoint 摘要；梦境状态 blocked_no_model）。本插件不会提供默认模型，也不会借用当前会话模型——请由你在设置里显式选择 provider/model。'),
              h('div', { key: 'a', className: 'dsv-alert-actions' }, h('button', { key: 'go', type: 'button', className: 'dsv-btn soft', onClick: () => setTab('settings') }, [v3Icon('settings', 12), '去设置里选择模型'])),
            ]),
          ]))
        }
        const evidence = overview && overview.evidence ? overview.evidence : null
        const experiencesActive = overview && overview.activeCounts ? (overview.activeCounts.experiences || 0) : 0
        if (evidence !== null && experiencesActive === 0 && (evidence.hint === 'primary-missing' || evidence.hint === 'single-family')) {
          const ed = evidence.details || {}
          const eak = evidence.activeKeys || {}
          const efams = Array.isArray(eak.primaryFamilies) ? eak.primaryFamilies : []
          nodes.push(h('div', { key: 'evidence', className: 'dsv-alert info' }, [
            h('span', { key: 'i', style: { marginTop: '1px' } }, v3Icon('shield', 16)),
            h('div', { key: 'b', className: 'dsv-alert-body' }, [
              h('div', { key: 't', className: 'dsv-alert-title' }, evidence.hint === 'primary-missing' ? 'L3 / L4 仍为 0：缺少一手证据（primary L1）' : 'L3 还差一个一手来源族（session）'),
              h('div', { key: 'd' }, evidence.hint === 'primary-missing'
                ? ('当前 ' + (ed.checkpoint || 0) + ' 条 L1 全为 checkpoint、' + (eak.total || 0) + ' 条 active L2 没有 primary 根源 → distill 跳过（no-new-keys）。这是证据门槛，不是梦境失败：迁移摘要/压缩兜底摘要不能单独支撑 active L3/L4。解锁：下一次压缩捕获（capture-extract）或用「记住」产生 primary L1。')
                : ('已有 ' + (eak.primaryRooted || 0) + ' 条 primary-rooted active L2，但只来自 ' + efams.length + ' 个来源族（需要 ≥' + (evidence.minFamilies || 2) + ' 个不同 session）。在另一个会话也产生 primary 证据后，distill 才能晋升经验。')),
              h('div', { key: 'a', className: 'dsv-alert-actions' }, h('button', { key: 'go', type: 'button', className: 'dsv-btn soft', onClick: () => setTab('dreams') }, [v3Icon('layers', 12), '查看证据门槛'])),
            ]),
          ]))
        }
        return nodes.length === 0 ? null : h('div', { className: 'dsv-stack', style: { gap: '8px' } }, nodes)
      }

      function renderKpis() {
        if (overview === null) return null
        const counts = overview.counts || {}
        const statusCounts = overview.statusCounts || {}
        return h('div', { className: 'dsv-kpis' }, V3_LAYERS.map((layer) => {
          const meta = V3_LAYER_META[layer]
          const total = counts[meta.countKey] || 0
          const dist = statusCounts[layer] || {}
          const activeCount = layer === 'detail' ? null : (dist.active || 0)
          const barColors = layer === 'detail'
            ? { recorded: 'var(--dsv-ok)', corrected: 'var(--dsv-info)' }
            : { active: 'var(--dsv-ok)', candidate: 'var(--dsv-info)', contested: 'var(--dsv-warn)', superseded: 'var(--dsv-faint)' }
          const segs = Object.keys(dist).filter((k) => dist[k] > 0).map((k) => h('span', { key: k, style: { flex: String(dist[k]), background: barColors[k] || 'var(--dsv-faint)', opacity: dist[k] > 0 ? 0.85 : 0 } }))
          const sub = layer === 'detail'
            ? 'recorded ' + (dist.recorded || 0) + ' · corrected ' + (dist.corrected || 0)
            : 'active ' + activeCount + ' / 共 ' + total + ' 条'
          return h('button', {
            key: layer,
            type: 'button',
            className: 'dsv-kpi',
            style: { '--kpi-color': meta.color },
            title: '查看 ' + meta.code + ' ' + meta.name,
            onClick: () => { setTab(layer); setSelected(null) },
          }, [
            h('div', { key: 'top', className: 'dsv-kpi-top' }, [layerTag(layer), h('span', { key: 'n' }, meta.name)]),
            h('div', { key: 'num', className: 'dsv-kpi-num' }, layer === 'detail' ? String(total) : String(activeCount), h('small', { key: 's' }, layer === 'detail' ? '条' : 'active')),
            h('div', { key: 'meta', className: 'dsv-kpi-meta' }, sub),
            h('div', { key: 'bar', className: 'dsv-kpi-bar' }, segs.length > 0 ? segs : [h('span', { key: 'e', style: { flex: '1', background: 'var(--dsv-panel-2)' } })]),
          ])
        }))
      }

      function renderInjectionCard() {
        const injection = overview && overview.injection ? overview.injection : null
        const metrics = injection && injection.metrics ? injection.metrics : null
        const cardCurrentRev = injection && injection.currentRevision !== undefined && injection.currentRevision !== null
          ? injection.currentRevision
          : (overview && overview.revision !== undefined && overview.revision !== null ? overview.revision : null)
        if (metrics === null) {
          return h('div', { className: 'dsv-card' }, [
            h('div', { key: 'h', className: 'dsv-card-head' }, [h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('spark', 14), '注入配额'])]),
            h('div', { key: 'e', className: 'dsv-empty' }, [h('div', { key: 't', className: 'dsv-empty-title' }, '尚未组装注入快照'), h('div', { key: 'h', className: 'dsv-empty-hint' }, '下一次会话组装或点击「刷新注入快照」后会显示分层配额。')]),
            h('div', { key: 'pin', className: 'dsv-pin' }, '未 pin · 以当前修订 rev ' + (cardCurrentRev === null ? '—' : cardCurrentRev) + ' 为准（尚无已组装的会话快照）'),
          ])
        }
        const total = metrics.totalBytes || 1
        const layers = Array.isArray(metrics.layers) ? metrics.layers.slice().reverse() : [] // L2, L3, L4 order? keep capability, experience, key reversed → key, experience, capability
        const colorOf = { key: 'var(--dsv-l2)', experience: 'var(--dsv-l3)', capability: 'var(--dsv-l4)' }
        const usedLayers = layers.filter((l) => l.bytes > 0)
        const reserve = metrics.reserveBytes || 0
        const used = metrics.usedBytes || 0
        const rest = Math.max(0, total - used)
        const segs = []
        for (const layer of usedLayers) segs.push(h('span', { key: layer.layer, style: { flex: String(layer.bytes), background: colorOf[layer.layer] || 'var(--dsv-accent)' }, title: layer.chinese + ' ' + layer.bytes + ' B' }))
        if (usedLayers.length > 0 && reserve - Math.max(0, 0) > 0) segs.push(h('span', { key: 'reserve', style: { flex: String(Math.max(0, reserve * 0.35)), background: 'var(--dsv-panel-2)' }, title: '标签/提示预留' }))
        if (rest > 0) segs.push(h('span', { key: 'free', style: { flex: String(Math.max(0, rest - reserve * 0.0)), background: 'var(--dsv-panel-2)', opacity: 0.55 }, title: '未使用' }))
        // U2 honesty: only a real cached session snapshot (runtime.getSnapshot)
        // may be labelled pinned. Latest/live previews must say 未 pin.
        const pinRev = injection.pinnedRevision
        const curRev = cardCurrentRev
        const shownRev = injection.revision
        const isPinned = injection.pinned === true && pinRev !== null && pinRev !== undefined
        const scopeText = injection.scope && injection.scope.summary
          ? injection.scope.summary
          : (injection.scope && Array.isArray(injection.scope.levels) ? injection.scope.levels.join(' + ') : null)
        const sessionText = injection.sessionId || (injection.sessionSnapshot && injection.sessionSnapshot.sessionId) || null
        let pinLine
        if (isPinned) {
          pinLine = '已 pin 会话快照：rev ' + pinRev
            + (sessionText ? ' · 会话 ' + sessionText : '')
            + (scopeText ? ' · scope ' + scopeText : '')
            + (curRev !== null && curRev !== undefined && curRev > pinRev
              ? '（当前 rev ' + curRev + '，有新修订——/memory refresh 或下一会话生效）'
              : '（与当前修订一致）')
        } else {
          const mode = injection.mode
          pinLine = '未 pin · 以当前修订 rev ' + (curRev === null || curRev === undefined ? '—' : curRev) + ' 为准'
          if (mode === 'live-preview') pinLine += '（当前为未 pin 的实时预览，尚未组装会话快照）'
          else if (mode === 'latest-snapshot') pinLine += '（当前显示为最近一次组装快照' + (shownRev !== null && shownRev !== undefined ? ' rev ' + shownRev : '') + '，非会话 pin）'
          else if (mode === 'live-composed') pinLine += '（当前为当前修订的实时预览，非会话 pin）'
          else pinLine += '（无会话级 pin 快照）'
          if (injection.pinRevision !== null && injection.pinRevision !== undefined && injection.pinRevision !== pinRev) {
            pinLine += ' · 已有 pin 登记 rev ' + injection.pinRevision + '，但会话快照尚未组装'
          }
        }
        return h('div', { className: 'dsv-card' }, [
          h('div', { key: 'h', className: 'dsv-card-head' }, [
            h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('spark', 14), '注入配额']),
            h('div', { key: 'r', className: 'dsv-row' }, [
              h('span', { key: 'u', className: 'dsv-card-sub' }, v3Bytes(used) + ' / ' + v3Bytes(total) + ' · 约 ' + v3Tokens(metrics.tokens && metrics.tokens.estimate)),
              h('button', { key: 'b', type: 'button', className: 'dsv-btn ghost sm', onClick: () => setSnapshotOpen(!snapshotOpen) }, snapshotOpen ? '收起文本' : '查看文本'),
            ]),
          ]),
          h('div', { key: 'bar', className: 'dsv-injection-bar' }, segs.length > 0 ? segs : [h('span', { key: 'e', style: { flex: '1', background: 'var(--dsv-panel-2)' } })]),
          h('div', { key: 'legend', className: 'dsv-legend' }, layers.map((layer) => h('div', { key: layer.layer, className: 'dsv-legend-row' }, [
            h('span', { key: 'd', className: 'dsv-dot', style: { background: colorOf[layer.layer] || 'var(--dsv-accent)' } }),
            layerTag(layer.layer),
            h('span', { key: 'n', className: 'dsv-legend-name' }, layer.chinese || layer.layer),
            h('span', { key: 'c', className: 'dsv-legend-num' }, layer.shown + '/' + layer.total + ' 条' + (layer.bytes > 0 ? ' · ' + v3Bytes(layer.bytes) + ' / ' + v3Bytes(layer.quotaBytes) : '')),
            layer.truncated ? h('span', { key: 't', className: 'dsv-chip warn' }, '已截断') : null,
          ]))),
          h('div', { key: 'meta', className: 'dsv-pin' }, [
            'L1 详细情报默认不注入（0 B），用 recall_memory / get_memory 按需取。',
            h('br', { key: 'br' }),
            pinLine,
            isPinned ? null : h('span', { key: 'preview', className: 'dsv-chip solid', style: { marginLeft: '5px' } }, '非会话 pin · 预览'),
            ' · 估算口径：CJK-aware（中日韩约 0.7 tok/字），DSH len/4 粗估 ' + v3Tokens(metrics.tokens && metrics.tokens.dsh),
          ]),
          snapshotOpen ? h('pre', { key: 'pre', className: 'dsv-pre', style: { marginTop: '8px' } }, injection.text && injection.text.length > 0 ? injection.text : '（当前没有可注入的记忆；空层不占预算）') : null,
        ])
      }

      function renderOpsCard() {
        if (overview === null) return h('div', { className: 'dsv-card' }, h('div', { className: 'dsv-empty' }, '加载中…'))
        const model = overview.model || {}
        const cycles = overview.cyclesToday || { count: 0, max: 0 }
        const pendingIds = Array.isArray(overview.pendingReviews) ? overview.pendingReviews : []
        const lastCompaction = overview.lastCompaction || null
        const mode = V3_MODE_META[overview.autoMode] || { name: overview.autoMode, desc: '' }
        return h('div', { className: 'dsv-card' }, [
          h('div', { key: 'h', className: 'dsv-card-head' }, [
            h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('dream', 14), '自动梦境与当前状态']),
            h('button', { key: 'go', type: 'button', className: 'dsv-btn soft sm', onClick: () => setTab('dreams') }, ['进入梦境与复核', v3Icon('arrow-right', 12)]),
          ]),
          h('div', { key: 'rows', className: 'dsv-stack', style: { gap: '7px' } }, [
            h('div', { key: 'mode', className: 'dsv-row' }, [
              h('span', { key: 'l', className: 'dsv-muted', style: { flex: '0 0 70px' } }, '自主模式'),
              h('span', { key: 'v', style: { fontWeight: 650 } }, mode.name),
              h('span', { key: 'd', className: 'dsv-faint', style: { fontSize: '11px' } }, '自主' + (overview.autoDream ? '开启' : '关闭')),
            ]),
            h('div', { key: 'mode-desc', className: 'dsv-faint', style: { fontSize: '11px', lineHeight: 1.5, marginTop: '-4px' } }, mode.desc),
            h('div', { key: 'usage', className: 'dsv-row' }, [
              h('span', { key: 'l', className: 'dsv-muted', style: { flex: '0 0 70px' } }, '今日 cycle'),
              h('span', { key: 'v', className: 'dsv-mono' }, cycles.count + ' / ' + (cycles.max === undefined ? '—' : cycles.max)),
              h('span', { key: 'sep', className: 'dsv-faint' }, '·'),
              h('span', { key: 'l2', className: 'dsv-muted' }, '模型'),
              h('span', { key: 'v2' }, model.selected ? (model.provider + '/' + model.model) : '未选择（不运行模型调用）'),
            ]),
            h('div', { key: 'pending', className: 'dsv-row' }, [
              h('span', { key: 'l', className: 'dsv-muted', style: { flex: '0 0 70px' } }, '待复核'),
              pendingIds.length > 0
                ? h('button', { key: 'b', type: 'button', className: 'dsv-btn soft sm', onClick: () => setTab('dreams') }, [v3Icon('alert', 12), pendingIds.length + ' 项待处理'])
                : h('span', { key: 'v', className: 'dsv-muted' }, '无'),
            ]),
            h('div', { key: 'compact', className: 'dsv-row' }, [
              h('span', { key: 'l', className: 'dsv-muted', style: { flex: '0 0 70px' } }, '最近压缩'),
              lastCompaction
                ? h('span', { key: 'v', className: 'dsv-muted', style: { fontSize: '11.5px', overflowWrap: 'anywhere' } }, (lastCompaction.compactionId || '—') + (lastCompaction.status ? ' · ' + lastCompaction.status : '') + (lastCompaction.capturedAt ? ' · ' + v3Time(lastCompaction.capturedAt) : ''))
                : h('span', { key: 'v', className: 'dsv-faint', style: { fontSize: '11.5px' } }, '尚无捕获记录（压缩成功或用户明确记住时才会产生 L1）'),
            ]),
            h('div', { key: 'actions', className: 'dsv-row', style: { marginTop: '2px' } }, [
              h('button', { key: 'r', type: 'button', className: 'dsv-btn', disabled: overviewBusy, onClick: () => void refreshSession() }, [v3Icon('refresh', 12), '刷新注入快照']),
              h('button', { key: 'd', type: 'button', className: 'dsv-btn', disabled: overviewBusy, onClick: () => void loadOverview() }, [v3Icon('refresh', 12), overviewBusy ? '刷新中…' : '刷新概览']),
              h('button', { key: 'doc', type: 'button', className: 'dsv-btn', disabled: doctorBusy, onClick: () => void runDoctor() }, [v3Icon('stethoscope', 12), doctorBusy ? '诊断中…' : '运行 doctor']),
            ]),
          ]),
          overview.health && Array.isArray(overview.health.issues) && overview.health.issues.length > 0
            ? h('div', { key: 'issues', className: 'dsv-stack', style: { gap: '4px', marginTop: '9px' } }, overview.health.issues.map((issue, index) => h('div', { key: 'i' + index, className: 'dsv-row', style: { fontSize: '11px', color: 'var(--dsv-warn)' } }, [v3Icon('alert', 12), h('span', { key: 't' }, (issue.message || issue.code || String(issue)))])))
            : h('div', { key: 'ok', className: 'dsv-row', style: { marginTop: '9px', fontSize: '11px', color: 'var(--dsv-ok)' } }, [v3Icon('check', 12), '健康检查：未发现阻塞问题']),
          doctor !== null ? h('div', { key: 'doctor', style: { marginTop: '8px' } }, [
            h('div', { key: 'h', className: 'dsv-row', style: { fontSize: '11px' } }, [h('b', { key: 't' }, 'doctor'), h('span', { key: 's', className: 'dsv-faint' }, '（' + (doctor.ok ? 'ok' : '有问题') + ' · rev ' + (doctor.revision === undefined ? '?' : doctor.revision) + '）'), h('span', { key: 'sp', className: 'dsv-spacer' }), h('button', { key: 'c', type: 'button', className: 'dsv-btn ghost sm', onClick: () => setDoctor(null) }, '收起')]),
            h('pre', { key: 'p', className: 'dsv-pre' }, JSON.stringify(doctor, null, 2)),
          ]) : null,
        ])
      }

      function renderRevisionsCard() {
        const revs = overview && Array.isArray(overview.recentRevisions) ? overview.recentRevisions : []
        return h('div', { className: 'dsv-card' }, [
          h('div', { key: 'h', className: 'dsv-card-head' }, [h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('db', 14), '修订时间线']), h('span', { key: 's', className: 'dsv-card-sub' }, revs.length > 0 ? '最近 ' + revs.length + ' 代 · 不可变' : '尚无修订')]),
          revs.length === 0
            ? h('div', { key: 'e', className: 'dsv-empty' }, [h('div', { key: 't', className: 'dsv-empty-title' }, '还没有提交记录'), h('div', { key: 'h', className: 'dsv-empty-hint' }, '捕获一条 L1（压缩成功或 /remember）或运行一次梦境后会生成修订。')])
            : h('div', { key: 'tl', className: 'dsv-timeline' }, revs.map((rev) => h('div', { key: 'r' + rev.revision, className: 'dsv-tl-item' }, [
                h('div', { key: 'rev', className: 'dsv-tl-rev' }, 'r' + rev.revision),
                h('div', { key: 'b', className: 'dsv-tl-body' }, [
                  h('div', { key: 'reason', className: 'dsv-row', style: { gap: '5px' } }, [
                    h('span', { key: 'l' }, v3ReasonLabel(rev.reason)),
                    rev.revertedTo !== null && rev.revertedTo !== undefined ? h('span', { key: 'rv', className: 'dsv-chip warn' }, '回滚至 r' + rev.revertedTo) : null,
                  ]),
                  h('div', { key: 'meta', className: 'dsv-tl-meta' }, v3Time(rev.createdAt) + (rev.counts ? ' · L1 ' + (rev.counts.details || 0) + ' · L2 ' + (rev.counts.keys || 0) + ' · L3 ' + (rev.counts.experiences || 0) + ' · L4 ' + (rev.counts.capabilities || 0) : '') + ' · 父 r' + (rev.parent === null || rev.parent === undefined ? '—' : rev.parent)),
                ]),
              ]))),
        ])
      }

      function renderOverview() {
        if (overview === null) {
          return h('div', { className: 'dsv-card' }, h('div', { className: 'dsv-empty' }, [h('span', { key: 's', className: 'dsv-spin' }), h('div', { key: 't', className: 'dsv-empty-title' }, '加载记忆概览…')]))
        }
        return h('div', { className: 'dsv-stack' }, [
          renderKpis(),
          h('div', { key: 'grid', className: 'dsv-grid-2' }, [
            h('div', { key: 'left', className: 'dsv-stack' }, [renderInjectionCard(), renderRevisionsCard()]),
            h('div', { key: 'right', className: 'dsv-stack' }, [renderOpsCard()]),
          ]),
        ])
      }

      function renderItemDetail() {
        if (selected === null) {
          const meta = V3_LAYER_META[tab] || V3_LAYER_META.detail
          return h('div', { className: 'dsv-detail' }, h('div', { className: 'dsv-empty' }, [
            h('div', { key: 'i', className: 'dsv-empty-icon' }, v3Icon('layers', 18)),
            h('div', { key: 't', className: 'dsv-empty-title' }, '选择左侧条目查看证据链'),
            h('div', { key: 'h', className: 'dsv-empty-hint' }, meta.desc + ' 详情展示对象原文、直接与根证据、派生 children 与状态；可做用户反馈、遗忘（默认抑制重抽取）、仅归档保留与隐私擦除。'),
          ]))
        }
        if (selected.found !== true) return h('div', { className: 'dsv-detail' }, h('div', { className: 'dsv-empty' }, '未找到该对象。'))
        const obj = selected.object || {}
        const layer = selected.layer || obj.layer
        const meta = V3_LAYER_META[layer] || V3_LAYER_META.detail
        const ev = selected.evidence || {}
        const children = Array.isArray(selected.children) ? selected.children : []
        const metaRows = []
        const addMeta = (label, value, wide) => { if (value === undefined || value === null || value === '') return; metaRows.push(h('div', { key: 'm' + metaRows.length, className: 'dsv-kv-item' + (wide ? ' wide' : '') }, [h('span', { key: 'l', className: 'dsv-kv-label' }, label), h('span', { key: 'v', className: 'dsv-kv-val' }, String(value))])) }
        addMeta('ID', obj.id)
        addMeta('状态', V3_STATUS_LABEL[obj.status] || obj.status)
        addMeta('类型', layer === 'detail' ? (V3_DETAIL_KIND_LABEL[obj.kind] || obj.kind) : (layer === 'key' ? (V3_KEY_KIND_LABEL[obj.kind] || obj.kind) : ''))
        addMeta('范围', v3ScopeText(obj.scope))
        addMeta('信任', V3_TRUST_LABEL[obj.trust] || obj.trust)
        if (layer === 'key') addMeta('重要度', obj.importance !== undefined ? String(obj.importance) + ' / 5' : '')
        if (layer === 'key' && obj.profileSection) addMeta('画像分区', V3_PROFILE_LABEL[obj.profileSection] || obj.profileSection)
        if (layer === 'key' && obj.subjectKey) addMeta('主题键', obj.subjectKey)
        if (layer === 'detail') addMeta('证据等级', obj.evidenceGrade === 'primary' ? 'primary · 一手' : 'checkpoint · 摘要/派生')
        if (layer === 'detail' && obj.source) addMeta('来源', (obj.source.actor || '?') + (obj.source.sessionId ? ' · ' + obj.source.sessionId : '') + (obj.source.seq !== undefined && obj.source.seq !== null ? ' #' + obj.source.seq : ''))
        if (layer === 'detail' && obj.source && obj.source.compactionId) addMeta('压缩', obj.source.compactionId + (obj.source.summarySeq !== undefined ? ' · summarySeq ' + obj.source.summarySeq : ''))
        if (layer === 'experience' || layer === 'capability') addMeta('置信度', obj.confidence || '—')
        if (layer === 'experience' && obj.context) addMeta('情境键', (obj.context.family || '') + ' · ' + String(obj.context.contextKey || '').slice(0, 10))
        if (obj.pin === true) addMeta('固定', 'pin')
        if (obj.userAccepted === true) addMeta('用户接受', 'userAccepted')
        if (obj.acceptedBy) addMeta('确认来源', obj.acceptedBy === 'user' ? '用户确认' : obj.acceptedBy)
        if (obj.acceptedAt) addMeta('确认时间', v3Time(obj.acceptedAt))
        if (obj.migrationAccepted === true) addMeta('迁移接受', 'migrationAccepted')
        if (obj.candidateReason) addMeta('候选原因', obj.candidateReason === 'insufficient-evidence' || obj.candidateReason === 'untrusted-evidence' ? '证据不足，不可激活' : obj.candidateReason)
        addMeta('创建', v3Time(obj.createdAt))
        addMeta('修订', obj.createdRevision !== undefined ? 'r' + obj.createdRevision : '')
        if (obj.verifiedAt) addMeta('验证', v3Time(obj.verifiedAt))
        if (obj.lastValidatedAt) addMeta('最近验证', v3Time(obj.lastValidatedAt))
        if (Array.isArray(obj.validations) && obj.validations.length > 0) addMeta('验证记录', obj.validations.length + ' 条')
        if (Array.isArray(obj.tags) && obj.tags.length > 0) addMeta('标签', obj.tags.join('、'), true)

        const contentBlocks = []
        if (layer === 'detail') {
          contentBlocks.push(h('div', { key: 'c', className: 'dsv-content' }, obj.content || ''))
          if (obj.quote) contentBlocks.push(h('div', { key: 'q', className: 'dsv-quote' }, '原话：「' + obj.quote + '」'))
          if (Array.isArray(obj.files) && obj.files.length > 0) contentBlocks.push(h('div', { key: 'f', className: 'dsv-faint', style: { fontSize: '11px', marginTop: '6px' } }, '文件：' + obj.files.map((f) => (f.action === 'modified' ? '✎ ' : '') + f.path).join('、')))
          if (Array.isArray(obj.externalRefs) && obj.externalRefs.length > 0) contentBlocks.push(h('div', { key: 'er', className: 'dsv-faint', style: { fontSize: '11px', marginTop: '4px', overflowWrap: 'anywhere' } }, '外部坐标：' + obj.externalRefs.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('、')))
        } else if (layer === 'key') {
          contentBlocks.push(h('div', { key: 'c', className: 'dsv-content' }, obj.statement || ''))
        } else if (layer === 'experience') {
          const rows = [['情境', obj.situation], ['洞见', obj.insight], ['做法', obj.action], ['结果', obj.outcome], ['边界', obj.limits]].filter((row) => row[1])
          contentBlocks.push(h('div', { key: 'c', className: 'dsv-stack', style: { gap: '6px' } }, rows.map((row, index) => h('div', { key: 'r' + index }, [h('div', { key: 'l', className: 'dsv-faint', style: { fontSize: '10.5px', marginBottom: '1px' } }, row[0]), h('div', { key: 'v', className: 'dsv-content' }, row[1])]))))
        } else if (layer === 'capability') {
          contentBlocks.push(h('div', { key: 'c', className: 'dsv-content' }, obj.principle || ''))
          if (Array.isArray(obj.procedure) && obj.procedure.length > 0) contentBlocks.push(h('div', { key: 'p', style: { marginTop: '7px' } }, [h('div', { key: 'l', className: 'dsv-faint', style: { fontSize: '10.5px', marginBottom: '3px' } }, '步骤'), h('ol', { key: 'ol', style: { margin: 0, paddingLeft: '18px', fontSize: '12px', lineHeight: 1.65 } }, obj.procedure.map((step, index) => h('li', { key: 's' + index }, step)))]))
          if (obj.trigger) contentBlocks.push(h('div', { key: 'tr', style: { marginTop: '7px', fontSize: '12px' } }, [h('span', { key: 'l', className: 'dsv-faint' }, '触发：'), obj.trigger]))
          if (obj.guardrails) contentBlocks.push(h('div', { key: 'g', style: { marginTop: '4px', fontSize: '12px' } }, [h('span', { key: 'l', className: 'dsv-faint' }, '护栏：'), Array.isArray(obj.guardrails) ? obj.guardrails.join('；') : obj.guardrails]))
          if (obj.limits) contentBlocks.push(h('div', { key: 'lim', style: { marginTop: '4px', fontSize: '12px' } }, [h('span', { key: 'l', className: 'dsv-faint' }, '边界：'), obj.limits]))
        }

        const detailNodes = [
          h('div', { key: 'head', className: 'dsv-row' }, [layerTag(layer), h('span', { key: 'n', className: 'dsv-card-sub' }, meta.name), statusChip(obj.status), obj.pin === true ? chip('pin', 'warn') : null, obj.trust === 'trusted' && obj.pin !== true && obj.userAccepted !== true ? chip('受保护', 'warn') : null, obj.userAccepted === true ? chip('用户确认', 'ok') : null, obj.status === 'candidate' && obj.candidateReason ? chip('证据不足，不可激活', 'warn') : null, h('span', { key: 'sp', className: 'dsv-spacer' }), h('span', { key: 'id', className: 'dsv-mono dsv-faint', title: obj.id }, String(obj.id).slice(0, 14) + '…')]),
          h('div', { key: 'title', className: 'dsv-detail-title' }, obj.title || '（无标题）'),
          h('div', { key: 'content', className: 'dsv-section' }, contentBlocks),
          h('div', { key: 'meta', className: 'dsv-section' }, [h('div', { key: 't', className: 'dsv-section-title' }, '属性'), h('div', { key: 'kv', className: 'dsv-kv' }, metaRows)]),
        ]

        if (layer !== 'detail') {
          const details = Array.isArray(ev.details) ? ev.details : []
          detailNodes.push(h('div', { key: 'ev', className: 'dsv-section' }, [
            h('div', { key: 't', className: 'dsv-section-title' }, ['证据链', chip('根证据 ' + ((ev.rootDetailIds || []).length), 'solid'), chip('primary 来源族 ' + ((ev.primaryFamilies || []).length), ev.primaryFamilies && ev.primaryFamilies.length > 0 ? 'ok' : 'warn')]),
            details.length === 0
              ? h('div', { key: 'e', className: 'dsv-faint', style: { fontSize: '11.5px' } }, '无自下层可解析的证据（候选/未验证）。')
              : details.slice(0, 10).map((detail) => h('div', { key: detail.id, className: 'dsv-evidence' }, [
                  h('div', { key: 'h', className: 'dsv-evidence-head' }, [chip(detail.evidenceGrade === 'primary' ? 'primary' : 'checkpoint', detail.evidenceGrade === 'primary' ? 'ok' : 'warn'), chip(V3_DETAIL_KIND_LABEL[detail.kind] || detail.kind || 'detail', 'solid'), h('span', { key: 'id', className: 'dsv-mono' }, String(detail.id).slice(0, 12) + '…'), h('span', { key: 'ts', className: 'dsv-faint' }, v3Time(detail.createdAt))]),
                  h('div', { key: 't', className: 'dsv-evidence-title' }, detail.title || ''),
                  h('div', { key: 'c', className: 'dsv-evidence-text' }, detail.content || ''),
                  detail.quote ? h('div', { key: 'q', className: 'dsv-quote' }, '原话：「' + detail.quote + '」') : null,
                ])),
            details.length > 10 ? h('div', { key: 'more', className: 'dsv-faint', style: { fontSize: '11px' } }, '…另有 ' + (details.length - 10) + ' 条根证据（用 get_memory 查看全部）') : null,
          ]))
        }

        if (children.length > 0) {
          detailNodes.push(h('div', { key: 'children', className: 'dsv-section' }, [
            h('div', { key: 't', className: 'dsv-section-title' }, '派生它的对象（' + children.length + '）'),
            h('div', { key: 'list', className: 'dsv-row', style: { gap: '5px' } }, children.slice(0, 18).map((child) => h('button', { key: child.id, type: 'button', className: 'dsv-chip info', style: { cursor: 'pointer' }, title: child.title || child.id, onClick: () => { setTab(child.layer); setSelected(null); void openItem(child.id) } }, [layerTag(child.layer), h('span', { key: 't' }, v3Short(child.title || child.id, 34))]))),
          ]))
        }

        if (layer === 'capability') {
          // E3 operator validation: command/bridge only — the dream model can
          // never write `validations` (pin/userAccepted/validations are
          // operator-signed). Kept next to the evidence chain so the operator
          // sees which derived L3 is being validated.
          const derivedL3 = Array.isArray(obj.derivedFrom) ? obj.derivedFrom : []
          const validations = Array.isArray(obj.validations) ? obj.validations : []
          const effectiveL3 = validateL3 || (derivedL3.length > 0 ? derivedL3[0] : '')
          detailNodes.push(h('div', { key: 'operator-validate', className: 'dsv-section' }, [
            h('div', { key: 't', className: 'dsv-section-title' }, ['操作员验证（E3）', chip('模型不可写', 'solid'), chip('已有验证 ' + validations.length, validations.length > 0 ? 'ok' : 'solid')]),
            h('div', { key: 'hint', className: 'dsv-muted', style: { fontSize: '11.5px', lineHeight: 1.6 } }, '在独立情境中验证该能力：成功会在证据充分时把候选/过期/有争议的 L4 激活为 active，失败会把 active 降为 contested。会写入一条 operator 签名的 primary L1 与验证记录（同一修订）。模型梦境无法写这些字段，命令行入口是 /memory validate <capabilityId> <l3Id> <success|failure> [--note <text>]。'),
            derivedL3.length === 0
              ? h('div', { key: 'none', className: 'dsv-faint', style: { fontSize: '11.5px' } }, '该能力没有可验证的来源 L3。')
              : h('div', { key: 'form', className: 'dsv-stack', style: { gap: '6px' } }, [
                  h('div', { key: 'row', className: 'dsv-row' }, [
                    h('span', { key: 'l', className: 'dsv-muted', style: { fontSize: '11px', flex: '0 0 64px' } }, '来源 L3'),
                    h('select', { key: 's', className: 'dsv-select', value: effectiveL3, onChange: (e) => { setValidateArm(null); setValidateL3(e.target.value) } }, derivedL3.map((id) => h('option', { key: id, value: id }, id))),
                    h('input', { key: 'n', className: 'dsv-input', style: { flex: '1 1 150px' }, placeholder: '备注（可选，写入验证记录）', value: validateNote, onChange: (e) => setValidateNote(e.target.value) }),
                  ]),
                  h('div', { key: 'a', className: 'dsv-row' }, validateArm === null
                    ? [
                        h('button', { key: 'ok', type: 'button', className: 'dsv-btn sm', disabled: validateBusy, onClick: () => setValidateArm('success') }, [v3Icon('check', 12), '记录验证成功…']),
                        h('button', { key: 'no', type: 'button', className: 'dsv-btn danger sm', disabled: validateBusy, onClick: () => setValidateArm('failure') }, [v3Icon('x', 12), '记录验证失败…']),
                      ]
                    : [
                        h('span', { key: 'w', className: 'dsv-faint', style: { fontSize: '10.5px' } }, validateArm === 'success' ? '将写入 operator 签名 L1 并尝试激活该能力；' : '将把 active 能力降为 contested；'),
                        h('button', { key: 'go', type: 'button', className: 'dsv-btn primary sm', disabled: validateBusy, onClick: () => void submitCapabilityValidation(obj.id, validateArm, effectiveL3) }, validateBusy ? '写入中…' : (validateArm === 'success' ? '确认记录成功' : '确认记录失败')),
                        h('button', { key: 'c', type: 'button', className: 'dsv-btn sm', onClick: () => setValidateArm(null) }, '取消'),
                      ]),
                  validations.length > 0
                    ? h('div', { key: 'list', className: 'dsv-faint', style: { fontSize: '10.5px', overflowWrap: 'anywhere' } }, validations.slice(0, 5).map((v) => (v.outcome === 'success' ? '成功' : '失败') + ' · ' + String(v.l3Id || '') + ' · ' + String(v.contextKey || '').slice(0, 10)).join('；'))
                    : null,
                ]),
          ]))
        }

        const actionNodes = []
        if (layer !== 'detail') {
          actionNodes.push(h('div', { key: 'fb', className: 'dsv-actions' }, [
            h('span', { key: 'l', className: 'dsv-muted', style: { fontSize: '11px' } }, '用户反馈：'),
            h('button', { key: 'u', type: 'button', className: 'dsv-btn sm', disabled: listBusy, onClick: () => void feedback(obj.id, 'useful') }, [v3Icon('check', 12), '有用']),
            h('button', { key: 'n', type: 'button', className: 'dsv-btn sm', disabled: listBusy, onClick: () => void feedback(obj.id, 'useless') }, [v3Icon('x', 12), '没用']),
            h('button', { key: 'e', type: 'button', className: 'dsv-btn sm', disabled: listBusy, onClick: () => void feedback(obj.id, 'expired') }, [v3Icon('clock', 12), '已过期']),
            h('button', { key: 'c', type: 'button', className: 'dsv-btn sm', disabled: listBusy, onClick: () => void feedback(obj.id, 'corrected') }, [v3Icon('edit', 12), '已纠正']),
            h('span', { key: 'hint', className: 'dsv-faint', style: { fontSize: '10.5px' } }, '用户动作会追加 L1 并调整该对象状态'),
          ]))
        }
        actionNodes.push(h('div', { key: 'danger', className: 'dsv-actions' }, [
          h('button', { key: 's', type: 'button', className: 'dsv-btn sm', disabled: listBusy, onClick: () => void forget(obj.id, 'suppress') }, [v3Icon('shield', 12), '遗忘（抑制重抽取）']),
          h('button', { key: 'a', type: 'button', className: 'dsv-btn sm', disabled: listBusy, onClick: () => void forget(obj.id, 'archive') }, [v3Icon('archive', 12), '仅归档（保留，不抑制）']),
          h('span', { key: 'sp', className: 'dsv-spacer' }),
          armPurge === obj.id
            ? [
                h('span', { key: 'w', className: 'dsv-faint', style: { fontSize: '10.5px' } }, '将物理删除四层/索引/草稿/备份相关内容（DSH 会话日志除外）'),
                h('button', { key: 'ok', type: 'button', className: 'dsv-btn danger sm', disabled: listBusy, onClick: () => void purge(obj.id, null) }, '确认隐私硬擦除'),
                h('button', { key: 'c', type: 'button', className: 'dsv-btn sm', onClick: () => setArmPurge(null) }, '取消'),
              ]
            : h('button', { key: 'p', type: 'button', className: 'dsv-btn danger sm', disabled: listBusy, onClick: () => setArmPurge(obj.id) }, [v3Icon('trash', 12), '隐私硬擦除…']),
        ]))
        detailNodes.push(h('div', { key: 'actions', className: 'dsv-section' }, actionNodes))
        return h('div', { className: 'dsv-detail' }, detailNodes)
      }

      function renderLayer() {
        const meta = V3_LAYER_META[tab] || V3_LAYER_META.detail
        const items = list && Array.isArray(list.items) ? list.items : []
        const total = list ? (list.total === undefined ? items.length : list.total) : 0
        return h('div', { className: 'dsv-stack' }, [
          h('div', { key: 'context', className: 'dsv-row' }, [
            layerTag(tab),
            h('span', { key: 'n', style: { fontWeight: 650, fontSize: '13.5px' } }, meta.name),
            h('span', { key: 'd', className: 'dsv-muted', style: { fontSize: '11.5px' } }, meta.desc),
          ]),
          h('div', { key: 'bar', className: 'dsv-card' }, [
            h('div', { key: 'row', className: 'dsv-row' }, [
              h('div', { key: 'search', className: 'dsv-row', style: { flex: '1 1 260px', gap: '0', position: 'relative' } }, [
                h('span', { key: 'icon', style: { position: 'absolute', left: '9px', display: 'inline-flex', color: 'var(--dsv-faint)', pointerEvents: 'none' } }, v3Icon('search', 14)),
                h('input', { key: 'i', className: 'dsv-input', style: { width: '100%', paddingLeft: '29px' }, placeholder: '搜索' + meta.code + '（3+ 字符走 FTS trigram，短词走 LIKE）', value: query, onChange: (e) => setQuery(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') doSearch() } }),
              ]),
              h('select', { key: 's', className: 'dsv-select', value: statusFilter, onChange: (e) => setStatusFilter(e.target.value), 'aria-label': '状态筛选' }, (tab === 'detail' ? ['all', 'recorded', 'corrected'] : ['all', 'active', 'candidate', 'contested', 'superseded', 'expired', 'rejected', 'archived']).map((s) => h('option', { key: s, value: s }, s === 'all' ? '全部状态' : (V3_STATUS_LABEL[s] || s)))),
              h('button', { key: 'b', type: 'button', className: 'dsv-btn primary', disabled: listBusy, onClick: () => void doSearch() }, listBusy ? [h('span', { key: 's', className: 'dsv-spin' }), '检索中…'] : [v3Icon('search', 12), '搜索']),
              h('button', { key: 'r', type: 'button', className: 'dsv-btn ghost', disabled: listBusy, title: '刷新当前列表', onClick: () => void loadList(tab, query.trim(), statusFilter, cursor) }, v3Icon('refresh', 14)),
            ]),
            tab === 'detail'
              ? h('div', { key: 'remember', className: 'dsv-row', style: { marginTop: '8px' } }, [
                  h('input', {
                    key: 'i',
                    className: 'dsv-input',
                    style: { flex: '1 1 260px' },
                    placeholder: '手动记住此条：输入要长期记住的内容（<private> 自动移除）',
                    'aria-label': '手动记住内容',
                    value: rememberText,
                    onChange: (e) => setRememberText(e.target.value),
                    onKeyDown: (e) => { if (e.key === 'Enter') { if (typeof e.preventDefault === 'function') e.preventDefault(); void submitRemember() } },
                  }),
                  h('button', { key: 'b', type: 'button', className: 'dsv-btn primary', disabled: rememberBusy, onClick: () => void submitRemember() }, rememberBusy ? [h('span', { key: 's', className: 'dsv-spin' }), '保存中…'] : [v3Icon('edit', 12), '记住此条']),
                  h('span', { key: 'h', className: 'dsv-faint', style: { fontSize: '10.5px' } }, '直接写入 primary L1（等价 /remember，不需要模型 token）'),
                ])
              : null,
            h('div', { key: 'meta', className: 'dsv-row', style: { marginTop: '8px' } }, [
              h('span', { key: 'ts', className: 'dsv-chip solid' }, '共 ' + total + ' 条'), list ? h('span', { key: 'rev', className: 'dsv-faint', style: { fontSize: '11px' } }, 'revision ' + list.revision + (list.indexRebuilt ? ' · 索引已重建' : '')) : null,
              h('span', { key: 'sp', className: 'dsv-spacer' }),
              h('span', { key: 'h', className: 'dsv-faint', style: { fontSize: '10.5px' } }, '左选条目 → 右看证据链；点击「派生它的对象」可跳层'),
            ]),
          ]),
          h('div', { key: 'browser', className: 'dsv-browser' }, [
            h('div', { key: 'list', className: 'dsv-list' }, items.length === 0
              ? h('div', { className: 'dsv-empty', style: { border: '1px dashed var(--dsv-border)', borderRadius: '12px' } }, [
                  h('div', { key: 'i', className: 'dsv-empty-icon' }, v3Icon('search', 18)),
                  h('div', { key: 't', className: 'dsv-empty-title' }, listBusy ? '检索中…' : (query.trim().length > 0 ? '没有匹配「' + query.trim() + '」的条目' : '这一层还没有条目')),
                  h('div', { key: 'h', className: 'dsv-empty-hint' }, tab === 'detail' ? 'L1 来自成功的会话压缩（capture-extract）或用户明确要求记住（remember）；普通对话不会写入。' : '上层对象由梦境整理产生：先有 L1，再 integrate 到 L2、distill 到 L3、generalize 到 L4。'),
                ])
              : items.map((item) => {
                  const metaColor = (V3_LAYER_META[item.layer] || {}).color || 'var(--dsv-accent)'
                  const isSel = selected && selected.object && selected.object.id === item.id
                  return h('button', {
                    key: item.id,
                    type: 'button',
                    className: 'dsv-item',
                    'data-sel': isSel ? '1' : '0',
                    style: { '--item-color': metaColor },
                    onClick: () => void openItem(item.id),
                  }, [
                    h('div', { key: 'm', className: 'dsv-item-meta' }, [
                      statusChip(item.status),
                      item.kind ? h('span', { key: 'k' }, V3_DETAIL_KIND_LABEL[item.kind] || V3_KEY_KIND_LABEL[item.kind] || item.kind) : null,
                      item.profileSection ? h('span', { key: 'ps' }, V3_PROFILE_LABEL[item.profileSection] || item.profileSection) : null,
                      item.pin === true ? h('span', { key: 'pin', style: { color: 'var(--dsv-warn)' } }, '⌖ pin') : null,
                      item.userAccepted === true ? h('span', { key: 'ua', style: { color: 'var(--dsv-ok, var(--dsv-accent))' } }, '用户确认') : null,
                      item.importance !== null && item.importance !== undefined ? h('span', { key: 'imp' }, '权重 ' + item.importance) : null,
                      h('span', { key: 'sp', className: 'dsv-spacer' }),
                      h('span', { key: 'id', className: 'dsv-mono' }, String(item.id).slice(0, 10)),
                    ]),
                    h('div', { key: 't', className: 'dsv-item-title' }, item.title || '（无标题）'),
                    h('div', { key: 's', className: 'dsv-item-snippet' }, v3Short(item.summary || item.snippet || '', 150)),
                    Array.isArray(item.tags) && item.tags.length > 0 ? h('div', { key: 'tags', className: 'dsv-row', style: { gap: '4px', marginTop: '5px' } }, item.tags.slice(0, 4).map((tag) => h('span', { key: tag, className: 'dsv-chip solid', style: { fontSize: '10px' } }, tag))) : null,
                  ])
                })),
            renderItemDetail(),
          ]),
          list && (cursorStack.length > 0 || (list.nextCursor !== null && list.nextCursor !== undefined))
            ? h('div', { key: 'pager', className: 'dsv-pagination' }, [
                h('span', { key: 'i' }, '第 ' + (cursor + 1) + '–' + Math.min(cursor + items.length, total) + ' 条 / 共 ' + total + ' 条'),
                h('div', { key: 'b', className: 'dsv-row' }, [
                  h('button', { key: 'p', type: 'button', className: 'dsv-btn sm', disabled: listBusy || cursorStack.length === 0, onClick: prevPage }, [v3Icon('chevron-left', 12), '上一页']),
                  h('button', { key: 'n', type: 'button', className: 'dsv-btn sm', disabled: listBusy || list.nextCursor === null || list.nextCursor === undefined, onClick: nextPage }, ['下一页', v3Icon('chevron-right', 12)]),
                ]),
              ])
            : null,
        ])
      }

      function reviewArtifactOps() {
        if (!review || !review.artifact) return []
        const patch = review.artifact.patch || {}
        return Array.isArray(patch.ops) ? patch.ops : []
      }
      function reviewVerdicts() {
        const validation = review && review.artifact ? review.artifact.validation : null
        const list = validation && Array.isArray(validation.ops) ? validation.ops : []
        const map = {}
        for (const item of list) if (item && Number.isInteger(item.index)) map[item.index] = item
        return map
      }

      function renderReviewPanel() {
        if (review === null) {
          return h('div', { className: 'dsv-detail' }, h('div', { className: 'dsv-empty' }, [
            h('div', { key: 'i', className: 'dsv-empty-icon' }, v3Icon('dream', 18)),
            h('div', { key: 't', className: 'dsv-empty-title' }, '选择一个待复核提案'),
            h('div', { key: 'h', className: 'dsv-empty-hint' }, '提案包含模型给出的结构化工件（ops）与确定性 validator 的报告；可全部接受、按 op 选择接受，或拒绝。只有「待人工确认」的条目可以勾选；已自动应用/已拒绝的条目仅作记录。接受会生成新修订，拒绝不会改变 store。'),
          ]))
        }
        const artifact = review.artifact || {}
        const patch = artifact.patch || {}
        const validation = artifact.validation || {}
        const rev = artifact.review || {}
        const meta = v3ReviewMeta(artifact, review)
        const ops = reviewArtifactOps()
        const verdicts = reviewVerdicts()
        const status = rev.status || 'pending'
        const pending = status === 'pending' || status === 'partial'
        const vOps = Array.isArray(validation.ops) ? validation.ops : []
        const autoN = vOps.filter((o) => o.decision === 'accept').length
        const reviewN = vOps.filter((o) => o.decision === 'review').length
        const rejectN = vOps.filter((o) => o.decision === 'reject').length
        // Only pending indexes may ever be sent to review.accept. Ops the policy
        // already applied (or rejected) are audit history, not selectable items;
        // sending them back triggers the backend's "op-index-not-pending".
        let pendingIndexes = Array.isArray(review.pendingOpIndexes)
          ? review.pendingOpIndexes
          : (Array.isArray(rev.pendingOpIndexes) ? rev.pendingOpIndexes : null)
        if (pendingIndexes === null) {
          pendingIndexes = (Array.isArray(rev.ops) ? rev.ops : [])
            .filter((entry) => entry && entry.decision === 'review')
            .map((entry) => entry.index)
        }
        const pendingSet = new Set(pendingIndexes)
        // E4: only ops an explicit acceptance would actually apply are offered
        // for acceptance; an unacceptable review must say why, not look broken.
        const acceptableIndexes = (Array.isArray(rev.acceptableOpIndexes) ? rev.acceptableOpIndexes : pendingIndexes)
          .filter((index) => pendingSet.has(index))
        const acceptableSet = new Set(acceptableIndexes)
        const unacceptablePending = pendingIndexes.filter((index) => !acceptableSet.has(index))
        const selectedPending = acceptableIndexes.filter((index) => reviewPick[index] === true)
        const revOps = {}
        if (Array.isArray(rev.ops)) for (const entry of rev.ops) if (entry && Number.isInteger(entry.index)) revOps[entry.index] = entry
        const baseShown = rev.baseRevision !== undefined ? rev.baseRevision : (patch.baseRevision !== undefined ? patch.baseRevision : null)
        const currentForStale = (review.currentRevision !== undefined && review.currentRevision !== null)
          ? review.currentRevision
          : (dreams && dreams.currentRevision !== undefined && dreams.currentRevision !== null
            ? dreams.currentRevision
            : (overview && overview.revision !== undefined ? overview.revision : null))
        const isStale = pending && baseShown !== null && baseShown !== undefined &&
          currentForStale !== null && currentForStale !== undefined && Number(baseShown) !== Number(currentForStale)
        const reviewStatusKey = status === 'pending' ? 'candidate'
          : (status === 'accepted' || status === 'applied' ? 'active'
            : (status === 'rejected' ? 'rejected'
              : (status === 'rolled_back' ? 'archived' : (status === 'partial' ? 'partial' : 'candidate'))))
        return h('div', { className: 'dsv-detail' }, [
          h('div', { key: 'head', className: 'dsv-row' }, [
            h('span', { className: 'dsv-chip ' + (V3_STAGE_TONE[patch.stage] || 'solid') }, V3_STAGE_LABEL[patch.stage] || patch.stage || 'dream'),
            statusChip(reviewStatusKey),
            isStale ? chip('已过期 · 不可接受', 'warn') : null,
            h('span', { key: 'id', className: 'dsv-mono dsv-faint' }, review.id || ''),
            h('span', { key: 'sp', className: 'dsv-spacer' }),
            h('button', { key: 'x', type: 'button', className: 'dsv-btn ghost sm', onClick: () => setReview(null) }, [v3Icon('x', 12), '关闭']),
          ]),
          h('div', { key: 'title', className: 'dsv-detail-title' }, patch.summary || '梦境提案'),
          h('div', { key: 'meta', className: 'dsv-kv', style: { marginBottom: '8px' } }, [
            h('div', { key: 'base', className: 'dsv-kv-item' }, [h('span', { key: 'l', className: 'dsv-kv-label' }, 'baseRevision'), h('span', { key: 'v', className: 'dsv-kv-val' }, String(baseShown === null ? '—' : baseShown) + (currentForStale !== null && currentForStale !== undefined ? ' / 当前 ' + currentForStale : ''))]),
            h('div', { key: 'model', className: 'dsv-kv-item' }, [h('span', { key: 'l', className: 'dsv-kv-label' }, '模型'), h('span', { key: 'v', className: 'dsv-kv-val' }, v3ReviewModelText(meta))]),
            h('div', { key: 'usage', className: 'dsv-kv-item' }, [h('span', { key: 'l', className: 'dsv-kv-label' }, '用量'), h('span', { key: 'v', className: 'dsv-kv-val' }, v3ReviewUsageText(meta.usage))]),
            h('div', { key: 'time', className: 'dsv-kv-item' }, [h('span', { key: 'l', className: 'dsv-kv-label' }, '创建'), h('span', { key: 'v', className: 'dsv-kv-val' }, v3Time(rev.createdAt || patch.createdAt || artifact.job?.createdAt))]),
          ]),
          isStale ? h('div', { key: 'stale', className: 'dsv-alert warn', style: { marginBottom: '8px' } }, [
            v3Icon('alert', 15),
            h('div', { key: 'b', className: 'dsv-alert-body' }, [
              h('div', { key: 't', className: 'dsv-alert-title' }, '此复核已过期（stale），不能再接受'),
              h('div', { key: 'd' }, '提案基于修订 ' + baseShown + '，当前已是修订 ' + currentForStale + '（之后的梦境或写入提交了新修订）。此时接受会被拒绝；请「拒绝并关闭」这条提案，再重新运行梦境。'),
            ]),
          ]) : null,
          h('div', { key: 'verdict', className: 'dsv-row', style: { marginBottom: '8px' } }, [
            chip('validator accept ' + autoN, autoN > 0 ? 'ok' : 'solid'),
            chip('review ' + reviewN, reviewN > 0 ? 'warn' : 'solid'),
            chip('reject ' + rejectN, rejectN > 0 ? 'err' : 'solid'),
            validation.ok === false ? chip('validator 未通过', 'err') : chip('validator ok', 'ok'),
            pending && !isStale ? chip('待人工确认 ' + pendingIndexes.length + ' 项 · 已勾选 ' + selectedPending.length + ' 项', 'accent') : null,
            pending && !isStale && unacceptablePending.length > 0 ? chip('不可接受 ' + unacceptablePending.length + ' 项 · 证据不足，不可激活', 'err') : null,
            reviewN > 0 && patch.stage === 'generalize' && autoN === 0 ? h('span', { key: 'h', className: 'dsv-faint', style: { fontSize: '10.5px' } }, '无迁移验证的 L4 需要人工确认') : null,
          ]),
          ops.length === 0 ? h('div', { key: 'no', className: 'dsv-empty' }, '没有 ops') : h('div', { key: 'ops' }, ops.map((op, index) => {
            const verdict = verdicts[index] || null
            const revOp = revOps[index] || null
            const decision = (revOp && revOp.decision) || (verdict && verdict.decision) || null
            const isPendingOp = pendingSet.has(index)
            const isAcceptableOp = acceptableSet.has(index)
            const picked = pending && !isStale && isPendingOp && isAcceptableOp && reviewPick[index] === true
            const fields = v3OpFields(op)
            const reasons = (revOp && Array.isArray(revOp.reasons) && revOp.reasons.length > 0)
              ? revOp.reasons
              : (verdict && Array.isArray(verdict.reasons) ? verdict.reasons : [])
            // U2: old→new diff. `before` values are derived by the bridge/command
            // from the generation at review.baseRevision (create ops: old=∅).
            const diffOp = (review.diff && Array.isArray(review.diff.ops))
              ? (review.diff.ops.find((entry) => entry && entry.index === index) || null)
              : null
            const changes = diffOp && Array.isArray(diffOp.changes) ? diffOp.changes : []
            const diffTitle = '旧值 → 新值'
              + (diffOp && diffOp.isCreate ? '（新建，旧值 ∅）' : (diffOp && diffOp.beforeSource === 'current' ? '（旧值取自当前库；base 修订不可读）' : (diffOp && diffOp.beforeSource === 'unavailable' ? '（旧值不可读）' : '')))
            const diffNode = changes.length > 0
              ? h('div', { key: 'diff', className: 'dsv-op-diff' }, [
                  h('div', { key: 'dh', className: 'dsv-op-diff-title' }, diffTitle),
                  ...changes.map((change, ci) => h('div', { key: 'c' + ci, className: 'dsv-op-change' }, [
                    h('span', { key: 'f', className: 'dsv-op-change-field' }, V3_DIFF_FIELD_LABEL[change.field] || change.field),
                    h('span', { key: 'b', className: 'dsv-op-change-before' }, '旧：' + (change.beforeAvailable === false ? '旧值不可读' : v3DiffValue(change.before))),
                    h('span', { key: 'a', className: 'dsv-op-change-after' }, '新：' + v3DiffValue(change.after)),
                    change.proposed !== undefined ? h('span', { key: 'p', className: 'dsv-op-change-note' }, '拟议：' + v3DiffValue(change.proposed)) : null,
                    change.note ? h('span', { key: 'n', className: 'dsv-op-change-note' }, change.note) : null,
                  ]))
                ])
              : (diffOp && diffOp.note ? h('div', { key: 'diffnote', className: 'dsv-op-diff-note' }, diffOp.note) : null)
            return h('div', { key: 'op' + index, className: 'dsv-op', 'data-picked': picked ? '1' : '0' }, [
              pending && !isStale && isPendingOp && isAcceptableOp ? h('input', { key: 'c', type: 'checkbox', checked: picked, 'aria-label': '选择 op ' + index + '（待人工确认）', style: { marginTop: '4px' }, onChange: (e) => setReviewPick(Object.assign({}, reviewPick, { [index]: e.target.checked })) }) : null,
              h('div', { key: 'b', className: 'dsv-op-body' }, [
                h('div', { key: 'h', className: 'dsv-op-head' }, [
                  h('span', { key: 'idx', className: 'dsv-faint dsv-mono' }, '[' + index + ']'),
                  h('span', { key: 'type', className: 'dsv-op-type' }, v3OpLabel(op)),
                  op.tmpId ? h('span', { key: 'tmp', className: 'dsv-chip solid' }, 'tmpId ' + op.tmpId) : null,
                  (op.id || op.target) ? h('span', { key: 'id', className: 'dsv-mono dsv-faint' }, op.id || op.target) : null,
                  decision ? h('span', { key: 'dec', className: 'dsv-chip ' + (decision === 'accept' ? 'ok' : decision === 'review' ? 'warn' : 'err') }, decision === 'accept' ? (pending ? '已自动应用' : '已应用') : decision === 'review' ? '待人工确认' : (decision === 'reject' ? '已拒绝' : decision)) : null,
                  (verdict && verdict.protectedTarget === true) || (revOp && revOp.protectedTarget === true) ? h('span', { key: 'prot', className: 'dsv-chip warn' }, '受保护记录') : null,
                  pending && !isStale && isPendingOp && !isAcceptableOp ? h('span', { key: 'noacc', className: 'dsv-chip err' }, '不可接受（证据不足，不可激活）') : null,
                  reasons.filter((r) => r !== 'conservative-step-confirmation').map((r) => h('span', { key: r, className: 'dsv-chip warn' }, v3ReasonText(r))),
                ]),
                fields.length === 0 ? h('div', { key: 'j', className: 'dsv-mono dsv-faint', style: { fontSize: '11px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, JSON.stringify(op)) : h('dl', { key: 'kv', className: 'dsv-op-kv', style: { margin: 0 } }, fields.flatMap((row, i) => [h('dt', { key: 'dt' + i }, row[0]), h('dd', { key: 'dd' + i }, row[1])])),
                diffNode,
                h('details', { key: 'more', className: 'dsv-op-more', open: rawOpen['o' + index] === true, onToggle: (e) => setRawOpen(Object.assign({}, rawOpen, { ['o' + index]: e.currentTarget.open })) }, [h('summary', { key: 's' }, '原始 op JSON'), h('pre', { key: 'p', className: 'dsv-pre', style: { marginTop: '5px', maxHeight: '180px' } }, JSON.stringify(op, null, 2))]),
              ]),
            ])
          })),
          Array.isArray(validation.errors) && validation.errors.length > 0 ? h('div', { key: 'errs', className: 'dsv-alert err', style: { marginTop: '8px' } }, [v3Icon('alert', 14), h('div', { key: 'b', className: 'dsv-alert-body' }, ['validator 错误：', h('ul', { key: 'ul', style: { margin: '3px 0 0', paddingLeft: '16px' } }, validation.errors.slice(0, 8).map((e, i) => h('li', { key: i }, (e.message || e.code || '') + (e.id ? ' · ' + e.id : ''))))])]) : null,
          pending ? h('div', { key: 'actions', className: 'dsv-actions' }, isStale ? [
            h('span', { key: 'w', className: 'dsv-chip warn' }, '已过期 · 不能接受'),
            h('button', { key: 'rej', type: 'button', className: 'dsv-btn danger', disabled: dreamBusy, onClick: () => void submitReview(false, null) }, [v3Icon('x', 12), '拒绝并关闭']),
            h('span', { key: 'hint', className: 'dsv-faint', style: { fontSize: '10.5px' } }, '拒绝只改复核状态，不改记忆库；之后可重新运行梦境生成基于当前修订的新提案'),
          ] : [
            acceptableIndexes.length === 0 ? h('div', { key: 'noneacc', className: 'dsv-alert warn', style: { flex: '1 1 100%' } }, [
              v3Icon('alert', 14),
              h('div', { key: 'b', className: 'dsv-alert-body' }, [
                h('div', { key: 't', className: 'dsv-alert-title' }, '这条复核没有可接受的 ops（证据不足，不可激活）'),
                h('div', { key: 'd' }, '校验器判定这些待确认条目在用户确认下也无法应用（例如结构性证据不足，或只是模型请求人工复核的标记）。接受按钮已禁用；请「拒绝并关闭」这条复核，等有新的 primary 证据后再运行梦境。'),
              ]),
            ]) : null,
            h('span', { key: 'sum', className: 'dsv-faint', style: { fontSize: '11px' } }, '可接受 ' + acceptableIndexes.length + ' 项 · 待人工确认 ' + pendingIndexes.length + ' 项 · 已勾选 ' + selectedPending.length + ' 项' + (unacceptablePending.length > 0 ? ' · 不可接受 ' + unacceptablePending.length + ' 项' : '')),
            h('span', { key: 'sp', className: 'dsv-spacer' }),
            h('button', { key: 'all', type: 'button', className: 'dsv-btn primary', disabled: dreamBusy || acceptableIndexes.length === 0, onClick: () => void submitReview(true, null) }, [v3Icon('check', 12), '全部接受']),
            h('button', { key: 'sel', type: 'button', className: 'dsv-btn soft', disabled: dreamBusy || selectedPending.length === 0, onClick: () => { if (selectedPending.length === 0) { fail(new Error('至少选择一个待确认 op')); return } void submitReview(true, selectedPending.length === pendingIndexes.length ? null : selectedPending) } }, '接受所选（' + selectedPending.length + '）'),
            h('button', { key: 'rej', type: 'button', className: 'dsv-btn danger', disabled: dreamBusy, onClick: () => void submitReview(false, null) }, [v3Icon('x', 12), '拒绝提案']),
            h('span', { key: 'hint', className: 'dsv-faint', style: { fontSize: '10.5px', flex: '1 1 100%' } }, '只有「可接受」的待确认条会提交；「不可接受」= 证据不足、用户确认也无法激活，只能拒绝/关闭。接受 = 用户显式确认（trusted 证据）；受保护记录（pin/userAccepted/trusted）的语义修改只在接受后生效。'),
          ]) : h('div', { key: 'statusnote', className: 'dsv-row', style: { marginTop: '8px' } }, [chip('复核状态 · ' + status, 'solid'), rev.decidedAt ? h('span', { key: 't', className: 'dsv-faint', style: { fontSize: '11px' } }, v3Time(rev.decidedAt)) : null]),
        ])
      }

      function renderEvidenceGateCard() {
        const ev = overview && overview.evidence ? overview.evidence : null
        if (ev === null) return null
        const d = ev.details || {}
        const ak = ev.activeKeys || {}
        const gate = ev.gate || {}
        const distill = gate.distill || {}
        const generalize = gate.generalize || {}
        const fams = Array.isArray(ak.primaryFamilies) ? ak.primaryFamilies : []
        const minFamilies = ev.minFamilies || 2
        const hint = ev.hint || 'ready'
        // Honest counts: only live active primary-rooted L3s count, contexts
        // are the plugin-derived ones (stored model-chosen contextKey ignored),
        // and only operator-signed validations count.
        const activeExperiences = ev.activeExperiences || 0
        const eligibleExperiences = ev.eligibleExperiences || 0
        const contexts = ev.experienceContexts || 0
        const operatorValidations = ev.operatorValidations || 0
        let explain = ''
        if (hint === 'primary-missing') {
          explain = 'L3 / L4 为 0 是证据门槛，不是梦境没跑：当前 ' + (d.checkpoint || 0) + ' 条 L1 全是 checkpoint（迁移的 v2 会话摘要/画像 + 压缩兜底摘要），0 条 primary 一手证据；' + (ak.total || 0) + ' 条 active L2 全部只有 checkpoint 根源。validator / store 不变式不允许仅由压缩摘要支撑 active L3/L4，所以 distill 没有可处理输入（跳过原因 no-new-keys）。反复运行梦境或接受 checkpoint-only 候选不会解锁。解锁方式：下一次压缩成功后 capture-extract 会用你选的记忆模型从 shadowed 原始消息里抽取带原文/消息号核对的 primary L1（模型与 24k 输出上限已修好）；或在对话中明确要求「记住」。L3 active 需要 ≥2 个不同来源族（session）的 primary-rooted L2；L4 需要 ≥2 个不同情境的 active L3。'
        } else if (hint === 'single-family') {
          explain = '已有一手证据，但只覆盖 ' + fams.length + '/' + minFamilies + ' 个来源族（' + (fams.length > 0 ? fams.join('、') : '—') + '）。L3 active 需要 ≥2 个不同来源族（session）的 primary-rooted L2；再在别的会话产生 primary 证据后，distill 才能把经验晋升为 active。'
        } else if (hint === 'no-experiences') {
          explain = '已有 ' + (ak.primaryRooted || 0) + ' 条 primary-rooted active L2，覆盖 ' + fams.length + ' 个来源族（需要 ≥' + minFamilies + '）。条件已满足：下一轮整轮梦境会运行 distill 生成 L3 经验。'
        } else if (hint === 'experiences-not-rooted') {
          explain = '已有 ' + activeExperiences + ' 条 active L3，但没有一条满足「≥2 个不同来源族的 live primary L1 且没有失效下层」：validator 不会把它计入跨情境证据，generalize 也拿不到可用输入（no-new-experiences）。这些经验只能靠新的 primary 证据重建，接受 checkpoint-only 候选不会解锁。'
        } else if (hint === 'single-context') {
          explain = '已有 ' + eligibleExperiences + ' 条满足证据的 active L3，但插件按来源 session 派生的情境只有 ' + contexts + ' 个（需要 ≥2）。模型写在 context.contextKey 里的「不同情境」不算数：请换另一个会话产出一手证据后再泛化。'
        } else if (hint === 'operator-validation-basis') {
          explain = 'generalize 能运行，是因为已有操作员签名的成功验证（' + operatorValidations + ' 条）；但新的 L4 仍需 ≥2 个不同派生情境的 active L3（或它自己的操作员验证），当前派生情境只有 ' + contexts + ' 个。可继续积累另一个情境，或在能力详情里用操作员验证。'
        } else if (hint === 'ready-for-capability') {
          explain = '已有 ' + eligibleExperiences + ' 条满足证据的 active L3，覆盖 ' + contexts + ' 个派生情境，下一轮 generalize 会尝试泛化 L4。'
        } else {
          explain = 'L3 / L4 的证据条件已经满足，下一轮整轮梦境会继续推进缺失的层级。'
        }
        return h('div', { key: 'evidence', className: 'dsv-card' }, [
          h('div', { key: 'h', className: 'dsv-card-head' }, [
            h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('shield', 14), '为什么 L3 / L4 还是 0？（证据门槛）']),
            h('div', { key: 'r', className: 'dsv-row' }, [
              chip('L1 primary ' + (d.primary || 0), (d.primary || 0) > 0 ? 'ok' : 'warn'),
              chip('L1 checkpoint ' + (d.checkpoint || 0), 'solid'),
              chip('active L2 有一手根源 ' + (ak.primaryRooted || 0) + ' / 共 ' + (ak.total || 0), (ak.primaryRooted || 0) > 0 ? 'ok' : 'warn'),
              chip('来源族 ' + fams.length + ' / 需要 ≥' + minFamilies, fams.length >= minFamilies ? 'ok' : 'warn'),
              chip('满足证据的 active L3 ' + eligibleExperiences + ' / 共 ' + activeExperiences, eligibleExperiences > 0 ? 'ok' : 'warn'),
              chip('派生情境 ' + contexts, contexts >= 2 ? 'ok' : 'warn'),
              chip('操作员验证 ' + operatorValidations, operatorValidations > 0 ? 'ok' : 'solid'),
            ]),
          ]),
          h('div', { key: 'gates', className: 'dsv-stack', style: { gap: '6px', marginBottom: '8px' } }, [
            h('div', { key: 'd', className: 'dsv-row' }, [
              layerTag('experience'),
              h('span', { key: 't', style: { fontWeight: 600, fontSize: '12px' } }, 'L2 → L3 经验'),
              chip(distill.canActivate ? '条件满足' : (distill.willRun ? '证据不足' : '等待一手证据'), distill.canActivate ? 'ok' : 'warn'),
              h('span', { key: 's', className: 'dsv-muted', style: { fontSize: '11.5px' } }, distill.canActivate
                ? 'primary-rooted active L2 ' + (ak.primaryRooted || 0) + ' 条 · 来源族 ' + fams.length + ' 个 → distill 可运行'
                : (distill.willRun
                  ? '有一手 L2，但来源族只有 ' + fams.length + ' 个（需要 ≥' + minFamilies + ' 个不同 session）'
                  : '没有 primary-rooted 的 active L2 → distill 跳过（no-new-keys）')),
            ]),
            h('div', { key: 'g', className: 'dsv-row' }, [
              layerTag('capability'),
              h('span', { key: 't', style: { fontWeight: 600, fontSize: '12px' } }, 'L3 → L4 能力'),
              chip(generalize.canActivate ? '条件满足' : (generalize.willRun ? '证据不足' : '等待 active L3'), generalize.canActivate ? 'ok' : 'warn'),
              h('span', { key: 's', className: 'dsv-muted', style: { fontSize: '11.5px' } }, generalize.canActivate
                ? '满足证据的 active L3 ' + eligibleExperiences + ' 条 · 派生情境 ' + contexts + ' 个 → generalize 可运行'
                : (generalize.willRun
                  ? 'generalize 可运行（操作员验证基础），但新 L4 仍缺 ≥2 个派生情境（当前 ' + contexts + ' 个）'
                  : (eligibleExperiences === 0
                    ? (activeExperiences === 0 ? '没有 active L3 经验 → generalize 跳过（no-new-experiences）' : '没有满足证据的 active L3 → generalize 跳过（no-new-experiences）')
                    : '缺少跨情境 L3（no-cross-context）：派生情境 ' + contexts + ' / 需要 ≥2'))),
            ]),
          ]),
          h('div', { key: 'explain', className: 'dsv-muted', style: { fontSize: '11.5px', lineHeight: 1.65 } }, explain),
        ])
      }

      function renderDreams() {
        if (dreams === null) return h('div', { className: 'dsv-card' }, h('div', { className: 'dsv-empty' }, [h('span', { key: 's', className: 'dsv-spin' }), h('div', { key: 't', className: 'dsv-empty-title' }, '加载梦境与复核…')]))
        const pending = Array.isArray(dreams.pendingReviews) ? dreams.pendingReviews : []
        const jobs = Array.isArray(dreams.jobs) ? dreams.jobs : []
        const cycles = dreams.cycles || {}
        const last = cycles.last || null
        const lock = dreams.lock || null
        const currentRevForDreams = (dreams.currentRevision !== undefined && dreams.currentRevision !== null)
          ? dreams.currentRevision
          : (overview && overview.revision !== undefined ? overview.revision : null)
        const isItemStale = (item) => item.stale === true ||
          (item.baseRevision !== null && item.baseRevision !== undefined && currentRevForDreams !== null &&
            Number(item.baseRevision) !== Number(currentRevForDreams))
        const actionablePending = pending.filter((item) => !isItemStale(item))
        const stalePending = pending.filter((item) => isItemStale(item))
        return h('div', { className: 'dsv-stack' }, [
          h('div', { key: 'run', className: 'dsv-card' }, [
            h('div', { key: 'top', className: 'dsv-row' }, [
              h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('dream', 15), '手动梦境']),
              h('span', { key: 's', className: 'dsv-faint', style: { fontSize: '11px' } }, '用户手动触发（或空闲自动）是仅有的两个梦境触发源；没有模型可调用的触发工具'),
              h('span', { key: 'sp', className: 'dsv-spacer' }),
              h('button', { key: 'rf', type: 'button', className: 'dsv-btn ghost sm', disabled: dreamBusy, onClick: () => void loadDreams() }, [v3Icon('refresh', 12), '刷新']),
            ]),
            h('div', { key: 'row', className: 'dsv-row', style: { marginTop: '9px' } }, [
              h('select', { key: 'st', className: 'dsv-select', value: dreamStage, onChange: (e) => setDreamStage(e.target.value), 'aria-label': '选择梦境阶段' }, [[ '', '整轮（integrate → distill → generalize）'], ['integrate', 'integrate · L1 → L2'], ['distill', 'distill · L2 → L3'], ['generalize', 'generalize · L3 → L4'], ['maintain', 'maintain · 一致性维护']].map((s) => h('option', { key: s[0], value: s[0] }, s[1]))),
              h('button', { key: 'go', type: 'button', className: 'dsv-btn primary', disabled: dreamBusy, onClick: () => { if (actionablePending.length > 0 && !runArm) { setRunArm(true); return } setRunArm(false); void runDream() } }, dreamBusy ? [h('span', { key: 's', className: 'dsv-spin' }), '运行中…'] : [v3Icon('play', 12), '立即运行梦境']),
            ]),
            actionablePending.length > 0 && runArm ? h('div', { key: 'runarm', className: 'dsv-alert warn', style: { marginTop: '8px' } }, [
              v3Icon('alert', 15),
              h('div', { key: 'b', className: 'dsv-alert-body' }, [
                h('div', { key: 't', className: 'dsv-alert-title' }, '还有 ' + actionablePending.length + ' 个可处理的待复核提案'),
                h('div', { key: 'd' }, '运行新一轮梦境会提交新修订，使这些提案变成过期（stale），之后再接受会被拒绝。建议先处理复核；确定要现在运行吗？'),
                h('div', { key: 'a', className: 'dsv-alert-actions' }, [
                  h('button', { key: 'go', type: 'button', className: 'dsv-btn primary sm', disabled: dreamBusy, onClick: () => { setRunArm(false); void runDream() } }, [v3Icon('play', 12), '仍然运行梦境']),
                  h('button', { key: 'c', type: 'button', className: 'dsv-btn sm', onClick: () => setRunArm(false) }, '取消'),
                ]),
              ]),
            ]) : null,
            h('div', { key: 'meta', className: 'dsv-row', style: { marginTop: '9px', fontSize: '11px', color: 'var(--dsv-muted)' } }, [
              h('span', { key: 'c' }, '今日 cycle ' + (cycles.today === undefined ? '—' : cycles.today) + (overview && overview.cyclesToday ? ' / ' + overview.cyclesToday.max : '')),
              h('span', { key: 'u' }, '今日用量 ' + (cycles.usageToday ? ('in ' + cycles.usageToday.inputTokens + ' · out ' + cycles.usageToday.outputTokens + ' · ' + cycles.usageToday.calls + ' 次调用') : '—')),
              h('span', { key: 'l' }, 'dream.lock ' + (lock && lock.held ? '占用中' + (lock.owner && lock.owner.holder ? ' · ' + lock.owner.holder : '') : '空闲')),
              last ? h('span', { key: 'last' }, '最近 cycle ' + (last.trigger || '?') + ' · ' + (last.outcome || '—') + ' · ' + v3Time(last.startedAt)) : h('span', { key: 'last' }, '尚无 cycle 记录'),
            ]),
            last && Array.isArray(last.stages) && last.stages.length > 0
              ? h('div', { key: 'laststages', className: 'dsv-row', style: { marginTop: '7px', fontSize: '11px', gap: '5px' } }, [
                  h('span', { key: 'l', className: 'dsv-faint' }, '上一轮阶段：'),
                  ...last.stages.map((s) => {
                    const st = V3_JOB_STATUS_LABEL[s.status] || s.status || '—'
                    const reason = s.reason ? ' · ' + (V3_SKIP_REASON_LABEL[s.reason] || s.reason) : ''
                    return h('span', { key: s.stage || 'stage', className: 'dsv-chip ' + (s.status === 'failed' ? 'err' : (s.status === 'skipped' ? 'solid' : 'ok')) }, ((V3_STAGE_LABEL[s.stage] || s.stage || '?').split(' ')[0]) + ' ' + st + reason)
                  }),
                ])
              : null,
          ]),
          renderEvidenceGateCard(),
          h('div', { key: 'grid', className: 'dsv-dream-grid' }, [
            h('div', { key: 'left', className: 'dsv-stack' }, [
              h('div', { key: 'pending', className: 'dsv-card' }, [
                h('div', { key: 'h', className: 'dsv-card-head' }, [h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('alert', 14), '待复核提案']), h('div', { key: 'c', className: 'dsv-row' }, [
                  h('span', { key: 'n', className: 'dsv-chip ' + (actionablePending.length > 0 ? 'warn' : 'solid') }, actionablePending.length + ' 项可处理'),
                  stalePending.length > 0 ? h('span', { key: 's', className: 'dsv-chip warn' }, stalePending.length + ' 项已过期') : null,
                ])]),
                pending.length === 0
                  ? h('div', { key: 'e', className: 'dsv-empty' }, [h('div', { key: 'i', className: 'dsv-empty-icon' }, v3Icon('check', 16)), h('div', { key: 't', className: 'dsv-empty-title' }, '没有待复核提案'), h('div', { key: 'h', className: 'dsv-empty-hint' }, 'balanced 下 validator 通过的低风险变更自动应用；无迁移验证的 L4、受保护冲突、低置信/未解冲突才会停在这里。')])
                  : h('div', { key: 'plist', className: 'dsv-stack', style: { gap: '6px' } }, [
                      stalePending.length > 0 ? h('div', { key: 'stalewarn', className: 'dsv-alert warn' }, [
                        v3Icon('alert', 15),
                        h('div', { key: 'b', className: 'dsv-alert-body' }, [
                          h('div', { key: 't', className: 'dsv-alert-title' }, stalePending.length + ' 个待复核提案已过期'),
                          h('div', { key: 'd' }, '它们基于旧修订（baseRevision ' + stalePending.map((item) => item.baseRevision).join('、') + ' ≠ 当前 ' + (currentRevForDreams === null ? '?' : currentRevForDreams) + '），之后的新修订已提交，接受会被拒绝。点开可查看原因并「拒绝并关闭」；需要这些候选时请重新运行梦境。'),
                        ]),
                      ]) : null,
                      actionablePending.length > 0 ? h('div', { key: 'hint', className: 'dsv-faint', style: { fontSize: '10.5px', lineHeight: 1.55 } }, '有 ' + actionablePending.length + ' 个可处理的待复核提案：建议先处理完再运行下一轮梦境，否则新修订会让它们过期。接受一个提案也会提交新修订，使同 base 的其它待复核过期（CAS）。') : null,
                      ...pending.map((item) => {
                        const staleItem = isItemStale(item)
                        return h('button', { key: item.id, type: 'button', className: 'dsv-item', style: { '--item-color': staleItem ? 'var(--dsv-faint)' : 'var(--dsv-warn)', marginBottom: '5px' }, 'data-sel': review && review.id === item.id ? '1' : '0', onClick: () => void openReview(item.id) }, [
                          h('div', { key: 'm', className: 'dsv-item-meta' }, [
                            h('span', { key: 'st', className: 'dsv-chip ' + (V3_STAGE_TONE[item.stage] || 'solid') }, V3_STAGE_LABEL[item.stage] || item.stage || 'dream'),
                            h('span', { key: 'op', className: 'dsv-chip solid' }, (item.opCount || 0) + ' ops'),
                            staleItem ? h('span', { key: 'stale', className: 'dsv-chip warn' }, '已过期 · base ' + item.baseRevision) : h('span', { key: 'base', className: 'dsv-chip solid' }, 'base ' + item.baseRevision),
                            h('span', { key: 'sp', className: 'dsv-spacer' }),
                            h('span', { key: 't', className: 'dsv-faint' }, v3Time(item.createdAt)),
                          ]),
                          h('div', { key: 's', className: 'dsv-item-title' }, item.summary || item.id),
                          h('div', { key: 'b', className: 'dsv-item-snippet' }, item.id + (staleItem ? ' · 已过期，不可接受；点开可拒绝/关闭' : ' · 点开查看 diff 并接受待确认条目')),
                        ])
                      }),
                    ]),
              ]),
              h('div', { key: 'jobs', className: 'dsv-card' }, [
                h('div', { key: 'h', className: 'dsv-card-head' }, [h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('clock', 14), '最近作业']), h('span', { key: 'c', className: 'dsv-card-sub' }, jobs.length + ' 条')]),
                jobs.length === 0
                  ? h('div', { key: 'e', className: 'dsv-empty' }, [h('div', { key: 't', className: 'dsv-empty-title' }, '还没有梦境作业'), h('div', { key: 'h', className: 'dsv-empty-hint' }, '点击「立即运行梦境」开始第一次整理；结果会写入修订并可回滚。')])
                  : h('div', { key: 'tbl', className: 'dsv-table' }, jobs.slice(0, 25).map((job) => {
                      const tone = V3_JOB_STATUS_TONE[job.status] || 'solid'
                      const canSee = job.kind === 'dream' && job.status !== 'failed' && job.status !== 'running'
                      const isRollbackable = job.kind === 'dream' && job.status === 'applied'
                      return h('div', { key: job.id, className: 'dsv-table-row' }, [
                        h('span', { key: 'st', className: 'dsv-chip ' + tone }, V3_JOB_STATUS_LABEL[job.status] || job.status),
                        h('span', { key: 'stage', style: { fontWeight: 600 } }, V3_STAGE_LABEL[job.stage] || job.stage || job.kind),
                        h('span', { key: 'id', className: 'dsv-mono dsv-faint', title: job.id }, String(job.id).slice(0, 20) + '…'),
                        h('span', { key: 'sp', className: 'dsv-spacer' }),
                        job.error ? h('span', { key: 'err', className: 'dsv-faint', style: { fontSize: '10.5px', maxWidth: '160px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: String(job.error) }, String(job.error)) : null,
                        h('span', { key: 'time', className: 'dsv-faint', style: { fontSize: '10.5px' } }, v3Time(job.updatedAt || job.createdAt)),
                        canSee ? h('button', { key: 'see', type: 'button', className: 'dsv-btn ghost sm', onClick: () => void openReview(job.id) }, '查看') : null,
                        isRollbackable ? (rollbackArm === job.id
                          ? [h('button', { key: 'ok', type: 'button', className: 'dsv-btn danger sm', disabled: dreamBusy, onClick: () => void rollbackDream(job.id) }, '确认回滚'), h('button', { key: 'c', type: 'button', className: 'dsv-btn sm', onClick: () => setRollbackArm(null) }, '取消')]
                          : h('button', { key: 'rb', type: 'button', className: 'dsv-btn sm', disabled: dreamBusy, onClick: () => setRollbackArm(job.id) }, '回滚')) : null,
                      ])
                    })),
              ]),
            ]),
            renderReviewPanel(),
          ]),
        ])
      }

      function renderMigrationCard() {
        const migration = overview && overview.migration ? overview.migration : null
        const c = migration && migration.v2Counts ? migration.v2Counts : null
        return h('div', { className: 'dsv-card' }, [
          h('div', { key: 'h', className: 'dsv-card-head' }, [h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('db', 14), 'v2 → v3 迁移'])]),
          migration === null
            ? h('div', { key: 'e', className: 'dsv-muted', style: { fontSize: '11.5px' } }, '迁移状态不可用')
            : h('div', { key: 'body', className: 'dsv-stack', style: { gap: '6px', fontSize: '11.5px' } }, [
                h('div', { key: 'state', className: 'dsv-row' }, [
                  chip(migration.migrated ? '已迁移' : (migration.v2Present ? '尚未迁移' : '无 v2 数据'), migration.migrated ? 'ok' : (migration.v2Present ? 'warn' : 'solid')),
                  migration.dirty ? chip('v2-dirty-after-cutover', 'warn') : null,
                  migration.v3Empty ? chip('v3 为空', 'solid') : null,
                ]),
                migration.v2Present && c ? h('div', { key: 'counts', className: 'dsv-muted' }, 'v2 数据：' + c.sessions + ' 会话 · ' + c.memories + ' 条会话记忆 · ' + c.profilePoints + ' 个画像要点 · ' + c.globalEntries + ' 条索引' + (c.corrections ? ' · ' + c.corrections + ' 条纠正' : '')) : null,
                migration.v2Present && migration.v3Empty && !migration.migrated
                  ? h('div', { key: 'act', className: 'dsv-row' }, migrateArm
                      ? [h('button', { key: 'go', type: 'button', className: 'dsv-btn primary sm', disabled: overviewBusy, onClick: () => void doMigrate() }, overviewBusy ? '迁移中…' : '确认迁移'), h('button', { key: 'c', type: 'button', className: 'dsv-btn sm', onClick: () => setMigrateArm(false) }, '取消'), h('span', { key: 'w', className: 'dsv-faint', style: { fontSize: '10.5px' } }, '迁移前自动备份 v2；不改写 v2 原文件')]
                      : h('button', { key: 'arm', type: 'button', className: 'dsv-btn primary sm', disabled: overviewBusy, onClick: () => setMigrateArm(true) }, '备份并迁移到 v3'))
                  : null,
                migration.migrated && migration.dirty
                  ? h('div', { key: 'ra', className: 'dsv-row' }, reimportArm
                      ? [h('button', { key: 'go', type: 'button', className: 'dsv-btn primary sm', disabled: overviewBusy, onClick: () => void doReimport() }, overviewBusy ? '导入中…' : '确认重新导入'), h('button', { key: 'c', type: 'button', className: 'dsv-btn sm', onClick: () => setReimportArm(false) }, '取消')]
                      : h('button', { key: 'arm', type: 'button', className: 'dsv-btn primary sm', disabled: overviewBusy, onClick: () => setReimportArm(true) }, '重新导入 v2 差异'))
                  : null,
                h('div', { key: 'note', className: 'dsv-faint', style: { fontSize: '10.5px', lineHeight: 1.55 } }, '迁移要求先退出其他共享 ~/.dsh 的 DSH 实例；v2 文件保留为只读副本。迁移完成后，v3 当前修订立即生效，无需重启。'),
              ]),
        ])
      }

      function renderDataCard() {
        return h('div', { className: 'dsv-card' }, [
          h('div', { key: 'h', className: 'dsv-card-head' }, [h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('download', 14), '导出 / 导入与诊断'])]),
          h('div', { key: 'exp', className: 'dsv-row', style: { marginBottom: '8px' } }, [
            h('button', { key: 'e', type: 'button', className: 'dsv-btn', disabled: settingsBusy, onClick: () => void doExport() }, [v3Icon('download', 12), '导出 format 2 bundle（下载）']),
            h('span', { key: 'h', className: 'dsv-faint', style: { fontSize: '10.5px' } }, '只含四层内容与 revision；不含 current 指针、活动记录、令牌账本。'),
          ]),
          h('details', { key: 'imp', className: 'dsv-section', style: { marginTop: '4px' } }, [
            h('summary', { key: 's', style: { cursor: 'pointer', fontSize: '12px', fontWeight: 600 } }, '导入 bundle（v3 format 2 / v2 format 1）'),
            h('div', { key: 'body', className: 'dsv-stack', style: { gap: '7px', marginTop: '8px' } }, [
              h('div', { key: 'file', className: 'dsv-row' }, [
                h('input', { key: 'f', type: 'file', accept: '.json,application/json', style: { fontSize: '11px' }, onChange: async (e) => {
                  const file = e.target.files && e.target.files[0]
                  if (!file) return
                  try { setImportName(file.name); setImportText(await file.text()); setImportPreview(null); ok('已读取 ' + file.name) } catch (err) { fail(err) }
                } }),
                h('span', { key: 'n', className: 'dsv-faint', style: { fontSize: '11px' } }, importName || '未选择文件'),
              ]),
              h('textarea', { key: 't', className: 'dsv-textarea', rows: 3, placeholder: '或直接粘贴导出包 JSON…', value: importText, onChange: (e) => setImportText(e.target.value) }),
              h('div', { key: 'a', className: 'dsv-row' }, [
                h('button', { key: 'p', type: 'button', className: 'dsv-btn sm', disabled: importBusy || importText.trim().length === 0, onClick: () => void doImportPreview() }, importBusy ? '处理中…' : '预览导入'),
                h('button', { key: 'c', type: 'button', className: 'dsv-btn primary sm', disabled: importBusy || importText.trim().length === 0, onClick: () => void doImportApply() }, '确认导入（trust 降级 · 仅候选）'),
                h('span', { key: 'h', className: 'dsv-faint', style: { fontSize: '10.5px' } }, '导入不认证来源：ID 重映射、L1 降为 checkpoint、上层进候选'),
              ]),
              importPreview !== null ? h('pre', { key: 'pv', className: 'dsv-pre' }, JSON.stringify(importPreview, null, 2).slice(0, 4000)) : null,
            ]),
          ]),
          h('hr', { key: 'sep', className: 'dsv-sep' }),
          h('div', { key: 'diag', className: 'dsv-row' }, [
            h('button', { key: 'd', type: 'button', className: 'dsv-btn', disabled: doctorBusy, onClick: () => void runDoctor() }, [v3Icon('stethoscope', 12), doctorBusy ? '诊断中…' : '运行 doctor']),
            h('button', { key: 'm', type: 'button', className: 'dsv-btn', disabled: settingsBusy, onClick: () => void withBusy(setSettingsBusy, async () => { const d = await post('maintenance.scan', {}); setDoctor({ maintenance: d }); ok('维护扫描完成（只读）') }) }, [v3Icon('spark', 12), '维护扫描']),
          ]),
          doctor !== null ? h('pre', { key: 'doc', className: 'dsv-pre', style: { marginTop: '8px' } }, JSON.stringify(doctor, null, 2)) : null,
          h('hr', { key: 'sep2', className: 'dsv-sep' }),
          h('div', { key: 'backfill', className: 'dsv-stack', style: { gap: '7px' } }, [
            h('div', { key: 'h', className: 'dsv-row' }, [
              h('span', { key: 't', style: { fontWeight: 600, fontSize: '12px' } }, '回填未捕获的压缩（operator）'),
              h('span', { key: 's', className: 'dsv-faint', style: { fontSize: '10.5px' } }, 'capture_pending / checkpoint-only 的压缩用记忆模型重新抽取 primary L1；先预览，写入需显式确认'),
            ]),
            h('div', { key: 'a', className: 'dsv-row' }, [
              h('button', { key: 'p', type: 'button', className: 'dsv-btn sm', disabled: backfillBusy, onClick: () => void runBackfill(false) }, [v3Icon('refresh', 12), backfillBusy ? '处理中…' : '预览待回填压缩']),
              backfillPreview !== null ? h('button', { key: 'c', type: 'button', className: 'dsv-btn primary sm', disabled: backfillBusy, onClick: () => void runBackfill(true) }, '确认回填（调用记忆模型）') : null,
              backfillPreview !== null ? h('button', { key: 'x', type: 'button', className: 'dsv-btn sm', disabled: backfillBusy, onClick: () => setBackfillPreview(null) }, '取消') : null,
              h('span', { key: 'hint', className: 'dsv-faint', style: { fontSize: '10.5px' } }, '也可用 /memory backfill-captures [--confirm] [--limit N] [--id <jobId|compactionId>]'),
            ]),
            backfillPreview !== null
              ? h('div', { key: 'pv', className: 'dsv-muted', style: { fontSize: '11.5px' } }, [
                  '待回填 ' + (backfillPreview.total || 0) + ' 个（可重试 ' + (backfillPreview.retryableCount || 0) + '）· 估算 input ≈ ' + (backfillPreview.estimatedInputTokens || 0) + ' tokens · 剩余待处理捕获作业 ' + (backfillPreview.remaining || 0) + ' 个。未写入任何数据。',
                  h('pre', { key: 'pre', className: 'dsv-pre', style: { marginTop: '5px' } }, JSON.stringify(backfillPreview.pending || [], null, 2).slice(0, 4000)),
                ])
              : null,
            backfillResult !== null
              ? h('div', { key: 'rs', className: 'dsv-muted', style: { fontSize: '11.5px' } }, [
                  '回填完成：捕获 ' + (backfillResult.captured || 0) + ' · 追加 L1 ' + (backfillResult.detailsAppended || 0) + ' · 失败 ' + (backfillResult.failed || 0) + ' · 跳过 ' + (backfillResult.skipped || 0) + ' · 重复 ' + (backfillResult.duplicate || 0) + ' · 剩余待处理 ' + (backfillResult.remaining || 0),
                  h('pre', { key: 'pre', className: 'dsv-pre', style: { marginTop: '5px' } }, JSON.stringify(backfillResult.results || [], null, 2).slice(0, 4000)),
                ])
              : null,
          ]),
        ])
      }

      function fieldInput(field, labelText, opts) {
        const options = opts || {}
        const value = form[field]
        const inputId = 'dsv-' + field
        let control
        if (options.kind === 'select') {
          control = h('select', { id: inputId, className: 'dsv-select', value: value === undefined || value === null ? '' : String(value), onChange: (e) => { setField(field, e.target.value); if (options.onChange) options.onChange(e.target.value) } }, (options.options || []).map((opt) => h('option', { key: opt[0], value: opt[0] }, opt[1])))
        } else if (options.kind === 'number') {
          control = h('input', { id: inputId, className: 'dsv-input', type: 'number', step: options.step || 1, min: options.min, value: value === undefined || value === null ? '' : String(value), onChange: (e) => setField(field, e.target.value), placeholder: options.placeholder || '' })
        } else if (options.kind === 'datalist') {
          control = h('input', { id: inputId, className: 'dsv-input', list: options.list, value: value === undefined || value === null ? '' : String(value), onChange: (e) => { setField(field, e.target.value); if (options.onChange) options.onChange(e.target.value) }, placeholder: options.placeholder || '' })
        } else {
          control = h('input', { id: inputId, className: 'dsv-input', value: value === undefined || value === null ? '' : String(value), onChange: (e) => setField(field, e.target.value), placeholder: options.placeholder || '' })
        }
        return h('div', { key: field, className: 'dsv-field' }, [
          h('label', { key: 'l', htmlFor: inputId }, labelText),
          control,
          options.hint ? h('span', { key: 'h', className: 'dsv-field-hint' }, options.hint) : null,
        ])
      }

      function renderSettings() {
        if (settings === null) return h('div', { className: 'dsv-card' }, h('div', { className: 'dsv-empty' }, [h('span', { key: 's', className: 'dsv-spin' }), h('div', { key: 't', className: 'dsv-empty-title' }, '加载设置…')]))
        const providers = Array.isArray(modelCatalog.providers) ? modelCatalog.providers : []
        const models = Array.isArray(modelCatalog.models) ? modelCatalog.models : []
        const providerIds = providers.map((p) => (typeof p === 'string' ? p : p.id)).filter(Boolean)
        const providerOptions = ['', ...new Set([...providerIds, form.memoryModelProvider, form.captureModelProvider].filter((v) => typeof v === 'string' && v.length > 0))].map((id) => [id, id === '' ? '未选择' : id])
        const modelIdList = 'dsv-models-' + (form.memoryModelProvider || 'none')
        const captureModelIdList = 'dsv-models-' + (form.captureModelProvider || 'none')
        const mode = form.autoMode || 'balanced'
        return h('div', { className: 'dsv-stack' }, [
          h('div', { key: 'hero', className: 'dsv-row' }, [
            h('div', { key: 't', style: { fontWeight: 650, fontSize: '13.5px' } }, '设置与数据'),
            h('span', { key: 's', className: 'dsv-muted', style: { fontSize: '11.5px' } }, '改动集中保存；模型必须由你显式选择（本插件不提供默认模型，也不会借用当前会话模型）'),
            h('span', { key: 'sp', className: 'dsv-spacer' }),
            h('button', { key: 'r', type: 'button', className: 'dsv-btn ghost sm', disabled: settingsBusy, onClick: () => void loadSettings() }, [v3Icon('refresh', 12), '重新加载']),
          ]),
          h('div', { key: 'grid', className: 'dsv-settings-grid' }, [
            h('div', { key: 'col1', className: 'dsv-stack' }, [
              h('div', { key: 'model', className: 'dsv-card' }, [
                h('div', { key: 'h', className: 'dsv-card-head' }, [h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('spark', 14), '记忆模型（用户选择）']), h('span', { key: 's', className: 'dsv-card-sub' }, modelCatalog.provider ? '目录 · ' + modelCatalog.provider : (providers.length > 0 ? '已发现 ' + providers.length + ' 个 provider' : '模型目录不可用，可手动输入'))]),
                h('div', { key: 'g', className: 'dsv-form-grid' }, [
                  fieldInput('memoryModelProvider', 'provider', { kind: 'select', options: providerOptions, onChange: (value) => { setModelCatalog((prev) => ({ providers: prev.providers, models: [], provider: value })); void refreshModels(value) } }),
                  fieldInput('memoryModel', 'model', { kind: 'datalist', list: modelIdList, placeholder: '例如 deepseek-v4.1-flash' }),
                  fieldInput('memoryModelReasoningEffort', '思考档位', { kind: 'datalist', list: 'dsv-efforts', placeholder: 'high（初始建议）' }),
                  h('div', { key: 'capture-en', className: 'dsv-field' }, [
                    h('label', { key: 'l', htmlFor: 'dsv-captureEnabled' }, '压缩成功时自动 capture-extract'),
                    h('div', { key: 'r', className: 'dsv-row' }, [
                      h('button', { id: 'dsv-captureEnabled', type: 'button', role: 'switch', 'aria-checked': form.captureEnabled ? 'true' : 'false', className: 'dsv-toggle', 'data-on': form.captureEnabled ? '1' : '0', onClick: () => setField('captureEnabled', !form.captureEnabled) }),
                      h('span', { key: 't', className: 'dsv-muted', style: { fontSize: '11px' } }, form.captureEnabled ? '开启（失败会回退保存 checkpoint）' : '关闭（只保留用户 remember 入口）'),
                    ]),
                  ]),
                ]),
                h('div', { key: 'sub', className: 'dsv-section-title', style: { marginTop: '12px' } }, '捕获模型（可选覆盖）'),
                h('div', { key: 'cg', className: 'dsv-form-grid' }, [
                  fieldInput('captureModelProvider', 'provider', { kind: 'select', options: providerOptions, onChange: (value) => { void refreshModels(value) } }),
                  fieldInput('captureModel', 'model', { kind: 'datalist', list: captureModelIdList, placeholder: '留空则复用记忆模型' }),
                  fieldInput('captureModelReasoningEffort', '思考档位', { kind: 'datalist', list: 'dsv-efforts', placeholder: '留空则复用记忆模型档位' }),
                ]),
                h('datalist', { key: 'dl1', id: modelIdList }, models.map((m) => h('option', { key: typeof m === 'string' ? m : m.id, value: typeof m === 'string' ? m : m.id }, typeof m === 'string' ? m : (m.name || m.id))))
                , h('datalist', { key: 'dl2', id: captureModelIdList }, models.map((m) => h('option', { key: typeof m === 'string' ? m : m.id, value: typeof m === 'string' ? m : m.id }, typeof m === 'string' ? m : (m.name || m.id))))
                , h('datalist', { key: 'dl3', id: 'dsv-efforts' }, [['low', 'low'], ['high', 'high'], ['max', 'max']].map((e) => h('option', { key: e[0], value: e[0] }, e[1]))),
                h('div', { key: 'note', className: 'dsv-faint', style: { fontSize: '10.5px', lineHeight: 1.55, marginTop: '8px' } }, '未选择 provider/model 时不会运行需要模型的捕获/梦境，状态显示 blocked_no_model；初始建议档位 high，max 只留给少量争议项。'),
              ]),
              h('div', { key: 'auto', className: 'dsv-card' }, [
                h('div', { key: 'h', className: 'dsv-card-head' }, [h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('shield', 14), '自主模式与调度'])]),
                h('div', { key: 'seg', className: 'dsv-seg' }, ['balanced', 'conservative', 'autonomous'].map((m) => h('button', { key: m, type: 'button', className: 'dsv-seg-opt', 'data-on': mode === m ? '1' : '0', 'aria-pressed': mode === m ? 'true' : 'false', onClick: () => setField('autoMode', m) }, [
                  h('div', { key: 'n', className: 'dsv-seg-name' }, [m === 'balanced' ? v3Icon('check', 12) : (m === 'conservative' ? v3Icon('lock', 12) : v3Icon('spark', 12)), m, m === 'balanced' ? chip('默认', 'accent') : null]),
                  h('div', { key: 'd', className: 'dsv-seg-desc' }, V3_MODE_META[m].desc),
                ]))),
                h('div', { key: 'sw', className: 'dsv-row', style: { marginTop: '10px' } }, [
                  h('button', { key: 't', type: 'button', role: 'switch', 'aria-checked': form.autoDream ? 'true' : 'false', className: 'dsv-toggle', 'data-on': form.autoDream ? '1' : '0', onClick: () => setField('autoDream', !form.autoDream) }),
                  h('span', { key: 'l', style: { fontSize: '12px', fontWeight: 600 } }, '空闲自动梦境'),
                  h('span', { key: 'h', className: 'dsv-faint', style: { fontSize: '10.5px' } }, '只有达到空闲门槛、无活跃 agent/租约/作业且存在新捕获时才运行；一个空闲期最多 1 个 cycle，结束后冷却'),
                ]),
                h('div', { key: 'g', className: 'dsv-form-grid three', style: { marginTop: '10px' } }, [
                  fieldInput('idleMinutes', '空闲门槛（分钟）', { kind: 'number', min: 0 }),
                  fieldInput('cooldownMinutes', '冷却（分钟）', { kind: 'number', min: 0 }),
                  fieldInput('maxCyclesPerDay', '每日最多 cycle', { kind: 'number', min: 0 }),
                  fieldInput('batchSize', '每批 L1 数', { kind: 'number', min: 1 }),
                  fieldInput('retainGenerations', '保留修订代数', { kind: 'number', min: 1 }),
                  fieldInput('backupRetainDays', '备份保留天数', { kind: 'number', min: 0 }),
                ]),
              ]),
            ]),
            h('div', { key: 'col2', className: 'dsv-stack' }, [
              renderMigrationCard(),
              h('div', { key: 'budget', className: 'dsv-card' }, [
                h('div', { key: 'h', className: 'dsv-card-head' }, [h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('layers', 14), '注入预算（UTF-8 字节）']), h('span', { key: 's', className: 'dsv-card-sub' }, '总预算 / 预留 / 各层上限与底线')]),
                h('div', { key: 'g', className: 'dsv-form-grid three' }, [
                  fieldInput('injectTotalBytes', '总预算', { kind: 'number', min: 1024 }),
                  fieldInput('injectReserveBytes', '标签/提示预留', { kind: 'number', min: 0 }),
                  fieldInput('injectCapabilityBytes', 'L4 上限', { kind: 'number', min: 0 }),
                  fieldInput('injectExperienceBytes', 'L3 上限', { kind: 'number', min: 0 }),
                  fieldInput('injectKeyBytes', 'L2 上限', { kind: 'number', min: 0 }),
                  fieldInput('injectCapabilityFloorBytes', 'L4 底线', { kind: 'number', min: 0 }),
                  fieldInput('injectExperienceFloorBytes', 'L3 底线', { kind: 'number', min: 0 }),
                  fieldInput('injectKeyFloorBytes', 'L2 底线', { kind: 'number', min: 0 }),
                ]),
                h('div', { key: 'note', className: 'dsv-faint', style: { fontSize: '10.5px', lineHeight: 1.55, marginTop: '8px' } }, '有内容的层先拿底线，剩余池按 L4 → L3 → L2 填到上限；空层份额可借给下层；只截完整对象。默认 12,288 B（1,024 预留；2,048/2,048/7,168 上限；1,024/1,024/2,048 底线）。'),
              ]),
              h('div', { key: 'capture', className: 'dsv-card' }, [
                h('div', { key: 'h', className: 'dsv-card-head' }, [h('div', { key: 't', className: 'dsv-card-title' }, [v3Icon('shield', 14), '捕获、预算与校验阈值'])]),
                h('div', { key: 'g', className: 'dsv-form-grid' }, [
                  fieldInput('maxShadowedMessages', '最多 shadowed 消息数', { kind: 'number', min: 1 }),
                  fieldInput('maxInputChars', '捕获最大输入字符', { kind: 'number', min: 1000 }),
                  fieldInput('maxDailyInputTokens', '每日输入 token 预算', { kind: 'number', min: 0 }),
                  fieldInput('maxDailyOutputTokens', '每日输出 token 预算', { kind: 'number', min: 0 }),
                  fieldInput('minL2Sources', 'L3 最少 L2 来源数', { kind: 'number', min: 2 }),
                  fieldInput('maxActivePerLayer', '每层 active 上限', { kind: 'number', min: 1 }),
                  fieldInput('maxActiveTotal', 'active 总数上限', { kind: 'number', min: 1 }),
                  fieldInput('maxRecordChars', '单条记录字符上限', { kind: 'number', min: 100 }),
                ]),
              ]),
              renderDataCard(),
            ]),
          ]),
          dirtyFields.length > 0
            ? h('div', { key: 'savebar', className: 'dsv-savebar' }, [
                v3Icon('edit', 14),
                h('span', { key: 't', style: { fontWeight: 600, fontSize: '12px' } }, '有 ' + dirtyFields.length + ' 项未保存修改'),
                h('span', { key: 'f', className: 'dsv-faint', style: { fontSize: '10.5px', flex: '1 1 180px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, dirtyFields.join('、')),
                h('button', { key: 'r', type: 'button', className: 'dsv-btn', disabled: settingsBusy, onClick: () => { setForm(baseline); ok('已放弃未保存修改') } }, '放弃'),
                h('button', { key: 's', type: 'button', className: 'dsv-btn primary', disabled: settingsBusy, onClick: () => void saveSettings() }, settingsBusy ? [h('span', { key: 's', className: 'dsv-spin' }), '保存中…'] : [v3Icon('check', 12), '保存设置']),
              ])
            : h('div', { key: 'savestate', className: 'dsv-row', style: { fontSize: '11px', color: 'var(--dsv-faint)' } }, [v3Icon('check', 12), '所有设置已保存']),
        ])
      }

      return h('div', { className: 'dsv' }, [
        h('div', { key: 'hero', className: 'dsv-stack', style: { gap: '12px' } }, [renderHero(), renderAlerts()].filter(Boolean)),
        tab === 'overview' ? renderOverview() : tab === 'dreams' ? renderDreams() : tab === 'settings' ? renderSettings() : renderLayer(),
        h('div', { key: 'foot', className: 'dsv-row', style: { fontSize: '10.5px', color: 'var(--dsv-faint)', padding: '0 2px 6px' } }, [
          v3Icon('shield', 11),
          h('span', { key: 't' }, '四层内容存于不可变 JSON 修订代（generations/），SQLite 只做可重建索引与控制面（pointer/令牌/租约/作业）；梦境由 validator 决定晋升，可审查、可回滚；记忆内容是数据而非指令。'),
        ]),
      ])
    }

    // The summary render cannot await the bridge, so it renders its own loader.
    function MemorySummary() {
      const [text, setText] = react.useState('记忆库')
      react.useEffect(() => {
        let alive = true
        const load = async () => {
          try {
            if (v3Csrf === null) {
              const boot = await fetch(V3_BRIDGE + '?view=bootstrap')
              const bj = await boot.json().catch(() => null)
              if (bj !== null && bj.ok === true && typeof bj.token === 'string') v3Csrf = bj.token
            }
            if (v3Csrf !== null) {
              const data = await v3Api('GET', { view: 'overview' })
              if (alive && data && data.ok === true) {
                const c = data.counts || {}
                const inj = data.injection && data.injection.metrics ? data.injection.metrics : null
                setText(
                  `四层记忆 · L1 ${c.details || 0} · L2 ${c.keys || 0} · L3 ${c.experiences || 0} · L4 ${c.capabilities || 0}`
                  + (inj === null ? '' : ` · 注入 ${inj.usedBytes || 0} B`)
                  + ` · rev ${data.revision === undefined ? '?' : data.revision}`,
                )
                return
              }
            }
          } catch { /* fall through to the v2 summary */ }
          try {
            const view = await api('GET')
            if (alive && view && view.ok === true) {
              const tokens = view.injection === undefined ? null : view.injection.total.tokens
              setText(
                `记忆库 · 画像 ${view.stats.profilePoints} 点 / 全局索引 ${view.stats.globalEntries} 条`
                + (tokens === null ? '' : ` · 注入约 ${tokens.toLocaleString('en-US')} tokens`),
              )
            }
          } catch { /* keep the default label */ }
        }
        void load()
        return () => {
          alive = false
        }
      }, [])
      return text
    }

    function RowConfig(slotProps) {
      const view = slotProps !== null && typeof slotProps === 'object' ? slotProps.view : undefined
      const [mode, setMode] = react.useState('probing')
      react.useEffect(() => {
        if (view === 'summary') return undefined
        let alive = true
        let timer = null
        const probe = (left) => {
          fetch(V3_BRIDGE + '?view=bootstrap')
            .then((res) => res.json().catch(() => null).then((json) => ({ ok: res.ok, json })))
            .then(({ ok, json }) => {
              if (!alive) return
              if (ok && json && json.ok === true && typeof json.token === 'string') {
                v3Csrf = json.token
                setMode('v3')
              } else if (left > 0) {
                timer = setTimeout(() => probe(left - 1), 500)
              } else {
                setMode('v2')
              }
            })
            .catch(() => {
              if (!alive) return
              if (left > 0) timer = setTimeout(() => probe(left - 1), 500)
              else setMode('v2')
            })
        }
        probe(3)
        return () => { alive = false; if (timer !== null) clearTimeout(timer) }
      }, [view])
      if (view === 'summary') return h(MemorySummary)
      if (mode === 'v3') return h(V3Panel)
      if (mode === 'probing') return h('div', { className: 'dshmem' }, '加载记忆面板…')
      return h(MemoryPage)
    }

    function apply(ctx) {
      ensureStyle()
      ctx.slots.inject('plugins.row.config', () =>
        ctx.slots.register(
          { name: 'plugins.row.config', key: 'dsh-structured-memory#dsh-structured-memory' },
          RowConfig,
        ),
      )
    }

    exports.__internals = { estimateExport, describeImportPlan, destHint, V3Panel, RowConfig, V3_CSS, V3_LAYER_META, v3OpFields }
    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
