---
name: role-distiller
description: Distill a frozen read-only 1ACP Exemplar snapshot into an environment-independent trial role package, compact business memory card, and golden reproduction baseline.
---

# Role Distiller 执行流程

1. **读取冻结标杆**：读取本单指定的 `exemplar.json`（及 `artifacts/` 下的只读信号快照），提取 `source`、`observedCost`、`annotation.whyWorthDistilling`、`annotation.humanRedlines`、`signalArtifacts` 与 `discardedNoise`。
2. **三元拆分**：
   - **丢弃**：`discardedNoise` 中的临时脚本/输出与过程试错模式，不带入模板。
   - **归入业务卡（≤ 500 字）**：本机环境档案（路径/挂载点/工具位置/超时）、用户红线、历史标杆索引（`exemplarId`、`observedCost`）。
   - **归入通用角色包（`trial`）**：可跨机复用的工作流步骤、降级条件、只读优先门禁与结构化产出模板。
3. **落盘最小 `trial` 角色包**：在授权目标目录写入 `profile.json`、`ROLE.md`、`QA.md`、`checklist.json` 与 `skills/<targetRoleId>/SKILL.md`。
4. **编写黄金复现基线**：输出 `golden-baseline.md`，列出原标杆成本基线、6 条以内可核验命中项与 1 个环境降级变体场景，供后续干净上下文 Reproduce-Verify 使用。
5. **逐项自检**：核对 `checklist.json` 全部 5 项，确认无硬编码本机路径、无凭据泄露、frontmatter 合规且未触碰 `formal`/`evals/`。
