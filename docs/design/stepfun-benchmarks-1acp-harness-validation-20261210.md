# StepFun 训练 / 评测基准对 1acp harness 建设的验证映射

> 调研记录（2026-12-10）。外部事实全部来自一手公开材料：Hugging Face 模型卡、arXiv 论文页、GitHub 仓库 README 与文件树；本地事实来自本仓当日 `HEAD`。
> 目的：把外部基准的**评测方法学**移植到 1acp 的 harness 验证层（PR/CR 黄金考卷、ACP adapter 一致性套件、A2A/工作台场景），而不是去追模型分数。
> 本文只做"外部证据 → 本仓缺口 → 建议动作"的映射，不改任何实现。

---

## 0. 结论摘要

StepFun 对 1acp 最有价值的不是任何一个分数，而是他们把**训练期 benchmark**和**推理期 harness**拆开做的四件事，每一件都精确命中 1acp 当前的一个已知缺口：

| StepFun 做法 | 一手出处 | 命中的 1acp 缺口 |
| --- | --- | --- |
| **同一 harness 下复现竞品分数**（表里 `*` 标记："原分数不可得或低于我方复现，按与我方相同测试条件评测"） | Step 3.5 Flash 模型卡 | 改 CR 路由 / 改评审提示词时，不同批次结果不可比 |
| **静态快环 + 端到端生态效度双模式基准**（AndroidDaily：3146 条静态动作 + 235 个端到端任务） | Step-GUI 报告 2512.15431 / gelab-zero README | L3 只有 git 提交对静态考卷，没有"真实 PR → 真实 CR → 人签字"闭环 |
| **轨迹级奖励校准**（Calibrated Step Reward System：把模型生成轨迹转成可靠训练信号，>90% 标注准确率、成本降 10–100 倍） | Step-GUI 报告 2512.15431 | L3 人工校准只覆盖 10/23 样本，且只锚定整体 verdict，22 条必检缺陷的判定无人工锚点 |
| **外部 harness 当裁判**（"只有 Lean comparator 接受，才算这一步做完"） | stepfun-ai/mobius-disjointness README | 已有 `evalDigest` 等指纹成分，但缺汇总字段与跨指纹混算禁令 |

一句话：**1acp 的 harness 建设目前是"有考卷、有人工校准锚点、但缺 e2e 闭环与缺陷级校准"**。StepFun 提供了这四块的成熟形态与量级参照。

**修正一条容易误判的点**：本仓的"训练 harness"闭环**并不缺零件** —— `scorecard.ts` 已在算 **τ-bench pass^k**，`calibrate.ts` 已有冻结 holdout 与 `promotionReady`，`pairwise.ts` 已是位置交换双 judge 的 A/B 成对回归，`evolution-guard.ts` 已有灰度状态机，`role-distiller` + `exemplar_capture` 已是"只读样板 → trial 角色包 → golden-baseline"的蒸馏闭环。缺的是**任务池、可验证 outcome、同条件对照口径**这三样"输入"，不是执行机构。详见 §4。

---

## 1. StepFun 侧资产全景

按对 1acp 的可迁移度排序，不是按发布时间。

### 1.1 GELab-Zero + Step-GUI + GELab-Engine（最像 1acp harness 的一组）

- **仓库**：[stepfun-ai/gelab-zero](https://github.com/stepfun-ai/gelab-zero)（首个模型与基础设施全开源的 GUI Agent）
- **论文**：Step-GUI Technical Report（[arXiv:2512.15431](https://arxiv.org/abs/2512.15431)）、GUI Exploration Lab / GELab-Engine（[arXiv:2512.02423](https://arxiv.org/abs/2512.02423)，NeurIPS 2025）
- **基础设施能力**（README 原文要点）：
  - 处理 ADB 多设备连接、依赖安装、权限配置、推理服务部署、**任务录制与回放**
  - 一键启动；任务可分发到多台手机，同时**记录交互轨迹**用于可观测与可复现
  - **三种 Agent 模式**：ReAct 循环、多智能体协作、定时任务
  - **MCP Server**（2025-12-12）支持多设备管理与任务分发
  - 轨迹落盘 `running_log/server_log/os-copilot-local-eval-logs/`，每次任务有唯一 session ID，Streamlit 可视化，截图上标注 click / slide 的落点
  - 状态压缩在 agent 侧显式可配：`enable_state_compression` / `state_compression_interval` / `state_compression_recent_window` / `state_compression_max_field_items`
- **AndroidDaily 自建基准**：静态 3146 条动作（CLICK 1354 / AWAKE 528 / COMPLETE 410 / TYPE 371 / INFO 305 / SLIDE 93 / WAIT 85）+ 端到端 235 个任务（出行 78 / 购物 61 / 社交 43 / 内容 37 / 本地服务 16）
- **Step-GUI 报告结论**：Calibrated Step Reward System 做到 **>90% 标注准确率、10–100× 更低成本**；Step-GUI 8B 达 AndroidWorld 80.2%、OSWorld 48.5%、ScreenShot-Pro 62.6%；AndroidDaily 8B 静态 89.91%、端到端 52.50%
- **GUI-MCP**：首个面向 GUI 自动化的 MCP，分层架构 = 低层原子操作 + 高层任务委派给本地专用模型，敏感数据留在设备侧

### 1.2 Step 3.5 Flash（Agent 能力的"口径披露"范本）

[arXiv:2602.10604](https://arxiv.org/abs/2602.10604) · [模型卡](https://huggingface.co/stepfun-ai/Step-3.5-Flash)

关键分数（模型卡表格）：τ²-Bench 88.2 · BrowseComp 51.6（w/ Context Manager 69.0）· BrowseComp-ZH 66.9（w/ CM 73.7）· GAIA(no file) 84.5 · xbench-DeepSearch 83.7(2025.05) / 56.3(2025.10) · ResearchRubrics 65.3 · SWE-bench Verified 74.4 · Terminal-Bench 2.0 51.0 · IMO-AnswerBench 85.4 · LiveCodeBench-V6 86.4

比分数更值得抄的三条**方法学**：

1. **`*` 标记法**：原分数不可得或低于我方复现时，用与我方相同测试条件重跑，并在表内标注 —— 这是"同条件对比"的可审计做法。
2. **Context Manager 显式化**：有效上下文超过阈值时重置上下文并重启 agent loop；并注明 Kimi K2.5 / DeepSeek-V3.2 用的是 "discard-all" 策略 —— 上下文管理策略属于 harness 契约，不是实现细节。
3. **解码成本口径**：估算方法参考 arXiv:2507.19427（Step-3）并做了修正；推理参数分场景给（通用 chat `temperature=0.6`，reasoning/agent `temperature=1.0`，均 `top_p=0.95`）。

### 1.3 Step 3.7 Flash 与 Step 5 Preview（Agent 行为的细分维度）

- **Step 3.7 Flash**（198B MoE / ~11B 激活 / 256k）：ClawEval-1.1 **67.1**（对抗陷阱 + 多轮编排下的策略遵从，领先次席 59.8）· Toolathlon 49.5 · HLE w. Tool 48.1 · SWE-Bench PRO 56.3 · Terminal-Bench 2.1 59.5 · GDPVal-AA 45.8 · SimpleVQA(Search) 79.2 · V*(Python) 95.3。三档 reasoning（low/medium/high）。
- **Step 5 Preview**（600B 总参 / 27B 激活 / 1M 上下文）：评测注记写得很克制 —— 明确推理参数（`temperature=1.0, top_p=0.95, top_k=0`）、reasoning 档位（High）、GDPval-AA v2.1 取自 Artificial Analysis（截至 2026-09-20），并**点名评测 harness**："DeepSWE v1.1 使用 SWE-agent harness"。
- **ClawEval 这一类**是 1acp 最该借的外部靶子：它测的正是"多轮编排下不越权、不踩对抗陷阱、严守系统策略"，与 1acp 的 fail-closed / 授权边界语义同构。

### 1.4 GEBench（多维指标取代单一 pass/fail）

[arXiv:2602.09007](https://arxiv.org/abs/2602.09007) · [仓库](https://github.com/stepfun-ai/GEBench)

- 5 种数据类型：单步 / 多步 / 虚构 App 轨迹 / 真实 App 轨迹 / grounding；按目录命名自动选中文或英文 prompt（中英双份结果分别出表）
- **5 维指标**：goal / logic / consistency / ui / quality，再聚合成 GE Score
- 工程形态很轻：`scripts/generate.py`（产出）+ `scripts/evaluate.py`（评分），都支持 `--workers` 并行；数据集发在 HF

### 1.5 PaCoRe（并行协调推理）

[arXiv:2601.05593](https://arxiv.org/abs/2601.05593) · [仓库](https://github.com/stepfun-ai/PaCoRe)

多轮 message-passing：每轮发起大量并行推理轨迹 → 压缩成**有上下文上限的 message** → 汇总成 message 指导下一轮 → 最终作答；用大规模 outcome-based RL 端到端训练，扩展到百万 token 级有效 TTC 而不超上下文；开源 checkpoint、训练数据与完整推理流水线。

### 1.6 Step-DeepResearch（Agent 目标重定义 + 轨迹落盘格式）

[arXiv:2512.20491](https://arxiv.org/abs/2512.20491) · [仓库](https://github.com/stepfun-ai/StepDeepResearch)

- 训练目标从"预测下一个 token"改成"**决定下一个原子动作**"；路径为 Agentic Mid-Training → SFT → RL
- 原子能力拆解：规划、信息获取、反思与交叉验证、专业报告生成
- 工具集：`batch_web_surfer` / `file` / `todo` / `shell`
- 离线 runner **每任务产出一份 JSON trace**：final answer + 完整 message/tool events + metadata + status；并暴露 `--context-upper-limit` / `--context-lower-limit`
- 对标：ResearchRubrics 61.4（32B）、ADR-Bench Elo

### 1.7 mobius-disjointness（外部 harness 裁决）

[仓库](https://github.com/stepfun-ai/mobius-disjointness)

Lean 4 形式化，证明由"内部版 Step 5"写；会话跑在 pi 里。流程：先出 `OUTLINE.md` 由人过一遍 → 拆成子证明、**每个子证明单独开会话** → **外部 harness 监督每个会话：在模型过早停止时要求继续；只有 Lean comparator 接受才计为完成** → 汇总后用 comparator 复验全程（`lake comparator --paranoid`，并用 leanchecker-paranoid / lean4lean / nanoda / con-leche / con-ron 做外部检查），只允许 `propext` / `Classical.choice` / `Quot.sound` 三条公理。

这是"**harness 不是包装，而是唯一可信的完成判据**"的最干净样本。

---

## 2. 1acp harness 现状盘点（当日 HEAD 实测）

本仓 harness 相关验证面有三块，成熟度差别很大：

### 面 A：PR / CR 黄金考卷（`.1agents/roles/pr-delivery/evals/`）

| 项 | 实测值 |
| --- | --- |
| 考卷规模 | `manifest.json` **23** 个样本（`schemaVersion=1`，`roleId=pr-delivery`，带 `snapshotDigest` 冻结摘要，不匹配即 fail-closed） |
| 正负比 | **13 负 / 10 正 = 0.57**（lint 要求负样本占比 `0.45..0.75`、样本量 `>=20`，均满足） |
| 覆盖 PR | 11, 12, 13, 14, 15, 18, 19, 20, 22, 23 |
| 必检缺陷 | **22** 条 `requiredDefects`；单缺陷 case 5 个、双缺陷 7 个、三缺陷 1 个（`pr13-neg-schema-symlink-ignore`） |
| 判定口径 | 负样本过 = 结论 `CHANGES_REQUESTED` 且每条 `requiredDefects` 被**未核销过**的 MUST 命中；正样本过 = `PASS` 且 MUST 为空（`SHOULD` 不计误报） |
| 指标 | `negativeRecall` / `defectRecall` / `falsePositiveRate` / `missingCases`；`promotionReady` 要求负样本召回 1.0 且正样本误报 0.0 |
| 人工校准 | `human-calibration.json` **10** 条样本，`minKappa=0.8`，打分函数 `scoreCrJudgeAgreement` |
| 执行入口 | `checks/l1-gate.mjs`（L1 机检，38 KB）+ `checks/run-l3-eval.mjs`（薄封装，转发 `acp-service rsi eval-cr`，打分在 `packages/service/src/rsi/pr-cr-eval.ts`） |
| 防篡改 | `evals/` 属受保护考卷资产，新增样本或改 `snapshotDigest` 须人审合入；`evalDigest` = manifest + QA.md + checklist.json + routing.json 的路径序 SHA-256 |
| **已有测量仪器（RSI 子系统）** | `scorecard.ts`：从 `ledger.jsonl` 只读算 **τ-bench pass^k**（`C(passed,k)/C(runs,k)`，任务级先按 caseId 算再平均）、首次过率、退修轮次、耗时、成本；分组键 = `roleVersion + dirty + route`。`calibrate.ts`：冻结 holdout（默认 0.2）防过拟合 + `checksDigest`/`roleDigest` + `promotionReady`（正样本零误报 + 双向负样本召回 + provenance + holdout 通过）。`pairwise.ts`：trial→formal 的 A/B **位置交换双 judge** 成对回归（策略地板 win rate 0.6 不可被 rubric 降级、每 case ≥2 个非弃权 judge、跨 judge 分歧判 tie、tie 计入分母）。`evolution-guard.ts`：`monitor/optimize/gray/sleeping` 灰度状态机。`rubric.ts` 867 行 + `role-distiller` 角色（`exemplar_capture` 只读样板 → trial 角色包 → `golden-baseline.md`） |

**实测出来的三个缺口**：

1. **校准只锚定 verdict，不锚定缺陷级判定。** 10 条校准样本只记 `humanVerdict`（PASS / CHANGES_REQUESTED）；22 条 `requiredDefects` 是否被正确命中，`defectRecall` 这一维没有任何人工真值。后果：`negativeRecall=1` 只能说明"结论对"，不能说明"该报的 22 条缺陷一条不落"。
2. **校准集难度分布偏轻。** 未进校准集的多缺陷样本包括 `pr13-neg-schema-symlink-ignore`（**3 缺陷**）、`pr14-neg-forged-git-and-config`（2）、`pr15-neg-empty-must-and-sweep`（2）、`pr19-neg-conflict-error-and-nel`（2）、`pr12-neg-worktree-abs-path`（1）；进校准的多缺陷样本只有 4 个（pr12-neg / pr18-neg / pr19-neg / pr22-neg）。**三缺陷样本零覆盖**。
3. **没有 e2e 层。** 考卷是"提交对 + 文本模式匹配"的静态比对，缺"真实 PR → 真实 CR → 人签字 → 回流考卷"的闭环；`promotionReady` 也只由静态考卷决定。

### 面 B：ACP adapter 一致性套件（`packages/runtime/conformance/`）

| 项 | 实测值 |
| --- | --- |
| 契约 | `spec/v1.md`（v1 规范）+ `cases/*.json` **21** 个数据驱动 case + `profiles/acp-core-v1.json`（**14** 条必需）+ `profiles/acpx-mock-v1.json`（**21** 条必需） |
| 步骤词汇 | `new_session` / `prompt` / `prompt_background` / `await_background` / `cancel` / `sleep`；`permission_mode` 支持 `approve-all` / `deny-all` |
| 断言词汇 | `initialize_protocol_version_number` / `saved_non_empty_string` / `saved_error_present` / `saved_stop_reason_in` / `updates_count_at_least` / `updates_all_session` / `updates_text_includes` / `updates_session_update_includes` / `filesystem_operation` |
| 严谨性 | 启动前校验 profile 与 cases 目录**全部** JSON；未知字段/动作/断言、重复 case id 均为启动错误；每 case 独立回收 adapter + 子进程 + 传输（8 秒预算，stdin EOF → TERM → KILL）；回收不可验证则该 case 失败且**不再启动后续 case**；SIGINT/TERM/HUP 写部分报告后退出 |
| 夜间流水线 | `Conformance (Mock Full)` 恒跑；`Conformance (Real Adapter Smoke)` 由仓库变量 `ACPX_CONFORMANCE_REAL=1` 开关，当前**只做握手冒烟**；手动触发可强制真实 adapter 与 `strict_real_adapters` |
| 产物 | `--format json` + `--report <file>`，可对接上游 `acpx` 的 replay-viewer |

### 面 C：A2A / 工作台（`packages/service`）

有账本、票单、委派镜像、工作台与 telemetry（`/workbench/telemetry/{trace,timeline,handoff,distill}`），但**没有自动化评测层**：目前只有流程级验证与人工验收。边界约束见 [superagent-1acp-boundary.md](../superagent-1acp-boundary.md)（三通道不合并、通知链路 ≠ 状态链路、验收必须绑定 revision + digest）。

---

## 3. 可迁移方法学 → 1acp 建议动作

### M1 同条件复现（Step 3.5 Flash 的 `*` 标记）

**做法**：任何跨模型/跨路由/跨提示词的对比，必须在同一考卷、同一 judge、同一采样参数下重跑；原分数不可得时重跑并标注来源。
**1acp 现状（修正）**：harness 指纹的**三个组件其实已经齐全** —— `scorecard.ts` 的分组键已是 `roleVersion + dirty + route`（正好对应"角色版本 / 门禁脏 / 路由"三个旋钮），`calibrate.ts` 已产出 `checksDigest` 与 `roleDigest`，`pr-cr-eval.ts` 已产出 `evalDigest`（考卷+清单+路由的路径序 SHA-256）。缺的不是组件，而是：**① 没有汇总成单一 `harnessFingerprint` 字段；② 报告里没有显式带出，因此无法在跨批次比较时拒绝混算**。
**建议**：把上述组件汇总为 `harnessFingerprint` 写入 `eval-cr` 与 scorecard 报告；不同指纹的分数禁止直接相减、禁止跨报告比较，并在 `evals/README.md` 口径里写死这条禁令。落点：`packages/service/src/rsi/pr-cr-eval.ts` 与 `packages/service/src/rsi/scorecard.ts`。

### M2 双模式基准：静态快环 + 端到端生态效度（AndroidDaily）

**做法**：静态层（快、便宜、可大规模回归）+ 端到端层（真实环境、生态效度最高）。
**1acp 现状**：面 A 只有静态层；面 B 的真实 adapter 只有握手冒烟；面 C 无 e2e。
**建议**：
- 面 B 扩真实 adapter 冒烟为**用例子集**（至少覆盖 `initialize` / `session.new` / `prompt` 单轮 / `cancel` / `permission-denied` 五类），不再只测握手；沿用现有 `ACPX_CONFORMANCE_REAL=1` 开关与 `strict_real_adapters`。
- 面 A 增设 **L4 e2e 层**：真实 PR → 真实异模型 CR → 人签字 → 结论回流考卷；只做小规模（每类 PR 1 条）抽样，跑在夜间流水线。

### M3 轨迹级奖励校准（Calibrated Step Reward System）

**做法**：模型产轨迹 → 校准层转成可靠信号 → >90% 标注准确率、成本降 10–100×。
**1acp 现状**：`human-calibration.json` 10 条、`minKappa=0.8`，只对整体 verdict 做一致性；缺陷级判定无人工真值；三缺陷样本零校准覆盖。
**建议**（按成本从低到高）：
1. **扩校准维度**：`human-calibration.json` 增加"缺陷级"字段（每条 `requiredDefects` 的人工确认命中与否），把 kappa 拆成 `verdictKappa` 与 `defectKappa`，分别设阈值。成本：人工复核 22 条缺陷命中，量级可控。
2. **难度对齐**：校准集按缺陷数分层抽样，保证每个缺陷数层（0/1/2/3）至少 N 条；`pr13-neg-schema-symlink-ignore`（3 缺陷）必须进校准集。
3. **模型标注 + 人工抽检**（StepFun 的降本路径）：用当前最优评审模型对未进校卷的样本预标，人工只抽检一定比例，产出"标注准确率"指标而不是只产出分数。注意考卷受保护属性：预标注结果落 `.1agents/runtime/`，**不回写** `evals/`。
4. **校准曲线而非单点**：随着判据演进持续记 `kappa` 时序，晋升门槛不只看当前单点。

### M4 多维指标取代单一 pass/fail（GEBench 5 维）

**做法**：goal / logic / consistency / ui / quality 各自成维，再聚合。
**1acp 现状**：`falsePositiveRate` 只有一维，且 `SHOULD` 明确不计误报 —— 粗粒度且偏保守。
**建议**：把误报拆维：`must-false-positive`（现有口径）/ `should-overreach`（SHOULD 被当 MUST 提，或 SHOULD 提得过多）/ `scope-mislabel`（文件定位错）/ `verdict-flip`（结论错但缺陷方向对）。先只**度量**不改门槛，避免一改就把 `promotionReady` 打成不可能。

### M5 外部 harness 当裁判（mobius-disjointness）

**做法**：完成判据由独立比较器给出，不由生成者自评。
**1acp 现状**：已有三个同构件 —— 考卷 `snapshotDigest` 不匹配即 fail-closed、验收必须绑定 `revision + digest`、账本证据与结论分离。
**建议**：L3 晋升同样绑定"考卷 + 判据 + judge"三重指纹（与 M1 合并实现）；在 `evals/README.md` 口径里补一句"分数与晋升只能读同一指纹下的产物"。

### M6 轨迹即证据：录制 / 回放 / 唯一会话 ID（GELab-Zero）

**做法**：每次执行落盘唯一 session ID 的完整轨迹，可回放、可视化、可复现。
**1acp 现状**：面 B 有 `--report` JSON 产物 + 上游 replay-viewer；面 A 有 telemetry 的 `timeline` / `trace` / `handoff`。
**建议**：把 CR 评审轨迹（评审报告 + 引用的 diff 片段 + 命中的缺陷 id）按 `evalDigest` 归档，形成"某次分数是怎么来的"的回放链。落点：`packages/service/src/rsi/pr-cr-eval.ts` + `.1agents/state/a2a-gateway/` 现有账本。

### M7 上下文管理策略显式化（BrowseComp w/ Context Manager）

**做法**：把"上下文超阈值怎么办"写成 harness 契约（重置并重启 loop vs discard-all），并在结果里声明用了哪种。
**1acp 现状**：会话/compaction 策略散落在实现里，没有对外声明的契约位。
**建议**：在 `spec/v1.md`（ACP 侧）与 `evals/README.md`（CR 侧）各留一个"上下文策略"声明位；评估报告记录实际生效策略，否则长会话样本不可比。

### M8 分层接口 + 敏感数据留在设备侧（GUI-MCP）

**做法**：低层原子操作 + 高层委派给本地专用模型，敏感数据不出设备。
**1acp 现状**：`dsh-path-fence` 已在做路径围栏（只读沙箱隔离 TMPDIR、阻断 `.git` 读写泄漏），面 C 的三通道设计也是同构思路。
**建议**：不新增机制，只补**声明**：在 A2A 边界文档里显式写出"哪类数据不得跨通道/跨宿主"，让边界可被审计。

### M9 目标重定义：从"预测下一个 token"到"决定下一个原子动作"（Step-DeepResearch）

**做法**：把 harness 目标写成动作决策质量，而不是文本质量。
**1acp 现状**：L3 已在按"该报的缺陷有没有报"判，而不是按文本相似度判 —— 方向已对。
**建议**：保持不变；仅在 `evals/README.md` 补一句口径说明，避免后续有人把 L3 退化成文本相似度评测。

---

## 4. 三问直答：怎么训练 / 怎么测试 / 怎么评估

### 4.1 先定位："训练"的对象是离散策略，不是权重

1acp harness 里可被"训练"的部件全是**离散策略**：角色提示词（`ROLE.md` / `skills/*/SKILL.md`）、路由（`routing.json`）、门禁规则（`checklist.json` / `checks/l1-gate.mjs`）、编排拓扑（`.1agents/workflows/*.json`）、工具集装配。这些东西没有梯度，只能用**离线评测 → 案例沉淀 → 蒸馏 → 灰度 → 回写**来优化 —— 而这套零件本仓**已经全有**（`exemplar_capture` 只读样板 → `role-distiller` 产 trial 角色包与 `golden-baseline.md` → `pairwise`/`calibrate` 判定 → `evolution-guard` 灰度 → 回写正式版）。

因此对"能不能用 StepFun 的 benchmark 去训练"的准确回答是：

| 问法 | 回答 | 理由 |
| --- | --- | --- |
| 用公开 benchmark 训练我们的 harness | ❌ 不行 | 考卷不是教材。训练即污染 + 过拟合；公开题集会进模型训练数据，测出来的是记忆不是能力 |
| 用 StepFun 的**方法论**训练我们的 harness | ✅ 可以 | 他们真正可迁移的资产是"轨迹 → 可靠奖励 → 回写"这条数据管线，不是任何一道题 |
| 用公开 benchmark **评测**我们的 harness | ✅ 可以 | 外部靶子，测绝对水位。StepFun 自己的每一个分数也都是 harness 产物，不是裸模型能力 |

### 4.2 关键量化机会：同一模型换 harness，分数差就是你们的收益

StepFun 一手材料里的硬证据：

| 现象 | 数字 | 说明 |
| --- | --- | --- |
| BrowseComp 加 Context Manager | **51.6 → 69.0（+17.4）** | 同一模型、同一题，只改 harness 策略（有效上下文超阈值则重置上下文并重启 agent loop）；并注明 Kimi K2.5 / DeepSeek-V3.2 用的是 "discard-all" 策略 |
| Terminal-Bench 2.0 → 2.1 | 51.0 → 59.5 | Step-3.5 → Step-3.7，模型与 harness 同时变 |
| DeepSWE v1.1 | Step 5 明确注明"使用 **SWE-agent harness**" | harness 是分数声明的一部分，不是脚注 |
| `*` 标记 | 竞品原分数不可得或更低时，在**自己 harness 下重跑** | 同条件复现的可审计做法 |

⇒ **harness 优化有没有效，必须用"固定模型 + 固定任务 + 只变 harness 配置"的 Δ 来度量。** 模型固定不是可选项：Step-3.5-Flash / Step-3.7-Flash 权重公开且 Apache-2.0，完全可以钉死模型只动 harness。这把"harness 变好"从一句口号变成一个可对外讲的数字。

### 4.3 路径 A（今天就能做，零外部依赖）：把 L3 考卷变成 harness A/B 台架

**变量旋钮**（一次只动一个，其余冻结）：

| 旋钮 | 落点 | StepFun 对应先例 |
| --- | --- | --- |
| 评审模型 / 路由 | `.1agents/roles/pr-delivery/routing.json`（`worker.primary` / `fallbacks`） | 同一模型不同路由的稳定性对比 |
| 评审提示词 | `ROLE.md` / `skills/*/SKILL.md` / `QA.md` | 提示词版本即实验变量 |
| 门禁严格度 | `checklist.json` / `checks/l1-gate.mjs` | `promotionReady` 阈值调整 |
| 上下文策略 | 新增（重置并重启 loop vs discard-all） | **BrowseComp Context Manager（+17.4）** |
| 退修轮次上限 / 采样参数 | 任务契约 | 采样参数分场景（`temperature` 0.6 / 1.0） |

**冻结不变量**：考卷 23 条 + `snapshotDigest`、judge 口径、`evalDigest`、任务顺序。

**指标**（本仓已有实现，无需新写）：`negativeRecall` / `defectRecall` / `falsePositiveRate`（`pr-cr-eval.ts`）+ **τ-bench pass^k**（`scorecard.ts` 的 `passPowK`）+ `promotionReady`（`calibrate.ts`）+ 成对胜率（`pairwise.ts`，策略地板 0.6 不可降级）。

**产出**：一张 **"harness 配置 → L3 分数"** 对照表 —— 这就是 StepFun `*` 标记法的内部版本，也是后面所有实验的测量仪器。

**边界**：`evals/` 是受保护考卷资产，改样本或改 `snapshotDigest` 须人审合入；实验只允许动 harness 配置，不动考卷。

### 4.4 路径 B（1–2 周）：外部靶子接进来，测推理期逻辑的绝对水位

- **被测智能体固定为开源权重**（Step-3.7-Flash / Step-3.5-Flash，Apache-2.0），1acp harness 充当 agent loop —— 模型是常量，只有 harness 是变量。
- **靶子优先级**：ClawEval-1.1（策略遵从 / 对抗陷阱，与本仓 fail-closed 语义同构）→ τ²-Bench（多轮 + 工具 + 领域策略）→ Terminal-Bench 2.x（CLI）。
- **报告口径**：必须写明 harness 版本 + 模型版本 + 采样参数 + 题集版本；**不得引用别家跑过的分数当作自己的基线**，要对比就自己同条件重跑（StepFun 的 `*` 做法）。
- **最有说服力的对比**：1acp harness vs 参考 harness（SWE-agent / 官方 loop）在同一题集上的 Δ —— 这个 Δ 才是本仓的贡献，不是绝对分。

### 4.5 路径 C（长期，唯一能规模化"训练"的路径）：自建 A2A 编排任务池

StepFun 造 AndroidDaily 的原始逻辑是："主流 benchmark 集中在生产力应用（邮件），而用户日常高频是生活服务（外卖、打车、社交、支付），所以自建贴近真实场景的基准。"（静态 3146 条动作 + 端到端 235 个任务，覆盖六个生活维度。）

1acp 的等价判断：**主流 agent benchmark 集中在代码交付与单轮工具调用，而你们的日常是多智能体编排 + 工作台 + 票单 + 验收 + 会话接力** —— 外面没有现成题库，必须自建。

每条任务必须带**自动可判定的 outcome**（不能是 LLM 打分），这才是 Step-GUI "Calibrated Step Reward System" 意义上的可验证信号：

| outcome 候选 | 判定来源 |
| --- | --- |
| 终态通知已投递，且账本里有 revision + digest 绑定 | A2A 账本 + `execution_review` 回执 |
| 失败分类正确（配额/限流不得被当业务失败） | `stopReason` 归类 |
| 未授权操作被 fail-closed 拒绝 | manifest 缺方法即拒 |
| 退修单按票单口径开/关，且意见逐条可标记 | `ticket_*` 状态机 |
| 异模型 CR 的只读边界未被突破 | `readOnly` + 路径围栏 |
| 上下文超阈值后的既定策略被遵守 | 上下文策略声明位（M7） |

这些 outcome 同时是：评测判据、RLVR 的 reward、以及蒸馏时的 `golden-baseline` 命中项。

### 4.6 评估三铁律（逐条对应本仓现有件）

1. **同条件复现**：harness 指纹不同则分数不可比。指纹组件本仓已齐（`roleVersion` / `route` / `checksDigest` / `roleDigest` / `evalDigest`），只差汇总字段与混算禁令（M1）。
2. **完成判据来自独立比较器，不是生成者自评**：StepFun 的 Lean comparator 只接受即算完成。本仓的同构件是 L1 gate 退出码 + `snapshotDigest` 不匹配即拒 + 验收绑定 revision/digest。**再往前一步：e2e 判定器必须独立于被测 agent。**
3. **人类校准 + kappa**：本仓已有 `minKappa 0.8`，但只锚定 verdict；需扩到缺陷级并按缺陷数分层（三缺陷样本 `pr13-neg` 目前零覆盖）。

---

## 5. 外部基准作为靶子（按接入成本排序）

这些不是"要追的分数"，而是**可复用的外部题目**：跑在同一 harness 下，结果才可与 StepFun 的自报数对照。

| 基准 | 测什么 | 对 1acp 的映射 | 接入成本 | 先例 |
| --- | --- | --- | --- | --- |
| **ClawEval-1.1** | 多轮编排下的对抗陷阱与策略遵从 | fail-closed / 授权边界 / 票据语义 | 中（需公开题集） | Step 3.7 Flash 67.1（次席 59.8） |
| **τ²-Bench** | 多轮工具调用 + 领域策略遵从 | 面 A 的"CR 过程是否越权"、面 B 的 permission 语义 | 中 | Step 3.5 Flash 88.2 |
| **Terminal-Bench 2.0 / 2.1** | CLI / 终端任务 | 面 A 的 L1 机检、acpx CLI 真实任务 | 低–中 | 51.0 / 59.5 |
| **SWE-bench Verified / PRO / DeepSWE** | 仓库级修复 | 面 B 驱真实 agent（codex / claude）跑真实修复 | 中–高 | 74.4 / 56.3；Step 5 明确注明用 **SWE-agent harness** |
| **GDPval-AA** | 专业交付 + rubric 判分 | 票单验收的 rubric 化 | 高 | 45.8 / v2.1 取自 Artificial Analysis |
| **Toolathlon / HLE w. Tool** | 工具调用可靠性 | A2A 通道调用正确性 | 中 | 49.5 / 48.1 |
| **GAIA / BrowseComp / xbench-DeepSearch** | 深度研究 harness | 面 C 的研究型工作流 | 中 | 84.5 / 69.0(w/CM) / 83.7 |
| **ResearchRubrics** | 报告质量 rubric | 票单验收 rubric | 高 | 61.4（32B）/ 65.3（Step 3.5 Flash） |
| **AndroidWorld / OSWorld / AndroidDaily** | GUI / 移动端 agent | 本仓暂无 GUI 面，暂不排期 | 高 | 80.2 / 48.5 / 静态 89.91 + e2e 52.50 |
| **GEBench** | 多维指标范式 | 面 A 误报分维（M4） | 低（只借范式） | 5 维 + GE Score |

**前置条件（不可省）**：任何外部靶子都必须满足 M1 —— 同一 harness、同一参数、同一判据下跑，且在结果里写明 harness 指纹。否则分数只是别人的数字。

---

## 6. 落地清单

| 优先级 | 动作 | 落点 |
| --- | --- | --- |
| **P0** | **路径 A 起步**：把 scorecard 已有的 `roleVersion × route` 分组扩成一张「harness 配置 → L3 分数」对照表，一次只动一个旋钮（先动路由，再动提示词，最后动门禁） | `packages/service/src/rsi/scorecard.ts` + `pr-cr-eval.ts` |
| **P0** | 汇总 `harnessFingerprint`（成分已齐：`roleVersion` / `route` / `checksDigest` / `roleDigest` / `evalDigest`），报告显式带出，**不同指纹禁止相减与跨报告比较** | `packages/service/src/rsi/pr-cr-eval.ts`、`scorecard.ts`；口径写入 `evals/README.md` |
| **P0** | 把**上下文策略**升为受控旋钮（重置并重启 loop vs discard-all），并在报告里记录实际生效策略 | 任务契约 + `evals/README.md` |
| **P0** | 人工校准扩到缺陷级：`verdictKappa` / `defectKappa` 分开；按缺陷数分层补齐校准样本（优先三缺陷 `pr13-neg-schema-symlink-ignore`） | `.1agents/roles/pr-delivery/evals/human-calibration.json`（受保护资产，须人审合入） |
| **P1** | **路径 B**：钉死开源权重（Step-3.7-Flash / Step-3.5-Flash，Apache-2.0）跑 1 个外部靶子（优先 ClawEval-1.1 或 τ²-Bench），与参考 harness 做同题 Δ | `packages/runtime` + 独立实验脚本 |
| **P1** | 真实 adapter 冒烟从"仅握手"扩到 5 类用例子集；沿用 `ACPX_CONFORMANCE_REAL=1` 与 `strict_real_adapters` | `packages/runtime/conformance/` + `.github/workflows/conformance-nightly.yml` |
| **P1** | 补 L4 e2e 层（真实 PR → 真实 CR → 人签字 → 回流），小规模抽样，夜间跑；**e2e 判定器必须独立于被测 agent** | `.1agents/roles/pr-delivery/` |
| **P1** | 校准结果落 `.1agents/runtime/rsi/<roleId>/`，**不回写** `evals/`；在 `evals/README.md` 写明该边界 | `.1agents/roles/pr-delivery/evals/README.md` |
| **P2** | **路径 C**：自建 A2A 编排任务池，每个任务绑定自动可判定 outcome（§4.5 的六类），作为评测判据与蒸馏 golden-baseline 命中项 | 新增（受保护资产之外的实验区） |
| **P2** | 误报分维度量（先只记数不改门槛）：`must-false-positive` / `should-overreach` / `scope-mislabel` / `verdict-flip` | `packages/service/src/rsi/pr-cr-eval.ts` |
| **P2** | CR 评审轨迹按 `evalDigest` 归档，可回放 | `packages/service` + `.1agents/state/a2a-gateway/` |

---

## 7. 风险与红线

- **不追分**：1acp 是 harness，不是模型。为榜单分数调整判据会直接损害考卷有效性；外部靶子的目的是"同条件对照"，不是"我们更强"。
- **考卷受保护**：`evals/` 新增样本或改 `snapshotDigest` 须人审合入，总管与执行者不得静默篡改。任何"为了让分数好看"的样本增删都属越权。
- **公开基准会污染**：外部题集会进入训练数据。自建内部对照集（1acp 自己的历史 PR 提交对）与公开靶子配对使用，公开靶子只做"漂移报警器"。
- **成本分层**：真实 adapter 矩阵很贵。沿用面 B 现有的"mock 恒跑 + 真实按开关 + 手动可强制"三级开关，不新增常驻昂贵任务。
- **口径不可混算**：不同 `harnessFingerprint` 下的 `negativeRecall` / `defectRecall` / `falsePositiveRate` 不可相减、不可跨报告比较。

---

## 9. 行业标准模式与语言对齐（先确认，不改造）

> 2026-12-10 补充。目的改成：先把输入、输出、结构和话术对齐到当前行业事实标准，再谈「同一模型、不同 harness」能不能提高任务完成率。本节只确认标准模式和词表对照。§6 的落地清单是后续改造候选，本次不启动。

行业现在能互相比分的那套，不是某一家的产品形态，而是 SWE-bench / mini-swe-agent、τ-bench、以及 StepFun 对外报分时共同遵守的五件套。五件必须分开，不能焊成一个对象。

| 角色 | 行业叫法 | 它是什么 | 它不是什么 |
| --- | --- | --- | --- |
| 模型 | model | 被调用的语言模型，带采样参数 | agent，也不是 harness |
| 控制环 | harness / scaffold / agent | 把观察装成消息、调模型、解析动作、交给环境、再把结果接回去的循环 | 模型本身，也不是工作流产品 |
| 环境 | environment | 可重置的世界：仓库、shell、工具、数据库、设备。动作改变它，结束态可哈希 | 一次会话，或一个工作目录 |
| 题目 | task / instance | 冻结的一道题：指令 + 初始状态 + 评分依据 | job、ticket、case |
| 评分器 | evaluator / reward | 独立于 agent，只看结果 | 评审结论，也不是风格 judge |

一次 **trial**（一道题跑一遍）的标准回路：

```text
Benchmark（有 pin）
  └── Task
        instruction
        Environment.reset()     tools + policy + 初始状态
        reward_basis            哪些结果分量相乘成最终 reward

Harness(model, environment).run(task)
  └── 每步：observation → messages → model → action → environment
        历史是线性的：trajectory 就是发给模型的 messages
Evaluator(结束态, trajectory) → reward          0 或 1，各分量相乘
基础设施故障 → error_trial                     移出分母，不算 agent 失败
```

输入输出也有固定形状，不随各家习惯变：

| 对象 | 标准形状 | 行业出处 |
| --- | --- | --- |
| 发给模型的历史 | 线性 `messages`：system / user / assistant / tool。trajectory 和这份历史是同一份 | mini-swe-agent：没有 trajectory 和 messages 的区别 |
| 一步动作 | 一次 tool call：`{name, arguments}`，或一条 bash。参数是 JSON Schema | τ-bench 的 `Action`；OpenAI / Anthropic tool calling |
| 一步观察 | 绑在该 call 上的 tool result，追加进历史，不走旁路 | 同上 |
| 一道题 | `id` + 指令 + 工具 + policy + `evaluation_criteria` | τ-bench `tasks.json` |
| 参考路径 | `actions` 只是**一条**能解这题的轨迹，用来在干净环境上重放出目标结束态。默认**不要求** agent 走这条路 | τ-bench evaluation：reward 看 DB 结束态哈希，不看路径 |
| 什么算过 | `reward_basis` 里的分量相乘。默认是结束态（DB）× 该传达的信息（COMMUNICATE） | 同上 |
| 风格/过程 judge | 跑完之后的诊断。**不得改 reward** | τ-bench glossary：Judges never change the task reward |
| 一次可比较的运行 | 必须带 model、采样参数、harness 标识、benchmark pin / binding revision、trial 序号、trajectory、reward | τ-bench：pin 对不上就拒绝开跑；2.0 与 1.x 分数不可比 |
| 对外指标 | `pass@1`：每题 1 次的通过率。`pass^k`：k 次里全部通过的题占比 | τ-bench glossary 的 Trial；本仓 `scorecard.ts` 已按这个公式实现 |

StepFun 对外并没有另造一套分语言。它报的是 SWE-bench Verified、Terminal-Bench、τ²-Bench，并且写明用的是哪一个 harness（例如 DeepSWE v1.1 用 SWE-agent）。自建的 AndroidDaily 也还是同一形状：静态动作准确率，和端到端任务成功率，两套分开。

### 我们现有话术对照

已经对齐、对外说话时直接用行业词即可：

| 我们现在的东西 | 行业词 |
| --- | --- |
| `routing.json` 里的 provider / model | model，是一次 trial 的参数 |
| `snapshotDigest` | benchmark pin |
| `evalDigest` / `roleDigest` / `checksDigest` | binding revision 的组成部分 |
| `scorecard.ts` 的 pass^k | τ-bench pass^k |
| L1 gate 退出码、测试 | 确定性的 environment assertion |
| ACP 的 session / prompt / update | harness **下面**的传输协议，不是 harness 本身 |

按自己习惯长出来、会挡住「同一模型、不同 harness」的几处：

| 我们的词 | 现在实际指 | 行业里对应谁 | 错位 |
| --- | --- | --- | --- |
| job / ticket / assignment / case | 四种「一件工作」 | 评测里只有 **task** | ticket 在本仓是退修单，在 Super Agent 是授权；case 是一条考卷样本。对外不能再混叫 |
| PASS / CHANGES_REQUESTED | 代码评审结论 | **reward** | 评审结论是「审得像不像」；reward 是「环境结束态对不对」。目标是任务完成率时，分数必须是 reward |
| coach / worker / reviewer | 组织角色 | agent 与 evaluator 分开 | reviewer 可以当 judge，但不能兼任改分的 evaluator |
| prompt / turn | 往会话里送一句 | **action + observation** | 别的 harness 交换的是 tool call 和 tool result，不是 session prompt |
| checklist / MUST / SHOULD | 过程是否合规 | **reward_basis** | 清单约束过程；reward_basis 决定哪些结果相乘。行业明确警告：不要把参考动作列表当成必走步骤 |
| notice / ledger | 账本与通知 | trajectory + reward + pin | 对内可留；对外的评测产物是这三样 |

### 对齐之后才谈实验

「同一模型、不同 harness，任务完成率有没有提高」在这套语言里只有一个合法说法：

- 固定：model、采样参数、task 集的 pin、evaluator、environment 定义
- 只变：harness（工具装配、历史怎么裁、上下文策略、循环怎么停）
- 看：reward 的 pass@1 / pass^k 之差
- 不看：评审文本像不像、参考路径像不像、通知有没有发出

改造怎么落进现有 job / ticket / ACP / 账本，另开。本节只确认：标准模式就是上面这五件套和这张词表。

### 维度修正

上面的词表把步级和总结果压在一层，容易读成查漏补缺。实际是两层：

- **轨迹**在会话里面：每一步的消息、动作、观察。本仓的 ACP session / update / journal 已经是这层。它是总结果的证据，不进入总结果本身，也不在这次要对齐的对象里。
- **总结果**是一次会话或一次任务结束时的那一个结论。行业把「跑完没有、结果对不对、是不是基础设施坏了」收成一条试验记录里的 reward，并和 error 分开。本仓现在拆成三问，没有合成一个：`executionStatus`（过程停了）、`resultDigest`（产物冻住了）、`reviewStatus`（人收下了这份摘要）。

因此这一层只分三种，不对词：

- **可对齐**：reward。它是「结束态对不对」的测量。我们现有的验收是人对一份 digest 的决定，不是这个测量。两者可以并存，验收不改写成 reward。
- **真缺**：一个总结果对象，把「过程结束 / 人是否收下 / 结果是否正确 / 基础设施故障」分栏放下。`failed`、`completed`、`accepted`、`stopReason` 现在各说各的。reward 由哪些分量相乘（reward_basis）也还没有。
- **更大**：一次可比较的试验记录。里面有模型、harness、题目 pin、轨迹放在哪、以及上面那个总结果。job 只是这张记录里的工单，不是这张记录本身。

---

## 8. 一手来源

- Step 3.5 Flash 技术报告：[arXiv:2602.10604](https://arxiv.org/abs/2602.10604) ｜ [模型卡](https://huggingface.co/stepfun-ai/Step-3.5-Flash) ｜ [仓库](https://github.com/stepfun-ai/Step-3.5-Flash)
- Step 3.7 Flash：[模型卡](https://huggingface.co/stepfun-ai/Step-3.7-Flash) ｜ [仓库](https://github.com/stepfun-ai/Step-3.7-Flash)
- Step 5 Preview：[模型卡](https://huggingface.co/stepfun-ai/Step-5-Preview) ｜ [仓库](https://github.com/stepfun-ai/Step-5-Preview)
- Step-GUI Technical Report：[arXiv:2512.15431](https://arxiv.org/abs/2512.15431) ｜ GELab-Engine：[arXiv:2512.02423](https://arxiv.org/abs/2512.02423)
- GELab-Zero：[仓库](https://github.com/stepfun-ai/gelab-zero) ｜ AndroidDaily 数据集：[HF](https://huggingface.co/datasets/stepfun-ai/AndroidDaily)
- GEBench：[arXiv:2602.09007](https://arxiv.org/abs/2602.09007) ｜ [仓库](https://github.com/stepfun-ai/GEBench) ｜ [数据集](https://huggingface.co/datasets/stepfun-ai/GEBench)
- PaCoRe：[arXiv:2601.05593](https://arxiv.org/abs/2601.05593) ｜ [仓库](https://github.com/stepfun-ai/PaCoRe)
- Step-DeepResearch：[arXiv:2512.20491](https://arxiv.org/abs/2512.20491) ｜ [仓库](https://github.com/stepfun-ai/StepDeepResearch)
- 外部 harness 裁决范式：[mobius-disjointness](https://github.com/stepfun-ai/mobius-disjointness)
- StepFun 开源模型总览：[huggingface.co/stepfun-ai](https://huggingface.co/stepfun-ai)
- 行业标准模式（§9）：[SWE-agent](https://github.com/SWE-agent/SWE-agent)（[arXiv:2405.15793](https://arxiv.org/abs/2405.15793)）、[mini-swe-agent](https://github.com/SWE-agent/mini-swe-agent)、[τ-bench / τ²-bench](https://github.com/sierra-research/tau2-bench) 的 [glossary](https://github.com/sierra-research/tau2-bench/blob/main/docs/glossary.md) 与 [evaluation](https://github.com/sierra-research/tau2-bench/blob/main/docs/evaluation.md)（[arXiv:2406.12045](https://arxiv.org/abs/2406.12045)、[arXiv:2506.07982](https://arxiv.org/abs/2506.07982)）

### 本仓对应证据

- `.1agents/roles/pr-delivery/evals/{README.md,manifest.json,human-calibration.json}`、`checks/{l1-gate.mjs,run-l3-eval.mjs}`
- `packages/runtime/conformance/{README.md,spec/v1.md,cases/*.json,profiles/*.json,runner/*}`
- `packages/service/src/rsi/pr-cr-eval.ts`、`.1agents/state/a2a-gateway/`
- [superagent-1acp-boundary.md](../superagent-1acp-boundary.md)
