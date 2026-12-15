# v3 验收矩阵（功能—公开入口—可观察结果）

> 日期：2026-12-15
> 基线：`main` @ `4437886`（整改轮 B0 开始前）
> 配套：[整改计划](../plans/2026-12-15-v3-audit-remediation.md) · [防复发策略](../plans/2026-12-15-v3-anti-regression-strategy.md)
> 用途：这是本整改轮判断“功能可用”的唯一验收清单。**一行没通过，不算完成**；不接受“源码里有/handler 存在/单测过了”作为完成证据。

## 状态图例

| 状态 | 含义 |
|---|---|
| ✅ | 已从该公开入口实际操作并通过，记录了日期、证据（命令输出/bridge JSON/截图/测试名） |
| ⚠️ | 入口存在但已知缺陷（附带整改任务编号与审计 F/A 编号） |
| ❌ | 入口缺失或不可用（附带任务编号） |
| ❓ | 尚未独立验证（旧测试可能只覆盖内部 helper/辅助路径，不能当可用） |

**规则**

- 只有独立验收员（非实现者）按本矩阵操作后，才能把 ❓/⚠️/❌ 改成 ✅；改动时写日期与证据位置。
- 新增/修改任何公开入口（命令、按钮、工具、bridge 动作、设置项）时，必须在同一任务中同步这一行；没有行的入口不得合入。
- 状态为 ❓ 的行必须逐行处理：要么在 B6 前变 ✅，要么带明确任务编号进入已知缺陷。
- 自动验证的目标脚本：`npm test`（单元/契约）、`npm run audit:wiring`（静态入口/形状对账）、`npm run smoke`（待建立：临时 store 上走真实 `apply`/bridge/命令/工具的入口旅程）、真实 DSH smoke、真实模型 eval（用户批准）。

## A. 捕获与记住 L1

| ID | 功能 | 公开入口 | 期望可观察结果 | 验收方式（目标） | 当前状态 / 已知问题 |
|---|---|---|---|---|---|
| A1 | 用命令手动记住 | `/remember <文本>` | 命令被注册；写入一条 primary L1（用户来源、剥离 `<private>`）；返回 id 与修订；空内容/超长有明确错误。 | 命令注册测试 + handler 调用 + store/get 断言；smoke | ⚠️→B2：命令已注册并通过命令 handler/回归测试（`dsh-structured-memory-remember`），待 B6 真机 smoke（F12 / U1） |
| A2 | 用面板手动记住 | 面板“记住此条”按钮 | 点击后调用 bridge `remember`，刷新列表可见新 L1；错误可见；`<private>` 剥离。 | client 渲染真实 bridge 响应 + 点击触发 post + 刷新断言；smoke | ⚠️→B2：L1 页已加输入框+“记住此条”按钮，UI VM 点击测试通过；待 B6 真机视觉验收（F12 / U1） |
| A3 | 自然语言“请记住…” | 对话说“请记住：…”→ `captureRequestId` → `remember` 工具 | 明确请求签发 token，模型可凭 quote/messageSeq 写 primary L1；普通陈述/疑问/否定不签 token。 | 真实 `handleUserMessage` + tools.execute；`capture-intent` 负例 | ⚠️→B2/B3：误报（`"I can't remember this"`、确认疑问）已修；嵌入否定/真负例有回归；token 不存原文、remember 内容必须 ground 到绑定消息；待 B6 真机 smoke（F12 / F6） |
| A4 | remember 工具的门与证据 | `remember` 工具（`captureRequestId`、`quote`/`messageSeq`） | 缺失/过期/重放/跨会话/错 quote 一律 `not-user-request`；合法调用写入 primary L1；正文由用户原话支撑。 | 真实 tools.execute 负例 + 正向；内容 grounding 断言 | ⚠️→B3：令牌门已有测试；remember 正文 grounding（quote 覆盖/messageHash/quoteHashes）已强制，未 ground 返回 `content-not-grounded` 且不消费 token/不落库；弱支撑/CJK/英文/否定反例已修；待 B6 真机 |
| A5 | 作用域 remember | `remember` 工具 / bridge，`scope: workspace` 或 `project` | 记录带上当前 workspace/project 的 path，同一 scope 的会话能注入/检索到；无法解析时明确报错。 | tools.execute + 注入路径断言 | ⚠️→B2：工具/bridge 均从 session scopeCtx 补 path，无法解析时拒绝；有真实工具/bridge 回归，待 B6 独立验收（A4 / R2） |
| A6 | 压缩成功自动捕获 | DSH 压缩 → `capture-extract` → L1 | 成功压缩产生 primary L1（quote 对回 shadowed 用户/工具消息）；普通/失败压缩不写；捕获不阻塞压缩；模型超时/截断有重试或 checkpoint 兜底。 | 真实 compact 载荷/事件 + 真实模型边界响应（`stop_reason=max_tokens`/超时/坏 JSON）+ temp store | ⚠️→B4：逐字 grounding/截断前处理、失败 checkpoint 兜底、空结果不丢、并发一次写入均有回归；`verify-b4` 核心 CONFIRMED；真实模型截断/超时边界仍待 B6 真实模型 eval |
| A7 | 无模型/失败的兜底与重试 | 压缩 + 模型未配置/超预算/失败 | 保存 checkpoint 兜底（不是 primary）；配置模型/预算恢复后能重试成功补齐 primary；失败原因在 health/doctor 可见；旧 checkpoint 保留。 | 模拟无模型 → 配置 → 重试；job 状态断言 | ⚠️→B4：`capture_pending` 可重试（attempts/nextRunAt/backoff/budget/maxAttempts；legacy 1 次），旧 checkpoint 保留并关联新 primary；`runtime.health.capture`/doctor 显示 pending/failed/legacy/lastError（重启后仍可见）；`/memory backfill-captures` dry-run+显式 confirm；live 10 条需 operator 确认后 backfill（B6） |
| A8 | 同一压缩捕获幂等 | 同一 `(sessionId, compactionId)` 重复/并发触发 | 只产生一条 L1、一个修订、一次 ledger；重复方返回 duplicate；ledger 指向获胜 detail；token/预算不重复消耗。 | 顺序重复 + 并发/staggered capture 测试 | ⚠️→B4：ledger claim 在 commit 事务内；跨进程/同进程并发 10/10 一胜一 duplicate、一 L1/一修订；失败回滚 claim/staging；空结果不再抢占 ledger；`verify-b4` CONFIRMED；模型调用仍可能重复（无 pre-model lease，P3 已知） |

## B. 检索、注入与会话 pin

| ID | 功能 | 公开入口 | 期望可观察结果 | 验收方式（目标） | 当前状态 / 已知问题 |
|---|---|---|---|---|---|
| B1 | 新会话首轮注入 | 新开会话，`systemPrompt.context` / 注入预览 | 首轮即包含 global + 当前 cwd 对应的 workspace/project 项；pin 为当前修订；不出现旧快照。 | 真实 `apply()` 注册的 context → `adapter.text()` → `plugin.getSnapshot` 测试 | ⚠️→B2：真实 `applyV3`→context 路径测试通过：冷启动不落 old latest、cwd 首轮含 workspace/project、pin 当前修订；首次调用按契约可返回 '' 后下一次返回；待 B6 真机 smoke（F9 / R1） |
| B2 | 外部提交后新会话 | 另一进程/路径提交新修订后开新会话 | 新会话看到当前修订（新内容）并 pin 当前修订；不是上一次缓存。 | 两个 Repository/子进程写 + 真实注入路径 | ⚠️→B2：真实路径回归通过（外部提交→新会话 pin/内容为当前修订）；待 B6 独立验收（F9 / R1） |
| B3 | 会话内 pin 稳定 | 同一会话多轮注入 | 运行中注入文本不因后台 dream/外部提交变化；下一会话或显式 refresh 切新修订；pin 变化可观察。 | 真实注入路径 + 外部提交；pin 断言 | ⚠️→B2：真实路径 pin 稳定性/刷新测试通过；cwd 变化会触发同 pin 重算；待 B6 独立验收（F9 / R1） |
| B4 | recall / get 检索与过滤 | `recall_memory` / `get_memory` 工具；`/memory recall`、`/memory get` | 按层/scope/sessionId/status 过滤正确；总能读到最新修订并标注 `newerThanPin`；默认不返回已忘/已抑制对象；证据链可追溯。 | 真实工具 execute + 命令 handler + 与 FTS 一致性测试 | ⚠️→B2：默认 recall/get/search/injection 隐藏 tombstoned/suppressed 目标/根/子孙，索引 v2 hidden 列三层一致，模型 `status:'all'`/`scope:'all'` 不可绕过；共享根健康 sibling 不误伤；有真实工具/命令回归；待 B6 live 入口 |
| B5 | 手动刷新注入 | `/memory refresh`、面板刷新 | 重新解析当前 scope（cwd/workspace/project）并生成当前修订快照；更新 pin/缓存。 | 命令 handler + 真实 adapter 路径断言 | ⚠️→B2：命令与 bridge refresh 均透传 scopeCtx 并重算当前修订；有真实路径回归，待 B6 验收（F9/A4 / R1） |
| B6 | 注入预算与计数 | 面板注入配额卡；上下文实际文本 | 12 KiB 总预算 + 每层上下限/空层出借/完整对象截断；shown/total 与真实文本一致；中文 token 估算口径可见；真实 tokenMeter 偏差记录。 | 检索预算测试 + 真实 DSH tokenMeter 对照 | ⚠️ live 观测 45/46、usedBytes 11,561；真实 tokenMeter 未验证（M0） |
| B7 | 遗忘/擦除后不再注入 | forget / suppress / purge 后，已 pin 的旧会话再次注入 | 不手动 refresh 也不再出现被忘/被擦内容；缓存与 pin 失效（隐私例外）；其他实例同样生效。 | 真实注入路径 + 缓存失效测试 + raw-byte 扫描 | ⚠️→B2：privacy_epoch 随 forget/purge/rollback 原子写入，runtime/adapter 检测后清缓存并强制重 pin 当前修订；同 runtime/第二 runtime/独立进程回归通过；待 B6 真机验收（F10d / P4） |

## C. 梦境与复核

| ID | 功能 | 公开入口 | 期望可观察结果 | 验收方式（目标） | 当前状态 / 已知问题 |
|---|---|---|---|---|---|
| C1 | 手动运行梦境 | `/dream now`、面板“立即运行梦境”、保存后运行 | 有可处理输入时创建作业/修订；阶段状态、跳过原因、错误可见；无新内容不调用模型；有 pending 时提示确认。 | 命令 handler + bridge + runner 集成；smoke | ⚠️→B3：证据门控/复核修复完成（E1–E6）；balanced 遇 pending 统一停止后续 stage，auto gate 先报 pending-review；有 runner/e2e 回归；真实模型边界与真机 smoke 待 B6（F4–F8） |
| C2 | 查看复核与用量 | 面板复核页、`/dream review <id>` | 显示 ops、validator verdict/原因码、模型/usage/baseRevision；usage 显示真实 `in/out`，不是 `—`；stale 明确标注。 | 真实 runner artifact → bridge → client 渲染；命令 handler 输出 | ⚠️→B5：从 `artifact.job`/`artifact.validation` 读真实 model/usage（in/out/total），缺失时诚实 `—`；pending update 显示旧→新 diff；stale 标注；`audit:wiring` 0；待 B6 真机视觉 |
| C3 | 复核接受/拒绝/部分处理 | 面板按钮、`/dream apply`、`/dream reject` | 只提交待确认 ops；全部接受/部分接受/拒绝/关闭 stale 都能走通；低置信候选给出明确不可接受原因；混合批次不被同 cycle 下游提交弄 stale；输入不丢失。 | 真实 runner 混合批次 + 真实 bridge 路由 + UI 点击；负例 | ⚠️→B3：统一 barrier（pending 后不跑下游、review 保持 current）；低置信为 inert candidate/明确不可接受错误；userAccepted 持久化并保护；accept/reject/partial/stale 的 cursor 输入处理与重试回归；UI/命令标注可接受性；待 B6 真机验收（F8/A8 / E4、E5） |
| C4 | 回滚 | `/dream rollback <id>`、面板回滚 | 回滚生成新修订（不复用旧号）；后续写入不撞号；旧 baseRevision 提案全部 stale/不可接受。 | 命令/bridge + store 断言 | ⚠️→B3/B4：rollback 隐私 overlay+bump epoch、legacy 不可修复 store 回滚修复、review lock 串行化；有 runner/store/命令回归；真实面板 rollback 待 B6 视觉验收 |
| C5 | 用户反馈与传播 | 面板反馈按钮、`/memory feedback`、`feedback` bridge | `useful` 标 verified；`useless/expired/corrected` 使目标降级并把下游 active L3/L4 标 contested/不可注入；有审计；不物理删。 | 真实 bridge/命令 + store/注入断言 | ⚠️→B3：feedback 沿 derivedFrom 传递闭包降级 active 下游为 contested+needsReview 并写 cascade 审计；unrelated sibling 不动；useful 不级联/不复活；有 lifecycle/注入回归；待 B6 独立验收（F7 / E6） |
| C6 | L4 泛化与验证 | `/dream now generalize`、复核页 | 自动 active 仅当 ≥2 个真实不同情境的 active/primary-rooted L3，或插件/operator 签发的成功验证；模型自填 validation 不计；context 身份不可由模型伪造。 | runner + validators 反例；真实 artifact 审查 | ⚠️→B3：model validations schema 拒绝/不计数；context 由 primary evidence 派生；auto active 仅 ≥2 个 live active/primary-rooted derived L3 且 derived context distinct；单情境 review/userAccept；operator helper 写 primary 证据签名；candidate 不可 promotion/generalize 不可解锁；有对抗回归；待 B6 独立验收（F4/A2 / E3） |
| C7 | 证据门槛诊断 | 面板“为什么 L3/L4 还是 0”卡、概览告警、运行 toast | 显示 primary/checkpoint、primary-rooted L2、来源族、L3/L4 门槛与跳过原因；与实际 store 一致。 | 真实 bridge → client 渲染；与 `evidence` 诊断断言 | ⚠️→B5：诊断改用真实激活谓词/派生 context/operator validation/真实 `selectStageInputs`；claimed context 与 model validation 不再误报 ready；client 卡片显示“满足证据 active L3/总数、派生情境、operator 验证”；有 bridge/UI 测试；待 B6 live 数据核对 |

## D. 自动调度与补录

| ID | 功能 | 公开入口 | 期望可观察结果 | 验收方式（目标） | 当前状态 / 已知问题 |
|---|---|---|---|---|---|
| D1 | 空闲自动梦境门控 | 自动（无手动入口），`/dream status`、面板状态卡 | 空闲 ≥10 分钟、无 running agent/lease、无排队阻塞、冷却/日上限/预算生效；一个空闲期最多一个 cycle；只有新捕获 L1 或显式反馈才重新武装。 | 模拟时钟 + 真实 scheduler + 真实 runner；状态断言 | ⚠️→B4：再武装改为持久 seenDetailIds（新 L1/显式反馈）；普通 activity 不 re-arm；blocked_no_model/paused/skipped 不消耗 fresh；queued job 可执行；有 scheduler 回归；真实宿主 `agent/turn-stopping` 待 B6 live |
| D2 | 梦境崩溃后自动继续 | 作业 running 时进程退出 → 重启/下一 tick | 过期或 dead worker 的作业被回收为可执行并被自动 claim；不重复应用；不永久停在 `active-jobs`；live worker 不被抢。 | 模拟崩溃/failpoint + 子进程/pid 测试 | ⚠️→B4：worker 两种格式均按 pidAlive；dead pid 即使 lease 未到期立即 requeue；live 不抢；queued job tick/manual claim；heartbeat 续 lease；锁丢失安全中止；真实子进程 SIGKILL 一 tick 恢复由 `verify-b4` CONFIRMED；待 B6 live crash smoke |
| D3 | 离线期间压缩补录 | 启动时 `startupCatchUp`（sessionQuery/sessionPersistence） | 离线期间成功压缩能在重启后按 compactionId 补录；不重复；服务缺失时 doctor 标 `catchup-unavailable`；会话多于此前的 100 也能补。 | 假 sessionQuery + 真实 capture 模块；>100 会话测试；真实 DSH 服务形状 | ⚠️→B4：默认不再 100 截断；持久 cursor/watermark 支持分页/重启/unordered persistence；101 会话最旧可恢复且幂等；`verify-b4` CONFIRMED；真实 DSH session service 形状待 B6 live |
| D4 | 模型恢复后的捕获补齐 | 无模型/超预算/失败时写入 checkpoint，之后配置模型或预算恢复 | 失败可重试（有次数/预算/退避）；成功后追加 primary L1 并关联旧 checkpoint；不重复；suppression/private 不复活。 | 失败→重试集成测试；operator backfill 入口测试 | ⚠️→B4/B5：`retryPendingCaptures`/`/memory backfill-captures` dry-run→显式 confirm、bridge `captures.backfill`、UI 预览→确认；旧 checkpoint 保留/关联、CAS ledger、预算/次数/退避/幂等/抑制/private 回归；live 10 条 pending 需用户确认后 operator 显式 backfill（B6） |

## E. 命令、遗忘与隐私

| ID | 功能 | 公开入口 | 期望可观察结果 | 验收方式（目标） | 当前状态 / 已知问题 |
|---|---|---|---|---|---|
| E1 | 状态与诊断 | `/memory status`、`/memory doctor`、`/dream status` | 返回当前修订、层计数、迁移/健康状态、可操作建议；不泄漏未审阅 L1；损坏/缺服务有明确诊断。 | 真实命令 handler 输出断言 | ✅ 独立 `verify-final` 通过真实命令 handler 验证 status/doctor（ok:true、invariants/index/coordinator/backup/capture、capture 计数）；不泄漏未审阅 L1 |
| E2 | 普通归档/忘记 | `/memory forget <id>`、面板归档、`forget_memory` 工具 | 从默认检索/注入/recall 中消失；按定稿语义写抑制（计划 §4.6 默认 tombstone+suppression）或明确 archive 仅保留审计；仍可 operator 查看审计，不物理删。 | 命令/tool/bridge + 检索 + 捕获重抽 + 注入断言 | ⚠️→B2：默认 suppress，显式 archive 仅保留；默认 recall/get/search/injection 隐藏 target+roots+descendants；共享根健康 sibling 不被误隐藏；有回归，待 B6 独立验收（F10c / P3） |
| E3 | 抑制重抽取 | `/memory forget <id> suppress`、面板“抑制重抽取”、工具 `suppress` | 写 suppression（hash/sourceRefs，不存敏感正文）；后续 capture/dream 不复活；默认检索中 L1 root 也不出现。 | 检索/捕获/dream 负例 + 命令入口 | ⚠️→B2：suppression 写入含 createdRevision；默认检索 L1 root 隐藏；捕获/dream 负例通过；待 B6 验收（F10c / P3） |
| E4 | 按文本隐私硬擦除 | `/memory purge <文本> --confirm` | 按正文匹配删除相关对象/候选/索引/缓存/草稿/备份；返回真实 removed/residue；找不到时明确 not-found；历史代同样清除。 | 真实命令 handler + raw-byte 全扫 + 历史代/备份/草稿断言 | ⚠️→B2：命令先解析对象 id，否则按文本；两种真实命令路径通过；截断草稿/备份/旧代清理与诚实 residue 回归；待 B6 独立验收（F10b / P2） |
| E5 | 按对象隐私硬擦除 | `/memory purge <id> --confirm`、面板两步确认 | 删除对象及下游、历史代、索引、dream/capture 产物、备份；清空 pin/snapshot 缓存；`residue:[]` 只在无残留时返回；审计只留哈希。 | bridge/命令/UI + raw-byte 全扫 + 缓存失效断言 | ⚠️→B2：purge 清旧代/备份/草稿/索引并 bump epoch，缓存/pin 失效；有 raw-byte 与缓存回归；待 B6 独立验收（F10d / P2、P4） |
| E6 | 说“不要记这个” | 对话自然语言 | 写 suppression / 给出下一步提示；绝不签发 remember token 或写入 L1。 | 真实 `handleUserMessage` 断言（无 token、有 suppression） | ⚠️→B2：按 id/文本/sourceRef 定位并写 suppression，不签 token；嵌入否定（“请记住：不要…”）仍签 token；真负例不签 token；有回归，待 B6 验收（F10c / P3） |
| E7 | `<private>` 全程剔除 | 所有写入/检索/导出/提示/备份路径 | `<private>…</private>` 原文与其派生敏感哈希不进入 store/FTS/导出/提示/工具返回/token 账本/备份；纯私密内容拒存。 | 各入口 + raw bytes（coordination.db、备份）扫描 | ⚠️→B2：token 不再存 messageText/phrase，哈希仅派生自剥离文本；coordination.db/备份/WAL raw-byte 扫描通过；legacy messageText 清理带重试；待 B6 独立验收（F10a/A7 / P1） |

## F. 迁移、设置与数据管理

| ID | 功能 | 公开入口 | 期望可观察结果 | 验收方式（目标） | 当前状态 / 已知问题 |
|---|---|---|---|---|---|
| F1 | 保存设置（每类字段） | 面板设置卡 → “保存设置”；配置文件 | 只提交 diff；每个可编辑字段经 DSH `settings.mutate` 真正保存；重开/重启后保持；非法值有提示。 | 真实宿主 settings.mutate + bridge/UI 测试；live DSH smoke | ❓ 字段 `.volatile()` 修复（`7cf48ff`）需真实宿主验证；之前保存不可用属同类低级 bug |
| F2 | v2 迁移（向导/命令） | 面板迁移向导、`/memory migrate --confirm` | 迁移前备份 v2；迁移不改 v2 原文件；L1/L2 全量对账；迁移元数据与内容同一事务；崩溃后可恢复；完成后立即看到四层数据与注入。 | 真实 v2 fixture（22 会话/33 画像点）+ 崩溃/重试 + 真实入口 | ⚠️→B1：S4 修复已实现并有回归（meta 同事务 + manifest 修复、fingerprint 复核、reconcile 接线）；S2 heal 已加锁；待 B6 独立入口验收（F13 / S4、S2） |
| F3 | v2 变更后重新导入 | 面板“重新导入 v2 差异”、`/memory migrate --confirm`/reimport | dirty 检测正确；仅 title/category/files/updatedAt 变化也能导入（不能被 content-derived ID 丢弃）；未完整表示时保持 dirty:true；当前 fingerprint 与记录一致。 | 仅元数据变化 reimport 测试 + dirty 断言 + 存储断言 | ⚠️→B1：S4 已实现 metadata-only variant reimport、profile 旧 active key supersede、幂等与 dirty 回归；待 B6 独立入口验收（F13 / S4） |
| F4 | 导出/导入 | 面板导出/导入（预览→确认）、bridge `export`/`import.preview`/`import` | 导出含校验和；篡改拒绝；导入先预览、确认后应用；trust 降级为候选而不是自动 active；`<private>` 再脱敏；合并/替换等模式结果正确。 | bridge 真实 HTTP + client 点击 + store 断言 | ✅ 独立 `verify-final` 通过真实命令/bridge：导出 format-2、篡改被拒、preview 不写、confirm 新修订、trust 降级 candidate、`<private>` 脱敏；隔离 DSH rc.1/rc.2 smoke 亦通过 import/export |
| F5 | 七区面板渲染与交互 | 桌面版面板各页签 | 真实数据下各页签正常渲染，无控制台错误；点击/筛选/分页/详情/证据链/时间线/迁移向导可用；窄屏/主题/键盘基本可用（视觉由用户确认）。 | 真实 bridge 响应 → client 渲染；独立验收员操作；用户视觉确认 | ⚠️→B5：真实 artifact 下 usage/model 可见、pending update 旧→新 diff、注入卡诚实 pinned/未 pin、可接受性/保护/operator 入口已接；UI VM 测试过；真实桌面视觉/窄屏/键盘仍需 B6 用户确认（A5/M6/U2） |
| F6 | 故障/健康可见 | 面板 doctor、`/memory doctor`、overview 告警 | 备份失败、索引重建、捕获补录不可用、模型缺失、锁超时、捕获漏项都出现在 health/doctor，不静默吞掉；`backupsOnStartup` 只在成功时为真。 | 故障注入 + doctor 断言 + 真实 DSH | ⚠️→B1：S3 启动备份失败已写入 `runtime.health.backup`/doctor（`backupsOnStartup` 仅成功后为真），有故障注入回归；其它健康项待后续批次与 B6 实机验证（F3 / S3） |

## G. 入口通用项

| ID | 功能 | 公开入口 | 期望可观察结果 | 验收方式（目标） | 当前状态 / 已知问题 |
|---|---|---|---|---|---|
| G1 | 所有界面动作可达 | 面板全部按钮/动作 | 每个按钮调用 bridge 中存在且路由的动作；无孤儿 handler；点击后有成功/错误反馈并刷新状态。 | `npm run audit:wiring` + client 点击测试 + 独立验收 | ⚠️→B5：`audit:wiring` 0（17 bridge actions 全部有 client caller；remember/backfill/validate 接 UI）；有 UI VM 点击与真实 bridge 路由测试；待 B6 真机视觉验收 |
| G2 | 所有宣称命令存在 | README/help/tool prompt/skill/空态文案 | 文案中出现的每个 slash 命令都已注册且可执行；不再宣传不存在的入口；工具失败提示指向真实可用入口。 | `npm run audit:wiring` + 命令注册测试 + 独立验收 | ⚠️→B5：`audit:wiring` 0；`/remember`、`/memory` 子命令（含 backfill/validate/pin/unpin）已注册，README/U3 同步中；待 B6 最终验收 |
| G3 | 键盘/窄屏/主题体验 | 面板（视觉/交互） | 窄屏不横向溢出；键盘可 focus/操作；浅/深色可读；复核/迁移关键流可完成。 | 用户视觉确认 + 独立验收员基础操作 | ❓ 仅 CSS/静态测试；需用户视觉验收（M6） |

## 更新记录

| 日期 | 变更 | 执行人 |
|---|---|---|
| 2026-12-15 | 初始基线建立（HEAD `4437886`）；状态来自 2026-12-15 复核与 live 只读检查；未开始整改实现。 | B0 基线 |
| 2026-12-15 | B1 / S1–S4 实现并提交 `9954b92`；三项新增回归文件共 24 条，`npm test` 346/346；独立 `verify-b1` 无 P0/P1。F2/F3/F6 标为“修复实现、待 B6 独立入口验收”，其余行状态未变。 | 整改实施 |
| 2026-12-15 | B2 / P1–P4、R1–R2、U1 实现并提交 `2b4312c`、`5cc39a1`；`npm test` 372/372；`audit:wiring` 11→3。独立 `verify-b2` 发现 6 组问题（token meta 泄漏、legacy scrub 卡顿、共享根 over-hide/children 泄漏、嵌入否定、cwd 变化、rollback 复活遗忘内容），已由 `634caa5` 修复并加 10 条回归；`npm test` 382/382（随后修复后 382/382）。相关行标为“修复实现、待 B6 独立入口验收”。 | 整改实施 |
| 2026-12-15 | B3 / E1–E6 实现并提交 `318e78b`（E1–E3 证据核心）、`5ba7aa9`（E4–E6 保护记录/接受规则/pending barrier/feedback 级联）；HEAD `npm test` 411/411（另 B4 捕获恢复已并行开发、未提交）；`audit:wiring` 余 3 条 U2。相关行标为“修复实现、待独立验收/真机验收”；`verify-b3a`、`verify-b3b` 正在工作树外独立复核。 | 整改实施 |
| 2026-12-15 | B4 / C1–C4 实现并提交 `d0c71ca`、`800a0b5`、`f35764e`；独立 `verify-b4`：C1/C2/C3/C4 核心全部 CONFIRMED（跨进程并发一次写入、重试/预算/抑制、101 会话 catch-up、真实 SIGKILL 一 tick 恢复/lease/re-arm），3 个 P3 与 doctor 可见性已修。B5 U2/operator：`0e591a7`、`771e38d`，`audit:wiring` 0。全量 **490/490**。相关行标为“修复实现、待 B6 live/真机验收”。 | 整改实施 |
| 2026-12-15 | 独立 `verify-final` 在 `f35764e` 干净 worktree 完成 B1–B5 公开入口验收：163/163 检查通过、490/490、`audit:wiring` 0；A/B/C/D/E 组 PASS，F2/F3/F4/F6 PASS，F1/F5/G3 仍需 live/视觉。E1/F4 标 ✅；其余 ⚠️ 行保留“待 B6”。隔离真实 DSH rc.1/rc.2 smoke 由 `smoke-isolated` 完成（临时 HOME/profile、无模型费用、命令/bridge/import/export/purge/forget/refresh/settings 等），真实 live 桌面视觉与真实模型 eval 仍未做。 | 独立验收 |

---

**B6 出口条件：** 本表不存在 ❓ 行；所有 ❌/⚠️ 行已带验收证据变为 ✅ 或明确不发布；每行有至少一种自动化/可复验验证；纯视觉行有用户确认记录；`npm run audit:wiring` 为 0；`npm run smoke` 与真实 DSH/模型 smoke 通过。
