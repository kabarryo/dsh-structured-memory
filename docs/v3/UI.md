# v3 插件面板重设计（记忆工作台）

> 日期：2026-12-15 · 对应 v3.0.0 面板重构。实现位于 `client.js` 的 `V3Panel` 块
> （旧 v2 面板保留为回退，v3 模式下不会出现）；数据来自 v3 bridge
> `/api/dsh-structured-memory-v3`。

## 设计目标

1. **按四层模型组织，而不是沿用 v2 的“画像 / 全局索引 / 会话”扁平面板**：概览、
   L1–L4 分层浏览、梦境与复核、设置与数据。
2. **状态可见、动作可达**：当前修订、注入配额真实显示数、会话 pin、模型选择、
   自动模式、今日 cycle/用量、待复核数、v2 迁移状态都放在首屏，不需要猜。
3. **不伪装成功**：validator 结论、pending 数、stale、错误码、迁移状态、被抑制的
   op 都明确展示；危险操作（隐私硬擦除、回滚、迁移）两步确认。
4. **跟随 DSH 主题**：所有颜色来自 `--dsw-alias-*`（`bg-base`、`bg-layer-2/3`、
   `label-primary/secondary/tertiary`、`border-l1/l2`、`brand-primary`、
   `state-success/warn/error/business-primary` 等）并带 fallback；不硬编码浅色背景。
5. **轻量**：仍是单文件 `client.js`（`window.__ModuleLoader__` 格式，零构建、零依赖），
   新增 CSS 以独立 `<style id="dsh-structured-memory-v3-style">` 注入，作用域 `.dsv`，
   不污染宿主与旧 v2 面板样式。

## 结构

| 区域 | 内容 |
|---|---|
| Hero | 四层渐变图标、`v3 · 四层模型` 徽标、当前 `rev`、自动模式、模型选择（未选择时黄色提示）、档位；页签带各层计数与待复核徽标 |
| 告警条 | 错误/成功 toast（可关闭）；**v2 迁移向导**；`v2-dirty-after-cutover` 重新导入告警 |
| 概览 | ① 四层 KPI 卡（L1 总数 / L2–L4 active，状态分布进度条，点击进入层）；② 注入配额卡（按层堆叠条、shown/total、bytes/quota、截断标记、会话 pin 状态、token 估算、可展开的注入文本）；③ 自动梦境与当前状态卡（模式说明、今日 cycle、模型、待复核入口、最近压缩、刷新注入/刷新概览/doctor）；④ 修订时间线（最近 8 代：`dream:*`/`remember*`/迁移/回滚/导入、revertedTo、计数、父修订） |
| L1 详细情报 / L2 关键信息 / L3 持续经验 / L4 泛化能力 | 顶部层说明 + 搜索框（3+ 字符 FTS trigram，短词 LIKE）+ 状态筛选 + 分页；左侧卡片（状态、类型、权重/pin/画像分区、标题、摘要、标签）；右侧详情：按层渲染原文/结构化字段（L3 情境/洞见/做法/结果/边界；L4 原则/步骤/触发/护栏/边界），属性网格（ID/状态/类型/范围/信任/重要度/画像分区/主题键/证据等级/来源/compaction 定位/置信度/时间/标签…），**证据链**（根证据卡片：primary/checkpoint、类型、ID、原文、原话，来源族计数），**派生 children**（点击跨层跳转），动作区（用户反馈 有用/没用/已过期/已纠正、归档、抑制重抽取、两步确认隐私硬擦除；说明文字） |
| 梦境与复核 | 手动运行卡（阶段选择：整轮 / integrate / distill / generalize / maintain；运行按钮；今日 cycle/用量、dream.lock、最近 cycle）；待复核提案列表；**结构化 diff**：ops 逐条显示类型、tmpId/id、validator verdict（可自动应用/待人工确认/已拒绝）与原因中文解释、按 op 类型渲染字段（命题/情境/原则…）、原始 JSON 可折叠；validator accept/review/reject 统计；全部接受 / 按勾选接受 / 拒绝；最近作业表（状态、错误、查看、回滚两步确认） |
| 设置与数据 | 记忆模型卡（provider 下拉来自模型目录 + model 候选 + 档位；捕获模型可选覆盖；无默认模型说明）；自主模式卡（balanced/conservative/autonomous 三卡片 + 说明、空闲自动梦境开关、空闲/冷却/日上限/批量/保留/清理）；注入预算卡（总/预留/四层上限与底线）；捕获、预算与校验阈值卡；v2 迁移状态卡（已迁移/未迁移/dirty、v2 计数、备份并迁移/重新导入）；导出/导入与诊断卡（下载 format 2、粘贴/选择文件→预览→确认导入、doctor、维护扫描、报告）；统一粘性保存条（只提交变更字段，显示脏字段列表，可放弃） |

## 交互要点

- **搜索/筛选**：回车或点击搜索触发；切换层/页签重置；分页支持上一页/下一页（游标栈）。
- **反馈后保持选中**：详情停留并刷新，不关闭面板。
- **迁移向导**：`备份并迁移到 v3` → 内联 `确认迁移（自动备份 v2）` / 取消；成功后
  提示修订与计数并刷新概览（当前 runtime 立即读取新数据，无需重启）。
- **设置保存**：`form` 与 `baseline` 比较产生 dirty 字段；`保存设置`按字段顺序调用
  `settings.save`（数字/布尔/字符串转换），保存后重载 settings+overview；服务端同时
  `runtime.applyConfigField` 就地更新运行中配置。模型 provider 改变时按需请求模型目录。
- **复核选择集（只有 pending 可勾选）**：一次 integrate 的 ops 可能一部分已被 policy
  自动应用（如 18 条 `update_key`/`merge_key`），另一部分 `decision: 'review'` 待人工
  确认。UI 只为 `pendingOpIndexes` 渲染复选框（已应用/已拒绝的只显示「已自动应用」/
  「已拒绝」标签）；「全部接受」发 `opIndexes: null`（后端默认全部 pending），
  「接受所选（N）」只发勾选的 pending 索引——**绝不把已应用索引发回
  `review.accept`**（否则后端返回 `op-index-not-pending:0,1,...`）。部分接受（`partial`）
  后自动重新打开剩余项并刷新计数；「全部接受」不再把已应用项算进选择集。
- **stale 复核**：`dreams`/`review` 视图返回 `currentRevision` 与每条 pending 的
  `stale`（`baseRevision !== currentRevision`）。过期提案在列表标「已过期 · base N」、
  详情显示黄色告警，**隐藏/禁用接受按钮**，只保留「拒绝并关闭」（`review.reject`
  不要求 base 匹配）；`review.accept` 的 stale 失败也会被桥接层翻译成可读的
  「复核已过期：提案基于修订 X，当前已是修订 Y…」而不是裸 `base-revision-mismatch`。
- **防叠加**：有可处理的（非 stale）待复核提案时，点「立即运行梦境」先进入内联确认
  （提示新修订会使这些提案过期）；空闲自动梦境在 `actionablePending > 0` 时让位
  （gate reason `pending-review`），避免后台 auto cycle 悄悄刷 stale 待复核。
- **为什么 L3/L4 为 0（证据门槛卡）**：`overview.evidence` 由
  `buildEvidenceDiagnostics(store, config)` 计算：L1 primary/checkpoint 计数、
  primary-rooted active L2 及其来源族（`session:<id>`）、active L3/情境数，以及
  `gate.distill` / `gate.generalize` 的 `willRun` / `canActivate` / `reason` 与 `hint`
  （`primary-missing` / `single-family` / `no-experiences` / `single-context` /
  `ready-for-capability` / `ready`）。梦境页显示「证据门槛」卡（指标 + L2→L3 / L3→L4
  两行门槛 + 解锁说明），概览在 `primary-missing` / `single-family` 且无 active L3 时
  显示紧凑告警并可跳转。运行 toast 与「上一轮阶段」会带上跳过原因（`no-new-keys` →
  「没有一手证据支撑的 active L2（需 primary L1）」等），避免把 skipped 误当成失败。
- **危险动作**：隐私硬擦除、回滚、迁移/重新导入都需要显式确认或二次点击；说明影响范围
  （隐私擦除不删 DSH 会话日志）。
- **可访问性**：`role=tablist/tab` + `aria-selected`、`role=switch` + `aria-checked`、
  `aria-label`（搜索/筛选/op 复选框）、`focus-visible` 轮廓、`title` 提示、按钮可键盘触发；
  窄屏（≤900px / ≤560px）栅格折叠为单列/双列。

## 测试

- `tests/v3-ui.test.mjs`：在 Node `vm` 中经真实 `__ModuleLoader__` 工厂加载 `client.js`，
  用最小 hooks 运行时 + mock v3 bridge 渲染 `V3Panel`：
  - 模块注册与 `RowConfig` 槽位、主题 token / 响应式 / focus-visible CSS；
  - 概览（KPI、注入配额、迁移向导两步→`migration.run{confirm:true}`、时间线、ops）；
  - 关键信息列表 → 详情证据链 → 用户反馈 → 归档 → L1 详情（来源/compaction/文件/外部坐标/children）；
  - 梦境 `dream.run`、复核 op 结构化渲染与 `review.accept`、settings 脏字段与 `settings.save`。
- bridge 形状一致性用真实 `runtime` + 临时 store + 真实 bridge handler 验证（`migration`、
  `recentRevisions`、`injection`、flat `config`、enrich 后的 list item 字段）。
- 未做真实浏览器的像素级/交互式视觉验收（留给用户重启后确认）。

## 已知边界

- 这是插件 row 配置槽内的面板（非独立页面）；宽屏居中限宽 1180px，窄屏自动收窄。
- 旧 v2 面板仅保留给 `v3Enabled:false` 或未设置 `v3Enabled` 且无 v3 存储的回退状态。
- 依赖较新的 Chromium 特性 `color-mix()`（DSH 0.3.0-rc.2 的 Electron/Chromium 支持）；
  不支持时以设置的背景/边框 fallback 呈现。

## 开发注意：可写设置字段必须 `.volatile()`

DSH 的 `ctx.get('settings').mutate(name, [{op:'set', path:[field], value}])` 只允许写入
插件 Config schema 中声明为 `.volatile()` 的字段；否则报
`config write refused: Config field "<field>" is not volatile`。因此：

- 面板可写的全部字段（`inject*Bytes`、`autoMode`、`autoDream`、`idleMinutes`、
  `cooldownMinutes`、`maxCyclesPerDay`、`batchSize`、`retainGenerations`、
  `backupRetainDays`、`memoryModelProvider`/`memoryModel`/`memoryModelReasoningEffort`、
  `captureModel*`、`captureEnabled`、`maxShadowedMessages`、`maxInputChars`、
  `maxDaily*`、`minL2Sources`、`maxActiveTotal`、`maxActivePerLayer`、`maxRecordChars`）
  在 `src/plugin.js` 的 `Config` 里都带 `.volatile()`；
- 这些字段在 apply 时是 cosmokit cell（`{get()}`），`unwrapConfigCells()` 读取其值；
  `settings.save` 成功后会调用 `runtime.applyConfigField(field, value)` 就地更新运行中的
  规范化配置（不依赖宿主重挂插件）；
- `memoryModelProvider` 与 `memoryModel` 是分开保存的两个字段，`applyConfigField` 用
  `_memoryModelDraft`/`_captureModelDraft` 保留半对选择，两个都非空时才物化
  `memoryModel`/`captureModel`，清空 provider 时同时清掉 model；
- 新增可写设置项时，必须同时：加进 `bridge.js` 的 `ALLOWED_SETTINGS`、在 `Config` 里
  标 `.volatile()`、在 `applyConfigField` 里处理、并更新 `tests/v3-plugin.test.mjs`
  的两条守卫测试（其一会扫描 `ALLOWED_SETTINGS` 并断言每个字段在 Config 中 volatile）。
