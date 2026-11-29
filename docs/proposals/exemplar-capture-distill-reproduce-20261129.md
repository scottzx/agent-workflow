# 保留提案：从偶然惊艳的探索/临时任务到稳定可复现结果

- **日期**：2026-11-29
- **状态**：`reserved / proposal`（保留方案，待真实惊艳案例 `sessionId` 到位后，围绕实案手工走通再反推工程化需求）
- **适用范围**：`agent-workflow` (`1acp`) + `dsh-superagent` + `dreammate-network` 协作体系

---

## 1. 背景与两种稳定输出路径

在日常使用 Agent 体系输出稳定结果时，存在两条截然不同的起点：

| 维度 | 情况一：目标明确（自上而下收敛） | 情况二：探索涌现（自下而上固化） |
|---|---|---|
| **起点** | 目标清晰，先提要求、设规范、反复迭代 | 无明确方向探索或临时任务，偶然产出极佳的设计/内容/方案效果 |
| **核心难点** | 把隐性偏好收敛为确定性门禁与可复验流程 | 从一次偶然成功中剥离上下文噪音，证明**脱离原对话与换主题后仍能稳定复现** |
| **当前体系覆盖度** | **~90% 已落地并实机跑通** | **~45%**（底层留痕与后半段 `trial → formal` 管道就绪，缺前半段捕获/萃取/复现验证） |

---

## 2. 情况一：当前体系的既有支撑（参考基线）

当前体系已形成完整的四层收敛闭环：

1. **显性化角色包**（`.1agents/roles/<role>/`）：`ROLE.md`（执行规范）、`QA.md`（评审标尺）、`checklist.json`（交付前必答自检）、`checks/`（确定性机检，如 `l1-gate.mjs`）、`routing.json`（路由与异模型族约束）。
2. **执行与反馈账本**：`execution_submit` / `execution_continue` 留存每轮 `attemptId` / `resultRevision` / `resultDigest` 与审批轨迹；`ticket_self_check` / `ticket_mark` / `execution_review` 驱动返工与验收；评审中发现的可固化规则经 `ticket_proposal`（人批准）→ BL-005 自动入列 `docs/solutions/backlog.jsonl`。
3. **显性评测与防退化校准**（`acp-service rsi`）：`eval-cr`（黄金考卷）、`calibrate --rubric`（人工评判与机器 rubric 校准）、`pairwise`（新旧版本成对盲测）、`scorecard`（跨版本退化追踪）、`gate`（连续 N 轮达标放行）。
4. **双档位物理隔离与冻结**（`acp-service roles lifecycle` + BL-006）：`trial` 试错迭代 → 人确认 `promote` 为只读（`0o444`）+ SHA-256 校验的 `formal` 快照 → 正式单传 `input.lifecycleMode: "formal"` fail-closed 拦截 → 出错支持 `rollback`。

---

## 3. 情况二：现状底座与 4 处核心缺口

### 3.1 已有底座
- **轨迹与产物留痕**：网关任务可用 `acp-service trail --job ID` 与 `SnapshotStore` 还原全链路轨迹及产物摘要；DSH 桌面临时会话有本地原生会话文件归档；临时报告产物已有 `report-review.ts` 验收入口。
- **后半段固化管道就绪**：一旦形成 `trial` 资产草案 + 黄金标杆，后续的 `rsi pairwise` → `rsi calibrate` → `rsi gate` → `roles lifecycle promote` → `formal` 锁死可直接复用。

### 3.2 真正缺失的 4 块拼图
1. **一键捕获与冻结标杆（Capture Exemplar）**：临时对话（未走 `execution_submit` / 未挂 `caseId`）里的好成果与角色资产体系断开，缺一键冻结为只读 **Exemplar 标杆包** 的动作（包含：原始输入 + 最终成品/截图 + 关键纠偏片段 + 模型/预设指纹 + 用户一句「好在哪」的批注）。
2. **逆向萃取（Distill / Reverse-Spec）**：现有能力均为正向执行与正向审查，缺专门的逆向萃取流——对比「原始需求 → 关键纠偏转折点 → 最终成稿」，剥离临时聊天噪音，反推出可复用规范草案、`QA.md` 验收维度与第一条黄金正样本。
3. **面向设计/审美类主观质量的锚定复现评测**：客观门禁难以覆盖视觉排版、设计美感与文案质感；需要把现有 `rsi pairwise` 接入**「标杆锚定盲测」**（新成品直接与原 Exemplar 做视觉/结构对照）。
4. **轻量资产层（Recipe / Style Pack）**：当前新建完整 `.1agents/roles/<role>/` 起步偏重（6–7 个文件）；应支持先沉淀为轻量 Skill / Style Pack / Recipe，高频复用后再一键升格为完整 `trial` Role。

---

## 4. 统一接入设计：4 步前置漏斗（不推翻现有体系）

在现有「情况一」引擎前面接一条 **4 步前置漏斗**，使情况二自然汇入 `trial → formal` 主管道：

```text
[情况二：临时/探索中偶然惊艳]
   ① Capture（一键标星冻结）
      输入：sessionId（或 jobId）+ 最终产物/截图 + 用户一句「好在哪」
      输出：只读 Exemplar 快照包（输入 + 产物 + 有效纠偏轨迹 + 模型/预设指纹 + 批注）
        ↓
   ② Distill（伴生演化器逆向萃取）
      极简追问 2–3 题（哪些是本次特例、哪些要固定）
      输出：轻量 Skill / Style Pack（或 trial Role 草案）+ 3–5 条 QA 维度 + 黄金正样本
        ↓
   ③ Reproduce-Verify（脱离原上下文的复现压测 —— 核心分水岭）
      彻底清空原聊天上下文，用新草案独立跑「1 次同题重跑 + 2 次换主题新输入」
      → 用现有 rsi pairwise 与原 Exemplar 做锚定对照 + 人目视确认
      → 复现不稳？自动补约束，自然转入 [情况一] 的迭代回路
        ↓
   ④ Promote（直接复用现有管道）
      连续稳定复现 → roles lifecycle promote → 只读 formal 资产（BL-006 护航）
```

> **设计红线**：绝不把「保存一次 Prompt 模板」等同于「可复现」。必须通过第 ③ 步——脱离原始多轮纠偏上下文、换新主题独立重跑并通过标杆锚定对照——才允许进入固化阶段。

---

## 5. 触发方式与下一步（实案驱动）

- **当前动作**：保留方案，暂不提前过度设计或写死 CLI/Schema。
- **触发条件**：后续在真实使用中遇到一次「效果极佳、希望以后稳定复现」的案例时，由用户提供对应 **`sessionId`**（及一句话说明好在哪）。
- **验证动作**：围绕该真实 `sessionId` 手工走通一遍 ①→②→③→④，记录真实摩擦点后，再拆分为具体 `BL-NNN` 工程任务落地。
