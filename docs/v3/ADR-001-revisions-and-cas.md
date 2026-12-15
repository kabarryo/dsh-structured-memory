# ADR-001 — 修订代（generation）+ `node:sqlite` 协调面

- 状态：已采纳（v3；v3.0.0 尚未发布）
- 日期：2026-12-15
- 相关计划：§4.1、§4.2、§8.1

## 背景

v2 用“一个可变 JSON 文件 + 旁路 SQLite 索引 + 进程内 promise 锁”。桌面版与 Web
版共用 `~/.dsh` 时，两个进程各自 read-modify-write `global.json` / `profile.json`
会丢更新；FTS 索引每个进程只重建一次；没有版本号可以让读路径判断索引是否过期。

## 决定

1. **内容是不可变修订代**：每提交一次生成
   `generations/<rev>/{manifest.json,details.jsonl,keys.json,experiences.json,capabilities.json,suppressions.json}`，
   旧代不修改。
2. **真相只在协调面**：`coordination.db`（`node:sqlite`，WAL +
   `synchronous=FULL` + `busy_timeout=10s`）保存 `current_revision` /
   `current_generation`、一次性令牌账本、压缩捕获游标、活动/租约、梦境作业/周期/用量。
   不维护第二份文件指针镜像，也不扫描目录猜 current。令牌账本只存从公开文本派生的
   hash、seq/turn 与分类，不落消息原文或命中短语（B2）；`privacy_epoch` 也存于协调面
   meta，随隐私提交在同一事务写入（B2）。
3. **提交协议**（`src/store/repository.js`）：
   - 事务外：读当前代 → 克隆 → 调用方 mutate → 全量 `validateStore` →
     写 staging（同父目录）并 fsync 所有文件、目录与 manifest 校验和；
   - `BEGIN IMMEDIATE` 短事务内：重读 `current_revision` 做 CAS（`baseRevision`
     不等即 `stale-revision`）→ 若带令牌则在同事务内 `consumeToken`（校验
     session/quote/messageSeq/过期/未使用，并写 `usedAt/usedRevision`）→
     以独占 rename 发布（已存在但未被 DB 指向的目录先移入 `quarantine/`）→
     `UPDATE current_revision/current_generation` → `COMMIT`；
   - 模型调用永远不在写事务内。
   - 同一进程内，`Repository` 写锁把 read→stage→SQLite 事务→prune/backup/heal 串行化，
     临界区不再 `await`（B1）；跨进程仍由 `BEGIN IMMEDIATE` + CAS 串行化。heal 在仓库锁内
     重读 current，只清孤儿/死 writer 的 staging，不隔离活代。
4. **崩溃窗口**：发布后、COMMIT 前崩溃 → DB 仍指旧代，新代是孤儿，令牌未消费，
   重启 `cleanupOrphans` 将其移入 quarantine；COMMIT 后崩溃 → 新代完整落盘且
   令牌已消费。读路径只信任 DB 指针。
5. **回滚生成新修订**：`rollback <rev>` 读取旧代内容，创建
   `rev = current_revision + 1` 且 `manifest.revertedTo = 旧rev`。旧提案的
   `baseRevision` 自然失效（stale），提交号永不复用。
6. **`node:sqlite` 是硬要求**：缺失时 memory 子系统拒绝加载并报告
   `coordinator-unavailable`，不再静默退回会丢更新的锁。`package.json`
   `engines.node` 相应上调。
7. **索引按修订号派生**：`index/<rev>.sqlite` 可随时重建；查询先读 DB 指针，打开
   对应索引，校验 revision/schema/digest，不匹配则同步重建后再查。
8. **备份/恢复一体（B1 强化）**：备份在 `BEGIN IMMEDIATE` 内用只读第二连接 `VACUUM INTO`
   取得 WAL 一致 db 快照，连同编号 `generations/` 复制到临时目录，校验后原子 rename 为
   唯一备份目录；`backup.json` 取自备份 DB 并与代 manifest/checksum 交叉校验。恢复先完整
   校验备份（DB、meta、所有 generation manifest/checksum），在 sibling staging 组装并校
   验后 rename 交换；坏备份在改库前被拒，失败保留原 root。启动备份失败进入
   `runtime.health.backup`/doctor，不静默。导出包（format 2）不含指针、活动记录、令牌
   账本。
9. **迁移元数据原子**：v2 迁移的 `v2_migration` / `v2_fingerprint` 与首代在同一事务提交；
   manifest 记录 v2 文件 `fileHashes`，meta 缺失时可从 manifest 修复；metadata-only 重新
   导入生成确定性 variant（原记录/原 ID 保留、幂等），profile 文本变化时旧 active key 被
   supersede/归档；提交前重读 v2 原始字节校验 fingerprint（`checkV2Dirty` 只读）。
10. **游标与提案并发（B3-B/B4）**：`dream_cursor` 与 capture cursors（`capture_cursor:*`、
    `capture_cursor:catchup:<source>`）存于协调面 meta。runner、accept、reject 可能交错
    更新 dream cursor，所有写入都在 SQLite 事务内基于最新值合并（`mutateDreamCursor` /
    `markDreamInputsProcessed`）；pending op 的输入保留到接受/拒绝后再推进。同一提案的
    accept/reject/rollback 由 per-proposal `review.lock` 串行化，与 dream 计算锁独立。
11. **捕获 ledger 与 generation 同事务（B4）**：fresh capture 的 ledger claim 与详情写入在
    同一个 generation commit 的 `coordinationWrite` 内完成；重复 claim 抛
    `DuplicateCompactionError` 回滚 → `duplicate`（无新修订/无 staging/不覆盖 ledger）。
    backfill 用 `expectedDetailId` CAS 把 ledger.detailId 从旧 checkpoint 移到新 primary；
    legacy `detailId:null` 行可由 CAS 接管/重试。无 detail 的结果不消耗 ledger。回填/重试
    job 本身**没有租约**：并发重试可能重复调用模型，但只有一次提交获胜。
12. **旧库证据修复（B3-A follow-up）**：commit/rollback 遇到 pre-B3-A 非法证据时先调用
    `repairLegacyStore`（仅证据类修复，不自动晋升）；修复后的 store 通过全库校验才采用，
    报告写入 manifest `legacyRepair`；只读路径不改库。

## 后果

- 写入没有会过期的 store lease；SQLite 内核锁串行化提交，CAS 拒绝过期写者。
- `dream.lock` 只防止重复计算，不授予写权限：过期 worker 醒来仍必须过 CAS。
- 每代复制带来磁盘增长；默认保留最近 20 代（`retainGenerations`）与每日备份，
  后续可按未变层 hardlink 优化。
- 兼容保留 v2 只读数据和 `legacy/v2.js`，迁移不原地改写；切换前必须停止所有 v2
  写者，`checkV2Dirty` 在 v3 激活后检测 `v2-dirty-after-cutover`。
