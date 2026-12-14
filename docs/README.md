# agent-workflow 文档导航（`docs/`）

本目录按**生命周期与用途**组织，避免历史记录与活跃设计/指南混杂。

## 目录结构与归档规则

```text
docs/
├── README.md                          # 本索引与分类规范
├── activepieces-automation.md         # 常青使用指南（外部/已发布链接锚点，保持根路径）
├── local-reproducible-deployment.md   # 常青部署指南（可复现离线打包与回滚）
├── session-delivery.md                # 常青配置指南（宿主会话投递与恢复）
├── upstream-sync.md                   # 常青维护指南（上游 openclaw/acpx 同步，NOTICE 引用）
├── proposals/                         # 保留提案 / 待触发 RFC（尚未开工的演进方案）
├── design/                            # 架构设计、机制方案与阶段规划
├── solutions/                         # 仓库知识层（可检索经验卡片 + backlog.jsonl）
├── bugs/                              # 缺陷复盘与根因记录
├── marketplaces/                      # 插件市场发布与安装验收证据（外部链接锚点）
└── archive/                           # 历史实施、部署、验收与上游同步归档
    ├── deployments/                   # 单次部署验收记录与脱敏证据
    ├── upstream-sync/                 # 历史单次上游同步记录
    └── validations/                   # 历史功能验收、实测证据与基线归档
```

### 放哪里（速查）

| 文档类型 | 目标位置 | 说明 |
|---|---|---|
| 长期有效的使用/部署/同步指南 | `docs/<slug>.md` | 不带日期，保持稳定链接（避免破坏 `NOTICE`、`site/` 与已发布 npm README） |
| 暂不开工的保留想法 / 待实案触发的 RFC | `docs/proposals/<slug>-YYYYMMDD.md` | 同步通过 `acp-service rsi backlog add --kind proposal` 在 `docs/solutions/backlog.jsonl` 挂索引 |
| 架构设计、协议方案、阶段性规划 | `docs/design/<slug>-YYYYMMDD.md` | 面向设计与评审；落地完成后如需封存，可保留在此作为设计依据 |
| 可复用避坑经验与演化待办 | `docs/solutions/` | 供 `acp-service rsi lookup` 与 `acp-service rsi backlog` 机器检索，见 [solutions/README.md](solutions/README.md) |
| 具体线上/集成缺陷根因复盘 | `docs/bugs/YYYY-MM-DD-<slug>.md` | 复盘单个故障与修复边界 |
| 市场发布与安装验证证据 | `docs/marketplaces/` | 保留外部链接稳定 |
| 一次性部署记录、阶段结项、验收证据、历史基线 | `docs/archive/{deployments,validations,upstream-sync}/` | 只读留档，不再作为当前操作入口 |

---

## 快速索引

### 1. 常青指南（`docs/` 根）
- [product-highlights.md](product-highlights.md) — 产品定位、七大核心特色与对外素材底稿（含已落地与演进边界）
- [session-delivery.md](session-delivery.md) — 宿主会话可靠投递配置与恢复契约
- [activepieces-automation.md](activepieces-automation.md) — Activepieces 定时任务自动化集成
- [local-reproducible-deployment.md](local-reproducible-deployment.md) — 本机可复现离线打包、部署与回滚
- [upstream-sync.md](upstream-sync.md) — 嵌入式 runtime 上游 `openclaw/acpx` 同步步骤

### 2. 保留提案（`docs/proposals/`）
- [exemplar-capture-distill-reproduce-20261129.md](proposals/exemplar-capture-distill-reproduce-20261129.md) — 从偶然惊艳探索/临时任务沉淀稳定可复现资产（Capture → Distill → Reproduce-Verify → Promote，对应台账 `BL-007`）

### 3. 架构设计与规划（`docs/design/`）
- **复合智能体与 RSI 工作台**：
  - [step-by-step-gated-orchestration-20261201.md](design/step-by-step-gated-orchestration-20261201.md)
  - [step-by-step-gated-orchestration-visual.html](design/step-by-step-gated-orchestration-visual.html) — 同会话步进门阀编排交互式单页可视化演示（离线可用）
  - [compound-agent-architecture-synthesis-20261127.md](design/compound-agent-architecture-synthesis-20261127.md)
  - [compound-agent-business-flow-and-gap-map-20261127.md](design/compound-agent-business-flow-and-gap-map-20261127.md)
  - [compound-agent-staged-pr-plan-20261127.md](design/compound-agent-staged-pr-plan-20261127.md)
  - [rsi-checklist-dag-workbench-design-20261125.md](design/rsi-checklist-dag-workbench-design-20261125.md)
- **A2A 账本、工作台与人机协作**：
  - [a2a-job-ledger-plan.md](design/a2a-job-ledger-plan.md)
  - [a2a-workbench-plan-20261117.md](design/a2a-workbench-plan-20261117.md)
  - [agent-workbench-phases-20261027.md](design/agent-workbench-phases-20261027.md)
  - [a2a-gap-closure-plan-20261027.md](design/a2a-gap-closure-plan-20261027.md)
  - [a2a-session-lifecycle-close-resume-20261026.md](design/a2a-session-lifecycle-close-resume-20261026.md)
  - [human-in-the-loop-design-20261022.md](design/human-in-the-loop-design-20261022.md)
  - [grok-mode-and-workbench-requests-20261027.md](design/grok-mode-and-workbench-requests-20261027.md)
- **角色网络、多智能体与容量治理**：
  - [multi-agent-expansion-plan-20261022.md](design/multi-agent-expansion-plan-20261022.md)
  - [project-agent-directory-20261023.md](design/project-agent-directory-20261023.md)
  - [project-role-discovery-20261023.md](design/project-role-discovery-20261023.md)
  - [role-network-skills-20261022.md](design/role-network-skills-20261022.md)
  - [device-capacity-queue-20261023.md](design/device-capacity-queue-20261023.md)
  - [wechat-stock-replenishment-plan-20261022.md](design/wechat-stock-replenishment-plan-20261022.md)
- **harness 验证与评测基线**：
  - [stepfun-benchmarks-1acp-harness-validation-20261210.md](design/stepfun-benchmarks-1acp-harness-validation-20261210.md) — StepFun 训练/评测基准对 1acp harness 建设的验证映射：外部方法学（同条件复现、双模式基准、轨迹级奖励校准、多维指标、外部 harness 裁决）→ 本仓三面验证层的实测缺口与落地清单

### 4. 知识层、缺陷复盘与市场验收
- **知识层与演化台账**：[docs/solutions/README.md](solutions/README.md) · [docs/solutions/backlog.jsonl](solutions/backlog.jsonl)
- **缺陷复盘**：`docs/bugs/`（4 篇）
- **市场发布与验收**：[docs/marketplaces/submissions.md](marketplaces/submissions.md) · [docs/marketplaces/verification-2026-10-09.md](marketplaces/verification-2026-10-09.md)

### 5. 历史归档（`docs/archive/`）
- `docs/archive/deployments/` — 历史单次部署验收记录与脱敏证据（`notice-body`、`ppt-beautifier`、`session-delivery`、`dreammate-chain`、`ppt-design-upgrade`）
- `docs/archive/validations/` — 历史阶段验证、实施记录、测试证据（`test-evidence/`）与基线快照（`wechat-winpc-rsi-baseline-20261102`）
- `docs/archive/upstream-sync/` — 历史单次上游导入记录（`2026-09-30`、`2026-10-21`）
