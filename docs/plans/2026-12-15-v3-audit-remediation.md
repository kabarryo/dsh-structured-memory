# dsh-structured-memory v3 验收复核与整改计划

> 日期：2026-12-15
> 复核基线：`main` @ `88e4ada`（工作树干净），Node 26.15.0，`npm test` **322/322 通过**
> 复核对象：2026-12-15 的 v3 审查意见（存储一致性、证据门控、隐私遗忘、运行时注入、捕获调度、迁移、M0–M7 判定）
> 结论：**验收未通过。`88e4ada` 不能作为“v3.0.0 已完成”发布。** 本文件记录逐条复核结果，并把问题拆成可执行、可验收的整改任务。
>
> 本轮防复发策略见 [`2026-12-15-v3-anti-regression-strategy.md`](2026-12-15-v3-anti-regression-strategy.md)；
> 功能—入口—可观察结果的验收基线见 [`docs/v3/acceptance-matrix.md`](../v3/acceptance-matrix.md)。
> B0 起每项任务必须按策略的 Q0–Q4 闸门交付，不以“单测通过/代码存在”作为完成证据。

## 1. 复核结论

### 1.1 总评

同意审查的总结论。四层模型、版本化 FTS、12 KiB 分层注入、捕获/迁移主流程、七区面板都是真实实现，但计划 §9 的三项关键承诺——**跨进程/并发存储一致性、确定性证据门控、隐私遗忘闭环**——确实存在可复现的阻断缺陷。M1、M3、M5、M7 不能通过；M2、M4、M6 只达到部分验收。

补充事实基线（只读检查 live store，当前 rev 18）：

- L1 **97** 条：10 `primary` / 87 `checkpoint`。10 条 primary 全部来自真实工具结果，分布在 **2 个来源族**（各 5 条，session `3fd4119b…` 与 `4b6f4e43…`），但 dream 游标只处理了 87 条，**10 条 primary 尚未被 integrate**。
- L2 active **49** 条，全部只有 checkpoint 根源（33 `migrationAccepted` + 16 `userAccepted`）；L3 = 0，L4 = 0。
- 12 次 compaction 对应 12 条 capture job：**2 `captured`、10 `capture_pending`**；10 条 pending 都已写了 checkpoint 兜底，且没有重试路径（见 A1）。
- 审查指出的 M0 未完成（真实 `/compact`、`tokenMeter`、loopback smoke 等）和 M7 未完成（真实模型 eval 无基线）属实；相关文档本身写明“未完成”，不是文档谎报通过，而是**发布尚未成立**的证据。

在 13 组编号意见中：**11 组整体成立，2 组部分成立**（F3 的恢复路径当前没有生产入口；F4 在“冷库只有 1 条 active L3”时被 `no-cross-context` 挡住），**没有整组被推翻**。另有若干审查未编号或只在总结里提到的问题（§1.3），其中 capture_pending 永久不重试、证据“洗白”、候选 L4 自证等会改变修复范围。

### 1.2 逐条复核

> 判定标准：**成立**＝核心机制与影响均可复现；**部分成立**＝核心缺陷成立，但某一影响的条件/可达性需修正。严重度沿用审查的 P0/P1/P2，并注明是否需要发布阻断。

| 编号 | 复核判定与关键修正 | 严重度 | 工作包 |
|---|---|---|---|
| F1 同进程并发提交丢更新 | **成立。** 两个并发 token-gated commit 都返回 `revision:1, changed:true`，最终只剩第二条；两 token 均被消费。另复现 `[purge, capture]` 并发时 capture 返回成功但记录不在 current。触发面包括 bridge、tools、capture、dream、lifecycle，现有测试只覆盖两个子进程。 | P0 | S1 |
| F2 current 指针 / heal 隔离活代 | **成立，且原表述需修正。** 两次读 pointer 本身会暴露为可检出的 `pointer-mismatch`；真正的 P0 是 `healOrphans` 先读 current、再在 SQLite 锁外扫描目录：按旧 revision 隔离已提交的新代，并无条件删 `.staging-*`。自然双进程复现得到 `corrupt-current-generation`，120/120 次并发提交可因删 staging 失败。 | P0 | S2 |
| F3 备份/恢复/启动吞错 | **部分成立。** 备份不原子（`VACUUM INTO` 后无锁复制 generations）、半成品与 `backup.json` 不一致、启动失败被吞，均成立；还复现**同一秒同 label 备份目录碰撞**、失败目录不被 list/prune 管理。`restoreBackup` 先删后校验属实，但当前**没有任何生产调用**，文档也要求恢复到新 root；按潜在 API 危险 + 缺少运维恢复入口处理。 | P0（备份）/ P1（恢复） | S3 |
| F4 L4 迁移验证由模型自证 | **部分成立。** 机制成立：`validations` 只查存在与 context 不同，不查 derive/active/primary，balanced 自动 active。但“冷库只有 1 条 active L3 即自动 active”不成立——`generalize` 先被 `no-cross-context` 跳过；需已有 ≥2 个 L3 context 或某 capability 已带 success validation。附加路径更严重：候选 L4 `update` 写 validation 后 `transition` 即 active；validation 可指向未 derived/dead L3；context 与源 L3 比错对象；generalize 门也被候选 validation 解锁；contextKey 由模型自由填写。 | P0 | E3 |
| F5 pin/protected 可被改写 | **成立。** `create_key` 可自填 `pin:true`；`update_key`/`update_capability` 不走 `isProtectedRecord`，pinned/userAccepted 内容被自动改写；接受 L3 不写 `userAccepted`。`update_experience` 保护缺失目前正常数据不可达（无正常路径写 pin/userAccepted/trusted），属潜在缺口。 | P1 | E4 |
| F6 primary 正文不受原消息支撑 + 弱支撑 | **成立。** quote `好的` + 模型正文“银行卡密码…”可写 primary；`statementSupported` 仅需一个停用词 token 或一个 CJK bigram。附加：checkpoint/untrusted 正文只要搭一条无关 primary，就能洗成 active L2；弱支撑扫描所有 cited detail（含 checkpoint/untrusted）。 | P0 | E1、E2 |
| F7 失效下层仍计证据 / feedback 不级联 | **成立。** 引用只查存在；`isDeadRecord` 只认 tombstoned/archived；`evidenceFor` 不限中间层状态。`feedback` 只改目标 L2，L3/L4 保持 active；现有测试把“L3 保持 active”写成预期。 | P1 | E1、E6 |
| F8 balanced 混合批次使复核 stale | **成立。** pending `baseRevision` 是阶段提交后修订；仅 conservative 停；下游自动提交后 pending 必 stale，且 cursor 已消费其输入；`actionablePending` 只数 `baseRevision === current`，被同 cycle 弄 stale 的复核连自动门都不挡。另：低置信 L3 被列待复核，但 `userAccept` 也无法激活，accept 返回 `nothing-acceptable`。 | P1 | E5 |
| F9 首轮注入快照/scope | **成立，表述微调。** “无 session 缓存回退 `runtime.latest`、外部提交不可见、新 session pin 旧修订”成立；“`refreshSnapshot` 丢 context”成立；“cwd 永不到注入”过强（`onActivity` 可先写 scope，第二次组装可见）。但 cold start / late scope 持续丢 scope 项；`setSessionScope` 不清缓存；adapter 缓存只比 revision 不比 scope；`/memory refresh` 和 bridge refresh 也丢 scope；现有测试避开真实 `plugin.getSnapshot → adapter.text()` 路径。 | P1 | R1、R2 |
| F10 隐私与遗忘断点 | **成立；子项有修正。** (a) 原始 `<private>` 及哈希落 tokens，并进入备份；(b) `/memory purge <text>` 总走 objectId；(c) 默认 forget/archive 不写 suppression、L1 tombstone/suppressed 仍可被 search/recall/get 返回、无“不要记”分支（计划 §4.6 与 BUILD-CONTRACT 的 archive/suppress 双模式冲突，需要定稿）；(d) purge/forget 不清 pinned snapshot 与 adapter 缓存，旧会话继续注入；(e) 草稿截断残留**部分成立**：普通 runner 草稿有 `base.newDetailIds` 可被删除，仅“内容只在 2000 字 rawOutputSummary”时漏，且仍返回 `residue:[]`。附加：raw hash 被保留、token 清理只做全文子串匹配。 | P0（a）/ P1（b–e） | P1–P4 |
| F11 捕获/调度恢复与幂等 | **成立；11d 比原文更广。** 并发/staggered capture 写两条 L1；ledger upsert 且不在提交事务内；catch-up 默认只扫最新 100 个会话、无持久游标；恢复出的 queued job 让 tick 永远返回 `active-jobs`；非 `worker_<当前pid>` 的 workerId 都被当作活着（`dream-runner:…` 和别的 pid 都不走 dead-pid 快速回收）。附加：lease 只在开始时写一次，>10 分钟阶段可能被抢；queued job 的实际来源只有崩溃恢复。 | P1（11a/c）/ P2 | C1–C4 |
| F12 `/remember` 与按钮不存在、意图误报 | **成立。** 只注册 `/dream`、`/memory`；client 无 `post('remember')` 或按钮；bridge 有 `actionRemember` 但 UI 不可达；README、tools、skill、空态文案却引导 `/remember`。自然语言明确句式路径可用。`"I can't remember this"`、`"帮我确认一下他记住这个没有"` 会签发 token。 | P2 | U1 |
| F13 迁移原子性与差异完整性 | **成立。** 迁移元数据在 commit 外写，崩溃后不可修复且 dirty 检测失效；读 v2、备份、提交之间不重校验 fingerprint；reimport 只按 id 追加，metadata-only 变化被丢弃却清 dirty；`reconcileV2Migration` 未接线。附加：reconcile 对 private-only 记录用 raw counts 会误报；`checkV2Dirty` 打开 rw；迁移在另一实例活跃时调用 heal 会踩 F2。 | P1 | S4、S2 |

### 1.3 复核新发现（审查未编号或只列在总结里）

| 编号 | 发现 | 去向 |
|---|---|---|
| A1 | live 的 10 个 `capture_pending` 永不重试：ledger 已有 checkpoint 后 `hasCompaction` 永远跳过；计划 §5.1.1 “配置好模型后的 dream 仍可消费它”没有实现。当前 live 的 10 条 primary 全部来自仅有的 2 个 `captured` job。 | C2 |
| A2 | L4 自证的多条变体（候选 update→transition、validation 指向未 derived/dead L3、compare 到错误 L3、model 自造 contextKey 制造跨情境、generalize 门被候选 validation 解锁、validations add-only）叠加后，单靠“禁止一条 validation”不够，需要把 context 身份和操作入口一起收口。 | E3 |
| A3 | 备份目录同秒碰撞；失败备份目录不 list/prune；没有 operator 可达的 backup/restore；迁移时可能并发 heal；`checkV2Dirty` 名义只读却打开 rw。 | S2、S3、S4 |
| A4 | `remember` 的 `workspace`/`project` scope 不补 path，记录永远匹配不到默认 scope；`setSessionScope` 不触发刷新；refresh 命令/bridge 丢 scope。 | R1、R2 |
| A5 | 复核/`/dream review` 从 `patch.usage` 读用量，但生产 artifact 的 `patch` 只允许 5 个字段，真实 usage 在 `artifact.job.usage` / `validation.usage`；测试夹具用了生产不可能出现的 `patch.usage`，所以界面恒为 `—`。 | U2 |
| A6 | `freshIdleSignal = activityFresh \|\| materialFresh`；任意用户活动都会让上次 cycle 后再武装，和 §5.2/ADR-003“只有新捕获 L1 或显式反馈才再触发”不一致。 | C4 |
| A7 | 原始 `<private>` 算出的 `messageHash`/`quoteHashes` 在 messageText 清空后仍保留 7 天；短秘密哈希可猜测。 | P1 |
| A8 | L3 被用户接受后不写 `userAccepted`；低置信 L3 被列入 review 却不可 accept。 | E4、E5 |

### 1.4 对审查表述的校正

- F4 不能写成“冷库 1 条 active L3 就能自动 active L4”；更准确是“已有 ≥2 个上下文的 L3，或某 capability 已带 success validation 时，单条 derived L3 + 伪造 validation 即可自动 active；且候选 L4 能把这条 validation 先写进去”。这不降低严重度，但影响复现测试的前置条件。
- F3 的 `restoreBackup` 当前未接线，风险是“危险 API + 缺少恢复入口”，不是线上已发生的破坏；备份不一致与启动吞错才是活路径。
- F9 的 context 丢失不是“永远”：`onActivity` 可能提前写入 scope；真正持续丢的是冷启动、插件中途加载、late scope 与 refresh 参数。
- F10 的 dream 草稿通常能靠 `base.newDetailIds` 删除；不要把它写成所有草稿都漏。真正缺口是 `rawOutputSummary` 截断且无 ID/正文全量匹配的草稿。
- M0/M7 文档没有宣称完成；它们已把未完成项写清楚。未通过的是验收本身，不是文档隐瞒。
- 322/322 通过、工作树干净、live rev 18 等基线属实。

## 2. 整改目标、发布门禁与止血建议

### 2.1 目标

1. 在修复完成前冻结 v3 新功能，不把“功能主体已实现”改写成“验收通过”。
2. 让存储、证据、隐私三条链路在真实运行路径上可复现地安全，而不仅是单测通过。
3. 每个审查项至少有一条“修复前失败、修复后通过”的回归测试；以 live 形态的样本与真实 DSH 做验收。
4. 用 M0–M7 的出口条件重新验收，未通过不发布。

### 2.2 v3.0.0 发布门禁

- **G0：** 所有 P0 关闭：S1、S2、S3（备份部分）、E1、E2、E3、P1。
- **G1：** 所有 P1 关闭或经用户书面同意后移入 v3.0.x；不得默认按 P1 降级。
- **G2：** 每条 F/A 都有回归测试；`npm test` 在 CI（Node 22/24）全绿；测试夹具使用生产真实对象形状；不再用 `composeSessionInjection` 代替真实注入路径验收。
- **G3：** M0 §9.3 的真实 DSH 项完成并写回 `docs/v3/M0-runtime-verification.md`。
- **G4：** M7 完成：真实模型 eval 基线（`docs/v3/eval-baseline.md`，数据不入库）、迁移演练、备份/恢复演练、回滚验证、`balanced` 常规路径在真实模型上零确认并得到至少一条 true primary L2/L3；L4 只经 E3 的合法路径。
- **G5：** 文档与实现一致：`README`、`BUILD-CONTRACT`、ADR、`EVALUATION`、原计划的“已实现”措辞全部校正。

### 2.3 整改期间的止血（需用户确认后执行，不由本计划自动改 live 设置）

- live 目前 `autoDream: true`、`autoMode: balanced`、`captureEnabled` 未显式关闭。修复前建议停用自动路径：`captureEnabled: false`、`autoDream: false`，只保留手动操作与只读查看；或至少 `autoMode: conservative` 阻止自动 L2 晋升（capture token 隐私问题仍需 `captureEnabled: false` 才能避免）。
- 在任何存储修复前，先**停掉所有共享 `~/.dsh` 的实例**，对 `~/.dsh/memory/v3` 做冷拷贝（不要依赖当前 `backup()`，它本身就是 F3 的一部分）。
- 不再手动触发 `/dream` 或并发写入，直到 S1/S2 修好。

## 3. 整改工作包

> 规模：S/M/L 为相对工作量（S < 半天，M 约 1–2 天，L > 2 天），不按日历承诺。每个任务完成时必须带对应回归测试和文档更新；测试文件名是建议，可按实际合并。

### 3.1 存储与迁移（M1）

| 任务 | 修法 | 验收 / 回归 |
|---|---|---|
| **S1 同进程写串行化与事务归属**（F1，P0，M） | 在 `Repository`（或按 root 共享的协调层）引入真正的进程内异步写锁，覆盖 commit/rollback/purge/迁移等读—暂存—发布—切换全过程。`transactionAsync` 不再凭共享 `depth>0` 加入别人的事务（必要时用 AsyncLocalStorage 明确 owner，或取消异步嵌套）；同一 `Coordination` 连接上的同步写（`claimNextJob`/`recoverInflightJobs`/`clearRuntimeState`）也必须纳入同一锁或改用独立连接，不能在一个 commit `await publish` 时插入。token 消费仍留在获胜事务内；失败方得到 `stale` 而不是成功。 | 同进程 `Promise.all` 两个 token-gated commit：要么都落库，要么一个 `stale-revision`，绝不“两成功一丢失”；两 token 的 `usedRevision` 只对应真正落库的记录。`[purge, capture]` 并发：capture 不得“成功但不在 current”。现有两子进程测试继续通过。建议新 `tests/v3-store-consistency.test.mjs`。 |
| **S2 指针原子化与 heal 互斥**（F2，P0，M–L） | `getCurrent` 单次查询取 revision+generation（或单行 JSON）；`setCurrent` 在事务内原子写。`healOrphans` 必须与 commit 共用同一写锁：在锁内重读 current、再决定隔离/保留；不隔离 current、不删除 `revision > current` 的新代、不在外部 racily 删 index。`.staging-*` 不得无条件删除：按 age + PID（名称内含 pid）安全判断，或让 staging 写入/清理走独立发布锁。迁移/`openRepository(heal:true)` 也走同一路径；`checkV2Dirty` 真正只读。 | 两 Repository：B 先读 current=1，A 提交 rev2，B 再 heal；rev2 必须存活且 `readCurrent()` 成功。子进程连续提交 + 父进程循环 `openRepository({heal:true})`（≥100 次）不得出现 `corrupt-current-generation`，成功提交全部存在。新 staging 在 heal 中存活、过期 staging 被清理。 |
| **S3 一致备份、安全恢复与可见失败**（F3/A3，P0/P1，L） | 备份协议改为：在写锁保护下取得固定快照 revision，生成 DB 快照（`VACUUM INTO` 或等价一致快照），按快照 revision 复制被引用的 generation，并与快照 DB 的 revision 交叉校验；写临时目录 → 校验 → 原子 rename 为最终目录；目录名加随机/毫秒避免同 label 碰撞；失败清理临时目录；`backup.json.revision` 必须来自备份 DB；list/prune 处理不完整目录。`restoreBackup`：先完整校验（DB 可读、当前 revision、所有 generation manifest/checksum 存在且匹配），在临时目录组装并验证，再在写锁下原子替换；失败保留原库；文档明确仅离线恢复。启动备份失败写入 `health`/doctor 并 console 可见，`backupsOnStartup` 只在成功后为 true。补 operator backup/restore 或明确其仅限离线 CLI。 | 子进程持续 commit/prune 时备份 30 次：每个成功备份的 DB 快照与 generation/`backup.json.revision` 一致，无 `ENOENT` 半成品，失败不留下不可 list 的目录。同秒同 label 两次备份都成功且 list 返回 2。缺 generation/坏 manifest/缺 backup.json 的备份在修改原库前被拒绝，原 revision 仍可读。注入启动备份失败后 doctor 显示错误。 |
| **S4 迁移原子性与差异完整**（F13/A3，P1，M–L） | 给 `Repository.commit` 增加事务内写入 migration meta 的能力（或把 meta 写入放进 commit 的 `transactionAsync`），初迁移、reimport、meta-only 分支都用同一事务；启动时若 manifest `extra.migration` 存在而 meta 缺失，从 manifest 修复，不再 `v3-already-initialized`。一次读取 v2 bytes，用同一份 bytes 哈希/映射/写备份；提交前再次重读哈希，不一致就中止/重试并标 dirty；备份 hash 必须等于备份文件实际 hash。reimport 改为记录级差异：metadata-only 变化必须写入 v3（append 新 detail 或明确定义的更新策略），不能只按 id 去重；未完整表示的变化必须保持 `dirty:true`。修正 `reconcileV2Migration` 的 private-only 预期计数并接入迁移/reimport/doctor。 | 模拟提交后/元数据写入前崩溃：重试可从 manifest 修复，dirty 检测仍工作。迁移中改写 v2：要么检测并发并中止/重试，要么备份与提交都对应同一份输入。仅改 title/category/files/updatedAt 后 reimport：三处变化可见，dirty 仅在全部代表后清除。迁移含 private-only 记录时 reconcile 通过。 |

### 3.2 证据门控与复核（M3）

| 任务 | 修法 | 验收 / 回归 |
|---|---|---|
| **E1 统一的“可激活证据”谓词**（F6/F7，P0，L） | 把展示用 `evidenceFor` 与激活用 `activationEvidence` 分开。激活只沿**有效（active）**的中间层（L3 的 active keys；L4 的 active experiences），不穿越 superseded/expired/rejected/contested/tombstoned；只统计 `evidenceGrade === 'primary'` 且 `trust === 'trusted'`、未被抑制/遗忘、且其文本**实际支撑**目标内容的细节。L2 自动 active 必须由 primary+trusted 支撑；L3 的 `primaryFamilies ≥ minL2Sources` 与 L4 的跨情境门槛只从这些支撑细节计算；所有 cited 下层必须 live。`validateStore` 用同一谓词，避免绕过 validator 的非法状态落库。 | 审查的每个反例：checkpoint-only / 一个无关 primary+checkpoint 洗白 / untrusted+无关 trusted / expired、superseded、rejected、expired L3 均不能产生 active L3/L4；同族多次摘要仍只算一族；把“L2 满足最小数量但部分非 active”变为 review/reject。新增 `tests/v3-evidence-adversarial.test.mjs`，先写红测试再修。 |
| **E2 primary 正文必须由原消息支撑**（F6，P0，M） | capture-extract 的 candidate `content` 不再被默认信任。**建议的最强机械规则：** primary L1 的 `content` 必须是匹配到的 shadowed user/tool 消息的规范化连续原文（quote 覆盖 content），模型改写只能进非证据字段（如 title/summary），否则降为 `checkpoint`；quote 不得只是“好的”这类短噪声（最小有效长度/锚点要求）。remember/operator 路径写入的 primary 由用户原文/显式反馈保证。创建时做 grounding 标记，store validator 对 captured primary 复验内容与 quote/messageSeq 的关系。 | `"好的"` + `"用户的银行卡密码是 123456"` → 不得 primary（checkpoint 或丢弃）；真实用户原话的规范化片段 → primary；模型改写摘要 → 非证据；messageSeq/role 不匹配不得 primary。用真实 10 条 primary 形态做正例，避免把正常 capture 全部降级；同步改 capture prompt 与测试。 |
| **E3 L4 验证改为插件/用户证据，并锚定 context 身份**（F4/A2，P0，L） | 1) 模型输出中的 `validations` 不再参与激活（从 `create_capability`/`update_capability` 字段移除，或改名 `proposedValidations` 且只展示）；`checkCapabilityEvidence`、`hasCrossContextBasis`、`validateStore` 只认插件签名/`createdBy:'operator'` 的验证记录。2) 提供 operator-only 验证入口（命令/UI，不是模型工具）：写 primary operator L1 + `{l3Id, 实际context, outcome, evidenceDetailId}`；要求 `l3Id ∈ derivedFrom`、L3 active 且 primary-rooted、context 由插件从真实上下文重算且不同于源 L3 的 context。3) L4 自动 active 只允许：≥2 个 active/primary-rooted 的 derived L3 且 context 数 ≥2；或上述已验证记录（若实现可验证入口）。4) context 不再由模型自由填 `family`/`scopeKey` 决定跨情境：从 primary L1 的 session/workspace/源族等宿主可核实字段派生；L3 的 context 由插件计算，模型不能通过 update 制造第二 context。5) `update_capability`/`transition_capability` 不能把候选记录靠新 validation 推成 active；validation 集合不 add-only 到不可移除的伪证。 | 单 derived L3 + 伪造 success validation（在已有 2 contexts 的前提下）→ review/candidate 不得 active；validation 指向 checkpoint-only/expired/未 derived L3 → 不计；候选 L4 update→transition 不得 active；同一 session 的两条 L3 不能被模型改 context 变成跨情境； generalize 门不被候选 validation 解锁；operator 验证的合法路径有正例；旧假 LLM e2e 的 L4 accept 路径按新规则改写。 |
| **E4 保护记录与用户接受的统一规则**（F5/A8，P1，M） | 从 `create_key` 的允许字段去掉 `pin`（pin 只由 operator API/UI 设）；把 `isProtectedRecord` 检查下沉到所有 mutator（`update_key`/`update_experience`/`update_capability`/merge/supersede/transition）：protected 记录的语义内容修改一律 review，不能自动 accept；`userAccept` 不得绕过证据门槛（保持 L3 checkpoint/low-confidence 不可仅靠确认激活），只豁免可人工裁量的 supersede/anchor 类 review。接受任何层都写 `userAccepted`/`acceptedBy`/`acceptedAt`；只有 `userAccept` 会改变结果的 op 才进入 pending review。低置信候选 L3 不提供 accept 按钮，明确显示“证据不足，不可激活”，`acceptProposal` 返回可解释错误。 | `create_key pin:true` 被拒；update 受保护 key/L4 → review 而非自动；接受后的 L3 带 `userAccepted` 且后续更新/降级受保护；低置信 L3 不再产生 `nothing-acceptable` 的 review；UI 与 bridge 一致。 |
| **E5 pending 是 cycle barrier；cursor 不吞 pending 输入**（F8，P1，M–L） | 任一阶段产生 pending 时，**balanced 也停止后续阶段自动提交**（统一 barrier），并让自动门在存在未决 pending 时返回 `pending-review`（含 stale；stale 可由用户拒绝/关闭）。cursor 只推进被 auto-applied 或明确 rejected 的输入；pending 输入保留为未处理，accept/reject 时在事务内把对应输入标记为已处理（或记录 rejection 防重复提出）。review 中保存 `inputIds`/op→input 映射。下游只在用户处理完 pending 后的下一 cycle 继续。外部写入造成的 stale 仍按现有安全策略拒绝 accept，但应提供“重新提议”或保留输入重试，而不是永久丢。 | 混合批次（auto accept + pending）不再被同 cycle 下游提交弄 stale；pending 期间自动门不启动；accept/reject 后输入不会被重复消费或永久丢失；balanced 无 pending 的零确认 e2e 仍通过；外部提交后 stale 行为与重新提议路径测试。 |
| **E6 feedback 向下游传播，失效证据即时失效**（F7，P1，M） | `feedback` 使目标 key/experience/capability 变 contested/expired/corrected 时，沿 `derivedFrom` 反向依赖闭包找出 active 上下游：将依赖它的 active L3/L4 标为 `contested`（或带 `needsReview` 的不可激活状态），写审计原因，确保它们不再被注入/计入证据。`useful` 只标 verified，不自动激活；不删除记录。更新 `tests/v3-lifecycle.test.mjs:348` 的旧预期。 | 两个 superseded/expired/rejected keys 不能生成 active L3；L2 失败后其 active L3/L4 变为 contested/不可注入；重新验证需要新证据；旧测试反转；`evidenceFor` 展示与 `activationEvidence` 表述分开。 |

### 3.3 隐私、遗忘与注入（M2/M5）

| 任务 | 修法 | 验收 / 回归 |
|---|---|---|
| **P1 token 账本不落原始隐私文本**（F10a/A7，P0，S–M） | `handleUserMessage` 统一调用已剥离 `<private>` 的 `issueCaptureIntentToken`（或把剥离下沉到 Repository，保证所有调用者都安全）；`messageHash`/`quoteHashes` 只从剥离后的文本计算；**停止持久化 `messageText`**，token 绑定改用 `quoteHashes`（已有整句/分句哈希）与 messageSeq/messageHash；移除 `consumeToken` 的 messageText 子串回退；清空存量 token.messageText 并迁移/删除列。评估短秘密哈希的保留期限。 | 含 `<private>SECRET</private>` 的“请记住…”调用后：`coordination.db` 与新建备份中不含 SECRET 或 `<private>` 原文，`messageHash`/`quoteHashes` 不含原始秘密派生值；正常工具 remember 的 quote 校验仍通过；用过的 token 仍在 7 天审计策略内。新 `tests/v3-privacy-loop.test.mjs` 覆盖 raw bytes。 |
| **P2 purge 路径、范围与草稿残留**（F10b/d，P1，M–L） | 修 `/memory purge <text> --confirm`：仅在文本是已知对象 ID 时走 objectId，否则 `{objectId:null,text,confirm:true}`（或让 runtime 在 objectId 未命中时回退文本）。不再持久化 `rawOutputSummary`（改长度/hash 或删除）；对存量草稿 purge 用完整正文 + 前缀 + 关联 ID/hash 匹配，残留扫描要覆盖截断字段并报告部分命中；清理 token 相关行/缓存；确保历史代、FTS、captures、dreams、备份、audit 的残留测试真实覆盖。 | 命令文本与 ID 两种 purge 都成功；手工构造的 2200 字截断草稿被清除且 residue=[] 只在真正无残留时返回；全库/历史/备份搜索不到秘密；OK 结果不谎报。 |
| **P3 统一 archive / forget / suppress 语义**（F10c，P1，M） | 先定稿规范（建议以计划 §4.6 为准）：面向用户的 `forget` 默认 = tombstone + suppression；`archive` 若要保留，只作为显式的“不注入但仍可审计/恢复”模式，并在 UI/tool 文案、默认值上绝不与 forget 混用。`/memory forget` 与 UI 归档入口写 suppression；捕获、dream、再抽取尊重 sourceRefs/hash/subjectKey；普通 `search`/`recall_memory`/`get_memory` 默认过滤 tombstoned、suppressed 及其上层的隐藏对象（显式 audit 查询仅限 operator/UI，不开放给模型）。实现“不要记这个”的窄检测分支：能定位对象/引用时写 suppression；无法定位时至少抑制当前来源回合并给出 `/memory forget` 提示，不签发 remember token。 | archive 后默认 recall/search/get 无结果；suppress 后 L1 root 也不得再返回；再压缩/dream 不复活；"不要记这个" 写 suppression 且不产生 token；`useful`/`corrected` 与 archive 不混淆；`tests/v3-lifecycle.test.mjs` 的旧预期改成规范预期。 |
| **P4 隐私写入必须失效 pin/snapshot 缓存（含跨进程）**（F10d/A4，P1，M） | 引入可由协调库检查的 privacy epoch/修订标记；forget/purge 成功后递增并原子提交。Runtime 清理 `snapshotCache`、相关 pins，adapter 清 `state.snapshots`；已 pin 的会话在下一次注入前检测到 epoch 变化必须重建快照（这是 prefix 稳定性的显式例外），而不是继续注入旧文本。bridge/tools/command 的 forget/purge 全部走同一失效路径；跨 DSH 进程也要在注入前检查 epoch。 | 已 pin 含 `INJECT-PURGE-TOKEN` 的会话：purge/forget 后**不手动 refresh** 的下一次注入不再含该 token；另一 runtime 实例的缓存也失效；普通 dream 提交仍保持 pin 稳定（不能误伤）；注入卡展示实际注入的 pin 快照而非 latest。 |
| **R1 真实注入路径：current + scope + pin**（F9/A4，P1，M） | 对带 sessionId 的 `getSnapshot` 不再回退到 `runtime.latest`；新会话走 adapter cold path，在**当前修订 + 解析到的 scope**上建立 pin，不得先 pin 旧修订。`refreshSnapshot(sessionId, options)` 透传 context/pinRevision；`ensureSessionSnapshot` 缓存按 `(revision, scopeSig)`；`setSessionScope` 清缓存并触发 scoped 刷新（允许同修订内仅因 scope 从无到有而重建快照）；`/memory refresh`、bridge refresh 都传 scope。冷启动若 scope 尚不可知，宁可首轮不注入也不 pin 占位快照。 | 真实 `apply` harness：rev1→外部 rev2→新 session 首轮返回 rev2 内容并 pin 2；带 cwd 的新 session 首轮就有 workspace/project 项（含 global）；cold path 的 getSnapshot miss 必须把 cwd 传入 refresh；已有缓存的 session `setSessionScope` 后无需手动 refresh 即出现 scoped 项；普通外部 dream 提交不破坏既有 pin；新增真实路径测试，不再只测未用于生产的 `composeSessionInjection`。 |
| **R2 remember 的 scope 写入补全**（A4，P2，S） | `remember` 工具与 bridge 的 `scope` 为 `workspace` / `project` 而未带 path 时，从当前 `scopeCtx`（workspace/project.root/remote）填入；无法解析则拒绝并提示，不落一个永不匹配的 scope。 | remember workspace/project 后用同一 scope 的 recall/注入能命中；无 path 且无 scopeCtx 时明确报错。 |

### 3.4 捕获、调度与恢复（M4）

| 任务 | 修法 | 验收 / 回归 |
|---|---|---|
| **C1 同一 (sessionId, compactionId) 原子一次写入**（F11a，P1，M） | 把 ledger 的 `INSERT ... ON CONFLICT DO NOTHING`/claim 放入 Repository 提交的同一事务，并在提交前重查；ledger 更新与 detail 提交原子化，不再 upsert 覆盖。并发 capture 可以都做模型调用（或加 claim 避免），但只有一个提交获胜；输家返回 duplicate，不产生新修订、不写第二条 L1，也不覆盖 ledger.detailId。fallback checkpoint 同理。 | staggered 与同时两个 capture：最终一个 captured leader + 一条 detail/修订；另一个 duplicate；ledger 指向获胜 detail；失败重试不产生重复；现有顺序重复测试升级为并发测试。 |
| **C2 capture_pending 可重试与历史补提取**（A1，P1，M–L） | 为 capture 失败/无模型建可重试 job（持久 attempts/nextRunAt/lease，走预算与 maxAttempts，且保留旧 checkpoint）。重试成功时**追加**新的 primary L1（L1 不可变），用 `supersedes`/`capturedFrom` 关联旧 checkpoint，原子更新 ledger 到新 detail；不得绕过 suppression/隐私；重复成功也 once-only。提供 operator 入口（命令/bridge）对存量 10 条 `capture_pending` 做显式 backfill（先 dry-run 列表 + 估算，再确认，分批受日预算约束）。dream 不应当作主路径重提。 | 无模型 capture 写 checkpoint → 配置模型/重试成功后得到 primary，旧 checkpoint 仍在且关联；并发重试只一条；suppression/private 不复活；live 的 10 条可由 operator backfill 清单确认；预算限制与失败降级可见。 |
| **C3 补录覆盖全部会话与持久游标**（F11b，P2，S–M） | 默认不再截断最新 100 个会话；全量 `listSessions` 扫描或持久化 catch-up 游标/watermark，支持分页与恢复；`maxSessions` 只作显式限流参数；`sessionPersistence` 无序时按持久已扫描集合分页。 | 101 个会话中仅最旧有压缩也能恢复；重复调用不重复写；重启后从游标继续；`maxSessions=100` 显式设置仍受尊重。 |
| **C4 调度恢复、worker 识别、lease 与再武装**（F11c/d/A6，P1，M） | 自动门只把 **live 的 running job** 当 blocker；queued job 是可执行工作，`tick` 在其他门通过时调用 `runCycle` claim 它（手动执行也优先 claim 现有 queued job，不新建重复 job）。`recoverInflightJobs`：同时解析 `worker_<pid>` 与 `dream-runner:<pid>:…`，或直接在 job row 存 pid；任何格式都按 pidAlive 判断，dead→立即 requeue（即使 lease 未过期）；live 的保持。runner 在每次 renewDreamLock 时同步续 `leaseUntil`；崩溃后一次 tick 恢复并执行。`freshIdleSignal` 只由新捕获 L1 或显式反馈再武装，普通 activity 只延后 idle，不重新开启已用 idle 期。 | 崩溃 running job：dead pid + lease 未过期 → tick 立即恢复并完成，不只靠 10 分钟；queued job 不再让 `active-jobs` 永久挡住；live worker 不被抢；>10 分钟长阶段不被当 stale；tick 多次不重复；普通 activities 在冷却后不反复触发，只有新 L1/反馈会。 |

### 3.5 入口、UI 与文档（M6）

| 任务 | 修法 | 验收 / 回归 |
|---|---|---|
| **U1 `/remember`、UI 入口与捕获意图**（F12，P2，M） | 注册 `/remember <text>`（复用 bridge 的直接写入/operator L1 逻辑，走 session scope，返回 id/revision；不要求模型 token，因为是用户命令）；在面板加入“手动记住”入口调用桥的 `remember`；统一工具失败提示、README、skill、空态文案。收紧 `capture-intent`：英文加 `can't/cannot/couldn't`，中文加“确认…记住…没有/吗”等疑问式；负例入测试，确保不出 token。 | `/remember` 注册并有成功/空内容/超长/隐私剥离测试；UI 提交调用 bridge remember 并刷新；`"I can't remember this"`、`"帮我确认一下他记住这个没有"` 不签 token；真实“请记住…”仍签 token；工具与文档不再指向不存在入口。 |
| **U2 复核用量、diff 旧值与注入卡**（A5/M6，P3，S–M） | 复核页与 `/dream review` 使用 `artifact.job.usage ?? artifact.validation.usage`（不再读 `patch.usage`）；测试夹具改为真实 artifact 形状（`job`/`validation`），并断言用量可见。pending ops 展示变更前值；注入卡显示实际 pinned 快照/修订（或明确标注 latest 不可称 pinned）；复核文案区分“可接受”和“证据不足不可激活”。 | 用真实 runner 产出的 artifact 打开复核页可见 `in/out`；`/dream review` 一致；fixture 不再含不可能字段；旧值/新值 diff 可读；注入卡与 `getSnapshot` 的 pin 一致。 |
| **U3 文档与规范定稿**（全项，P2，S） | 依据本计划定稿并同步：README（`/remember`、L4 validation、primary 定义、forget/archive 文案）、BUILD-CONTRACT、ADR-001/002/003、EVALUATION、M0、原计划 §9 验收表。原计划状态从“已实现”改为“功能主体已实现，验收未通过；v3.0.0 未发布”，并链接本文件。把新决定的阈值/上下文来源/验证入口写进 spec-freeze。 | 文档 grep 不再有未实现入口或“成功迁移验证自动 active”的旧表述；状态、门禁、命令名与实现一致。 |

## 4. 实施批次与依赖

重组原则：先修数据面，再修隐私/运行时，再修证据与复核，最后做调度、UI 与发布验证。每批结束跑全量测试 + 本批负例，未达到出口条件不进入下一批；同一批中互不写同一文件的工作包可并行，但共享文件（`repository.js`、`coordination.js`、`validators.js`、`runner.js`、`client.js`）必须串行合并。

| 批次 | 范围 | 出口条件 |
|---|---|---|
| **B0 冻结与基线**（部分完成） | 原计划状态、本计划、防复发策略、验收矩阵、入口对账红基线（11 条）已落地；**停自动写入前冷备份/是否暂停 live 自动路径待用户确认**；失败复现骨架随各任务补出；README 口径在 U3 统一。 | 不再宣称 v3.0.0 完成；所有 F/A 有对应任务；验收矩阵基线建立；入口对账红基线记录在案；测试基线 322/322 记录在案。 |
| **B1 M1 存储与迁移**（已完成，待 B6 独立验收） | S1–S4 全部实现并提交 `9954b92`；新增 24 条回归（含复核后补的 profile 旧 active key supersede、retention 读重试）。 | 并发压力、heal 竞争、备份/恢复、迁移崩溃/差异测试全绿（346/346）；独立 `verify-b1` 未发现 P0/P1 阻断；历史 P2/P3 备注见 §9。 |
| **B2 M2/M5 隐私与注入**（已完成，待 B6 独立验收） | P1、P2、P3、P4、R1、R2、U1 实现并提交 `2b4312c`、`5cc39a1`；独立 `verify-b2` 的 6 组发现由 `634caa5` 修复；新增隐私/注入/入口/post-verify 回归 36 条（382/382）。 | 原始 private 不落盘/备份；purge/forget 闭环与缓存失效；真实注入路径在冷启动、外部提交、scope 三种场景正确；`/remember` 命令+面板入口；`audit:wiring` 11→3（余 U2）。 |
| **B3 M3 证据与复核**（已完成，待 B6 live/最终验收） | E1 → E2/E3 → E4/E5/E6；E1 的统一谓词先落地，E2/E3 依赖它；E5 与 E6 的测试可与 C4 共用 runner/queue 夹具。已提交 `318e78b`（E1–E3）、`5ba7aa9`（E4–E6）；独立 `verify-b3a`/`verify-b3b` 发现的问题由 `3f6ef70`、`ff3b973` 修复并加 9+19 条回归；`verify-final` 正在做最终入口验收。 | 所有证据反例（含 A2、checkpoint 洗白、dead lower、混合 pending）回归；balanced 零确认仍在无 pending 的正例上通过；L4 无自证。 |
| **B4 M4 捕获与调度**（已完成，待 B6 独立验收） | C1 → C2 → C3 → C4；C1 依赖 S1；C2 依赖 E2；C4 依赖 E5 的 pending 语义。已提交 `d0c71ca`（C1–C3）、`800a0b5`（C4）、`f35764e`（verify-b4 P3）；`verify-b4` 核心 CONFIRMED，C2 operator 入口由 B5 补齐。 | 并发 capture 一次写入；10 条 pending 可重试/可回填；>100 会话补录；崩溃恢复自动继续；租约与再武装符合 ADR-003。 |
| **B5 M6 入口/UI/文档**（已完成，待 B6 真机视觉） | U1、U2、U3；U1 只依赖 runtime/bridge，可与 B2 并行；U2 依赖真实 artifact 形状；U3 最后校对。已提交 `0e591a7`（U2）、`771e38d`（operator entries：backfill/validate/pin + diagnostics）、`1969aed`（U3 文档）；`audit:wiring` 0。 | 命令与 UI 可达、用量正确、文案与实现一致；所有规范决定写入文档。 |
| **B6 M0/M7 验收**（代码/隔离 smoke 已完成；真实 live/视觉/真实模型 eval 待用户） | V1 回归矩阵收口 → V2 live smoke → V3 eval → V4 发布演练；失败则回到对应批次。已完成独立 `verify-final`（B1–B5 公开入口 163/163 PASS）、隔离真实 DSH rc.1/rc.2 smoke（临时 HOME/profile、零模型费用）、dry-run/fake-model eval harness（17 PASS + 1 SKIP）、迁移/备份/回滚/legacy repair 独立探针。 | G0–G5 全部满足；`docs/v3/eval-baseline.md` 与 M0 结果落盘；迁移/恢复/回滚演练通过；再决定是否发布 v3.0.0。 |

关键路径：**S1/S2 → E1/E2/E3 → E5/C1 → C2 → V2/V3**。B1 与 B2 的 P1 可并行；B3 的证据谓词会影响 C2、E5、E6，应先把 E1 spec 冻结再写其余实现。

## 5. M0–M7 验收重判表

| 阶段 | 当前判定 | 重新通过必须满足 |
|---|---|---|
| M0 规格/运行时核实 | **未完成**：源码核实完成，真实 `/compact`、压力压缩、tokenMeter、loopback、真实 sessionQuery 等 live 项未做（文档已如实列出）。 | 逐项完成 M0 §9.3 并写入实测记录；真实 `/compact` 的顺序/`error`/`shadowedSeqs`；一次真实 capture-extract 成功/失败；真实 `sessionQuery` 补录；tokenMeter 与估算偏差；loopback 鉴权策略；双进程与根监听。 |
| M1 store / 迁移 | **未通过**：F1、F2、F3、F13。 | S1–S4 全部出口通过；两进程 + 同进程并发无丢更新；heal 不隔离活代；备份 DB/generations/元数据一致、恢复先验证；迁移元数据原子、reimport 完整、fabrication/dirty 不会误清；索引修订切换测试。 |
| M2 四层读写 / 注入 | **部分达到**：主流程与预算成立；首轮 current/scope、refresh 参数、`/remember`、scope 写入、隐私缓存有缺陷。 | R1/R2、U1 完成；真实 adapter 路径的冷启动/外部提交/scope 测试；注入预算与 45/46 计数测试保持；`/remember` 命令和 UI 可达；scope 写入可被同 scope 注入/检索。 |
| M3 手动梦境 | **未通过**：F4、F5、F6、F7、F8。 | E1–E6 完成；checkpoint/弱支撑/dead lower/自证 validation/候选自证/受保护改写/混合 pending 全部有负例；balanced 常规低风险路径零确认仍通过；L4 只经插件/operator 证据或真实跨情境 active L3；用户接受状态正确。 |
| M4 自动调度 | **部分达到**：门控、冷却、lease 存在；queued 恢复阻塞、mixed stale、worker 回收、再武装、capture 重试有问题。 | C1–C4 完成；崩溃恢复自动继续；同 compaction 并发一次写入；>100 会话补录；lease 续期；only new capture/explicit feedback re-arms；pending barrier 与自动门一致。 |
| M5 反馈与寿命 | **未通过**：F10 的多处断点与 F7。 | P1–P4、E6 完成；forget=suppression 语义定稿并实现；L1/上层 tombstone 默认不可 recall/get；自然语言“不要记”写抑制；purge 不谎报；pin/缓存跨进程失效；反馈级联到 contested；hard erase 无残留审计。 |
| M6 UI 重构 | **部分达到**：七区、复核 diff、设置、迁移向导可工作；真实 usage、旧值 diff、pinned 注入、按钮入口、候选说明有缺。 | U1/U2 完成；真实 artifact fixture 下 usage 可见；复核 accept/reject/rollback 在真实数据上可用；注入卡与 pin 一致；键盘/窄屏保持；移除不存在的入口文案。 |
| M7 评测与发布 | **部分完成**：隔离 DSH rc.1/rc.2 smoke、dry-run/fake-model eval harness、迁移/备份/回滚/legacy repair 探针已完成；仍无真实 live 桌面视觉、真实 `/compact`/sessionQuery/tokenMeter 与真实模型 eval 基线。 | V1–V4；固定 eval 集（30–50，脱敏）；真实模型在用户批准下跑，记录检索/提炼/泛化/负担指标并写入 `docs/v3/eval-baseline.md`；`balanced` 常规路径零确认与至少一条真实 L2/L3 路径；迁移、回退、备份恢复演练；CI 绿。 |

## 6. 验证与测试计划

**防复发执行细则（先读）：** 五道闸门 Q0–Q4、测试评审清单、任务级执行协议与反模式见 [`2026-12-15-v3-anti-regression-strategy.md`](2026-12-15-v3-anti-regression-strategy.md)；功能逐项状态见 [`docs/v3/acceptance-matrix.md`](../v3/acceptance-matrix.md)。本节给出整改轮的测试范围；策略给出“如何证明功能真的可用”的流程与阻塞条件。

1. **先红后绿。** 每个 F/A 在修复前提交一个会在当前 `88e4ada` 失败的测试；修复后转绿并保留。禁止只用验证了错误假设的正向断言（如现有“L3 保持 active”“L4 用自造 validation 自动 active”“`patch.usage` 显示用量”）。
2. **真实路径优先。**
   - 注入：必须覆盖 `apply()` 真实注册的 `systemPrompt.context` → `adapter.text()` → `plugin.getSnapshot`，不只是 `composeSessionInjection`。
   - 存储：同进程 Promise 竞争 + 两子进程 + heal 循环 + 备份/恢复故障注入。
   - 复用生产检查：bridge 测试用真实 runner artifact；UI 用真实 API 返回形状；迁移用真实 v2 fixture（22 会话/33 画像点）。
3. **新增回归文件（建议）。**

| 文件 | 覆盖 |
|---|---|
| `tests/v3-store-consistency.test.mjs` | 同进程并发 commit/token/rollback/purge、heal 竞争、备份一致性与碰撞、恢复拒绝坏备份、迁移元数据崩溃与 reimport 差异。 |
| `tests/v3-evidence-adversarial.test.mjs` | checkpoint 洗白、weak token/bigram、quote 伪造、L4 自证/候选 promotion、dead lower evidence、protected update、L3 accept、feedback 级联。 |
| `tests/v3-runtime-injection.test.mjs` | 真实 plugin→adapter 注入：冷启动 cwd、外部提交、late scope、refresh 参数、forget/purge 缓存失效、pin 稳定。 |
| `tests/v3-privacy-loop.test.mjs` | token 无原文/备份 raw bytes、purge text/id、tombstone/suppression 检索、自然语言不要记、草稿残留、缓存失效。 |
| `tests/v3-capture-recovery.test.mjs` | 并发/staggered capture、capture_pending 重试、>100 会话、queued job 恢复、dead pid/lease、re-arm。 |
| `tests/v3-commands.test.mjs` | `/remember`、`/memory purge <text>`/`<id>`、`/dream review` 用量，命令注册与错误路径。 |

4. **测试数量与 README。** 新增用例后更新 `tests/README.md` 的总数/覆盖表与根 README 的承诺；测试不得依赖 `~/.dsh` live 数据。
5. **live smoke / eval 的数据安全。** eval 运行前备份根；首选复制一份 `~/.dsh/memory/v3` 到临时目录运行；不得为了评测污染 live；不得把真实记忆/问题集提交到仓库。真实模型由用户选择与批准费用（现有用户选择保留，不代选）。
6. **迁移/恢复演练。** 用 v2 fixture 做“迁移 → 校验 → reimport → 回滚 → 旧提案 stale”；做“坏备份拒绝、好备份恢复、恢复失败原库仍在”；确认 v2 原文件不被原地改。

## 7. 需要你确认的决定（建议默认值已写在括号中）

1. **发布状态与措辞**：是否接受把原计划标为“功能主体已实现，验收未通过；v3.0.0 未发布”。本文件提交时已按此状态更新计划头部；如不同意可回退该文案。
2. **整改期间 live 自动路径**：是否按 §2.3 暂停 `captureEnabled` 与 `autoDream`（建议暂停；不会改模型选择）。这需要你操作或明确授权；当前不自动改。
3. **forget / archive 语义**（F10c）：是否按计划 §4.6 定稿——面向用户的 forget 默认写 suppression，archive-only 仅作为显式保留模式？建议按计划，并同步 BUILD-CONTRACT/UI。
4. **primary 的正文规则**（E2）：是否接受“primary L1 正文必须是原消息的规范化连续原文；模型改写的摘要只作非证据摘要（否则降为 checkpoint）”。这是最强机械保证，但会减少自动 primary 数量；建议接受。
5. **L4 验证通道**（E3）：是否接受“模型填写的 validations 一律不作为激活证据；只有 operator/插件签发的成功验证或 ≥2 个真实不同 context 的 active L3 才能自动 active L4”。建议接受；若要保留其它通道，需要给出可由插件核验的证据格式。
6. **context 身份**（E3）：是否接受 L3/L4 的跨情境身份由 primary L1 的 session/workspace 等宿主字段派生，模型不能自填 `family` 制造第二情境。建议接受。
7. **10 条 capture_pending 的历史补提取**（C2）：不是解锁 L3 的必要条件（live 已有 2 个 primary 来源族的 10 条 L1），但可补全覆盖；估算约 50 万 input，可能超当前 40 万/日预算，需分批/提高预算与用户批准。建议 C2 完成后再决定是否跑，先跑 2–3 个不同会话的种子。
8. **真实模型 eval 的时点与预算**（M7）：在 P0/P1 关闭并完成假 LLM/真实宿主 smoke 后，由你确认时间、样本范围与费用；不在整改中途用 live 自动流量充当评测。

## 8. 完成定义（DoD）

- 对应任务列出的回归测试在当前 HEAD 上先失败、修复后通过；每个 F/A 都能在测试名上找到对应。
- 验收矩阵（`docs/v3/acceptance-matrix.md`）对应行由独立验收员按公开入口操作后改为 ✅，带日期与证据；不接受实现者自签或“handler 存在”作为证据。
- 全量 `npm test` 通过，CI（Node 22/24）通过；`npm run audit:wiring` 为 0 violation；主剧本 smoke 通过；更新测试计数与覆盖说明。
- 真实路径（不只是纯函数）测试通过；M0/M7 的文档记录是真实执行结果，不是“代码核对完成”。
- 修复没有引入新的自动写入路径绕过证据/隐私门；没有把旧测试中的错误行为固化下来。
- 文档、命令、UI、配置默认值与实现一致；不再出现“已实现 = 已验收”的表述。
- 发布决定在 G0–G5 全部满足后另行做出；本计划完成不等于自动发布。

## 9. 实施进度与验证记录

### B1 — store / 备份 / 迁移（2026-12-15，提交 `9954b92`）

已完成 S1–S4：

- **S1 同进程写串行化**：`Repository._withWriteLock` 串行化 read→stage→SQLite tx→prune/backup/restore/heal；commit 临界区改为同步 `coordination.transaction` + `publishGenerationSync`，不再在事务中 `await`；`transactionAsync` 不再把并发调用当嵌套事务；`coordinationMeta` 可在 commit 事务内原子写入，`setCoordinationMeta` 提供 CAS meta-only 写。
- **S2 指针与 heal**：`getCurrent` 单条 SQL 读取；`healOrphans` 持仓库锁 + `BEGIN IMMEDIATE`、在锁内重读 current，使用同步 `cleanupOrphansSync`；staging 目录按 PID + 年龄保留/清理；`readCurrent` 对 retention 裁剪竞争做有限重试；`setCurrent` 自身事务化。
- **S3 备份/恢复**：`createBackupSync` 在 `BEGIN IMMEDIATE` 内复制 numbered generations 并用只读第二连接 `VACUUM INTO`，`backup.json` 取自备份 DB 并交叉校验；临时目录 + 原子 rename + 唯一命名；恢复先完整校验（DB、meta、所有 generation manifest/checksum），在 sibling staging 组装校验后 rename 交换，失败保留原 root；启动备份失败进入 `runtime.health.backup`/doctor，不再 `.catch(()=>{})`；`_pruneHistory` 与备份/heal 同一 DB 写锁；保留最新 v2 迁移备份不被 7 天清理。
- **S4 迁移**：迁移 meta 与 generation 同事务，manifest 带 `fileHashes` 可修复缺失 meta；v2 读取保留 raw 字节用于备份（hash 与文件一致），提交前再次读盘校验 fingerprint；metadata-only 重新导入生成确定性 variant（原记录/原 ID 保留，幂等），profile 文本变更时旧 active key 被 supersede/归档；reconcile 预期计数按 mapper 跳过 private-only 并接入迁移/重新导入；`checkV2Dirty` 使用只读连接，支持 manifest 回退。

新增回归：`tests/v3-store-consistency.test.mjs`（5）、`tests/v3-backup.test.mjs`（8）、`tests/v3-migration-remediation.test.mjs`（11）；全量 **346/346**。

独立验证（`verify-b1`，临时目录复现，不改仓库/live）结论：S1/S2/S3/S4 均 CONFIRMED FIXED，无 P0/P1 阻断；额外探测了 8 并发 token commit、混合 commit/rollback/purge、两实例/子进程 heal 竞争 2183 轮、40 次并发备份、6 类坏备份恢复、迁移崩溃修复等。复核后已修其 P2/P3 建议中的：profile 文本变更旧 active key（Finding 9）、`readCurrent` retention 重试（Finding 2）、staging PID 复用年龄上限（Finding 3）、`setCurrent` 事务化（Finding 5）、协调 meta 参数提前校验（Finding 13）、最新 v2 备份保留（Finding 8）。

仍记录但不阻断 B1 的遗留（均为 P2/P3，建议 B6 前处理或明确文档）：

- `restoreBackup` 只串行化本实例；无跨进程独占 guard（当前无生产调用，JSDoc 已注明离线/串行操作）。
- 一个损坏的非当前历史 generation 会让后续备份校验失败直至 retention 清掉（fail-safe；可考虑跳过/隔离并警告）。
- `__testHooks` 仍在 `migrateV2Store` 签名中（仅内部测试用，不经用户/模型输入可达）。
- 损坏/不完整备份目录清理、`writeV2Backup` 手写快照的 hash 回退等小边界；Node 22 的 `readOnly`/`VACUUM INTO` 行为需 CI 实跑（当前本机 Node 26.15）。
- live 自动路径的暂停/冷备份仍待用户确认；本轮未改 live 配置或 live 数据。

### B2 — 隐私 / 遗忘 / 注入 / 入口（2026-12-15，提交 `2b4312c`、`5cc39a1`、`634caa5`）

已完成 P1–P4、R1–R2、U1：

- **P1 token 隐私**：`handleUserMessage` 在意图判断前剥离 `<private>`，统一经 `issueCaptureIntentToken`；`Repository.issueCaptureRequest` 防御性剥离且只接受从公开文本派生的 hash；`Coordination.issueToken` 永不写 `messageText`，`consumeToken` 删除 messageText 子串回退；token meta 不再存 `phrase`（只存 source/strong/pattern/lang）。`open()` 清理 legacy `tokens.messageText`（短 busy_timeout、`secure_delete`、可重试 pending 标记 + 后续一次 checkpoint/VACUUM），避免长时间阻塞又不会遗留原始字节。
- **P2 purge**：`/memory purge <text>` 先解析已知对象 id，否则走 text purge（runtime 也在 objectId not-found 时回退 text）；`rawOutputSummary` 改为 `{redacted,length,sha256,privateSpansRemoved}` 不再落原文；旧截断草稿按 2000/120 字符前缀 + hash 清理；residue 诚实报告（当前库残留不再返回 ok:true）。
- **P3 forget/suppress**：默认 forget = tombstone + suppression；显式 `archive` 仅保留（不写 suppression，但默认检索隐藏）；`/memory forget`、`forget_memory`、bridge、runtime、UI 默认均为 suppress。`hiddenRecordIds` 统一计算 tombstone/suppressed 记录、目标根 L1 与后代；索引 schema v2 增加 `hidden` 列（旧索引自动重建），SQL+JS+search 后过滤三层一致；`status:'all'`/`scope:'all'` 不可绕过模型工具；`getMemory` 过滤隐藏 children/证据；共享根的健康 sibling 不被误隐藏（按 suppression `createdRevision` 只传播到此后新建的复活记录）。自然语言“不要记这个”走 `forgetFromMessage`（id→文本→sourceRef；定位不到只写 hash/sourceRef suppression），不签 token；嵌入否定（“请记住：不要…”）仍按强记住请求处理。
- **P4 缓存失效**：`privacy_epoch` 随 forget/archive/`forgetFromMessage`/purge 在同一个 commit 内原子写入；`runtime.getPrivacyEpoch/syncPrivacyEpoch` 清理 `snapshotCache`、pins、latest；adapter 每次 text 读 epoch，变化时清 `state.snapshots`、跳过 cooldown、forceRepin 当前修订并返回 ''，下一次返回干净快照；正常提交不变 epoch、不破坏 pin。`rollback` 也保留 suppression/tombstone 覆盖并 bump epoch，防止 rollback 复活被遗忘内容。
- **R1 注入**：有 sessionId 的 `getSnapshot` 只读 `snapshotCache`（miss→null，不再回退 latest）；`refreshSnapshot(sessionId, options)` 接收完整 adapter options，cwd 覆盖 stored workspace/project root；新会话 pin 当前修订；`ensureSessionSnapshot` 按 `(revision, scopeSig)` 缓存；`setSessionScope` 失效缓存并触发 scope 刷新；adapter scope 变化不再返回旧 scope 文本；`/memory refresh`、bridge refresh 透传 scopeCtx。冷启动无 cwd 时先 pin 当前修订的 global-only 快照，cwd 出现后同 pin 重算 scoped 快照。
- **R2 scope**：`remember`/`save_memory` 工具与 bridge 从 `scopeCtx`/sessionContexts/cwd 为 workspace/project 补 path/remote；显式值保留，无法解析时 `invalid-scope` 拒绝且不落库。
- **U1**：注册 `/remember <文本> [--global|--workspace|--project]`，直接写 primary L1（用户来源、剥离 private、operator generatedBy、不需要 token）；bridge remember 与 `/remember` 共享 `writeRememberEntry`；面板 L1 页新增“记住此条”输入+按钮，调用 bridge `remember`、刷新列表与概览；`audit:wiring` 违规 11→3（剩余为 U2 的 `patch.usage`/`patch.model` 与对应 fixture）；`/remember` 文案不再指向不存在入口。

新增/更新回归：`tests/v3-privacy-loop.test.mjs`（7）、`tests/v3-runtime-injection.test.mjs`（10）、`tests/v3-remember-entry.test.mjs`（7）、`tests/v3-b2-followup.test.mjs`（10）、v3-ui/tools/bridge/capture/dream-runner/store/lifecycle 预期更新。全量 **382/382**。

独立验证（`verify-b2`）：P1 部分、P3 部分、R1 部分、P4 部分均先发现新问题；`634caa5` 已修并被复跑脚本确认：

- token meta phrase 泄漏（secret 进 DB/WAL/备份）→ 已改只存非敏感分类；
- legacy scrub 在读者存在时阻塞 open ~21s 且不再重试 → 短超时 + pending 标记重试，~105ms；
- 共享根 over-hide / getMemory children 泄漏 → 仅目标根 + 受控传播，children/证据过滤；
- 嵌入否定/EN unable 误判 → 最早强正例优先；真实负例仍通过；
- 宿主 cwd 迟到/切换被忽略 → adapter/runtime 合并当前 cwd 覆盖并触发同 pin 重算；
- rollback 复活遗忘内容 → rollback 合并当前隐私保护 + bump epoch，普通 rollback 仍恢复旧内容。

仍记录但不阻断 B2 的遗留（P3/文档）：

- README 命令表补 `/remember` 行归 U3（代码/工具提示/skill 已有）。
- `restoreBackup` 仍是 operator 显式离线恢复（不做隐私 overlay；被擦文本的备份会被 purge 删除，故正常路径无旧数据可恢复）。
- `audit:wiring` 余 3 条属 U2（复核 usage 形状），B5 处理。
- 冷启动无 cwd 时按当前修订 pin global-only 快照（计划原措辞“不 pin 占位快照”未采用）；cwd 一旦可知即同 pin 重算、无需手动 refresh。
- 真实 DSH 桌面/Web 视觉与实时 `/remember`、注入渲染仍待 B6 live smoke。

### B3 — 证据门控与复核（2026-12-15，提交 `318e78b`、`5ba7aa9`）

已完成 E1–E6：

- **E1 统一激活证据谓词**（`src/schema/invariants.js`）：`evidenceFor` 保留为展示/审计用；新增 `activationEvidenceForRecord`/`activationEvidence` 作为 L2/L3/L4 激活与 `validateStore` 的唯一谓词：L3 只沿 live `active` 的 L2 keys，L4 只沿 live active 且 primary-rooted 的 L3；only live、非 suppressed、primary 且非 untrusted 的 details 可投票；`statementSupport` 要求实质支撑（规范化包含，或 ≥2 个去停用词 meaningful units 且 statement 覆盖率 ≥50%），单个停用词/CJK bigram 不再过门；checkpoint-only、untrusted、checkpoint+unrelated primary 不激活；已被 superseded/expired/rejected/contested/tombstoned 的下层不再投票。L3 要求 derived keys 全 live active、`>= minL2Sources` 且来自 supporting primary evidence 的 primary source families ≥2。migration profile 的 `migrationAccepted`/`userAccepted` checkpoint key 仍可 active 但不计入 L3 主证据。
- **E2 primary 逐字 grounding**：`compaction-capture.js` 的 primary 候选除 quote 命中 shadowed message 外，content 必须是匹配消息规范化文本的连续子串且被 quote 覆盖，规范化长度 ≥6（`MIN_VERBATIM_CHARS`）；否则降级 checkpoint 并记 `downgradedCandidates` 审计。新 capture primary 带 `grounding:{kind:'verbatim',quoteHash}`；`validateStore` 对带 marker 的 captured primary 复验，同时祖父条款接受无 marker 的旧 live primary（现有 10 条为模型摘要，本轮不改 live）。capture prompt 改为要求 content 逐字、quote 覆盖，摘要只能进非证据 checkpoint；模板版本 `v3.1-capture.2`。
- **E3 L4 验证与情境身份**：模型 patch schema 删除 `validations`（create/update capability 不再可写；旧 artifact 中的 model validation 也不计数）；`context` 不再由模型自由填，`deriveExperienceContext` 由 supporting primary details 的 source families/scope 确定性派生；L4 自动 active 仅当 ≥2 个 live active、primary-rooted 的 derived L3 且 plugin-derived contextKey 有 ≥2 distinct；单情境 L4 进 review，`userAccept` 仅在结构 grounded 时可 active；operator-only `lifecycle.recordCapabilityValidation`（写 primary operator L1 + `{createdBy:'operator',evidenceDetailId,contextKey,outcome}`）可激活或降级，模型不能伪造；`hasCrossContextBasis`/generalize 选择/gate 使用同一谓词；`validateStore` 对 active L2/L3/L4 同样强制。`validateStore` 对 stored context 不一致只警告（决定一律重算派生 context）。
- **E4 保护记录/接受规则**：`pin` 从模型 `create_key` 可写字段移除（带 pin 的模型 op 成为 per-op reject `pin-not-writable`，不影响同批其他 op）；operator pin 仍保留。`isProtectedRecord`（pin/userAccepted/trusted）在 update_key/update_experience/update_capability 强制：语义内容变更必须 review（`protected-update`），`userAccept` 可作为显式确认；accepted L3/L4/key 持久化 `userAccepted/acceptedBy/acceptedAt`（schema 校验，transfer import 清除）；非语义元数据/证据更新仍可自动。低置信 L3/L4 create 改为自动存为 inert candidate（`candidateReason: insufficient-evidence`，不产生 pending review 死路）；削证据的 update 为 per-op reject (`l3/l4-evidence-regression`)；低置信 transition 明确 `insufficient-evidence`；`acceptProposal` 返回 `insufficient-evidence`/`unacceptable-op-indexes` 而非 `nothing-acceptable`；review 记录 `acceptableOpIndexes`/`notAcceptableOpIndexes`，UI/`/dream review` 标注“可接受/证据不足不可激活/受保护记录”，accept 不可接受时明确报错。
- **E5 pending barrier + cursor**：任一 stage `awaiting_review` 在所有 autoMode 停止后续 stage（统一 barrier），review `baseRevision` 保持 current、accept 可用、下游不会把混合批次弄 stale。review artifact 保存 `inputIds` + `opInputs`（按 stage derivedFrom 映射）；cursor 只推进不被 pending ops 引用的 inputs，pending inputs 留待处理；material/runStage 不再重提 held inputs；accept 在成功后标记 accepted inputs 已处理，非 stale reject 标记 pending inputs，stale reject 保留 inputs 以便下一轮重提；partial accept 仅标记已接受。自动门在存在任何未决 pending review（含 stale）且其有可接受 op 时优先返回 `pending-review`（先于 no-new-input/material），un-acceptable review 不冻结自动运行；`status()` 暴露 `pendingReviewCount/actionablePending`。
- **E6 feedback 级联**：`useless/expired/corrected` 使目标降级并沿 derivedFrom 反向依赖闭包把 active 下游（key→L3→L4 传递）标 `contested` + `needsReview` + `cascadeRootId/Layer/Depth` 审计，写入 feedback L1 的 `cascadedIds/cascade`；不删记录、不影响无关 sibling、protected 仍为安全降级；`useful` 只写 verifiedAt/lastValidatedAt，不级联不复活。注入/L4 证据自然排除 contested。

新增/更新回归：`tests/v3-evidence-adversarial.test.mjs`（13）、`tests/v3-review-protection.test.mjs`（14）、`v3-b3a-followup.test.mjs`（9）、`v3-b3b-followup.test.mjs`（19），以及 v3-dream-core/runner/e2e/capture/lifecycle/migration/bridge/ui/retrieval/b2-followup 等预期更新；最终全量 **490/490**（109 v2 + 381 v3）。`audit:wiring` 0。

已记录设计取舍/待复核：

- 旧 live captured primary 无 grounding marker 仍被 validator 接受（仅无法从新 capture 路径产生无 marker primary）；新路径严格逐字。
- stored context 不一致在 validateStore 仅 warning，不报 error（旧/手写 fixture 可验证），但所有激活/L4 判定使用重算派生 context，不能靠伪造 stored context 激活。
- operator validation 已提供 `/memory validate` + bridge `capabilities.validate` + L4 详情二次确认 UI（`771e38d`）；程序化 helper 仍是最底层实现，不暴露为模型工具。
- B3-B 的 pending barrier 使 balanced 在混合批次不再自动跑后续 stage（预期变化）；conservative 模式下低置信 create 仍可能以 review 形式出现，接受后只落 candidate，不 active。
- B3-A 的 feedback 级联在 B3-B 扩展为完整传递闭包与审计；`useful` 不自动升级。
- `verify-b3a`/`verify-b3b` 的 P1/P2 findings 已由 `3f6ef70`/`ff3b973` 修复，新增回归；真实 DSH live smoke 与真实模型 eval 仍未跑（B6，需用户批准）。

### B4 — 捕获与调度恢复（2026-12-15，提交 `d0c71ca`、`800a0b5`、`f35764e`）

已完成 C1–C4：

- **C1 原子 once-only capture**：`Repository._commit` 新增同步 `coordinationWrite(coord, ctx)`，在 CAS 后、token consume/publish/setCurrent 前执行；`Coordination.claimCompaction` 用 `INSERT … ON CONFLICT DO NOTHING` 在同一 SQLite 事务内 claim ledger。候选/fallback 路径均使用该 hook；并发/跨进程 capture 只产生一条 L1、一个修订、一个 ledger winner，loser 返回 `duplicate`，不改 job/ledger/staging；commit 失败回滚 claim/token/staging。空结果（no-candidates/no-summary/suppressed-summary/all-suppressed）不再消费 ledger，改为可重试 `capture_pending`（N1 修复）；legacy NULL-detail ledger 可被真实 commit 接管。
- **C2 capture_pending 重试/历史补提**：新增 `retryPendingCaptures`/`runtime.backfillCaptures`（默认 dry-run，显式 confirm 才写）；无模型/失败写 checkpoint + `capture_pending` job（scrubbed `retryInputs`），重试成功后追加新的 primary L1（旧 checkpoint 不可变，`corrects`+`source.replacesDetailId`/`capturedFrom` 关联），CAS 更新 ledger/job；预算/maxAttempts/backoff/nextRunAt/legacy maxAttempts=1、suppression/tombstone/private 不复活、并发重试一次成功、missing inputs 诚实报告均已测。B5 已补 `/memory backfill-captures` 命令、bridge `captures.backfill`、UI 预览→显式确认入口。doctor/runtime health 现在显示持久 capture job 计数（total/captured/pending/failed/legacyPending/checkpointOnly/nullDetailLedger）与最后错误（重启后仍可见）。
- **C3 catch-up 全量/持久游标**：移除默认 100 会话截断；`maxSessions` 只作显式分页；`capture_cursor:catchup:<source>` 持久 scanned-id pass 游标 + 每会话 watermark，支持 sessionQuery/sessionPersistence（无序）分页与重启续扫；101 会话最旧 compaction 可恢复、重复调用幂等；瞬时读错误不再被标记为已扫描，下次重试（N2 修复）。
- **C4 调度恢复/lease/再武装**：`worker_<pid>` 与 `dream-runner:<pid>:<nonce>` 均按 `pidAlive` 判断；dead pid 即使 lease 未过期也立即 requeue，live 不抢；queued job 是可执行工作，tick/manual 优先 claim 现有 queued job（不再永久 `active-jobs`）；running job 在 heartbeat 同步续 lease（默认 60s heartbeat/10min TTL），长阶段不被误抢；锁/lease 丢失 `dream-lock-lost` 安全中止、不提交不覆盖；`freshIdleSignal` 只由新捕获 L1 或显式反馈再武装，普通 activity 只延后 idle；blocked_no_model/paused_budget/skipped/仅执行非 integrate 的 queued cycle 不再消耗 fresh 再武装（N3 修复）。

回归：`tests/v3-capture-recovery.test.mjs`（19 条含并发/空结果/重试/catch-up/health）、`tests/v3-scheduler-recovery.test.mjs`（9 条）、v3-capture/dream-runner/dsh-events 更新。独立 `verify-b4` 在干净 worktree 复核：C1 跨进程并发 10/10 一次写入、C2 重试/预算/抑制/跨进程、C3 101 会话/分页/重启、C4 真实子进程 SIGKILL 后一 tick 恢复/lease/再武装均 CONFIRMED；发现的 P3（空结果抢占 ledger、瞬时读错误游标、fresh 被空 cycle 消耗）与 doctor 可见性已在 `f35764e` 修复。仍记录：retry job 未加 worker lease（可能重复模型调用但只一个 commit）；restore 等 B1 遗留不变。

### B5 — 入口/UI/文档（2026-12-15，提交 `0e591a7`、`771e38d`、`1969aed`）

- **U2 复核用量/旧值/pin 注入卡**：复核页与 `/dream review` 改为从 `artifact.job`/`artifact.validation` 读取 usage/model/provider（不再读生产不存在的 `patch.usage`/`patch.model`），显示真实 in/out/total、缺失时诚实 `—`；pending update 展示旧→新字段 diff；injection card 显示实际 pinned snapshot/revision/scope 或明确“未 pin”，不把 latest 当 pinned；`/memory status` 同步；`src/review-view.js` 共享解析/格式化；`audit:wiring` 11→3→0。
- **B5 operator 入口**：`/memory backfill-captures [--confirm] [--limit N] [--id ...]`（dry-run 列表 + 显式确认，bridge `captures.backfill`，设置页预览→确认 UI）；`/memory validate <capabilityId> <l3Id> <success|failure> [--note]`（调用 operator-only `recordCapabilityValidation`，bridge `capabilities.validate` + L4 详情 arm→confirm UI；不是模型工具）；`/memory pin <id>` / `/memory unpin <id>`（仅 active L2–L4，operator helper，命令入口；无 UI）；证据诊断 `buildEvidenceDiagnostics` 改用真实激活谓词/派生 context/operator validation/真实 `selectStageInputs`，client 证据门槛卡显示“满足证据的 active L3/总 L3、派生情境、operator 验证”等诚实计数。
- **U3 文档**：README/BUILD-CONTRACT/spec-freeze/ADR-001/002/003/EVALUATION/M0/UI/MIGRATION 已按 `f35764e` 代码基线最终同步（490/490、audit 0、B6/live/eval 未做、v3.0.0 未发布）；`tests/README` 与验收矩阵由 lead 更新。

当前全量回归 **490/490**（109 v2 + 381 v3），`audit:wiring` 0，`git diff --check` 干净。

### B6 — 独立验收与发布门禁（2026-12-15）

- **独立黑盒验收（`verify-final`，完成）**：干净 worktree `f35764e` 上 163/163 公开入口检查 PASS；`/remember`、`/memory` 全部子命令、bridge 17 actions、`/dream status|now|review|apply|reject|rollback`、migration/export/import/backup/restore/evidence/operator 入口均通过。A/B/C/D/E 组 PASS；F2/F3/F4/F6 PASS；F1（live settings.mutate）与 F5/G3（视觉/键盘）仍待用户。结论：B1–B5 代码整改 **ACCEPT**，无 P0/P1 实现阻断。
- **隔离真实 DSH smoke（`smoke-isolated`，完成）**：DSH 0.3.0-rc.2 安装包 runtime + 活动槽位 0.3.0-rc.1 两套临时 HOME/profile、真实 `commands.execute`/bridge/HTTP；`/remember`（含 `<private>` 剥离）、status/doctor、feedback 负例、forget suppress/archive、purge 文本、export/import、refresh/pin、bridge 鉴权/CSRF/overview、settings.save、maintenance.scan、dream blocked_no_model 均通过；无真实模型调用/费用，临时服务已停止。证据 `/tmp/dsh-smoke-v3-20261215-evidence/SUMMARY.md`。
- **隐私红队（`verify-privacy` 两轮，完成 → 已修）**：第一轮 3 P1（否定极性、forget capability 破坏 L3 invariant、operator 验证证据 L1 残留）+ 5 P2 + P3 由 `8a1f60e` 修复；独立 recheck 发现的残余 P1（禁止/避免等否定词按总计数而非子句作用域、lexicon 变体）与 P2（混合大小写 `<PRIVATE>` 进入 v2 迁移备份）由 `5593b84` 修复；`v3-privacy-followup` 现 13 条回归，复跑绕过样例均拒绝。
- **测试运行器稳定性**：macOS 偶发 libuv threadpool teardown 卡死（490/490 后 exit 137）；`tests/run.mjs` 改为父进程包装器，检测全绿 summary 后 5s 宽限强杀卡死 child 并返回 0，失败/早退仍非零；`node tests/runner-self-test.mjs` 8/8；负载下多轮全绿。
- **B6 eval harness**（`aa0b40e`）：`scripts/eval/run.mjs` 默认 dry-run、零网络；fake-model 17 PASS + real-model-batch SKIP；真实模型路径仅在 `--real-model` + 显式 provider/model + `DSH_EVAL_ALLOW_REAL_MODEL=1` + transport 全部具备时可用，无默认模型/费用。`docs/v3/eval-protocol.md` 含协议/模板/估算（2–6 calls，约 15k–40k input / 4k–12k output，硬上限 6 calls/120k tokens）。

**剩余（必须由用户/真实环境完成，未伪造）**：真实 live DSH 桌面/Web 视觉、键盘/窄屏（F1/F5/G3）；真实 `/compact` 事件顺序、sessionQuery 形状、tokenMeter 精确计数；真实模型 eval（需你批准 provider/model/费用并填 `docs/v3/eval-baseline.md`）；发布 v3.0.0 前最终视觉签收。当前全量 **506/506**，`audit:wiring` 0；本机 live 数据与自动路径未改，未推 GitHub。

---

### 附：复核使用的复现位置（本机临时目录，不入库）

- 存储：`/tmp/audit-store/repro-claim1.mjs`、`repro-claim2*.mjs`、`repro-claim3*.mjs`、`repro-backup-collision.mjs`、`repro-claim13*.mjs`。
- 证据：`/tmp/audit-gates/repro-core.mjs`、`repro-capture.mjs`、`repro-runner.mjs`、`repro-reach4.mjs`、`repro-accept-l3.mjs`、`repro-missed.mjs`。
- 注入：`/tmp/dsm-audit/injection-harness-v2.mjs`、`scope-after-cache.mjs`、`static-checks.mjs`。
- 捕获/调度：`/tmp/audit-trigger/repro-11a*.mjs`、`repro-11b.mjs`、`repro-11cd.mjs`。
- 隐私：复核脚本由审计 agent 在临时目录运行；关键断言已转述到 §3.3。
