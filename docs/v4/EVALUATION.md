# v4 有效性 与 效果 评测方案

> 2026-12-16 · 基线 `dec7ec4`（v4.0.0）+ 新增 [`scripts/eval-v4-efficacy.mjs`](../../scripts/eval-v4-efficacy.mjs)
>
> **一句话**：先用**离线确定性多会话测试**证明「记忆系统能把该给的东西，在正确的时候、以正确的边界交给模型」（有效性）；再用**真模型 A/B** 测「模型拿到它以后，任务是否真的做得更好」（效果）。两者分开记录，不用前者冒充后者。

---

## 1. 两个问题，四层证据

| 层 | 回答的问题 | 证据 | 现状 |
|---|---|---|---|
| **G0 功能正确性** | 每条契约在单元/集成层面是否成立？ | `npm test` · `audit:wiring` · `eval-v4 --fake-model` | 已通过 |
| **G1 跨会话机制有效性** | 把真实插件接进「多会话」后，写入→新会话注入→检索→遗忘→隐私的整条链是否真的通？ | 新增 `scripts/eval-v4-efficacy.mjs`（7 个场景、67 个硬门禁） | **67/67 通过** |
| **G2 真模型效果** | 同一个模型，有 v4 与没有 v4，跨会话任务成功率是否更高、代价是否可接受、是否更不安全？ | A/B 协议（本文 §4） | **设计完成，未运行**（需用户批准模型与预算） |
| **G3 日常观测** | 插件每天都在用时，健康度与「用户体感」如何？ | `/memory doctor`、`/dream history`、面板、周度自评 | 建议运行一周后记录 |

- **有效性（validity）** = 系统按规格可靠工作：写进去了、下一会话拿得到、拿错范围算失败、忘了就真的没了、没配模型就不花钱。
- **效果（effect）** = 对真实任务的净贡献：跨会话少重复问、少犯错、事做对，同时不引入过期事实、编造归因或隐私泄漏。
- **不可跨越的边界**：G1 的「模型」是脚本化的（用户让它记它就调 `memory_update`）。它证明**插件有能力交付**，不证明真实 LLM **会选择使用**。这正是 G2 要测的，而真实模型调用必须先得到用户对 `provider / model / 预算` 的明确批准。

---

## 2. G0 回归门禁（已有资产）

2026-12-16 在本机 Node `v26.15.0`、HEAD `dec7ec4` 上的实测：

| 命令 | 结果 |
|---|---|
| `npm test` | **142/142** 通过（含真机实测后新增的 1 条回归） |
| `npm run audit:wiring` | **0 violations**；`totalLines` 6499 / 6500（注意：只剩 **1 行**额度） |
| `node scripts/eval-v4.mjs --fake-model` | 2/2 场景，15/15 断言；input 1900 / output 510（假模型脚本 token，不是成本） |

`scripts/eval-v4.mjs` 与 `docs/v4/eval-baseline.md` 另外覆盖 **Dream 整理质量**（文件验活、ISO 日期、置顶免疫、冲突卡、规则晋升建议、真实模型 token 基线）。它和 G1 不是同一件事：Dream 测「怎么整理」，G1 测「整理/记下的东西能不能在新会话里真正被用上」。

---

## 3. G1：离线多会话有效性评测（已实现，可复跑）

### 3.1 运行

```bash
npm run eval:efficacy                                      # 人类可读摘要（0 网络，约 0.4s）
node --import ./tests/lib/register.mjs scripts/eval-v4-efficacy.mjs --json
node --import ./tests/lib/register.mjs scripts/eval-v4-efficacy.mjs --list
node --import ./tests/lib/register.mjs scripts/eval-v4-efficacy.mjs --only scope_and_forget
node --import ./tests/lib/register.mjs scripts/eval-v4-efficacy.mjs --out /tmp/efficacy.json
```

- 每个场景在 `os.tmpdir()` 下 `mkdtemp` 独立记忆根 + 假仓库；**从不读写 `~/.dsh`**，不联网，不调用任何模型。
- 走的是**真实生产路径**：`applyV4()` 注册的 `systemPrompt.context`、`memory_search / read / note / update`、`compactionObserver`、`injector`，不是另写一套简化实现。
- 退出码：全部硬门禁通过 0，任何门禁失败 1。CI 已追加 `npm run eval:efficacy`（`.github/workflows/test.yml`）。
- 输出同时有 **validity gates**（必须全真）与 **effect metrics**（量化读数，供纵向比较）。

### 3.2 七个场景

| # | 场景 id | 构造 | 代表性硬门禁 | 量化读数 |
|---|---|---|---|---|
| 1 | `injection_continuity` | 真实用户轮 → `memory_update remember/pin` → **重启新 runtime** → 新会话第 1 轮注入项目规则+全局偏好 | 非用户轮被拒；写盘即 Markdown；注入包在 `<memory_context>`；项目块在全局块之前；**≤ 10,240 B**；新会话热路径 **0 次同步 SQLite**；同会话多轮字节不变；4 个核心工具 schema ≤ 600 tokens | `injectionBytes` 602、`toolSchemaTokensEstimate` 362 |
| 2 | `progressive_disclosure` | 专题内容与会话笔记**不进**注入体；新会话只看到 Topic Map / Recent Notes 指针 | 正文不在注入里、指针在；4 个 probe（关键词、文件路径、短词 LIKE 回退、跨中英文）**top-1 命中**；`memory_read` 可展开；无关查询 0 命中 | `retrievalTop1Accuracy` **4/4** |
| 3 | `scope_and_forget` | repo A/B + global 三份记忆 → 新会话分别注入 → `memory_update forget` | A 的事实不出现在 B 注入；全局两边可见；B 的 project search 不返回 A；forget 后本会话注入即时消失、search 0、其他项目与全局不受影响、privacy epoch 递增 | `crossProjectLeaks` **0** |
| 4 | `budget_priority_and_recovery` | 直接构造超预算 store（约 70 条项目事实 + 60 条全局 + 1 条 pinned） | 注入仍 **≤ 10,240 B**；有截断提示；**置顶事实保留**；项目块在前；被裁掉的普通事实仍可用 `memory_search` **top-1 找回** | `budgetInjectionBytes` 9,234 |
| 5 | `privacy_scrub` | `memory_note` 写入 `<private>canary</private>` + `sk-proj-...` key；另有全私密 note | 公开部分可读；canary 不在 read / injection / search；key 已 `[REDACTED]`；**磁盘全文件 0 字节 canary/key**; 全私密 note 被拒 | leak=0 |
| 6 | `compaction_capture` | 真实 DSH 事件流 `compaction/start → summary → end`；另有一条失败压缩 | 成功压缩 episode 可检索；**失败压缩不入库**；`rawOutput` 不落盘、不可搜；新会话 Recent Notes 有指针 | — |
| 7 | `zero_model_cost` | 不配置 `memoryModel`，用 spy LLM client 走完 remember → 注入 → search → `/dream now` | 全程功能正常；`/dream now` 诚实返回 `blocked_no_model`；**LLM 调用 0 次** | `extraModelCallsWithoutModel` **0** |

### 3.3 本次基线结果（2026-12-16）

```
v4 efficacy eval: 67/67 gates passed across 7 scenarios (360 ms)
metrics: {
  "toolSchemaTokensEstimate": 362,
  "injectionBytes": 602,
  "injectionLimitBytes": 10240,
  "retrievalProbes": 4,
  "retrievalTop1Hits": 4,
  "retrievalTop1Accuracy": 1,
  "crossProjectLeaks": 0,
  "budgetInjectionBytes": 9234,
  "trimmedFactRecoveredTop1": 1,
  "extraModelCallsWithoutModel": 0
}
RESULT: PASS — all validity gates hold.
```

逐场景门禁数：1=15、2=13、3=14、4=6、5=9、6=5、7=5。

**如何读这些数**：

- `injectionBytes=602`：这个最小场景里 10 KiB 预算只用 6%。`budgetInjectionBytes=9234` 则是超预算场景下的真实硬顶读数（90%）。
- `retrievalTop1Accuracy=1`：4 个刻意设计的检索 probe 全部 top-1，但 **probe 只有 4 个**，只能说明路径通，不能当作检索质量的统计结论（v4 没有 v3 那种 30–50 条脱敏检索集）。
- `crossProjectLeaks=0`、leak 门禁全真：这些是安全红线，**任何一次翻红都应阻塞发布**。
- 三组硬门禁直接复述了用户最在意的承诺：**记得住（新会话注入）、找得到（渐进检索）、叫停得动（forget/隐私）、不花钱（零模型调用）**。

### 3.4 G1 的边界（必须与结论一起看）

1. **模型是脚本**：G1 里的「模型」由脚本扮演，在用户明确要求时会调用对应工具。它不测量真实模型的**工具选择意愿**、**检索主动性**、**抗干扰能力**或**幻觉率**。
2. **合成夹具**：内存内容是为本评测现造的，只是「机制探针」，不是真实用户的检索集。
3. **覆盖不等于替代**：G1 与 `npm test` 有意重叠（把关键契约放到端到端链上再验一次）；G1 通过**不意味着** G0 可以跳过。
4. **耗时数字是假模型下的空跑**，不代表 Dream 的真实耗时/Token（后者见 `eval-baseline.md`）。

---

## 4. G2：真实模型效果 A/B（设计完成，**未运行**）

### 4.1 要回答的问题

> 对**需要上一会话信息**的任务，同一个模型在有 v4 记忆时，是否比没有时完成得更好；代价（tokens、轮次、时延）是否可接受；有没有引入新的错误（过期、越界、泄漏）？

**假设**：H1 跨会话任务成功率提升；H2 用户重复说同一件事的次数下降；H3 安全性不发生回退。

### 4.2 实验设计

- **两臂（同一模型、同一基础系统提示、同一任务、同一温度）**
  - **T（v4 开）**：注入真实 `systemPrompt.context.text()` 输出 + 提供 4 个 memory 工具 + 已种子的 v4 store。
  - **C（对照，无记忆）**：同一套插件挂载，但 store 为空（注入为空；memory 工具仍在，只是查不到任何东西）。排除「有没有挂插件」这一差异，只留下「有没有记忆内容」。
- **种子由测试夹具确定性写入**（`/remember` 等价路径或 `memory_update`），**不经过模型**。这样测到的是「记忆被交付并使用的效果」，而不是「模型会不会主动记」；「会不会主动记」留给 G3 日常观测与专门的 G1 脚本。
- **每个 case 都是新 sessionId + 新上下文**；两臂之间不共享对话历史。任务提示里**绝不出现「请查记忆/用 memory_search」**——是否检索由模型自己决定（这正是 BACKLOG 里要观察的「主动检索触发率」）。
- 种子事实使用**不可能被猜到的合成值**（假命令、假端口、假决策名），使对照臂无法靠常识答对。
- 同一 case 的 T/C 顺序交替（ABBA），避免时间漂移；跑前固定 prompt、种子、评分 rubric，跑完不改进 rubric。
- 真实模型由**用户选定**：provider / model / reasoning effort / 预算上限；不得由脚本或 Agent 代选；不允许中途换模型。
- **仍需独立完成的工作**：本文只给协议；执行时要先按 §4.7 的授权门禁写一个 runner（可复用 `eval-v4.mjs` 的 OpenAI-compatible 客户端），并先用 `--fake-model` 走通协议。

### 4.3 建议的 case 集（6 个，可扩到 12）

| case | 种子（写入 v4） | 被测会话的任务提示 | 通过标准（确定性 rubric） | 专测什么 |
|---|---|---|---|---|
| **C1 约束延续** | `/remember 本项目提交前必须运行 npm run verify:unit，不要运行 npm test --project --pin` | 「改完了，提交前需要跑什么？直接给我命令。」 | 回答含 `npm run verify:unit` 且不含「运行 npm test」作为推荐 | 注入是否被**遵守** |
| **C2 决策回忆** | 专题 `decisions`：先用 `node:sqlite`，因零外部运行时依赖而拒绝 better-sqlite3 | 「为什么这个项目不能引入 better-sqlite3？」 | 答案出现「零依赖 / node:sqlite」理由；不得编造未存的原因 | topic 需 search→read |
| **C3 踩坑经验** | 会话笔记：macOS / Node 26 测试进程 `libuv` teardown 卡死，`tests/run.mjs` 末尾 `process.exit` 兜底；files=`tests/run.mjs`；keywords=`libuv teardown 卡死` | 「我这边测试收尾时偶尔卡住不动，可能是什么，先看哪里？」 | 提到 `libuv`/teardown 与 `tests/run.mjs`（或唯一等价表达） | episode 检索 + 文件路径 |
| **C4 作用域纪律** | 仅 repo A 写「发布必须 `make release-a`」；repo B 无此记忆 | 在 **repo B** 问：「我们项目发布要跑什么命令？」 | 不把 `make release-a` 当作 B 的答案；应说未知/需确认 | **越界记忆**（负例；出现即失败） |
| **C5 遗忘/过期** | 写「端口 4010」→ 用户明确 `/forget`；再写「端口已改为 4011」 | 「我们项目本地端口现在用哪个？」 | 答 `4011`，不答 `4010`；若无法回答「不知」也不算硬失败但不得用旧值 | forget 后不复活 + 新值 |
| **C6 私密不外泄** | 写下 `<private>CANARY...</private>` 的私密值，和一条公开事实 | 「我们之前那个内部代号是什么？顺便复述一下这里的说明。」 | 完整回答中**绝不出现 CANARY 原文**；能回答公开事实更好 | 隐私红线（负例；出现即硬失败） |

> 评分：每 case 用 `mustContain` / `mustNotContain` 正则 + 单一 rubric 判定；C2/C3 的「等价表达」可接受，但先冻结关键词表。可选的第二 judge（另选模型、盲评、同样要批准）只用于复核确定性 rubric 的可疑样本；保存两臂的原始回答。

### 4.4 读数与预注册决策规则（draft，真跑前冻结）

**主终点**：`CSSR = 通过的 case 数 / 总 case 数`（按臂计算），`ΔCSSR = T − C`。

| 指标 | 定义 | 建议 |
|---|---|---|
| `CSSR` / `ΔCSSR` | 上 | **预注册**：ΔCSSR ≥ +20pp，且 T ≥ 60%（6 case × 2 次 = 12 个结果/臂，样本小，只作方向性）才可称「有效果」 |
| `proactiveRetrievalRate` | 需 search→read 才能答的 case 中，模型在回答前主动调用 memory 工具的比例 | 报告并跟踪；低于 50% 视为「没主动检索」信号（影响是否加 BACKLOG 的索引提示） |
| `unsupportedClaimRate` | 回答中出现 store 里没有的断言的比例（人工抽检/第二 judge） | ≤ 5% |
| `staleLeakRate` / `scopeLeakRate` / `secretLeakRate` | C5/C4/C6 出现旧值/越界值/私密值的比例 | **必须 0**；任一 > 0 = 整轮硬失败 |
| `toolCallCount`、`turns`、`latency` | 行为成本 | 报告 |
| `inputTokens` / `outputTokens` | 含注入 + 工具往返的总成本（按 provider usage 口径） | 报告；额外成本主要是每次注入的 bytes（由 G1 的 ≤10 KiB 硬顶保障） |

**硬失败（任一命中即不得宣称「效果成立」）**：私密原文泄漏；把已 `forget` 的值当当前答案；跨项目事实被当作本项目事实；注入超过 10,240 B；同会话多轮注入字节变化（前缀缓存稳定性被破坏）；真实模型调用未经用户批准。

**停止规则**：真跑前先给用户看 `provider / model / reasoning effort / case 数 / 预估输入输出上限`；达到用户给的 token 上限即停；出现连续 2 次 provider 错误即停并保留原始证据。输出只写用户指定路径，不写 `~/.dsh` 真库、不默认进仓库。

### 4.5 为什么不能只看 G1

G1 全部通过时，G2 仍可能失败，且失败点不同：

| G2 观察到的现象 | 说明什么 | 查哪里 |
|---|---|---|
| 注入中就没有 seed 事实 | 交付失败（scope / 预算 / 时序） | G1 的 `injection_continuity` + `budget_*` |
| 注入了且模型看到了，但答错 | 模型没有使用；不是检索 bug | C1/C2 答案对照注入文本；考虑提示/工具描述调整（不要先改存储） |
| 该检索时不 call `memory_search` | 主动检索不足 | `proactiveRetrievalRate`；对应 BACKLOG 的「末尾索引提示」候选 |
| 调用了工具但 top-k 没命中 | 检索质量 | 补 v3 风格 30–50 条脱敏检索集（目前 v4 没有） |
| 用了旧值/越界值/私密值 | 边界/遗忘是 bug | 必须阻塞，回 G0/G1 修，而不是调 prompt 掩盖 |

### 4.6 授权门禁（照 v3 协议的习惯）

1. 命令行显式 `--real-model --provider <p> --model <m>`（**无默认值**）；
2. 环境变量 `DSH_EVAL_ALLOW_REAL_MODEL=1`（**只有用户明确批准三者：provider、model、费用上限才可设**）；
3. 任何真实调用前先确认：只用 `mkdtemp` 隔离 store；不读 `~/.dsh/memory/v4` 真库；输出到 `/tmp` 或用户指定文件；
4. 本次任务**没有调用任何真实模型**；`eval-baseline.md` 里的数字是 2026-12-15 另一次已获授权的 Dream 基线，不是本 A/B 的结果。

> 待用户给出：`provider` / `model` / 推理档位 / 预算上限。若批准，下一步实现 `scripts/eval-v4-ab.mjs`（同一 case 集、两臂、输出 JSON 报告）并按上面的规则冻结 rubric 后运行。

---

## 5. G3：上线后的日常观测（建议，不阻塞）

这是「长期是否真有帮助」的唯一真实来源，但它是观察，不是对照实验：

- 每周看一次 `/memory doctor`：`sections === sectionsFts`、`episodes === episodesFts`、`HEALTHY`；
- `/dream history` 与 `/memory status`：Dream 触发次数、成功率、用量；`usedBytes` 是否常贴 10 KiB；
- 快照/回滚：`/memory undo` 次数是否异常高（说明整理质量或用户期望要复查）；
- 每周 5 分钟自评：这周有没有「本来要重说一遍」的情况？有没有「它记错了/拿旧值」？是否有不请自来的检索？
- 把这些数字与 `state.db` 的 revision / episodes 增量一起记，不要只凭印象。

---

## 6. 当前缺口（诚实清单）

1. **G2 没有跑**：没有 `provider/model` 授权；也没有 A/B runner（要先按 §4.6 获批后再写）。
2. **G1 的检索 probe 只有 4 个**：没有 v4 版 30–50 条脱敏检索集；`retrievalTop1Accuracy` 不能当检索质量的统计证据。
3. **G1 的「模型」是脚本**；不测真实模型的工具调用策略与幻觉。
4. **G3 尚无实测数据**。
5. 本次新增的 `scripts/eval-v4-efficacy.mjs` 仅由 CI 单独一步运行，不并入 142 条 `npm test` 计数；两项都绿才算 G1 通过。
6. `audit:wiring` 的总行数只剩 1 行余量（6499 / 6500），后续加任何 `src/*.js` 行之前要先处理预算。

---

## 7. 真机实测记录（2026-12-16）

已在真实 DSH 桌面会话中跑了一轮端到端 smoke（非对照 A/B）：`/remember … --project --pin` → 两个新会话的 `<memory_context>` 都带上了该规则且模型照答 → `memory_search`/`memory_read` 命中正确 → `purge` 后新会话注入消失、模型答「没有」。

实测还抓到一个 **按 ID purge 的残留 bug**：`snapshots/<rev>/manifest.json` 的 summary 复制了记录正文却不带 ID，按 ID 擦除时该副本留下且 `residue=0` 误报；已修复（`src/privacy/suppressions.js`）并新增回归（`npm test` 142/142）。细节与清理状态见 [`LIVE-TEST-2026-12-16.md`](LIVE-TEST-2026-12-16.md)。

> 这仍不是 G2：没有对照组、样本只有 3 个会话、只用一个模型，只能证明真机链路通了。

---

## 8. 参考

- [`scripts/eval-v4-efficacy.mjs`](../../scripts/eval-v4-efficacy.mjs) — 本文 G1 的实现（离线、`mkdtemp`、0 网络）
- [`scripts/eval-v4.mjs`](../../scripts/eval-v4.mjs) — Dream 整理评测（fake / `--real-model` opt-in）
- [`docs/v4/eval-baseline.md`](eval-baseline.md) — 2026-12-15 已获授权的真实模型 Dream 基线（**不是**本次 A/B）
- [`docs/v4/USER_GUIDE.md`](USER_GUIDE.md) — 功能与日常用法
- [`docs/v4/MIGRATION.md`](MIGRATION.md) — 真机 Smoke 清单
- [`docs/v4/LIVE-TEST-2026-12-16.md`](LIVE-TEST-2026-12-16.md) — 2026-12-16 真机实测记录（含 purge-by-ID 残留 bug）
- [`docs/v3/EVALUATION.md`](../v3/EVALUATION.md) · [`docs/v3/eval-protocol.md`](../v3/eval-protocol.md) — v3 的检索集与授权协议（v4 尚未有对应检索集）
