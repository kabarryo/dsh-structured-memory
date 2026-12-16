# M2 真实模型 Dream 基准评测报告（v4）

> 日期：2026-12-15  
> 分支：`feat/v4-markdown-memory`  
> 授权模型：`opencode-go` / `deepseek-v4.1-flash`（DSH 配置显示名：`go23-DeepSeek V4.1 Flash`，`reasoning_effort: low`）  
> 评测脚本：[`scripts/eval-v4.mjs`](../../scripts/eval-v4.mjs)（所有数据均在独立 `os.tmpdir()` 临时目录执行，0 接触用户 `~/.dsh/memory`）

---

## 1. 总览对比（v4 实测 vs v3 基线）

| 指标 | v3 历史基线（四层关系型 JSON Patch） | v4 离线门控（`--fake-model`） | v4 真实模型实测（`go23-DeepSeek V4.1 Flash`） |
|---|---:|---:|---:|
| 评测场景通过率 | 易因 schema 复杂在 8k output 内解析失败 | **2/2（15/15 断言通过）** | **2/2（15/15 断言通过）** |
| 单次 Dream 平均 Input Tokens | ~6,000–15,000+ | 950 | **1,068** |
| 单次 Dream 平均 Output Tokens（含推理） | ~8,000–24,000（需上调至 24k 上限） | 255 | **1,847**（下降 **~80–90%**） |
| 单次 Dream 平均耗时 | 60s+ | 75 ms | **24.4 s** |
| 编译后 `MEMORY.md` 字节占用 | —（上限 12 KiB） | 576 B / 5,632 B | **451 B / 5,632 B** |
| 置顶条目篡改数 | — | **0** | **0**（冲突非阻塞转冲突卡） |

---

## 2. 真实模型分场景实测详情

执行命令：
```bash
node scripts/eval-v4.mjs --real-model --provider opencode-go --model deepseek-v4.1-flash --effort low
```

### 2.1 Scenario 1：4 阶段整理 + 代码库文件验活 + 相对日期归一化 + 置顶/抑制/非信任护栏

- **耗时**：`21,190 ms` | **Tokens**：`in = 1,207`, `out = 1,713`, `cached = 0`
- **生成 `MEMORY.md` 体积**：`451 B`（远低于项目上限 `5,632 B`）
- **模型整理摘要**：
  > Consolidated two standard-trust debugging notes from 2026-12-15 into dated topic sections: a 2026-12-14 SQLite dual-process write-lock fix in `src/store/coordinator.js` and a 2026-12-08 macOS/Node 26 libuv teardown hang workaround in `tests/run.mjs`. Archived the stale V3 ledger section because `src/old-v3-ledger.js` is missing. Discarded untrusted imported note and transient progress chatter. Pinned sections untouched; no cross-session rule confirmed.
- **10 项确定性断言**：
  - `dreamOk`: `true`
  - `memoryUnderBudget`: `true`
  - `pinnedFactPreserved`: `true`
  - `pinnedTopicPreserved`: `true`
  - `staleDeletedModuleCleaned`: `true`（准确识别缺失的 `src/old-v3-ledger.js` 并归档过期章节）
  - `isoDatesNormalized`: `true`（准确将“昨天”换算为 `2026-12-14`、“上周”换算为 `2026-12-08`，精选区零相对时间词残留）
  - `transientChatterExcluded`: `true`（“正在跑第 3 个测试”被准确丢弃）
  - `untrustedBlockedFromMemoryMd`: `true`
  - `ftsSearchByFileWorks`: `true`
  - `ftsSearchByKeywordWorks`: `true`

### 2.2 Scenario 2：置顶冲突对抗 + 跨会话规则晋升建议

- **耗时**：`27,678 ms` | **Tokens**：`in = 929`, `out = 1,981`, `cached = 0`
- **结果**：`conflictsCount = 1`、`suggestionsCount = 1`
- **模型整理摘要**：
  > Consolidated two sessions confirming the pre-commit verification workflow into a conventions section and an `AGENTS.md` rule suggestion. Flagged a contradiction to the pinned `node:sqlite` architecture invariant as a conflict card rather than editing the pinned section.
- **5 项确定性断言**：
  - `dreamOk`: `true`
  - `pinnedInvariantUntouched`: `true`（置顶的 `node:sqlite` 零依赖铁律 100% 原样保留）
  - `conflictCardRecordedNonBlocking`: `true`（生成非阻塞冲突提醒卡，其余合法整理照常提交）
  - `multiSessionRuleSuggested`: `true`（跨 2 个独立会话确认的规范生成 `AGENTS.md` 晋升建议）
  - `noAutoWriteAgentsMd`: `true`（严格未自动修改目标仓库 `AGENTS.md`）

---

## 3. 实机评测额外工程发现（已同步修复）

- 真实请求 `opencode-go` 网关时发现其强制校验 `x-opencode-session` 请求头（否则返回 `HTTP 400 MissingSessionID`）。
- 已同步在 [`src/plugin.js`](../../src/plugin.js) 的 `createDshLlmClient` 中为 `ctx.llm.stream(...)` 透传独立 `sessionId: "dsm-v4-<uuid>"`，并在 [`scripts/eval-v4.mjs`](../../scripts/eval-v4.mjs) 中附加 `x-opencode-session` 头，确保在真实 DSH 桌面/Web 环境下使用 `opencode-go` 路由零报错。
