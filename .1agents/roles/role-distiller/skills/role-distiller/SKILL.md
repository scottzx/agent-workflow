---
name: role-distiller
description: Distill a frozen read-only 1ACP Exemplar snapshot into an environment-independent trial role package, compact business memory card, and golden reproduction baseline.
---

# Role Distiller 执行流程（Skill-First 冷启动抢救）

## 0. 输入与顺序

1. 读取本单指定的收藏样板目录，先看 `exemplar.json` 的 `trajectoryBrief` 摘要是否为 `status: "captured"`。
2. **先读精简轨迹**：`trajectory-brief.json`（结构化：`goal`、`stats`、`turns`、`deliverables`、`pitfalls`、`truncated`）与 `artifacts/trajectory-brief.md`（脱敏精简 Markdown，供直接阅读）。这是历史会话的主入口，不要先啃原始 transcript。
3. **仅在降级时读快照**：若 `trajectoryBrief.status === "unavailable"`，改为逐份阅读 `artifacts/` 下的只读信号快照，并在产物与交付说明中写明 `DEGRADED: trajectory-brief unavailable` 与 `trajectoryBrief.reason`。
4. **绝不回流正文**：不得把 `trajectory-brief.json` 的 `markdown` 正文整段复制进任何产物，也不得回传原始会话正文；只摘录要点与结构化字段。

## 1. 三元拆分

- **丢弃**：`discardedNoise` 中的临时脚本 / 输出日志，以及轨迹中已标记为噪音的探索步骤（`droppedNoiseEvents` 只作为噪音规模证据）。
- **归入业务记忆卡（≤ 500 字）**：本机环境档案（路径 / 挂载点 / 工具位置 / 超时）、用户红线（`annotation.humanRedlines`）、历史样板索引（`exemplarId`、`observedCost`、`markdownFile`）。
- **归入通用角色包（试跑版）**：可跨机复用的工作流步骤、降级条件、只读优先门禁与结构化产出模板。

## 2. 落盘四件交付物

1. **试跑版角色包**：在授权目标目录写入 `profile.json`、`ROLE.md`、`QA.md`、`checklist.json` 与 `skills/<targetRoleId>/SKILL.md`；`SKILL.md` 必须 kebab-case `name` 与目录一致、`description` 非空、无 BOM、无禁用字段。
2. **`business-card-draft.md`（≤ 500 字）**：拆清「环境档案 / 用户红线 / 历史样板索引」，不含原始过程日志或凭据。
3. **`improvement-backlog.md`**：从 `pitfalls`、`turns`、`deliverables` 与信号产物中提取复盘问题与未来改进设想，按模块 + 优先级（P0 阻断 / P1 重要 / P2 可选）拆成业务主理可分派多个执行工位协同执行的待办，每条含目标 / 输入 / 验收口径 / 依赖；确无改进计划时写「无」。
4. **`golden-baseline.md`**：原样板观测成本（`observedCost` + `stats`）、6 条以内可核验命中项、至少 1 个环境降级变体场景，供干净上下文 Reproduce-Verify。

## 3. 逐项自检

核对 `checklist.json` 全部必检项（含 `trajectory_brief_consumed` 与 `improvement_backlog_ready`）：确认先读轨迹未回流正文、无硬编码本机路径、无凭据泄露、frontmatter 合规，且未触碰正式版资产快照或评测考卷。

## 4. 产物结构硬约束（实机踩坑后写死）

- **`profile.json` 严格符合 `roleSkillProfileSchema`（`.strict()`）**：只允许 `id`、`version`、`skills`，以及可选的 `instructionsPath`、`entrySkill`；**严禁写入 `roleId` 或 `lifecycle`**。`lifecycle` 属于网关目标登记字段；多写 `roleId`/`lifecycle` 会让 `projectRoleToWorktree` 的 `.strict()` 校验直接报错。
- **`business-card-draft.md` 的历史样板索引必须抄写 `exemplar.json` 的顶层 `digest` 字段**：**严禁**错抄 `trajectoryBrief.sha256` 或 `source.sessionFileSha256`。
