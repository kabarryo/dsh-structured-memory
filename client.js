/**
 * dsh-structured-memory v4 client UI (§6.3).
 *
 * 3 Tabs + 1 Collapsible Drawer:
 * - Now: 10 KiB injection bar & preview, quick remember, conditional reminders
 * - Handbook: Global / Projects / Episodes navigation, live search, card & raw Markdown editor
 * - Settings: memory model selector, Auto Dream / budget, Opt-in idle harvest, Export/Import & v2/v3 migrator
 * - Drawer (History & Doctor): recent 20 snapshots + rollback, Dream token ledger, Doctor & Purge
 */
window.__ModuleLoader__.load({
  id: 'dsh-structured-memory',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const react = require('react')
    const h = react.createElement

    const BRIDGE = '/api/dsh-structured-memory-v4'
    const STYLE_ID = 'dsm-v4-style'
    const CSS = [
      '.dsm4{font-family:-apple-system,"SF Pro Text","PingFang SC",system-ui,sans-serif;font-size:13px;line-height:1.5;display:flex;flex-direction:column;gap:10px;color:inherit}',
      '.dsm4-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dsm4-tabs{display:flex;gap:6px;border-bottom:1px solid rgba(127,127,127,.2);padding-bottom:8px}',
      '.dsm4-tab{cursor:pointer;border:1px solid rgba(127,127,127,.28);background:transparent;color:inherit;font:inherit;padding:4px 12px;border-radius:999px}',
      '.dsm4-tab[data-on="1"]{background:rgba(127,127,127,.18);border-color:rgba(127,127,127,.55);font-weight:600}',
      '.dsm4-card{border:1px solid rgba(127,127,127,.22);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:8px}',
      '.dsm4-bar-track{height:8px;border-radius:999px;background:rgba(127,127,127,.18);overflow:hidden;width:100%}',
      '.dsm4-bar-fill{height:100%;background:linear-gradient(90deg,#2d8cf0,#19be6b)}',
      '.dsm4-grid{display:grid;grid-template-columns:220px 1fr;gap:12px}',
      '.dsm4-tree{display:flex;flex-direction:column;gap:4px;border-right:1px solid rgba(127,127,127,.16);padding-right:10px}',
      '.dsm4-item{cursor:pointer;text-align:left;border:none;background:transparent;color:inherit;font:inherit;padding:4px 8px;border-radius:6px}',
      '.dsm4-item[data-on="1"]{background:rgba(127,127,127,.16);font-weight:600}',
      '.dsm4-input,.dsm4-textarea,.dsm4-select{font:inherit;color:inherit;background:rgba(127,127,127,.06);border:1px solid rgba(127,127,127,.28);border-radius:8px;padding:5px 8px}',
      '.dsm4-textarea{width:100%;min-height:220px;box-sizing:border-box;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}',
      '.dsm4-pre{margin:0;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;max-height:220px;overflow:auto;background:rgba(127,127,127,.06);padding:8px;border-radius:8px}',
      '.dsm4-btn{cursor:pointer;font:inherit;color:inherit;background:transparent;border:1px solid rgba(127,127,127,.32);border-radius:8px;padding:4px 10px}',
      '.dsm4-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.dsm4-btn.primary{background:rgba(45,140,240,.18);border-color:rgba(45,140,240,.5);font-weight:600}',
      '.dsm4-btn.danger{color:#c0392b;border-color:rgba(192,57,43,.45)}',
      '.dsm4-status{font-size:12px;padding:6px 10px;border-radius:8px;background:rgba(45,140,240,.1);border:1px solid rgba(45,140,240,.3);white-space:pre-wrap;display:flex;flex-direction:column;gap:5px}',
      '.dsm4-status.err{background:rgba(192,57,43,.1);border-color:rgba(192,57,43,.35);color:#c0392b}',
      '.dsm4-status.ok{background:rgba(25,190,107,.1);border-color:rgba(25,190,107,.35)}',
      '.dsm4-muted{opacity:.65;font-size:12px}',
      '.dsm4-err{color:#c0392b;font-size:12px}',
      '.dsm4-drawer{border-top:1px solid rgba(127,127,127,.22);padding-top:8px}',
    ].join('\n')

    let csrfToken = ''
    let dreamInFlight = false

    function ensureStyle() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
      const el = document.createElement('style')
      el.id = STYLE_ID
      el.textContent = CSS
      document.head?.appendChild(el)
    }

    async function fetchBootstrap(projectSlug) {
      const qs = projectSlug ? `&projectSlug=${encodeURIComponent(projectSlug)}` : ''
      const res = await fetch(`${BRIDGE}?view=bootstrap${qs}`)
      const json = await res.json()
      if (json?.csrfToken) csrfToken = json.csrfToken
      return json
    }

    async function postAction(action, payload = {}) {
      const res = await fetch(BRIDGE, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-dsh-memory-csrf': csrfToken,
        },
        body: JSON.stringify({ action, ...payload }),
      })
      return res.json()
    }

    async function fetchDreamProgress() {
      const res = await fetch(`${BRIDGE}?view=dream`, { headers: { 'x-dsh-memory-csrf': csrfToken } })
      return res.json()
    }

    function fmtKiB(bytes) {
      return `${(Number(bytes || 0) / 1024).toFixed(1)} KiB`
    }

    function NowTab({ state, projectSlug, setProjectSlug, onReload, setMsg }) {
      const [text, setText] = react.useState('')
      const [scope, setScope] = react.useState(projectSlug ? 'project' : 'global')
      const [pin, setPin] = react.useState(false)
      const [previewOpen, setPreviewOpen] = react.useState(false)
      const [promoPreview, setPromoPreview] = react.useState(null)

      const now = state.now
      const st = now.status
      const pct = Math.min(100, Math.round(((st.activeBytes || 0) / Math.max(1, st.limitBytes || 10240)) * 100))
      const projects = state.handbook.projects || []
      const hasLegacyPrompt = Boolean((now.legacy?.hasV3 || now.legacy?.hasV2) && !now.legacy?.v3ImportedAt && !now.legacy?.v2ImportedAt)
      const showReminders = (now.conflicts?.length > 0) || (now.suggestions?.length > 0) || hasLegacyPrompt

      const doRemember = async () => {
        if (!text.trim()) return
        const r = await postAction('remember', { content: text.trim(), scope, projectSlug, pin })
        if (r.ok) { setText(''); setMsg(`已记住 [${r.id}]（rev ${r.revision}）`); onReload() }
        else setMsg(r.error || r.reason || '写入失败')
      }

      const doResolveConflict = async (id, resolution) => {
        const r = await postAction('conflict.resolve', { id, resolution })
        if (r.ok) { setMsg('已处理冲突提醒'); onReload() }
      }

      const doPreviewSuggestion = async (sug) => {
        const proj = projects.find((p) => p.slug === sug.project_slug)
        const r = await postAction('suggestion.preview', { id: sug.id, projectRoot: proj?.rootPath || '' })
        if (r.ok) setPromoPreview({ ...r, projectRoot: proj?.rootPath || '' })
        else setMsg(r.reason || '无法预览')
      }

      const doApplySuggestion = async () => {
        if (!promoPreview) return
        const r = await postAction('suggestion.apply', { id: promoPreview.id, projectRoot: promoPreview.projectRoot, confirm: true })
        if (r.ok) { setPromoPreview(null); setMsg(`已写入 ${r.targetPath}`); onReload() }
        else setMsg(r.reason || '写入失败')
      }

      return h('div', { className: 'dsm4' },
        h('div', { className: 'dsm4-card' },
          h('div', { className: 'dsm4-row', style: { justifyContent: 'space-between' } },
            h('strong', null, `启动注入占用：项目 ${fmtKiB(st.projectBytes)} + 全局 ${fmtKiB(st.globalBytes)} / ${fmtKiB(st.limitBytes)} (${pct}%)`),
            h('div', { className: 'dsm4-row' },
              projects.length > 0 && h('select', {
                className: 'dsm4-select',
                value: projectSlug,
                onChange: (e) => setProjectSlug(e.target.value),
              },
                h('option', { value: '' }, '全局视角'),
                ...projects.map((p) => h('option', { key: p.slug, value: p.slug }, p.name || p.slug)),
              ),
              h('button', { className: 'dsm4-btn', onClick: () => setPreviewOpen(!previewOpen) }, previewOpen ? '收起预览' : '注入预览'),
            ),
          ),
          h('div', { className: 'dsm4-bar-track' }, h('div', { className: 'dsm4-bar-fill', style: { width: `${pct}%` } })),
          previewOpen && h('pre', { className: 'dsm4-pre' }, now.previewText || '（当前为空）'),
        ),

        h('div', { className: 'dsm4-card' },
          h('strong', null, '快速记住（零模型调用，直接写入 MEMORY.md）'),
          h('div', { className: 'dsm4-row' },
            h('input', {
              className: 'dsm4-input',
              style: { flex: 1, minWidth: 200 },
              placeholder: '输入一条长期偏好或项目约束…',
              value: text,
              onChange: (e) => setText(e.target.value),
            }),
            h('select', { className: 'dsm4-select', value: scope, onChange: (e) => setScope(e.target.value) },
              h('option', { value: 'project' }, '当前项目'),
              h('option', { value: 'global' }, '全局'),
            ),
            h('label', { className: 'dsm4-row' },
              h('input', { type: 'checkbox', checked: pin, onChange: (e) => setPin(e.target.checked) }),
              '置顶',
            ),
            h('button', { className: 'dsm4-btn primary', onClick: doRemember }, '记住'),
          ),
        ),

        showReminders && h('div', { className: 'dsm4-card' },
          h('strong', null, '待处理提醒'),
          ...(now.conflicts || []).map((c) => h('div', { key: c.id, className: 'dsm4-row', style: { justifyContent: 'space-between' } },
            h('span', null, `置顶冲突 [${c.heading}]：${c.reason}`),
            h('button', { className: 'dsm4-btn', onClick: () => doResolveConflict(c.id, 'dismissed') }, '忽略'),
          )),
          ...(now.suggestions || []).map((s) => h('div', { key: s.id, className: 'dsm4-row', style: { justifyContent: 'space-between' } },
            h('span', null, `建议晋升至 ${s.target_kind}：${s.title}`),
            h('button', { className: 'dsm4-btn', onClick: () => doPreviewSuggestion(s) }, '预览 Diff'),
          )),
          promoPreview && h('div', { className: 'dsm4-card' },
            h('div', { className: 'dsm4-muted' }, `目标路径：${promoPreview.targetPath}`),
            h('pre', { className: 'dsm4-pre' }, promoPreview.diffPreview),
            h('div', { className: 'dsm4-row' },
              h('button', { className: 'dsm4-btn primary', onClick: doApplySuggestion }, '二次确认写入'),
              h('button', { className: 'dsm4-btn', onClick: () => setPromoPreview(null) }, '取消'),
            ),
          ),
          hasLegacyPrompt && h('div', { className: 'dsm4-muted' }, '检测到旧版 v2/v3 记忆数据（100% 只读保留），可在「设置与数据」一键导入。'),
        ),
      )
    }

    function HandbookTab({ state, projectSlug, onReload, setMsg }) {
      const [mode, setMode] = react.useState('cards')
      const [selectedNav, setSelectedNav] = react.useState('global')
      const [query, setQuery] = react.useState('')
      const [searchHits, setSearchHits] = react.useState(null)
      const [rawPath, setRawPath] = react.useState('global/MEMORY.md')
      const [rawText, setRawText] = react.useState('')

      const hb = state.handbook
      const doSearch = async () => {
        if (!query.trim()) { setSearchHits(null); return }
        const r = await postAction('search', { query: query.trim(), scope: 'all', projectSlug })
        if (r.ok) setSearchHits(r.results)
      }

      const openFile = async (path) => {
        setRawPath(path)
        setMode('raw')
        const r = await postAction('file.read', { path })
        if (r.ok) setRawText(r.content || '')
      }

      const saveFile = async () => {
        const r = await postAction('file.save', { path: rawPath, content: rawText })
        if (r.ok) { setMsg(`已保存 ${rawPath}（rev ${r.revision}）`); onReload() }
        else setMsg(r.error || '保存失败')
      }

      const togglePin = async (sec) => {
        const r = await postAction('pin', { targetId: sec.id, pinned: !sec.pinned })
        if (r.ok) { setMsg(sec.pinned ? '已取消置顶' : '已置顶'); onReload() }
      }

      const doForget = async (id) => {
        const r = await postAction('forget', { targetId: id })
        if (r.ok) { setMsg(`已遗忘 [${id}]（可撤销）`); onReload() }
      }

      const visibleSections = (hb.sections || []).filter((s) => {
        if (selectedNav === 'global') return s.scope === 'global'
        if (selectedNav === 'episodes') return false
        return s.project_slug === selectedNav
      })

      return h('div', { className: 'dsm4' },
        h('div', { className: 'dsm4-row' },
          h('input', {
            className: 'dsm4-input',
            style: { flex: 1 },
            placeholder: '全文 / 文件路径 / 同义词检索…',
            value: query,
            onChange: (e) => setQuery(e.target.value),
          }),
          h('button', { className: 'dsm4-btn primary', onClick: doSearch }, '检索'),
          searchHits && h('button', { className: 'dsm4-btn', onClick: () => { setQuery(''); setSearchHits(null) } }, '清空'),
          h('button', { className: 'dsm4-btn', onClick: () => setMode(mode === 'cards' ? 'raw' : 'cards') }, mode === 'cards' ? 'Markdown 直编' : '卡片视图'),
        ),

        h('div', { className: 'dsm4-grid' },
          h('div', { className: 'dsm4-tree' },
            h('button', { className: 'dsm4-item', 'data-on': selectedNav === 'global' ? '1' : '0', onClick: () => { setSelectedNav('global'); setSearchHits(null) } }, '全局画像 (Global)'),
            ...(hb.globalFiles || []).map((f) => h('button', { key: f, className: 'dsm4-item dsm4-muted', onClick: () => openFile(f) }, `  · ${f.replace(/^global\//, '')}`)),
            ...(hb.projects || []).map((p) => h('div', { key: p.slug },
              h('button', { className: 'dsm4-item', 'data-on': selectedNav === p.slug ? '1' : '0', onClick: () => { setSelectedNav(p.slug); setSearchHits(null) } }, `项目: ${p.name || p.slug}`),
              ...(p.files || []).map((f) => h('button', { key: f, className: 'dsm4-item dsm4-muted', onClick: () => openFile(f) }, `  · ${f.replace(/^projects\/[^/]+\//, '')}`)),
            )),
            h('button', { className: 'dsm4-item', 'data-on': selectedNav === 'episodes' ? '1' : '0', onClick: () => { setSelectedNav('episodes'); setSearchHits(null) } }, `近期笔记 (${(hb.episodes || []).length})`),
          ),

          h('div', { className: 'dsm4' },
            mode === 'raw'
              ? h('div', { className: 'dsm4-card' },
                  h('div', { className: 'dsm4-row', style: { justifyContent: 'space-between' } },
                    h('strong', null, rawPath),
                    h('button', { className: 'dsm4-btn primary', onClick: saveFile }, '保存并建快照'),
                  ),
                  h('textarea', { className: 'dsm4-textarea', value: rawText, onChange: (e) => setRawText(e.target.value) }),
                )
              : searchHits
                ? h('div', { className: 'dsm4' },
                    ...searchHits.map((hit) => h('div', { key: hit.id, className: 'dsm4-card' },
                      h('div', { className: 'dsm4-row', style: { justifyContent: 'space-between' } },
                        h('strong', null, `[${hit.source}] ${hit.heading}`),
                        h('button', { className: 'dsm4-btn danger', onClick: () => doForget(hit.id) }, '忘记'),
                      ),
                      h('div', null, hit.snippet),
                      h('div', { className: 'dsm4-muted' }, `${hit.path} · ${hit.date}`),
                    )),
                  )
                : selectedNav === 'episodes'
                  ? h('div', { className: 'dsm4' },
                      ...(hb.episodes || []).map((ep) => h('div', { key: ep.id, className: 'dsm4-card' },
                        h('div', { className: 'dsm4-row', style: { justifyContent: 'space-between' } },
                          h('strong', null, `[${ep.source}] ${ep.title}`),
                          h('button', { className: 'dsm4-btn danger', onClick: () => doForget(ep.id) }, '忘记'),
                        ),
                        h('div', null, ep.content),
                        h('div', { className: 'dsm4-muted' }, `${ep.id} · ${ep.at?.slice(0, 16) || ''}`),
                      )),
                    )
                  : h('div', { className: 'dsm4' },
                      ...visibleSections.map((sec) => h('div', { key: sec.id, className: 'dsm4-card' },
                        h('div', { className: 'dsm4-row', style: { justifyContent: 'space-between' } },
                          h('strong', null, `${sec.pinned ? '[置顶] ' : ''}${sec.heading}`),
                          h('div', { className: 'dsm4-row' },
                            h('button', { className: 'dsm4-btn', onClick: () => togglePin(sec) }, sec.pinned ? '取消置顶' : '置顶'),
                            h('button', { className: 'dsm4-btn danger', onClick: () => doForget(sec.id) }, '忘记'),
                          ),
                        ),
                        h('div', null, sec.body),
                        h('div', { className: 'dsm4-muted' }, `${sec.file_path}${sec.files?.length ? ` · files: ${sec.files.join(', ')}` : ''}`),
                      )),
                    ),
          ),
        ),
      )
    }

    function SettingsTab({ state, projectSlug, onReload, setMsg }) {
      const s = state.settings
      const models = Array.isArray(s.models) ? s.models : []
      const [provider, setProvider] = react.useState(s.memoryModel?.provider || '')
      const [model, setModel] = react.useState(s.memoryModel?.model || '')
      const [autoDream, setAutoDream] = react.useState(Boolean(s.autoDream))
      const [idleMinutes, setIdleMinutes] = react.useState(s.idleMinutes ?? 15)
      const [dailyIn, setDailyIn] = react.useState(s.maxDailyInputTokens ?? 300000)
      const [harvestOn, setHarvestOn] = react.useState(Boolean(s.harvestIdleTranscripts))
      const [legacyPrev, setLegacyPrev] = react.useState(null)
      const [bundleJson, setBundleJson] = react.useState('')
      const [dreamProg, setDreamProg] = react.useState(() => state.dreamProgress || { running: false, phase: 'idle' })
      const [nowTick, setNowTick] = react.useState(() => Date.now())

      react.useEffect(() => { setProvider(s.memoryModel?.provider || ''); setModel(s.memoryModel?.model || '') }, [s.memoryModel?.provider, s.memoryModel?.model])
      react.useEffect(() => { if (state.dreamProgress?.running) setDreamProg(state.dreamProgress) }, [state.dreamProgress?.running, state.dreamProgress?.phase, state.dreamProgress?.detail])

      const isDreamRunning = Boolean(dreamInFlight || dreamProg?.running)
      react.useEffect(() => {
        if (!isDreamRunning) return undefined
        const timer = setInterval(() => {
          setNowTick(Date.now())
          fetchDreamProgress().then((r) => {
            if (!r?.ok || !r.dreamProgress) return
            setDreamProg(r.dreamProgress)
            if (!r.dreamProgress.running && !dreamInFlight) onReload()
          }).catch(() => {})
        }, 750)
        return () => clearInterval(timer)
      }, [isDreamRunning])

      const modelKey = (p, m) => (p && m ? `${p}\0${m}` : '')
      const selectedKey = modelKey(provider, model)
      const groupedModels = []
      const groupMap = new Map()
      for (const m of models) {
        if (!m?.provider || !m?.id) continue
        let g = groupMap.get(m.provider)
        if (!g) { g = { provider: m.provider, label: m.providerName && m.providerName !== m.provider ? `${m.providerName} (${m.provider})` : m.provider, items: [] }; groupMap.set(m.provider, g); groupedModels.push(g) }
        g.items.push(m)
      }
      const hasSelectedInList = !selectedKey || models.some((m) => modelKey(m.provider, m.id) === selectedKey)
      const onSelectModel = (val) => { const idx = val.indexOf('\0'); setProvider(idx < 0 ? '' : val.slice(0, idx)); setModel(idx < 0 ? '' : val.slice(idx + 1)) }

      const saveSettings = async () => {
        const r = await postAction('settings.update', { patch: { memoryModelProvider: provider, memoryModel: model, autoDream, idleMinutes: Number(idleMinutes), maxDailyInputTokens: Number(dailyIn), harvestIdleTranscripts: harvestOn } })
        if (r.ok) { setMsg(`已保存设置（${(r.updated || []).join(', ')}）`); onReload() }
      }

      const runDreamNow = async () => {
        if (dreamInFlight || dreamProg?.running) return
        if (!provider || !model) {
          const m = '请先选择一个 DSH 已配置的可访问模型。'
          setDreamProg({ running: false, phase: 'error', ok: false, detail: m, message: m }); setMsg(m); return
        }
        dreamInFlight = true
        setNowTick(Date.now())
        setDreamProg({ running: true, phase: 'starting', detail: '已发起请求，正在准备 Dream 整理…', startedAt: Date.now(), ok: null, message: '' })
        try {
          if (provider !== (s.memoryModel?.provider || '') || model !== (s.memoryModel?.model || '')) {
            await postAction('settings.update', { patch: { memoryModelProvider: provider, memoryModel: model } })
          }
          const r = await postAction('dream.run', { projectSlug, all: !projectSlug })
          const finalMsg = r.message || (r.ok ? 'Dream 完成' : (r.error || 'Dream 执行失败'))
          setDreamProg(r.dreamProgress && !r.dreamProgress.running ? r.dreamProgress : { running: false, phase: r.ok ? 'done' : 'error', ok: Boolean(r.ok), detail: finalMsg, message: finalMsg })
          setMsg(finalMsg); onReload()
        } catch (e) {
          const err = String(e?.message || e)
          setDreamProg({ running: false, phase: 'error', ok: false, detail: err, message: err }); setMsg(err)
        } finally { dreamInFlight = false }
      }

      const previewLegacy = async (from) => { const r = await postAction('legacy.preview', { from }); if (r.ok) setLegacyPrev(r.counts); else setMsg(r.reason || '未检测到旧版数据') }
      const doLegacyImport = async () => { if (!legacyPrev) return; const r = await postAction('legacy.import', { from: legacyPrev.source, confirm: true }); if (r.ok) { setLegacyPrev(null); setMsg(r.skipped ? `已导入过 ${r.source}，幂等跳过` : `已完成 ${r.source} 只读迁移`); onReload() } else setMsg(r.error || r.reason) }
      const doExport = async () => { const r = await postAction('export', {}); if (r.ok) { setBundleJson(JSON.stringify(r.bundle, null, 2)); setMsg('已生成校验导出包') } }
      const doImport = async () => {
        try {
          const r = await postAction('import', { bundle: JSON.parse(bundleJson), confirm: true })
          if (r.ok) { setMsg(`已导入 ${r.importedEpisodes} 条记录（标记为 untrusted）`); onReload() } else setMsg(r.error || '导入失败')
        } catch { setMsg('导入 JSON 格式无效') }
      }

      const elapsedSec = isDreamRunning && dreamProg?.startedAt ? Math.max(0, Math.floor((nowTick - dreamProg.startedAt) / 1000)) : 0
      const progPct = dreamProg?.scopeTotal > 0 ? Math.min(95, Math.max(12, Math.round(((dreamProg.scopeIndex - (dreamProg.phase === 'commit' ? 0.2 : dreamProg.phase === 'llm' ? 0.5 : 0.85)) / dreamProg.scopeTotal) * 100))) : 20

      return h('div', { className: 'dsm4' },
        h('div', { className: 'dsm4-card' },
          h('strong', null, '记忆模型与 Auto Dream（从 DSH 已配置的可访问模型中选择；默认关闭，绝不借用当前对话模型）'),
          h('div', { className: 'dsm4-row' },
            h('select', { className: 'dsm4-select', style: { flex: 1, minWidth: 240 }, value: selectedKey, disabled: isDreamRunning, onChange: (e) => onSelectModel(e.target.value) },
              h('option', { value: '' }, '未选择（仅使用零模型核心记忆，不发起后台模型调用）'),
              !hasSelectedInList && h('option', { value: selectedKey }, `当前已配置：${provider} / ${model}（不在当前可访问列表中）`),
              ...groupedModels.map((g) => h('optgroup', { key: g.provider, label: g.label },
                ...g.items.map((m) => h('option', { key: modelKey(m.provider, m.id), value: modelKey(m.provider, m.id) }, m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id)),
              )),
            ),
            h('button', { className: 'dsm4-btn', disabled: isDreamRunning, onClick: runDreamNow }, isDreamRunning ? `Dream 运行中… (${elapsedSec}s)` : '立即运行 Dream'),
          ),
          models.length === 0 && h('div', { className: 'dsm4-muted' }, '未检测到 DSH 已配置的可访问模型，请先在 DSH「模型」设置中添加并启用模型。'),
          (isDreamRunning || dreamProg?.message) && h('div', { className: `dsm4-status${!isDreamRunning ? (dreamProg?.ok ? ' ok' : ' err') : ''}` },
            h('div', null, isDreamRunning ? `⏳ Dream 整理中（已耗时 ${elapsedSec}s）：${dreamProg?.detail || '正在处理…'}` : (dreamProg.message || dreamProg.detail)),
            isDreamRunning && h('div', { className: 'dsm4-bar-track' }, h('div', { className: 'dsm4-bar-fill', style: { width: `${progPct}%` } })),
          ),
          h('div', { className: 'dsm4-row' },
            h('label', null, h('input', { type: 'checkbox', checked: autoDream, onChange: (e) => setAutoDream(e.target.checked) }), ' 开启自动 Dream'),
            h('label', null, ' 空闲(分) ', h('input', { className: 'dsm4-input', style: { width: 64 }, type: 'number', value: idleMinutes, onChange: (e) => setIdleMinutes(e.target.value) })),
            h('label', null, ' 日输入预算 ', h('input', { className: 'dsm4-input', style: { width: 96 }, type: 'number', value: dailyIn, onChange: (e) => setDailyIn(e.target.value) })),
          ),
          h('label', null,
            h('input', { type: 'checkbox', checked: harvestOn, onChange: (e) => setHarvestOn(e.target.checked) }),
            ' 闲置短会话自动提取（Opt-in：开启后，会话静默 30 分钟后用所选记忆模型提取未压缩短会话关键结论）',
          ),
          h('div', { className: 'dsm4-row' }, h('button', { className: 'dsm4-btn primary', onClick: saveSettings }, '保存设置')),
        ),

        h('div', { className: 'dsm4-card' },
          h('strong', null, '旧版 v2 / v3 只读迁移（原目录 100% 保持不动）'),
          (state.now?.legacy?.v3ImportedAt || state.now?.legacy?.v2ImportedAt) && h('div', { className: 'dsm4-muted' }, state.now.legacy.v3ImportedAt ? `已完成 v3 迁移（${state.now.legacy.v3ImportedAt.slice(0, 16).replace('T', ' ')}）` : `已完成 v2 迁移（${state.now.legacy.v2ImportedAt.slice(0, 16).replace('T', ' ')}）`),
          h('div', { className: 'dsm4-row' },
            h('button', { className: 'dsm4-btn', onClick: () => previewLegacy('auto') }, '预览旧版数据'),
            legacyPrev && h('button', { className: 'dsm4-btn primary', onClick: doLegacyImport }, `确认导入 (${legacyPrev.source})`),
          ),
          legacyPrev && h('pre', { className: 'dsm4-pre' }, JSON.stringify(legacyPrev, null, 2)),
        ),

        h('div', { className: 'dsm4-card' },
          h('strong', null, '导出 / 导入（导入内容默认标记为 untrusted，不直入核心注入）'),
          h('div', { className: 'dsm4-row' },
            h('button', { className: 'dsm4-btn', onClick: doExport }, '导出 JSON 包'),
            h('button', { className: 'dsm4-btn', onClick: doImport }, '确认导入包'),
          ),
          h('textarea', { className: 'dsm4-textarea', style: { minHeight: 90 }, placeholder: '导出结果或粘贴待导入 JSON 包…', value: bundleJson, onChange: (e) => setBundleJson(e.target.value) }),
        ),
      )
    }

    function HistoryDrawer({ state, onReload, setMsg }) {
      const [open, setOpen] = react.useState(false)
      const [purgeQuery, setPurgeQuery] = react.useState('')
      const [doctorRes, setDoctorRes] = react.useState(null)
      const hist = state.history

      const doUndo = async (rev) => {
        const r = await postAction('undo', { targetRev: rev })
        if (r.ok) { setMsg(`已回滚至 rev ${r.revision}`); onReload() }
        else setMsg(r.reason || '回滚失败')
      }

      const doDoctor = async () => {
        const r = await postAction('doctor', {})
        setDoctorRes(r)
      }

      const doPurge = async () => {
        if (!purgeQuery.trim()) return
        const r = await postAction('purge', { query: purgeQuery.trim(), confirm: true })
        setPurgeQuery('')
        setMsg(r.ok ? `已物理擦除（residue=${(r.residue || []).length}）` : (r.error || '擦除失败'))
        onReload()
      }

      return h('div', { className: 'dsm4-drawer' },
        h('div', { className: 'dsm4-row', style: { justifyContent: 'space-between' } },
          h('button', { className: 'dsm4-btn', onClick: () => setOpen(!open) }, `${open ? '▼' : '▶'} 历史快照与诊断（${(hist.snapshots || []).length} 版 · 今日 Token in=${hist.todayUsage?.inputTokens || 0}/out=${hist.todayUsage?.outputTokens || 0}）`),
          h('button', { className: 'dsm4-btn', onClick: doDoctor }, 'Doctor 自检'),
        ),
        doctorRes && h('pre', { className: 'dsm4-pre' }, JSON.stringify(doctorRes, null, 2)),
        open && h('div', { className: 'dsm4', style: { marginTop: 8 } },
          ...(hist.snapshots || []).map((sn) => h('div', { key: sn.revision, className: 'dsm4-row', style: { justifyContent: 'space-between' } },
            h('span', null, `rev ${sn.revision} [${sn.actor}] ${sn.summary || ''} (${(sn.changedFiles || []).length} 文件)`),
            h('button', { className: 'dsm4-btn', onClick: () => doUndo(sn.parentRevision) }, '回滚到此版之前'),
          )),
          h('div', { className: 'dsm4-card' },
            h('strong', null, '隐私彻底擦除（不可逆；不修改 DSH 原始会话日志）'),
            h('div', { className: 'dsm4-row' },
              h('input', { className: 'dsm4-input', style: { flex: 1 }, placeholder: '输入要物理擦除的敏感关键词或 ID…', value: purgeQuery, onChange: (e) => setPurgeQuery(e.target.value) }),
              h('button', { className: 'dsm4-btn danger', onClick: doPurge }, '确认彻底擦除'),
            ),
          ),
        ),
      )
    }

    function V4Panel() {
      const [tab, setTab] = react.useState('now')
      const [projectSlug, setProjectSlug] = react.useState('')
      const [state, setState] = react.useState(null)
      const [msg, setMsg] = react.useState('')

      const reload = react.useCallback((slug = projectSlug) => {
        fetchBootstrap(slug).then((data) => {
          if (data?.ok) setState(data)
          else setMsg(data?.error || '加载失败')
        }).catch((e) => setMsg(String(e?.message || e)))
      }, [projectSlug])

      react.useEffect(() => { reload(projectSlug) }, [projectSlug])

      if (!state) return h('div', { className: 'dsm4' }, msg || '正在加载 v4 记忆工作台…')

      return h('div', { className: 'dsm4' },
        h('div', { className: 'dsm4-tabs' },
          h('button', { className: 'dsm4-tab', 'data-on': tab === 'now' ? '1' : '0', onClick: () => setTab('now') }, '当前上下文'),
          h('button', { className: 'dsm4-tab', 'data-on': tab === 'handbook' ? '1' : '0', onClick: () => setTab('handbook') }, '记忆手册'),
          h('button', { className: 'dsm4-tab', 'data-on': tab === 'settings' ? '1' : '0', onClick: () => setTab('settings') }, '设置与数据'),
        ),
        msg && h('div', { className: 'dsm4-muted' }, msg),
        tab === 'now' && h(NowTab, { state, projectSlug, setProjectSlug, onReload: () => reload(), setMsg }),
        tab === 'handbook' && h(HandbookTab, { state, projectSlug, onReload: () => reload(), setMsg }),
        tab === 'settings' && h(SettingsTab, { state, projectSlug, onReload: () => reload(), setMsg }),
        h(HistoryDrawer, { state, onReload: () => reload(), setMsg }),
      )
    }

    function RowConfig(slotProps) {
      if (slotProps && slotProps.view === 'summary') {
        return h('span', { className: 'dsm4-muted' }, 'v4 Markdown 记忆系统')
      }
      return h(V4Panel)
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

    exports.__internals = { V4Panel, RowConfig, NowTab, HandbookTab, SettingsTab, HistoryDrawer, postAction, fetchBootstrap, BRIDGE }
    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
