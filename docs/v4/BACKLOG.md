# dsh-structured-memory v4 后续观察与待定增强清单

> 本文件记录已讨论但**暂缓实施**的增强建议与稳定期后的清理事项，待 v4 在真实工作流中运行一段时间后再按实测体验决定。

---

## 1. 上下文注入末尾附带轻量检索提示与专题索引（暂缓）

- **提出日期**：2026-12-16
- **背景**：新会话默认只在 `<memory_context>` 注入当前项目 `MEMORY.md`、全局 `MEMORY.md` 及未合并的 `## Recent Notes` 指针；历史会话正文与 `topics/*.md` 需模型通过 `memory_search` / `memory_read` 按需拉取。
- **候选方案**：在 `<memory_context>` 末尾增加约 `~100–150 bytes` 的紧凑索引行，列出当前作用域下可用的 `topics/*.md` 文件名并附一句 `Past sessions & topics are searchable via memory_search(scope="all")`。
- **当前决策**：**暂不加入**。先观察默认配置（工具描述 + `memory` Skill + `## Recent Notes`）在真实日常对话中的主动检索触发率；若后续发现模型在不点名时不够主动调 `memory_search`，再实施此增强。

---

## 2. 稳定运行后的旧版清理（待用户确认）

- **前提**：v4 作为 `main` 稳定运行并经真实日常使用验证后，再由用户确认执行。
- **清理范围**：
  - 删除临时保留的 `backup/v3` 分支（以及按需评估是否清理 `legacy/v2.js` 兼容引擎与旧版文档目录 `docs/v3/`）。
  - 注意：`~/.dsh/memory/`（v2）与 `~/.dsh/memory/v3/` 属于用户本机历史数据目录，插件与仓库清理均不得触碰。
