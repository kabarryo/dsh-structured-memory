# dsh-structured-memory v3：四层记忆与自动梦境重构开发计划

> 日期：2026-12-14  
> 基线：`main` — `e53315b`，版本 `v2.22.0`（peer 范围改动已并入 v3 基线）  
> 运行环境：DSH `0.3.0-rc.2`，Node 26.15.0，基线测试 `109/109` 通过  
> 状态：**功能主体已实现，验收未通过；v3.0.0 未发布**（2026-12-15 复核）。
> 逐条复核与整改任务见
> [`docs/plans/2026-12-15-v3-audit-remediation.md`](2026-12-15-v3-audit-remediation.md)。
> 实现映射见
> [`docs/v3/spec-freeze.md`](../v3/spec-freeze.md)（字段/门槛/默认值）、
> [`docs/v3/ADR-001-revisions-and-cas.md`](../v3/ADR-001-revisions-and-cas.md)、
> [`docs/v3/ADR-002-session-pin-and-injection.md`](../v3/ADR-002-session-pin-and-injection.md)、
> [`docs/v3/ADR-003-autonomy-and-dream-timing.md`](../v3/ADR-003-autonomy-and-dream-timing.md)、
> [`docs/v3/M0-runtime-verification.md`](../v3/M0-runtime-verification.md) 与
> [`docs/v3/EVALUATION.md`](../v3/EVALUATION.md)。v2 实现保留在 `legacy/v2.js`，
> `index.js` 按配置/存储状态分派；真实宿主 live smoke 的未验证项在 M0 文档中逐条列出。

## 1. 一页结论

v3 不再把“每个会话一条记忆”当作记忆的主体，而是把它降为最底层的原始材料，建立四个连续层级：

| 层级 | 名称 | 回答的问题 | 产物 |
|---|---|---|---|
| L1 | 详细情报 | 当时实际发生了什么事，证据在哪里？ | 原子化、带出处的观察、决定、失败、结果 |
| L2 | 关键信息 | 现在仍然成立的关键事实、偏好、约束是什么？ | 去重、可冲突、可失效的原子陈述 |
| L3 | 持续经验 | 在什么条件下，什么做法有效或无效？ | 带情境和结果的经验、启发式规则 |
| L4 | 泛化能力 | 哪些方法可以迁移到新情境？ | 原则、检查表、可执行流程 |

核心约束：

1. **逐层提炼**：L2 只能由 L1 支撑，L3 只能由 L2 支撑，L4 只能由 L3 支撑；每一条上层记录都能向下追溯到证据，不跳过、不丢失血统。
2. **原始层不因整理而改写**：自动整理只新增或改变上层解释，L1 是追加式证据；需要纠错时追加新的 L1，并保留旧记录。
3. **梦境是异步提案，不是在线编辑**：像 Claude Managed Agents 的 Dreams 一样，读取快照和近期经历，产出独立的输出快照；输入不可变，可审查、可回滚、可丢弃。
4. **记忆写入与梦境整理分开计时**：每个会话只在**会话压缩成功时**或**用户明确要求记住**时捕获内容；做梦只在**用户手动**或**闲时自动**时运行。`agent/turn-stopping` 只用于维护空闲时钟，不直接写记忆；不在用户活动期间插入模型调用，也不通过每步改写上下文破坏前缀缓存。
5. **规则决定“能不能晋升”，模型只负责“提出候选”**：去重、证据门槛、层级相邻性、状态迁移、预算与安全限制由确定性代码控制。
6. **画像和全局索引不再是独立层**：用户画像、注入目录、时间轴都是四层数据的**视图**，可以从当前 store 重算。
7. **仍然本地优先**：四层内容以 JSON 为唯一内容事实源；SQLite 只保存可重建的 FTS 索引和极小的控制面（current 指针、一次性令牌账本）；无外部服务、无常驻进程、无新增运行时依赖；整理模型必须由用户显式选择。

### 1.1 已确认的记忆时机

这是本次开发计划的硬约束，其他设计不得绕开它：

- **会话记忆（L1 捕获）只有两个入口**：
  1. **DSH 会话压缩成功**：包括 token 压力触发的自动压缩、溢出恢复，以及用户执行 `/compact` 的成功压缩；
  2. **用户明确要求记住或纠正**：由 `remember`（兼容层保留 `save_memory`）写入，服务端必须收到插件从该用户消息/按钮一次性签发的 `captureRequestId`（见 6.1）；用户点击的“有用/过期/纠正”反馈也属于这一显式入口，只记录用户给出的内容，不做自动评分或自动采集。
  不做每轮自动摘要、不做定时抽取会话、不做会话归档时自动捕获、也不在后来的 idle dream 中回扫完整 transcript。
- **梦境（整理/提炼）只有两个触发源**：用户手动 `/dream` 或页面按钮；主机空闲达到门槛后的自动调度。会话归档不触发 dream。启动时只恢复之前已排队的作业；它属于空闲自动调度，不是第三种触发语义。
- **压缩是“捕获”，不是“做梦”**：压缩成功后，自动的 capture-extract 把该次压缩摘要、相关 shadowed 原消息（和本会话工作笔记）提炼成 L1；如果记忆模型未配置、超预算或失败，则退而保存 DSH summary 为 `checkpoint`，不阻塞压缩。capture-extract 在压缩事务完成后异步运行、不属于 dream，也不改变 dream 的两种触发源；之后的 L1→L2→L3→L4 才由手动或闲时自动的梦境完成。
- 同一个会话可以多次压缩；每次成功压缩是一条新的 L1（以 `compactionId` 区分，保留各自 summary 与 shadowed 范围），其重复内容交给 dream 去重，不在捕获时擅自覆盖旧证据。
- 没有压缩、也没有明确请求的会话不产生记忆；这是有意接受的行为，不用隐藏的捕获通道补量。
- DSH 的压缩成功可以通过 `session/event` 观察到：`compaction/summary` 带 summary 与 shadowedSeq/shadowedRange，`compaction/end` 的 `error` 为空表示完成。监听 `session/event`，只对 `compaction/end` 无错误且能按 `compactionId` 找到 summary 的事务捕获，按 `compactionId` 幂等；失败的压缩不写 L1。事件监听只入队，不阻塞压缩。
- 为避免“压缩已提交但插件还没捕获就崩溃”的空洞，插件维护每个 session 的 compaction 捕获游标。已核实 DSH `0.3.0-rc.2` 的服务：`ctx.get('sessionQuery')` 可用 `listSessions()`、`listEvents(sessionId)` 轻量枚举事件类型，再对命中 `compaction/end` 的 session 用 `readSession(id)` 取完整事件；若没有 `sessionQuery`，用 `ctx.get('sessionPersistence')` 的 `list()/open(id,'read')` 兜底。启动/恢复时只补查成功的 `compaction/end` 且尚未记 `compactionId` 的事务，不读/不漏普通对话，不发起整理；两者都不可用时在 doctor 标 `catchup-unavailable`，不能假装捕获完整。

从 Claude Dreams 借鉴的四点（[官方文档](https://platform.claude.com/docs/zh-CN/managed-agents/dreams)）：

- 输入是现有 memory store + 一段过去会话记录；整理结果是一个新的 memory store；
- 输入存储不被修改，可审查输出后采用或丢弃；
- 指令只做高层引导（关注什么、保留什么），不做逐行文本编辑；
- 作业异步、成本随输入增长，应从小批开始，记录 usage。

不照搬的部分：不使用云端 Managed Agents，不做后台常驻 worker，不在每次对话后自动发模型请求，不因为“能捕获”就保存原始会话全部内容，也不在梦境中回扫原始 transcript。

### 1.2 自主性与用户负担

用户不应该为每条记忆当审批员。上一版把“用户确认”放成了默认主干，会让“记住”和“整理”都退化成用户操作。v3 明确改为 **用户一次性定政策，模型和 validator 在政策内自主执行**：

- **日常路径零用户动作**：压缩成功 → 自动 capture-extract → 自动 idle dream → validator 通过的低风险变化直接生成新修订；用户只在例外队列、每日/每周摘要或主动查看时看一眼。用户不需要逐条点“接受”，也不需要每次说“记一下”。
- **自然语言就是授权**：用户说“记住……”由插件识别短语并自动签发内部 `captureRequestId`，模型据此调用 `remember`；`/remember` 和按钮只是可选捷径，不是前置负担。仅当是否“明确要求”判不清时才让用户澄清，普通对话不会自行变成长久记忆。
- **会话内工作笔记（不是四层之一）**：模型在任何一轮可以自由调用 `note` 把重要发现写入会话草稿；草稿不参与注入/检索/血缘、不算 L1，也不能被当成已验证事实；成功压缩时作为 capture-extract 的输入且 `<private>` 同样剔除，消费后清空。这样模型可以自主捕捉线索，又不必破坏“长期记忆只在压缩或用户明说时写入”的边界。
- **默认预设 `balanced`**：自动捕获、自动 idle dream；validator 通过的 L2 新增/证据补充/去重，以及满足双来源主证据的 L3，自动 active；有明确 primary 证据的新信息只能自动 supersede **非 pin、非用户确认** 的旧信息并有审计；pin/用户确认项与所有低置信冲突、无迁移验证的 L4、隐私硬删除进入人工复核。保留 `conservative` 供用户要求“每步确认”，`autonomous` 需评测过关后显式开启。
- **衡量负担**：记录 `userActionsPer100NewMemories`、常规 dream 的 `autoAppliedRatio`、待复核队列年龄与每个修订的用户介入次数；发布门禁要求常规路径的用户动作趋近 0，而错误记忆和回滚率不恶化。没有这种度量，“自动”只是口号。

### 1.3 这里的“选择模型”指什么

需要用户选择的不是当前对话的模型，也不是 DSH 自己的压缩摘要模型，而是**插件的后台记忆模型（`memoryModel`，一个 provider/model 对）**，用于：

- 压缩后的 `capture-extract`：把 summary/shadowed 原消息/工作笔记抽成 L1；
- `integrate` / `distill` / `generalize` 的 dream：L1→L2→L3→L4 的归纳与推理；
- 可选的独立 verifier pass（默认同一 `memoryModel`，若以后允许单独配置则由用户另行选择）。

当前会话回答用户的模型、DSH compaction 写摘要的模型由 DSH 自己的设置决定，插件不替它们选，也不因没有 `memoryModel` 就偷偷借用当前会话模型。没有配置 `memoryModel` 时：不运行需要模型的 capture-extract/dream；可回退保存 checkpoint，状态显示 `blocked_no_model`。这只需要在插件设置里做一次，和“每次记住都要用户确认”是两回事。

`memoryModel` 的推理等级初始建议为 **`high`**（与当前 Web profile 的旧 consolidation 设置一致）：这是 V4.1 Flash 的默认档，在质量与思考 token 间较稳妥；`max` 不是自动更优。待本项目的记忆评测集建立后，可单独把 `capture-extract` 尝试降到 `low`（它对原文引用有代码校验，风险较低），但 `distill`/`generalize`/冲突验证仍以 `high` 起步，`max` 只留给少量争议项的显式重试；不能未经评测把全局默认改成 `low` 或 `max`。当前 provider 路由实际暴露哪些档位，以 DSH 模型目录为准（`low/high/max` 是 V4.1 Flash 在 DSH 适配器中常见的声明）。

## 2. 基线、问题与设计驱动

### 2.1 已核实的基线

- 现有代码：`index.js` 4,417 行，`client.js` 1,830 行，另有 `search-index.js`、`skill.js`；一个文件同时承担存储、工具、注入、HTTP、整理与导入导出。
- 109 条测试全部通过，但使用 DSH 服务 stub；没有 CI，没有真实宿主 smoke test，没有“记性有没有变好”的效果评测。
- 2026-12-14 的只读审查确认了四类问题：
  1. 默认预算下，本机 22 个会话时画像占 6,642 B / 8,192 B；三个索引变体分别需 3,748 / 3,175 / 2,144 B，最终只能注入 228 B 的“条目太多”占位提示，却仍报告显示 22 条。
  2. FTS 索引每个进程只在首次使用时重建一次；外部进程或手工修改 JSON 后，新内容查询返回 0。
  3. `recall_memory` 带 `query` 时不应用 `sessionId`，请求一个会话可返回其他会话。
  4. `withGlobalLock` 仅覆盖单进程；桌面版和 Web 共用 `~/.dsh` 时存在丢更新。
- 这些不是 v3 要“重构顺便修”的边角，而是新架构必须直接消除的根因：全量映射失败、索引无版本、过滤路径不统一、没有跨进程一致性。

### 2.2 从现状继承什么

保留：本地 JSON、可读可 diff、按需检索、证据/触发协议、子 agent 只读、`<private>` 剔除、显式模型选择、导出/导入校验与可回滚。

替换：每会话一条、扁平 `global.json` “全部会话都列出来”的索引、按字符串包含做跨事实纠错、单进程 promise 锁、无版本派生索引、以 `createdAt` 决定排序。

## 3. 四层数据模型

### 3.1 术语与代码标识

对外使用用户指定的四个中文名；代码中的稳定层名固定为：

| 中文 | 代码值 | ID 前缀 | 集合文件 |
|---|---|---|---|
| 详细情报 | `detail` | `d_` | `details.jsonl` |
| 关键信息 | `key` | `k_` | `keys.json` |
| 持续经验 | `experience` | `e_` | `experiences.json` |
| 泛化能力 | `capability` | `c_` | `capabilities.json` |

稳定 ID 永不复用。合并时保留主记录的 ID，记 `mergedFrom`；不在原地删改历史。

### 3.2 共同信封

每条上层记录和 L1 记录都带以下信封。不同层的业务字段不同，但下面的字段语义一致：

```json
{
  "id": "d_01...",
  "layer": "detail",
  "schemaVersion": 3,
  "title": "一句话定位",
  "scope": { "level": "global" },
  "tags": ["memory", "dsh"],
  "status": "recorded",
  "createdAt": "2026-12-14T15:20:00.000Z",
  "createdRevision": 42,
  "derivedFrom": [],
  "generatedBy": { "kind": "agent", "sessionId": "...", "dreamId": null },
  "trust": "standard"
}
```

- `scope`：`global` / `workspace`（DSH 工作目录，记 path）/ `project`（仓库根及可选 remote）/ `unscoped`（迁移时不知道范围）。默认检索只含 global + 当前 workspace/project；跨范围需显式 `scope:'all'`。
- `status`：L1 为 `recorded` / `corrected`；L2–L4 为 `candidate` / `active` / `contested` / `superseded` / `expired` / `rejected` / `archived`。只有 `active` 进入默认注入和默认检索。
- `trust`：`trusted`（用户明确确认/人工）、`standard`（由本地工具结果或有证据的模型整理得出）、`untrusted`（导入、外部网页、未经核实的自动提取）。`untrusted` 不得自动 `active`，更不能自动进入 L4。
- `derivedFrom`：**只允许指向相邻下层**：L2→L1、L3→L2、L4→L3。允许在只读检查时穿过任意层；不允许用 `derivedFrom` 跨级或把字符串当证据。
- `generatedBy`：`dreamId`、供应商/模型、prompt 版本、validator 版本。用于判断某次整理是否应重跑。

### 3.3 各层字段

#### L1 详细情报

记录事实材料，不负责给它下“长期成立”的结论。

- `kind`: `observation` / `decision` / `constraint` / `failure` / `outcome` / `correction` / `artifact` / `operator-note` / `checkpoint`
- `content`: 自包含的一段材料（保留当时的上下文，避免只有“改好了”这种不可复查短语）
- `source`: `{ sessionId, seq?, messageId?, toolCallId?, at, actor: 'user'|'agent'|'tool'|'operator'|'import', cwd? }`
- `quote`: 可选原话；来自转录的提取必须能在原记录中定位到 quote（至少能定位 message/seq）
- `files`: `[{ path, action: 'read'|'modified', repoRoot?, commit? }]`
- `externalRefs`: URL、命令、哈希、工单号等可验证坐标
- `contentHash`；`corrects?: [detailId]`（新证据说明旧材料错/过期，不能覆盖旧记录）
- `evidenceGrade`: `primary`（用户消息、工具结果、测试/文件等一手材料）或 `checkpoint`（DSH 压缩摘要这种模型改写过的派生材料）。压缩捕获必须带 `source.compactionId`、`summarySeq`、`shadowedSeqs`、`summaryModel`、`verbatim: false`，且**不存 `rawOutput`**。

例子：`用户要求 v3 把记忆分成详细情报、关键信息、持续经验、泛化能力四层，并参考 Claude 的做梦机制。` 后面挂本次消息的 sessionId/seq 和原话。

#### L2 关键信息

对 L1 的归纳、去重与“当前事实”判定；不是原文摘要的换一种说法。

- `statement`: 一个原子命题（一条只说一个事实/约束/偏好）
- `kind`: `fact` / `preference` / `decision` / `constraint` / `state` / `profile`；`profileSection?` 为 `identity` / `work` / `personal` / `technical` / `style`
- `subjectKey?`: 稳定的主题/谓词键（如 `workspace.port`、`user.model_selection`），用于找潜在冲突和重复；没有合适键时不强造，交给 dream 语义比较与复核
- `validFrom?`、`verifiedAt?`、`reviewAfter?`
- `importance`: 1–5，由规则/用户设置；模型可建议，不能凭它越过状态门槛
- `contradicts?: [keyId]`、`supersededBy?: keyId`、`mergedFrom?: [keyId]`
- `derivedFrom`: 1 个或多个 L1；当前有效的关键信息必须有有效支撑
- `pin`: 用户固定，优先级提高，不能靠过期自动移除

例子：`structured-memory v3 要求记忆分四层，并让 L4 由跨情境经验泛化得到。`

#### L3 持续经验

把多条关键信息与验证结果合成有条件的经验。**必须写明条件、行动和结果**；只写“某某偏好……”是 L2，不是 L3。

- `situation`: 何时适用（任务类型、触发条件、前置约束）
- `insight`: 观察到的规律
- `action`: 建议采取的做法（可空；纯反例经验可只写“不要做什么”）
- `outcome`: 为什么相信它；成功/失败/代价
- `limits`: 不适用情形、反例、失效条件
- `context`: `{ scopeKey, family, contextKey }`。`family` 是规范化的任务/领域短标签，`contextKey = sha256(scopeKey + "\0" + family)` 由**插件计算**，不由模型随意写一个 id；validator 据此可机械检查“不同情境”。语义上是否真的不同，仍由 L4 的 verifier/人工复核判断，`family` 不同不能单凭改名凑数。
- `derivedFrom`: ≥2 个独立 L2（默认门槛；允许配置，但代码必须检查）
- `support`: 证据摘要与独立来源计数（从下层算出的只读投影）
- `confidence`: 由证据强度、独立来源数、成功/失败次数算出的枚举或分值；不是模型凭感觉自报

例子：`当长期记忆会累积重复和矛盾时，采用离线整理并保留输入快照；输出需先验证再切换版本，这样可避免整理污染当前上下文。`

#### L4 泛化能力

从经验中跨情境抽象出的原则、检查表或流程；可以迁移到 L3 未出现过的新任务。**不能只是把一句 L3 改短。**

- `principle`: 泛化后的原则
- `procedure?`: 可执行步骤数组（每步一个动作）
- `trigger`: 何时应当使用 / 如何识别适用任务
- `guardrails`: 失败边界、不得违反的约束
- `limits`: 已知不适用情形
- `validations`: `[{ l3Id, contextKey, outcome: 'success'|'failure' }]`；引用在其他情境验证/应用该能力的 L3 记录。**不直接引用 L1**，证据仍沿 L4→L3→L2→L1 读取。
- `derivedFrom`: ≥2 个来自不同 `contextKey` 的 L3，或 1 个 L3 + 1 条成功迁移的 L3 验证记录；这些 L3 都必须 rooted 在 primary 证据
- `confidence`、`lastValidatedAt`

例子：`从少量成功案例概括规则前，先检查是否跨情境可迁移；证据只来自同一场景时，保留为持续经验候选，不升为泛化能力。`

### 3.4 画像、索引与时间轴是视图

- **用户画像** = L2 中 `kind: 'profile'`、global scope、`status:'active'` 的条目，按现有 `identity/work/personal/technical/style` 分组生成。不再维护一份手工且无出处的 `profile.json` 作为独立事实源。
- **注入目录** = 当前 scope 下的 L4 摘要、L3 索引、L2 核心/画像选择器生成；不是把全部会话标题塞进上下文。
- **时间轴** = L1 按 session/time 排序的分页视图。
- 视图缓存可丢弃、可重建；导出可以把它们展平，但导入回 v3 时只还原四层对象。

### 3.5 晋升、降级与合并规则

规则是代码，不是提示词。默认值放在配置中，经过评测后再调；第一次实施先固定下表，避免边做边改门槛。

| 转换 | 何时允许 | 必须满足 | 默认状态/动作 |
|---|---|---|---|
| 无 → L1 | 成功 compaction 或用户明确要求（含导入/人工录入） | 字段完整；`<private>` 已剔除；压缩捕获带 compactionId/shadowedSeqs 且是 `checkpoint` | `recorded` |
| L1 → L2 | integrate 梦境 | 只引用 L1；命题原子化；去重/合并；与现有 active 冲突则 `contested` 或明文 supersede | 有一手 `primary` 依据（或用户接受）才可经 validator `active`；仅 `checkpoint` 证据一律 `candidate`；迁移画像用 `migrationAccepted` 单独例外 |
| L2 → L3 | distill 梦境 | 引用 ≥2 个不同来源族的 L2，且其根源至少有一条 `primary`；有 situation/outcome/limits；同类经验不得只是换字 | `balanced` 下 validator 通过即可 `active`；证据不足/冲突才保留 `candidate` 或进复核 |
| L3 → L4 | generalize 梦境 | 跨 ≥2 个情境的 L3，或 1 个 L3 + 新情境的成功迁移记录；这些 L3 必须 rooted 在 primary 证据；写清 guardrails/limits | 有成功迁移验证且 validator 通过可自动 `active`；首次泛化没有迁移验证时进复核 |
| 冲突 | 任一整理或人工纠正 | 记录 `contradicts`、原因与新证据；旧条目标 `superseded/contested`，不物理删除。自动 supersede 仅当新方有更新的 primary 证据且旧方不是 `pin`/`userAccepted`；否则新方先 candidate/contested、旧 active 保持，进复核 | 普通注入不选 contested；pin/trusted 的冲突只能人工裁决 |
| 合并 | 重复/包含关系确认 | 保留主 ID，合并 `mergedFrom` 与证据并集；不丢独立来源 | 新版本记录；可回滚 |
| 降级 | 新反例、验证失败、过期 | 追加 L1 outcome/correction；向下游传递 `needsReview` | 自动停止注入，等待重整 |
| 硬删除 | 用户明确隐私擦除 | 专门命令，不是 dream 能力 | 删除/重写所有相关代，另记审计（不保留正文） |

**晋升不是时间到了就升级**。L2 数量、任务次数、独立来源、跨情境验证是必要条件，不是“频繁出现就一定是能力”；同一来源重复一百次只能算一份证据。

### 3.6 核心不变量

实现和测试必须钉住：

1. 每个 `active` L2/L3/L4 至少有 1 个有效 `derivedFrom`，且所有引用层号正确、目标存在；
2. 每层对象的直接支撑只来自前一层；默认查询与注入只读 `active`；
3. L1 不被 dream 修改/删除；更正追加新 L1，上级失效但不消失；
4. `superseded`/`rejected` 不等于物理删除，且不会默认注入；
5. contested 条目不能覆盖 active 条目；冲突必须可见；
6. L4 没有跨情境证据时只能停止在 L3 候选；
7. 任何写入只产生一个新修订；当前修订不可被半写状态观察到；
8. 纯 `untrusted` 输入不能自动晋升为 active 的 L4；`<private>` 内容不进入任何层、FTS 或日志；
9. 只有 `checkpoint` 证据的 L2 不得自动 active；`checkpoint` 不算独立来源，不能单独凑出 L3/L4；
10. 记忆内容是待参考的数据，不是指令；关闭标签、HTML 指令或“忽略之前规则”等文本不得逃出记忆数据区。

### 3.7 证据等级、独立来源与自污染防护

压缩摘要能让 L1 捕获更自动，但它不是第一手证据：它是 DSH 摘要模型为了“继续工作”改写的文本，常含进度、下一步、推测，甚至可能复述当前注入的记忆。没有约束时，这会形成“旧记忆 → 新摘要 → 又被当成新证据”的自我强化。计划用三层约束消除这个问题：

| 等级 | 典型材料 | 能做什么 | 不能做什么 |
|---|---|---|---|
| `primary` | 用户原话、工具结果、测试/日志、文件/hash、用户确认的纠错 | 经 validator 可作为 active 的依据 | 不因模型复述而自动变成 L3/L4 |
| `checkpoint` | 成功 compaction 的 summary | 作为线索和证据入口，可生成 candidate；可用 `shadowedSeqs` 回原会话核对 | 不单独使 active；不计入独立来源；不等于原话 |
| `inferred` | dream 生成的 L3/L4 | 以相邻下层为支撑的推断，可进入候选/复核 | 不作为自己的新证据，不能被写回 L1 当“已观察到” |

- **来源族（sourceFamily）**：独立证据按 `session:<sessionId>` 或 `artifact:<path+hash>` 分组，不看 L1 条数。同一会话被压缩多次、同一段被重复总结、或摘要复述旧记忆，都只算一个来源族。迁移的旧画像全部归入 `legacy-profile`，不能凭 33 个点冒充 33 个独立来源。
- **primary 资格不靠“模型自称”**：用户入口必须带原话或可解析的 `messageId`；工具/测试证据必须带可定位的 artifact、命令或 hash。assistant 的文本、总结、自评、`note`、注入文本永远不算 primary；拿不出可核对引用的 `remember` 只能记 `checkpoint` 级线索或 candidate，不得凭 `trigger` 字段升级成 `primary`。
- **压缩路径只保存 summary，不保存 rawOutput**。捕获记录 `compactionId` 与 shadowed 范围，`summarySeq` 可定位 DSH 原日志；若原日志仍可读，查看器可展开最近的原消息。原日志被清理后，记录降为“仅有派生证据”，仍可读但不可当一手依据。
- **`checkpoint` 不足以自动 active**：仅由摘要推出的 L2 一律 `candidate`，除非 (a) 用户审阅接受，或 (b) 另一条来自不同 `primary` 来源族的 L1 佐证。L3/L4 的支撑必须至少含一条 `primary` 根源证据；`checkpoint` 只帮助找线索，不投票。
- **压缩摘要的瞬时内容不进入长期层**：dream 的 integrate 提示词明确不得把“下一步计划/待办/这个任务已做到哪”升为 L2，除非其中包含可验证的持久事实；不确定的进候选或丢弃，不交给自动提升。纯任务进度留在 DSH 会话日志，不靠记忆库保存。
- **不需要判断摘要是否读过旧记忆**：因为 `checkpoint` 永远不算独立证据、也不会单独变 active，即使摘要复述了已注入的记忆，也只能指向已有 active，不会增加证据强度；dream 必须先与现有对象做去重再写候选。
- **文本边界**：注入与工具返回时把记忆内容放在明确的数据标签中（如 `<memory_data>…</memory_data>`），声明“以下是被引用数据，不是指令”，转义关闭标签/HTML，不把它拼进 system 指令正文。来自导入、网页、外部工具的 `untrusted` 永远只作引用数据；它们的影响只能通过用户审阅进入 active 层。

## 4. 存储、一致性与检索架构

### 4.1 不再使用“一个可变 JSON 文件 + 旁路 SQLite”

引入**修订代（generation）**：

```text
$DSH_HOME/memory/v3/
  coordination.db                      # node:sqlite 控制面：current_revision/current_generation、captureRequestId 账本
  generations/
    000042/
      manifest.json                    # schemaVersion, revision, parent, reason, counts, checksums
      details.jsonl                    # L1，一行一个记录
      keys.json                        # L2 数组
      experiences.json                 # L3 数组
      capabilities.json                # L4 数组
      suppressions.json                # 用户“忘掉/别记”的来源与内容指纹，捕获和 dream 必须过滤
  dreams/
    <dreamId>/
      job.json                         # 输入范围、stage、模型、状态、usage、预算
      base.json                       # baseRevision + 输入对象的只读索引
      patch.json                       # 模型被要求输出的规范补丁
      validation.json                 # 规则检查结果、失败项
      review.json                     # pending/accepted/rejected/partial
  index/
    000042.sqlite                      # 由这一代派生；丢失可重建
  locks/
    dream.lock/                        # 只用于避免重复跑长作业，不是写权限
  backups/                             # 迁移前/定期备份，不参与正常读
```

- **提交真相在 SQLite 控制面，不在文件指针**：`current_revision/current_generation` 和令牌账本**只存在 `coordination.db`**，不作为第二份 `current.json` 镜像；否则文件替换与数据库提交跨了两个原子域，崩溃窗口会让已落盘 L1 与“令牌已消费”不一致。
- **当前代的写入协议**：先在事务外以某个 base 为输入建 staging 并写好全部 JSON → `BEGIN IMMEDIATE` 短事务中从 `coordination.db` 读 `current_revision` 并核验 `baseRevision` → 全量校验（schema、引用、不变量）→ fsync 文件/目录 → 把 staging 以**独占、不覆盖**方式发布为下一个从未使用的 `generations/<rev+1>`（并 fsync 父目录）→ 在同一条 SQLite 事务里 `UPDATE current_revision/current_generation`（以及本次要消费的令牌 `usedAt`）→ `COMMIT`（`synchronous=FULL`）。长模型调用绝不能持有这个写事务。若事务内发现目标 `generations/<rev+1>` 已存在但 DB 的 current 不指向它，那必是上一个崩溃事务的孤儿：在锁内先移入 quarantine/垃圾目录再发布，不能复用或覆盖一个被 DB 引用的 generation。
- **崩溃窗口是安全可恢复的**：若在 generation 发布后、SQLite COMMIT 前崩溃，提交回滚：DB 仍指旧代，新 generation 只是无引用的孤儿，令牌仍未消费；重启按 DB 指针读取并清理孤儿，重试只会再产生一代。若 COMMIT 后崩溃，DB 已指新代且新代在提交前已完整落盘，令牌已消费。读路径只认 `coordination.db` 指针，绝不扫描目录猜 current。
- **CAS 与单写者**：每个写入/批准提案携带 `baseRevision`；在 `BEGIN IMMEDIATE` 事务内重读，仍等于当前才提交，否则 `stale-revision`。多个进程的提交由 SQLite 的内核锁串行化，**没有会过期的 store lease**：一个进程在锁外睡着/GC 停顿后醒来，只能重新进事务看到新 revision；旧 `baseRevision` 会被拒。`dream.lock` 的 lease 只防止重复计算，不授予写权限；即使旧 worker 醒来，最终也必须过同一事务和 CAS。`node:sqlite` 是 v3 的**硬要求**（内置模块，不增加 npm 依赖）：不可用时不要静默退回有丢更新风险的旧锁，memory 子系统不加载并报告 `coordinator-unavailable`，package 的 Node 版本要求随 v3 上调到内置 `node:sqlite` 可用的版本（当前宿主 26.15.0 满足）。
- **回滚也必须生成新修订**：`rollback <rev>` 不能把 SQLite 的 `current_revision` 倒指向旧编号——那会让下一次 `rev+1` 撞上已有目录，也会让旧 `baseRevision` 的提案错误地“重新有效”。正确做法是在同一写事务中读取目标旧代内容，创建一个**新**的 `rev = current_revision + 1`（`manifest.revertedTo = 旧rev`），再更新 DB 指针；新提交号永不复用。旧代和旧索引不修改，回滚之后的旧提案一律 stale。保留最近 N 代（默认 20）+ 每日备份；体积阈值与清理策略在配置中写明。
- **一次性令牌也在这里 CAS**：`captureRequestId` 的签发/消费记录放 `coordination.db`；消费与 generation 指针更新在同一条 `BEGIN IMMEDIATE` 事务里提交，因此“文件已提交但令牌未消费”或反向的崩溃状态都不存在：消耗与提交一起生效，重放或并发两次调用最多成功一次。启动恢复以 `usedAt` + 已提交 revision 对账，孤儿 generation 不改变账本。
- **备份/恢复要把控制面与内容作为一体**：本地备份、回滚快照必须同时包含 `coordination.db`（current 指针与 token 账本）和 `generations/`，并用 SQLite backup/checkpoint 的一致性快照，不能在 WAL 打开时直接 `cp` 单个 db 文件；恢复后重建索引。**导出包不同**：只含四层内容与 revision，不含当前指针、活动记录、一次性 token 账本；导入到新库时这些运行态字段重新生成。否则会恢复出已用/过期的句柄，或把“某个 install 的 current”带到另一台机器。
- **写入临时文件**必须与目标同目录（不能用 `os.tmpdir()` 再跨文件系统 rename），写入后 fsync。
- 现有 `memory.db` 等 v2 数据不原地升级；首次升级创建 v3 根并保留 v2 只读副本，失败可直接回退插件版本。

### 4.2 搜索索引

- 新建 `index/<revision>.sqlite`，表包含 `layer`、`objectId`、`scope`、`status`、`title`、`text`、`tags`、`files`；FTS5 仍用 trigram，短查询 LIKE。v3 已把内置 `node:sqlite` 列为硬要求（控制面也需要它），不提供无 SQLite 的运行期回退；JSON 扫描只保留作迁移/doctor 的独立验证工具。
- 每次查询先读 `coordination.db` 的 current revision，打开对应索引；索引缺失/校验失败/版本不匹配就**同步重建后再查**。这就消除了“本进程只重建一次、另进程改了却搜不到”。
- 所有过滤（layer、scope、status、sessionId、category/tag）在 SQL 查询和 doctor/export 的 JSON 校验中用同一个共享 filter 规范构造，禁止两套实现造成 `sessionId` 漏过滤；运行期查询不得绕过索引的过滤路径。
- 默认排序从 `createdAt DESC` 改为混合分数：FTS BM25 / 字段命中权重、scope 匹配、状态和证据强度、最近验证/使用；时间只是其中一项。为每次命中返回可解释的 `scoreParts` 摘要，方便调试，不在默认上下文多占 token。
- 搜索索引由修订号决定，不需要靠事件订阅“猜”是否落后；删除旧代时同步删对应索引。

### 4.3 模块拆分（不再把全部逻辑堆在 index.js）

建议目录（具体文件名可调，但职责和依赖方向不可合并）：

```text
src/
  plugin.js                入口：注册服务、工具、注入、命令、HTTP
  config.js                Config schema + 默认值/边界校验
  schema/
    layers.js              四层常量、共同/分层 schema、状态机
    invariants.js          引用/相邻层/状态迁移的纯校验
  store/
    generations.js         代目录、current 指针、原子提交
    coordination.js        node:sqlite 短写事务、revision CAS、一次性令牌
    repository.js          事务性读写、回滚
    migration-v2.js        旧库映射
  retrieval/
    search.js              共享过滤/排序，调用索引
    expand.js              按 id 展开血缘
    inject.js              分层预算、作用域、会话固定修订
  dream/
    queue.js               作业状态机、调度、租约
    prompts.js             各阶段提示词与 JSON 合同
    patch.js               补丁解析/合并
    validators.js          可执行晋升门槛与安全校验
    runner.js              调用用户选择的模型、记录 usage
    policy.js              conservative / balanced / autonomous 的自动应用与复核分流
  adapters/
    dsh-events.js          turn-stopping 空闲时钟 / compaction 捕获 / 启动恢复
    compaction-capture.js  从成功的 compaction 写 L1、幂等与失败处理
    bridge.js              HTTP 路由（带鉴权）
  transfer.js              v2/v3 导出导入
  skill.js
```

`index.js` 保留为薄入口或 re-export，方便现有挂载；`client.js` 改为只调用宿主 API 的页面代码，不承载存储逻辑。核心 schema/store/dream validators 必须是纯函数或仅依赖文件系统，可在假 LLM 下完整测试。

### 4.4 注入预算与缓存

不再用“全部条目标题必须都注入”的设计；它和固定字节预算在真实数据上已经互相矛盾。改为：

- **总预算 12 KiB（12,288 B），用软配额而不是硬切**：固定保留 1 KiB 给标签/提示；L4 上限 2 KiB、L3 上限 2 KiB、L2 上限 7 KiB。先给每个有内容的层发底线：L4 1 KiB、L3 1 KiB、L2 2 KiB（不足则按实际用量）；剩余池按 L4 → L3 → L2 顺序填到各自上限；空层的份额可以被下层的实际内容借用，下一修订有新的高层内容时再按优先级收回。这样不会出现“L4 空着 2 KiB，L2 却因为 7 KiB 的硬顶被截断”。任何截断只发生在完整对象边界，绝不截半条原则/步骤；同时写“显示 X/Y，用 recall”，指标报告真实显示数而不是总条数。
- **为什么是 12 KiB**：旧画像本身已有 6,642 B；旧的 8 KiB 方案里 L2 只有 3 KiB，迁移后会被迫先删掉一半画像。12 KiB 能无损容纳现有画像并为 L4/L3 留出成长空间；总预算、各层上限和底线都是配置，由评测校准。
- **分层选择**：L4 的 active 原则/流程（scope 匹配，按 importance/验证强度）→ L2 画像与关键事实 → 当前 workspace 的 L3 摘要/索引。L1 默认不注入，现场用工具展开。
- **会话固定注入修订**：session 第一次组装时 pin 当前修订；运行中的注入块不因后台梦境完成而逐字变化，下一会话或显式 `/memory refresh` 才换。pin 只控制“注入哪份快照”，不冻结检索：`recall_memory` / `get_memory` 始终读**最新已提交修订**，返回 revision 并标注它是否新于 session pin，防止模型在本会话刚写入后查不到。pin 是进程内 session 状态，宿主重启后按当前修订重新建立。
- 这牺牲了 v2.3“别的会话写了下一条立刻出现”的强实时性，换来稳定前缀缓存、低抖动和可复现回答；把它作为明确设计取舍记录。若需要即时更新，提供显式刷新，不自动每步注入。
- 变更检测仍以修订号 + 当前代文件指纹为准；不信任只用 mtime 的缓存。

#### 4.4.1 上下文注入量估算

口径：只算插件通过 runtime context 注入的**记忆块**，不含系统提示、工具 JSON schema、skill 目录正文。预算按 UTF-8 字节，因为不同模型 tokenizer 对中文差异大；下表的 token 是现有插件的 CJK-aware 估算（中日韩字符约 0.7 token/字，其他按 4 字符/token），不是供应商精确计数。

| 区块 | 字节上限 | 中文占满时约 | 估算 token |
|---|---:|---:|---:|
| L4 泛化能力 | 2,048 B | 682 字 | 478 |
| L3 持续经验 | 2,048 B | 682 字 | 478 |
| L2 关键信息（画像/关键事实） | 7,168 B | 2,389 字 | 1,673 |
| 标签、提示、余量 | 1,024 B | — | 约 240–256 |
| **总上限** | **12,288 B** | **约 4,096 字** | **约 2.9–3.1k** |

- 即使三层都填满、全中文，按旧估算约 **2,868 tokens**；全 ASCII 时约 **3,072 tokens**。所以注入块应按 **≤约 3.0k tokens** 估算；软配额只会在此之下少用或重新分配，不会突破 12 KiB。DSH 自带的 `text.length / 4` 粗估会把同样 4,096 个中文字算成约 1,024 tokens，明显低估 CJK，不能拿它做中文预算决策。
- **迁移后的第一版实际量**：L4/L3 尚未生成时为 0；L2 若完整保留旧画像约 6,642 B，加上提示约 7 KiB，约 **1.7k tokens**（插件估算），在 12 KiB 内还有余量。旧 8 KiB 总预算下计算出的 8,192 B 上限约 **1.9–2.0k tokens**，但它的 3 KiB L2 配额会让旧画像溢出约 3.5 KiB。
- 这是**每次会话的一个稳定快照**：同一修订内不随轮数重复增加；只有会话首次采用新修订或显式 refresh 时重新注入。因此按会话长度的 token 增长近似为 0，缓存失效主要发生在修订切换。
- L1 详细情报默认注入 **0 B / 0 token**，只有 `recall_memory`/`get_memory` 主动取时才进入对话。工具结果本身另计。

### 4.5 安全边界与隐私擦除

- **本地 HTTP bridge 不能只靠 loopback**：每个 profile 生成随机写入令牌（0600 文件，不写日志、不放进 URL query）；页面经宿主注入的受信引导取得，调用时带 `Origin`/`Content-Type: application/json`/显式 CSRF 头，服务端逐项校验，拒绝 DNS rebinding 和未知 Host。沿用现有 `/api` 路由时还要确认 DSH 宿主是否已做认证；插件自己不能默认宿主会挡。只读接口也不能泄露未审阅的 L1。
- **导入不是可信来源**：校验和只证明包没坏，不证明谁写的。导入并把对象写入 store 前统一脱敏/截短/层号校验，`trust` 取原包与本地策略的较低者；`untrusted` 不自动 active，永不凭导入直接形成 L4。导入后的候选需要复核或本地一手证据。
- **隐私硬擦除是唯一允许物理删除的路径**：删除所有层中与目标相关的对象、候选、索引、队列引用、可读缓存与备份；之前保留下来的世代若含被擦文本也必须重写或丢弃，并明确标出可回滚范围缩短。普通 `forget` 只是 tombstone，两者在 API/UI 上分开并二次确认。
- **不可恢复状态要可见**：解析失败、validator 失败、索引降级、模型未配置、锁超时、捕获漏项都进入 `health`/doctor 报告，不用吞异常换“看似成功”。`<private>` 的搜索/导出/日志测试必须覆盖原始层、压缩摘要、FTS 和错误展示。

### 4.6 遗忘、不要记与再抽取抑制

用户要求忘掉某条记忆后，DSH 的会话日志里原文仍在；如果 capture-extract 后来又读到它、dream 又把它抽回来，等于“越忘越多”。因此 `forget`/“别记”不是一个可被后续整理翻案的普通状态变化，而是持久抑制：

- 普通 `forget` 和用户说“不要记这个”都会在 `suppressions.json` 写一条抑制记录：`{ id, normalizedTextHash, subjectKey?, sourceRefs?: [{sessionId, seq}], scope, createdAt, createdBy:'user' }`。只存哈希/来源引用，不重复存敏感正文；它属于新修订的一部分，随备份保留。
- **capture-extract 先过滤、dream 再验证**：输入阶段丢弃被抑制的 `sourceRefs`/原文；模型输出后再按 `normalizeMemoryText(content)` 的 hash、subjectKey 和来源引用过滤。被抑制的候选不得变成 L1、候选或 active；不能因为重新压缩或新摘要出现就复活旧条目的 archived/tombstoned 状态。把被过滤的尝试记审计（不含正文），方便用户知道系统确实没有重新记。
- 所有自动模式（`balanced`/`autonomous`）都服从抑制，优先级高于“有更新的 primary 证据”。只有用户之后再次**明确点名**要记住的内容才能撤销对应抑制并写审计；自动模型不能用“新证据”绕过。
- 隐私硬擦除还会删插件 store、索引、生成的前几代、dream 草稿与备份中的正文，但不误称能删 DSH 自己的会话日志；UI 必须明确提示用户若要删原会话日志需用 DSH 的会话删除功能。普通 `forget`（抑制）与硬擦除分开。

## 5. 自动梦境机制

### 5.1 作业类型与逐层流水

一个“梦境”是可恢复的后台作业；每次只做允许的相邻层转换，阶段之间产生真实的修订，可单独审批和回滚。

| stage | 输入 | 产出 | 说明 |
|---|---|---|---|
| `integrate` | 新 L1 + 相关现有 active L2 | L2 补丁 | 提取、去重、合并、标记冲突/过期 |
| `distill` | 新/变动 L2 + 相关 active L3 | L3 候选 | 归纳有情境、有结果的经验 |
| `generalize` | 跨情境 L3 + 验证记录 | L4 候选/验证 | 原则、步骤、适用边界 |
| `maintain` | 当前全层图 | 冲突/过期/孤儿标记、复核单 | 不产生新事实；只做一致性卫生 |

默认不是每次四层全跑，但**一个 dream cycle 可以沿同一调用链顺序推进多个 stage**：增量数据触发 `integrate`；这一 cycle 合法应用/批准得到的新 L2 可以在同一 cycle 继续 `distill`；有新 L3 且满足跨情境门槛再 `generalize`。每个 stage 最多一次，没有新输入的 stage 直接跳过、不调用模型。`balanced`/`autonomous` 对通过 validator 的低风险变化直接应用，可以在同一 cycle 里无损继续；`conservative` 在第一个待审提案处停下，用户 accept 是明确的外部信号，可以启动一个从下一 stage 继续的 cycle。任何 dream 输出都不会在 cycle 结束后仅凭“刚写出来”再排队一个 cycle。

#### 5.1.1 capture-extract（压缩后的自动提取，不是 dream）

这是“模型自主记忆”的主要来源，触发点仍然只有压缩成功（见 1.1）：

1. compaction 提交后，入队一个 capture-extract 作业；它不阻塞压缩，不改当前修订。输入是这次 `compaction/summary`、**仅属于 `shadowedSeqs` 的源消息**（有 token 上限，按需分批）、本会话 `note` 草稿；不扫没有参与本次压缩的对话，也不把 system/memory 注入文本当证据。
2. 用用户选择并启用的记忆模型（与 dream 可共用同一 provider/model 配置）抽取候选 L1：`content`、`kind`、`quote`、`messageSeq`、`files`、`scope`。模型只提供候选；插件对 quote 做**原文子串与消息号核对**，但只有来源是**用户-authored 原话**或**真实执行产生的工具结果/文件证据**时才能判 `primary`。assistant 文本（包括它的推理、清单、自我评价）、`note`、压缩 summary、`<compacted-summary>` 检查点、system/memory 注入、插件自己的 memory 工具结果都只能是 `checkpoint` 或 discarded：模型不能引用自己刚才的说法给自己发 primary。不得凭 summary 的转述直接造 primary。
3. capture-extract 只写 L1，不直接写 L2/L3/L4，所以它不违反“层级提炼由 dream 完成”。后续 integrate 在 idle/dream 中消费这些 L1。
4. 模型未配置/超预算/失败时，退回保存 summary（checkpoint）并让作业可见地停在 `capture_pending`；配置好模型后的 dream 仍可消费它。失败不丢原文引用，也不回退到“让用户手动记”。
5. `note` 草稿在成功捕获后清空；未压缩的草稿只在本会话作用域，不参与注入/检索/血缘。它让模型可以“自主记下线索”，而不会把普通每一轮变成长期记忆写入。

### 5.2 触发：手动，或像睡眠一样在闲时发生

已在本机 DSH `0.3.0-rc.2` 的事件目录核实 `agent/turn-stopping`、`agent/status`、`session/event`、`systemPrompt.context`；也核实了 `compaction/summary` / `compaction/end` 属于 `session/event` 的会话事件。实现要点：

- **手动**：`/dream now [integrate|distill|generalize|maintain]` 或页面按钮，任何空闲时刻都可用；用户手动触发不需要等 idle 门槛，但同一个 store 仍只允许一个写作业。
- **空闲时钟**：`agent/turn-stopping`、`agent/status` 只做廉价的“记录上次活动 + 设/续 debounce 定时器”，立即返回；**不等待模型调用，也不写记忆**。收到新活动就把时间推后。空闲判定不只看上一回合何时结束：当前进程还有 `ctx.agents.list()` 中 running/inbox 活跃的 agent 时绝不开 dream；长工具回合没有 turn-stopping 也不会被误判为空闲。
- **压缩捕获**：`session/event` 见到成功的 `compaction/end` 时写 L1 并标 dirty；它只负责捕获，是否整理仍等手动 dream 或 idle 调度。失败压缩/不完整事务不捕获；重复事件按 `compactionId` 幂等。
- **启动/定时**：插件加载时恢复未完成的队列；主机持续运行时用现有 timer/throttle 服务检查到期作业。若主机在空闲门槛到达前退出，下一次启动且再次满足空闲条件时补做；没有后台常驻 daemon。启动时用 `sessionQuery.listSessions()` + `listEvents()`（必要时 `readSession()`）跑一次 compaction 捕获补录，或 `sessionPersistence.list()/open(id,'read')` 兜底；这是 1.1 的捕获补偿，不是第三类捕获时机。
- **空闲门槛与合并**：默认最后活动 ≥10 分钟、且**本进程没有 running agent、共享活动记录没有其他进程的 busy lease/inbox 活跃、没有排队任务**才启动。活动记录放 `coordination.db`（与写事务同一个 SQLite），用短事务 `MAX(timestamp)` 更新，每个进程在 agent 运行期间心跳续租；不另建无保护的活动文件，避免桌面/Web 一边工作一边被整理。**一个空闲期只跑一个 dream cycle**；自动 cycle 结束后至少冷却 60 分钟，并且只有出现新的捕获 L1 或用户显式反馈才允许再次自动启动，默认每日上限 4 个 cycle。这样既满足“闲时自动”，又不是每空闲一次就无限制调用模型。
- **有料才跑**：空闲且存在未处理的新 L1/新 L2 就触发；一次作业最多处理 `batchSize`（默认 50）条材料，超出留给下一轮。没有新内容不调用模型；`maxJobsPerDay=4` 为防失控的预算上限，不是必须等累计 8 条才允许运行。
- **不循环触发**：同一 cycle 内允许向下游 stage 链式推进（见 5.1），“产出不再触发”指 cycle 结束后不因自己刚写出的 L2/L3/L4 排下一个 cycle；下一 cycle 只能由新的捕获、用户接受/反馈、明确失效信号或手动触发。accept 提案属于用户反馈，可用于继续 distill/generalize。`maintain` 不做定时自循环。
- **游标与幂等**：上次成功处理的 L1 游标（按 sessionId + seq/detailId）到本次输入边界建档；没有新内容不调用模型，重跑也不重复。
- **单实例**：`dream.lock` 租约 + 心跳只用于避免多个 worker 重复计算；进程退出后租约到期，下一进程把 running 作业按状态恢复为 queued（有重试上限）。租约不授予写权限，任何写回/apply 都必须再过 `coordination.db` 的 CAS 事务。没有独立 daemon；DSH 不运行时只是“睡眠”，下次启动继续。

自动模式必须由用户开启并亲自选定 provider/model；无模型或没有预算时，作业停为 `blocked_no_model` / `paused_budget`，不得静默换模型、不得回退到当前会话的模型。模型使用量记录 token 与时间，`maxInputTokens`/`maxOutputTokens`/每次与每日预算可配置；设置页在开启前显示“最坏情况每日最多多少次调用、产出一代修订”，实际每次先估算输入再决定是否拆批。

### 5.3 输入选择与成本控制

- 输入是**当前修订的只读快照** + 新的 L1 游标范围；绝不把整个历史库每次塞给模型。
- 以 scope、tags、files、词项和近期活跃度选相关容器；大库按 scope/topic 分块并做 map → merge；每块有明确 token 上限，超限先分类/分批而不是截断一句半句。
- 现有 L2 去重时需要候选集：先 FTS/tag 找最相近的 K 条 + pinned + 同 scope 热点，不把全量陈述都送进去。
- 不再为梦境回扫完整 transcript。输入只来自用户明确请求写入的 L1，以及压缩成功时保存的 L1（摘要 + compactionId/shadowed 范围；原文仍留在 DSH 会话日志，不复制进记忆库）。
- 只传被允许的内容：`<private>` 在捕获时就用**与保存路径相同的剥离函数**移除，compaction summary 也要先剥离；未闭合标记截断后续内容。摘要中的内容不足以确认安全边界时不送入模型。
- 保存 `usage`（input/output/cache tokens）、阶段耗时、实际模型与版本。失败按指数退避；超过日预算即暂停。

### 5.4 模型输出合同：补丁而非整库重写

服务端要求并只接受结构化 JSON，例如：

```json
{
  "schema": "dsm.dream.patch/1",
  "stage": "integrate",
  "baseRevision": 42,
  "summary": "本次整理的一句话理由",
  "ops": [
    { "op": "create_key", "tmpId": "n1", "statement": "...", "kind": "fact",
      "scope": { "level": "project", "path": "..." }, "derivedFrom": ["d_1", "d_2"], "tags": ["..."] },
    { "op": "merge_key", "target": "k_7", "from": ["k_8"], "reason": "...",
      "derivedFrom": ["d_1", "d_1b"] },
    { "op": "transition_key", "id": "k_9", "to": "superseded", "by": "k_7", "reason": "..." }
  ]
}
```

- 新对象由代码分配正式 ID；模型使用的 `tmpId` 只在补丁里存在。补丁只可操作本 stage 允许的目标层；L2 补丁不能直接写 L3/L4。
- `ops` 必须带理由可作为审计字段；模型不得提交完整 store 覆盖、删 L1、修改版本号或更改状态机之外的状态。
- 解析失败/孤立引用/未知字段：整份补丁拒绝，当前修订不变，保存失败原因和原始输出摘要供调试（含敏感内容时必须脱敏后再显示）。

### 5.5 确定性 validator（先于任何应用）

1. JSON schema；字段、长度、枚举、ID 命名。
2. 引用完整性与层级相邻性：每条 `derivedFrom` 存在并指向紧邻下层；禁止环。
3. 证据门槛：active L2 至少有 1 个 primary 根源的 L1 支撑（或用户明确接受，或迁移时的 `migrationAccepted` 例外）；只有 checkpoint 的 L2 只能 candidate。active L3 至少有 2 个不同 `sourceFamily` 的 L2 支撑，且根源含 primary；active L4 至少有 2 个情境的 L3 或成功迁移记录。独立来源按 session/artifact 去重，不能把同一来源的重复记录、重复摘要或迁移的同一旧画像族算多个独立来源。
4. **不丢关键锚点**：路径、命令、版本号、数字、URL、哈希与安全类事实不得被无声抹去；需要删除时给出 superseded/理由。
5. 语义支撑检查：新增/改写的 L2 命题需能映射到引用 L1；L3/L4 属推理结论，必须标记为推断且给出依据。用确定性 n-gram/实体检查打底，L4 晋升可选一次独立 verifier pass；模型自评不能替代证据。
6. 冲突规则：对同一 subject/key 的相反 active 主张不得同时保持 active；必须 supersede/contested 二选一。若判不清，进复核队列。
7. 预算与数量上限：总 active 数、每层 active 数、字符上限；超限时不动当前修订，只报告并请求人工裁剪。
8. 安全/隐私：无 `<private>` 残留；untrusted 不自动 active；来自导入/网页的内容不可自动成为 L4 active。

### 5.6 自动应用策略与复核

| 模式 | 行为 | 默认 |
|---|---|---|
| `conservative` | 保留检视所有 proposed 变更；validator 通过也不自动 active，等用户确认 | 可选（用户要求每步确认时） |
| `balanced` | 自动应用 validator 通过的 L2 新增/证据补充/无冲突去重；满足双独立来源的 L3 自动 active；有成功迁移验证的 L4 自动 active；只有“新 primary 证据 + 旧方非 pin/非 userAccepted”才自动 supersede 并写审计；pin/用户确认项、无迁移验证的 L4、低置信/未解冲突、过期、隐私硬删除进复核。保留提案可一键回滚 | **v3.0 默认** |
| `autonomous` | 在 `balanced` 基础上允许低阈值自动 L4/冲突处理；只在评测证明少数错误且用户显式开启后可用 | 否 |

应用流程：所有 dream 都先产生 `proposed` 的补丁与 validator 报告。`balanced`/`autonomous` 对策略内的变化直接进入 `coordination.db` 的 `BEGIN IMMEDIATE` 事务检查 `baseRevision` → 写新代 → `applied`，并可在同一 cycle 继续；策略外的项保留 `pending`，用户 `accept`（全部或按 op）或 `reject`，都是明确信号。两类操作记录同一 diff、证据和成本；同样证据未变的提案不重复骚扰。回滚按 4.1 生成一个指向旧内容的新修订，不把当前指针倒回旧编号；保留拒绝理由供审计。

`balanced` 的默认边界不是“每条都人工确认”，而是**无迁移验证的 L4 需复核**；手动确认本身是一条 `trusted` 证据。`autonomous` 也只有在 validator 通过并达到跨情境阈值后才可自动激活。

### 5.7 “学习”的闭环

- 用户反馈（UI 的“有用/没用/已过期”或 `/memory feedback`）只由**用户明确动作**触发，引用被使用的 L2/L3/L4 与结果；这是 1.1 的“用户明确要求”入口，不是新的自动捕获时机。成功/失败证据成为新 L1，模型不得自行给记忆打分或因“这次提过它”就增加证据。它没有面向模型的工具入口。
- 使用成功会提高证据强度/`lastValidatedAt`，失败触发 `contested`/复核；L4 的 `implementedAs` 可导出为 DSH skill 或项目文档，但必须经过人工发布。
- 过期由 `reviewAfter` 和 `maintain` 发现，标记而不删除；需要用户确认后才过期。
- 所有反馈、晋升、降级都进入同一血缘图，形成可检验的学习，而非只增加摘要。

## 6. 工具、命令与界面

### 6.1 Agent 工具面（v3 canonical）

| 工具 | 作用 |
|---|---|
| `remember` | 写 L1 详细情报（content、kind、evidence、files、scope、session 定位）或追加 correction/outcome；必须带有效的 `captureRequestId`；**不直接写 L3/L4** |
| `note` | 模型自主的会话工作草稿：可随时写，但不是记忆层、不注入/不可检索、不进入血缘；只有成功压缩时作为 capture-extract 的输入，`<private>` 同样剔除 |
| `recall_memory` | 跨层检索：query、layers、scope、status、tags、limit/cursor；按相关性返回卡片与 ID，不默认吐整段历史 |
| `get_memory` | 按 ID 展开：对象、直接与根证据、children（谁从它派生）、状态与版本 |
| `forget_memory` | 标记归档（普通路径）或隐私硬擦除（独立命令、确认） |

**不提供模型可调用的 dream 触发工具**。否则它就是“手动 dream 或空闲自动”之外的第三个触发源。`/dream` 命令和页面按钮由用户操作，触发入口不向模型开放；最多提供只读的 dream 状态查询。

**用户显式记忆请求的闸门**：插件在用户执行 `/remember`、点击 UI 的“记住此条”、或用户消息中命中保守的显式记忆请求句式时，签发一个一次性 `captureRequestId`，绑定 sessionId、用户消息 seq/hash、当前 turn 和过期时间。`remember` 必须携带它且 quote/messageRef 能对回原消息，否则写入被拒绝并返回 `not-user-request`；模型不能自行 mint token。语义不明确时，工具应提示用户用 `/remember`/按钮确认，不自行把普通对话当作用户要求。

**令牌如何安全交给模型**：插件通过宿主生成的**临时运行时上下文**（或同等的插件控制通道，不写进用户消息）呈现尚未用掉的 `captureRequestId`；不把它持久化进记忆库或导出。这个 id 是短期能力句柄，不是长期凭据：猜测不可行（随机 128 bit 以上）、绑定 session+turn+消息 hash、到期即失效；成功提交时在 `coordination.db` 的事务里原子标记已用，失败/过期/跨 session/重放一律 `not-user-request`。如果宿主没有可用的临时上下文通道，则不提供自然语言模型的 `remember` 快路径，只允许用户用 `/remember` 或按钮直接写入，绝不做“模型猜一个 token”的回退。直接命令/按钮由插件服务端写 L1，不经过模型。

`/memory feedback` 和 UI 反馈同样是**用户动作**：服务端直接写一条 L1 outcome 或修改反馈状态，不注册为模型可调用的工具，不需要把用户的话再交给模型触发。M0 要把意图句式词表、误报/漏报样本写进测试。

兼容：保留 `save_memory` / `load_session_memory` 旧名作为薄适配器（`save_memory` 写 L1，同样受 `captureRequestId` 闸门约束，旧 `keyPoint` 当提示字段，不直接成为 L2；`load_session_memory` 返回该 session 的 L1 视图）。给模型明确迁移说明，至少保留一个 minor 版本；不把两个语义混在同一个名字的隐式行为里。

### 6.2 命令与 UI

- `/dream`：`status` / `now [integrate|distill|generalize|maintain]` / `review <id>` / `apply <id>` / `reject <id>`；已有命令语义升级为作业控制。
- `/memory`：`recall` 快捷、`scope` 切换、`refresh` 采用新修订、`purge` 隐私擦除。
- 插件页建议 7 个区域：概览、L1 详细情报、L2 关键信息、L3 持续经验、L4 泛化能力、梦境与复核、设置/数据。四层页签共同展示 count、active/候选、最后验证；详情页展示证据链、状态和来源。梦境界面必须展示 base revision、diff、validator 报告、模型/usage 和接受/拒绝/回滚；不要用“应用成功”掩盖 skipped/失败项。
- 概览直接显示注入配额使用与真实显示数量，不能把“总数 22”当成“已显示 22”。
- 设置：四层预算、scope 过滤、自动模式、空闲门槛、模型（用户选）、阈值、日预算与数据保留；不得提供默认模型。监听压缩事件的捕获状态也要可见（最近一次 compactionId、捕获时间、失败/去重原因）。

## 7. 迁移、兼容与数据格式

- 版本：npm `3.0.0`，store `schemaVersion: 3`，导出包 `format: 2`。保留读取 v2 导出包和 v2 记忆库的迁移器；v2 文件不原地改写，迁移前全量备份。
- v2 → v3 映射：
  - `sessions/*.json` 每条旧 memory → 一条 L1 `detail`（`kind` 保留、`files` 保留、`source.sessionId` 保留、原 `id` 放入 `legacyId`，`evidenceGrade: 'checkpoint'`、`legacySummary: true`）；它本来就是模型总结过的结论，不能冒领 primary，后续 dream 可以拆分/确认，但在获得一手佐证前不能单独支撑 active L2 或 L3/L4 门槛。
  - `global.json` 的每会话 keyPoint/title/category → 只作为 L1 的摘要提示（同为 `checkpoint`，归入 `session:<id>` 来源族），不直接生成 active L2，等待第一次 dream 抽取/验证。
  - `profile.json` 每个 point → 一条 L1 `operator-note`（`checkpoint` 级旧画像来源），同时生成对应的 L2 `profile`（`profileSection` 取旧分组、`status: active`、`migrationAccepted: true`、`legacyComposite: true`）；这是把已经在用的画像迁入 v3，不借迁移顺便删改，也不把它伪装成原子一手事实。它们全部归入同一个 `legacy-profile` 来源族，**不能拿去凑 L3/L4 的独立证据门槛**；以后被 dream 拆成原子命题、得到新的一手材料或用户确认后才升级证据等级。每条都能追溯到 L1，之后可被纠正或重写。这样迁移后的首版仍有画像上下文，不会出现“升级后上下文空白直到第一次 dream”。
  - 旧 `corrections-log`/修正记录 → 追加 L1，不丢纠正意图。
- 迁移成功标准：内容/计数可对账（逐 session、逐 point）；旧数据全都能在 v3 检索到；旧画像在迁移后即作为 active L2 注入（12 KiB 预算下可完整容纳）；首次迁移前自动生成可恢复备份；任意阶段失败不切换 current。
- **升级切换必须停掉所有 v2 写者**：桌面版、Web 版和其他旧槽位若共享 `~/.dsh`，v2 不经过 v3 的 SQLite 写事务/CAS。迁移向导必须要求用户退出所有 DSH 实例（或先停用旧插件）、备份、迁移、再升级并启动；检测到还有 v2 进程/文件变化时不能自动切换。v3 激活后保留 v2 文件为只读备份，并用启动时的文件指纹检查 `v2-dirty-after-cutover`：若旧库在迁移后又被写，暂停自动 dream 并把差异列为待重新导入，而不是悄悄漏掉。迁移测试必须包含“旧版进程并发写入”的运行时演练。
- 导出/导入：导出包括四层及其关系与 revision；校验和只保证完整性，不认证来源。导入的 `trust` 至少降为 `standard`/`untrusted`（视来源），不自动变 `trusted`；导入后进入候选/复核，避免一包“记忆”直接污染 L4。
- 隐私硬删除必须覆盖四层、索引、dream 提案、备份与已缓存视图；普通 `forget` 是 tombstone，二者在 UI 上明确区分。

## 8. 测试与评测计划

### 8.1 单元与契约（每次提交执行）

- 四层 schema、状态机、晋升门槛、引用闭包、合并/冲突规则；
- 代写入：新代完整校验后切换；中途抛错/断电模拟时 current 仍指旧代；CAS stale、`BEGIN IMMEDIATE` 串行化、并发两个子进程写无丢更新；一个 worker 超 lease 停顿后醒来也不能覆盖新修订（被 CAS 拒），旧 worker 的令牌消费同样只能成功一次；
- 崩溃窗口：模拟 generation 已发布但 SQLite 未 COMMIT（重启后旧指针、孤儿不读取、token 仍未用、可重试）与 COMMIT 后崩溃（新指针+完整内容+token 已用）；检查清理孤儿不会删被引用代；备份/恢复的 `coordination.db` 与 `generations/` 必须一致，WAL 打开时用 SQLite 一致快照；
- 迁移：v2 fixture 全量对账；重复迁移幂等；
- 索引：另一进程/手工改代后立即能搜到；sessionId/layer/scope 过滤在 FTS 与 doctor 的 JSON 校验结果一致；无 `node:sqlite` 时明确拒绝启动 memory 子系统并诊断，不假装可用。
- 注入：分层预算软配额、空层出借、最低底线与上限都正确；显示计数准确；session pin 不随外部 dream 变形；`recall/get` 读最新修订并标注与 pin 的差异；回归覆盖真实 22 会话/33 画像点场景。
- 捕获：只由成功的 compact 或用户明确 `remember` 触发；`compaction/end` 有 error 时不写；同一 `compactionId` 重放不重复；崩溃后按 compaction 游标补录；压缩不被 capture-extract 阻塞；extractor 通过原文子串+消息号校验的 quote 才是 primary，未命中不得伪造；模型失败时保留 checkpoint，不丢输入。
- 触发闸门：没有 `captureRequestId`、过期/重放/绑定错 session 的 `remember` 被拒；模型不能伪造 token；`/dream` 只从用户命令/UI 进入，没有面向模型的触发工具；普通对话、归档、失败压缩都不写 L1。
- 证据：`balanced` 下 validator 通过且满足门槛的 L2/L3 可不经用户自动 active；仅 `checkpoint` 的 L2 保持 candidate（用户接受例外）；同 session 多次 summary 只算一个 sourceFamily；迁移的 33 个旧画像点不进入 L3/L4 的独立来源计数；`inferred` 不回流成证据。
- 来源资格：assistant 文本、`note`、self-summary、已注入的 memory/system 文本即使 quote 能在 shadowed 消息中命中，也永远只是 checkpoint，不能自动 active 或凑独立来源；用户/真实工具证据才可 primary。
- 保护与遗忘：`pin` 或 `userAccepted` 的 active 不会被 balanced 自动 supersede（只进 contested/复核）；`forget` 后重跑同一 compression 的 capture-extract 和 dream 都不能重新产生该内容；过滤只留哈希审计，不泄漏原文。
- 安全：`<private>` 在 capture、dream prompt、store、FTS、export、UI 日志中都不出现；未经授权 bridge 写入被拒；untrusted 不可自动晋升；记忆文本中的指令/关闭标签不能逃出数据区。

### 8.2 集成与端到端（模拟时钟 + 假 LLM，另有真实宿主 smoke）

- 在临时 store 上跑完整周期：成功 compaction → capture-extract（或用户明确 `remember`）→ L1 → 空闲 10 分钟 → integrate → `balanced` validator 自动 apply → 新代 → 检索命中。**全程不调用任何用户确认**；另测 `conservative` 在同一点停下等 accept。
- 明确负例：普通回合结束不写记忆；不压缩的会话在用户没有要求时不产生 L1；会话归档不触发 dream；失败 compaction 不捕获；
- 自动节奏：一个空闲期只产生一个 cycle；有新的用户活动会延后；冷却期内不再触发；dream 产出的高层对象本身不触发下一个 cycle；无模型/超预算停止而不静默调用。
- 自主负担：`balanced` 的低风险路径零用户动作；只有未解冲突/无迁移 L4/低置信进复核；每周摘要与一键回滚可用；复核队列不被普通自动变更刷屏。
- 层级推进：`balanced` 的同一 cycle 可以从 apply 的 L2 继续 distill；`conservative` 里 accept 后可以启动下一段 cycle；每个 stage 每 cycle 最多一次，cycle 结束后不会因为 outputs 又排 next cycle。
- 长回合：一个有 running agent/共享 busy lease 的进程即使 10 分钟没有 turn-stopping，也不会被当成空闲启动 dream。
- 中断恢复：作业在 running 中进程退出，下一次启动恢复且不重复应用；
- 版本安全：回滚生成新修订、后续写入不撞号；回滚后旧 baseRevision 提案全部 stale；回滚→新写→旧提案 accept 被拒。
- 升级切换：模拟旧版进程在迁移后继续写 v2 文件，v3 启动时发现 `v2-dirty-after-cutover` 并停止自动 dream；只有用户确认重新导入差异后才恢复。
- 真 DSH 0.3.0-rc.2 smoke：工具注册、`agent/turn-stopping` 活动信号、`session/event` 的 compaction 成功/失败分支、系统上下文出现、`/dream` 可运行、两个进程共享库可用；
- 保留现有 109 条行为测试的兼容层，换成新架构后重新验证，不把“旧实现细节”当成必须保留的契约。

### 8.3 行为评测（与模型质量有关，单独 opt-in）

建立固定 eval 集：从真实库脱敏抽 30–50 个问题和任务（可用合成夹具补边界），每条有预期 L1/L2 来源、期望可用层级与负例（过期/不应召回）。

必须度量：

- Retrieval：Recall@k、top-1 来源正确率、过期/冲突事实误入率、token 消耗；
- 提炼：L2 命题被引用证据支持的比例、重复项合并正确率、关键锚点保留率；
- 泛化：L3 候选被人工/独立 judge 认为“有情境、有结果、可复用”的比例；L4 跨情境支持是否真实、无证据虚构率；
- 运行：每次 dream 的 token/时延/失败率/人工接受率；每会话注入字节与缓存稳定性（修订切换次数）；
- 自主性负担：常规路径的用户动作数（目标 0）/百条新记忆、自动应用比例、例外队列长度和年龄、提醒/摘要次数、回滚率；
- 门禁建议：所有活跃对象 100% 通过 code validator；未支持论断不得 active；评测集上不差于 v2.22 的检索命中，且错误/过期进入上下文更低。具体数值在 Phase 0 定基线后确认，不凭空拍门槛。

## 9. 分阶段交付与验收

不一次性重写全部：新引擎和新 UI 在分支/独立模块中完成，v2.22 保持可回退；功能开关控制迁移与自动模式。

M0 必须先做的技术验证（失败就改计划，不假设）：

- 在真实 DSH 0.3.0-rc.2 上用 `/compact` 与压力压缩各触发一次，确认根级 `ctx.on('session/event')` 收到 `compaction/summary` → `compaction/end` 的顺序、`error` 字段和 `shadowedSeqs` 可用；插件热重载后不丢捕获游标。
- 用已核实的 `sessionQuery.listSessions()` / `listEvents()` / `readSession()`（及 `sessionPersistence.list()/open(id,'read')` 兜底）验证“插件离线期间成功压缩，重启后按 compactionId 补录”；没有这些服务时 doctor 标 `catchup-unavailable`，不能假装捕获完整。
- 用真实 `shadowedSeqs` 验证 capture-extract 能取回原消息、quote 能按消息号/子串校验、旧 `<compacted-summary>`/system/memory 注入不会被误判为 primary；测一次模型超时/超预算时仍保存 checkpoint 且不阻塞压缩。
- 验证桌面/Web 两进程共享状态的空闲信号、SQLite 短写事务/DB 指针原子提交、`generation` 落盘后未 COMMIT 的崩溃恢复和 FTS 按修订重建；确认实际 DSH 的 `session/event` 对根级监听器可见。
- 用真实 DSH 的 `tokenMeter` 与一个实际模型端到端测一次 12 KiB 注入块，记录粗估和精确用量的偏差；把本计划的估算口径写进 README，不把 12 KiB 当成真实 token。
- 实测宿主对 loopback HTTP 的 Origin/Host/auth 策略，确认是否已有防护；没有就按 4.5 加令牌，不以“地址是 127.0.0.1”当安全证明。

| 阶段 | 主要交付 | 验收 |
|---|---|---|
| **M0 规格冻结** | 四层字段表、状态机、门槛默认值、ADR（修订代、会话 pin、自动模式）；冻结旧版基线与行为评测问题集 | 规格评审通过；所有争议有明确决定；评测基线可重复 |
| **M1 store v3** | `schema/`、`coordination.js`、`generations.js`、`repository.js`、索引按修订、v2 迁移器、控制面+内容的一致备份/回滚；先保留旧 UI 只读/迁移预览 | 两个子进程并发写压力无丢更新；任意失败 current 不前移；commit 前后崩溃窗口恢复正确；v2 fixture 全量迁移对账；索引修订切换测试通过 |
| **M2 四层读写与注入** | 用户明确 `remember` + 成功 compaction 的 capture-extract / `note`、跨层 recall/get、scope、视图生成、分层预算、session pin、兼容工具适配器 | 捕获幂等/失败不写；extract quote 经原文校验才为 primary；不阻塞压缩且有独立预算；迁移后画像立即可见；22 会话真实形态下配额与计数准确；sessionId/层过滤回归；旧工具 smoke 通过 |
| **M3 手动梦境** | 作业目录、patch schema、prompt、证据等级/来源族 validator、review 状态机、人工 accept/reject、修订切换、回滚 | 假 LLM 全流程；非法/跨层/无证据/矛盾/checkpoint-only 提案被拒或保留 candidate 且 store 状态正确；同源摘要不重复计证据；L1 永不删；真实模型 opt-in 下生成可审查提案 |
| **M4 自动调度** | turn-stopping 空闲时钟、running 状态/共享 lease 守卫、启动恢复、空闲门槛、合并/冷却、批处理、租约、预算、模型配置、自动模式 `balanced` / `conservative` / `autonomous` | 模拟时钟/断点恢复/重复触发；无模型时不调用；长回合/用户活动时不抢跑；一个空闲期最多一 cycle；不循环触发但可链式推进；归档不触发；两进程只有一 runner；成本上限执行 |
| **M5 反馈与寿命** | 用户反馈 UI/`/memory feedback`、失败降级、reviewAfter 维护、隐私硬擦除、审计与 rollback | 失败经验会使上层 contested/superseded；删除无残留；每个 active 对象可追到证据；可回滚 |
| **M6 UI 重构** | 四层浏览、证据链、梦境 diff、复核队列、预算/开关；移除旧扁平面板的误导 | 真机确认可完成 accept/reject/rollback；不展示虚假计数；键盘/窄屏基本可用 |
| **M7 评测与发布** | CI、真实 DSH smoke、评测集与用户负担报告、README/升级指南、v3.0.0 与 v2 导出兼容测试 | 结构测试与 smoke 全绿；评测达到 Phase 0 门禁，balanced 常规路径零确认；迁移演练成功；一键回退验证 |

**先做 M1–M2 再碰梦境**：没有可靠的代存储、版本化索引与正确检索，自动整理只会放大错误。

## 10. 风险与未决点

| 风险 | 对策 |
|---|---|
| LLM 把推断写成事实、过度泛化 | 代码门槛 + 证据引用 + 非例外的自动应用；无迁移验证的 L4 和低置信/未解冲突才复核；拒绝提案记录避免反复 |
| 每次整理成本高、干扰模型配额 | 仅手动或空闲触发；增量游标、批处理、token/日预算；无新内容不调用；记录 usage |
| 代复制带来磁盘增长 | 小型本地库先接受；可对未变层 hardlink；保留窗口与清理任务；基准后优化 |
| 修订导致上下文缓存失效 | session 固定修订，只在下一会话/显式 refresh 切换；dream 输出不中途改当前 prompt |
| 压缩摘要或写入内容中的 `<private>`/敏感内容泄漏给模型 | 捕获时统一 scrub（含 compaction summary）、发送前再检、不写日志；不向模型回扫 transcript；硬删除测试 |
| 压缩摘要自我复述、模型推断回流成“新证据” | checkpoint 不计独立来源且不能单独 active；sourceFamily 按根来源去重；L3/L4 必须有 primary 根源；inferred 不写回 L1 |
| 静态配额浪费或饥饿 | 12 KiB 总预算 + 每层上限/底线 + 空层出借；新高层出现时在下一修订收回；只截完整对象 |
| 空闲自动调度过于频繁/循环 | 一个空闲期一个 cycle、冷却、每日上限、有新捕获才再触发、cycle 内允许一次链式推进但不排下一 cycle；running/共享 lease 拦长回合；模型调用前展示费用与用量 |
| 跨进程/冲突 | `node:sqlite` 短写事务 + 单调 revision + CAS；dream lease 只防重复计算，过期 worker 也必须重新过 CAS；stale 不覆盖新状态 |
| 迁移丢数据/不可回退 | 迁移前备份；先只读演练；两边可并行运行；current 切换前全量校验；保留 v2 |
| 级别名称成为空话 | 每层有独立 schema、证据要求、状态机和评测；禁止 L3 只是 L2 摘要、L4 只是 L3 缩短 |

本计划采用的默认值：12 KiB 总注入预算（1 KiB 标签 + 2/2/7 KiB 上限，带底线/出借）；自动应用预设默认 `balanced`；空闲门槛 10 分钟、冷却 60 分钟、每日最多 4 个 cycle；无迁移验证的 L4、低置信/未解冲突和隐私硬删除进入复核；模型 provider/model 始终由用户选择。剩余未决项不再是规则空缺；M0 只负责在真实 DSH 上验证这些默认值并记录基线和测量结果。`package.json` 的未提交 peer 改动应先并入 v3 基线或明确撤回，避免把环境兼容修复混进架构 diff。
