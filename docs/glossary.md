# 一芥天地（DreamMate World）统一名词库（Glossary）

> 本文件是 `agent-workflow`（`1acp`）与 `dsh-superagent` 跨仓共享的**单一术语真源**。
> 核心目标：**用户可见层 5 秒看懂、跨仓零撞车，底层稳定协议 100% 向后兼容。**

---

## 1. 三层解耦命名原则

1. **L1 用户可见层（工作台 UI / 审批卡片 / IM 通知 / 角色手册 / 汇报话术）**
   - 统一使用直觉中文 + 简明英文短语，不向用户直接暴露抽象协议名或工程编号（如不再混用“全部渠道=试跑”“过程请求”“规范提议大杂烩”或两仓同名 `Ticket`）。
   - **三条消歧铁律**：
     - `dsh-superagent` 的 `Ticket` 统一称 **授权工单（Work Order）**；`1acp` 的 `Ticket` 统一称 **质检单（QA Sheet）**。
     - `trial / formal` 统一称 **版本阶段（Stage：试跑版 / 正式版）**；**「渠道（Channel）」永久专留给飞书、企微、GitHub 等通讯渠道**。
     - `ticket_proposal` 在界面拆分为 **规则改进建议（Rule Suggestion）** 与 **高危治理审批（Governance Approval）** 两类视觉标签。
2. **L2 新功能与文档层**
   - 所有新增设计文档、UI 面板、MCP 工具说明与角色文档必须使用本表 L1 标准中文名；首次引用底层协议字段时可在括号中注明（如 `质检单（ticket）`）。
3. **L3 稳定协议与代码标识层（向后兼容冻结区）**
   - 既有的 RPC 方法名（`execution_submit`、`ticket_self_check`、`handoff_offer`、`exemplar_capture` 等）、L0 `snake_case` 契约字段、HTTP 路由与已落盘账本结构**保持原样不变**，通过前端集中词典（`packages/service/workbench-ui/src/glossary.ts`）完成单点映射。

---

## 2. 标准名词对照表

### A. 组织与角色层（谁来干活）

| 旧词 / 混用词 | 推荐中文名（L1） | 推荐英文名（L1） | 一句话定义 | 底层代码/协议映射（L3 冻结） |
| --- | --- | --- | --- | --- |
| Superagent / 专家 | **业务主理** | Business Lead / Specialist | 负责某条业务线的长期智能体，管记忆、派单和把关 | `Superagent` / `specialist` |
| Companion / 伴生助理 | **只读参谋** | Advisor (Read-only) | 1:1 陪人复盘和审草案的参谋，只给建议不动手 | `superagent-companion-*` |
| Worker / 执行者 | **执行工位**（或**执行器**） | Worker | 领单干活的一次性智能体，干完交成品，过程不占主对话 | `Worker` / `Executor` |
| `ExecutionTarget` / `resident_agent` | **执行角色**（固定角色 / 托管机器） | Execution Role / Runner | 可接单干活的已登记目标（绑了角色模板或执行机器） | `ExecutionTarget` / `resident_agent` |
| Coach / 教练 | **把关教练**（简称**教练**） | Coach | 代表业务主理答复执行求助、做初步验收的监督者 | `actor.kind = "coach"` |
| `originSessionId` / 主归属 | **发起会话** | Origin Session | 派发并归属这批任务的主对话会话 | `originSessionId` |

### B. 事项、工单与质检层（干什么、怎么把关）

| 旧词 / 混用词 | 推荐中文名（L1） | 推荐英文名（L1） | 一句话定义 | 底层代码/协议映射（L3 冻结） |
| --- | --- | --- | --- | --- |
| `case` / 一件事 / `case_open` | **事项**（动作：**新建事项**） | Case (New Case) | 围绕同一个业务目标串起的多轮任务、产物与交接总容器 | `caseId` / `case_open` / `case_get` |
| `dsh-superagent` `Ticket` | **授权工单**（简称**工单**） | Work Order | 经准入授权立项的一笔正式工作，管授权范围和最终汇报 | `dsh-superagent` `Ticket` + `Mandate` |
| `1acp` `Ticket` / 任务单 | **质检单** | QA Sheet | 挂在单次执行上的自检与退修记录（含自检、脚本关口、复审） | `1acp` `Ticket` / `ticket_*` |
| `ticket_self_check` | **交付自检** | Self-Check | 执行器交稿前按清单逐项打卡自证 | `ticket_self_check` |
| `ticket_mark` / `ticket_submit` | **处理退修项 / 提交复审** | Resolve Issue / Submit for QA | 执行器逐条标明退修意见已改或申诉，并交回检验 | `ticket_mark` / `ticket_submit` |
| `l1_deterministic` / 程序检查 / 机检 | **脚本关口**（或**脚本关口（自动机检）**） | Script Gate | 用确定性脚本自动把关（检查格式、白名单、单测），不靠模型猜 | `l1-gate.mjs` / `program_check` |
| 异模型 CR / QA 评审 | **交叉复审**（或**AI 复审**） | Cross-Review (AI QA) | 用另一家族模型独立挑刺打分，避免自己审自己 | `cross_model_cr` / `qa_session_review` |
| `human_review` / `gateReviewers` | **人工关口** | Human Gate | 必须由指定真人拍板放行的检查点（验收 / 交接 / 发布） | `execution_review` / `PAGE_ONLY_ROUTES` |
| `process_request`（过程请求） | **执行求助**（权限确认 / 计划确认 / 提问） | Runtime Request | 执行器干活中途卡住，向人或教练发起的临时确认 | `process_request` / `execution_process_*` |
| 待审批队列（Approvals） | **待我确认** | Needs Review | 汇总所有等你拍板的事项：执行求助、产物审核、交接申请、治理审批 | `ApprovalsModule` / `execution_pending_approvals` |

### C. 产物、交接与流转层（怎么交给下一棒）

| 旧词 / 混用词 | 推荐中文名（L1） | 推荐英文名（L1） | 一句话定义 | 底层代码/协议映射（L3 冻结） |
| --- | --- | --- | --- | --- |
| `resultContract` | **交付要求**（或**产出清单**） | Deliverable Spec | 规定本次任务必须交出哪些文件、遵循什么格式 | `resultContract` |
| `artifactSpace` | **共享交付区** | Shared Output Folder | 同一事项下跨角色共用的产物存放目录 | `artifactSpace` / `handoff_space` |
| `handoff_propose` / 交接提议 | **交接申请** | Handoff Request | 提议把已冻结的某一版产物交给下一个执行角色 | `handoff_propose` / `Handoff` |
| `handoff_offer` / `convention` / `legalNext` | **流转规则**（触发后称**可选下一棒**） | Handoff Rule / Next Step | 事先写好的流转条件，如“文稿验收通过后，可交给剪辑” | `handoff_offer` / `HandoffConvention` / `legalNext` |
| `receipt_record` / 外部回执 | **发布回执** | Publish Receipt | 绑定某一版成品哈希的外部真实发布凭证（平台、链接、对方 ID） | `receipt_record` |
| `fact_record` / 外部事实 | **效果数据** | Outcome Metric | 从外部渠道回传的真实表现数据（播放、完读、涨粉等） | `fact_record` |

### D. 模板、演化与系统机制层（怎么沉淀和升级）

| 旧词 / 混用词 | 推荐中文名（L1） | 推荐英文名（L1） | 一句话定义 | 底层代码/协议映射（L3 冻结） |
| --- | --- | --- | --- | --- |
| `trial` / `formal`（旧误称“渠道”） | **试跑版 / 正式版**（统称**版本阶段**） | Trial / Production (Stage) | 试跑版可随时试错修改；正式版只读锁死，出错可一键回滚 | `lifecycleMode` / `development.channel` |
| `proposal`（规范提议 7 合 1） | ① **规则改进建议**（`check`/`role`/`qa`/`locked`）<br/>② **高危治理审批**（`eval_change`/`permission_escalation`/`promote_formal`） | ① Rule Suggestion<br/>② Governance Approval | 把普通规则改写建议与必须真人双钥匙批准的高危变更视觉彻底分开 | `ticket_proposal` / `GovernanceProposalKind` |
| `dsh-superagent` `Eval` / `Gate` | **接单研判** / **准入规则** | Intake Eval / Admission Gate | 决定一条外部消息是否立工单的两步判断（规则先筛 + 模型再判） | `Eval` / `Gate` / `Assessment` |
| `1acp` `evals/` / `eval_change` | **评测考卷** / **考卷变更** | Benchmark Suite / Eval Change | 用来检验角色改完后有没有退化的固定测试题库 | `evals/` / `eval_change` |
| `exemplar_capture` | **收藏样板** | Save Exemplar | 把一次跑顺的好结果（输入 + 成品 + 批注 + 观测成本）冻结存为只读样板 | `exemplar_capture` / `exemplar_*` |
| `role-distiller` | **模板提炼器** | Template Extractor | 从收藏样板里剔除噪音，提炼出参数化试跑版模板与业务记忆卡 | `role-distiller` |
| `worktree-projection` | **工作区规则装配** | Workspace Setup | 派单前自动把角色的规范和技能同步进隔离工作区 | `worktree-projection.ts` |
| `targetSnapshot` | **派单环境快照** | Dispatch Snapshot | 派单瞬间锁定的目标配置、路径、模型与版本阶段，防事后漂移 | `targetSnapshot` |
| `delegationMirror` | **执行进度镜像** | Execution Status View | 供上游业务主理只读读取的标准化任务状态卡片 | `delegationMirror` |
| `reconcile` | **状态同步** | Status Sync | 后台定期拉取远端执行端真实进度，补齐遗漏状态 | `reconcile()` |
| `evolution-guard` 状态 | **监测中 / 优化中 / 灰度中 / 休眠中** | **Monitor / Optimize / Gray / Sleeping** | 角色 RSI 进化守门所处的状态：持续监测、正在优化、灰度放量、休眠暂停 | `monitor` / `optimize` / `gray` / `sleeping` |
| `Channel`（仅限通讯侧） | **通讯渠道** | Channel | 飞书、企微、钉钉、GitHub 等消息收发与回复通道 | `dsh-superagent` `Channel` |

---

## 3. 自动化守门

- 工作台前端词典位于 `packages/service/workbench-ui/src/glossary.ts`。
- 静态防回流回归 `packages/service/test/workbench-glossary.test.ts` 禁止已废弃的旧界面文案（如 `全部渠道`、`过程请求`、`规范提议`、`交接提议`、`程序检查`、`晋升 Formal`）重新流入 `workbench-ui/src/`。
