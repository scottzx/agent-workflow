---
name: role-distiller
description: Distill a frozen read-only 1ACP Exemplar snapshot from two redacted evidence sources — the 1session trajectory brief ("how it was done") and the 1ACP gate evidence ("what bounced and why") — into an environment-independent trial role package, compact business memory card, gate-grounded improvement backlog, solution-card drafts, and golden reproduction baseline.
---

# Role Distiller 执行流程（双源事后蒸馏：Skill-First + Gate-Second）

## 0. 输入与顺序

1. 读取本单指定的收藏样板目录，先看 `exemplar.json` 的 `trajectoryBrief` 与 `gateEvidence` 两个摘要：各自的 `status`（`captured` / `unavailable`）、`reason`、`sha256`、`markdownFile` 与体量统计。
2. **先读轨迹源（Skill-First）**：`trajectory-brief.json`（结构化：`goal`、`stats`、`steps`、`todos`、`delegations`、`messages`、`turns`、`deliverables`、`pitfalls`、`truncated`）与 `artifacts/trajectory-brief.md`（脱敏精简 Markdown，支持 `brief` / `full` 视图）。提取「**怎么做成**」：目标、参数化工作流步骤、待办收敛模式与可复用产出模板。这是历史会话的主入口，不要先啃原始 transcript。
3. **再读门禁源（Gate-Second）**：`gate-evidence.json`（`schemaVersion: 1`）与 `artifacts/gate-evidence.md`。逐个消费：
   - `summary`：`totalJobs` / `gatedJobs` / `ungatedJobs` / `bounceCount` / `escalationCount` / `orphanJobs` / `openTicketIssues` / `acceptedProposals`；
   - `reviewChains`：CR `review_of` 打回链与 R1→R2 演变（**最重要**的教训来源）；
   - `ticketEvidence`：`issues` 的 `must` 意见、`selfChecks` 失败项、`proposals` 裁决；
   - `escalations`：提权拦截记录；`orphans`：失败 / 取消的孤儿分支；
   - `trajectoryJoin`：轨迹外派与权威账本的 1:1 对账（不一致处本身就是教训）；
   - `distillSignals`：机器预筛的高价值线索（`cr_bounce` / `ticket_must` / `escalation_rejected` / `orphan_failure` / `ungated_work` / `accepted_proposal` → 建议落点 `qa_rule` / `l1_check` / `solution_card` / `backlog`）。
4. **单源显式降级（不伪造另一源）**：
   - 若 `gateEvidence` 缺失或 `status === "unavailable"`（历史旧样板、纯单机自由探索会话），**不得伪造门禁结论**，在交付说明与 `golden-baseline.md` 中显式标注 `DEGRADED: gate-evidence unavailable`，附 `gateEvidence.reason` 或 `legacy_pack_without_gate_evidence`，只基于轨迹源完成蒸馏；
   - 若 `trajectoryBrief.status === "unavailable"`，改为逐份阅读 `artifacts/` 下的只读信号快照，并在产物与交付说明中写明 `DEGRADED: trajectory-brief unavailable` 与 `trajectoryBrief.reason`；
   - 两源同时不可用时两份标注都写，并在 `improvement-backlog.md` 注明「无门禁信号，待办仅来自轨迹」。
5. **绝不回流正文**：不得把 `trajectory-brief.json` 的 `markdown` 正文、也不得把 `gate-evidence.json` / `artifacts/gate-evidence.md` 正文整段复制进任何产物，也不得回传原始会话正文；只摘录结构化事实与最小证据引用（`jobId` / `ticketId` / `requestId` / `evidenceRef`）。

## 1. 三元拆分

- **丢弃**：`discardedNoise` 中的临时脚本 / 输出日志，以及轨迹中已标记为噪音的探索步骤（`droppedNoiseEvents` 只作为噪音规模证据）。
- **归入业务记忆卡（≤ 500 字）**：本机环境档案（路径 / 挂载点 / 工具位置 / 超时）、用户红线（`annotation.humanRedlines`）、历史样板索引（`exemplarId`、`observedCost`、`markdownFile`）。
- **归入通用角色包（试跑版）**：可跨机复用的工作流步骤、降级条件、只读优先门禁与结构化产出模板；门禁高信号转成的硬检查条一并进入 `QA.md` 与 `checklist.json`。

## 2. 四类标准回流落点（落盘前先想清每条教训去哪）

| 门禁信号 | 落点 | 产物 |
| --- | --- | --- |
| `cr_bounce` / `ticket_must` / `escalation_rejected`（跨任务通用） | `qa_rule` / `l1_check` | 新角色 `QA.md` + `checklist.json` 硬检查条，带 `source: exemplar:<exemplarId>:<evidenceRef>` |
| 跨任务复发型根因教训（`cr_bounce` / `ticket_must` / `orphan_failure`） | `solution_card` | `solution-cards-draft/<module>-<slug>.md`（≤ 3 张） |
| 需要排期改造 / 加固 / 治理 | `backlog` | `improvement-backlog.md` 条目（含 `kind` / `layer` / `sourceRef`） |
| 反回归验证 | 基线用例 | `golden-baseline.md` 陷阱验证用例 |

只描述本单特例、无通用性的问题**不得**写成硬锁，只进待办或经验卡。

## 3. 落盘交付物

1. **试跑版角色包**：在授权目标目录写入 `profile.json`、`ROLE.md`、`QA.md`、`checklist.json` 与 `skills/<targetRoleId>/SKILL.md`；`SKILL.md` 必须 kebab-case `name` 与目录一致、`description` 非空、无 BOM、无禁用字段。
2. **`business-card-draft.md`（≤ 500 字）**：拆清「环境档案 / 用户红线 / 历史样板索引（抄 `exemplar.json` 顶层 `digest`）」，不含原始过程日志或凭据。
3. **`improvement-backlog.md`**：从轨迹（`pitfalls` / `todos` / `turns`）与门禁（`distillSignals` / `reviewChains` / `ticketEvidence` / `escalations` / `orphans` / `ungatedJobs`）提取复盘问题与未来改进设想，按模块 + 优先级（P0 阻断 / P1 重要 / P2 可选）拆成业务主理可分派多个执行工位协同执行的待办。每条必须含：
   - 目标 / 输入 / 验收口径 / 依赖；
   - `kind`：`harden_check | fix | governance | proposal | feature`；
   - `layer`：如 `A1` / `A2a` / `A3` / `A5`；
   - `sourceRef`：`exemplar:<exemplarId>:<category>:<ref>`（幂等键，重复入列不重复记账）。

   这样人工确认后可直接 `acp-service rsi backlog add --title … --source … --acceptance … --kind … --layer … --priority … --source-ref …` 入列，对齐 `docs/solutions/backlog.jsonl`。两源确无改进计划时写「无」。
4. **`solution-cards-draft/`（可选第 5 件，≤ 3 张，宁缺毋滥）**：每张符合 `docs/solutions/README.md` frontmatter 规范：

   ```yaml
   ---
   module: <模块路径或逻辑域>
   tags: [<tag>, ...]
   problem_type: <regression|security|governance|compatibility|performance>
   status: active
   source: exemplar:<exemplarId>:<jobId 或 reviewChainId>
   paths:
     - <仓库相对路径前缀>
   ---
   ```

   正文写清**现象 / 根因 / 不可变约束 / 验证方法**，供人工复核后合入 `docs/solutions/<module>/<slug>.md`。确无跨任务复发教训时明确写「无需新增经验卡」，不建空目录。
5. **`golden-baseline.md`**：原样板观测成本（`observedCost` + `stats`）、门禁源基线（`totalJobs` / `gatedJobs` / `bounceCount` / `escalationCount` / `orphanJobs`）、6 条以内可核验命中项、**至少 1 条由真实门禁打回转化而来的反回归陷阱验证用例**（含原始打回证据引用 + 陷阱描述 + 复现时应命中的断言）、至少 1 个环境降级变体场景，供干净上下文 Reproduce-Verify。

## 4. 逐项自检

核对 `checklist.json` 全部必检项（含 `trajectory_brief_consumed`、`gate_evidence_consumed`、`distill_backflow_grounded` 与 `improvement_backlog_ready`）：确认双源都读过且未回流正文、降级已显式标注、门禁高信号有可核验落点、待办带 `kind`/`layer`/`sourceRef`、经验卡 frontmatter 合规、无硬编码本机路径、无凭据泄露、frontmatter 合规，且未触碰正式版资产快照或评测考卷。

## 5. 产物结构硬约束（实机踩坑后写死）

- **`profile.json` 严格符合 `roleSkillProfileSchema`（`.strict()`）**：只允许 `id`、`version`、`skills`，以及可选的 `instructionsPath`、`entrySkill`；**严禁写入 `roleId` 或 `lifecycle`**。`lifecycle` 属于网关目标登记字段；多写 `roleId`/`lifecycle` 会让 `projectRoleToWorktree` 的 `.strict()` 校验直接报错。
- **`business-card-draft.md` 的历史样板索引必须抄写 `exemplar.json` 的顶层 `digest` 字段**：**严禁**错抄 `trajectoryBrief.sha256` 或 `source.sessionFileSha256`。
