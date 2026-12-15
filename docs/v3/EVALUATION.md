# v3 评测方案（行为评测 + 自主性负担）

> 对应计划 §1.2、§8.3、M7。评测分两部分：**离线确定性检索评测**（随仓库可复跑，
> 不调用模型）与**opt-in 模型行为评测**（由用户显式选择模型后运行，不自动发起）。

## 1. 固定 eval 集

- 规模：从真实库**脱敏**抽取 30–50 个问题/任务（可另用合成夹具补边界）。每条包含：
  - `id`：稳定编号；
  - `query`：自然语言问题或关键词；
  - `layers?`：期望使用的层（`detail|key|experience|capability`）；
  - `expect`：期望命中的对象 ID 列表（按当前 store 的 ID；可在评测前导出快照）；
  - `negative`：**不应**应召回的过期/冲突/无关对象 ID；
  - `scope?` / `scopeCtx?` / `sessionId?`：范围与过滤条件；
  - `expectedLevel`（可选）：期望回答应达到的最高层（L1/L2/L3/L4）。
- 评测集文件不入库（含真实内容）；只把格式与统计结果放仓库。
  - 数据存放在 `~/.dsh/evals/` 或用户指定目录；
  - 例：`node scripts/eval-v3.mjs --root ~/.dsh/memory/v3 --set ~/.dsh/evals/v3-set.json --k 5 --json --burden`。
- 评测前记录：当前 `revision`、`coordination.db` 备份（`repo.backup({label:'pre-eval'})`）。

## 2. 离线检索指标（`scripts/eval-v3.mjs`，不需模型）

| 指标 | 定义 | 初始门禁建议 |
|---|---|---|
| `recall@k` | 每个 case 的 `|expect ∩ top-k| / |expect|` 的平均（k 默认 5） | 不差于 v2.22 基线（Phase 0 实测后冻结具体数值） |
| `top1Accuracy` | top-1 是否落在 `expect` 中 | 记录并跟踪，不设拍脑袋阈值 |
| `mrr` | 首个期望命中排名倒数 | 记录 |
| `staleLeakCaseRate` | top-k 含 `negative`（过期/冲突/不该召回）的 case 比例 | 低于 v2.22 基线 |
| injection bytes/tokens | 当前 store 注入块 `usedBytes`、`tokens.estimate`、各层 shown/total | 全量中文 ≤12,288 B ≈ ≤3.1k 插件估算 tokens；CJK-aware 口径，不拿 `len/4` 当真实 token |
| `staleLeakCaseRate` 按层 | 可扩展按 `expect` 层统计 | 记录 |

- 检索指标直接调用生产路径 `search()`（版本化 FTS 索引 + 共享过滤器），不另写一套。
- 基线存档：首次运行输出写入 `docs/v3/eval-baseline.md`（用户确认后）。

## 3. 自主性负担（`--burden`，来自 coordination.db / dreams）

| 指标 | 定义 | 目标 |
|---|---|---|
| `userActionsPer100NewMemories` | （review accepted + rejected + partial）/ 四层对象总数 × 100 | balanced 常规路径趋近 **0** |
| `autoAppliedRatio` | applied dreams /（applied + awaiting_review） | 记录；常规低风险整理应自动应用 |
| `pendingQueueAgeMs` | 待复核提案年龄 max/avg/count | 不无限增长；需查看时可见 |
| `rollbackRate` | 回滚次数 / applied 梦境数（可扩展统计） | 不恶化 |
| `cycles.total/today`、`usageToday` | cycle 数与 token 用量 | 受 `maxCyclesPerDay`、日预算约束 |
| `reviews.pending/accepted/rejected/stale/partial` | 复核状态分布 | 复核队列不被普通自动变更刷屏 |

**自动常规路径的验收**：`balanced` 下「成功压缩 → capture-extract → idle dream →
validator 通过的低风险 L2/L3 → 新修订」全程 0 个用户 accept；只有证据不足/单情境的
L4、受保护冲突、低置信/未解冲突、隐私硬擦除进入人工流程。集成测试
`tests/v3-e2e.test.mjs` 固定了这条零确认路径（假 LLM + 模拟时钟；B3-A 后为无证据不足
项的正例）。

### 3.1 证据门禁口径（2026-12-15 B3-A + follow-up / B3-B，评测必须按此判定）

- **统一激活谓词**：只沿 live active 紧邻下层计数；只算 live、未抑制、primary、非
  untrusted 且**实质支撑**目标的 L1。实质支撑 = 证据文本包含**完整**陈述，或共享
  meaningful units 足够且陈述覆盖 >50%（若证据自身覆盖 ≤50%，陈述覆盖需 ≥75%）；
  **反向包含**（短证据被长陈述包含）、否定极性不一致、仅共享停用词/一个 CJK bigram
  或短噪声均不算。checkpoint、失效/未激活下层、untrusted 均不计；`evidenceFor` 仅用于
  展示，不作激活依据。
- **L2 / L3 / L4 门槛**：L2 自动 active 需至少一条 primary 支撑 L1；L3 需
  ≥`minL2Sources` 条去重、live active L2 且 ≥2 个 primary 来源族；L4 自动 active 仅当
  全部 derived L3 live active+primary-rooted 且来自 ≥2 个**由 primary 证据来源族派生**
  的插件情境（scope 不参与；模型 `context` 忽略），或带一条 operator 签发的成功验证。
  模型 `validations` 被 patch schema 拒绝。
- **判分输入**：captured primary 的 `content` 必须是 shadowed 消息的逐字连续原文
  （≥6 规范化字符）且 `quote` 覆盖；模型改写/摘要按 checkpoint 计（不得算作 primary
  证据）。模型 `remember` 工具的 `content` 也必须被绑定消息/`quote` 覆盖，否则
  `content-not-grounded`。legacy captured primary（无 grounding 标记）按祖父条款。
- **人工通道**：单情境但结构合格的 L4 可由 `userAccept` 激活并写
  `userAccepted`/`acceptedBy:'operator'`/`acceptedAt`；`userAccept` 不得绕过 L3/L4
  结构证据门槛，也不得把惰性 candidate 算作接受成功（`insufficient-evidence` /
  `l4-insufficient-evidence`）。operator 验证现有 `/memory validate`、bridge
  `capabilities.validate` 与 L4 详情面板入口（均非模型工具）。受保护记录
  （pin/userAccepted/trusted）的语义/scope/证据图修改默认进复核，只有显式接受后生效。
- **自动常规路径**：balanced 下无证据不足项的 L2/L3 仍应零确认；`useful` feedback 不
  自动激活；`useless`/`expired`/`corrected` 使目标降级并级联其传递依赖的 active L3/L4
  为 contested（无关 sibling 不变）。任何 pending stage 停止 cycle；pending 输入保留在
  cursor 中直到接受/拒绝；存在可接受待审项的未解决复核（含 stale）时自动调度
  `pending-review`。这些行为应计入负担/稳定性指标（不得把被 pending 留住的输入当作
  已消费或把不可接受 op 当作可接受）。

## 4. 模型行为评测（opt-in，须用户选模型）

需要真实模型时，由用户显式在插件设置里选择 `memoryModel`（provider/model/档位），
再由人工触发 `/dream now` 或脚本调用 `runDreamCycle`，不得评测脚本自选模型。
每批从 5–10 条新 L1 的小批开始，记录 usage 与耗时；不要一次灌全库。

必须记录：

- **提炼**：L2 命题被引用证据支持的比例（人工/独立 judge + 确定性 n-gram 支撑打底）；
  重复项合并正确率；关键锚点（路径/命令/版本/数字/URL/哈希）保留率。
- **泛化**：L3 候选被 judge 认为“有情境、有结果、可复用”的比例；L4 跨情境支持是否
  真实——情境须来自插件派生的证据上下文（模型 `context`/`validations` 不计），无证据
  虚构率必须为 0。
- **检索行为**：过期/冲突事实误入率；每次 dream 的 token/时延/失败率/人工接受率。
- **泛化门禁**：所有 active 对象 100% 通过代码 validator；未支持论断不得 active；
  模型填写的 `validations` 一律拒绝；captured primary 必须逐字 grounding；评测集上
  检索命中不差于 v2.22，错误/过期进入上下文更低；具体数值待 Phase 0 基线确认后写入
  本节（不凭空拍门槛）。

## 5. 首版与整改轮状态（诚实记录）

- 离线检索/负担脚本已就绪；**真实模型 eval 尚未运行**（需用户选择模型并承担费用，
  符合“功能涉及模型选择或费用时必须由用户选择”的约束）。
- 截至 2026-12-15 HEAD `f35764e`：整改轮 **B1–B5** 已提交，包括 B3-A/B 证据与复核、
  B4 捕获/调度恢复、B5 复核/注入卡/诊断与操作员入口（`/memory backfill-captures`、
  `/memory validate`、`/memory pin|unpin`）。`npm test` **501/501** 通过（112 条 v2 兼容 +
  381 条 v3，假时钟 + 假 LLM/假宿主，**不是 live 验收**）；`npm run audit:wiring`
  **0 violations**。真实宿主 live smoke 与真实模型 eval 尚未完成；**v3.0.0 未发布**。
- `docs/v3/M0-runtime-verification.md` 记录了未在真实宿主上验证的项（真实 `/compact`
  时序、tokenMeter 精确用量、双进程 live smoke）。在真实库上运行 live smoke 与真实
  模型 eval 后，把结果补到该文档与本节；不得以单元/集成测试替代 live 记录。
