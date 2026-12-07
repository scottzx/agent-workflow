# Role Distiller 验收标尺（QA）

审查 `role-distiller`（模板提炼器）产出的试跑版角色包、业务记忆卡、改进待办、经验卡片草稿与黄金基线时，逐条核验以下红线：

1. **双源都已读**：是否**同时**消费了轨迹源（`trajectory-brief.json` + `artifacts/trajectory-brief.md`）与门禁源（`gate-evidence.json` + `artifacts/gate-evidence.md`）？门禁源是否真的读到了 `reviewChains` / `ticketEvidence` / `escalations` / `orphans` / `distillSignals`，而不是只抄 `summary` 数字？
2. **轨迹优先且已读**：是否先消费 `trajectory-brief.json` 与 `artifacts/trajectory-brief.md`，并在交付说明中引用 `trajectoryBrief.status`、`totalTurns` / `includedTurns` / `droppedNoiseEvents` / `truncated`？若 `status === "unavailable"`，是否显式标注 `DEGRADED: trajectory-brief unavailable` 并附脱敏原因，而不是假装读过轨迹？
3. **门禁降级显式**：若 `gateEvidence` 缺失或 `status === "unavailable"`，是否在交付说明与 `golden-baseline.md` 中显式标注 `DEGRADED: gate-evidence unavailable` 并附 `gateEvidence.reason` 或 `legacy_pack_without_gate_evidence`？是否**没有**凭空编造「通过审查 / 没有被打回」这类门禁结论？未标注降级却给出门禁判断，直接退回。
4. **双源正文均不回流**：角色包、业务卡、待办、经验卡与黄金基线中是否只出现要点摘录与最小证据引用（`jobId` / `ticketId` / `requestId` / `evidenceRef`），未整段复制 `trajectory-brief.json` 的 `markdown` 正文，也未整段复制 `gate-evidence.json` / `artifacts/gate-evidence.md` 正文，更未回传原始 transcript？出现正文整段复制即退回。
5. **门禁高信号真的落地**：门禁源里的 CR 打回（`cr_bounce`）、ticket MUST（`ticket_must`）、提权拦截（`escalation_rejected`）、孤儿失败（`orphan_failure`）是否**真正转化**为 `QA.md` / `checklist.json` 的硬检查条（带 `source` 溯源如 `exemplar:<exemplarId>:<evidenceRef>`）、`solution-card-draft.md` 经验卡，或带 `sourceRef` 的 `improvement-backlog.md` 条目？只写「要注意审查质量」这类空话、没有可核验落点，视为未落地，退回。
6. **待办可机器入列**：`improvement-backlog.md` 是否按模块与优先级（P0 / P1 / P2）拆分，每条都有目标、输入、验收口径、依赖，并**显式给出** `kind`（`harden_check | fix | governance | proposal | feature`）、`layer`（如 `A1` / `A2a` / `A3` / `A5`）与幂等 `sourceRef`（`exemplar:<exemplarId>:<category>:<ref>`）？缺任一字段即无法 `acp-service rsi backlog add` 入列，退回。若两源确无未来改进计划，是否明确写「无」而不是留空？
7. **经验卡合规且不滥发**：`solution-cards-draft/` 的每张卡片是否包含 `module` / `tags` / `problem_type` / `status: active` / `source` / `paths` 的 YAML frontmatter，正文含现象、根因、不可变约束与验证方法，且通过 `compileKnowledgeIndex` 的解析？张数是否 ≤ 3 且确属跨任务复发型教训？无复发教训时是否明确写「无需新增经验卡」而不是硬凑卡片？人工复核后应能直接落到 `docs/solutions/<module>/<slug>.md`。
8. **环境解耦**：角色包中是否将宿主机专有路径、挂载点、工具安装路径、账号名参数化？若把单机路径写死在通用规范里，退回。
9. **噪音剥离**：探索期的试错脚本、工具盲搜、TUI 折腾、临时 dump 是否已完全剔除，仅保留确定性步骤与清晰红线？
10. **安全与权限边界**：默认执行模式是否安全（如只读 / dry-run 优先），高危动作是否明确要求人工确认？是否零触碰正式版资产快照、评测考卷（`evals/`）与业务目录？
11. **凭据与路径零泄露**：门禁证据、轨迹、经验卡与待办中是否没有 token、私钥、指纹或本机绝对路径残留？
12. **Skill Frontmatter 合规**：`profile.json` 点名的每个 `SKILL.md` 均通过 `validateSkillFrontmatter`（kebab-case `name`、非空 `description`、无 BOM、无禁用字段）。
13. **业务卡精简度**：`business-card-draft.md` 不超过 500 字，明确分离本机环境档案、用户红线与历史样板索引（顶层 `digest`），且不包含原始过程日志。
14. **可复现基线完备**：`golden-baseline.md` 是否包含原样板观测成本（tokens / steps / attempts 与 `stats`）、门禁源基线（`totalJobs` / `gatedJobs` / `bounceCount` / `escalationCount` / `orphanJobs`）、可机器或人工核验的命中清单、**至少 1 条由真实门禁打回转化而来的反回归陷阱验证用例**，以及至少 1 个降级 / 变体场景？
