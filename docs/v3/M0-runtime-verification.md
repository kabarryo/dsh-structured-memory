# M0 运行态核实报告 — DSH 0.3.0-rc.2

> 日期：2026-12-15  
> 范围：本报告核实 `dsh-structured-memory` v3 运行时适配器（`src/adapters/dsh-events.js`）所依赖的 DSH 宿主接口。  
> 证据来源：**真实运行版 DSH 0.3.0-rc.2 的解包应用源码**（只读）：
>
> ```
> EXT = /tmp/dsh-app/dsh/node_modules/@deepseek-ai
> ```
>
> 下文所有路径都相对于 `EXT`；所引用的 `dsh-session`、`dsh-session-store`、`dsh-compaction`、
> `dsh-compaction-basic`、`dsh-llm`、`dsh-agent`、`dsh-agent-loop`、`dsh-system-prompt`、
> `dsh-session-query`、`dsh-session-persistence`、`dsh-command-compact`、`dsh-scope` 的
> `package.json` 版本均为 **0.3.0-rc.2**。未使用 `~/deepseek-harness`（0.2.0-rc.1）。
>
> 方法与边界：**静态源码核实** + 精确载荷的假宿主契约测试 + 真实 `Coordination`/`repository`/
> `captureCompaction` 的临时 store 集成测试。本环境没有启动真实 DSH 0.3.0-rc.2 宿主，所以
> “真实 `/compact` 与压力压缩实跑、真实 tokenMeter 精确计数、真实 loopback HTTP 策略”等
> 仍属未验证项（见 §9）。本报告不把这些项目标成已通过。

## 0. 结论摘要

| 事项 | 状态 | 依据 |
|---|---|---|
| `session/event` 签名与投递方式（`ctx.on('session/event', (session, event) => …)`） | **源码已核实** | §1 |
| 事件信封 `{seq,type,time,data}`、`session.id` / `session.header` | **源码已核实** | §1.2 |
| `compaction/start`、`compaction/summary`、`compaction/end` 字段与成功/失败顺序 | **源码已核实** | §2 |
| checkpoint `user/message` 的 source / `surfaceOp:replace` / `sourceEventSeqs` | **源码已核实** | §2.4 |
| `UserMessage` 形状与真实用户消息判定（排除 recall / checkpoint / runtime-context） | **源码已核实** | §3 |
| `agent/status` 载荷/取值、`agent/turn-stopping` 签名、`ctx.agents.list()` | **源码已核实** | §4 |
| `sessionQuery` 的 `listSessions/listEvents/readSession` 返回形状 | **源码已核实** | §5.1 |
| `sessionPersistence` 的 `list()/open(id,'read')` 形状 | **源码已核实** | §5.2 |
| `systemPrompt.context` 同步 `text(context)` 语义、session id 可得、disposer | **源码已核实** | §6 |
| 适配器行为（不阻塞、失败不捕获、幂等、lease、pin、catch-up） | **契约测试 20/20 通过** | `tests/v3-dsh-events.test.mjs` |
| B2 注入/入口/隐私真实路径回归（假宿主 + 真实 runtime/repository，非 live） | **通过**：`v3-runtime-injection` 10、`v3-remember-entry` 7、`v3-b2-followup` 10、`v3-privacy-loop` 7 | §7.3、§9.2 |
| B3–B5 证据/复核/捕获/调度/操作员回归（假时钟 + 假 LLM/假宿主，非 live） | **通过**：`v3-evidence-adversarial` 13、`v3-b3a-followup` 9、`v3-review-protection` 14、`v3-b3b-followup` 19、`v3-capture-recovery` 19、`v3-scheduler-recovery` 9、`v3-u2-review` 4、`v3-operator-entries` 12、`v3-privacy-followup` 13；全量 506/506 | §9.5 |
| 适配器 → 真实 `captureCompaction` / 真实临时 repo 写入 checkpoint | **集成测试通过** | 同测试文件末尾 2 例 |
| 真实 DSH 上 `/compact` 与压力压缩实跑观察事件顺序 | **未验证（需 live smoke）** | §9 |
| 真实 tokenMeter 与 12 KiB 注入块精确 token 数对照 | **未验证（非本模块范围）** | §9 |
| 真实宿主 loopback HTTP Origin/Host/auth 策略 | **未验证（bridge 范围）** | §9 |

结论：**M0 的“源码层规格”已冻结并有证据；依赖实时宿主的 smoke 尚未执行，因此 M0 尚不能整体
标为通过。** 适配器已按源码语义实现并测试；B2 已补真实路径注入/入口/隐私回归，B3–B5 已补
证据/复核/捕获/调度/操作员入口回归（仍为假宿主 + 临时 store，不是 live）。下一阶段在真实
0.3.0-rc.2 上执行 §9 的 live 清单即可闭环。

---

## 1. `session/event` 的投递语义

### 1.1 签名与投递时机

`dsh-session/src/index.ts:62-75` 声明：

```ts
// dsh-session/src/index.ts:75
'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void
```

注释（同文件 `:63-73`）明确：这是 **post-commit、fire-and-forget 的 append feed**；监听器快照在
log push 之前解析，但回调在 push 之后执行；观察者抛错/拒绝会被记录并隔离，不会让已提交的
append 失败；数组 append 先提交所有成员，再按顺序发布；`session.seq` 和 `session.surface` 在
回调里已经包含整批结果。

实现证据（`dsh-session-store/src/index.ts`）：

- 单条 append：`commit()` 在 `this.log.push(event)` / `data.append` 之后调用
  `invokeContainedSessionObservers(...)`（`:479-495`）。
- 数组 append：先 `collectSessionCallbacks(...)` 为每个事件解析监听器（`:404-408`），
  `for (const event of events) this.log.push(event)`，随后逐个调用监听器（`:409-417`）。
- `invokeContainedSessionObservers()`（`:61-79`）对每个回调 `try { callback(...args) }`，
  returned promise 的 rejection 只 `logger.warn`；单个监听器失败不影响其他监听器。
- `collectSessionCallbacks()` 通过 `ctx.events.dispatch('emit', args)` 解析 Cordis 监听器
  （`:56-59`）。

因此：**回调本身是在 `Session.append()` 调用栈内同步执行的**，但异常被宿主隔离；耗时工作必须在
回调中推到微任务/异步任务，否则会延长 append 路径。本适配器的 `session/event` 处理器只做
内存配对 + `Promise.resolve().then(...)` 调度抓取，绝不 `await` 模型或存储。

### 1.2 事件信封与 Session 形状

`SessionEvent`（`dsh-session/src/types.ts:498-520`）：

```ts
{
  type: K                      // 'compaction/summary' | 'user/message' | ...
  seq: SessionSeq              // 会话内单调递增
  time: number                 // Unix epoch ms
  data: SessionEventMap[K]     // 载荷
  ignorable?: true
  surfaceOp?: ...              // 仅 surface 事件（含 user/message）
  sourceEventSeqs?: ...        // 仅 surface 事件
}
```

- `seq`/`time` 的说明见 `dsh-session/src/types.ts:501-505`。
- `Session`（`dsh-session/src/session.ts:17-47`）关键字段：
  `session.id: SessionId`（`:46-47`，其值来自 `session.header.id`，`SessionId` 是 branded string，
  见 `types.ts:23`）；`session.header: SessionHeader`（`types.ts:97-104`，含 `id`、`createdAt`、
  可选 `cwd`）；`session.surface`；`session.seq`；`session.readEvents()`（`:99`）返回完整
  不可变事件快照；`session.snapshotEvents()` 已标 `@deprecated`（`:84-90`）。
- `Session.firstLiveSeq` 文档：**seed events 从不发布到 `session/event`**（`session.ts:50-53`）；
  恢复会话时已有前缀也不会重新发布。抓取补录必须走 §5 而不是依赖事件重放。
- 根级监听器：`dsh-scope/src/index.ts:158-176` 的 `scopeTarget` 对未带 scope tag 的监听器
  `if (tag === undefined) return true`，即**根 context 上的 `ctx.on('session/event', …)` 收到所有
  会话**；带 tag 的监听器只收到其 scope 及后代会话（`dsh-session/src/index.ts:69-70`）。
  这是源码层的全局可见性依据；live 宿主上的实际注册仍见 §9。

### 1.3 监听器可用的会话读取接口

- `session.readEvents(fromSeq?, toSeqExclusive?)` → `Promise<readonly SessionEvent[]>`，取半开区间、
  调用时建立快照（`dsh-session/src/session.ts:92-99`）。
- 我们在压缩抓取的微任务里用 `session.readEvents()` 取完整原始事件，交给
  `splitShadowedMessages(sessionId, events, shadowedSeqs)`；失败则回退
  `sessionQuery.readSession(sessionId).events`（§5.1）。

---

## 2. 压缩生命周期：事件、字段、顺序与成败

### 2.1 事件类型与精确字段

定义在 `dsh-compaction/src/types.ts:19-90`（模块扩展 `SessionEventMap`）：

```ts
// dsh-compaction/src/types.ts:24
'compaction/start': { compactionId: CompactionId; sourceCommandId?: CommandId; turn: number | null }

// dsh-compaction/src/types.ts:34-67
'compaction/summary': {
  compactionId: CompactionId
  sourceCommandId?: CommandId
  summary: ContentBlock[]          // 注意：是 ContentBlock[]，不是 string
  shadowedRange: { start: SessionSeq; end: SessionSeq }
  shadowedSeqs: SessionSeq[]       // 权威的 shadowed 集合，按 surface 顺序
  shadowedTokenCount: number
  provider: string
  model: string
  maxTokens?: number
  usage?: TokenUsage
  // 以下二选一（判别联合）：
  rawOutput?: ContentBlock[]; llmStreamCall?: true
} & (...)

// dsh-compaction/src/types.ts:72
'compaction/end': { compactionId: CompactionId; sourceCommandId?: CommandId; turn: number | null; error?: string }
```

要点：

- `compaction/*` 是 **log-only 事件**（不带 `surfaceOp`）；真正的上下文替换是紧随 summary 的
  `user/message`（`dsh-compaction/src/types.ts:25-32` 的注释）。
- `summary` 是 `ContentBlock[]`（文本块），不是字符串；`extractCompactionEvents` 会归一化为
  字符串，但实时事件里必须按内容块读取。本适配器把原始 `summary` 块数组传给
  `captureCompaction`（其 `normalizeCompaction` / `captureSummaryText` 同时接受 string 与
  ContentBlock[]，`src/adapters/compaction-capture.js:225-275`）。
- **不要把 `rawOutput` 放进插件 payload**：它是完整 provider 输出；适配器的 compaction 对象
  只保留 `summary`、`summarySeq`、`shadowedSeqs`、`shadowedRange`、`shadowedTokenCount`、
  `provider`、`model`、`summaryModel`、`usage`、`maxTokens`、`endedOk`、`error`（可选）、
  `startSeq`、`sourceCommandId`（可选）、`turn`（可选）。不传原始事件对象。
- `shadowedRange` 是 **surface 位置跨度**，不是数值 seq 区间：prior replace 可能让
  `start > end`；`shadowedSeqs` 才是权威集合（`dsh-compaction/src/types.ts:102-110` 注释）。
- `usage` 为 `TokenUsage`（provider 报告的 summarization usage），可能缺席；
  `maxTokens` 可能缺席。
- `compaction/end.error` 是 `string`（由 `errorChain(error)` 生成，`region.ts:246`）；缺省或空串
  表示成功。我们的 `buildCompactionRecord` 把 `undefined | null | ''` 都视作无错误。
- `compaction/prune`（`dsh-compaction/src/types.ts:82-89`）由 tool-result pruner 发出，是独立的
  shadow-price 事件，**不属于** summary 事务；`dsh-compaction-tool-result-pruner/src/index.ts:157-170`
  显示它后接一个 `tool/result` 的 replace。适配器不捕获它，也不把它当 `compaction/end`。

### 2.2 成功路径的准确顺序

唯一的事务执行者是 `compactSurfaceRegion()`（`dsh-compaction-basic/src/region.ts:174-260`），
自动压力压缩（`agent/pre-step` → `compactIfNeeded('pressure')`）、溢出恢复
（`agent/request-error` → `compactIfNeeded('context-overflow')`）与手动 `/compact`
（`dsh-command-compact/src/index.ts:59-74` → `ctx.compaction.compactNow` →
`agent.runMaintenance`，`dsh-compaction-basic/src/index.ts:437-488`）都走它。

**成功时，从提交到发布的顺序为：**

1. `compaction/start` — `region.ts:211` 在第一次 `await summarize` 之前同步 append。
2. （异步 summarize；`summarizeCompaction` 在 `region.ts:400-445`）
3. `commitCompactionBody()` 同步追加：
   - `compaction/summary`（`region.ts:497-511`），
   - 然后 **立即** `user/message` checkpoint（`region.ts:512-515`），
   - `user/message` 的 `surfaceOp: { op: 'replace', startSeq: start, endSeq: end }`、
     `sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs]`。
4. `compaction/end`（无 `error`）— `region.ts:236-238`，在 `commitCompactionBody` 返回之后 append。
5. 仅手动压缩才 `await sessions.flush(session)`（`region.ts:254-260`、`index.ts:464-466`）；
   自动压缩不在此处 flush（宿主自己的耐久 checkpoint 策略负责）。

所以监听器实际看到的是：

```
compaction/start → compaction/summary → user/message(replace, checkpoint) → compaction/end
```

**`compaction/summary` 在 `compaction/end` 之前提交**；checkpoint user/message 位于二者之间，
且带 `source.kind === 'compact-checkpoint'`，适配器不会把它当成真实用户消息。

### 2.3 失败路径

`region.ts:222-252` 的 `try/catch`：

- **summarize / stability 校验失败**（尚未进入 commit）：catch 在 `:246`
  `session.append('compaction/end', { ...lifecycle, error: errorChain(error) })`。此时事件序列是
  `compaction/start → compaction/end(error)`，**没有 summary**。
- **commit 阶段失败**（例如 summary 已 append 但 checkpoint user/message append 失败）：
  `closing` 在 `region.ts:237` 才置 true；`commitCompactionBody` 内抛出时 catch 仍会 append
  `compaction/end(error)`。因此可能出现 `summary` 存在但 `end.error` 非空；**必须按 end 的
  error 判失败，不能只看 summary 是否存在**。
- 如果 `compaction/end` 自身的 append 抛错（`:248-249`），则没有可用的 end 事件；该 start
  未闭合，适配器不会捕获。
- 手动 `/compact` 的预期失败由 `ManualCompactionError` 转成用户可见文本
  （`dsh-command-compact/src/index.ts:19-56`），但**失败尝试仍在日志中留下
  `compaction/end(error)`**（`region.ts:246`）。

适配器的判定：`compaction/end` 的 `error` 非空 → `endedOk:false`，仅记健康状态，**不调用
`onCompaction`、不写 L1**；`compaction/end` 成功但没有匹配 summary → 先异步回读日志确认，
确实没有才记 `no-summary`（用于“监听器在 summary 之后才挂上”的热重载情形）。

### 2.4 checkpoint `user/message` 的精确形状

`region.ts:416-419` 构造消息：

```js
const checkpointMessage = createUserMessage({
  content: frameSummary(summaryResult.summary),
  source: compactCheckpointSource(compactionId, sourceCommandId),
})
```

- `source` = `{ kind: 'compact-checkpoint', compactionId, sourceCommandId? }`
  （`dsh-compaction/src/checkpoint.ts:18-41`；`isCompactCheckpointSource` 判据是
  `source.kind === 'compact-checkpoint'`，`:48-50`）。
- `content` 是 `ContentBlock[]`：`frameSummary()`（`dsh-compaction-basic/src/summarizer.ts:165-171`）
  返回 `[ {type:'text', text: CHECKPOINT_PREAMBLE + '\n\n' + '<compacted-summary>'}, ...summaryBlocks,
  {type:'text', text:'</compacted-summary>'} ]`；`CHECKPOINT_PREAMBLE` 与标签见
  `summarizer.ts:25-26, 52-53`。
- 事件上的字段：`surfaceOp: { op:'replace', startSeq: start, endSeq: end }`，
  `sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs]`（`region.ts:512-515`）。
- `data` 就是 `UserMessage`：`{id, role:'user', content, source}`（`dsh-llm/src/message.ts:163-173, 186-189`）。
  该 `user/message` 用 `replace` 进入 surface，不是真实用户输入。

---

## 3. `user/message` 与“真实用户消息”判定

### 3.1 数据形状

`dsh-session/src/types.ts:310`：`'user/message': UserMessage`，事件 `data` 即：

```ts
// dsh-llm/src/message.ts:163-173, 186-189
interface MessageBase {
  readonly id: MessageId
  readonly content: readonly ContentBlock[]   // text block: { type: 'text', text }
  readonly source: MessageSource
}
interface UserMessage extends MessageBase {
  readonly role: 'user'
}
```

`MessageSourceMap`（`dsh-llm/src/message.ts:135-140`）是可合并扩展的：常见 source kind 包括
`user`、`model`、`tool`、`system-prompt`；各插件自行声明自己的 kind，没有共享的 `plugin` 兜底
（注释 `:128-134`）。

### 3.2 真实用户提示的来源

- 浏览器 / RPC 路径：`dsh-api-session-controller/src/index.ts:299-304` 构造
  `{ kind: 'user', rpcId, clientTimeZone?, principal? }`；类型见
  `dsh-api-session-controller/src/types.ts:330`（`kind` 仍然是 `'user'`）。
- ACP 路径：`dsh-acp/src/session.ts:272-275` 构造 `source: { kind: 'user' }`。
- 两处都通过 `createUserMessage({ content, source })` 创建，随后 `agent.followup/steer`
  进入 inbox，再成为 `user/message`。
- `role` 永远 `'user'`；**`kind === 'user'` 才是直接人类提示**（含带 `rpcId` 的浏览器提示）。

### 3.3 需要排除的合成 `user/message`

| kind | 产生者 | 位置 | 是否真实用户 |
|---|---|---|---|
| `compact-checkpoint` | 压缩替换 checkpoint | `dsh-compaction/src/checkpoint.ts:18-50`, `region.ts:416-419,512-515` | 否 |
| `runtime-context` | `systemPrompt.context` 渲染的运行时上下文快照（`form:'snapshot'`，可带 `sections`） | `dsh-agent-loop/src/runtime-context.ts:12-15,76-92`；以 `surfaceOp:'append'` 落入 `user/message`（`agent.ts:445-450`） | 否 |
| `plugin:dsh-structured-memory`（`form:'recall'`） | v2 的 pre-step 回退注入 | 本仓库 `legacy/v2.js:1767,1953` | 否 |
| `schedule` | 定时提醒 | `dsh-schedule/src/runtime.ts:6-9,386` | 否 |
| 其他（`goal`、`skill`、`retry`、`user-rpc` 的 retry、插件自定义 `plugin:*` 等） | 各自 producer | `MessageSourceMap` 扩展 | 否（`retry` 的 kind 是 `'retry'`） |

**关键点**：`runtime-context` 快照也是以普通 `append` 进入 `user/message` 的
（`dsh-agent-loop/src/agent.ts:447-450`），所以**不能靠 `surfaceOp !== 'replace'` 判断真实用户**；
必须以 `data.source.kind === 'user'` 为主，并排除 `replace`。

本适配器导出的纯函数 `isGenuineUserMessage(event)` 的判据：

1. `event.type === 'user/message'`；
2. `event.data.role === 'user'`；
3. `event.data.source?.kind === 'user'`；
4. `event.surfaceOp` 缺省或等于 `'append'`（不能是 `{op:'replace', …}`）。

`extractUserMessageText(event)` 只拼接 `content` 中 `{type:'text', text}` 块的 `text`；图片等非文本块
不进入 `text`；同时容错接受字符串 `content`。不解析 `<compacted-summary>` 等标签（真实用户
判定已由 source kind 完成）。

**turn 不在 `user/message.data` 里**：`turn/start`（`{turn}`）与 `turn/end`（`{turn, reason}`）是
独立的 log-only 事件（`dsh-session/src/types.ts:289,298`）。适配器按 session 维护一个小的
`turn/start → turn/end` 状态，仅用于给 `onUserMessage` 提供 `turn`（`remember` 的
`captureRequestId` 绑定需要）；`turn` 缺失时为 `null`。

---

## 4. Agent 生命周期事件与 `agents.list()`

### 4.1 `agent/status`

- 类型：`AgentStatus = 'idle' | 'running'`（`dsh-agent/src/runtime-types.ts:129-136`）。
  `idle` 表示没有活动 driver；`running` 从 waking input 开始、持续到 driver 排空/关闭/checkpoint；
  销毁是 registry 移除，不是第三种状态。
- 事件签名（`dsh-agent/src/runtime-types.ts:301-310`）：
  `'agent/status'(this: Scoped<Agent>, payload: { agent: Agent; status: AgentStatus }): void`，
  `@mode emit`。
- 载荷里 `agent` 会被 dispatcher 注入（`dsh-agent/src/dispatch.ts:113-118,119-140`）；`emit` 对每个
  监听器隔离异常并吞掉 rejected promise（`:121-136`）。
- 触发：`AgentLoop.setPhase()` 仅在状态变化时 `this.dispatch.emit('agent/status', { status })`
  （`dsh-agent-loop/src/agent.ts:158-166`）。
- **手动 `/compact` 期间公开状态仍是 `idle`**：`Agent.status` 对 `phase.kind === 'maintenance'`
  返回 `'idle'`（`dsh-agent-loop/src/agent.ts:154-156`），而 `compactNow()` 通过
  `agent.runMaintenance` 运行（`dsh-compaction-basic/src/index.ts:437-444`）。因此不能用
  `agent/status` 判断手动压缩的成败，必须依赖 §2 的 `session/event`；适配器只在 `status ===
  'running'` 时持有 agent lease，手动压缩的抓取由 `session/event` 触发。

### 4.2 `Agent` 对象及 running/inbox 判定

- `Agent.id: SessionId` 是 session-backed 身份（`dsh-agent/src/types.ts:15-19`）；
  `agent.session`、`agent.inbox`、`agent.status` 在 `dsh-agent/src/runtime-types.ts:192-201` 声明。
- `Inbox`：`agent.inbox.nextTurn: UserMessage[]` 与 `agent.inbox.nextStep: UserMessage[]`
  （`runtime-types.ts:74-79`）。两者都非空代表仍有待处理输入。
- `ctx.agents.list()`：`AgentRegistry.list()` 返回**当前所有 live agent 的浅拷贝数组**（注册顺序，
  `dsh-agent/src/index.ts:652-658`）；`get(id)` 按共享的 agent/session id 查找（`:644-650`）。
  `list()` 不返回额外状态字段——状态要读 `agent.status` 与 `agent.inbox`。
- 本适配器的判定（`agentStateOf` / `collectRunningAgents` / `agentStatusOf`）：
  - `running = status === 'running'`；
  - `inboxPending = !running && (nextTurn.length + nextStep.length > 0)`；
  - `active = running || inboxPending`，`status` 记为 `'running' | 'inbox' | 'idle'`；
  - 若入参带显式 `overrideStatus`（事件 payload 的 status），以 payload 为准，但 inbox 仍参与
    活跃判定。
  - `inbox` 数量会出现在返回对象中；`collectRunningAgents` 只返回 `active` 的
    `{id, sessionId, status, running, inbox}` 条目。
- `agent/inbox/inserted` / `agent/inbox/claimed` / `agent/inbox/discarded` 也是可监听的 emit 事件
  （`runtime-types.ts:318,329,337`，payload 含 `agent` 与 `message`，`claimed` 另含 `turn`）。
  适配器监听它们以在 inbox 变化时重算 active/lease；即使不监听，`ctx.agents.list()` 的实时读取
  也能在调度器 tick 时看到 inbox 状态。

### 4.3 `agent/turn-stopping`

签名（`dsh-agent/src/runtime-types.ts:401-418`）：

```ts
'agent/turn-stopping'(this: Scoped<Agent>, payload: {
  agent: Agent; turn: number; signal: AbortSignal
}): Promise<void> | void       // @mode serial
```

语义（同段注释）：

- 在 turn 即将关闭、模型不再欠响应时触发，**在边界提交前 await 所有监听器**；监听器若要阻止关闭
  可通过 `agent.steer(...)` 加数据，机器会重新读取 inbox；不 steer 则关闭。
- 触发位置：`agent.ts:377-381`，仅当 `turnEnds` 且 `inbox.nextStep.length === 0` 时
  `await this.dispatch.serial('agent/turn-stopping', { turn, signal })`。
- 这是 **serial** 模式，处理器返回的 promise 会被等待；因此本适配器处理器保持同步、立即
  返回 `undefined`（不 `await` 调度器/模型/IO），只用于活动记录与 debounce。
- 它不是“Agent 已 idle”的保证：turn-stopping 之后若被 steer 还会继续下一步，idle 状态随后由
  `agent/status` 发出。为此适配器在 turn-stopping 只记录活动，lease 的获取/释放由
  `agent/status` 与 inbox 状态决定。

---

## 5. 启动补录：`sessionQuery` 与 `sessionPersistence`

### 5.1 `ctx.get('sessionQuery')`

服务名 `sessionQuery`（`dsh-session-query/src/index.ts:102-110` 的 `SessionQueryEngine`）。
`ctx.get(name)` 在服务未激活/缺席时返回 `undefined`，不抛错（Cordis
`cordis/src/reflect.ts:278-289`）。

相关方法（`dsh-session-query/src/index.ts`）与返回形状（`src/types.ts`）：

| 方法 | 位置 | 返回 |
|---|---|---|
| `listSessions(signal?)` | `index.ts:188-195` | `Promise<SessionRecord[]>`，**newest-first**；每条 `{header: SessionHeader, live: boolean, persisted: boolean, formatStatus?: 'current'|'migration-required'}`（`types.ts:42-51`）。**注意 session id 在 `record.header.id`，没有顶层 `id` 字段**。 |
| `listEvents(sessionId)` | `index.ts:283-291` | `Promise<SessionEventRecord[]>`，**升序 seq**；每条 `{sessionId, seq, type, time, surface}`（`types.ts:76-87`），其中 `surface: 'current'|'shadowed'|'log-only'`（`types.ts:39`）。**没有 `data`**，只能用于筛选事件类型/定位会话。 |
| `readSession(sessionId)` | `index.ts:197-213` | `Promise<SessionLogSnapshot>`：`{session: SessionHeader, inheritedEventCount, events: SessionEvent[]}`（`types.ts:66-73`），`events` 是经过 replay 校验的完整原始日志，**带 `data`**。可能抛错（持久化/格式/replay 校验失败，`:200-201`）。 |
| （附加）`readSurface` / `filterEvents` 等 | — | 本适配器未使用，不在 M0 必需范围。 |

补录路径（由 `src/adapters/compaction-capture.js` 的 `catchUpCompactions` 实现）：

`listSessions()` → 对每个 `record.header.id` 调 `listEvents(id)`，先按 `type` 筛出有
`compaction/end`（或 summary）的会话 → 只用 `readSession(id)` 取完整事件 → 找出成功
（`endedOk`）且不在 `coordination` 的 compaction 记录中的 `compactionId` → 交给
`onCompaction` / `captureCompaction`。普通对话不会被读取/回扫。`listEvents` 行不带 `data`，
所以不能只用 `listEvents` 做配对。

### 5.2 `ctx.get('sessionPersistence')`（兜底）

服务名 `sessionPersistence`（`dsh-session-persistence/src/index.ts:160-236` 的
`SessionPersistence`）。

| 方法 | 位置 | 返回 |
|---|---|---|
| `list(options?)` | `index.ts:228-233` | `Promise<readonly SessionPersistenceSnapshot[]>`，无顺序承诺；快照含 `{header: SessionHeader, formatStatus?, revision, eventCount?, sizeBytes?, location?}`（`index.ts:51-68`），**不含事件**。session id 在 `snapshot.header.id`。 |
| `open(id, 'read', options?)` | `index.ts:182-197` | `Promise<SessionHandle>`。`read` handle 不取得写所有权，其他 write handle/进程仍可持有写权（`:185-188`）。 |
| `handle.read(offset?, length?, options?)` | `handle.ts:73-83` | `Promise<{eventState, events: readonly SessionEvent[]}>`（`handle.ts:24-31`）；默认 offset 0、读取到末尾。 |
| `handle.close()` | `handle.ts:111-116` | `Promise<void>`；read handle 释放本地资源。补录在 `finally` 中调用。 |

补录兜底路径：`sessionPersistence.list()` 取得全部 `header.id` → 逐个
`open(id, 'read')` → `await handle.read()` 取 `events` → `await handle.close()` → 与
`sessionQuery` 路径相同的成功 compaction 筛选。若两个服务都不存在/无有效方法，
`catchUpCompactions` 返回 `{unavailable:true, …}`；本适配器的 `startupCatchUp` 同理会把
`unavailable:true` 透传给 plugin/doctor（`health.catchupUnavailable`），不会假装捕获完整。

---

## 6. `systemPrompt.context` 的同步 `text(context)` 语义

### 6.1 注册与回调

`dsh-system-prompt/src/index.ts`：

- `PromptContext`（`:113-125`）：`{name: string; order: number; text: string | ((context: AssembleContext) => string); interpolate?: boolean; required?: boolean}`。
  注释（`:119`）：`text` **在 assembly 与 admission refresh 时求值**；空文本不贡献内容。
  `interpolate` 默认 true，false 保留字面文本（`:121-122`）。
- `SystemPrompt.context(context)`（`:589-604`）：返回 **Cordis effect disposer**（`() => void`），
  同名注册会抛错（`name` 注释 `:115`）。
- `resolveContext()`（`:444-450`）：`typeof entry.text === 'function' ? entry.text(context) : entry.text`，
  **同步调用**，没有 await。
- `assemble()`（`:686-696`）调用 context providers 一次；随后 agent loop 在提交请求前调用
  `refreshContext(assembly, ...)`（`:664-684`），它会对已接受的 context 再次调用 provider 的
  `text(context)`。因此同一 step 内可能被调用多次（assembly + 每次 admission refresh/重试），
  `text` 必须**快、同步、无副作用、同输入同输出**；不能在回调内做 IO，也不应每次生成不同文本。
- `AssembleContext`（`dsh-system-prompt/src/index.ts:52-62`）：`{session?: Session; scope?: ScopeKey; signal?: AbortSignal}`；
  `dsh-agent` 扩展了 `agent?: Agent` 与 `modelSelection`（`dsh-agent/src/runtime-types.ts:18-24`）。
  agent loop 的 `assembleContextFor` 固定传入 `{agent, session: agent.session, scope: agent, signal?}`
  （`dsh-agent/src/dispatch.ts:174-176`），并传给 `assemble`/`refreshContext`
  （`dsh-agent-loop/src/agent.ts:296,433-435`）。
- **session id 可用**：`context.session` 是 live Session；`context.session.id` 即 SessionId。
  诊断用 `assemble()` 可以不带 session（`:54-55` 注释），所以回调必须容忍 `context.session`
  缺失并返回 `''`。

### 6.2 渲染结果与缓存稳定性

- context 贡献先经 `renderContextSections(assembly)` 过滤空文本（`dsh-system-prompt/src/index.ts:389-400`），
  再经 `joinContextSections` 拼成
  `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n…`
  （`:379-383`）。
- agent loop 将 sections 交给 `RuntimeContextProjection.project()`，生成
  `createUserMessage({content:[{type:'text', text:`<system-reminder>…</system-reminder>`}], source:{kind:'runtime-context', form:'snapshot', sections}})`（`dsh-agent-loop/src/runtime-context.ts:76-92`）；
  `project()` 会对比上次 retained sections，相同则返回 `undefined`（不重复注入）；
  sections 为空且有历史快照时生成 "Current runtime context: none." 清除消息（`:18-19, 79-90`）。
- 该 user/message 在 step 中按 `surfaceOp:'append'` 追加（`dsh-agent-loop/src/agent.ts:445-450`），
  因此**它会改变 user/message 流**，但不是真实用户消息（source.kind 为 `runtime-context`）。
- **对前缀缓存的关键**：同一修订下 `text()` 应返回相同字符串；后台 dream 完成改变了
  `getSnapshot` 的最新内容时，一个已 pin 的会话不能跟着变。B2 后：`getSnapshot(sessionId)`
  只读该会话自己的缓存、不回退 latest；冷启动无缓存时 `text()` 本次返回 `''` 并触发异步
  `refreshSnapshot`，刷新完成后下一次 assembly 返回缓存；首次成功快照建立 pin（当前修订）。
  首次组装按当前 cwd/workspace/project 计算 scope；cwd 迟到或切换 workspace 时在**同一 pin
  修订**下重算并返回新 scope 快照（旧 scope 文本不再返回）。显式 `/memory refresh` 重新 pin
  到当前修订并透传当前 scope；bridge `refresh` 同样。隐私写入（forget/purge/带隐私保护的
  rollback）的 `privacy_epoch` 是唯一例外：epoch 变化会使本地/跨进程的 pin 与缓存全部失效，
  强制按当前干净修订重建（本次 `''`）。
  该缓存与 `interpolate:false` 一起注册（memory 文本里的 `{{...}}` 不会被当变量展开）。
- 注册的 `name` 为 `'dsh-structured-memory'`，`order` 为 130（沿用 v2 的
  `MEMORY_CONTEXT_ORDER = 130`，见本仓库 `legacy/v2.js:309,1920`；DSH 没有为 memory 保留的固定
  order 常量，`CONTEXT_ORDERS` 定义在 `dsh-system-prompt/src/index.ts:234-244`）。

---

## 7. 适配器如何消费上述接口（`src/adapters/dsh-events.js`）

导出（plugin 入口可直接 import）：

```js
installSessionEventAdapter({ctx, getRepo, getConfig, scheduler, onCompaction,
  onUserMessage, onActivity, now, client?, getClient?, getNotes?,
  leaseTtlMs?, heartbeatMs?, maxPending?, pendingTtlMs?, maxRecent?})
  -> {dispose(), health(), resyncAgents(), flush()}

registerSessionInjectionContext({ctx, getRepo, getConfig, pins,
  getSnapshot, refreshSnapshot, sessionIdOf, now?, runtime?, name?, order?})
  -> {dispose(), health()}

startupCatchUp({ctx, getRepo, getConfig, client, now, onCompaction?, catchUp?, limit?})
  -> {recovered, scanned, unavailable, errors, details}

collectRunningAgents(ctx) -> [{id, sessionId, status:'running'|'inbox', running, inbox}]
agentStatusOf(ctx) -> {agents, active, running:[ids], inbox:[ids], anyActive}
agentStateOf(agent, overrideStatus?) -> {id, sessionId, status, running, inboxPending, inboxCount, active} | null
isGenuineUserMessage(event) -> boolean
extractUserMessageText(eventOrMessage) -> string
contentBlocksToText(content) -> string
pairCompactionEvents(events, sessionId?) -> [{compactionId, sessionId, summary, summarySeq,
  shadowedSeqs, shadowedRange, shadowedTokenCount, provider, model, summaryModel, usage,
  endedOk, error?, startSeq, sourceCommandId?, turn?}]
buildCompactionFromSessionEvents(session, events) -> compaction | null
sessionIdOfContext(context, sessionIdOf?) -> string | null
buildCompactionRecord({sessionId, startEvent, summaryEvent, endEvent}) -> compaction | null
```

### 7.1 `session/event` 处理器

- `compaction/start` / `compaction/summary`：按 `(sessionId, compactionId)` 在有界内存 Map 中
  记录事件，带 `maxPending`（默认 256）与 TTL（默认 10 分钟）淘汰；`compaction/end` 消费并删除。
- `compaction/end`：
  - `error` 非空 → 记录健康（`failedCompactionsSeen`、`recentCompactions`），**不抓取**；
  - 有 summary 且无 error → `Promise.resolve().then(...)` 调度捕获，**不在
    `session/event` 调用栈内执行**；`onCompaction(compaction, extra)` 的 `extra` 含
    `{sessionId, session, events, shadowedMessages, notes, source:'live'}`，其中
    `shadowedMessages` 由 `splitShadowedMessages(sessionId, events, shadowedSeqs)` 算出；
    `onCompaction` 缺省时动态 import `captureCompaction`（需 `getRepo/getConfig`），否则 no-op
    并在 health 记 `unhandled`；
  - 成功 end 但内存里没有 summary（热重载/晚挂载）→ 微任务回读 `session.readEvents()` /
    `sessionQuery.readSession()` 找该 compactionId 的 summary 再抓取，找不到才记 `no-summary`。
  - `compaction/end` 之后该 compaction 的内存 pending 条目被删除。
- `user/message`：仅 `isGenuineUserMessage(event)` 时：
  `scheduler.noteActivity({at: event.time, kind:'user', sessionId})`；
  同步调用 `onUserMessage({sessionId, text, seq, time, turn, event, session, scopeCtx?})`；
  以及 `onActivity({at, kind:'user', sessionId, session, event, seq, scopeCtx?})`。回调的 promise
  会被捕获并记入 health，不阻塞/不抛给宿主。
- 其他事件（turn/start、turn/end）只用于维护 per-session 当前 turn；其余忽略。

### 7.2 Agent 事件与 lease

- `agent/status`（payload `{agent, status}`）：计算 `agentStateOf(agent, payload.status)`；
  - active（running 或 inbox 有货）→ `scheduler.noteAgentStatus({agentId, status})`
    （`'running'` 或 `'inbox'`）、`scheduler.noteActivity({at, kind:'agent', sessionId})`、
    `onActivity(...)`，并通过 `repo.coordination.acquireLease({holder:
    'agent:<pid>:<agentId>', kind:'agent', sessionId, ttlMs: 90000})` 获取共享 lease；已持有则
    `renewLease(...)`；
  - idle 且 inbox 空 → `scheduler.noteAgentStatus({agentId, status:'idle'})`、记活动、释放 lease。
  - lease 由 `setInterval` 心跳续租（默认 90s TTL，30s heartbeat；timer 调用 `.unref()`）；
    per-agent Promise 链保证 running→idle 的乱序完成不会留下孤儿 lease。
- `agent/turn-stopping`（payload `{agent, turn, signal}`）：同步返回 `undefined`；
  `scheduler.noteActivity({at, kind:'turn-stopping', sessionId})` +
  `scheduler.noteTurnStopping({agentId})` + `onActivity(...)`；**不改 lease、不抓取、不写记忆、
  不调用模型**。
- `agent/disposed`、`agent/inbox/inserted`、`agent/inbox/claimed`、`agent/inbox/discarded`：
  重新计算 active 状态并同步 scheduler / lease（inbox 事件使用 live `agent.status` + inbox）。
- 安装时 `resyncAgents()` 读取 `ctx.agents.list()`：active 者获取 lease 并通知 scheduler；
  idle 者释放已有 lease；已不在 registry 的 tracked agent 释放 lease 并通知 idle。
- `dispose()`：调用全部 `ctx.on` disposer，清除心跳、同步释放所有 lease、清空内存表；
  `session/event` 等监听器立即不活跃。仍在异步执行的 capture 不被强制取消，但不会阻塞 dispose。
- `health()` 输出 `lastCompactionId`、`lastCompactionStatus`、`lastCompactionError`、
  `capturedAt`、`finishedAt`、`recentCompactions`、`pendingCompactions`、`activeLeases`、
  事件/用户消息计数、最后活动/错误等（doctor 可直接展示“最近一次 compactionId、捕获时间、
  失败/去重原因”）。`flush()` 等待当前所有被跟踪的异步任务（供测试/关闭前使用，宿主路径不调用）。

### 7.3 `registerSessionInjectionContext`

- `ctx.systemPrompt.context({name:'dsh-structured-memory', order:130, interpolate:false, text})`；
  返回 `{dispose(), health()}`，`dispose()` 调用宿主返回的 disposer；若 `systemPrompt` 不存在
  则不抛错、`health().installed === false`。
- `text(context)` 同步：取 `sessionIdOf(context) ?? context.session.id`；无 session → `''`。
- 缓存与 pin（B2）：先从 runtime/协调面读 `privacy_epoch`（`getPrivacyEpoch` /
  `runtime.getPrivacyEpoch`，每轮重读，所以其他进程的 forget/purge 也可见）；epoch 变化 →
  清本地快照/pin/冷却，`forceRepin:true` 异步刷新并返回 `''`，不采用任何旧快照。正常路径
  优先采用与 pin 对齐且 scope 未变的 runtime 会话缓存；`getSnapshot(sessionId)` 只返回该
  会话自己的缓存（不回退 latest）。无缓存/无 pin → 本次返回 `''` 并异步
  `refreshSnapshot(sessionId, {forceRefresh:false, pinRevision, context})`；刷新完成且 pin
  未移动后，下一次 assembly 返回缓存文本。普通提交不改变 epoch/pin，缓存文本保持字节稳定。
- scope：`runtimeScopeSignature` 合并 `runtime.sessionContexts` 与宿主当前
  `context.session.header.cwd`（宿主 cwd 优先）；首次组装按当前 cwd/workspace/project 计算；
  cwd 迟到或会话切换 workspace 使 scope 签名变化时，旧 scope 文本立即不再返回，并在**同一
  pin 修订**下触发 `scope-change` 刷新（无冷却），下一次 assembly 使用新快照，无需手动
  `/memory refresh`。
- `/memory refresh` → `runtime.refreshSession(sessionId, scopeCtx)`：pin 当前修订、保留当前
  scope、重建快照；下一次 assembly 采用新快照。`type:user/message` 不改变 scope。
- 任何异常（epoch/getSnapshot/pins/refresh 抛错）都吞掉并记入 `health().errors`，始终返回
  字符串。

### 7.4 `startupCatchUp`

- 解析 `getRepo()/getConfig()`，通过 `ctx.get('sessionQuery')` 与
  `ctx.get('sessionPersistence')` 取服务（可能为 `undefined`）。
- 两者都缺 → 直接返回 `{recovered:0, scanned:0, unavailable:true, errors:[…], details:[]}`。
- 否则动态 import `./compaction-capture.js` 并调用
  `catchUpCompactions({repo, config, client, sessionQuery, sessionPersistence, now, onCompaction})`；
  透传 lead 的 `onCompaction`，让 `runtime.lastCompaction`/notes/snapshot 在补录后更新，且不会
  重复抓取（实际由 ledger 幂等保证）。B4-C3 后默认不再截断最新 100 个会话：完整扫描所有
  列出会话（没有 compaction/end 的会话只做轻量事件类型扫描），显式 `maxSessions`/`limit`
  才分页并靠持久化 pass cursor（per source）跨调用/重启续扫；瞬时 list/read 错误不写入
  游标，下一轮重试；成功 ledger 行阻断、`detailId:null` 行仍可重试。
- 返回规范化 `{recovered, scanned, unavailable, errors, details}`；repo 不可用、import 失败、
  catchUp 抛错均转换成 `errors`，不向 plugin 抛出。

### 7.5 持久化 capture health 与 doctor（B4–B5）

- `runtime.health.capture` 由 `summarizeCaptureHealth` 读取 coordination jobs + 当前 store
  生成，刷新于捕获/回填/doctor/overview-keeper；`runtime.captureHealth()` 返回该摘要。
  字段包括 `counts`（total/captured/pending/capturePending/retryPending/failed/
  legacyPending）、`pendingJobs`/`failedJobs`/`legacyPendingJobs`、`checkpointOnly`、
  `nullDetailLedger`、`lastError*`；`ok` 仅在无 failed job 时为 true（pending 不使其为
  false）。因为从 DB/ledger 重建，重启后仍可见，不依赖内存 `lastCompaction`。
- `runtime.doctor()` 返回 `capture`、`captures` 与 `health.capture`，并保留 invariants/
  index/backup/dirtyV2/lock/pendingReviews/catchup 等诊断；`overview.evidence` 用真实
  激活谓词（见 `docs/v3/UI.md`）。以上均为假宿主/临时 store 测试覆盖，**不是 live 验证**。

---

## 8. 关键判定边界（实现时容易被误判的点）

1. **summary 是 `ContentBlock[]`，不是 string**；`extractCompactionEvents()` 归一化为 string，
   `captureCompaction()` 两者都接受。
2. **成功只看 `compaction/end` 无 error 且存在同 id 的 `summary`**；仅看到 summary 或仅看到
   end 都不够。commit 阶段失败可能留下 summary + end(error)，必须按 error 拒绝。
3. **checkpoint 不是真实用户消息**；`source.kind === 'compact-checkpoint'` 且 `surfaceOp` 为
   replace。`runtime-context` 也是 user/message 且 append；v2 插件 recall 是
   `plugin:dsh-structured-memory`。真实判据是 `source.kind === 'user'`。
4. **`status === 'idle'` 不代表没有工作**：inbox 仍可能有 `nextTurn`/`nextStep`；适配器把它
   计为 `'inbox'` active 并保留 lease。
5. **手动压缩期间状态保持 idle**（maintenance），不要用 `agent/status` 推断手动压缩结果。
6. **`agent/turn-stopping` 是 serial 且可能被 steer**：处理器必须同步/极轻；它不是 idle 状态。
7. **`session/event` 回调在 append 调用栈内同步执行**：只能入队/记录；抓取必须微任务化。
8. **`sessionQuery.listEvents` 行没有 `data`**，只有 `{sessionId, seq, type, time, surface}`；
   配对必须用 `readSession` 的完整事件。`listSessions` 的 id 在 `record.header.id`。
9. **`ctx.get(name)` 可返回 `undefined`**（服务未激活），调用方不得假定可用；缺失时 catch-up
   必须标 unavailable。
10. **session pin 在首次成功快照时建立**；同一修订内 `text()` 必须字节稳定；普通提交不换
    pin，显式 refresh 或隐私 epoch 例外才重建。`getSnapshot(sessionId)` 不得回退 latest；
    冷启动首轮可为 `''`。`interpolate:false` 防止 memory 文本的 `{{}}` 被展开。

---

## 9. M0 证据矩阵：已验证 / 仅源码 / 尚未 live 验证

### 9.1 已由源码核实

- `session/event` 签名、post-commit、同步回调、异常隔离、数组 append 顺序（§1）；
- Session/SessionHeader/SessionEvent 形状与 `session.id`（§1.2）；
- 压缩三个事件字段、成功顺序 `start→summary→checkpoint→end`、失败顺序与 error 语义、
  manual `compactNow` 走 `runMaintenance`（§2）；
- checkpoint user/message 的 source、`surfaceOp:replace`、`sourceEventSeqs`、framing 标签
  （§2.4）；
- `UserMessage` 形状与真实/合成 source kind 判定，包括 runtime-context 以 append 出现、v2
  `plugin:` recall（§3）；
- `agent/status` 取值/载荷/触发、`agent/turn-stopping` serial 语义与触发条件、`Agent` 字段、
  `AgentRegistry.list()` 行为、inbox 事件（§4）；
- `sessionQuery` 与 `sessionPersistence` 的方法/返回形状（§5）；
- `systemPrompt.context` 的注册/disposer、同步调用时机（assembly + admission refresh）、
  `AssembleContext.session` 可得、渲染为 runtime-context user/message 与文本稳定性要求（§6）。

### 9.2 已由测试覆盖（不依赖 live 宿主）

命令：`TEST_FILE=v3-dsh-events npm test` → **20/20 通过**（`tests/v3-dsh-events.test.mjs`）。
覆盖：

- 成功压缩：事件处理器同步返回、capture 只在微任务之后运行；未 resolve 的 capture 不阻塞
  `flush`/宿主；compaction 对象字段完整；health 状态/捕获结果更新；
- 失败 `compaction/end(error)`、无 summary 的成功 end：不抓取、原因可见；
- 同一 session 多次压缩、多 session 交错、乱序 end：按 `(sessionId, compactionId)` 正确配对；
- 热重载晚挂载（summary 已提交、监听器在 end 前才挂上）：从已提交 log 恢复配对并抓取；
- 真实 `captureCompaction` + 临时 repo 的集成：live 抓取生成 checkpoint detail 并写 ledger；
  真实 `catchUpCompactions` + 假 `sessionQuery` 的补录：成功恢复 1 条并写 checkpoint；
- 真实用户/合成消息判定；`user/message` 只对真实用户触发 scheduler + onUserMessage；
  注入消息（checkpoint / runtime-context / plugin recall）不触发；
- `agent/status` running 获取真实 SQLite lease、idle 释放、inbox-only 保持 lease；
  heartbeat 续租（在原始 TTL 之后仍 active）；`resyncAgents` 安装时与变更后核对；
  `agent/turn-stopping` 只记活动、同步返回、无 lease/无 capture；
- `systemPrompt.context` 同步返回缓存快照、首次 pin 修订、pin 更新后切换、缺 session/空记忆/
  异常/缺服务均返回安全值；`dispose` 调用宿主 disposer；
- `startupCatchUp` 参数透传（含 `onCompaction`）、缺服务 `unavailable:true`、catchUp 抛错封装；
- `dispose` 移除全部 7 个监听器、释放 lease、幂等。

B2 真实路径回归（假宿主 + 真实 `applyV3`/repository，非 live）：`tests/v3-runtime-injection.test.mjs`
（10）、`tests/v3-remember-entry.test.mjs`（7）、`tests/v3-b2-followup.test.mjs`（10）、
`tests/v3-privacy-loop.test.mjs`（7）覆盖：冷启动不回退旧 revision、外部提交后新会话 pin
当前修订、cwd/workspace/project 首轮作用域、refresh 透传 scope、普通提交 pin 稳定、隐私
epoch 本地/第二 runtime 缓存失效、`/remember` 与面板「记住此条」、共享根不 over-hide /
隐藏 children 不泄漏、cwd 迟到/切换重算 scope、rollback 保留隐私保护并 bump epoch。

### 9.3 仍需真实 DSH 0.3.0-rc.2 宿主的 M0 项目（未完成，不得假定通过）

1. **真实 `/compact` 与压力压缩各触发一次**：确认根级 `ctx.on('session/event')` 实际收到
   `compaction/summary` → checkpoint `user/message` → `compaction/end` 的顺序、`error` 字段与
   `shadowedSeqs` 与源码一致；确认 `/compact` 失败路径有 error end 且不捕获。
   当前仅源码 + 精确载荷假宿主；未启动 live 宿主。
2. **真实压力/溢出压缩**（`agent/pre-step`、`agent/request-error`）里 `compaction/start` 的
   `turn` 与监听器是否在预期 turn 内看到、是否有自动 prune 插入（`compaction/prune` 可能先于
   summary 出现，适配器忽略它，但需要 live 确认不会误配）。
3. **热重载后的捕获游标/配对**：本适配器内存配对不持久；跨“summary 已提交但 end 未到”的
   热重载已用“从 committed log 回读”测试覆盖；跨插件离线期间的压缩由 `startupCatchUp` 测试覆盖
   （假 `sessionQuery` + 真实捕获模块），但真实 DSH 服务返回形状尚未实机验证；
   热重载是否真的保留同一进程 `coordination.db` 连接、是否重复抓取需 live 验证（幂等由 ledger
   保证，但需观察）。
4. **真实 `shadowedSeqs` 取回原消息与 quote 校验**：`splitShadowedMessages` 已用测试事件验证
   roles；真实 DSH 的 shadowed 事件形状（尤其 assistant/工具/checkpoint 混排）与一次真实模型
   capture-extract（含超时/超预算 fallback checkpoint）仍是 live 项。
5. **真实 `sessionQuery` / `sessionPersistence`**：真实服务上的 `listSessions()/listEvents()/
   readSession()` 或 `list()/open(id,'read')` 返回形状与补录（离线期间成功压缩 → 重启补录）尚未
   在真实数据上跑；当前是源码 + 假 sessionQuery + 真实 capture 模块测试。
6. **真实 `tokenMeter` 精确计数**、12 KiB 注入块的实际 token 偏差、以及一次真实 `systemPrompt.context`
   在宿主中出现的快照文本：本模块只验证回调契约；精确 token 对照与 live 渲染需另做。
7. **真实宿主 loopback HTTP Origin/Host/auth 策略**（bridge 范围）：未验证；不以“127.0.0.1
   即安全”作为结论。
8. **桌面/Web 双进程共享状态**：lease 的单进程 SQLite 行为已测；跨进程 live 行为未测。
9. **live 根级监听器的实际注册**：`dsh-scope` 源码证明未带 tag 的监听器全局可见，但未在真实
   app 上实际挂载观察；M0 需确认插件 fiber 的 context 未带 scope。

### 9.4 M0 结论

- **规格冻结**：可以冻结为本报告 §1–§8 的接口；本仓库 `src/adapters/dsh-events.js` 已按此实现，
  20 条适配器测试（含 2 条真实捕获集成测试）全部通过。
- **M0 完成度**：**源码核实 + 契约/集成测试完成；live smoke 未完成**。在真实 0.3.0-rc.2 上完成
  §9.3 的第 1、2、5 项（以及后续 bridge 的 7）之前，不应把 M0 标记为整体通过；doctor 的
  `catchup-unavailable` 只覆盖“服务缺失”这一确定情况。

### 9.5 整改轮状态（2026-12-15，HEAD `f35764e`）

- 已提交：B1 存储/备份/迁移（`9954b92`）；B2 隐私/注入/入口（`2b4312c`、`5cc39a1`、
  `634caa5`）；B3-A 证据谓词/grounding/operator 验证（`318e78b`，follow-up `3f6ef70`、
  `33d17e3`）；B3-B 保护更新/接受/pending barrier/cursor/review lock（`5ba7aa9`、
  `ff3b973`）；B4 捕获原子/重试/回填/全量 catch-up/调度恢复/持久化 health（`d0c71ca`、
  `800a0b5`、`f35764e`）；B5 复核/注入卡/诊断/操作员入口（`0e591a7`、`771e38d`）。
- 全量 `npm test`：**506/506** 通过（112 条 v2 兼容 + 394 条 v3；假时钟 + 假 LLM + 临时
  store/假宿主，**不构成 live smoke**）。
- `npm run audit:wiring`：**0 violations**（注册命令 3、bridge actions 17、client post
  全部接线）。
- 已知边界：记录级 pin 仅 `/memory pin|unpin` 命令入口（无 bridge/UI/模型工具）；捕获
  回填/重试**没有 job 级租约**（并发可能重复调用模型，但只有一次提交获胜）；
  `runtime.health.capture`/`doctor.capture` 的 pending/failed/legacy pending 健康为
  持久化汇总（非 live 验证）。
- §9.3 的 live 项（真实 `/compact`/压力压缩、tokenMeter、sessionQuery、双进程、loopback）
  **状态未变，仍未验证**；真实模型 eval 未运行；**v3.0.0 未发布**。逐项进度与验收见
  [`docs/plans/2026-12-15-v3-audit-remediation.md`](../plans/2026-12-15-v3-audit-remediation.md)
  与 [`docs/v3/acceptance-matrix.md`](acceptance-matrix.md)。

---

## 10. 快速索引（源码位置）

| 主题 | 文件:行 |
|---|---|
| `session/event` 声明 | `dsh-session/src/index.ts:63-75` |
| `session/event` 实现（单条/批量/隔离） | `dsh-session-store/src/index.ts:57-79,389-417,479-495` |
| `Session.id` / `readEvents` / append | `dsh-session/src/session.ts:17-47,92-99,138-179` |
| `SessionEvent` 信封 | `dsh-session/src/types.ts:498-520` |
| `SessionHeader` | `dsh-session/src/types.ts:97-151` |
| 根级监听器全局可见 | `dsh-scope/src/index.ts:158-176` |
| `compaction/*` 类型 | `dsh-compaction/src/types.ts:19-90` |
| checkpoint source | `dsh-compaction/src/checkpoint.ts:18-50` |
| 压缩事务顺序/失败 | `dsh-compaction-basic/src/region.ts:174-260,400-445,479-528` |
| summary framing | `dsh-compaction-basic/src/summarizer.ts:25-26,52-53,160-171` |
| `/compact` / compactNow / maintenance | `dsh-command-compact/src/index.ts:59-74`; `dsh-compaction-basic/src/index.ts:437-488`; `dsh-agent-loop/src/agent.ts:154-156` |
| `UserMessage` / sources | `dsh-llm/src/message.ts:135-140,163-173,186-189` |
| 浏览器直接提示 source | `dsh-api-session-controller/src/index.ts:299-304`; `types.ts:330` |
| ACP 直接提示 source | `dsh-acp/src/session.ts:272-275` |
| runtime-context 注入 | `dsh-agent-loop/src/runtime-context.ts:12-19,76-92`; `agent.ts:445-450` |
| v2 plugin recall source | 本仓库 `legacy/v2.js:1767,1953` |
| `AgentStatus` / `agent/status` | `dsh-agent/src/runtime-types.ts:129-136,301-310` |
| `Agent` / `Inbox` / Agent id | `dsh-agent/src/runtime-types.ts:74-79,192-201`; `dsh-agent/src/types.ts:15-19` |
| `agent/turn-stopping` | `dsh-agent/src/runtime-types.ts:401-418`; `dsh-agent-loop/src/agent.ts:377-381` |
| `agents.list()` | `dsh-agent/src/index.ts:644-658` |
| inbox 事件 | `dsh-agent/src/runtime-types.ts:318,329,337` |
| `sessionQuery` 类型 | `dsh-session-query/src/types.ts:38-87` |
| `sessionQuery` 方法 | `dsh-session-query/src/index.ts:188-213,283-291` |
| `sessionPersistence` 类型/方法 | `dsh-session-persistence/src/index.ts:49-68,182-197,228-233` |
| `SessionHandle.read/close` | `dsh-session-persistence/src/handle.ts:24-31,73-83,111-116` |
| `PromptContext` / `AssembleContext` | `dsh-system-prompt/src/index.ts:52-62,113-125` |
| `context()` 注册 / 求值 / refresh | `dsh-system-prompt/src/index.ts:444-450,589-604,664-684` |
| `assembleContextFor` | `dsh-agent/src/dispatch.ts:174-176` |
| Cordis `ctx.get` 返回 undefined | `cordis/src/reflect.ts:278-289` |
| `compaction/prune`（非 summary 事务） | `dsh-compaction-tool-result-pruner/src/index.ts:157-170` |
