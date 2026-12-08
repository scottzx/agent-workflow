# Role Distiller 验收标尺（QA）

审查 `role-distiller`（模板提炼器）产出的试跑版角色包、业务记忆卡、改进待办、经验卡片草稿与黄金基线时，逐条核验以下红线：

1. **双源都已读**：是否**同时**消费了轨迹源（`trajectory-brief.json` + `artifacts/trajectory-brief.md`）与门禁源（`gate-evidence.json` + `artifacts/gate-evidence.md`）？门禁源是否真的读到了顶层字段 `schemaVersion` / `collectedAt` / `scope` / `summary` / `jobs` / `truncatedJobs` / `reviewChains` / `ticketEvidence` / `escalations` / `orphans` / `questions` / `trajectoryJoin` / `distillSignals`，以及 `summary` 的完整键 `totalJobs` / `gatedJobs` / `ungatedJobs` / `passedJobs` / `rejectedJobs` / `pendingJobs` / `orphanJobs` / `totalAttempts` / `reworkJobs` / `reviewCount` / `bounceCount` / `escalationCount` / `rejectedEscalations` / `openTicketIssues` / `acceptedProposals` / `questionCount` / `answeredQuestionCount` / `totalQuestionWaitMs`，而不是只抄几个数字？是否只读读取 `gate-evidence.json` 与 `artifacts/gate-evidence.md`，未修改也未解除 `0o444` 只读属性？
2. **轨迹优先且已读**：是否先消费 `trajectory-brief.json` 与 `artifacts/trajectory-brief.md`，并在交付说明中引用 `trajectoryBrief.status`、`totalTurns` / `includedTurns` / `droppedNoiseEvents` / `truncated`？轨迹字段是否按真实 `trajectoryBriefPayloadSchema` 区分**核心必有字段**（`schemaVersion` / `view` / `redacted` / `redactionCount` / `session` / `stats` / `turns` / `deliverables` / `pitfalls` / `truncated` / `charBudget` / `charCount` / `markdown`）与**可选扩展台账**（`steps` / `todos` / `delegations` / `messages` / `commits`，缺失时未臆造）？若 `status === "unavailable"`，是否显式标注 `DEGRADED: trajectory-brief unavailable` 并附脱敏原因，而不是假装读过轨迹？
3. **门禁降级显式**：若 `gateEvidence` 缺失或 `status === "unavailable"`，是否在交付说明与 `golden-baseline.md` 中显式标注 `DEGRADED: gate-evidence unavailable` 并附 `gateEvidence.reason` 或 `legacy_pack_without_gate_evidence`？`golden-baseline.md` 是否只记录轨迹观测成本，并在反回归陷阱用例栏写明「本轮无门禁反回归用例（门禁源不可用）」，而**没有**凭空编造门禁计数或虚构打回案例？未标注降级却给出门禁判断，直接退回。仅有轨迹源时允许完成交付，这是**单源降级豁免**，但豁免不等于可以补造另一源。
4. **双源正文均不回流**：角色包、业务卡、待办、经验卡与黄金基线中是否只出现要点摘录与最小证据引用（`jobId` / `ticketId` / `requestId` / `evidenceRef`），未整段复制 `trajectory-brief.json` 的 `markdown` 正文，也未整段复制 `gate-evidence.json` / `artifacts/gate-evidence.md` 正文，更未回传原始 transcript？出现正文整段复制即退回。
5. **门禁高信号真的落地**：门禁源里的 CR 打回（`cr_bounce`）、ticket MUST（`ticket_must`）、提权拦截（`escalation_rejected`）、孤儿失败（`orphan_failure`）、已接受治理提案（`accepted_proposal`）与无门禁工作（`ungated_work`）是否**真正转化**为可核验落点？落点必须与真实 `GATE_EVIDENCE_CATEGORY_DEFAULT_TARGET` 逐对一致：

   | 门禁 category | 默认 suggestedTarget |
   | --- | --- |
   | `cr_bounce` | `qa_rule` |
   | `ticket_must` | `l1_check` |
   | `escalation_rejected` | `solution_card` |
   | `orphan_failure` | `solution_card` |
   | `accepted_proposal` | `backlog` |
   | `ungated_work` | `l1_check` |

   落点为 `qa_rule` / `l1_check` 时须成为 `QA.md` / `checklist.json` 的硬检查条（带 `source` 溯源如 `exemplar:<exemplarId>:<evidenceRef>`）；落点为 `solution_card` 时须有 `solution-cards-draft/` 草稿；落点为 `backlog` 时须有带 `sourceRef` 的 `improvement-backlog.md` 条目。只写「要注意审查质量」这类空话、没有可核验落点，视为未落地，退回。
6. **待办可机器入列**：`improvement-backlog.md` 是否按模块与优先级（P0 / P1 / P2）拆分，每条都有目标、输入、验收口径、**依赖（`dependencies`）**，并**显式给出** `kind` / `layer` / `sourceRef` 与 `sourceRef` 的 `category` 闭集（下面四项）？缺任一字段即无法 `acp-service rsi backlog add` 入列，退回。
   - **建议落点类别**（对齐 `BACKLOG_KINDS` 闭集）：`harden_check` / `fix` / `governance` / `proposal` / `feature` / `refactor` / `docs`；
   - `layer`（可组合）：如 `A1/A3`、`A2a`、`A5`；
   - 幂等 `sourceRef`：`exemplar:<exemplarId>:<category>:<ref>`；
   - **sourceRef 的 <category> 闭集**：`cr_bounce` / `ticket_must` / `escalation_rejected` / `orphan_failure` / `accepted_proposal` / `ungated_work` / `trajectory_pitfall` / `env_gap`。

   若两源确无未来改进计划，是否明确写「无」而不是留空？
7. **经验卡合规且不滥发**：`solution-cards-draft/` 的每张卡片是否包含 `module` / `tags` / `problem_type` / `status: active` / `source` 五项必填，`paths` 可选（省略时按 `module` 匹配，建议提供），正文含现象、根因、不可变约束与验证方法，且通过 `compileKnowledgeIndex` 的解析？张数是否 ≤ 3 且确属跨任务复发型教训？无复发教训时是否在 `solution-cards-draft/README.md`（或交付说明）明确写「无需新增经验卡」而不是硬凑卡片，也不留空目录？人工复核后应能直接落到 `docs/solutions/<module>/<slug>.md`。
8. **环境解耦**：角色包中是否将宿主机专有路径、挂载点、工具安装路径、账号名参数化？若把单机路径写死在通用规范里，退回。
9. **噪音剥离**：探索期的试错脚本、工具盲搜、TUI 折腾、临时 dump 是否已完全剔除，仅保留确定性步骤与清晰红线？
10. **安全与权限边界**：默认执行模式是否安全（如只读 / dry-run 优先），高危动作是否明确要求人工确认？是否零触碰正式版资产快照、评测考卷（`evals/`）与业务目录？
11. **凭据与路径零泄露**：门禁证据、轨迹、经验卡与待办中是否没有 token、私钥、指纹或本机绝对路径残留？
12. **Skill Frontmatter 合规**：`profile.json` 点名的每个 `SKILL.md` 均通过 `validateSkillFrontmatter`（kebab-case `name`、非空 `description`、无 BOM、无禁用字段）。
13. **业务卡精简度**：`business-card-draft.md` 不超过 500 字，明确分离本机环境档案、用户红线与历史样板索引（顶层 `digest`），且不包含原始过程日志。
14. **可复现基线完备**：`golden-baseline.md` 是否包含原样板观测成本（tokens / steps / attempts 与 `stats`）、**6 条以内可核验命中项**、至少 1 个降级 / 变体场景？门禁侧按**单源降级豁免**核验：仅当 `gateEvidence.status === "captured"` 且存在真实打回/失败门禁信号时，才要求门禁基线 5 项计数（`totalJobs` / `gatedJobs` / `bounceCount` / `escalationCount` / `orphanJobs`）与至少 1 条由真实门禁打回转化而来的反回归陷阱验证用例；`captured` 但零打回/零失败时，记录门禁基线计数并写「本轮门禁零打回，反回归用例基于轨迹陷阱补充或标明无」；门禁源不可用时只记录轨迹观测成本，标注 `DEGRADED: gate-evidence unavailable` 并写「本轮无门禁反回归用例（门禁源不可用）」，绝不强求捏造计数或案例。
