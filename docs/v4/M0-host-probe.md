# M0 宿主实机探针报告 — DSH 0.3.0-rc.2（v4）

> 日期：2026-12-15  
> 分支：`feat/v4-markdown-memory`  
> 目标宿主：`@deepseek-ai/dsh@0.3.0-rc.2`（Cordis `4.2.0`、`schemastery@3.20.0`），Node `v26.15.0`（要求 `>=22.5`）  
> 探针方式：**加载真实已安装的 DSH `0.3.0-rc.2` 编译产物并在独立 `os.tmpdir()` 内运行实机进程内探针（0 真实模型调用、0 读写用户 `~/.dsh`）**，辅以同版本源码核对（承接并扩展 [`docs/v3/M0-runtime-verification.md`](../v3/M0-runtime-verification.md)）。

---

## 1. 实测结论总览

| 核验项 | 验证级别 | 实测结果 | 对 v4 实现的硬约束 |
|---|---|---|---|
| `session/event` 同步投递与事件顺序 | **实机进程内执行通过** | `syncObservedDuringAppend: true`；8 条事件按 `user/message(append)` → `runtime-context(append)` → `compaction/start` → `compaction/summary` → `compact-checkpoint(replace)` → `compaction/end` → 失败 `compaction/end(error)` 精确投递 | 监听器内严禁同步磁盘/SQLite IO，耗时捕获必须推入微任务；`isGenuineUserMessage` 必须检查 `data.source.kind === 'user'` 且非 `replace` |
| `sessionQuery` 返回形状 | **实机进程内执行通过** | `listSessions()` 无顶层 `id`（`hasTopLevelId: false`，ID 在 `record.header.id`）；`listEvents(id)` 仅含 `{sessionId, seq, type, time, surface}` 且 `listEventHasData: false`；`readSession(id)` 含完整 `events` 且 `readSessionHasData: true` | 启动补录与 Opt-in 闲置提取必须先用 `listEvents` 轻量筛选，再用 `readSession` 取 `data`；不可读取 `record.id` |
| `sessionPersistence` 兜底接口 | **源码已核实**（本地解包环境缺 native `flock` 绑定未挂载持久化插件） | `list()` 返回含 `header.id` 的快照；`open(id, 'read')` 不占写锁，`handle.read()` + `finally { handle.close() }` | 补录实现 `sessionQuery` 主路径 + `sessionPersistence` 兜底，两服务均缺时诚实上报 `catchup-unavailable` |
| `systemPrompt.context` 同步契约 | **实机进程内执行通过** | `assemble()` 与 `refreshContext()` 均同步触发 `text(context)`（`syncCallCount: 2`）；`context.session.id` 与 `context.session.header.cwd` 可用；`interpolate: false` 原样保留 `{{unexpanded}}`；disposer 立即卸载 | `text(context)` 必须 0 同步 IO、从内存预热池 O(1) 返回；必须注册 `interpolate: false` 与 `order: 130` |
| `settings.mutate` 与 `.volatile()` 写回 | **实机 Cordis 4.2 + 源码核实** | 声明 `.volatile()` 的字段在运行时被 Cordis 注入为 volatile cell（`isVolatile === true`、带 `.get()`）；`dsh-settings/src/schema.ts` 的 `isVolatilePath` 仅允许修改 `.volatile()` 子树下的字段；非 volatile 变更会重挂插件 | `src/config.js` 所有可由面板/设置动态修改的字段必须标 `.volatile()`，且读取原始配置时统一通过 `unwrapVolatile()` 解包 `.get()` |
| `tokenMeter` 估算口径与 10 KiB 注入预算 | **源码 + 同口径实测通过** | `dsh-token-meter/src/estimate.ts` 固定启发式：`Math.ceil(chars / 4) + 4 (block) + 4 (role)`；工具 Schema：`Math.ceil(json.length / 4) + 4` | 见 §3 实测数据：10 KiB 注入块约 1,462–2,551 DSH 启发式 tokens，4 工具 Schema 仅 328 tokens（远低于 600 上限） |
| 子 Agent 识别 | **源码已核实** | `dsh-subagent/src/depth.ts`：`delegationDepthOf(agent)` 读取 `Math.max(agent.session.header.delegationDepth ?? 0, agent.options?.subagentDepth ?? 0)` | `isSubagentAgent(agent)` 检查 `delegationDepth > 0` 或 `subagentDepth > 0`（兼容 `parentSessionId` / `isSubagent` 兜底），子 Agent 仅开放 `memory_search` / `memory_read` |

---

## 2. 关键探针实测记录

### 2.1 `schemastery.volatile()` 与 Cordis 4.2.0 注入行为

在真实 `@deepseek-ai/cordis@4.2.0` + `@deepseek-ai/schemastery@3.20.0` 上加载测试插件：

- Schema 声明：`engine: z.string().default('v4')`（非 volatile），`autoDream: z.boolean().default(true).volatile()`，`idleMinutes: z.number().default(15).volatile()`。
- 实测 `apply(ctx, cfg)` 收到的对象：
  - `cfg.engine === 'v4'`（普通值）；
  - `isVolatile(cfg.autoDream) === true`、`typeof cfg.autoDream.get === 'function'`、`cfg.autoDream.get() === false`；
  - `cfg.idleMinutes.get() === 25`。
- 核对 `dsh-settings/src/schema.ts`：
  - `isVolatilePath(schema, path)` 要求目标路径或其祖先节点带有 `meta.volatile`，否则 `settings.mutate` 拒绝修改；
  - `plainConfig(value)` 递归调用 `isVolatile(v) ? plainConfig(v.get()) : ...`。
- **v4 落地方案**：`src/config.js` 提供纯函数 `unwrapVolatile(value)` 与 `normalizeConfig(raw, env)`，无论入参是 Cordis volatile cell、宿主扁平对象还是已归一化配置均可幂等读取；面板可改字段全部在插件 `Config` 中声明 `.volatile()`。

### 2.2 `systemPrompt.context` 实机行为

在真实 `SessionDataService` + `SessionProjectionRegistry` + `SystemPrompt` + `SessionStore` 上创建 `ArraySessionData`（`header.version = 4`, `isSeeded = false`, `cwd = <tmp>`）并注册：

```js
spSvc.context({
  name: 'dsh-structured-memory',
  order: 130,
  interpolate: false,
  text(context) { ... },
})
```

实测观察：
1. `await spSvc.assemble({ session: sess })` 同步调用 `text(context)`（第 1 次），传入的 `context.session.id === sess.id`、`context.session.header.cwd === tmp`。
2. `renderContextSections(assembly)` 完整保留字面量 `{{unexpanded}}`，未被模板插值。
3. `await spSvc.refreshContext(assembly, { session: sess })` 再次同步调用 `text(context)`（第 2 次）。
4. 调用 `disposeCtx()` 后再次 `assemble()`，`dsh-structured-memory` 区块完全移除。

### 2.3 `session/event` 与 `sessionQuery` 实机行为

在根 `Context` 上注册 `ctx.on('session/event', ...)` 并对真实 `Session` 依次 `append` 8 条事件：

1. 回调在 `sess.append(...)` 调用栈内**同步触发**（`syncObservedDuringAppend: true`）。
2. DSH `0.3.0-rc.2` 强制要求 `user/message` 显式携带 `surfaceOp`（`'append'` 或 `{ op: 'replace', ... }`），证实 `runtime-context` 快照同样以 `surfaceOp: 'append'` 写入 `user/message`，不能仅靠 `surfaceOp !== 'replace'` 区分真实用户消息。
3. `ctx.get('sessionQuery')` 实测返回：
   - `listSessions()`：`sessionCount: 1`，`hasTopLevelId: false`，`list[0].header.id === sess.id`；
   - `listEvents(id)`：`listEventsCount: 8`，键集合为 `["sessionId","seq","type","time","surface"]`，`listEventHasData: false`；
   - `readSession(id)`：`readSessionEventCount: 8`，`readSessionHasData: true`。

---

## 3. `tokenMeter` 10 KiB 注入与工具 Schema 实测对照

依据 `dsh-token-meter/src/estimate.ts`（`CHARS_PER_TOKEN = 4`、`BLOCK_OVERHEAD = 4`、`ROLE_OVERHEAD = 4`）：

| 样本 | UTF-8 字节数 | 字符数 (`length`) | DSH `tokenMeter` 启发式估算 | 备注 |
|---|---:|---:|---:|---|
| 10 KiB 中英混合 `<memory_context>` | 10,123 B | 7,615 | **1,912 tokens** | 常规日常双语项目满载形态 |
| 10 KiB 纯中文为主 `<memory_context>` | 10,128 B | 5,816 | **1,462 tokens** | BPE 实计约 ~2.3k–3.5k tokens |
| 10 KiB 纯英文 `<memory_context>` | 10,172 B | 10,172 | **2,551 tokens** | 英文满载上界 |
| v4 四个极简工具完整 JSON Schema | 1,295 B | 1,295 | **328 tokens** | 远低于方案 §4.1 规定的 `<= 600` tokens 红线 |

---

## 4. 探针边界声明（严格遵守真实模型门禁）

- 本报告全部探针均在本地临时目录运行，**未发起任何真实 LLM API 请求，未修改用户 `~/.dsh`**。
- 涉及真实模型调用的 live `/compact` 端到端压测与 Dream 质量/Token 基准评测，按计划 §9 / §10.4 保留至 **M2 真实模型授权暂停点**，经用户明确指定 `provider / model` 与预算上限后再执行。
