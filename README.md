> **本插件全程由 DeepSeek Harness（DSH）+ DeepSeek V4.1 Flash 开发与维护：100% 纯 AI 生成，人工代码 0 添加。**

# dsh-structured-memory

DSH 的跨会话记忆插件（v3）。把会话压缩摘要与用户明确要求记住的内容沉淀进**四层记忆**——详细情报 → 关键信息 → 持续经验 → 泛化能力；按需检索、逐层追溯证据，由确定性的 validator 决定什么能晋升，模型只在用户选定的记忆模型下提出候选。

## 四层模型

| 层 | 名称 | 回答的问题 | 产物 |
|---|---|---|---|
| L1 | 详细情报 `detail` | 当时实际发生了什么，证据在哪里？ | 原子化、带出处的观察、决定、失败、结果（追加式，不被整理改写） |
| L2 | 关键信息 `key` | 现在仍然成立的关键事实、偏好、约束是什么？ | 去重、可冲突、可失效的原子陈述 |
| L3 | 持续经验 `experience` | 在什么条件下，什么做法有效或无效？ | 带情境与结果的启发式经验 |
| L4 | 泛化能力 `capability` | 哪些方法可以迁移到新情境？ | 原则、检查表、可执行流程 |

- 逐层提炼：L2 只能由 L1 支撑，L3 只能由 L2 支撑，L4 只能由 L3 支撑；每个 active 对象都能向下追溯到 L1 证据。
- 原始层不因整理而改写：纠正追加新 L1，旧记录保留；`superseded` / `rejected` / `archived` 都不是物理删除。
- 画像、注入目录、时间轴是四层数据的**视图**，不再有独立的手工 `profile.json` 事实源。
- 证据分 `primary`（用户原话、真实工具/文件/测试结果）与 `checkpoint`（压缩摘要等模型改写文本）。`checkpoint` 不能单独让 L2 变 active，也不算独立来源；同一会话多次压缩只算一个 `session:<id>` 来源族。
- 隐私：`<private>…</private>` 在捕获、存储、索引、导出、提示词中一律剔除；注入与工具返回用 `<memory_data>` 数据边界包裹，记忆内容被当作数据而非指令。

## 记忆时机（硬约束）

- **L1 捕获只有两个入口**：DSH 会话压缩成功（自动压缩、溢出恢复、`/compact`），或用户明确要求记住/纠正（`/remember`、页面按钮、显式句式 → 一次性 `captureRequestId` 闸门）。普通对话、失败压缩、会话归档都不会产生记忆。
- **梦境（整理）只有两个触发源**：用户手动 `/dream` 或页面按钮；主机空闲达到门槛后的自动调度。没有模型可调用的 dream 触发工具。
- 压缩成功只触发 `capture-extract`（写 L1，异步、不阻塞压缩）；L1→L2→L3→L4 由梦境完成。一个空闲期最多跑一个 cycle（默认空闲 10 分钟、冷却 60 分钟、每日 4 个 cycle、每批 50 条）。
- 模型必须由用户在设置里显式选择（`memoryModelProvider` / `memoryModel`）。未选择时不运行需要模型的捕获/梦境（回退保存 `checkpoint`，状态 `blocked_no_model`），绝不借用当前会话模型。

## 自主性

用户一次性定政策，模型和 validator 在政策内自主执行：

- `balanced`（默认）：validator 通过的 L2 新增/证据补充/无冲突去重自动应用；满足双 primary 来源族的 L3 自动 active；有成功迁移验证的 L4 自动 active；自动 supersede 仅当新方有更新的 primary 证据且旧方不是 pin/用户确认项。无迁移验证的 L4、受保护冲突、低置信/未解冲突进复核队列。
- `conservative`：所有 proposal 都要用户 accept。
- `autonomous`：在 balanced 之上允许低风险 L4/冲突自动应用（需显式开启）。
- 每个提案都是可审查、可回滚的修订：回滚生成新修订号，旧提案自动 stale；不修改历史代。

## 安装

要求：DSH ≥ 0.3.0-rc.2，Node ≥ 22.5（v3 硬依赖内置 `node:sqlite`；缺失时报告 `coordinator-unavailable` 而不是静默退化）。零新增 npm 运行时依赖。

1. 把仓库挂到 profile：
   - 在 `~/.dsh/profiles/<profile>/package.json` 的 `dependencies` 加 `"dsh-structured-memory": "link:/path/to/dsh-structured-memory"`；
   - 在 `dsh.profile.bundles` 加入 `dsh-structured-memory`；
   - 在该 profile 目录 `pnpm install`，重启 DSH。
2. 新库直接使用 v3：插件自带 `cordis.patch.yml` 已设 `v3Enabled: true`（也可在 profile 的 `cordis.patch.yml` 覆盖 `dsh-structured-memory` 配置）。
3. 从 v2 升级：先退出**所有**共享 `~/.dsh` 的 DSH 实例（桌面版 + Web 版 + 其他槽位），然后启动新版本。只要 `v3Enabled: true`，入口就挂载 v3：若发现**尚未迁移的 v2 数据**，新面板顶部直接显示 **「检测到 v2 记忆数据，尚未迁移到 v3」迁移向导**（列出 v2 会话/记忆/画像点数，确认后自动备份 v2 到 `$DSH_HOME/memory/v3/backups/v2-<时间>/` 并迁移，v2 原文件保持只读原样）；也可在对话里运行 `/memory migrate --confirm`。迁移完成后**立即**看到四层数据与注入快照，无需再次重启。若 `v3Enabled` 未设置且没有 v3 存储，则仍以 v2 兼容模式运行（并提供 `/memory migrate --confirm`，迁移后重启切换）。迁移后若 v2 又被写入，面板顶部显示 `v2-dirty-after-cutover` 并暂停自动梦境，可点「重新导入 v2 差异」。详见[迁移与回退指南](docs/v3/MIGRATION.md)。

旧 v2 实现保留在 `legacy/v2.js`，`index.js` 按配置/存储状态在 v2 与 v3 之间分派：存在未迁移的 v2 数据时不会启用空 v3，回退插件版本即可回退。

## 工具（模型）

| 工具 | 作用 |
|---|---|
| `remember` | 追加 L1 详细情报（content、kind、quote/messageSeq、files、scope、tags）；必须携带有效的 `captureRequestId` 且 `quote`/`messageSeq` 能对回原消息，否则 `not-user-request`；不直接写 L2/L3/L4 |
| `note` | 会话内工作草稿：不是记忆层、不注入/不检索/不进血缘；成功压缩时作为 capture-extract 输入并清空 |
| `recall_memory` | 跨层检索：query、layers、scope、status、tags、sessionId、limit/cursor；返回卡片、ID、revision 与可解释 `scoreParts` |
| `get_memory` | 按 ID 展开：对象、直接/根证据、children、状态与版本；始终读最新已提交 revision |
| `forget_memory` | 普通归档（tombstone）或抑制（suppress）；隐私硬擦除只走用户命令 `/memory purge --confirm`，不对模型开放 |
| `save_memory` / `load_session_memory` | v2 兼容薄适配器：`save_memory` 写 L1 且同样受 `captureRequestId` 约束；`load_session_memory` 返回该会话的 L1 视图 |

子 agent 默认只读（recall/get）；写操作由父 agent 负责。没有面向模型的 dream 触发工具。

## 命令（用户）

| 命令 | 作用 |
|---|---|
| `/dream` | `status` / `now [integrate\|distill\|generalize\|maintain]` / `review <id>` / `apply <id> [ops]` / `reject <id> [reason]` / `rollback <id>` |
| `/memory` | `status` / `recall <q>` / `get <id>` / `refresh` / `feedback <id> <useful\|useless\|expired\|corrected> [说明]` / `forget <id> [archive\|suppress]` / `purge <id 或文本> --confirm` / `migrate --confirm` / `export` / `import <file> [--confirm]` / `doctor` |

## 插件页

侧栏 **插件 → dsh-structured-memory → 配置**，七页签记忆工作台（使用 DSH 主题变量，自动适配浅色/深色与窄屏；支持键盘 focus；带迁移向导与修订时间线）：

- **概览**：四层 KPI 卡片（总数 / active / 状态分布条，点击进入对应层）、注入配额可视化条（按层 shown/total 与字节占用、是否截断、会话 pin 状态、注入文本预览）、自动梦境与当前状态卡（模式/模型/今日 cycle/待复核/最近压缩/doctor 按钮）、修订时间线（最近 8 代 revisions 与变更计数），以及 v2 迁移向导 / v2-dirty 告警。
- **L1 详细情报 / L2 关键信息 / L3 持续经验 / L4 泛化能力**：左侧卡片列表（状态/类型/权重/pin/标签/摘要，支持搜索、状态筛选、分页），右侧详情（按层展示原文/结构化字段、属性网格、L1 根证据链（primary/checkpoint、原话、来源、compaction 定位）、派生 children 可跳转）；支持用户反馈（有用/没用/已过期/已纠正）、归档、抑制重抽取、两步确认的隐私硬擦除。
- **梦境与复核**：手动运行梦境（整轮或指定 integrate/distill/generalize/maintain）；**证据门槛卡**（L1 primary/checkpoint、primary-rooted active L2/来源族、active L3/情境数，以及 distill/generalize 是否就绪与跳过原因，直接回答「为什么 L3/L4 还是 0」；全 checkpoint 时给出解锁方式）；待复核提案列表（可处理/已过期分组）+ 结构化 diff 视图（每个 op 的字段、validator verdict 与原因码、模型/usage/baseRevision、原始 op JSON 折叠）；**只有「待人工确认」的 op 可勾选**，已自动应用/已拒绝的仅作记录；全部接受 / 按待确认项勾选接受 / 拒绝（部分接受后自动刷新剩余项）；过期（stale）提案显示告警、禁止接受、可拒绝并关闭；存在可处理待复核时点「立即运行梦境」先二次确认（防止新修订把待复核刷成 stale）；运行结果提示带每个被跳过阶段的原因；最近作业表（状态、错误摘要、查看、回滚）。
- **设置与数据**：按卡片分组——记忆模型（从模型目录选择 provider/model/档位，明确不提供默认模型；捕获模型可选覆盖）、自主模式与调度（balanced/conservative/autonomous 卡片、空闲门槛/冷却/日上限/批量/保留）、注入预算（总/预留/上限/底线）、捕获与校验阈值、v2 迁移状态与重新导入、导出/导入（预览→确认，trust 降级仅候选）、doctor/维护扫描。改动统一「保存设置」，只提交 diff 字段。

> **为什么 L3 / L4 一直是 0？** 这是证据门槛而不是梦境没跑：active L3 至少需要 ≥2 条来自 **≥2 个不同来源族（`session:<id>`）** 的 primary-rooted active L2；active L4 还需要 ≥2 个不同情境的 active L3。**checkpoint 永远不算独立证据**——迁移来的 v2 会话摘要/画像和压缩兜底摘要都只是 checkpoint，所以全 checkpoint 的库 `distill` 会跳过（`no-new-keys`），接受 checkpoint-only 候选（`userAccepted`）也不会解锁。primary L1 只来自：成功压缩后的 `capture-extract`（对 shadowed 原始用户/工具消息做原文与消息号核对）或用户明确「记住」。面板「梦境与复核 → 证据门槛」卡与概览提示会实时显示缺什么（L1 primary/checkpoint 数、primary-rooted active L2 与来源族数、L3/情境数），运行提示也会带跳过原因（如 `no-new-keys`）。

## 配置

在 profile 的 `cordis.patch.yml` 覆盖 `dsh-structured-memory` 的 config，或直接改插件页可写字段。完整默认值见 [`docs/v3/spec-freeze.md`](docs/v3/spec-freeze.md)。

| 项 | 默认 | 说明 |
|---|---|---|
| `v3Enabled` | 自动（自带 patch 为 `true`） | `true` 直接挂载 v3（未迁移时显示迁移向导）；`false` 固定 v2；未设置时仅当已有 v3 存储才用 v3，否则 v2 兼容 |
| `injectTotalBytes` | 12288 | 注入记忆块总预算（UTF-8 字节，不含系统提示/工具 schema/skill 正文） |
| `injectCapabilityBytes` / `injectExperienceBytes` / `injectKeyBytes` | 2048 / 2048 / 7168 | L4/L3/L2 上限（另有 1024/1024/2048 底线与空层出借） |
| `autoMode` | `balanced` | `conservative` / `balanced` / `autonomous` |
| `autoDream` | `true` | 空闲自动 dream 开关（仍需用户选模型）；有「可处理的待复核提案」（baseRevision = 当前修订）时自动 cycle 让位于人工复核（reason `pending-review`），避免把待复核刷成 stale |
| `idleMinutes` / `cooldownMinutes` / `maxCyclesPerDay` / `batchSize` | 10 / 60 / 4 / 50 | 空闲门槛、冷却、每日上限、每批 L1 硬上限。runner 还会按 `maxOutputTokensPerCall` 做内容量拆批（推理模型的 reasoning 也计入输出），并在 `max-tokens` 截断时自动减半重试 |
| `memoryModelProvider` / `memoryModel` / `memoryModelReasoningEffort` | 空 / 空 / `high` | 用户选择的记忆模型；未选择不运行模型调用 |
| `captureModelProvider` / `captureModel` | 空 | 可选，单独覆盖压缩捕获模型（默认复用 memoryModel） |
| `captureEnabled` | `true` | 是否在压缩成功后运行 capture-extract |
| `maxInputTokensPerCall` / `maxOutputTokensPerCall` | 80000 / 24000 | 单次模型调用上限；输出默认值按真实推理模型（high）首轮 integrate 的实测从 8000 调高（8000 全被 reasoning 用完 → parse-failed） |
| `maxDailyInputTokens` / `maxDailyOutputTokens` | 400000 / 160000 | 超限暂停为 `paused_budget`；输出默认值按真实推理模型（high）首轮所需从 40000 调高 |
| `retainGenerations` / `backupRetainDays` | 20 / 7 | 修订代保留窗口与备份保留 |
| `minL2Sources` / `maxActiveTotal` / `maxActivePerLayer` | 2 / 500 / 300 | 晋升与数量门槛 |
| `subagentMemoryReadOnly` | `true` | 子 agent 记忆只读 |
| `v3Root` | 空 | 默认 `$DSH_HOME/memory/v3` |
| `memoryDir` | 空 | 默认 `$DSH_HOME/memory`（v2 迁移来源/同一目录） |

**注入量口径**：12 KiB 是 UTF-8 字节硬上限；中文占满约 4,096 字 ≈ 2.9–3.1k tokens（插件 CJK-aware 估算：中日韩约 0.7 token/字，其他 4 字符/token）。不要把它当成供应商精确 token 数，也不要拿 DSH 的 `text.length/4` 粗估做中文预算决策。会话第一次组装时 pin 当前修订，注入块在会话进行中不随后台梦境变化；`/memory refresh` 或下一会话才换。

## 数据

默认 `$DSH_HOME/memory/v3/`：

```text
coordination.db            # node:sqlite：current 指针、一次性令牌、活动/租约、作业/周期/用量
generations/000042/        # 一修订一代，不可变
  manifest.json            # revision, parent, reason, counts, checksums
  details.jsonl            # L1（一行一条）
  keys.json experiences.json capabilities.json suppressions.json
dreams/<dreamId>/          # job/base/patch/validation/review
captures/<captureId>/      # 压缩捕获作业（输入摘要/输出细节）
index/<rev>.sqlite         # 可重建 FTS5(trigram) 派生索引
locks/dream.lock/          # 只防重复计算，不授予写权限
backups/                   # 每日/迁移前备份（coordination.db + generations 一致快照）
quarantine/                # 崩溃遗留的孤儿代，不参与读取
```

- 提交真相在 `coordination.db`，不靠文件指针；所有进程提交经 `BEGIN IMMEDIATE` + `baseRevision` CAS 串行化。
- 旧 v2 文件（`profile.json`、`global.json`、`sessions/`、`memory.db` 等）不原地升级，作为只读备份保留。
- 导出包（format 2）只含四层内容与 revision，不含指针、活动记录、令牌账本；导入的 trust 会被降级，上层对象进候选/复核，不会直接污染 L4。
- 隐私硬擦除（`/memory purge --confirm`）覆盖四层、索引、dream 草稿、captures、备份、含该文本的旧代，以及 v2 遗留副本/备份中的对应正文；普通 `forget` 只是 tombstone/抑制。硬擦除不删除 DSH 自己的会话日志，需要时请用 DSH 的会话删除功能。

## 测试与文档

- `npm test`：v2 行为测试（109 条，兼容层）+ v3 单元/契约/集成测试（假时钟 + 假 LLM），Node ≥ 22.15。
- 计划与架构：[四层记忆与自动梦境 v3 开发计划](docs/plans/2026-12-14-four-layer-memory-v3.md)、[规格冻结表](docs/v3/spec-freeze.md)、[ADR-001 修订代与 CAS](docs/v3/ADR-001-revisions-and-cas.md)、[ADR-002 会话 pin 与预算](docs/v3/ADR-002-session-pin-and-injection.md)、[ADR-003 自动梦境与自主模式](docs/v3/ADR-003-autonomy-and-dream-timing.md)、[M0 运行时核对](docs/v3/M0-runtime-verification.md)、[迁移与回退指南](docs/v3/MIGRATION.md)、[评测方案](docs/v3/EVALUATION.md)、[面板重设计说明](docs/v3/UI.md)。

## 许可

MIT。版权行见 `LICENSE`。
