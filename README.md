> **本插件全程由 DeepSeek Harness（DSH）+ DeepSeek V4.1 Flash 开发与维护：100% 纯 AI 生成，人工代码 0 添加。**

# dsh-structured-memory

DSH 的跨会话记忆插件（v3）。把会话压缩摘要与用户明确要求记住的内容沉淀进**四层记忆**——详细情报 → 关键信息 → 持续经验 → 泛化能力；按需检索、逐层追溯证据，由确定性的 validator 决定什么能晋升，模型只在用户选定的记忆模型下提出候选。

> **状态（2026-12-15，末轮）**：v3 功能主体已实现，**v3.0.0 尚未发布**。整改轮 B1–B5 已提交并通过独立 `verify-final` 公开入口验收（存储/迁移、隐私/注入/入口、证据与复核、捕获/调度、操作员入口与 UI/诊断）；隔离真实 DSH rc.1/rc.2 smoke 已通过；隐私红队复核的残余问题已修。`npm test` **506/506**、`npm run audit:wiring` **0**。B6 的真实桌面/Web 视觉 live smoke 与真实模型 eval 尚未执行（需用户参与/授权）。逐项状态见[整改计划](docs/plans/2026-12-15-v3-audit-remediation.md)；本文档只按已提交代码更新。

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
- 证据分 `primary`（用户原话、真实工具/文件/测试结果）与 `checkpoint`（压缩摘要等模型改写文本）。自动激活只看 **live active 下层 + primary 且非 untrusted 且实质支撑目标的证据**（证据文本须包含完整陈述，或满足停用词过滤后的覆盖率与极性一致；否定翻转/反向包含不算）；`checkpoint` 不能单独让 L2 自动 active，也不算独立来源；同一会话多次压缩只算一个 `session:<id>` 来源族。
- 压缩捕获的 primary 正文必须是 shadowed 用户/工具消息的逐字连续原文（规范化后 ≥6 字符，`quote` 覆盖正文且 `messageSeq` 对得上）；模型改写/摘要降为 `checkpoint`。legacy 已落库的 captured primary（无 `grounding` 标记）按祖父条款保留。
- 隐私：`<private>…</private>` 在捕获、存储、索引、导出、提示词中一律剔除；注入与工具返回用 `<memory_data>` 数据边界包裹，记忆内容被当作数据而非指令。

## 记忆时机（硬约束）

- **L1 捕获只有两个入口**：DSH 会话压缩成功（自动压缩、溢出恢复、`/compact`），或用户明确要求记住/纠正（`/remember`、页面「记住此条」直接写 primary L1，不需要模型 token；自然语言显式句式 → 一次性 `captureRequestId` 闸门，模型 `remember` 必须携带）。普通对话、失败压缩、会话归档都不会产生记忆。
- **梦境（整理）只有两个触发源**：用户手动 `/dream` 或页面按钮；主机空闲达到门槛后的自动调度。没有模型可调用的 dream 触发工具。
- 压缩成功只触发 `capture-extract`（写 L1，异步、不阻塞压缩）；L1→L2→L3→L4 由梦境完成。一个空闲期最多跑一个 cycle（默认空闲 10 分钟、冷却 60 分钟、每日 4 个 cycle、每批 50 条）；只有新的 L1 捕获、用户反馈或 operator 验证（均追加 L1）才重新武装下一个空闲期，普通活动只延后 idle。存在可接受待审项的未解决复核（含 stale）时自动 cycle 让位（`pending-review`）。
- 模型必须由用户在设置里显式选择（`memoryModelProvider` / `memoryModel`）。未选择时不运行需要模型的捕获/梦境（回退保存 `checkpoint`，状态 `blocked_no_model`），绝不借用当前会话模型。

## 自主性

用户一次性定政策，模型和 validator 在政策内自主执行：

- `balanced`（默认）：validator 按统一激活证据谓词决定。L2 新增/证据补充/无冲突去重在至少一条 primary 且非 untrusted 的 L1 实质支撑陈述时自动 active；L3 至少需要 `minL2Sources`（默认 2）条 live active L2，且支撑证据来自 ≥2 个 primary 来源族；L4 自动 active 仅当所有 derived L3 均为 live active 且 primary-rooted，并来自 ≥2 个由插件从 primary 证据派生的情境（或带 operator 签发的成功验证）。自动 supersede 仅当新方有更新的 primary 证据且旧方不是 pin/用户确认项。其余进复核队列。
- `conservative`：所有 proposal 都要用户 accept。
- `autonomous`：在 balanced 之上仅把策略白名单内的低风险复核项自动接受（需显式开启）；受保护 supersede、untrusted、未解冲突仍人工。
- **待审 barrier 与游标**：任何模式在第一个产生待复核 stages 处停止后续阶段（pending barrier）；pending op 使用的输入保留在 dream cursor 中不消费，直到用户接受或拒绝后再推进；stale 提案被拒绝时保留输入供下一轮重提。同一提案的接受/拒绝/回滚由 per-proposal `review.lock` 串行化，dream cursor 在 SQLite 事务内按最新值合并（`mutateDreamCursor`）。
- **受保护记录与接受**：`pin` / `userAccepted` / `trust:'trusted'` 记录的语义字段、scope、derivedFrom 补充、合并/降级/替代默认进复核，只能经用户显式接受；接受任一产生 active 记录的 op 会写 `userAccepted:true`、`acceptedBy:'operator'`、`acceptedAt`。只产生惰性 candidate（证据不足）的待审 op 标为「不可接受」且不能通过接受激活。
- 每个提案都是可审查、可回滚的修订：回滚生成新修订号，旧提案自动 stale；不修改历史代。

## 安装

要求：DSH ≥ 0.3.0-rc.1（v3 在 0.3.0-rc.1 / 0.3.0-rc.2 做过隔离 smoke；`package.json` 的 `dsh.engines.dsh` 同为 `>=0.3.0-rc.1`），Node ≥ 22.5（v3 硬依赖内置 `node:sqlite`；缺失时报告 `coordinator-unavailable` 而不是静默退化）。零新增 npm 运行时依赖。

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
| `remember` | 追加 L1 详细情报（content、kind、quote/messageSeq、files、scope、tags）；必须携带有效的 `captureRequestId` 且 `quote`/`messageSeq` 能对回原消息，否则 `not-user-request`；`content` 必须是绑定用户消息的逐字原文、被 `quote` 覆盖（或等于整条消息/句/子句），改写摘要返回 `content-not-grounded`；workspace/project scope 未给 path 时从当前会话补全，补不齐则 `invalid-scope`；不直接写 L2/L3/L4 |
| `note` | 会话内工作草稿：不是记忆层、不注入/不检索/不进血缘；成功压缩时作为 capture-extract 输入并清空 |
| `recall_memory` | 跨层检索：query、layers、scope、status、tags、sessionId、limit/cursor；返回卡片、ID、revision 与可解释 `scoreParts` |
| `get_memory` | 按 ID 展开：对象、直接/根证据、children、状态与版本；始终读最新已提交 revision |
| `forget_memory` | 默认抑制（`suppress` = tombstone + 持久 suppression，隐藏目标/根证据/子孙并阻止重抽取）；显式 `archive` 仅保留（不写抑制，默认检索/注入仍隐藏）；隐私硬擦除只走用户命令 `/memory purge <id 或文本> --confirm`，不对模型开放 |
| `save_memory` / `load_session_memory` | v2 兼容薄适配器：`save_memory` 写 L1 且同样受 `captureRequestId` 约束；`load_session_memory` 返回该会话的 L1 视图 |

子 agent 默认只读（recall/get）；写操作由父 agent 负责。没有面向模型的 dream 触发工具。

## 命令（用户）

| 命令 | 作用 |
|---|---|
| `/dream` | `status` / `now [integrate\|distill\|generalize\|maintain]` / `review <id>` / `apply <id> [ops]` / `reject <id> [reason]` / `rollback <id>` |
| `/remember <文本> [--global\|--workspace\|--project]` | 直接写入一条 primary L1（用户来源，不需要模型 token；写入前移除 `<private>`；上限 20,000 字符）。默认当前会话 workspace（拿不到 cwd 时 global），显式 flag 覆盖；workspace/project 无法解析时拒绝。 |
| `/memory` | `status` / `recall <q>` / `get <id>` / `refresh`（按当前 scope 重 pin 并刷新） / `feedback <id> <useful\|useless\|expired\|corrected> [说明]` / `forget <id> [suppress\|archive]`（默认 `suppress`；`archive` 仅显式保留，不写抑制） / `purge <id 或文本> --confirm` / `migrate --confirm` / `export` / `import <file> [--confirm]` / `doctor` |
| `/memory backfill-captures [--confirm] [--limit N] [--id <jobId\|compactionId>]` | 操作员回填未捕获/仅有 checkpoint 的压缩：默认 **dry-run**，列出待回填项、是否可重试、输入来源与估算 tokens；追加 `--confirm` 才调用当前记忆模型重新抽取并追加 primary L1（旧 checkpoint 保留，以 `corrects`/`source.replacesDetailId` 关联）。不会由 dream/scheduler 自动触发。 |
| `/memory validate <capabilityId> <l3Id> <success\|failure> [--note <text>]` | 操作员在独立情境验证一条 L4：写入 operator 签名的 primary L1 + validation；证据与结构满足时 success 可激活候选/过期/有争议的 L4，failure 把 active L4 降为 contested。命令、bridge `capabilities.validate` 与 L4 详情面板均可用；**不是模型工具**，模型无法写 `validations`。 |
| `/memory pin <id>` / `/memory unpin <id>` | **记录级** pin（只对 active L2/L3/L4，L1 拒绝）：提升注入优先级并标记为受保护记录；`/memory unpin` 撤销。仅命令入口（无 bridge/UI/模型工具）；它不同于会话注入修订 pin。 |

## 插件页

侧栏 **插件 → dsh-structured-memory → 配置**，七页签记忆工作台（使用 DSH 主题变量，自动适配浅色/深色与窄屏；支持键盘 focus；带迁移向导与修订时间线）：

- **概览**：四层 KPI 卡片（总数 / active / 状态分布条，点击进入对应层）、注入配额可视化条（按层 shown/total 与字节占用、是否截断、会话 pin 状态、注入文本预览）；注入卡只有真实会话缓存快照才标「已 pin」，否则明确标「未 pin / 实时预览」（不把 latest 冒充 pinned）、自动梦境与当前状态卡（模式/模型/今日 cycle/待复核/最近压缩/doctor 按钮）、修订时间线（最近 8 代 revisions 与变更计数），以及 v2 迁移向导 / v2-dirty 告警。
- **L1 详细情报 / L2 关键信息 / L3 持续经验 / L4 泛化能力**：左侧卡片列表（状态/类型/权重/pin/标签/摘要，支持搜索、状态筛选、分页），右侧详情（按层展示原文/结构化字段、属性网格、L1 根证据链（primary/checkpoint、原话、来源、compaction 定位）、派生 children 可跳转）；支持用户反馈（有用/没用/已过期/已纠正）、遗忘（默认抑制重抽取）/仅归档（保留，不写抑制）、两步确认的隐私硬擦除。**L1 页提供「记住此条」输入框与按钮**：调用 bridge `remember` 直接写 primary L1（等价 `/remember`，不需要 token，`<private>` 自动移除），并刷新列表与概览。**L4 详情提供「操作员验证」入口**（选来源 L3、成功/失败、可选备注、二次确认；调用 bridge `capabilities.validate` 写 operator L1+validation）。
- **梦境与复核**：手动运行梦境（整轮或指定 integrate/distill/generalize/maintain）；**证据门槛卡**（用真实激活谓词计算：L1 primary/checkpoint、primary-rooted active L2 与来源族、满足证据的 active L3 数、插件派生情境数、operator 验证数，以及 distill/generalize 是否就绪与跳过原因；模型自填 context/validation 不计）；待复核提案列表（可处理/已过期分组）+ 结构化 diff 视图（每个 op 的字段、validator verdict 与原因码、真实 artifact 的模型与 usage、baseRevision、旧值→新值、原始 op JSON 折叠）；待审 op 标「可接受」/「不可接受（证据不足，不可激活）」或「已自动应用/已拒绝」，**只有可接受的待人工确认 op 可勾选**；全部接受 / 按待确认项勾选接受 / 拒绝（部分接受后自动刷新剩余项）；过期（stale）提案显示告警、禁止接受、可拒绝并关闭；存在可接受待复核时点「立即运行梦境」先二次确认；运行结果提示带每个被跳过阶段的原因；最近作业表（状态、错误摘要、查看、回滚）。
- **设置与数据**：按卡片分组——记忆模型（从模型目录选择 provider/model/档位，明确不提供默认模型；捕获模型可选覆盖）、自主模式与调度（balanced/conservative/autonomous 卡片、空闲门槛/冷却/日上限/批量/保留）、注入预算（总/预留/上限/底线）、捕获与校验阈值、v2 迁移状态与重新导入、导出/导入（预览→确认，trust 降级仅候选）、**回填未捕获的压缩**（先「预览待回填压缩」，再显式「确认回填（调用记忆模型）」；运行结果含捕获/追加 L1/失败/跳过/重复/剩余）、doctor/维护扫描（doctor 输出含持久化的 `capture` 健康：pending/failed/legacy pending）。改动统一「保存设置」，只提交 diff 字段。

> **为什么 L3 / L4 一直是 0？** 这是证据门槛而不是梦境没跑。激活只统计 **live active 下层中真正支撑目标的 primary 证据**：L3 至少需要 `minL2Sources`（默认 2）条 live active L2，且支撑证据来自 ≥2 个不同 primary 来源族（`session:<id>` / `artifact:...`）；checkpoint、已被替代/过期/未激活的下层、与陈述无实质词面重合或 untrusted 的证据都不计数。实质支撑要求：证据文本包含**完整**陈述，或共享 meaningful units 足够且陈述覆盖 >50%（证据自身覆盖不足时要求陈述覆盖 ≥75%）；只共享停用词/一个 CJK bigram、反向包含（短片段撑起长陈述）或否定极性翻转都不算。L4 自动 active 需所有 derived L3 均为 live active 且 primary-rooted，并来自 ≥2 个由插件**仅从 primary 证据的来源族**派生的情境（`scopeKey` 固定 `global`；模型填写的 `context` 与模型 scope 都不参与）；单情境 L4 只能经用户确认（`userAccept`，且结构合格）或 operator 签发的成功验证激活——模型填写的 `validations` 会被 patch schema 拒绝、永不计数。`generalize` 门、`validateStore` 与面板证据门槛诊断使用同一谓词。
>
> **checkpoint 永远不算独立证据**——迁移来的 v2 会话摘要/画像和压缩兜底摘要都只是 checkpoint，所以全 checkpoint 的库 `distill` 会跳过（`no-new-keys`），接受 checkpoint-only 候选（`userAccepted`）也不会解锁 L3。primary L1 只来自：成功压缩后的 `capture-extract`（对 shadowed 原始用户/工具消息做逐字连续原文、quote 覆盖与消息号核对，否则降为 checkpoint）或用户明确「记住」（`/remember`、页面按钮或显式句式 + 一次性 token；模型 `remember` 的 `content` 也必须是绑定消息的逐字原文，否则 `content-not-grounded`）。operator 验证现有 `/memory validate`、bridge `capabilities.validate` 与 L4 详情面板入口（仍不是模型工具）；`repairLegacyStore` 会在首次 commit/rollback 时修复 pre-B3-A 旧库的非法 active 证据。面板「梦境与复核 → 证据门槛」卡与概览提示会实时显示缺什么（L1 primary/checkpoint 数、primary-rooted active L2 与来源族数、满足证据的 active L3/派生情境数、operator 验证数），运行提示也会带跳过原因（如 `no-new-keys`）。

## 配置

在 profile 的 `cordis.patch.yml` 覆盖 `dsh-structured-memory` 的 config，或直接改插件页可写字段。完整默认值见 [`docs/v3/spec-freeze.md`](docs/v3/spec-freeze.md)。

| 项 | 默认 | 说明 |
|---|---|---|
| `v3Enabled` | 自动（自带 patch 为 `true`） | `true` 直接挂载 v3（未迁移时显示迁移向导）；`false` 固定 v2；未设置时仅当已有 v3 存储才用 v3，否则 v2 兼容 |
| `injectTotalBytes` | 12288 | 注入记忆块总预算（UTF-8 字节，不含系统提示/工具 schema/skill 正文） |
| `injectCapabilityBytes` / `injectExperienceBytes` / `injectKeyBytes` | 2048 / 2048 / 7168 | L4/L3/L2 上限（另有 1024/1024/2048 底线与空层出借） |
| `autoMode` | `balanced` | `conservative` / `balanced` / `autonomous` |
| `autoDream` | `true` | 空闲自动 dream 开关（仍需用户选模型）；存在含可接受待审项的未解决复核（含 stale）时自动 cycle 让位于人工复核（reason `pending-review`）；queued/崩溃恢复的作业不算 blocker，由下一次 tick 认领 |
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

**注入量口径**：12 KiB 是 UTF-8 字节硬上限；中文占满约 4,096 字 ≈ 2.9–3.1k tokens（插件 CJK-aware 估算：中日韩约 0.7 token/字，其他 4 字符/token）。不要把它当成供应商精确 token 数，也不要拿 DSH 的 `text.length/4` 粗估做中文预算决策。会话第一次组装时 pin 当前修订，注入块在会话进行中不随后台梦境等普通提交变化；`/memory refresh`（按当前 scope 重新 pin）或下一会话才换。`getSnapshot(sessionId)` 只返回该会话自己的缓存，不会回退到 latest 或其他会话；冷启动尚无缓存时本次返回 `''` 并触发异步刷新，下一次组装返回缓存文本。首次组装按当前 cwd/workspace/project 计算作用域；cwd 迟到或同一会话切换 workspace 时，在该 pin 修订下重算 scoped 快照（旧 scope 文本不再返回，下一次组装用新快照）。隐私写入（forget/purge/带隐私保护的 rollback）是唯一例外：`privacy_epoch` 变化会使所有会话 pin/快照失效并强制按当前修订重建。**记录级 `/memory pin` 与会话修订 pin 相互独立**：前者只提升该记录注入排序并标记受保护，不改变 pin 的修订号。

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
- **捕获记账与重试**：`captureCompaction` 在 generation 提交同一事务内以 `(sessionId, compactionId)` 原子 claim；并发/重复捕获只有一次提交获胜（其余返回 `duplicate`，不产生新修订或第二条 L1）。无候选、全部被抑制、摘要被抑制/清空等**没有写出 L1 detail** 的结果不消耗 ledger，保留带 scrub `retryInputs` 的可重试 job（`capture_pending`/`retry_pending`；旧 `detailId:null` 行同样可重试）；模型/预算失败通常回退写 checkpoint detail（此时 ledger 正常记账）。`/memory backfill-captures`（或面板/bridge `captures.backfill`）默认 dry-run，`--confirm` 才改用记忆模型重抽取，成功以追加 primary L1 + `corrects`/`source.replacesDetailId` 关联旧 checkpoint。**重试没有 job 级租约**：并发重试可能重复调用模型（多花 token），但 ledger CAS 仍保证只有一次提交写成功。
- **捕获健康**：`runtime.health.capture` / `doctor.capture`（`runtime.captureHealth()`）从协调面与当前 store 持久化汇总：`counts`（total/captured/pending/capturePending/retryPending/failed/legacyPending）、`pendingJobs`/`failedJobs`/`legacyPendingJobs`、`checkpointOnly`、`nullDetailLedger`、`lastError*`；`ok` 仅表示无 failed job，pending 仍需回填/等待。重启后仍可见。
- 遗忘默认是**抑制重抽取**：`/memory forget`、`forget_memory`、面板与 bridge 默认 `suppress` = tombstone + 持久 suppression；目标、其根 L1 证据与派生子孙从默认检索/`get_memory`/注入中隐藏，后续捕获与梦境不能重新抽取（`status:'all'` 也不绕过）。显式 `archive` 仅保留（tombstone + archived，不写 suppression，默认仍隐藏、可被重新抽取）；共享根不误伤健康 sibling。
- 隐私硬擦除（`/memory purge <id 或文本> --confirm`）覆盖四层、索引、dream 草稿（含截断前缀与仅 hash 的残留）、captures、备份、含该文本的旧代、quarantine、协调面以及 v2 遗留副本/备份中的对应正文；有残留时如实报告、不返回成功。硬擦除不删除 DSH 自己的会话日志，需要时请用 DSH 的会话删除功能。
- 令牌账本不落用户消息原文或命中的短语，只存从**剥离 `<private>` 后的公开文本**派生的 hash、seq/turn 与公开分类；旧库遗留的 `tokens.messageText` 在打开时清理（必要时标记重试）。forget/purge 以及带隐私保护的 rollback 会在提交事务内原子写入 `privacy_epoch`（rollback 合并当前 suppression/tombstone，不复活被遗忘内容），使本进程与其他进程的会话 pin/注入缓存失效；普通提交不会改变 epoch 或破坏 pin。
- **旧库证据修复**：pre-B3-A 写入的 active L2–L4 若不再满足当前证据门槛，会在首次 commit 或 rollback 时经 `repairLegacyStore` 自动降级为 `candidate`（`candidateReason:'legacy-evidence-repair'`，清除旧 `userAccepted` 标记）、移除无效/model legacy `validations`、重算 support/confidence；只有整库修复后校验通过才采用，报告写入 manifest `legacyRepair`。不自动晋升，也不修 schema/悬空引用/冲突/隐私等非证据损坏；只读打开不改库。

## 测试与文档

- `npm test`：**506/506** 通过（112 条 v2 兼容 + 394 条 v3；假时钟 + 假 LLM/假宿主，Node ≥ 22.15）。`npm run audit:wiring`：**0 violations**（注册命令 / bridge actions / client post 全部接线）。隔离真实 DSH rc.1/rc.2 smoke 已通过（临时 HOME/profile，无模型费用）；真实桌面/Web 视觉 live smoke 与真实模型 eval 尚未执行；**v3.0.0 未发布**。
- 计划与架构：[四层记忆与自动梦境 v3 开发计划](docs/plans/2026-12-14-four-layer-memory-v3.md)、[规格冻结表](docs/v3/spec-freeze.md)、[ADR-001 修订代与 CAS](docs/v3/ADR-001-revisions-and-cas.md)、[ADR-002 会话 pin 与预算](docs/v3/ADR-002-session-pin-and-injection.md)、[ADR-003 自动梦境与自主模式](docs/v3/ADR-003-autonomy-and-dream-timing.md)、[M0 运行时核对](docs/v3/M0-runtime-verification.md)、[迁移与回退指南](docs/v3/MIGRATION.md)、[评测方案](docs/v3/EVALUATION.md)、[面板重设计说明](docs/v3/UI.md)。

## 许可

MIT。版权行见 `LICENSE`。
