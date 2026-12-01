# Role Distiller 验收标尺（QA）

审查 `role-distiller`（模板提炼器）产出的试跑版角色包、业务记忆卡、改进待办与黄金基线时，逐条核验以下红线：

1. **轨迹优先且已读**：是否先消费 `trajectory-brief.json` 与 `artifacts/trajectory-brief.md`，并在交付说明中引用 `trajectoryBrief.status`、`totalTurns` / `includedTurns` / `droppedNoiseEvents` / `truncated`？若 `status === "unavailable"`，是否显式标注 `DEGRADED: trajectory-brief unavailable` 并附脱敏原因，而不是假装读过轨迹？
2. **轨迹正文不回流**：角色包、业务卡与黄金基线中是否只出现要点摘录，未整段复制 `trajectory-brief.json` 的 `markdown` 正文，也未回传原始 transcript？出现正文整段复制即退回。
3. **环境解耦**：角色包中是否将宿主机专有路径、挂载点、工具安装路径、账号名参数化？若把单机路径写死在通用规范里，退回。
4. **噪音剥离**：探索期的试错脚本、工具盲搜、TUI 折腾、临时 dump 是否已完全剔除，仅保留确定性步骤与清晰红线？
5. **安全与权限边界**：默认执行模式是否安全（如只读 / dry-run 优先），高危动作是否明确要求人工确认？是否零触碰正式版资产快照、评测考卷（`evals/`）与业务目录？
6. **Skill Frontmatter 合规**：`profile.json` 点名的每个 `SKILL.md` 均通过 `validateSkillFrontmatter`（kebab-case `name`、非空 `description`、无 BOM、无禁用字段）。
7. **业务卡精简度**：`business-card-draft.md` 不超过 500 字，明确分离本机环境档案、用户红线与历史样板索引，且不包含原始过程日志。
8. **改进待办可执行**：`improvement-backlog.md` 是否按模块与优先级（P0 / P1 / P2）拆成可供业务主理分派多个执行工位协同执行的条目，每条有目标、输入与验收口径？若历史会话确无未来改进计划，是否明确写「无」而不是留空？
9. **可复现基线完备**：`golden-baseline.md` 包含原样板观测成本（tokens / steps / attempts 与 `stats`）、可机器或人工核验的命中清单，以及至少 1 个降级 / 变体场景。
