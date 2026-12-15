# v3 规格冻结表（M0 交付）

> 日期：2026-12-15 · 对应计划 `docs/plans/2026-12-14-four-layer-memory-v3.md` M0。
> 本表把阶段门槛、默认配置与状态机固定下来；实现为 `src/config.js`、
> `src/schema/layers.js`、`src/schema/invariants.js`、`src/dream/validators.js`。
> 任何默认值调整都必须先过评测并改 ADR，不在实现里悄悄放宽。

## 1. 四层字段（代码稳定值）

| 层 | 代码 | ID 前缀 | 集合文件 | 必填业务字段 |
|---|---|---|---|---|
| 详细情报 | `detail` | `d_` | `details.jsonl` | `kind, content, source, contentHash, evidenceGrade` |
| 关键信息 | `key` | `k_` | `keys.json` | `statement, kind, importance, derivedFrom(L1)` |
| 持续经验 | `experience` | `e_` | `experiences.json` | `situation, insight, outcome, limits, context{scopeKey,family,contextKey}, derivedFrom(L2)` |
| 泛化能力 | `capability` | `c_` | `capabilities.json` | `principle, trigger, guardrails, limits, derivedFrom(L3)`；`validations[]` 仅 operator 签发时有效，可为空 |

共同信封：`id, layer, schemaVersion:3, title, scope, tags, status, createdAt,
createdRevision, derivedFrom, generatedBy, trust`。

- 状态：L1 `recorded|corrected`；L2–L4
  `candidate|active|contested|superseded|expired|rejected|archived`。
- `trust`: `trusted|standard|untrusted`；`evidenceGrade`（L1）:
  `primary|checkpoint`。`inferred` 是 L3/L4 推理结论的固有属性，不写回 L1。
- `scope`: `global|workspace(path)|project(path?, remote?)|unscoped`。默认检索/注入
  只含 `global` + 当前 `workspace`/`project`；`unscoped` 需显式 `scope:'all'`。
- `contextKey = sha256(scopeKey + "\0" + family)`，由插件从支撑 primary L1 的**来源族**确定性派生：`scopeKey` 固定为 `global`，`family` 为支撑证据的来源族排序拼接（`session:<id>` / `artifact:...` / `legacy-profile`）；**不读取模型 scope/context，也不读取 L1 的 scope**。模型填写的 `context` 被忽略，不能制造第二情境（B3-A follow-up）。
- 引用只允许相邻下层：L2→L1、L3→L2、L4→L3；`validations[].l3Id` 指向 L3。
- `validations[]` 只认 operator 签发：`{l3Id, contextKey, outcome:'success'|'failure', createdBy:'operator', evidenceDetailId, createdAt}`；`l3Id` 须在该 L4 的 `derivedFrom` 中且源 L3 为 live active、primary-rooted，`evidenceDetailId` 指向一条 live operator primary L1 且 `contextKey` 由它的来源族派生、异于源 L3 情境。模型填写的 `validations` 会被 patch schema 拒绝（B3-A）；success 可按门槛激活 L4，failure 使 active L4 降为 contested。
- 压缩捕获的 L1 带 `source.compactionId`、`summarySeq`、`shadowedSeqs`、`summaryModel`、`verbatim:false`，且无 `rawOutput`；它可为 `primary`（当正文是 shadowed 用户/工具消息的逐字连续原文、quote 覆盖正文且带 `grounding` 标记）或 `checkpoint`（摘要派生/模型改写/不满足 grounding 时）。
- captured primary 的 `grounding = {kind:'verbatim', quoteHash: sha256(normalize(quote))}`；`validateDetail` 要求正文规范化后 ≥6 字符、quote 覆盖正文（且对回原消息在 capture 时校验）。无 `grounding` 标记的 legacy captured primary 按祖父条款保留（B3-A）。

## 2. 状态机（`TRANSITIONS`）

```
L2/L3/L4:
  candidate  -> active | contested | rejected | archived
  active     -> contested | superseded | expired | archived
  contested  -> active | superseded | expired | rejected | archived
  expired    -> active | archived | superseded
  superseded -> archived
  rejected   -> archived
  archived   -> active | candidate
L1:
  recorded -> corrected
```

## 3. 晋升门槛（代码硬门槛）

| 转换 | 门槛（默认值） |
|---|---|
| L1 → L2 active | 至少 1 条 live、可用的 L1 直接证据，且至少 1 条 **primary、非 untrusted、实质支撑陈述**的 L1（仅“存在 primary”不够）；`userAccepted` / `migrationAccepted` 可人工接受 checkpoint-only；untrusted-only 不得 active |
| L1 → L2 candidate | 仅 `checkpoint` 证据默认 candidate；用户接受后可 active（`userAccepted:true`） |
| L2 → L3 active | `derivedFrom` ≥ `minL2Sources`（2）条**去重**且 **live active** L2（所有 cited key 均 active、liveDerivedCount ≥ 2）；**primary 来源族 ≥ 2**，只从每条 key 的 primary 支撑证据计算（按 `session:<id>` / `artifact:<path+hash>` 分组；checkpoint 不算；`legacy-profile` 全部归一族）；含 situation/outcome/limits；context 由插件按来源族派生 |
| L3 → L4 active | 所有 derived L3 均为 live active 且 primary-rooted（各自 ≥2 primary 来源族、无 inactive derived key、非 untrusted）；且跨 ≥2 个不同 **插件派生** `contextKey`（不同来源族；scope 不参与），或带 ≥1 条 operator 签发的 success validation（条件见 §1）。模型 `validations`/`context` 一律不计；单情境 L4 仅经 `userAccepted` 人工激活（结构必须合格）或上述 operator 验证 |
| 冲突 | 同 `subjectKey` 的 active 主张不得 statement 不同；`contradicts` 不得双向 active；自动 supersede 仅当新方有更新的 primary 证据且旧方非 `pin`/`userAccepted`/`trusted`；否则新方 contested + 复核，旧 active 保持 |
| 合并 | 保留 target ID，`mergedFrom` + `derivedFrom`/tags 并集，from 标 `superseded`+`supersededBy`；不丢来源 |
| 降级 | 新反例/验证失败/过期 → 追加 L1 outcome/correction；feedback 的 `useless`/`expired`/`corrected` 使目标降为 `contested`/`expired`，并沿 `derivedFrom`/`validations` 依赖闭包把依赖它的 active L3/L4（传递）级联为 `contested`（不再注入/计证据；受保护记录也先降级以保证安全，无关 sibling 不变）；`useful` 只记 verified，不激活/不级联；forget 级联 tombstone+archive；永不物理删除 |
| 硬删除 | 仅用户 `/memory purge <id 或文本> --confirm`；覆盖四层、索引、dream 草稿（含截断前缀/仅 hash 残留）、captures、备份、旧代、quarantine、协调面与 v2 遗留副本/备份；有残留如实报告；审计只留 hash/count |

其他硬限制：
- L1 不被 dream 修改或删除；只有 `recorded→corrected` 可操作，且必须由更晚的
  `corrects` 记录指向；隐私硬擦除与操作者回滚是仅有的例外。
- 每条 `active` L2/L3/L4 至少 1 个有效 `derivedFrom`；默认查询/注入只读 active。
- Active 数量上限：`maxActiveTotal=500`、`maxActivePerLayer=300`；任何一层超限整份
  patch 拒绝（不截断、不静默丢）。
- 任何层不得残留 `<private>` 标记（递归扫描所有字符串）。
- `checkpoint` 摘要里的“下一步计划/任务进度”不进入长期层（prompt 规则 + 不给
  primary 资格）。
- **统一激活谓词（B3-A + follow-up）**：`activationEvidenceForRecord` 只沿 **live active** 紧邻下层行走（L3 看 live active L2；L4 看 live active L3；并继承上层 createdRevision 下限，suppression 之后创建的记录不能把被抑制 detail 计为证据）；只统计 live、未抑制、primary、非 untrusted 且**实质支撑**陈述的 L1。实质支撑规则：证据文本包含**完整**陈述，或共享 meaningful units ≥2 且陈述 units 覆盖 >50%（若证据自身覆盖 ≤50%，陈述覆盖需 ≥75%）；反向包含（陈述包含证据）不算完整支撑；否定极性不一致（一边有否定词一边没有，含英文 not/no/…n't 与中文否定字，排除常见非否定词）一律不算；单个停用词/单 bigram/短噪声不算。展示用 `evidenceFor` 不再充当激活证据。`distill`/`generalize` 的选输入与门、validator、`validateStore`、面板证据诊断共用这一谓词；候选 L4 不能通过 update 写 validation 或靠候选 validation 解锁 generalize。
- **L1 正文（B3-A + follow-up）**：capture-extract 的 primary `content` 必须是匹配 shadowed 消息的规范化连续原文（≥6 字符）且 `quote` 覆盖它；超长 candidate 先截成逐字前缀（≤`maxRecordChars`）再验证 grounding，而不是直接丢弃；模型改写/摘要降为 `checkpoint`（`dropped`/`downgraded` 可见）。模型 `remember` 工具的 `content` 也必须被绑定消息/`quote` 覆盖（或等于整条消息/句/子句），否则 `content-not-grounded`；`/remember`/反馈/operator 来源的 primary 由用户原话或 operator 动作保证。
- **受保护记录与接受（B3-B/E4）**：`pin` / `userAccepted` / `trust:'trusted'` 记录（`isProtectedRecord`）的语义字段、`scope` 变化、`derivedFrom` 追加/合并、降级/替代默认进 review，只有显式 `userAccept` 才可应用；模型 `create_key` 带 `pin` 单项被拒（`pin-not-writable`）；`pin` 仅由 operator 命令 `/memory pin|unpin` 写。任何被显式接受且最终为 active 的 op 写 `userAccepted:true`、`acceptedBy:'operator'`、`acceptedAt`；惰性 candidate/contested 不写。只产生惰性 candidate（证据不足）的待审 op 是**不可接受**的（`insufficient-evidence`/`l4-insufficient-evidence` 等），`acceptProposal` 不会把它算作已接受。
- **待审 barrier、游标与审阅锁（B3-B/E5）**：任一 stage 产生 pending 后，conservative/balanced/autonomous 都停止该 cycle 的后续 stage；pending op 引用的选择输入留在 dream cursor 中不消费，接受/拒绝后按 op 精确推进（stale 提案被拒时保留输入供重提）；待审提案的 `baseRevision` 是自动应用后的修订。同一 proposal 的 accept/reject/rollback 由 per-proposal `review.lock` 串行化（冲突返回 `busy`）；dream cursor 由 runner/accept/reject 在 SQLite 事务内基于最新值合并更新（`mutateDreamCursor`/`markDreamInputsProcessed`），cross-process 不会丢更新。
- **降级后的重新激活（B3-B/E6）**：contested/candidate 只有收到新的 live primary 证据（对 L3 还需满足 live key/来源族门槛）才可由 validator 重新激活；激活时清 `candidateReason`/`degradedBy`/`needsReview` 等残留并记录 `reactivation`；被降级的旧 lower refs 在 L3/L4 激活时丢弃（不再计数）。
- **旧库证据修复（B3-A follow-up）**：pre-B3-A store 在首次 commit/rollback 时经 `repairLegacyStore` 修复——移除无效 validations、把不满足当前谓词的 active L2–L4 降为 `candidate`（`candidateReason:'legacy-evidence-repair'`，清 `userAccepted`）、重算 support/confidence；仅当修复后整库校验通过才采用，报告写入 manifest `legacyRepair`。只读路径不改库；不自动晋升，不修 schema/引用/冲突/隐私损坏。
- **隐私隐藏**：默认检索/`get_memory`/注入隐藏 forgotten（tombstone/suppressed）记录、其根 L1 与受控传播的子孙；`status:'all'`/`scope:'all'` 不绕过模型工具/默认查询。共享根不隐藏 suppression 之前创建的 sibling（按 `createdRevision` 传播）。`includeHidden` 仅 operator/审计内部使用。forget/purge/带隐私保护的 rollback 在同一提交事务内原子写入新 `privacy_epoch`，使本进程与其他进程的会话 pin/注入缓存失效（普通提交不变）。

## 4. 默认配置（`src/config.js`）

| 组 | 字段（宿主平铺键） | 默认 | 说明 |
|---|---|---|---|
| 注入预算 | `injectTotalBytes` | 12288 | UTF-8 字节 |
| | `injectReserveBytes` | 1024 | 标签/提示/余量 |
| | `injectCapabilityBytes` / `injectExperienceBytes` / `injectKeyBytes` | 2048 / 2048 / 7168 | 各层上限 |
| | `injectCapabilityFloorBytes` / `injectExperienceFloorBytes` / `injectKeyFloorBytes` | 1024 / 1024 / 2048 | 有内容层的底线；空层份额出借 |
| 自主 | `autoMode` | `balanced` | `conservative` / `balanced` / `autonomous` |
| | `autoDream` | `true` | 空闲自动调度开关（模型仍需用户显式选择）；有可接受待审项的未解决复核（含 stale）时让位（`pending-review`）；queued/恢复作业不算 blocker |
| 调度 | `idleMinutes` / `cooldownMinutes` / `maxCyclesPerDay` / `batchSize` | 10 / 60 / 4 / 50 | 一个空闲期最多 1 个 cycle |
| 保留 | `retainGenerations` / `backupRetainDays` | 20 / 7 | 每日备份 + 保留窗口 |
| 模型 | `memoryModelProvider` + `memoryModel` + `memoryModelReasoningEffort` | 空 + 空 + `high` | 必须用户选择；未选 → `blocked_no_model` |
| | `captureModelProvider` + `captureModel` + `captureModelReasoningEffort` | 空 | 可选；空则复用 memoryModel |
| 捕获 | `captureEnabled` / `maxShadowedMessages` / `maxInputChars` | true / 80 / 160000 | 只由成功压缩或显式 remember 触发；模型输出截断（`finish.kind=max-tokens` 或 outputTokens 达上限）时，按 `maxOutputTokensPerCall`（默认 24000）并以更少的 shadowed 消息/notes 自动重试最多 2 次；仍失败才回退 checkpoint（job 记 `output truncated`）；单次模型调用超时 180s |
| 预算 | `maxInputTokensPerCall` / `maxOutputTokensPerCall` | 80000 / 24000 | 单次；输出上限按真实推理模型（high）首轮 integrate 的实测调高（8000 全被 reasoning 用完 → parse-failed）；runner 另按内容量拆批并在 max-tokens 截断时减半重试 |
| | `maxDailyInputTokens` / `maxDailyOutputTokens` | 400000 / 160000 | 超限 → `paused_budget` |
| 校验 | `minL2Sources` / `maxActiveTotal` / `maxActivePerLayer` / `maxRecordChars` | 2 / 500 / 300 / 8000 | `validateStore` / validator 共用 |

## 5. 自主模式边界（`src/dream/policy.js`）

- `conservative`：所有 accept 变 review（**例外**：只存惰性 candidate、userAccept 也无法
  激活的 op 直接落库，不要求无意义的确认）；在第一个待审处停止 cycle。用户 accept 后
  可以启动从下一 stage 继续的新 cycle。
- `balanced`（默认）：validator 按统一激活证据谓词决定的 accept 自动应用；review 保留
  pending 提案（`dreams/<id>/review.json` + 作业表），不改 store；受保护 supersede、
  受保护记录更新/合并/降级、L4 证据不足/仅单情境、低置信/锚点复核、未解冲突、untrusted
  相关进复核。
- `autonomous`（须显式开启）：仅将策略白名单内的低风险 review 原因（当前如
  `low-confidence`、`anchor-review`）转为 accept；L4 证据不足/跨情境不足、受保护
  supersede、untrusted、未解冲突仍人工复核。

**自主调度的待审/恢复边界（B3-B/B4）**：

- 任一 stage 产生 pending 后所有模式停止后续 stage（pending barrier）；pending op 的输入
  留在 cursor，不消费；`baseRevision` 已不再等于当前修订的 stale 复核如果有可接受 op，
  同样让自动调度 `pending-review`，直到接受或拒绝。
- 自动门只把 **live running** 作业视为 blocker：worker pid 已死（无论 lease 是否过期）或
  lease 过期的 running job 先被 `recoverInflightJobs` 重新入队（attempts 用尽则 failed）；
  queued job 是待执行工作，由 `tick()` 的 `runCycle` 认领至多一个，不新排队。
- 一个空闲期被用掉后，只有**新出现的 L1**（新的压缩捕获、用户反馈或 operator 验证都会追加
  L1）才重新武装下一次自动 cycle；普通活动只延后 idle。只读/无模型/预算暂停/没有执行
  integrate 的恢复 cycle 不消费“新鲜捕获”水位；worker 在长阶段模型调用期间通过 heartbeat
  续 dream lock 与 job lease，失锁则阶段中止不提交。

## 6. 用户可见入口

- 工具（模型）：`remember`、`note`、`recall_memory`、`get_memory`、
  `forget_memory`；兼容 `save_memory`、`load_session_memory`。没有模型可调用的 dream
  触发、pin 或 operator 验证工具；模型不能写 `pin`/`validations`，其 `context` 被忽略。
- 命令（用户）：`/dream status|now [stage]|review <id>|apply <id> [ops]|reject <id>|rollback <id>`；
  `/remember <文本> [--global|--workspace|--project]`（直接 primary L1，无 token，去 `<private>`，≤20,000 字符）；
  `/memory status|recall|get|refresh|feedback|forget|purge --confirm|migrate --confirm|export|import|doctor`；
  `/memory backfill-captures [--confirm] [--limit N] [--id <jobId|compactionId>]`（默认 dry-run；`--confirm` 才调用记忆模型回填）；
  `/memory validate <capabilityId> <l3Id> <success|failure> [--note <text>]`（operator 签名验证）；
  `/memory pin <id>` / `/memory unpin <id>`（记录级 pin，仅命令入口；只对 active L2–L4，L1 拒绝，与会话修订 pin 不同）。
- 页面 7 区（插件页）：概览、L1 详细情报、L2 关键信息、L3 持续经验、L4 泛化能力、
  梦境与复核、设置/数据；L1 页提供「记住此条」直接写入 primary L1；L4 详情提供
  「操作员验证（E3）」二次确认入口；设置/数据页提供「回填未捕获的压缩」预览→确认；
  面板只显示 pin/保护状态徽标，**没有 pin 写入口**。
- 没有模型可调用的 dream 触发工具；隐私硬擦除仅用户命令/UI + 二次确认。
- 默认 `forget` 是 suppress（tombstone + 持久 suppression）；`archive` 是显式保留模式
  （不写 suppression，默认仍隐藏）。operator 验证有 `/memory validate`、bridge
  `capabilities.validate` 与 L4 详情面板入口（都写 operator primary L1 + validation），
  仍不是模型工具；程序化 helper 是 `recordCapabilityValidation`。
- **诊断/健康入口**：`runtime.health.capture` / `runtime.captureHealth()` /
  `doctor.capture`（别名 `captures`、`health.capture`）持久化汇总 capture 作业与 ledger：
  `counts`（total/captured/pending/capturePending/retryPending/failed/legacyPending）、
  `pendingJobs`/`failedJobs`/`legacyPendingJobs`、`checkpointOnly`、`nullDetailLedger`、
  `lastError*`；`overview.evidence` 使用真实激活谓词给出 `eligibleExperiences`、
  `derivedContextKeys`、`experienceContexts`、`operatorValidations`、`operatorSuccessBasis`
  与 `gate.*` 诊断（详见 `docs/v3/UI.md`）。

## 7. 已知未在实时宿主上验证的项（M0）

见 `docs/v3/M0-runtime-verification.md`：真实 `/compact` 事件顺序与 tokenMeter 精确
用量、真实 loopback HTTP 的宿主鉴权策略、桌面/Web 双进程实测等，需在有这两个
进程处于空闲时再跑一次 live smoke；静态 API 核对与假宿主契约测试已覆盖。

## 8. 整改轮状态（2026-12-15，HEAD `f35764e`）

- 已提交：B1 存储/迁移（`9954b92`）；B2 隐私/注入/入口（`2b4312c`、`5cc39a1`、`634caa5`）；
  B3-A 证据谓词/grounding/operator 验证（`318e78b`，follow-up `3f6ef70`、`33d17e3`）；
  B3-B 保护更新/接受/待审 barrier/cursor（`5ba7aa9`，follow-up `ff3b973`）；
  B4 捕获/重试/回填/catch-up/调度恢复（`d0c71ca`、`800a0b5`、`f35764e`）；
  B5 复核/注入卡/诊断/操作员入口（`0e591a7`、`771e38d`）。
- 回归：`npm test` **501/501**（112 条 v2 兼容 + 389 条 v3；假时钟 + 假 LLM/假宿主；另完成隔离真实 DSH rc.1/rc.2 smoke，非 live）。
  `npm run audit:wiring`：**0 violations**（命令 3 个、bridge actions 17 个、client post 全部接线）。
- 已知边界：operator 记录级 pin 仅命令入口（无 bridge/UI/模型工具）；捕获回填/重试**没有
  job 级租约**——并发重试可能重复调用模型，但 ledger CAS 保证只有一次提交获胜。
- 未完成：B6 的真实宿主 live smoke、真实模型 eval；**v3.0.0 未发布**。逐项进度与验收见
  `docs/plans/2026-12-15-v3-audit-remediation.md`、`docs/v3/acceptance-matrix.md` 与
  `docs/v3/M0-runtime-verification.md`。
