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
| 泛化能力 | `capability` | `c_` | `capabilities.json` | `principle, trigger, guardrails, limits, validations[], derivedFrom(L3)` |

共同信封：`id, layer, schemaVersion:3, title, scope, tags, status, createdAt,
createdRevision, derivedFrom, generatedBy, trust`。

- 状态：L1 `recorded|corrected`；L2–L4
  `candidate|active|contested|superseded|expired|rejected|archived`。
- `trust`: `trusted|standard|untrusted`；`evidenceGrade`（L1）:
  `primary|checkpoint`。`inferred` 是 L3/L4 推理结论的固有属性，不写回 L1。
- `scope`: `global|workspace(path)|project(path?, remote?)|unscoped`。默认检索/注入
  只含 `global` + 当前 `workspace`/`project`；`unscoped` 需显式 `scope:'all'`。
- `contextKey = sha256(scopeKey + "\0" + family)`，由插件计算，模型不得自填。
- 引用只允许相邻下层：L2→L1、L3→L2、L4→L3；`validations[].l3Id` 指向 L3。
- `source.compactionId` 的 L1 必须是 `checkpoint`，带 `summarySeq`、`shadowedSeqs`、
  `summaryModel`、`verbatim:false`，且无 `rawOutput`。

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
| L1 → L2 active | 至少 1 条 L1 直接证据 + 至少 1 条 `primary` 根证据（或 `userAccepted` / `migrationAccepted`）；untrusted-only 不得 active |
| L1 → L2 candidate | 仅 `checkpoint` 证据默认 candidate；用户接受后可 active（`userAccepted:true`） |
| L2 → L3 active | `derivedFrom` ≥ `minL2Sources`（2）个 L2；**primary** 来源族 ≥ 2（按 `session:<id>` / `artifact:<path+hash>` 分组；checkpoint 不算；`legacy-profile` 全部归一族）；含 situation/outcome/limits |
| L3 → L4 active | 所有 derived L3 rooted in primary；跨 ≥2 个不同 `contextKey` 的 L3，或 1 个 L3 + 1 条成功迁移验证（`validations` 的 `contextKey` 异于该 L3）；balanced 下无迁移验证的 L4 进复核 |
| 冲突 | 同 `subjectKey` 的 active 主张不得 statement 不同；`contradicts` 不得双向 active；自动 supersede 仅当新方有更新的 primary 证据且旧方非 `pin`/`userAccepted`/`trusted`；否则新方 contested + 复核，旧 active 保持 |
| 合并 | 保留 target ID，`mergedFrom` + `derivedFrom`/tags 并集，from 标 `superseded`+`supersededBy`；不丢来源 |
| 降级 | 新反例/验证失败/过期 → 追加 L1 outcome/correction，向下游传递：key/experience/capability → `contested`/`expired`/`archived`；永不物理删除 |
| 硬删除 | 仅用户 `/memory purge --confirm`；覆盖四层、索引、dream 草稿、备份与旧代；审计只留 hash |

其他硬限制：
- L1 不被 dream 修改或删除；只有 `recorded→corrected` 可操作，且必须由更晚的
  `corrects` 记录指向；隐私硬擦除与操作者回滚是仅有的例外。
- 每条 `active` L2/L3/L4 至少 1 个有效 `derivedFrom`；默认查询/注入只读 active。
- Active 数量上限：`maxActiveTotal=500`、`maxActivePerLayer=300`；任何一层超限整份
  patch 拒绝（不截断、不静默丢）。
- 任何层不得残留 `<private>` 标记（递归扫描所有字符串）。
- `checkpoint` 摘要里的“下一步计划/任务进度”不进入长期层（prompt 规则 + 不给
  primary 资格）。

## 4. 默认配置（`src/config.js`）

| 组 | 字段（宿主平铺键） | 默认 | 说明 |
|---|---|---|---|
| 注入预算 | `injectTotalBytes` | 12288 | UTF-8 字节 |
| | `injectReserveBytes` | 1024 | 标签/提示/余量 |
| | `injectCapabilityBytes` / `injectExperienceBytes` / `injectKeyBytes` | 2048 / 2048 / 7168 | 各层上限 |
| | `injectCapabilityFloorBytes` / `injectExperienceFloorBytes` / `injectKeyFloorBytes` | 1024 / 1024 / 2048 | 有内容层的底线；空层份额出借 |
| 自主 | `autoMode` | `balanced` | `conservative` / `balanced` / `autonomous` |
| | `autoDream` | `true` | 空闲自动调度开关（模型仍需用户显式选择） |
| 调度 | `idleMinutes` / `cooldownMinutes` / `maxCyclesPerDay` / `batchSize` | 10 / 60 / 4 / 50 | 一个空闲期最多 1 个 cycle |
| 保留 | `retainGenerations` / `backupRetainDays` | 20 / 7 | 每日备份 + 保留窗口 |
| 模型 | `memoryModelProvider` + `memoryModel` + `memoryModelReasoningEffort` | 空 + 空 + `high` | 必须用户选择；未选 → `blocked_no_model` |
| | `captureModelProvider` + `captureModel` + `captureModelReasoningEffort` | 空 | 可选；空则复用 memoryModel |
| 捕获 | `captureEnabled` / `maxShadowedMessages` / `maxInputChars` | true / 80 / 160000 | 只由成功压缩或显式 remember 触发；模型输出截断（`finish.kind=max-tokens` 或 outputTokens 达上限）时，按 `maxOutputTokensPerCall`（默认 24000）并以更少的 shadowed 消息/notes 自动重试最多 2 次；仍失败才回退 checkpoint（job 记 `output truncated`）；单次模型调用超时 180s |
| 预算 | `maxInputTokensPerCall` / `maxOutputTokensPerCall` | 80000 / 24000 | 单次；输出上限按真实推理模型（high）首轮 integrate 的实测调高（8000 全被 reasoning 用完 → parse-failed）；runner 另按内容量拆批并在 max-tokens 截断时减半重试 |
| | `maxDailyInputTokens` / `maxDailyOutputTokens` | 400000 / 160000 | 超限 → `paused_budget` |
| 校验 | `minL2Sources` / `maxActiveTotal` / `maxActivePerLayer` / `maxRecordChars` | 2 / 500 / 300 / 8000 | `validateStore` / validator 共用 |

## 5. 自主模式边界（`src/dream/policy.js`）

- `conservative`：所有 accept 变 review；在第一个待审处停止 cycle。用户 accept 后
  可以启动从下一 stage 继续的新 cycle。
- `balanced`（默认）：validator 决定的 accept 自动应用；review 保留 pending 提案
  （`dreams/<id>/review.json` + 作业表），不改 store；受保护 supersede、无迁移验证
  L4、低置信/锚点复核、未解冲突、untrusted 相关进复核。
- `autonomous`（须显式开启）：仅将低风险 review（无迁移验证 L4、低置信、锚点复核）
  转为 accept；受保护 supersede / untrusted / 未解冲突仍人工。

## 6. 用户可见入口

- 工具（模型）：`remember`、`note`、`recall_memory`、`get_memory`、
  `forget_memory`；兼容 `save_memory`、`load_session_memory`。
- 命令（用户）：`/dream status|now [stage]|review <id>|apply <id> [ops]|reject <id>|rollback <id>`；
  `/memory status|recall|get|refresh|feedback|forget|purge --confirm|migrate --confirm|doctor`。
- 页面 7 区（插件页）：概览、L1 详细情报、L2 关键信息、L3 持续经验、L4 泛化能力、
  梦境与复核、设置/数据。
- 没有模型可调用的 dream 触发工具；隐私硬擦除仅用户命令/UI + 二次确认。

## 7. 已知未在实时宿主上验证的项（M0）

见 `docs/v3/M0-runtime-verification.md`：真实 `/compact` 事件顺序与 tokenMeter 精确
用量、真实 loopback HTTP 的宿主鉴权策略、桌面/Web 双进程实测等，需在有这两个
进程处于空闲时再跑一次 live smoke；静态 API 核对与假宿主契约测试已覆盖。
