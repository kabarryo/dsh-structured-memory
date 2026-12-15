# ADR-003 — 自动梦境时机与 `balanced` 自主模式

- 状态：已采纳（v3；v3.0.0 尚未发布）
- 日期：2026-12-15
- 相关计划：§1.1、§1.2、§5.1–§5.6、§8.2

## 决定

### 记忆时机（硬约束）

- **L1 捕获只有两个入口**：
  1. DSH 会话压缩成功（`compaction/end` 无 `error` 且能按 `compactionId` 找到
     `compaction/summary`；手动 `/compact`、自动压缩、溢出恢复都算）；失败压缩不写；
  2. 用户明确要求记住/纠正：`/remember` 与页面「记住此条」直接写一条 primary L1（用户
     来源，不需要模型 token，写入前移除 `<private>`）；自然语言显式句式由插件签发一次性
     `captureRequestId` 绑定 session + 消息 hash/seq + turn + 过期时间，模型 `remember`
     必须携带且 quote/messageSeq 能对回原消息，否则 `not-user-request`。
     UI 反馈（有用/过期/纠正）也是用户显式动作，服务端直接写 L1，不开放给模型；
     `useless`/`expired`/`corrected` 会把目标降级，并把依赖它的 active L3/L4 级联为
     `contested`（B3-A 最小级联）。
- **梦境只有两个触发源**：用户手动 `/dream` 或页面按钮；主机空闲达到门槛后的自动
  调度。会话归档不触发 dream；启动只恢复此前排队的作业/补捕获，不开启新语义。
- 压缩只触发 capture-extract（写 L1），不触发 dream；后续 L1→L2→L3→L4 由手动或
  闲时自动的 dream 完成。

### 空闲自动调度

- `agent/turn-stopping` / `agent/status` / `session/event` 只记录活动并续 debounce
  定时器，立即返回；不写记忆、不等待模型。
- 空闲 = 最后活动 ≥ `idleMinutes`（默认 10）**且**本进程没有 running/inbox agent
  **且** `coordination.db` 中没有其他进程的活跃 agent lease **且**没有 **live running**
  作业。pid 已死（即使 lease 未过期）或 lease 过期的 running job 先被恢复重排（attempts
  用尽才 failed）；queued/恢复的 job 是待执行工作，不是 blocker，下一次 tick 的
  `runCycle` 认领至多一个，不新排队。活动记录与租约放同一个 SQLite，避免桌面/Web 一边
  工作一边被整理。
- 有料才跑：存在未处理的 L1（游标）；默认 `batchSize=50`。一个空闲期只跑一个
  cycle；结束后至少冷却 `cooldownMinutes`（60），且只有**新出现的 L1**（新压缩捕获、
  用户反馈或 operator 验证都会追加 L1）才重新武装下一个空闲期；普通 turn 活动只延后
  idle，不产生新的 idle 期。只读/无模型/预算暂停/没有执行 integrate 的恢复 cycle 不
  消耗新鲜捕获水位；每日最多 `maxCyclesPerDay`（4）个 cycle。`maintain` 不做定时自循环。
- 一个 cycle 可沿同一调用链顺序推进 integrate → distill → generalize，每 stage
  最多一次；空输入 stage 跳过、不调用模型。cycle 结束后不会因自己刚产出的高层
  对象再排下一个 cycle。
- 模型必须由用户显式选择 `memoryModel`（`provider/model`，默认思考档 `high`）；
  未配置 → `blocked_no_model`，不借用当前会话模型。`captureModel` 可单独覆盖捕获
  阶段。记录 usage、输入/输出/日预算；超日预算 → `paused_budget`。
- 长阶段模型调用期间，runner 在每次模型调用前后与 heartbeat 定时器里同时续
  `dream.lock` 和 job lease（同 TTL）；失锁/失 lease 则中止阶段、不提交。

### 自主模式

| 模式 | 行为 |
|---|---|
| `conservative` | 所有 proposed 变更（即使 validator 通过）都等用户 accept；在第一个待审处停下。只产生惰性 candidate（userAccept 也无法激活）的 op 直接落库，不要求无意义确认 |
| `balanced`（默认） | validator 按统一激活证据谓词决定：L2 需 live primary（非 untrusted）实质支撑；L3 需 ≥`minL2Sources` 条 live active L2 且 ≥2 个 primary 来源族；L4 需全部 derived L3 live active+primary-rooted 且 ≥2 个插件派生情境，或带 operator 签发的成功验证；模型 `validations` 与 `context` 不计；checkpoint-only → candidate；自动 supersede 仅当新方有更新的 primary 证据且旧方非 pin/userAccepted/trusted；证据不足的单情境 L4、受保护冲突、低置信/未解冲突、隐私硬删除进复核 |
| `autonomous` | 在 balanced 基础上仅把策略白名单内的低风险 review 自动接受；受保护 supersede、untrusted、未解冲突、L4 证据/跨情境不足仍进复核；必须显式开启 |

- 规则（validator/来源族/门槛/状态机/预算）是代码，不是提示词；模型只提出结构化
  patch（`dsm.dream.patch/1`），不整库重写、不写 L1、不碰版本号。
- 梦境是异步提案：输入快照不可变、输出是独立修订，可审查/接受/拒绝/回滚；回滚
  生成新修订而非倒指针。
- 自主性度量写入 cycle/usage/审计（自动应用比例、待复核年龄、用户动作数），供
  `/memory doctor` 与后续评测使用。

### 待审 barrier、受保护记录与接受（B3-B）

- **pending barrier**：任一 stage 产生待复核后，conservative/balanced/autonomous 都停止
  本 cycle 的后续 stage，pending 提案的 `baseRevision` 保持当前修订；pending op 的输入
  保留在 dream cursor 中不消费，用户接受/拒绝后再推进（stale 提案被拒绝时保留输入供
  下一轮重提）。存在含可接受 op 的未解决复核（**包括 stale**）时自动调度让位
  （`pending-review`），避免后台循环把复核刷成 stale 或丢失输入。
- **接受与保护**：`pin`/`userAccepted`/`trusted` 记录的语义字段、scope、derivedFrom
  补充/合并、降级/替代默认进复核，只有用户接受才应用；接受任何产生 active 的 op 都写
  `userAccepted:true`、`acceptedBy:'operator'`、`acceptedAt`。只产生惰性 candidate 的
  op 标为不可接受（`insufficient-evidence`/`l4-insufficient-evidence`），`userAccept`
  不能绕过 L3/L4 结构证据门槛。`acceptProposal`/`rejectProposal`/`rollbackDream` 由
  per-proposal `review.lock` 串行化；runner/accept/reject 的 cursor 更新在 SQLite 事务内
  合并（`mutateDreamCursor`）。
- **恢复**：feedback 的 `useless`/`expired`/`corrected` 使目标降级并把传递依赖的 active
  L3/L4 降为 contested；被降级的记录只有收到新的 live primary 证据才可重新激活，激活时
  清理旧 demotion 元数据；`useful` 只记 verified。

### 捕获重试、回填与操作员入口（B4–B5）

- 捕获的 `(sessionId, compactionId)` ledger claim 与 L1 写入在同一个 generation commit
  内原子完成：并发/重复捕获只有一个提交获胜（其余 `duplicate`）；无 detail 的结果不
  消耗 ledger，保留带 scrub `retryInputs` 的 pending job；catch-up 默认扫描全部会话，显式
  分页时按 `sessionQuery`/`sessionPersistence` 各自的持久游标续扫，瞬时错误不记入游标。
- 回填/重试只由 operator 显式触发：`/memory backfill-captures` 默认 dry-run，`--confirm`
  才调用记忆模型；面板与 bridge `captures.backfill` 同样先预览再确认。成功追加 primary L1
  （旧 checkpoint 保留）并 CAS 移动 ledger。**没有 job 级租约**：并发重试可能重复调用模型
  （多花 token），但只有一次提交获胜，不会写两条 primary；不会自动由 dream/scheduler 触发。
- 操作员验证：`/memory validate`、bridge `capabilities.validate`、L4 详情面板入口（非模型
  工具）写 operator 签名 primary L1 + validation；成功可在结构与证据满足时激活候选/过期/
  有争议 L4，失败把 active L4 降为 contested。记录级 pin 仅 `/memory pin|unpin` 命令入口
  （无 bridge/UI/模型工具），只作用于 active L2–L4。捕获健康持久化在
  `runtime.health.capture`/`doctor.capture`（pending/failed/legacyPending 等）；面板证据
  诊断用真实激活谓词计算满足证据的 L3/派生情境/operator 验证数。
