# tests/

> **2026-12-16 v4 重构后**：v3 测试文件已随 v4 提交移除；当前 `npm test` 为 **143 条**（v4 主套件 `v4-store` / `v4-privacy` / `v4-injection` / `v4-dream` / `v4-harvest-promote` / `v4-tools-commands` / `v4-migrate-bridge-ui`，以及 legacy v2 兼容与旧回归文件）。下文「v3.0.0 新增」整节保留为历史记录，**不代表**当前文件清单与计数。v4 的跨会话评测见 [`docs/v4/EVALUATION.md`](../docs/v4/EVALUATION.md)。

2026-10-21 目录迁移时发现：此前维护的十二套回归测试（约 289 项断言）只存在于 `/tmp`，随系统清理丢失。

2026-10-23 起，本目录以最小脚手架重建（**不是**原 289 断言的替代品）：

- `lib/register.mjs` —— 用 `module.registerHooks` 把 `@deepseek-ai/schemastery` / `dsh-tools` / `dsh-llm` 映射到 `lib/stubs/`，因此 `index.js` 能在 DSH 之外被纯 node import；
- `lib/harness.mjs` —— `test` / `assert` / `assertEqual` / `tempStore` / `memoryTools` / `fakeAgent`；`memoryTools` 用假 `ctx.tools.register` 实例化插件真实工具，因此测试可以像模型一样调用 `execute()`；
- `run.mjs` —— 导入全部 `*.test.mjs`，串行执行，10s 超时，失败退出码非 0。

约定：

- 测试放在本目录，随源码一起保存，**不再放 `/tmp`**；
- 每条用例用 `tempStore()` 建临时记忆根（`memoryDir`），**不碰真库** `~/.dsh/memory`；
- 宁可断言「坏实现会失败」的东西（按文件路径召回、秘密不落盘、丢锚点被拒、旧索引自愈），不要只断言「没抛异常」。

当前覆盖（109 条，`npm test` 单入口）：

| 文件 | 覆盖 |
|---|---|
| `injection.test.mjs` | 注入契约：画像在索引之前、**当前会话永不注入**、每条索引始终列出、`injectLimit` 只影响要点、字节预算逐级降级、索引永不被静默丢弃、profile 块始终闭合、`order:130` 注册一次、mtime 缓存与损坏文件降级 |
| `corrections.test.mjs` | 记忆纠正：定点删除旧行后追加新事实、多片段、规范化匹配、未命中拒绝且不落盘、`supersedes` 必填、`sessionId` 仅限纠正、跨会话纠正同步条条目与索引、子 agent 拒绝、快照与审计日志、16k 超限整体拒绝、`<private>` 剔除 |
| `single-memory.test.mjs` | 单条制：16,000 字符上限（拒绝而非截断）、id/createdAt 稳定、mergedCount、重复保存字节不变、旧多条目折叠、global 条目唯一、keyPoint 50/100 上限与指针剥离、trigger/evidence 协议、子 agent 只读、forget 三处同步、files 上限 |
| `bridge.test.mjs` | 会话桥：loopback、编辑器视图、`profile.replace` 去重/超限、`global.update` 写穿、`global.remove` 仅限孤儿、`memory.replace` 保留 id/createdAt/files 并重建索引、`memory.remove`、`session.remove`、`session.collapse` 幂等、`config.set` 白名单与 settings 服务、`doctor.repair`、未知 op、超大 body |
| `transfer.test.mjs` | 导出导入：checksum 篡改检测、confirm 强制、空库导入、merge/skip/replace/remap 四种模式、血缘、rollback、路径限制、覆盖保护、范围收窄、导入时 `<private>` 再脱敏 |
| `files.test.mjs` | `files` 归一化/并集、save→recall 按路径召回、bundle 往返、`/dream` 保留 files |
| `search-index.test.mjs` | 旧索引自愈迁移、files 检索、短查询 LIKE 回退 |
| `skill.test.mjs` | skill 元数据、注册/降级/重复注册、描述预算与占位符回归 |
| `categories.test.mjs` | 五值枚举与别名、`/dream` 类型优先级、安全锚点硬闸、导出不改写 |
| `private.test.mjs` | `<private>` 切除、四条写入路径、全私密拒存 |
| `timeline.test.mjs` | 窗口取整、锚点缺失、孤儿会话、`scope=timeline` 路由 |
| `contracts.test.mjs` | 模块可加载、单条制合并 |

**P0 状态（v2.22 时期）**：注入契约、单条制、会话桥、导出导入四套已完成，并逐套做过「改坏实现 → 测试变红」的变异验证。剩 jsdom 数据页交互（需要 devDependency，暂缓）。

## v3.0.0 新增（四层记忆）

v3 测试直接 import `src/`，不依赖 DSH；仍通过 `npm test` 单入口执行
（`TEST_FILE=v3-retrieval npm test` 可按文件名过滤，`TEST_FILTER=<substr>` 可按用例名过滤）。
全部用临时目录，**不碰 `~/.dsh/memory`**；跨进程测试用子进程 `node --input-type=module`。

| 文件 | 覆盖 |
|---|---|
| `v3-store.test.mjs` | 修订代提交/校验和、CAS stale、L1 不可变、token 一次性/绑定/子串 quote、崩溃窗口（发布未 COMMIT 孤儿隔离）、回滚生成新修订、保留窗口、备份/恢复、checksum 损坏、`node:sqlite` 缺失、两子进程并发无丢更新 |
| `v3-retrieval.test.mjs` | 共享 filter（SQL vs JS 一致）、版本化 FTS5 索引重建（另一 Repository 写后可见）、sessionId/层/scope 过滤回归、33 点真实画像去重 33/33、12 KiB 软配额/空层出借/整对象裁剪、会话 pin 稳定、recall/get 最新修订、`<memory_data>` 转义 |
| `v3-dream-core.test.mjs` | patch 形状/严格字段、证据门槛（checkpoint/来源族/legacy-profile）、冲突/supersede 保护、merge、锚点、语义支撑、预算、私密、`userAccept`、suppression 软拒绝、tombstone 不复生、policy 三模式、prompt 数据边界 |
| `v3-dream-runner.test.mjs` | 作业/工件、dream.lock 进程间互斥、scheduler 空闲/租约/冷却/日上限/一次空闲一 cycle、stage 输入与游标、假 LLM 全链、conservative/partial accept、stale accept、rollback、缺模型/预算、恢复重排、并发 runner、parse/validation 失败不推进游标、suppression 全抑制 no-op |
| `v3-capture.test.mjs` | 成功/失败压缩事件配对、quote 子串+messageSeq 校验、assistant/note/summary/injection 永不 primary、`compactionId` 幂等、模型失败/超预算回退 checkpoint（无 rawOutput）、shadowed 消息上限、catch-up（sessionQuery / sessionPersistence / unavailable）、显式意图词表与 token、suppression 过滤 |
| `v3-dsh-events.test.mjs` | 假宿主事件契约：`session/event` 不阻塞压缩、失败不捕获、真实用户消息判定、agent lease、turn-stopping 仅记活动、`systemPrompt.context` 快照/pin、真实 capture 集成 |
| `v3-migration.test.mjs` | 22 会话/33 画像点/22 summary/2 correction 全量对账、确定性 ID、迁移前备份、幂等、dirty→reimport、失败不前移、v2 export 导入、export→import 往返、篡改/私密拒绝、trust 降级、ID 重映射、无 active L4 |
| `v3-lifecycle.test.mjs` | 用户反馈 → L1 + verified/contested/expired/corrected；forget archive/suppress + cascade；suppression 阻断捕获与 dream 重抽取；隐私硬擦除无残留（当前代/历史代/索引/dreams/captures/备份/协调面/legacy v2 目录）；maintenance 只读 |
| `v3-bridge.test.mjs` | loopback/Host/Origin/CSRF/Content-Type 鉴权矩阵、bootstrap、overview/list/get/dreams/review/settings/doctor、remember/purge confirm/dream/accept/reject/feedback/forget/refresh/settings.save/rollback/migration/reimport/export/import preview+apply、tampered bundle 拒绝 |
| `v3-tools.test.mjs` | 工具面只有 canonical 7 个（无 dream 触发工具）、remember 令牌闸门（缺失/过期/重放/跨 session/错 quote/部分 quote）、note 草稿非记忆层、recall/get 过滤与血缘、forget、save/load 兼容、子 agent 只读 |
| `v3-plugin.test.mjs` | v2/v3 分派矩阵、未迁移 v2 + `v3Enabled` 保持 v2 并暴露 `/memory migrate --confirm`、迁移后重启自动 v3、插件接线（tools/commands/contexts/bridge/listeners）、`/dream` 与 `/memory` 命令、自然语言记住 → token → remember 写 primary L1 |
| `v3-e2e.test.mjs` | 真实模块 + 假 LLM + 模拟时钟：capture → idle dream（balanced）零确认 auto L2/L3、L4 复核→accept→recall/注入；conservative 逐阶段 pending→accept；stale accept；缺模型/超预算/坏输出不写不推进游标 |
| `v3-skill.test.mjs` | v3 skill 覆盖四层/工具/令牌闸门/数据边界/无 dream 工具；注册与降级 |
| `v3-ui.test.mjs` | 面板重设计（Node vm 加载 client.js + 最小 hooks 渲染 + mock bridge）：概览 KPI/注入配额/迁移向导/时间线、分层浏览/证据链/反馈/归档、复核结构化 ops + accept、设置脏字段保存、主题 token/响应式/focus CSS |
| `v3-store-consistency.test.mjs` | 同一进程并发 token commit 不丢更新/不重复消费；相同 `baseRevision` 一胜一 stale；`getCurrent` 单查询；heal 保留活 writer staging、清理死 writer staging；heal 与写入并发无损坏；retention 裁剪与 `readCurrent` 竞争有限重试 |
| `v3-backup.test.mjs` | 备份在子进程并发提交+裁剪下一致且可校验；同秒同 label 不碰撞；临时目录/半成品清理；坏备份在改库前被拒；有效恢复后旧 root 与仓库可用；启动备份失败在 health/doctor 可见且不误报成功 |
| `v3-migration-remediation.test.mjs` | 迁移 meta 与 generation 同事务 + manifest 修复；v2 原始字节备份与提交前 fingerprint 复核；metadata-only 重新导入生成确定性 variant（原记录保留、幂等）；profile 文本变更时旧 active key 被 supersede；private-only 对账；`checkV2Dirty` 只读 |
| `v3-privacy-loop.test.mjs` | `<private>` 不进 token 账本/备份/哈希；旧 `tokens.messageText` 清理与子串回退移除；`/memory purge <text>/<id>` 真实命令路径；截断 dream 草稿清理与诚实 residue；默认 forget=抑制并隐藏 L1/上层（recall/get/search/injection），显式 archive；自然语言“不要记这个”无 token、误报不签 token |
| `v3-runtime-injection.test.mjs` | 真实 `applyV3` + `systemPrompt.context` 路径：冷启动不落旧 revision、外部提交后新会话取当前修订并 pin、cwd/workspace/project 首轮作用域、refresh 透传 scope、late `setSessionScope`、普通提交 pin 稳定、隐私 epoch 失效本地/第二 runtime 缓存 |
| `v3-remember-entry.test.mjs` | `/remember` 命令注册与直接写入；bridge remember 共享写入/剥离/scope 填入；工具 workspace/project scope 自动补 path 与无上下文报错；`"I can't remember this"` 等不签 token |
| `v3-b2-followup.test.mjs` | B2 独立复核修复：token meta 不存 phrase；legacy token 文本短超时清理 + 重试标记；共享根不被 over-hide、隐藏 children 不泄漏；嵌入否定/“I can't remember” 不劫持强记住请求；宿主 cwd 迟到/切换重算 scope；rollback 保留 suppression/tombstone 并 bump privacy epoch |
| `v3-evidence-adversarial.test.mjs` | B3-A 证据门控对抗：checkpoint/untrusted/单停用词/checkpoint+无关 primary 不能激活 L2；dead/superseded key 不投票 L3；model context 伪造不产生第二情境；model validation 拒绝、候选不可 promotion、generalize 门不可解锁；operator 证据验证；capture quote “好的”+编造 content 不 primary、逐字 grounding 才 primary；legacy primary 祖父条款 |
| `v3-review-protection.test.mjs` | B3-B 保护与复核：模型 pin 拒绝、保护记录语义更新走 review、userAccept 持久化；低置信 inert candidate/不可接受错误；混合批次 barrier 与 review 保持 current；cursor 保留 pending 输入、accept/reject/partial/stale 处理；auto gate pending-review；feedback 传递级联与 unrelated sibling 不变 |
| `v3-capture-recovery.test.mjs` | B4-C1–C3：并发/staggered capture 原子一次写入（事务内 ledger claim）、重复返回 duplicate；`capture_pending` dry-run/确认重试与历史补提（旧 checkpoint 保留并关联新 primary L1、CAS 更新 ledger、预算/幂等/suppression/private）；catch-up 不再默认 100 会话截断，持久游标/分页与重复调用幂等 |
| `v3-capture-recovery.test.mjs`（P3 扩展） | 空结果不再抢占 ledger（仅一次写入、可 retry）；legacy NULL-detail ledger 可被真实 commit 接管；catch-up 瞬时读错误下次重试；capture health/doctor 在重启后仍显示 pending/failed/legacy 与最后错误 |
| `v3-b3a-followup.test.mjs` | B3-A 复核修复回归：弱支撑填充/否定不激活；remember 内容必须 ground 到绑定用户消息；模型填 scope 不能伪造 L3 context；grounded primary export→import 可验证；L3 重复 derivedFrom/projection；suppression revision floor；legacy invalid store 自动修复/rollback；create_capability supersede layer；超长 capture 先截断后 grounding |
| `v3-b3b-followup.test.mjs` | B3-B 复核修复回归：所有 accept 路径持久化 acceptedBy/acceptedAt、保护 scope/derivedFrom/context 与 merge 目标、无 derivedFrom pending 输入保留、contested dedupe 重新激活、conservative inert 不出现不可接受 review、混合 review 只接受部分不破坏 acceptable 索引、review lock 防 accept/reject 竞争、cursor 原子 merge、复验级联不复活、B4 fresh re-arm 消耗修复 |
| `v3-scheduler-recovery.test.mjs` | B4-C4：worker_<pid>/dream-runner:<pid> 解析、dead pid+未过期 lease 立即 requeue、live 不抢、queued job tick/manual claim 执行、长阶段 lease heartbeat、锁/lease 丢失安全中止、fresh idle 仅新捕获 L1/显式反馈再武装、普通 activity 不再武装 |
| `v3-u2-review.test.mjs` | B5-U2：真实 runner artifact → bridge/`/dream review` 读取 job/validation usage+model；pending update 旧→新 diff；缺失 usage 诚实显示；injection card 与 `runtime.getSnapshot` 一致且区分未 pin；`/memory status` 一致 |
| `v3-operator-entries.test.mjs` | B5 operator：`/memory backfill-captures` dry-run/确认、`/memory validate` 成功/失败/错误、`/memory pin|unpin` 仅 active L2–L4；bridge captures.backfill/capabilities.validate；证据诊断使用真实激活谓词（claimed context/model validation 不 ready，真实派生 context/operator 证据才 ready） |
| `v3-privacy-followup.test.mjs` | 隐私红队复核：禁止/避免/prohibit/ban 等否定与双重否定极性、forget capability 不破坏 active L3（suppression revision floor）、operator 验证证据 L1 随能力隐藏/purge、remember/capture 子串丢否定、capture retry payload `<private>` 深度 scrub、v2 元数据迁移脱敏、text purge 覆盖 tags/files/externalRefs、operator validation 来源族必须独立、import 丢弃 validations、purge 只认 `--confirm` |
| `eval-harness.test.mjs` | B6 dry-run/fake-model eval harness：真实模型路径缺授权/缺 provider/model/缺 transport 时拒绝且零网络；capture/evidence/pending 与 injection/privacy/scheduler 两组 fake 场景通过；真实模型结果保持 SKIP |

测试运行器：`tests/run.mjs` 是父进程包装器，`tests/run-suite.mjs` 执行套件；`node tests/runner-self-test.mjs` 验证 8 种退出/卡死场景。`npm test` 在 macOS 偶发 libuv threadpool teardown 卡死时，若已打印全绿 summary 会由包装器强制结束并返回 0。

合计 506 条（112 条 v2 兼容 + 394 条 v3），`npm test` 通过；CI 见 `.github/workflows/test.yml`。
