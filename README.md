# dsh-structured-memory v4

面向 **DeepSeek Harness (DSH `>=0.3.0-rc.1`，已适配并验证 `0.3.x` / `0.4.x`)** 的跨会话 Markdown 记忆插件：**零外部 npm 运行时依赖**，仅依赖 Node `>=22.5` 内置 `node:sqlite`。

> 核心公式：**人类可读可改的 Markdown（`MEMORY.md` + `topics/*.md`）做真相 + `node:sqlite` 做跨进程写锁与 FTS5 检索 + 双区信任隔离 + 内存预热零 IO 首轮注入 + 非阻塞快照式 Auto Dream。**

---

## 核心特性

1. **零模型即可完整可用**：不配置任何后台 `memoryModel` 时，`/remember`、`/forget`、`memory_note`、`memory_update`、DSH 压缩摘要捕获、10 KiB 预热注入、FTS5 全文/文件路径检索与面板 Markdown 直编 **100% 正常工作**（绝不借用当前对话模型）。
2. **双区隔离存储（`$DSH_HOME/memory/v4/`）**：
   - **Zone A (`episodes/YYYY-MM/<sessionId>.jsonl`)**：零门槛持久会话笔记与压缩摘要，短会话永不蒸发，正文不直接进系统提示词（防间接 Prompt Injection）。
   - **Zone B (`global/` & `projects/<slug>/`)**：精选 `MEMORY.md` 导航地图 + `topics/*.md` 专题手册。支持直接在 VS Code 中手改，插件自动以 `sha256` 检测并建 `human-edit` 快照自愈，**0 覆盖人类手改**。
   - **旧版目录 100% 隔离不动**：`$DSH_HOME/memory/`（v2）与 `$DSH_HOME/memory/v3/` 完全只读保留，支持一键只读迁移与 `engine: 'legacy'` 随时回退。
3. **10 KiB 零 IO 首轮注入**：启动后台预热内存池，`systemPrompt.context.text(context)` **0 同步磁盘/SQLite IO**，当前项目（5.5 KiB）优先于全局画像（3.5 KiB）+ 近期笔记指针（0.5 KiB），多轮保持字节恒定保前缀缓存，`/forget` 或跨进程 `purge` 递增 `privacy_epoch` 后立即失效重绑。
4. **四个极简工具（总 Schema ~328 tokens）**：
   - `memory_search`（只读：支持关键词、短词 `<3` 字回退、纯 `file` 路径与同义词）
   - `memory_read`（只读：展开章节、专题文件或 episode 邻近时间线 `around`）
   - `memory_note`（仅主 Agent：写 Zone A `episodes/`）
   - `memory_update`（仅主 Agent + 真实用户轮门禁：`remember` / `forget` / `pin` / `unpin`）
5. **非阻塞快照式 Auto Dream + 隐私硬边界**：
   - 稀疏空闲调度 + 跨进程死进程 PID 租约回收；4 阶段整理（含代码库 `fs.existsSync` 失效文件验活、相对日期转 ISO 日期、置顶条目 100% 免疫与非阻塞冲突卡）；
   - 每次精选区变更自动生成 `snapshots/<rev>/`，支持 `/memory undo [rev]` 毫秒级可逆回滚；
   - `<private>...</private>`（含未闭合截断至末尾）与 API Key / Bearer / PEM / URL 密码全链路脱敏；`/memory purge <词> --confirm` 跨 Markdown、episodes、snapshots 与 `state.db`（`VACUUM` + WAL 截断）物理擦除并回扫 0 残留。

---

## Slash 命令速查

- `/remember <内容> [--global|--project] [--pin]` — 零模型调用直写 `MEMORY.md`
- `/forget <关键词或ID> [--all]` — 移除并写入零明文哈希抑制表（可 `/memory undo` 撤销）
- `/memory status | search <词> | refresh | undo [rev] | purge <词> --confirm | promote [ID] [--confirm] | import-legacy [--from v2|v3] [--confirm] | doctor`
- `/dream status | now [--project|--all] | history`

---

## 兼容性与验证记录

- **运行环境**：Node `>=22.5`（内置 `node:sqlite`），DSH `>=0.3.0-rc.1`（`0.3.x` / `0.4.x`）。
- **DSH `0.4.x` 升级适配（2026-12-28）**：已在 `package.json` 的 3 个客户端 UI `peerDependencies`（`@deepseek-ai/dsh-client-ui-plugin-manager`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-renderer`）中补齐 `|| ^0.4.0-0`。已验证：`npm test`（143/143）与 `audit:wiring` 通过；候选槽位 B 确认 6/6 插件全部在 HTML 与客户端 bundle 中加载（112/112 HTTP 200），`accept.mjs` 23/23 通过，`--dump-config` 零警告。

---

## 开发与验证

```bash
npm test                                    # 运行全量测试（含 legacy v2 兼容 + v4 核心套件）
npm run audit:wiring                        # 静态接线闭环与 §8 行数红线审计
node scripts/eval-v4.mjs --fake-model       # 离线确定性 Dream 评测门控
npm run eval:efficacy                       # 离线多会话有效性评测（7 场景 / 67 门禁，0 网络）
```

更多文档：
- 使用说明与最佳实践（含图文）：[USER_GUIDE.md](docs/v4/USER_GUIDE.md)
- 有效性与效果评测方案：[EVALUATION.md](docs/v4/EVALUATION.md)
- 架构设计与开发计划：[2026-12-15-v4-markdown-memory.md](docs/plans/2026-12-15-v4-markdown-memory.md)
- DSH 0.3.0-rc.2 宿主探针报告：[M0-host-probe.md](docs/v4/M0-host-probe.md)
- M2 真实模型评测基线：[eval-baseline.md](docs/v4/eval-baseline.md)
- 迁移与真机 Smoke 清单：[MIGRATION.md](docs/v4/MIGRATION.md)
