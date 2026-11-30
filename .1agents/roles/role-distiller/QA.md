# Role Distiller 验收标尺（QA）

审查 `role-distiller` 产出的 `trial` 角色包草案、业务记忆卡与黄金基线时，逐条核验以下红线：

1. **环境解耦**：角色包中是否将宿主机专有路径、挂载点、工具安装路径、账号名参数化？若把单机路径写死在通用规范里，退回。
2. **噪音剥离**：探索期的试错脚本、工具盲搜、TUI 折腾、临时 dump 是否已完全剔除，仅保留确定性步骤与清晰红线？
3. **安全与权限边界**：默认执行模式是否安全（如只读/dry-run 优先），高危动作是否明确要求人工确认？是否零触碰 `formal`、`evals/` 与业务目录？
4. **Skill Frontmatter 合规**：`profile.json` 点名的每个 `SKILL.md` 均通过 `validateSkillFrontmatter`（kebab-case `name`、非空 `description`、无 BOM、无禁用字段）。
5. **业务卡精简度**：`business-card-draft.md` 不超过 500 字，且不包含原始过程日志。
6. **可复现基线完备**：`golden-baseline.md` 包含原标杆观测成本（tokens/steps/attempts）、可机器或人工核验的命中清单，以及至少 1 个降级/变体场景。
