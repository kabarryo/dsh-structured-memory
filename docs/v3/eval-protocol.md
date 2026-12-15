# v3 行为评测协议（B6 / M7 准备稿）

> 状态：**评测协议 + 确定性 dry-run / fake-model harness 已就绪；真实模型 eval 尚未运行**。
> 真实模型结果必须在用户明确批准 provider / model / 费用后，另建 `docs/v3/eval-baseline.md` 填写
> （模板见本文 §6）；本文件不预填任何真实模型数字。
> 配套：[`EVALUATION.md`](EVALUATION.md)（离线检索指标与负担指标）· [`acceptance-matrix.md`](acceptance-matrix.md) · [`../plans/2026-12-15-v3-audit-remediation.md`](../plans/2026-12-15-v3-audit-remediation.md) B6/M7。

## 1. 目的与边界

`scripts/eval/run.mjs` 是 v3 行为评测 harness，覆盖六类 intent：

| intent | 类别 | 确定性 case |
|---|---|---|
| a | capture primary 逐字 grounding/精确性；弱支撑/否定不激活；L4 无自证/情境伪造 | `capture-grounding`、`evidence-weak-support`、`evidence-negation`、`evidence-l4-self-validation`、`evidence-context-forgery`、`evidence-l4-cross-context` |
| b | pending barrier / accept / reject / cursor / stale | `pending-barrier-accept`、`pending-reject-cursor`、`pending-stale-retain` |
| c | capture 并发 once-only / capture_pending backfill | `capture-concurrency`、`capture-backfill` |
| d | injection 冷启动 / scope / pin 诚实 | `injection-cold-scope-pin` |
| e | 隐私 / token 账本 / purge / forget + epoch | `privacy-token-redaction`、`privacy-purge`、`privacy-forget-epoch` |
| f | scheduler 恢复 / 再武装 | `scheduler-crash-recovery`、`scheduler-rearm` |

另有一条**默认 SKIP** 的 opt-in 真实模型批次 `real-model-batch`（§4）。

**不是替代品**：确定性 case 用脚本化假模型验证 harness、门控和不变量，**不衡量真实模型的提炼/泛化质量、时延或费用**；也不能替代真实 DSH live smoke（真实 `/compact` 时序、tokenMeter、双进程/真实 home）或 `EVALUATION.md` 要求的 30–50 条脱敏检索集。真实模型结果未获得用户批准前不得运行，也不得用 fake-model 结果宣称 M7 完成。

## 2. 安全与数据

- 每个 case 用 `mkdtemp` 建自己的临时 v3 store（`memoryDir` + `v3Root`）；**不读取/写入 `~/.dsh`**；不访问 live 数据。
- 默认模式（`--dry-run` / `--fake-model`）在进程内安装网络守卫：`fetch` 与 `net.Socket.connect` 被替换为抛错计数器，结束后恢复；报告记录 `network.deterministicGuard.count`，期望为 0。默认 fake 客户端是进程内脚本，不会发网络请求。
- 报告默认写到 `/tmp/dsh-eval-v3-<mode>.json` 和 `.md`；`--out` 可指定路径，但 harness 拒绝写入 `~/.dsh` 或仓库目录（结果不提交；经批准的摘要由人粘贴进 `eval-baseline.md`）。
- 所有内容为合成夹具；真实模型批次的输出也只落在临时 store 和 `/tmp` 报告里，不入库。

## 3. 如何运行（确定性）

```bash
# 默认 dry-run（= fake-model，零网络、零模型费用）
node scripts/eval/run.mjs

# 显式 fake-model（同一确定性套件，用于 CI/记录）
node scripts/eval/run.mjs --fake-model --out /tmp/dsh-eval-v3-fake-model.json

# 只跑指定 case / 查看清单 / 覆盖报告中的测试计数
node scripts/eval/run.mjs --cases capture-grounding,pending-barrier-accept
node scripts/eval/run.mjs --list
node scripts/eval/run.mjs --test-count 493
```

- Node 要求：与测试套件一致（本机 Node 26.15.0；依赖 `registerHooks`，实际需 Node ≥22.15）。harness 自注册三个 DSH 包的本地 stub（`scripts/eval/stubs/`），不需要 DSH 宿主或已安装 peer deps。
- 退出码：`0` = 无 FAIL（SKIP 允许）；`1` = 有 FAIL；`2` = 参数/真实模型 gate 拒绝。
- 输出 JSON schema：`dsm.eval.report/1`；包含 `mode`、`meta.git`（commit/branch/dirty）、`meta.testCount`、`summary`、`network`、`fakeModel`（阶段覆盖/调用/脚本 token）、`realModel`、`cases[]`、`limitations`。每个 case 含 `status`、`expected`、`actual`、`checks[]{name,expected,actual,ok}`、`evidence`、`durationMs`、`modelCalls`。

当前确定性结果（实际 commit/测试数见报告 JSON 的 `meta`）：**17/17 PASS，1 SKIP（real-model-batch），0 FAIL；fake 调用 17 次，覆盖 `capture`、`integrate`、`distill`、`generalize`；网络守卫尝试 0 次。** 本次运行（2026-12-15，工作树有并行改动）记录 commit `5347285`、静态扫描测试数 501（`tests/README.md` 文档数仍为 490，待测试稳定后统一）；harness 不运行 `npm test`，完整套件计数由 operator 在最终基线 commit 另记。新增回归见 `tests/eval-harness.test.mjs`（3 条，其中 2 条分别用 `--cases` 过滤跑完全部 17 个确定性 case）。

### 3.1 与验收矩阵的对应

| 矩阵行 | 本 harness 覆盖 | 说明 |
|---|---|---|
| A6 压缩成功自动捕获 | `capture-grounding`、`capture-concurrency` | 假模型模拟 capture 边界输出；真实模型截断/超时边界仍待真实模型 eval 与 live smoke |
| A7 无模型/失败兜底与重试 | `capture-backfill` | 无模型 checkpoint + `capture_pending`；dry-run 列表；confirm 追加 linked primary；幂等 |
| C2 查看复核与用量 | 部分：pending case 断言真实 runner 产出的 review/validation artifact 形状 | UI 渲染、usage 展示与实际 `/dream review` 文本未在 harness 中执行（由 UI/命令回归覆盖） |
| C3 复核接受/拒绝/部分/stale | `pending-barrier-accept`、`pending-reject-cursor`、`pending-stale-retain` | balanced barrier、cursor、accept/reject/stale 重提；partial 由现有单测覆盖，未单列 case |
| C6 L4 泛化与验证 | `evidence-l4-self-validation`、`evidence-context-forgery`、`evidence-l4-cross-context` | 模型 validations 拒绝、同证据伪造情境被派生谓词合并、≥2 真实派生情境正例 |
| C7 证据门槛诊断 | 间接：`evidence-weak-support` 断言 op decision/reason/cursor | 面板“为什么 L3/L4 是 0” UI 卡未在本 harness 中渲染 |

其余矩阵行（迁移、备份、live smoke 等）不在本文件范围，仍按 B6 各自证据执行。

## 4. 真实模型路径（opt-in，默认禁用）

**硬门槛（全部满足才会发起网络调用）**：

1. 命令行显式 `--real-model`；
2. 显式 `--provider <provider>` 和 `--model <model>`（**没有默认模型/提供方，脚本不代选**）；
3. 环境变量 `DSH_EVAL_ALLOW_REAL_MODEL=1`（**只有用户明确批准 provider、model 与费用后才可设置**）；
4. 用户提供的 OpenAI-compatible 传输：`DSH_EVAL_LLM_CHAT_COMPLETIONS_URL`（完整 URL）或 `DSH_EVAL_LLM_BASE_URL`（自动追加 `/chat/completions`），以及非本地端点所需的 `DSH_EVAL_LLM_API_KEY`。harness 不内置任何端点、key 或模型默认值。

任一条件缺失时，harness 在运行任何 case 或发起网络前拒绝（退出 2），stderr 列出缺失项。`--provider`/`--model` 不带 `--real-model` 也会被拒绝。真实模式下先跑同一套 17 个确定性 case（仍走网络守卫），**之后**才允许运行单个小批次真实模型 case；该批次只使用临时 store。

**命令模板（仅在用户批准后，以用户选定的值替换尖括号；不得由 agent 代填模型）**：

```bash
DSH_EVAL_ALLOW_REAL_MODEL=1 \
DSH_EVAL_LLM_CHAT_COMPLETIONS_URL='<https://provider.example/v1/chat/completions>' \
DSH_EVAL_LLM_API_KEY='<user-provided-key>' \
node scripts/eval/run.mjs --real-model \
  --provider '<user-approved-provider>' \
  --model '<user-approved-model>' \
  --reasoning-effort '<user-approved-effort>' \
  --out /tmp/dsh-eval-v3-real-model.json \
  --max-real-calls 6 --max-real-tokens 120000
```

**调用与 token 估算（规划值，不是报价）**：

- 真实批次：1 次 capture-extract 调用（生产路径在 `max_tokens` 截断时最多再重试 2 次）+ 最多 3 次 dream 调用（`integrate` → `distill` → `generalize`；遇 pending/no-input 提前停止）；合计约 **2–6 次调用**，默认硬上限 `--max-real-calls 6`、`--max-real-tokens 120000`（输入+输出；到限即停止后续调用）。
- 粗略 token：**输入约 15k–40k，输出约 4k–12k**（依赖 provider chat template、reasoning effort 与实际 prompt/输出长度；高 reasoning 模型可能更多）。**费用必须由用户按所选 provider 的定价确认；本文件不假设任何美元金额。**
- 每次调用记录 `stage/inputTokens/outputTokens/cacheTokens/elapsedMs/finishReason`，汇总写入报告 `evidence.usage` 与 `evidence.calls`（不含 API key）。

**真实批次做什么**：临时 store 上运行 1 次真实 capture（用户消息含包管理器/发布迁移/部署端口等清晰事实），再补 3 条确定性 primary 以保证下游有输入，然后跑 balanced `integrate → distill → generalize`。评测硬门禁与观测：

- 硬门禁（PASS/FAIL）：store `validateStore` 通过；captured primary 的 ungrounded 数 = 0；模型写入的 validations 数 = 0；capture 至少产出 1 条 primary；dream 至少产生 1 条 active L2；确实发生了真实模型调用。
- 观测指标（写入 `evidence`，首轮基线前不冻结阈值）：capture primary 数/降级数；active L2/L3/L4 数；pending review 数；stage 状态/错误；总 usage/时延；injection `usedBytes`/总字节/估算 tokens。
- 报告还给 `realModel.estimate` 和 `evidence.provider`（provider、model、reasoning effort、endpoint URL）。**本 harness 当前未运行过真实模型批次**；首次运行后按 §6 填 `eval-baseline.md`，并人工复核（尤其 L2/L3/L4 提炼质量与人工接受负担，不能只看 PASS）。

**限制**：真实批次是小样本冒烟，不等于 `EVALUATION.md` 的 30–50 条脱敏检索集；无 LLM-as-judge 的“有情境/可复用”评分；不测量真实 DSH tokenMeter 偏差；不验证 live `/compact` 时序。`scripts/eval-v3.mjs` 仍是独立的离线检索/负担脚本（用真实脱敏 eval set 计算 recall@k/top1/mrr/staleLeak/injection/burden），本 harness 不替代它。

## 5. 已知局限（诚实记录）

- 假模型用例验证的是**实现门控/不变量与 harness 本身**，不是模型能力；不能据此宣称真实模型提炼准确率、L3/L4 泛化质量或真实成本达标。
- 夹具为合成数据，可能与真实 DSH 捕获文本分布不同；真实模型输出不经 fixture 控制（例如伪造 quote 反例只能由确定性假模型制造）。
- 未覆盖：真实 DSH 桌面/Web 视觉、真实 `/compact`、tokenMeter、双进程 home、迁移/恢复/回滚 live-like 演练。
- `pending` 的 partial accept 未单列 case（现有 `v3-review-protection` 单测覆盖）。
- 真实模型路径的代码存在且 gate 在测试中验证，但**传输/批次从未实际运行**；在用户批准前不得运行。
- 测试计数为静态扫描（含动态发现的 `*.test.mjs`）；harness 不执行 `npm test`。基线提交应以实际 `npm test` 输出为准，并在报告中记录。

## 6. `docs/v3/eval-baseline.md` 填写模板（真实模型获批并运行后填写）

```markdown
# v3 真实模型 eval 基线

- 日期：
- 提交：<git short/full commit，工作树是否干净>
- 用户批准：provider/model/reasoning effort/费用范围（确认时间与方式）
- 环境：Node 版本、平台、临时 store（未接触 live）
- 报告：`/tmp/dsh-eval-v3-real-model.json`（不入库；下方只放脱敏/汇总数字）

## 1. 确定性门禁
- 17/17 确定性 case PASS（run 报告摘要），真实模型批次状态：PASS/FAIL
- `npm test`：<passed>/<total>（提交：…）；`npm run audit:wiring`：0
- 唯一 SKIP 项：

## 2. 真实模型批次（real-model-batch）
- provider / model / reasoning effort：
- 调用数 / 输入 tokens / 输出 tokens / cache tokens / 总时延：
- capture：status、primary 数、downgraded 数、ungrounded primary 数（应为 0）
- dream：各 stage 状态、active L2/L3/L4 数、pending review 数
- 硬门禁：storeValid / ungrounded / modelValidations / activeL4 / 人工接受数
- injection：usedBytes / totalBytes / tokens 估算

## 3. 人工/独立复核（必填）
- captured primary 逐字 grounding 抽样检查：
- L2 命题被引用证据支持比例（独立 judge/人工）：
- L3 “有情境/有结果/可复用”比例：
- L4 跨情境是否真实（情境来自插件派生，非模型 context）：
- 过期/冲突误入率 / 关键锚点（路径/命令/版本/数字/URL/哈希）保留率：
- 人工接受负担（accept/reject/partial 次数与原因）：

## 4. 结论与限制
- 是否满足 M7 / G4（真实模型 eval 基线 + balanced 常规路径零确认 + ≥1 条真实 L2/L3）：
- 未覆盖/仍需 live smoke 的项：
- 后续阈值冻结决定（用户确认）：
```

**填写规则**：未获用户批准不得执行 §4 命令；不得把真实记忆/问题集/API key 写入仓库；结果文件放 `/tmp`，基线文档只记录聚合指标与脱敏样例；确定性 fake-model 结果不能单独作为 M7 通过证据。
