# dsh-structured-memory v4 迁移指南、宿主兼容性与真机 Smoke 清单

## 0. 宿主兼容性（DSH `0.3.x` / `0.4.x`）

- **运行要求**：Node `>=22.5`（内置 `node:sqlite`），DSH `>=0.3.0-rc.1`。
- **DSH `0.4.x` 适配（2026-12-28）**：`package.json` 中 3 个 UI `peerDependencies`（`@deepseek-ai/dsh-client-ui-plugin-manager`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-renderer`）已补齐 `|| ^0.4.0-0`。
- **验证结果**：`npm test` 143/143 与 `npm run audit:wiring` 通过；候选槽位 B 确认 6/6 插件在 HTML 与客户端 bundle 中全部加载（112/112 HTTP 200），`accept.mjs` 23/23 通过，`--dump-config` 零警告。

---

## 1. 目录隔离与零风险回退

| 版本 | 数据目录 | v4 运行时的处理方式 |
|---|---|---|
| **v4（默认）** | `$DSH_HOME/memory/v4/` | 读写（`global/`, `projects/`, `episodes/`, `snapshots/`, `state.db`） |
| **v3（历史）** | `$DSH_HOME/memory/v3/` | **100% 只读不动** |
| **v2（历史）** | `$DSH_HOME/memory/`（`profile.json`, `global.json`, `sessions/`） | **100% 只读不动** |

- **一键切回旧版**：在插件配置中设置 `engine: 'legacy'`（或 `v4Enabled: false`）重启/重载即可回退至 `legacy/v2.js`，原有数据毫发无损。

---

## 2. 从 v3 或 v2 一键只读导入

### 命令行方式
```text
/memory import-legacy                  # 预览（dryRun，自动优先识别 v3，其次 v2）
/memory import-legacy --from v3 --confirm
/memory import-legacy --from v2 --confirm
```

### UI 面板方式
打开 DSH 插件页 → **dsh-structured-memory** → **设置与数据** → 点击「预览旧版数据」确认条目统计后点击「确认导入」。

### 迁移保障
- 自动完整继承 v3 的 `suppressions` 哈希抑制表（已遗忘的隐私绝不在 v4 复活）与 `pin` 状态；
- 全量文本经过 `scrub()` 二次脱敏；
- 按源指纹幂等，重复执行自动跳过；
- 原 v2/v3 目录 0 字节修改。

---

## 3. 真实 DSH 日常端到端 Smoke Checklist（合并发布前人工核验）

1. [ ] **启动加载**：在 DSH 桌面/Web 端加载插件，确认无报错、`/memory doctor` 显示 `HEALTHY`。
2. [ ] **零模型可用性**：在未配置 `memoryModel` 时执行 `/remember 测试约束 --project --pin`，新开会话确认第 1 轮已注入该约束，执行 `/memory status` 核对字节数 `<= 10,240 B`。
3. [ ] **短会话笔记**：在 3 轮对话中调用 `memory_note`，新会话用 `memory_search` 与 `memory_read` 检索命中。
4. [ ] **VS Code 手改自愈**：用编辑器直接修改 `$DSH_HOME/memory/v4/global/MEMORY.md` 新增一行，再在 DSH 中执行 `/remember`，确认手写行保留且自动生成 `human-edit` 快照。
5. [ ] **快照回滚**：执行 `/memory undo` 确认毫秒级回滚且版本号递增。
6. [ ] **隐私遗忘与物理擦除**：执行 `/forget` 确认当前会话下轮立即移除；执行 `/memory purge <测试标记> --confirm` 确认返回 `residue=0`。
7. [ ] **面板交互**：打开 3 页签（当前上下文 / 记忆手册 / 设置与数据）与底部「历史快照与诊断」抽屉，核验卡片视图与 Markdown 直编保存正常。
8. [ ] **Auto Dream**：在设置页选择记忆模型并保存，执行 `/dream now` 确认正常生成专题章节与修订快照。
