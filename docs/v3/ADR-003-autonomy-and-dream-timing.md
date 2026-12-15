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
  **且** `coordination.db` 中没有其他进程的活跃 agent lease **且**没有排队/运行中的
  作业。活动记录与租约放同一个 SQLite，避免桌面/Web 一边工作一边被整理。
- 有料才跑：存在未处理的 L1（游标）；默认 `batchSize=50`。一个空闲期只跑一个
  cycle；结束后至少冷却 `cooldownMinutes`（60）且只有新捕获或用户显式反馈才允许
  再次自动启动；每日最多 `maxCyclesPerDay`（4）个 cycle。`maintain` 不做定时自循环。
- 一个 cycle 可沿同一调用链顺序推进 integrate → distill → generalize，每 stage
  最多一次；空输入 stage 跳过、不调用模型。cycle 结束后不会因自己刚产出的高层
  对象再排下一个 cycle。
- 模型必须由用户显式选择 `memoryModel`（`provider/model`，默认思考档 `high`）；
  未配置 → `blocked_no_model`，不借用当前会话模型。`captureModel` 可单独覆盖捕获
  阶段。记录 usage、输入/输出/日预算；超日预算 → `paused_budget`。

### 自主模式

| 模式 | 行为 |
|---|---|
| `conservative` | 所有 proposed 变更（即使 validator 通过）都等用户 accept；在第一个待审处停下 |
| `balanced`（默认） | validator 按统一激活证据谓词决定：L2 需 live primary（非 untrusted）实质支撑；L3 需 ≥`minL2Sources` 条 live active L2 且 ≥2 个 primary 来源族；L4 需全部 derived L3 live active+primary-rooted 且 ≥2 个插件派生情境，或带 operator 签发的成功验证；模型 `validations` 与 `context` 不计；checkpoint-only → candidate；自动 supersede 仅当新方有更新的 primary 证据且旧方非 pin/userAccepted/trusted；证据不足的单情境 L4、受保护冲突、低置信/未解冲突、隐私硬删除进复核 |
| `autonomous` | 在 balanced 基础上仅把策略白名单内的低风险 review 自动接受；受保护 supersede、untrusted、未解冲突、L4 证据/跨情境不足仍进复核；必须显式开启 |

- 规则（validator/来源族/门槛/状态机/预算）是代码，不是提示词；模型只提出结构化
  patch（`dsm.dream.patch/1`），不整库重写、不写 L1、不碰版本号。
- 梦境是异步提案：输入快照不可变、输出是独立修订，可审查/接受/拒绝/回滚；回滚
  生成新修订而非倒指针。
- 自主性度量写入 cycle/usage/审计（自动应用比例、待复核年龄、用户动作数），供
  `/memory doctor` 与后续评测使用。
