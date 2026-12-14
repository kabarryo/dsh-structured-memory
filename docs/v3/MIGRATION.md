# v2.22 → v3.0 迁移与回退指南

> 对应计划 §7、§9（M1 迁移 / M7 升级指南）。迁移会创建新的 v3 存储，**不原地改写 v2
> 文件**；v2 数据保留为只读副本，直到你确认可以清理。

## 0. 前置条件

- DSH ≥ 0.3.0-rc.2（源码核对基线），Node ≥ 22.5（`node:sqlite` 硬依赖；缺失会报
  `coordinator-unavailable`，不会静默降级）。
- 升级前**退出所有共享 `~/.dsh` 的 DSH 实例**：桌面版、Web 版、其他 A/B 槽位。
  v2 写入不经过 v3 的 SQLite 写事务/CAS；只要还有一个 v2 写者在跑，迁移就可能漏数据。
- 可选：先手动备份 `~/.dsh/memory`（迁移本身也会自动备份）。

## 1. 升级步骤

1. 更新插件代码到 v3.0.0（`package.json` 版本 3.0.0）。
2. 在 profile 的 `cordis.patch.yml`（或插件页设置）确认 `v3Enabled: true`。
   插件自带 `cordis.patch.yml` 已默认带上。`v3Enabled: true` 时入口始终挂载 v3；
   若存在未迁移的 v2 数据，面板顶部会显示迁移向导（v2 文件在确认前保持只读不变）。
3. 重启 DSH，确认插件加载（工具出现 `remember` / `note`；插件页出现 v3 七个页签）。
4. 运行迁移（按当前所处模式选择）：
   - **面板向导（推荐）**：插件页顶部告警条显示「检测到 v2 记忆数据，尚未迁移到 v3」
     与 v2 数据摘要（会话数/记忆数/画像点数/索引数）→ 点击「备份并迁移到 v3」→
     再点「确认迁移（自动备份 v2）」。迁移完成后当前运行中的 v3 立即读取新数据，无需重启。
   - **对话命令**：`/memory migrate --confirm`（`/memory status` 可看状态）。
   - 若 `v3Enabled` 未设置且没有 v3 存储（旧配置），入口仍会以 v2 兼容模式运行，
     此时 `/memory migrate --confirm` 可用；迁移后重启 DSH 自动切换 v3。
5. 迁移成功后自动：
   - 在 `$DSH_HOME/memory/v3/backups/v2-<时间>/` 保存 v2 文件备份；
   - 创建 `revision 1`：`sessions/*.json` 每条旧 memory → L1；
     `global.json` 每会话 summary → L1 摘要提示；`profile.json` 每个 point → L1
     `operator-note`（checkpoint）+ L2 `profile`（active、`migrationAccepted`、
     `legacyComposite`、`legacy-profile` 来源族）；旧 corrections → L1 `correction`；
   - 记录 v2 指纹到 `coordination.db`。
6. 验证：
   - `/memory status` / `/memory doctor`：counts、validateStore、索引校验、备份。
   - 旧画像在 12 KiB 注入预算下应**完整显示**（33 点 / 约 6.2KB 文本；实测占用约
     8.5KB，33/33 显示）。
   - `recall_memory` 能检索到旧内容（按 sessionId / 关键词 / 文件路径）。

迁移幂等：v3 已有数据且 v2 指纹未变时重复运行返回 `migrated:false`，不产生新修订。
失败（校验/写盘/备份失败）时 `current_revision` 不切换，可重试。

## 2. 迁移后 v2 又被写入（`v2-dirty-after-cutover`）

如果迁移后仍有旧版进程写入 v2 文件，下次启动/doctor 会检测到指纹变化：

- 自动梦境暂停（手动仍可用）；`/memory doctor` 与概览显示问题；
- 用 `/memory doctor` 查看 `dirtyV2.changedFiles`；
- 确认无旧写者后，可通过 bridge 的 `migration.run {confirm:true, reimport:true}`
  （面板告警条 / 设置与数据里的「重新导入 v2 差异」）或 CLI 入口把新增/变化的 v2 记录按确定性 legacy id
  追加为 L1（内容变化的旧记录不覆盖，旧 L1 保留）并更新指纹。重复未变时 no-op。

## 3. 回退到 v2.22

1. 退出所有 DSH 实例。
2. 把插件版本退回 v2.22（`legacy/v2.js` 的原实现仍在仓库；`index.js` 会在
   `v3Enabled:false` 或没有 v3 存储时挂载它），或直接检出一个 v2 版本。
3. v2 文件（`profile.json`、`global.json`、`sessions/`、`memory.db`）从未被迁移改写，
   直接可用；若 v2 在切换后未再写入，无需恢复。
4. 若需要还原 v3 产生的副作用：删除 `$DSH_HOME/memory/v3/`（或保留作证据）。
   `coordination.db` 与 `generations/` 已整体备份在 `backups/`，可用
   `restoreBackup` 恢复到新 v3 root（恢复后自动重建索引）。

## 4. 导出 / 导入（跨机/跨库）

- `/memory export`：写出 format 2 bundle 到 `<memoryDir>/transfer/dsh-structured-memory-v3-<时间>.json`；
  插件页「导出 format 2 bundle」为浏览器下载。导出只含四层内容与 revision，
  **不含** current 指针、活动记录、一次性令牌账本。
- `/memory import <file>`（先预览）→ `/memory import <file> --confirm`；
  插件页导入区同样先「预览导入」再「确认导入」。
- 导入时校验和只证明包未损坏，不认证来源：所有 ID 重映射（`legacyId` 保留原 id），
  `trust` 降级为 `untrusted`（最多 `standard`，绝不 `trusted`），L1 一律降为
  `checkpoint`、`actor:'import'`，上层对象一律 `candidate`，清空
  `pin`/`userAccepted`/`migrationAccepted` —— 不会把一包记忆直接污染成 active L4。
- 兼容 v2 导出包（format 1）：`parseV2ExportBundle` + `importV2Bundle`，映射后按同样
  的不可信候选规则导入。

## 5. 隐私硬擦除的覆盖范围

`/memory purge <id|text> --confirm`（或页面二次确认）会擦除：

- v3 当前代与历史代、索引、dream 草稿/复核、captures 作业、备份（含迁移前备份）、
  quarantine、协调面中的相关令牌/作业；
- **v2 遗留目录**（`memoryDir` 下的 `profile.json`、`global.json`、`sessions/`、
  `corrections-log.json`、`memory-backup/`）中匹配的正文（v2 文件仍是回退副本，硬擦除
  会重写/删除其中命中的记录）；
- 审计只保留 hash 与计数，不保留正文。
- **不擦除** DSH 自己的会话日志（`~/.dsh/sessions`）：那属于宿主数据，需要时请用 DSH 的
  会话删除功能。普通 `forget` 只做 tombstone/抑制，不物理删除。

## 6. 已知限制

- 真实宿主 `/compact` 实跑、真实 tokenMeter 精确 token 对照、真实 loopback HTTP 策略
  未在 live DSH 上验证（见 `docs/v3/M0-runtime-verification.md` §9）；源码语义与假宿主
  契约测试已覆盖。
- 模型行为评测（§8.3）需要用户自行选择 `memoryModel` 并 opt-in 运行；仓库只提供离线
  检索/负担评测脚本（`scripts/eval-v3.mjs`）与流程文档（`docs/v3/EVALUATION.md`）。
