---
name: role-distiller
description: Distill a frozen read-only 1ACP Exemplar snapshot from two redacted evidence sources — the 1session trajectory brief ("how it was done") and the 1ACP gate evidence ("what bounced and why") — into an environment-independent trial role package, compact business memory card, gate-grounded improvement backlog, solution-card drafts, and golden reproduction baseline.
---

# Role Distiller 执行流程（双源事后蒸馏：Skill-First + Gate-Second）

## 0. 输入与顺序

1. 读取本单指定的收藏样板目录，先看 `exemplar.json` 的 `trajectoryBrief` 与 `gateEvidence` 两个摘要：各自的 `status`（`captured` / `unavailable`）、`reason`、`sha256`、`markdownFile` 与体量统计。
2. **先读轨迹源（Skill-First）**：`trajectory-brief.json` 与 `artifacts/trajectory-brief.md`（脱敏精简 Markdown，支持 `brief` / `full` 视图）。字段清单以真实的 `trajectoryBriefPayloadSchema` 为准：
   - **核心必有字段**（schema 必填，与 `checklist.json` 的 trajectory_brief_consumed 对齐）：`schemaVersion`、`view`（brief 或 full）、`redacted`、`redactionCount`、`session`、`stats`、`turns`、`deliverables`、`pitfalls`、`truncated`、`charBudget`、`charCount`、`markdown`；goal 为可选字段，不在必填集合内。
   - **可选扩展台账**（仅当读器版本与捕获路径提供时存在，由 schema 白名单保留；缺失时直接省略，不得臆造）：`steps`、`todos`、`delegations`、`messages`、`commits`。

   提取「**怎么做成**」：目标、参数化工作流步骤、待办收敛模式与可复用产出模板。这是历史会话的主入口，不要先啃原始 transcript。
3. **再读门禁源（Gate-Second）**：`gate-evidence.json`（`schemaVersion: 1`）与 `artifacts/gate-evidence.md`。
   - 顶层字段：`schemaVersion`、`collectedAt`、`scope`、`summary`、`jobs`、`truncatedJobs`、`reviewChains`、`ticketEvidence`、`escalations`、`orphans`、`questions`、`trajectoryJoin`、`distillSignals`。
   - `summary` 的完整键：`totalJobs`、`gatedJobs`、`ungatedJobs`、`passedJobs`、`rejectedJobs`、`pendingJobs`、`orphanJobs`、`totalAttempts`、`reworkJobs`、`reviewCount`、`bounceCount`、`escalationCount`、`rejectedEscalations`、`openTicketIssues`、`acceptedProposals`、`questionCount`、`answeredQuestionCount`、`totalQuestionWaitMs`。
   - `ticketEvidence`：`issues` 的 MUST 意见、`selfChecks` 失败项、`proposals` 裁决；`reviewChains`：CR `review_of` 打回链与 R1→R2 演变（**最重要**的教训来源）；`questions`：`kind: "question"` 的脱敏有界请求行，回答人数与人工等待看 `questionCount` / `answeredQuestionCount` / `totalQuestionWaitMs`；`escalations`：提权拦截；`orphans`：失败 / 取消的孤儿分支；`trajectoryJoin`：轨迹外派与权威账本 1:1 对账（不一致处本身就是教训）；`distillSignals`：机器预筛的高价值线索。

   `distillSignals` 的 `category` 是闭集，默认落点必须与真实 `GATE_EVIDENCE_CATEGORY_DEFAULT_TARGET` 精确配对（任一行改错都应在回归测试中变红）：

   | 门禁 category | 默认 suggestedTarget | 产物 |
   | --- | --- | --- |
   | `cr_bounce` | `qa_rule` | 新角色 `QA.md` + `checklist.json` 硬检查条（带 `source`） |
   | `ticket_must` | `l1_check` | L1 / 提交前机检项 |
   | `escalation_rejected` | `solution_card` | 经验卡片草稿（人类红线根因） |
   | `orphan_failure` | `solution_card` | 经验卡片草稿（孤儿失败根因） |
   | `accepted_proposal` | `backlog` | `improvement-backlog.md` 待办 |
   | `ungated_work` | `l1_check` | 无门禁缺口的机检项 |

4. **单源显式降级（不伪造另一源）**：
   - 若 `gateEvidence` 缺失或 `status === "unavailable"`（历史旧样板、纯单机自由探索会话），**不得伪造门禁结论**，在交付说明与 `golden-baseline.md` 中显式标注 `DEGRADED: gate-evidence unavailable`，附 `gateEvidence.reason` 或 `legacy_pack_without_gate_evidence`。此时 `golden-baseline.md` 只记录轨迹观测成本与可核验命中项，门禁基线计数留空或不适用，反回归陷阱用例栏明确写「本轮无门禁反回归用例（门禁源不可用）」，**绝不**捏造门禁计数或虚构打回案例——这就是**单源降级豁免**，只有轨迹源时仍必须完成交付。
   - 仅当 `gateEvidence.status === "captured"` 且存在真实打回/失败门禁信号时，才要求记录 5 项门禁基线计数（`totalJobs` / `gatedJobs` / `bounceCount` / `escalationCount` / `orphanJobs`）与至少 1 条源自真实门禁打回（`reviewChains` / `distillSignals`）的反回归陷阱用例；若 `captured` 但本轮零打回/零失败，仍记录门禁基线计数，并明确写「本轮门禁零打回，反回归用例基于轨迹陷阱补充或标明无」。
   - 若 `trajectoryBrief.status === "unavailable"`，改为逐份阅读 `artifacts/` 下的只读信号快照，并在产物与交付说明中写明 `DEGRADED: trajectory-brief unavailable` 与 `trajectoryBrief.reason`。
   - 两源同时不可用时两份标注都写，并在 `improvement-backlog.md` 注明「无门禁信号，待办仅来自轨迹」。
5. **绝不回流正文**：不得把 `trajectory-brief.json` 的 `markdown` 正文、也不得把 `gate-evidence.json` / `artifacts/gate-evidence.md` 正文整段复制进任何产物，也不得回传原始会话正文；只摘录结构化事实与最小证据引用（`jobId` / `ticketId` / `requestId` / `evidenceRef`）。

## 1. 三元拆分

- **丢弃**：`discardedNoise` 中的临时脚本 / 输出日志，以及轨迹中已标记为噪音的探索步骤（`droppedNoiseEvents` 只作为噪音规模证据）。
- **归入业务记忆卡（≤ 500 字）**：本机环境档案（路径 / 挂载点 / 工具位置 / 超时）、用户红线（`annotation.humanRedlines`）、历史样板索引（`exemplarId`、`observedCost`、`markdownFile`）。
- **归入通用角色包（试跑版）**：可跨机复用的工作流步骤、降级条件、只读优先门禁与结构化产出模板；门禁高信号转成的硬检查条一并进入 `QA.md` 与 `checklist.json`。

## 2. 四类标准回流落点（落盘前先想清每条教训去哪）

| 门禁信号 | 落点 | 产物 |
| --- | --- | --- |
| `cr_bounce` / `ticket_must` / `escalation_rejected`（跨任务通用） | 硬检查条 | 新角色 `QA.md` + `checklist.json`，带 `source: exemplar:<exemplarId>:<evidenceRef>` |
| 跨任务复发型根因教训（`cr_bounce` / `ticket_must` / `orphan_failure`） | `solution_card` | `solution-cards-draft/<module>-<slug>.md`（≤ 3 张） |
| 需要排期改造 / 加固 / 治理 | `backlog` | `improvement-backlog.md` 条目（含 `kind` / `layer` / `sourceRef`） |
| 反回归验证 | 基线用例 | `golden-baseline.md` 陷阱验证用例 |

只描述本单特例、无通用性的问题**不得**写成硬锁，只进待办或经验卡。

## 3. 落盘交付物

1. **试跑版角色包**：在授权目标目录写入 `profile.json`、`ROLE.md`、`QA.md`、`checklist.json` 与 `skills/<targetRoleId>/SKILL.md`；`SKILL.md` 必须 kebab-case `name` 与目录一致、`description` 非空、无 BOM、无禁用字段。
2. **`business-card-draft.md`（≤ 500 字）**：拆清「环境档案 / 用户红线 / 历史样板索引（抄 `exemplar.json` 顶层 `digest`）」，不含原始过程日志或凭据。
3. **`improvement-backlog.md`**：从轨迹（`pitfalls` / `todos` / `turns`）与门禁（`distillSignals` / `reviewChains` / `ticketEvidence` / `escalations` / `orphans` / `ungatedJobs`）提取复盘问题与未来改进设想，按模块 + 优先级（P0 阻断 / P1 重要 / P2 可选）拆成业务主理可分派多个执行工位协同执行的待办。每条必须含：
   - 目标 / 输入 / 验收口径 / **依赖（`dependencies`）**；
   - **建议落点类别**（对齐 `BACKLOG_KINDS` 闭集）：`harden_check` / `fix` / `governance` / `proposal` / `feature` / `refactor` / `docs`；
   - `layer`（可组合）：如 `A1/A3`、`A2a`、`A5`；
   - `sourceRef`：`exemplar:<exemplarId>:<category>:<ref>`（幂等键，重复入列不重复记账）。
   - **sourceRef 的 <category> 闭集**（对齐 `GATE_EVIDENCE_DISTILL_CATEGORIES`）：`cr_bounce` / `ticket_must` / `escalation_rejected` / `orphan_failure` / `accepted_proposal` / `ungated_work` / `trajectory_pitfall` / `env_gap`。同一教训只能取其中一个类别，不得改写类别绕过幂等。

   这样人工确认后可直接 `acp-service rsi backlog add --title … --source … --acceptance … --kind … --layer … --priority … --source-ref …` 入列，对齐 `docs/solutions/backlog.jsonl`。两源确无改进计划时写「无」。
4. **`solution-cards-draft/`（可选第 5 件，≤ 3 张，宁缺毋滥）**：每张符合 `docs/solutions/README.md` frontmatter 规范：

   ```yaml
   ---
   module: <模块路径或逻辑域>
   tags: [<tag>, ...]
   problem_type: <regression|security|governance|compatibility|performance>
   status: active
   source: exemplar:<exemplarId>:<jobId 或 reviewChainId>
   paths:            # 可选；省略时按 module 匹配，建议提供
     - <仓库相对路径前缀>
   ---
   ```

   `module` / `tags` / `problem_type` / `status: active` / `source` 五项必填，`paths` 可选（省略时按 `module` 匹配，建议提供）。正文写清**现象 / 根因 / 不可变约束 / 验证方法**，供人工复核后合入 `docs/solutions/<module>/<slug>.md`。确无跨任务复发教训（含门禁源不可用且轨迹无明确陷阱）时，在 `solution-cards-draft/README.md`（或交付说明）明确写「无需新增经验卡」，不留空目录。
5. **`golden-baseline.md`**：原样板观测成本（`observedCost` + `stats`）、**6 条以内可核验命中项**、至少 1 个环境降级变体场景，供干净上下文 Reproduce-Verify。门禁侧按第 4 步的**单源降级豁免**处理：`gateEvidence.status === "captured"` 且有真实打回/失败信号时，记录 5 项门禁基线计数（`totalJobs` / `gatedJobs` / `bounceCount` / `escalationCount` / `orphanJobs`）与至少 1 条由真实门禁打回转化而来的反回归陷阱验证用例（含原始打回证据引用 + 陷阱描述 + 复现时应命中的断言）；`captured` 但零打回/零失败时记录计数并写「本轮门禁零打回，反回归用例基于轨迹陷阱补充或标明无」；门禁源不可用时只记录轨迹观测成本，标注 `DEGRADED: gate-evidence unavailable` 并写「本轮无门禁反回归用例（门禁源不可用）」。

## 4. 逐项自检

核对 `checklist.json` 全部必检项（含 `trajectory_brief_consumed`、`gate_evidence_consumed`、`distill_backflow_grounded` 与 `improvement_backlog_ready`）：确认双源都读过且未回流正文、降级已显式标注、门禁高信号有可核验落点、待办带 `kind`/`layer`/`sourceRef`/依赖、经验卡 frontmatter 合规、无硬编码本机路径、无凭据泄露、frontmatter 合规，且未触碰正式版资产快照或评测考卷。

## 5. 产物结构硬约束（实机踩坑后写死）

- **`profile.json` 严格符合 `roleSkillProfileSchema`（`.strict()`）**：只允许 `id`、`version`、`skills`，以及可选的 `instructionsPath`、`entrySkill`、`defaultWorkflowId`；**严禁写入 `roleId` 或 `lifecycle`**。`defaultWorkflowId` 只推荐一等工作流（`.1agents/workflows/<workflowId>.json`），不绑定任何执行；`lifecycle` 属于网关目标登记字段；多写 `roleId`/`lifecycle` 会让 `projectRoleToWorktree` 的 `.strict()` 校验直接报错。
- **`business-card-draft.md` 的历史样板索引必须抄写 `exemplar.json` 的顶层 `digest` 字段**：**严禁**错抄 `trajectoryBrief.sha256` 或 `source.sessionFileSha256`。
