# 异步目标体系与渐进式待办队列（Async Goal & Progressive Todo v1）架构设计

> 日期：2026-12-10（Asia/Shanghai）  
> 状态：**设计定稿，待分 PR 实施；本文所有能力均以 814555e5 源码为准**  
> 适用范围：`@1agents/acp-service`、`@1agents/dsh-acp`、A2A 网关、`:36814` 工作台，以及 `:3082` / 宿主 `/goal` 的协同边界  
> 关联设计：[同会话 Step-by-Step 强门禁编排](./step-by-step-gated-orchestration-20261201.md)、[RSI 清单对校与工作台设计](./rsi-checklist-dag-workbench-design-20261125.md)、[术语库](../glossary.md)

---

## 0. 审阅导航与证据纪律

本文严格区分三种陈述：

1. **现码事实**：给出当前 worktree 中真实存在的文件与符号；第 2 章逐项对账。
2. **拟议契约**：第 3–6 章的新类型、字段、方法与不变量，均未在基线实现。
3. **验收要求**：第 7 章的测试是未来实施 PR 必须满足的门槛，不表述为已经通过。

核心设计可以压缩为六条：

- 主会话的 `/goal` 是**长期意图与计划控制器**，不再靠同步 Stop-Hook 强制续跑；1ACP 负责**持久化目标、事件唤醒与防漏派**。
- 会话层 `Async Todos` 与任务单层 `Job Goal + 验收契约` 分层；`TodoItem` 是主对话的动态计划，不是第二套执行状态机。
- 横向多工位：`todoId ↔ jobId` 双向绑定，多波次依赖，完成通知携带有界 `Todo Snapshot`，看门狗只在真正空闲时轻推。
- 纵向单工位：同一个子智能体一次接收有序 `todos: TodoItem[]`，确定性编译为既有 `StepDefinition[]`，复用 `advanceStepJob()` 与三伴生会话。
- 门禁只复用 `script` / `checklist` / `rubric` / `humanGate`，交卷只复用 `turn_end` / `ticket_submit`，出口只复用 `coordinator` / `auto_advance` / `person`。
- 新异步 Todo RPC 是**本机、显式启用的私有协同面**：Layer B 与 Workbench 可直接调用，但**不进入 `REMOTE_AGENT_METHODS`**，因此 `/manifest` 零字节增量。

---

## 1. 背景、问题定义与非目标

### 1.1 同步 Stop-Hook 与异步 A2A 的根本冲突

同步 `/goal` 的典型机制是：主会话准备结束回合时，Stop-Hook 判断目标未完成而强制再开一轮。该机制要求主会话始终处于“继续执行”的控制循环中。A2A 的自然语义则相反：

```text
主会话派单 → 主会话结束当前回合并进入空闲
                    ↓
        远端 Job 执行、门禁检查、等待人工
                    ↓
        [A2A任务通知] 唤醒主会话 → 对照目标验收
```

若 Stop-Hook 在主会话回合结束时强制续跑，主会话无法进入空闲态；即便 A2A 完成通知已经可靠入队，也无法按宿主设计被消费。继续加强 Stop-Hook 会形成“同步循环占住会话、异步通知无法被接收”的结构性冲突，而不是某个提示词不够好的问题。

**v1 的解决方式**不是改造宿主 Stop-Hook，而是把目标推进从“主会话回合内循环”迁移为：

```text
持久化 Todo 账本（计划真源）
    ├── 派单事件 → Job/Step 执行状态机（执行真源）
    ├── 终态/门禁/人工事件 → 通知与 Todo Snapshot（唤醒真源）
    └── reconcile 独立 Async Todo Watchdog → 静默超时防漏派
```

宿主 `/goal` 可以继续承担“接收用户目标、解释计划、调用 Layer B 工具”的入口职责，但不得再用同步续跑替代事件驱动调度。

### 1.2 两层解耦

#### A. 会话层：Async Todos

- 以 `originSessionId` 为唯一主归属，不依赖某个 Job 或某个远端会话存活。
- 目标可演进、可并行、可增删改；`caseId` 只是可选分组，不是 Todo 的存在前提。
- 波次通过 `dependsOn` 表达；`wakePolicy` 表达何时需要主会话关注。
- 该层回答：**为什么做、下一步做什么、当前哪些事情等待我**。

#### B. 任务单层：Job Goal + 验收契约

- 每笔 A2A 任务在派发时冻结本单的 `goal`、验收标准与门禁配置。
- 未细化验收要求时，默认由主对话在收到结果后对照该 `goal`，通过既有 `execution_review` / `task_review` 记录 `BusinessAcceptance`。
- 纵向队列中的每个 Todo 编译为一个 Step；Step 通过后再释放下一步。
- 该层回答：**这一单为什么派、怎样算通过、谁有权放行**。

### 1.3 问题边界

v1 必须解决：

1. 同步目标循环与异步通知接收的冲突。
2. 主会话长期目标没有持久化、可恢复、可演进载体的问题。
3. 多子任务完成后主会话遗漏验收、重复派单或重复唤醒的问题。
4. 多笔同角色任务需要主管逐步转发的压力。
5. 原子任务已有预冻结脚本门禁，但尚未桥接到 Step 门禁的问题。
6. `/manifest` 已到 251,804 / 251,808 bytes，新增公开方法会立刻越线的问题。

### 1.4 明确非目标

v1 **不做**以下事情：

- 不修改或替代宿主本地临时步骤 UI、宿主 `/goal` 的交互实现、Stop-Hook 代码。
- 不新建第二套执行引擎；不另造 `queued/running/reviewing` 等与 `StepStatus` 竞争的执行状态。
- 不把 `CaseDag` 改造成动态 Todo 看板；Case 仍是事项账本与跨角色路由图。
- 不替代 `handoff`；跨角色仍使用冻结产物快照与 accepted handoff。
- 不破坏历史单步任务、旧 JSON 账本、旧 SQLite 数据库、旧工作台页面与既有 11 个 Layer B 工具的调用契约。
- v1 不支持纵向队列中的任意 DAG、乱序解锁、运行时插入当前步、并行步骤或自动改判已通过步骤。
- 不自动发布、自动 push、自动合并、自动扩大权限；`auto_advance` 只释放已声明且已满足门禁的下一项。
- 不承诺跨宿主时钟、离线推送或宿主的“已读”语义；`SessionDelivery.accepted` 只表示宿主接收入队。
- 不修改 `evals/`、`AGENTS.md`、投影文件或历史回执。

---

## 2. 现码底座盘点与缺口对账表

### 2.1 执行账本、Case 与门禁

| 真实文件与符号 | 已有能力与不变量 | v1 真实缺口 |
| --- | --- | --- |
| `packages/service/src/execution/cases.ts`：`CaseRecord`、`openCase()`、`projectCase()`、`listCases()` | Case 以 `(originSessionId, caseId)` 为键；`goal` 最大 4000；重开时 goal 必须完全一致，否则 `CaseError('conflict')`；旧 Job 可投影为 legacy Case | Case 是稳定事项，不能承载主会话持续演进的动态目标；没有 Todo 列表、CAS 或唤醒状态 |
| `packages/service/src/execution/case-dag.ts`：`CaseGraphState`、`CaseDagNode`、`appendCaseNode()`、`assertNoCaseGraphCycle()`、`assertPassedCaseNodesUnchanged()`、`evaluateAutoRouteEligibility()` | 节点一旦 `passed` 不可删除或改写；依赖与路由边分别检查环；`maxCycles` 默认 5；自动路由缺证明时降级 `propose` | 路由 DAG 表达跨角色事项拓扑，不表达会话待办的增删改、唤醒节流或 Job 绑定 |
| `packages/service/src/execution/case-view.ts`：`workbenchCases()`、`projectWorkbenchCaseList()`、`projectWorkbenchCase()` | 只读投影；按 `allowedOrigins` 过滤；Case inbox 复用 `projectApprovals()` | 没有会话级 Todo Snapshot 投影 |
| `packages/service/src/execution/step-orchestration.ts`：`StepStatus`、`StepGatesConfig`、`StepSubmitMode`、`StepGateReceipts`、`StepDecider`、`StepDefinition`、`initializeSteps()`、`transitionStep()`、`foldStepsToExecutionStatus()` | 七态：`locked/running/checking/awaiting_approval/passed/blocked/canceled`；自动门禁固定顺序 `script→checklist→rubric→humanGate`；`initializeSteps()` 只接受严格线性链；默认交卷 `turn_end`、默认 `humanGate:true`；rubric 默认 `observe`；全部 passed 才折叠为 completed | `StepDefinition` 没有 Todo 身份与目标正文；没有运行中追加步骤接口；没有 Todo 会话层 |
| `packages/service/src/execution/step-driver.ts`：`StepDriverAdapter`、`advanceStepJob()`、`buildStepDispatchPrompt()`、`buildReworkPrompt()`、`runDefaultScriptGate()`、`decideStepApproval()`、`recoverBlockedStep()`、`rollbackStepTo()` | 账本为唯一状态源；同会话复用 executor/checker/evaluator；`MAX_STEP_ITERATIONS=200`；异步 turn 返回 `waiting` 由 reconcile 续驱；提交前无 ticket 时局部打回，默认预算 3；脚本不通过短路后续门禁 | Prompt 只读 `promptTemplate` 或 `basePrompt`，不能直接披露每步 goal；Step 脚本路径尚未读取原子任务冻结规格；没有动态追加队列 CAS |
| `packages/service/src/execution/atomic-task.ts`：`loadAtomicTaskSpec()`、`atomicTaskFreezeSchema`、`atomicTaskScriptGateSchema`、`runAtomicTaskScriptGate()`、`resolveAtomicTaskOutcome()`、`atomicTaskInstructions()` | 派单前加载 `<cwd>/.1agents/tasks/<id>/task.json`，冻结 spec/rubric/scriptGate/digest；runner 文件 realpath + sha256；`runnableAtSubmit:false` 绝不执行；网关实测回执优先于 worker 回执；`suggestedNextSteps` 只来自冻结 spec 且 `completed && ok` | 当前 freeze 绑在整笔 Attempt 上，不能表达“同一 Job 内每一步各自 atomicTaskId”；脚本回执尚未转换为 Step `gate_pass/gate_bounce` |
| `packages/service/src/execution/ticket.ts`：`Ticket`、`TicketSelfCheck`、`pendingItems()`、`pendingSelfChecks()`、`unsettledMust()`、`submitTicket()`、`invokeTicket()` | 自查仅 `pass/na` 且必须有依据；提交校验待处理意见与必填自检；`viewTicketForStep()` 隐藏其他步骤；执行者身份由 attempt/session 校验；RPC 不得自称 person | Todo 需要把原生 `ticket_submit` 配置带进编译结果，不应复制自查逻辑 |
| `packages/service/src/execution/ticket-executor.ts`：`runExecutorTicket()` | DSH/MCP/CLI 三通道统一调用 `ticket_show/mark/self_check/submit`，拒绝结果回文本 | 无需新增执行者工具；Todo 只需让 executor 在编译后的当前 Step 上使用这些工具 |
| `packages/service/src/execution/human-review.ts`：`HumanReviewRequest`、`decideHumanReview()`、`markHumanReviewApplied()` | 人工决定绑定 attempt/revision/digest；`clientRequestId` 幂等；非当前版本 `version_conflict` | 这是报告/PPT 专用审核，不替代 Step `humanGate` 或 Todo 业务验收 |
| `packages/service/src/execution/process-request.ts`：`ProcessRequest`、`QUESTION_REQUIRES_PERSON`、`answerProcessRequest()`、`PROCESS_REQUEST_TTL_MS` | §5.4：`kind='question'` 只能由 person 经工作台/受信中继回答；显式 coach、匿名 accepted 均 forbidden；默认 TTL 5 分钟 | 纵向队列必须把该事件视为人工介入点，不能由 checker/executor 代答 |
| `packages/service/src/execution/ledger.ts`：`LedgerState`、`LedgerJob`、`LedgerAttempt`、`BusinessAcceptance`、`JobLedger.prepare()`、`transitionJobStep()`、`acceptance()`、`mutate()` | Job/Attempt 持久化；Step 状态、伴生会话、ticket、case 均可重启恢复；验收必须匹配 current completed attempt 的 revision/digest；JSON 全量克隆，SQLite copy-on-write delta 事务 | 没有会话级 Todo 账本、Todo↔Job 索引、乐观 CAS；`LedgerEvent` 以 jobId 为界，Todo 自身事件需明确归属 |
| `packages/service/src/execution/delegation-mirror.ts`：`projectDelegationMirror()`、`toL0ExecutionStatus()` | L0 六态投影；多步 Job 用 Step 折叠，不把单步完成误报为整单完成 | Todo 四态不得泄漏成新的 L0 执行状态；继续保持只读投影 |

### 2.2 会话投递、工作台与网关

| 真实文件与符号 | 已有能力与不变量 | v1 真实缺口 |
| --- | --- | --- |
| `packages/service/src/a2a/session-delivery.ts`：`SessionDelivery`、`SessionDeliveryStatus`、`blockedHeadError()`、`resolve()`、`reconcile()`、`MAX_BATCH_BYTES` | owner/target 独立 FIFO；`unknown/rejected/dispatching` 队头阻塞；只有队头 `unknown/rejected` 被 `blockedHeadError()` 报告；合并批次真实 UTF-8 ≤200KiB；`steer` 不合并；`accepted` 后正文丢弃只留 digest；重启时 dispatching→unknown | 没有 Todo 唤醒快照与“静默超宽限”判定；不能把 `accepted` 当业务完成或主会话已读 |
| `packages/service/src/a2a/session-hosts.ts`：`SESSION_DELIVERY_MODES`、`sessionNoticeSchema`、`messageCorrelationSchema`、`deliverSessionMessage()` | L0 模式 `queue/steer`；notice summary 有界；context 只有 L0 允许的五键；宿主凭据不进入消息 | Todo 相关唤醒需使用既有 notice 文本，不新增宿主 envelope 字段 |
| `packages/service/src/a2a/gateway.ts`：`reconcile()`、`runReconcilePhase()`、`advanceStepJobs` phase、`enqueueNotices`、`reconcileSessions`、`emitStepJobTerminalNoticeIfReady()`、`emitStepJobProgressIfActive()` | 每阶段独立异常/超时隔离；多步任务仅整单终态发一次通知，noticeId 确定性去重；主路径可立即入队并触发投递泵 | 没有 Async Todo Watchdog phase；终态通知未带 Todo Snapshot；没有 Todo 私有 RPC、CAS 或动态步骤编译 |
| `packages/service/src/a2a/gateway.ts`：`submitExecution()`、`takeStepWorkflowInput()`、`prepareStepWorkflow()` 调用、`dispatchStepCompanionTurn()`、`stepAdapter()` | Step-1 prompt 才转发远端；inline/file workflow 冻结 provenance；roleDir 只能来自可信角色根；checker 默认盲审只读；step turn 以 `step_turn` attempt 持久化并异步 reconcile | `todos[]` 尚不存在；多 atomicTaskId 无法冻结；目标正文与验收契约未进入 Step |
| `packages/service/src/a2a/gateway.ts`：`REMOTE_AGENT_METHODS`、`buildGatewayServiceManifest()`、`methodContractViolations()` | manifest 由方法表原样序列化；returns 必须为非空 object 且禁止 `$ref/$defs/definitions`；公开参数保持 object schema | 基线 251,804 bytes，红线 251,808，仅剩 4 bytes；任何新公开方法或 returns 都不可能零增量 |
| `packages/service/src/a2a/workbench-events.ts`：`WorkbenchEventHub`、`WorkbenchEventName`、`matchesWorkbenchEventFilter()` | 200 条环形缓冲；64 流；15s 心跳；写入前按 origin/job 过滤；`allowedOrigins` 先按事件自身 origin 判定，空数组隐藏全部；过期 cursor 发 `resync_required` | 仅 `task_updated/process_request/process_request_resolved` 三类；没有 Todo 更新事件 |
| `packages/service/src/a2a/gateway.ts`：`workbenchAllowedOrigins()`、`workbenchSource()`、`PAGE_ONLY_ROUTES`、SSE 路由 | REST/SSE 共用白名单；页面、受信中继与 bearer 的身份边界明确；非 GET 2xx 前 flush | 需要新增会话 Todo 只读 REST 与受控 SSE 事件；不得把公开 `/invoke` 当页面人工通道 |
| `packages/service/src/execution/workbench.ts`、`approvals-view.ts`、`case-view.ts` | 工作台从 ledger/网关状态只读投影；审批聚合已有统一入口 | Todo 是只读辅助视图，不能反向决定执行状态 |

### 2.3 存储、Layer B 与宿主边界

| 真实文件与符号 | 已有能力与不变量 | v1 真实缺口 |
| --- | --- | --- |
| `packages/service/src/a2a/gateway-storage.ts`：`LedgerDelta`、`LedgerBackend`、`GatewayWrapperState` | SQLite delta 只写 touched records；JSON 后端保持既有文件格式 | 新 Todo 集合必须进入 delta 与 load/export，否则重启丢失 |
| `packages/service/src/a2a/gateway-storage-sqlite.ts`：`persistDelta()`、`loadLedgerState()` | ticket/case 按 key 局部 upsert；冷热分区读取 | 需要 Todo 表与同样的局部更新，不能每次重写全部 Todo |
| `packages/service/src/a2a/sqlite-schema.ts`：`GATEWAY_TABLES`、`SQLITE_SCHEMA_VERSION=1`、`applyGatewaySqliteSchema()` | `STRICT` 表；residual `extra_json` 无损保存；hot/cold 部分索引 | 新表必须通过 `CREATE TABLE IF NOT EXISTS` 增量建立，并纳入 migrate/verify/export |
| `packages/service/src/a2a/sqlite-migration.ts`：`migrateJsonStateToSqlite()`、`verifySqliteState()`、`exportSqliteToJson()` | 离线 JSON↔SQLite 工具按 `GATEWAY_TABLES` 驱动 | Todo 需要进入三条往返路径，保证无损 |
| `packages/dsh-plugin/src/coordinator-spec.ts`：`COORDINATOR_TOOLS`、`COORDINATOR_TOOL_NAMES`、`coordinatorMcpTools()`、`coordinatorDshParameters()`、`validateCoordinatorArguments()` | 当前 11 工具；native/HTTP MCP/stdio MCP 同源；调用方不能传 origin；DSH 值 Schema 禁用 bounds、`required:false`、嵌套 required 数组，object 必须显式 additionalProperties | `task_dispatch` 无 Todo 参数；没有 Todo 列表/更新工具 |
| `packages/dsh-plugin/src/coordinator-tools.ts`：`runCoordinatorTool()`、`taskDispatch()`、`taskReview()` | origin 由认证会话注入；写操作固定 coach；固定角色目标不能被 cwd/preset 覆盖；review 可补齐版本并落 BusinessAcceptance | 需要 Todo 私有 RPC 客户端与 TodoId 绑定；保持执行者子会话不可调用 Layer B |
| `packages/dsh-plugin/src/index.ts`：`runCoordinator`、`registerTool(defineTool(...))`；`review-mcp.ts`：`coordinatorMcpTools()` | 三端注册同一 spec；执行中的 A2A 子会话在 Layer B 入口 fail-closed | 新工具必须走相同注册与访问控制，不能另开绕过通道 |

### 2.4 两个必须显式承认的现码风险

1. **`execution_review` 的 person 边界**：`gateway.ts` 的 `executionReviewSchema` 接受 `actorSchema`，`invokeMethod()` 直接调用 `ledger.acceptance()`；当前没有像 `step_decide` 那样拒绝 RPC 自报 `person`。Todo v1 不得扩大该入口，实施时必须在私有 Todo 验收封装与既有 review 入口补上同一 person-only 守卫。
2. **`takeStepWorkflowInput()` 的编排字段边界**：`input.stepWorkflow` 会在派单前从普通 input 中剥离并冻结，目前不经过 `takeAtomicTaskInput()` 的拒绝逻辑。Todo 编译器必须只接受 `atomicTaskId`，由网关加载并生成 freeze；任何调用方提供的 `atomicTask/atomicTaskFreeze` 字段都必须拒绝，不能因为藏在 workflow 里就获得信任。

---

## 3. 统一领域模型与数据契约

### 3.1 层次与命名

| 层 | 实体 | 真源 | 说明 |
| --- | --- | --- | --- |
| 宿主 | `/goal` | 宿主会话 | 用户意图与交互；不进入 1ACP 执行账本 |
| 会话 | `AsyncTodoBoard` | `JobLedger` 新 side collection | 动态计划、依赖、唤醒、Job 链接 |
| 会话 | `TodoItem` | 同上 | 一项可持续演进的目标；派单后契约冻结 |
| 任务 | `LedgerJob` | 既有 Job 账本 | 一笔实际 A2A 工作 |
| 任务 | `StepRecord` | `LedgerJob.steps[]` | 纵向队列的一项；执行状态唯一真源 |
| 验收 | `BusinessAcceptance` | `LedgerState.acceptances` | 绑定 attempt/revision/digest 的业务结论 |

**禁止**把 Todo 四态当作 Job/Step 的执行状态。Todo 四态只是会话看板投影；页面与通知必须同时显示绑定 Job 的真实 `executionStatus` 和当前 Step。

### 3.2 TypeScript / Zod 契约

以下均为**拟议类型**。`TodoAcceptanceSpec` 与 `StepGatesConfig` 使用同一导入，不复制定义。

```ts
import { z } from 'zod';
import type {
  BusinessAcceptance, LedgerActor, LedgerJob,
} from './ledger.js';
import type {
  StepGatesConfig, StepSubmitMode, StepStatus,
} from './step-orchestration.js';
import type { AtomicTaskFreeze } from './atomic-task.js';

const id = z.string().trim().min(1).max(512);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const shortText = (max: number) => z.string().trim().min(1).max(max);

export const todoLifecycleSchema = z.enum([
  'active', 'parked_waiting', 'blocked_human', 'terminal',
]);
export type TodoLifecycle = z.infer<typeof todoLifecycleSchema>;

/** 与 StepGatesConfig 同构；省略 auto gate 即未配置，humanGate 的默认推导见 3.5。 */
export const todoGatesSchema = z.object({
  script: z.object({
    checks: z.array(shortText(512)).max(100).optional(),
    maxBounces: z.number().int().min(0).max(100).optional(),
  }).strict().optional(),
  checklist: z.object({
    checklistRefs: z.array(shortText(4096)).max(100).optional(),
    maxRevisions: z.number().int().min(0).max(100).optional(),
  }).strict().optional(),
  rubric: z.object({
    dimensions: z.array(shortText(128)).max(64).optional(),
    enforcement: z.enum(['observe', 'block']).optional(),
    maxBounces: z.number().int().min(0).max(100).optional(),
    threshold: z.number().finite().min(0).max(1).optional(),
  }).strict().optional(),
  humanGate: z.boolean().optional(),
}).strict();

/** 不是第四种验收状态机；coordinator/person 都最终写 BusinessAcceptance 或 Step human receipt。 */
export const todoAdvancePolicySchema = z.enum([
  'coordinator', 'auto_advance', 'person',
]);
export type TodoAdvancePolicy = z.infer<typeof todoAdvancePolicySchema>;

export const todoWakePolicySchema = z.object({
  /** 是否在绑定 Job 终态时携带 Snapshot 唤醒；终态通知本身仍始终投递。 */
  notifyOnTerminal: z.boolean().default(true),
  /** coordinator 模式下额外静默轻推的开关；只影响 Watchdog，不影响门禁。 */
  nudgeWhenIdle: z.boolean().default(true),
  /** 单次静默宽限；不得小于宿主一个正常执行回合的建议时长。 */
  quietGraceMs: z.number().int().min(30_000).max(24 * 60 * 60 * 1000).default(120_000),
  /** 同一 quiet epoch 最多轻推次数。 */
  maxNudges: z.number().int().min(0).max(10).default(3),
}).strict();

export const todoAcceptanceSpecSchema = z.object({
  /** 人/教练可读的完成定义；不是可选装饰，派单前必须有值或由 goal 推导。 */
  criteria: z.array(shortText(2000)).min(1).max(50),
  requiredArtifacts: z.array(shortText(1024)).max(50).optional(),
  /** 默认 false；true 时门禁仍必须全过，不能只靠人工放行跳过 auto gate。 */
  allowHumanOverride: z.boolean().default(false),
}).strict();

export const todoItemInputSchema = z.object({
  todoId: id.optional(),
  title: shortText(200),
  goal: shortText(4000),
  caseId: id.optional(),
  dependsOn: z.array(id).max(100).default([]),
  advancePolicy: todoAdvancePolicySchema.default('coordinator'),
  submitMode: z.enum(['turn_end', 'ticket_submit']).default('turn_end'),
  gates: todoGatesSchema.default({}),
  acceptance: todoAcceptanceSpecSchema.optional(),
  atomicTaskId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/).optional(),
  wakePolicy: todoWakePolicySchema.partial().optional(),
  order: z.number().int().min(0).max(1_000_000).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.atomicTaskId && value.acceptance?.requiredArtifacts?.length) {
    ctx.addIssue({
      code: 'custom', path: ['acceptance', 'requiredArtifacts'],
      message: 'atomicTask requiredArtifacts must derive from the frozen package outputs; do not duplicate them',
    });
  }
  if (value.gates.humanGate === true && value.advancePolicy === 'auto_advance') {
    ctx.addIssue({
      code: 'custom', path: ['advancePolicy'],
      message: 'auto_advance cannot bypass an explicitly enabled humanGate; disable it or use person',
    });
  }
});

export type TodoItemInput = z.infer<typeof todoItemInputSchema>;

/** 拟在既有 BusinessAcceptance 上增加的可选归因字段，不改变既有状态枚举。 */
export interface AsyncTodoBusinessAcceptance extends BusinessAcceptance {
  asyncTodoId?: string;
}

export interface TodoAcceptanceBinding {
  asyncTodoId?: string;
  attemptId: string;
  resultRevision: string;
  resultDigest: string;
  reviewStatus: BusinessAcceptance['reviewStatus'];
  recordedAt: string;
  decidedBy?: LedgerActor;
}

export interface TodoJobLink {
  jobId: string;
  /** 当前有效合同对应的 Job；返工沿用同一 Job，不覆盖历史。 */
  active: boolean;
  stepId?: string;
  boundAt: string;
  lastAttemptId?: string;
  lastExecutionStatus?: string;
  acceptance?: TodoAcceptanceBinding;
}

export interface TodoItem {
  todoId: string;
  originSessionId: string;
  title: string;
  goal: string;
  caseId?: string;
  dependsOn: string[];
  advancePolicy: TodoAdvancePolicy;
  submitMode: StepSubmitMode;
  gates: StepGatesConfig;       // 已归一化，不是 Todo 专用门禁类型
  acceptance: z.infer<typeof todoAcceptanceSpecSchema>;
  atomicTaskId?: string;
  /** 派单后冻结，运行中不可改；未派单编辑只改变 todoRevision。 */
  contractRevision: number;
  contractDigest: string;
  lifecycle: TodoLifecycle;
  terminalReason?: 'accepted' | 'canceled' | 'failed' | 'superseded';
  jobs: TodoJobLink[];
  order: number;
  wakePolicy: z.infer<typeof todoWakePolicySchema>;
  todoRevision: number;
  createdAt: string;
  updatedAt: string;
  terminalAt?: string;
}

export interface AsyncTodoBoard {
  schemaVersion: 1;
  originSessionId: string;
  boardRevision: number;
  items: Record<string, TodoItem>;
  orderCounter: number;
  /** Watchdog 的持久 quiet epoch 与熔断状态，不保存在进程内。 */
  watchdog: {
    epoch: number;
    quietSince?: string;
    lastNudgeAt?: string;
    nudgesInEpoch: number;
    lastSignature?: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface TodoSnapshotItem {
  todoId: string;
  title: string;
  goalPreview: string;
  lifecycle: TodoLifecycle;
  advancePolicy: TodoAdvancePolicy;
  readiness: 'waiting_dependency' | 'dispatchable' | 'awaiting_acceptance' | 'human' | 'done';
  jobId?: string;
  executionStatus?: string;
  currentStepId?: string;
  stepIndex?: number;
  stepTotal?: number;
  dependsOn: string[];
}

export interface TodoSnapshot {
  schemaVersion: 1;
  originSessionId: string;
  boardRevision: number;
  generatedAt: string;
  truncated: boolean;
  omittedCount: number;
  totals: Record<TodoLifecycle, number>;
  items: TodoSnapshotItem[];
}
```

### 3.3 四态生命周期与原生状态映射

| Todo 状态 | 进入条件 | 退出条件 | 必须显示的原生事实 |
| --- | --- | --- | --- |
| `active` | 新建且无人工阻塞；或依赖满足；或绑定 Job 正在执行/待验收 | 依赖未满足→parked；人工→blocked；全部合同结束→terminal | 绑定 Job 的 `executionStatus`、`currentStepId`、当前 StepStatus |
| `parked_waiting` | 依赖未满足、尚未派单、或非人工原因暂不能推进 | 依赖完成→active；人工请求→blocked；取消→terminal | 缺失依赖、未派单原因；**不是 submitted/queued** |
| `blocked_human` | Step `awaiting_approval`/`blocked`；pending process request；`person` 出口待决 | person 决定后→active/terminal；取消→terminal | 原生 requestId/review 候选 revision+digest |
| `terminal` | 合同对应最终验收 accepted，或取消/失败/被替代 | 新建 Todo 或显式 reopen 新合同 | 保留全部 Job 与验收历史，不删除 |

状态迁移的硬规则：

1. Todo 状态只能由 Job/Step、验收、依赖和人工事实**投影**得到，调用方不能直接写入任意执行状态。
2. 任一 Todo 至少有一个未终结绑定 Job 时，不得进入 terminal。
3. `auto_advance` 不是 Todo 完成条件；它只决定下一步是否释放。最终是否 completed 仍由原生门禁和验收决定。
4. `task_review(changes_requested)` 使当前合同回到可返工状态；旧结果版本保留在 acceptance history，不覆盖。
5. Todo 删除是软删除/墓碑：保留审计与 Job 历史；活动 Job 未终止时拒绝物理删除。
6. 历史 Job 与已通过 Step 的 `todoId` 永不重新分配给另一个目标。

### 3.4 与 StepGatesConfig / StepSubmitMode / atomicTaskId / BusinessAcceptance 的 1:1 映射

| Todo 字段 | 原生落点 | 转换规则 |
| --- | --- | --- |
| `todoId` | 横向 `LedgerJob.asyncTodoId?`；纵向 `LedgerJob.asyncTodoQueueId?` + `StepRecord.asyncTodoId?` | 横向新 Job 绑定一个 Todo；纵向一个队列 Job 绑定 queueId、每个 Step 绑定自己的 Todo；返工均保持 |
| `goal` | 新 Step 可选 `goal`；Job `purpose` 仅保留短语义 | Step prompt 使用本步 goal；不得把整批后续目标注入 executor |
| `acceptance.criteria` | 本步验收契约、终态 Todo Snapshot、`execution_review.note` 的参照 | 不新增 acceptance 状态枚举；结果写 `BusinessAcceptance` |
| `acceptance.requiredArtifacts` | `StepWorkflowStep.requiredArtifacts` | 确定性 artifact 校验；原子任务时从冻结 outputs 推导，不重复声明 |
| `gates.script` | `StepGatesConfig.script` | 原样映射；`atomicTaskId` 时叠加预冻结可信 runner，禁止 worker 自报通过 |
| `gates.checklist` | `StepGatesConfig.checklist` | 原样映射；checker 复用既有盲审会话 |
| `gates.rubric` | `StepGatesConfig.rubric` | 原样映射；默认 observe；原子任务 rubric 可提供默认 dimensions/threshold |
| `gates.humanGate` | `StepGatesConfig.humanGate` | 按 3.5 推导；person 出口必须为 true，auto_advance 不得绕过 true |
| `submitMode` | `StepDefinition.submitMode` | 仅 `turn_end/ticket_submit`；默认 turn_end |
| `atomicTaskId` | 新 `StepWorkflowStep.atomicTaskId` + 新 `atomicTaskFreeze?` | 只传 id；网关在 prepare 前逐个加载、校验、冻结；调用方不得提供 freeze |
| `dependsOn` | 会话 Todo DAG；纵向编译时映射前一步 | 横向可多依赖；纵向仍编译为线性链 |
| `advancePolicy='coordinator'` | 人工关默认 false + 整单 `BusinessAcceptance` | 自动门禁过后等待主对话验收，不自动 terminal |
| `advancePolicy='auto_advance'` | 自动门禁过后释放下一项 | 只释放已声明下一步；最终 coordinator 验收仍默认保留 |
| `advancePolicy='person'` | `humanGate:true` + 工作台 person | 只允许认证页面/relay 注入 person；RPC coach 不可代批 |
| `BusinessAcceptance` | 原样复用 | 必须绑定 current completed attempt/resultRevision/resultDigest；通知 ack 不能替代 |

### 3.5 默认推导真值表

“Todo 默认主对话验收”与“原生 Step 默认 humanGate=true”并不矛盾：前者是**整单业务出口**，后者是**单步人工关口**。默认关闭单步人工关口，保留整单 coordinator 验收。

| 条件 | submitMode | script/checklist/rubric | humanGate | 整单出口 | 说明 |
| --- | --- | --- | --- | --- | --- |
| 仅 goal + 自动验收标准 | turn_end | 未配置 | false | coordinator | 主对话对照 goal 与标准写 BusinessAcceptance |
| 仅 goal，无标准 | turn_end | 未配置 | false | coordinator | 标准由 `goal` 派生为可检查描述，并在派单回执中显式显示“默认目标验收” |
| 显式 checklist | turn_end | checklist 存在 | false | coordinator | checker 独立复审后仍由主对话终验 |
| 显式 rubric block | turn_end | rubric block | false | coordinator | 未达阈值局部返工；超限 blocked |
| `ticket_submit` | ticket_submit | 按配置 | false | coordinator | 必填自查/意见未清不得进入 checking |
| `advancePolicy=auto_advance` | turn_end | 按配置 | false | auto_advance | 过门禁释放下一项，不跳过最终验收 |
| `advancePolicy=person` | 按输入 | 按配置 | true | person | 工作台放行；不得由 auto_advance 覆盖 |
| `gates.humanGate=true` + auto_advance | 拒绝 | — | — | — | 400，不静默降级 |
| atomicTask，package 有 script | turn_end | 冻结 runner | false | coordinator | 网关实测，worker receipt 不能覆盖 |
| atomicTask，package 有 rubric | turn_end | 冻结 rubric | false | coordinator | rubric enforcement/threshold 来自冻结 spec |
| atomicTask 无 script/rubric | turn_end | 未配置 | false | coordinator | 仍保留 goal 与 outputs 产物校验 |

补充不变量：

- 明确配置的 `humanGate:true` 永远优先于“默认 false”；不能为了自动推进而吞掉它。
- `advancePolicy='person'` 与未配置 humanGate 组合时补 true；与显式 false 组合时拒绝。
- `atomicTask.gates.script.required === false` 是 observe 语义：失败记录 warning，不阻断解锁；但**未测量或完整性失败不是 observe 失败**，必须 fail-closed。
- Todo 的 `acceptance.allowHumanOverride` 不授予跳过脚本/checklist 的权限；v1 仅允许工作台通过原生 `recover_takeover_pass` 补齐冻结产物，且必须留下 person 回执。

### 3.6 JSON 与 SQLite 存储

#### JSON

`LedgerState` 增加可选字段：

```ts
asyncTodos?: Record<string, AsyncTodoBoard>; // key = originSessionId
```

`LedgerJob` 增加可选 `asyncTodoId?: string`（横向）与 `asyncTodoQueueId?: string`（纵向）；`StepDefinition/StepRecord` 增加可选 `asyncTodoId?: string`；`LedgerAttempt` 增加可选 `asyncTodoId?: string`，用于事件与通知归因。所有旧文件缺字段时按空集合读取，不重写历史文件。

#### SQLite

新增 `ledger_async_todos` 表，由 `GATEWAY_TABLES` 驱动 DDL 与 row codec：

| 列 | 类型 | 用途 |
| --- | --- | --- |
| `origin_session_id` | TEXT PK | 板归属 |
| `board_revision` | INTEGER | CAS 版本 |
| `updated_at` | TEXT | 空闲与列表排序 |
| `board_json` | TEXT | 完整无损板投影 |
| `ord` | INTEGER | 稳定枚举 |
| `archived_at` | TEXT NULL | 可选冷板标记；活动板必须 hot |

索引：`idx_ledger_async_todos_hot(origin_session_id) WHERE archived_at IS NULL`。

`LedgerDelta` 增加 `asyncTodosChanged` 与 `asyncTodos: Record<string, AsyncTodoBoard>`；`persistDelta()` 仅 upsert 变化的 origin。`loadLedgerState()`、migrate、verify、export-json 必须读回同一表。

迁移兼容：

1. 旧 JSON → 新 JSON：无 Todo 字段即空板，版本仍为 `LedgerState.version=1`。
2. 旧 SQLite → 新 SQLite：启动时 `CREATE TABLE IF NOT EXISTS`，无需改 `SQLITE_SCHEMA_VERSION=1`；旧库无行即空板。
3. 新 SQLite → 旧版本：旧版本忽略未知表，但会忽略 Todo 数据；因此部署必须“先备份、先升级、再启用 Todo”，不允许未记录降级。
4. 事件使用既有 `LedgerEvent.sequence` 单调序号；Todo 板事件使用保留 `jobId='async-todo:<originSessionId>'`，不伪造 Job。工作台增量扫描必须显式排除该伪 jobId。
5. CAS 在同一 SQLite 事务内完成：`UPDATE ... WHERE origin_session_id=? AND board_revision=?`，影响行数不为 1 即 409；JSON 模式在单写者持久化前比较版本。禁止“先读、异步等待、再无条件覆盖”。

---

## 4. 横向编排：会话异步 Todos、唤醒快照与 Async Watchdog

### 4.1 创建、派单与 `todoId ↔ jobId`

```text
todo.upsert → active / parked_waiting
     │
     │ coordinator 或 auto_advance 判定可派单
     ▼
prepareAsyncDispatch(todoId, expectedTodoRevision)
     │ 校验依赖、目标、合同、权限、整批原子任务
     ▼
Ledger 事务：冻结 contractDigest + 创建 Job/Steps + 双向绑定
     │
     ▼
远端执行 → 原生 Step 门禁 → 结果版本
     │
     ├─ changes_requested → 同 Job 新 attempt → 仍绑定同 Todo
     ├─ accepted → 若所有合同完成 → terminal
     └─ failed/canceled → terminal 或新 Todo replaces
```

绑定不变量：

1. `TodoItem.jobs[].jobId` 与 `LedgerJob.asyncTodoId` 在同一事务写入，不允许半绑定。
2. 一个活动 Job 同一时间只接受一个 `asyncTodoId`；继续、返工、恢复不得换绑。
3. 一个 Todo 可有历史 Job 列表，但同一合同只有一个 active Job link；重试优先原 Job，另开 Job 必须显式 replaces 并保留历史。
4. 派单使用 `clientRequestId` 幂等；重放必须返回相同 Job/Attempt，不重复扣减波次或创建绑定。
5. 依赖完成指被依赖 Todo 已 terminal 且 `terminalReason='accepted'`；failed/canceled 不满足依赖，除非主管显式改依赖。
6. 同一 Todo 的合同冻结后，goal、验收、门禁、atomicTaskId 不可改；需要新目标时创建新 Todo 并用 `replacesTodoId` 关联。
7. `caseId` 只做分组与权限过滤；不带 caseId 的 Todo 同样可派单、验收、恢复。

### 4.2 `wakePolicy` 语义与并发边界

| 字段 | 语义 | 不允许的解释 |
| --- | --- | --- |
| `notifyOnTerminal` | 原生终态通知是否附带 Todo Snapshot | 关闭后仍保留终态通知，不吞业务结果 |
| `nudgeWhenIdle` | 是否允许 Watchdog 在长期静默时轻推 | 不等于周期轮询或自动派单授权 |
| `quietGraceMs` | 从最近有效活动开始的静默宽限 | 不在 Job 在跑时提前轻推 |
| `maxNudges` | 同一 quiet epoch 的轻推上限 | 重启不重置；换 epoch 必须有新事实 |

并发边界：

- 横向不同 Todo 可并行派给不同 Job/工位；是否超过目标容量由既有容量与路由层决定，Todo 不自建第二套限流器。
- 同一 Todo 的派单、取消、验收通过 CAS 串行化；冲突返回 409 与最新 boardRevision。
- Watchdog 只入队提醒，不直接派单；它无法绕过主管的派单授权。
- 同会话通知复用 `SessionDelivery` FIFO；`steer` 仅用于原生 process request 等既有高优先级路径，Todo Watchdog 使用 `queue` + notice，不抢占正在执行的宿主回合。

### 4.3 唤醒帧 `Todo Snapshot`

原生 `RemoteAgentNotice` 增加**运行时可选字段** `asyncTodoSnapshot?: TodoSnapshot`；`formatNotice()` 在既有正文后、定位信息前渲染一个紧凑块。旧 notice 不重写，因此历史消息字节保持不变。

格式示例：

```text
[Async Todo Snapshot · board r18]
active 2 · parked_waiting 1 · blocked_human 1 · terminal 3
- t-102 “实现登录页” [awaiting_acceptance] job=<jobId> step 2/3
  目标：完成登录页并通过可访问性检查
- t-103 “接入审计日志” [dispatchable] 依赖已满足
- t-104 “确认发布窗口” [human] 需工作台人工放行
（另有 2 项未展开；完整列表请调用 todo_list）
```

硬限制：

1. **整个 Snapshot JSON ≤ 12KiB UTF-8**；超出时按优先级裁剪并设置 `truncated/omittedCount`，绝不截断 JSON 字节造成坏帧。
2. 最多展示 20 项；单项 `title ≤ 80` 码点、`goalPreview ≤ 160` 码点、`dependsOn ≤ 8` 个；ID 只展示必要前缀，完整值通过 `todo_list` 获取。
3. 排序：blocked_human → awaiting_acceptance → dispatchable → waiting_dependency → done；同级按 order、updatedAt。
4. 不包含 prompt、完整验收文件、产物正文、工具参数、宿主凭据、token、绝对路径或完整模型配置。
5. 复用 `redactEventText()` 的凭据形态与 `workbenchPreview()` 的单行思路，新增专属 `redactTodoText()`；先脱敏再按 UTF-8 预算裁剪。
6. Snapshot 是**某一 boardRevision 的一致性投影**；生成后不随账本原地变化。
7. `SessionDelivery` 合并批次仍以 `formatMergedBatchText()` 的最终 UTF-8 ≤ `MAX_BATCH_BYTES`（200KiB）为准；12KiB 是 Snapshot 自己的上限，不替代批次上限。

### 4.4 Async Todo Watchdog 状态机

在 `reconcile()` 增加独立 phase：

```ts
await this.runReconcilePhase('asyncTodoWatchdog',
  () => this.reconcileAsyncTodoWatchdog(), phaseTimeoutMs);
```

位置：`advanceStepJobs` 与 `enqueueNotices` 之后、`reconcileSessions` 之前。它不得依赖前序 phase 全部成功，也不得阻塞会话投递。

```text
idle
  → scan：找到有可执行/待验收 Todo 且静默超宽限的 origin
  → suppress：任一在跑、待人工、FIFO 阻塞、宿主忙/未知、已达上限
  → arm：持久化 quietSince + epoch + candidate signature
  → enqueue：queue notice + Snapshot + 确定性 messageId
  → delivered：仅记录宿主 accepted，不声称已读
  → cooldown：等待下一次 quietGraceMs
  → circuit_open：nudgesInEpoch >= maxNudges，停止本 epoch
```

触发必须同时满足：

1. 有已绑定宿主会话；`SessionDeliveryStore.healthy`。
2. `SessionDelivery.blockedHeadError('owner', origin)` 为空。不得使用“历史上有 unknown 就永久阻塞”的粗粒度 `getBindingStatus().blocked` 作为唯一判据。
3. 本 origin 没有 `executionStatus ∈ {submitted, working, input_required, auth_required}` 的 Job，也没有 in-flight/unresolved attempt；已 completed 但未验收的 Job 不算在跑。
4. 没有 pending process request、awaiting_approval 或 blocked Step。
5. 至少一个 Todo 为 `dispatchable` 或 `awaiting_acceptance`。
6. 静默时间同时满足：`now - board.updatedAt >= quietGraceMs` 且 `now - lastNudgeAt >= quietGraceMs`（若有）。
7. 宿主状态若可查询，必须明确 idle；查询失败/未知时** suppress **，不得猜空闲后盲推。
8. 尚未达到 `maxNudges`。

防误触发：

- `quiet epoch` 由真实活动推进：Job 状态/结果变化、验收、Todo 编辑、person 决定、宿主活动。心跳和 reconcile 自身不推进 epoch。
- `messageId = 'async-todo:' + sha256(sourceId, origin, epoch, candidateSignature)`。重复 reconcile 不重复入队。
- 一次轻推聚合该 origin 的最多 20 项，不为每个 Todo 单独推一条。
- `maxNudges=3` 后进入 `circuit_open`，只有新业务事实开启新 epoch 才重置；进程重启不得重置计数。
- Watchdog 异常只记录 phase 指标，不修改 Todo 生命周期，不触发自动派单。

---

## 5. 纵向编排：同会话渐进式待办队列

### 5.1 `TodoItem[] → StepDefinition[]` 确定性编译

`task_dispatch` 新增可选 `todos`；服务端按输入顺序编译，不依赖模型现场生成 workflow。

```text
todos[]
  → 校验每项 schema、目标、依赖、atomicTaskId、门禁与预算
  → 拒绝空数组、重复 todoId、自依赖、环、未知依赖
  → 为每项生成稳定 stepId = `todo-${todoId}`（长度上限内哈希）
  → StepDefinition[k].dependsOn = [StepDefinition[k-1].stepId]
  → prepareStepWorkflow() 复验线性链
  → ledger.prepare() 原子创建 Job + 全部 StepRecords + 初始 executor attempt
  → 仅向远端发送 Step 1 prompt
```

新增字段必须最小化：

- `StepDefinition.goal?: string`
- `StepDefinition.asyncTodoId?: string`
- `StepRecord` 对应可选字段
- `StepWorkflowStep.goal?: string`、`atomicTaskId?: string`
- `StepWorkflowStep.atomicTaskFreeze?: AtomicTaskFreeze`（**仅网关生成**）
- `LedgerJob.asyncTodoId?: string` 用于横向单 Todo Job；纵向队列 Job 使用 `asyncTodoQueueId?: string`，各 Step 自己的 `asyncTodoId` 指向队列项，避免一个 Job 被迫绑定多个 todoId

纵向队列整体属于一个“队列 Job”，最终 Job completed 仅表示所有 Step passed。默认 `coordinator` / `auto_advance` 模式下，每一项 Todo 的业务验收由主管在整单交付结果上逐项记录；`person` 模式使用原生 Step human receipt 作为该项人工放行事实。不得把“Job completed”直接等同于“所有 Todo accepted”。

为兼容既有 `JobLedger.acceptance()` 的 **current completed attempt** 限制，v1 采用“整单聚合交付”而不新增第二套验收账本：

1. 最后一项 Step passed 后、整单终态通知前，`finalizeStepJobDelivery()` 将各 passed Step 的 `frozenArtifacts` 按 `(path,digest)` 去重聚合，写入当前 completed attempt 的只读交付快照。
2. 聚合结果使用新的 `resultRevision = queue-<jobId>-r1` 与由 ledger 计算的 `resultDigest`；该 attempt 之前的 evaluator/checker 结果按既有 `resultHistory` 规则保留，绝不改写前序 StepRecord。
3. 默认模式下每个 Todo 的 `async_todo_review` 都绑定这个最终 attempt/revision/digest，并通过 `BusinessAcceptance.asyncTodoId?` 标识具体队列项；该字段仅为可选归因，不增加 reviewStatus 枚举。
4. `person` 模式的中途 Step 人工关使用原生 `StepGateReceipts.human`，不冒充整单 BusinessAcceptance；所有模式未到最终交付时都不得 terminal。
5. 聚合、验收与通知按同一 Job 版本串行化；终态通知必须能读到已冻结的聚合交付版本。

### 5.2 原子任务桥接与防篡改预冻结

对每个带 `atomicTaskId` 的 Step：

1. 在 `ledger.prepare()` 前，以该 Step 的目标 cwd 调用既有 `loadAtomicTaskSpec()`。
2. 校验 package id、路径、rubric 与 scriptGate；任一失败则**整批零 Job、零 Attempt**。
3. 将返回的 `AtomicTaskFreeze` 写入服务端生成的 workflow step；digest 纳入 workflow/Job 审计。
4. 调用方传入 `atomicTask`、`atomicTaskFreeze`、绝对 runner、任意 `scriptGate` 一律 400。
5. Step `script` 使用一个内部保留 check id（如 `$atomicTask:<id>`），由网关 adapter 调用 `runAtomicTaskScriptGate()`，不能走 worker 回执通道。
6. 只有 `scriptGate.runnableAtSubmit===true` 才执行；执行前重新 realpath + sha256 校验冻结文件；失败产生 `script-gate-integrity`，不运行任何命令。
7. 网关回执按 attemptId 持久化并去重；`ok:true` → `gate_pass`，`ok:false` → `gate_bounce` 并附脱敏反馈。非零退出、超时、占位符不可解析均不降级为 worker 自报。
8. `runnableAtSubmit:false` 在纵向 v1 中视为**未建立可信脚本门禁**：若 required，不得解锁；若 `required:false`，记录 observe warning。不得偷偷退回三通道 worker receipt。
9. 原子 rubric 的 dimensions/enforcement/threshold 从冻结 rubric 推导；若 package 与 Todo 显式配置冲突，prepare 前拒绝，不临时选一个。
10. `suggestedNextSteps` 不参与纵向队列解锁。队列下一步只来自主管声明并冻结的 `todos[]`，避免原子包偷偷添加工作。

### 5.3 渐进披露 Prompt

`prepareStepWorkflow()` 的首步构造与 `driveExecutorTurn()` 的后续步骤统一按以下优先级加载本步正文：

```text
step.goal（Todo 编译器生成，含本步验收标准）
  > step.promptTemplate（既有受信工作流）
  > stepRuntime.basePrompt（既有兼容路径）
```

`buildStepDispatchPrompt()` 保持既有结构，增加 `asyncTodoId` 与索引展示；**绝不**传入后续 Todo 数组。

```text
你现在正在执行队列中的第 k/N 项（stepId=...，todoId=...）。
【本步目标】
<本步 goal>
【本步验收标准】
<criteria；原子任务时包含冻结 outputs/rubric 摘要>
【本步门禁】
script: ...；checklist: ...；rubric: ...；humanGate: ...
【交卷方式】
turn_end：完成本步后结束本轮，由网关启动门禁。
ticket_submit：先 ticket_show，逐项 ticket_self_check，处理意见后 ticket_submit。
【前序冻结产物】
<只有本步声明 injectArtifactsFrom 的产物 path/digest>
只完成当前这一步，然后结束本轮；后续步骤尚未披露。
```

Checklist/rubric prompt 继续复用 `buildCheckerPrompt()` / `buildEvaluatorPrompt()`，只接收当前步产物和标准。`buildReworkPrompt()` 只接收当前步脱敏反馈，不披露其他项。

### 5.4 退回、自修与 blocked 接管

| 原生事件 | 纵向队列动作 | 是否回投主管 |
| --- | --- | --- |
| script/checklist/rubric bounce 未超限 | 同 executor/checker 会话局部返工，重新过本步门禁 | 否 |
| `ticket_submit` 未完成 | `recordStepRework()` 同会话提醒，默认 3 次预算 | 否，超限才回投 |
| rubric observe 失败 | 记 warning，继续门禁漏斗 | 否 |
| Step blocked：超限/session_lost/gate_error | 保持 blocked，等待 retry/reset_session/takeover_pass | 是，携带 Snapshot 与阻塞原因 |
| humanGate awaiting_approval | 等待工作台 person | 是，但不得由 coach 代决 |
| `ask_user_question` §5.4 | 保持 pending process request | 是，只能 person 回答 |
| 当前 Step passed | 自动解锁下一步并同会话续发 | 否 |
| 全部 Step passed | 折叠 completed，整单终态通知 | 是，携带最终 Snapshot 供逐项验收 |

恢复动作继续调用 `recoverBlockedStep()` / `rollbackStepTo()`；不新增“强制跳过”接口。

### 5.5 运行中动态增删未解锁待办与版本 CAS

允许：

- 仅追加到队尾，且所有已存在 Step 都已 passed，或新项插在最后一个 `locked` 项之后。
- 删除从未解锁、未被任何 Step/Attempt/Ticket 引用的 `locked` 尾部项。
- 修改尚未解锁且未冻结的后续项 goal/门禁，但必须增加队列 revision 并重新计算审计摘要。

禁止：

- 修改 running/checking/awaiting_approval/blocked/passed 项。
- 删除有 Ticket 自检、退修项、Attempt 或产物引用的项。
- 重排、插入到当前项之前、把 cancelled 项复活为 passed。
- 复用已删除 todoId/stepId。

CAS 流程：

```text
request(expectedBoardRevision, expectedJobVersion, queueRevision)
  → SQLite 事务读最新 Job/Board
  → 重验 locked 尾部、引用、线性链、原子任务预检
  → UPDATE ledger_jobs SET ... WHERE job_id=? AND job_version=?
  → UPDATE ledger_async_todos ... WHERE origin=? AND board_revision=?
  → 追加 step.appended / step.removed / step.contract_changed 事件
  → 任一影响行数不为 1：整笔 rollback，返回 409
```

动态追加不修改初始 `workflowRef.digest`；该 digest 继续描述初始冻结声明，追加事实由独立事件和新 `queueRevision` 描述，避免篡改“初始合同”的历史含义。

---

## 6. 接口面、安全红线与跨仓协同

### 6.1 私有网关 RPC 增量

新增方法只注册在私有路由分派与类型中，**不加入 `REMOTE_AGENT_METHODS`、`capabilities` 或 manifest metadata**。

| 方法 | 参数摘要 | 返回 | 权限 |
| --- | --- | --- | --- |
| `async_todo_upsert` | origin, items[1..50], expectedBoardRevision?, clientRequestId | boardRevision, items | 本 origin coach；禁止 person 身份声明 |
| `async_todo_list` | origin, lifecycle?, caseId?, limit≤100, offset | Todo 摘要 + boardRevision | 本 origin |
| `async_todo_get` | origin, todoId | Todo + Job 原生状态 + 验收历史 | 本 origin |
| `async_todo_delete` | origin, todoId, expectedBoardRevision | 墓碑 + revision | 活动 Job 存在时 409 |
| `async_todo_dispatch` | origin, todoId 或 todoIds[], targetId?, expectedBoardRevision, clientRequestId | LedgerJobView + todoBindings | 复用 execution_submit 全部预检与路由 |
| `async_todo_review` | origin, todoId, jobId, reviewStatus, note, attempt/revision/digest? | BusinessAcceptance | 仅 coach；person 仍走工作台 |

`async_todo_dispatch` 的纵向形态接受 `todos: TodoItemInput[]`；`task_dispatch` 只是它的 Layer B 封装。单 Todo 横向形态生成一个隐式 Step 或保持旧单步 Job，由 `纵向队列` 开关区分；v1 推荐统一编译为单 Step，以复用门禁而不改变旧 `execution_submit` 的默认行为。

### 6.2 Layer B 工具增量与精确参数

保留现有 11 个工具名称与行为，新增 2 个 opt-in 工具；`COORDINATOR_TOOL_NAMES` 由 11 变为 13。`task_dispatch` 新增互斥可选字段：

```ts
todo?: TodoItemInput;
todos?: TodoItemInput[]; // 2..50，纵向队列
```

`todo` 与 `todos` 同时出现返回参数错误；`prompt` 在 Todo 模式下改为可选，但每个 Todo 必须有自己的 goal。既有非 Todo 调用保持 `prompt` 必填。

新工具：

```ts
{
  name: 'todo_list',
  description: '列出当前主会话的异步 Todo、原生 Job/Step 状态与验收状态；不派单、不唤醒。',
  parameters: {
    lifecycle: { type: 'string', enum: ['active','parked_waiting','blocked_human','terminal'] },
    caseId: { type: 'string', maxLength: 512 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
    offset: { type: 'integer', minimum: 0 },
  },
  required: [],
}

{
  name: 'todo_update',
  description: '在当前会话创建、修改或删除未解锁 Todo；expectedBoardRevision 冲突返回 409。',
  parameters: {
    items: {
      type: 'array', maxItems: 50,
      items: {
        type: 'object', properties: {
          todoId: { type: 'string', maxLength: 512 },
          title: { type: 'string', maxLength: 200 },
          goal: { type: 'string', maxLength: 4000 },
          caseId: { type: 'string', maxLength: 512 },
          dependsOn: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 512 } },
          advancePolicy: { type: 'string', enum: ['coordinator','auto_advance','person'] },
          submitMode: { type: 'string', enum: ['turn_end','ticket_submit'] },
          atomicTaskId: { type: 'string', maxLength: 128 },
          order: { type: 'integer', minimum: 0, maximum: 1000000 },
          delete: { type: 'boolean' },
        },
        required: ['goal'],
      },
    },
    expectedBoardRevision: { type: 'integer', minimum: 0 },
    clientRequestId: { type: 'string', maxLength: 512 },
  },
  required: ['items'],
}
```

`task_dispatch` 返回新增 `todoBindings: [{todoId, jobId, stepId?}]`；`task_get` 增加可选 `asyncTodo`；`task_review` 增加可选 `todoId`，缺省时若 Job 唯一绑定 Todo 则自动补齐，多绑定时拒绝猜选。

三端同构：native `index.ts`、HTTP MCP `review.ts`、stdio `review-mcp.ts` 都从同一 spec 生成。执行中的 A2A 子会话仍被 `runCoordinator` 的现有守卫拒绝。

### 6.3 `@deepseek-ai/dsh-tools` 五条值 Schema DSL 硬约束

以 `coordinator-spec.ts::coordinatorDshParameters()` 与 `packages/dsh-plugin/test/coordinator-tools.test.mjs` 的递归白名单测试为唯一真源。新增嵌套 Todo 参数必须遵守：

1. **白名单键**：公共注解仅 `description/title/default/examples`；按 type 只允许 `type/enum/const`、array 的 `items`、object 的 `properties/additionalProperties`，以及属性表节点的 `required`。
2. **禁止 JSON Schema bounds**：DSH 参数中不得出现 `minLength/maxLength/minimum/maximum/minItems/maxItems`；这些只留在 MCP schema 与 `validateCoordinatorArguments()` 执行期校验。
3. **required 只能是 true**：只有必填属性表节点写 `required:true`；可选字段与 `array.items` 必须完全省略，不能写 false。
4. **object 必须显式 additionalProperties**：有 properties 写 false；无 properties 的开放对象写 true。
5. **禁止 JSON Schema 嵌套 required 数组**：DSH 值 Schema 用属性节点 required:true 表达，不输出 `required:string[]`。

拟生成的 DSH 形态示例：

```ts
todos: {
  type: 'array',
  description: '同一子智能体的有序渐进式待办，2..50 项。',
  items: {
    type: 'object',
    description: '一项 Todo。',
    properties: {
      goal: { type: 'string', description: '本步目标。', required: true },
      todoId: { type: 'string', description: '稳定 Todo ID。' },
      dependsOn: {
        type: 'array', description: '会话层依赖。',
        items: { type: 'string', description: 'Todo ID。' },
      },
    },
    additionalProperties: false,
  },
}
```

边界（2..50、goal 4000 码点、数组长度）在 MCP JSON Schema 与执行期验证中强制；DSH 参数描述可写明，但不 emit bounds。上线前必须用真实 `@deepseek-ai/dsh-tools::defineTool()` 对全部 13 个工具做激活测试。

### 6.4 `/manifest <= 251,808 bytes` 零增量证明

**证明策略不是“压缩到刚好更小”，而是让新能力完全不进入 manifest 输入。**

- 基线：`buildGatewayServiceManifest(36814)` = **251,804 bytes**（`changelog/2026-12-09.md` 记录，当前 HEAD `814555e5` 未改方法表）。
- `buildGatewayServiceManifest()` 的 `capabilities = Object.keys(REMOTE_AGENT_METHODS)`，`methods = REMOTE_AGENT_METHODS`，metadata 也只从既有三个方法表生成。
- v1 不向 `REMOTE_AGENT_METHODS`、`TARGET_METHODS`、`DISCOVERY_METHODS`、`EXEMPLAR_METHODS`、`TICKET_METHODS`、`HANDOFF_METHODS` 添加任何键；不修改任何既有 descriptor。
- 私有 `async_todo_*` 由 `invokeMethod()` 的独立分支处理，允许本机已认证的 Layer B/Workbench 调用；不出现在 DreamMate 节点公开目录。
- 新增 TypeScript interface、JSON 存储字段、REST/SSE 事件名均不经过 manifest 序列化。
- 因此：

```text
manifestBytes(v1)
  = byteLength(JSON.stringify(buildGatewayServiceManifest(36814)))
  = byteLength(JSON.stringify(buildGatewayServiceManifest(814555e5)))
  = 251,804
  <= 251,808
增量 = 0 bytes
```

门禁：实施 PR 必须同时断言 `=== 251_804` 与 `<= 251_808`；任何 descriptor 改动导致不等即失败，不允许用“仍小于红线”掩盖零增量破坏。

### 6.5 `:36814` Workbench REST / SSE 增量

只读 REST：

- `GET /workbench/todos?originSessionId=&lifecycle=&caseId=&limit=&offset=`
- `GET /workbench/todos/:todoId?originSessionId=`
- 返回 Todo 与绑定 Job/Step 的只读投影，不返回完整 prompt 或宿主凭据。

受控写操作：

- Todo 的计划编辑走 Layer B 私有 RPC，不新增浏览器人工写路由。
- `person` 放行继续使用既有 `/workbench/tasks/:jobId/steps/:stepId/decide` 与 `/recover`，以及原生 process-request answers 路由。
- 所有 Todo 读取必须先应用 `workbenchAllowedOrigins()`；`allowedOrigins:[]` 返回空，不得回退为全部。
- 非本 origin 的 todoId 返回 404，避免存在性泄漏。

SSE：

- `WorkbenchEventName` 增加 `todo_updated`。
- payload 仅含 `originSessionId/boardRevision/todoId/lifecycle/readiness/jobId?` 与必要计数，不含目标正文。
- `matchesWorkbenchEventFilter()` 先检查事件自身 origin 白名单；祖先 origin 不得扩大白名单。
- `WorkbenchEventHub` 的 200 条 ring buffer 与 `resync_required` 行为保持不变；断线后以 REST 重投影为准。

### 6.6 与 `dsh-superagent :3082`、宿主 `/goal` 的协同

职责矩阵：

| 事项 | 宿主 `/goal` / `:3082` | 1ACP |
| --- | --- | --- |
| 用户目标语义 | 解释、澄清、维护对话 | 不替代 |
| 动态计划 | 可调用 `todo_update` 编辑 | 持久化、CAS、审计 |
| 派单 | 通过 `task_dispatch` 授权目标与范围 | 预检、冻结、执行、门禁 |
| 门禁 | 不复制实现 | script/checklist/rubric/humanGate |
| 唤醒 | 空闲态接收 `[A2A任务通知]` / Snapshot | FIFO 可靠投递与 Watchdog |
| 验收 | 主对话对照 goal 决策 | 记录版本绑定 BusinessAcceptance |
| 人工 | 页面/受信中继呈现给人 | person 硬守卫与审计 |

协同要求：

1. 宿主不得在异步模式下为等待 A2A 而持续 Stop-Hook 续跑。
2. 宿主收到通知后先 `task_get`/`todo_get` 获取真源，再验收；不能仅凭 Snapshot 的预览做最终决定。
3. `SessionDelivery.accepted` 只说明宿主入队；宿主消费后按既有 ack 机制处理，Todo 不伪造已读。
4. `:3082` 页面继续通过 `:36814` 受信 relay 访问；不得把工作台 bearer 或 relay secret 下发执行者。
5. 宿主旧版本不认识 Todo 工具时，功能开关关闭，既有 11 工具与单步派单完全可用。

---

## 7. 分阶段 PR 实施计划、风险与对抗性验收测试矩阵

### 7.1 三绿与真机验证铁律

每个切片交付前必须同时满足：

1. 实现者自检与新增单测全绿；
2. `checks/l1-gate.mjs` 退出码 0，JSON 摘要真实存在；
3. 独立异模型只读 CR 无未关闭 MUST，必需 CI 成功。

开发分支先在隔离 worktree 完成真实宿主端到端验证，再进入合 `main` 流程。文档 PR 本身不修改源码，不声称上述三绿已经执行。

### 7.2 PR-A：Todo 账本、CAS 与兼容存储

**文件范围**

- 新增 `packages/service/src/execution/async-todo.ts`
- 修改 `packages/service/src/execution/ledger.ts`
- 修改 `packages/service/src/a2a/gateway-storage.ts`
- 修改 `packages/service/src/a2a/gateway-storage-sqlite.ts`
- 修改 `packages/service/src/a2a/sqlite-schema.ts`
- 修改 `packages/service/src/a2a/sqlite-migration.ts`
- 新增对应 ledger/storage 测试

**核心不变量**：四态只由事实投影；同事务双向绑定；CAS 冲突整笔回滚；旧 JSON/SQLite 无损读取；migrate/verify/export 往返字节等价。

**验收**：旧账本 fixture 全绿；并发 20 个 writer 仅一个 CAS 成功；SQLite 写失败不留下内存脏板；无 Todo 时 manifest 仍 251,804。

### 7.3 PR-B：纵向编译器、原子任务桥接与动态队尾

**文件范围**

- 修改 `packages/service/src/execution/step-orchestration.ts`
- 修改 `packages/service/src/execution/step-driver.ts`
- 修改 `packages/service/src/rsi/engine.ts`
- 修改 `packages/service/src/a2a/gateway.ts`（仅 submit/step adapter/私有分支）
- 新增 compiler、atomic-step、动态追加测试

**核心不变量**：只披露当前步；所有原子任务整批预冻结；worker 不能伪造 freeze；passed 不可改；动态追加仅 locked 队尾；线性链与预算不变。

**验收**：N=1..50 确定性编译；N+1 目标不出现在第 k 步 prompt；篡改脚本/包/回执均 fail-closed；运行中 CAS 冲突不产生半步状态。

### 7.4 PR-C：横向 RPC、Layer B 13 工具与 Todo Snapshot

**文件范围**

- 修改 `packages/service/src/a2a/gateway.ts`
- 修改 `packages/service/src/a2a/notices.ts`
- 修改 `packages/dsh-plugin/src/coordinator-spec.ts`
- 修改 `packages/dsh-plugin/src/coordinator-tools.ts`
- 修改 `packages/dsh-plugin/src/index.ts`
- 修改 `packages/dsh-plugin/src/review-mcp.ts`（若共同导出需要）
- 新增 coordinator/RPC/snapshot 测试

**核心不变量**：origin 由认证注入；11 个旧工具行为不变；13 个 DSH 工具全部通过真实 defineTool；manifest 零增量；Snapshot ≤12KiB 且脱敏；重复唤醒幂等。

**验收**：native/HTTP MCP/stdio MCP 同参同果；执行者子会话调用 403；13 工具 DSL 递归白名单通过；`manifest === 251804`。

### 7.5 PR-D：Workbench、Watchdog 与真实宿主端到端

**文件范围**

- 修改 `packages/service/src/a2a/gateway.ts`
- 修改 `packages/service/src/a2a/workbench-events.ts`
- 修改 `packages/service/src/execution/workbench.ts`
- 修改 `packages/service/workbench-ui/src/` 的只读 Todo 视图（具体组件以实施时目录为准）
- 新增 watchdog/SSE/REST/真机联调测试与当日 changelog

**核心不变量**：在跑/待人工/FIFO blocked/宿主未知均不推；maxNudges 重启不重置；SSE 不越白名单；页面 person 边界不退化；主会话空闲时可接通知。

**验收**：真实 `:3082` 主会话派多波次任务，空闲接收终态并逐项验收；真实工作台完成 person 放行；重启后队列与熔断状态恢复。

### 7.6 风险登记

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| Todo 四态被误当执行状态 | 双状态源漂移、重复调度 | 所有页面显示原生 Job/Step；编译器不读取 Todo lifecycle 决定门禁 |
| 默认 humanGate 冲突 | 每步都等人工或无人终验 | 3.5 真值表：默认单步 false、整单 coordinator；显式 true 不可绕过 |
| Watchdog 盲推 | 打扰用户、重复唤醒、FIFO 雪崩 | 严格空闲谓词 + 队列阻塞检查 + 持久 epoch/maxNudges + 未知即 suppress |
| 动态追加破坏冻结合同 | 已验收内容被偷换 | 仅 locked 队尾；初始 workflowRef 不变；CAS + 追加事件 |
| 原子任务信任降级 | worker 自造脚本通过 | 只接受 id；整批预冻结；runnable 校验；网关实测回执 |
| Manifest 越线 | 节点拒绝注册 | 新 RPC 不进公开方法表；精确 251804 断言 |
| 模型误读 Snapshot | 未验收即宣称完成 | Snapshot 标记 preview/truncated；最终从 task_get/todo_get 取真源 |
| 宿主旧版本不兼容 | 工具激活失败 | opt-in 功能开关；旧 11 工具不变；真实 defineTool 激活测试 |
| SQLite 迁移遗漏 Todo | 重启后计划丢失 | GATEWAY_TABLES 单源；migrate/verify/export 往返测试 |

### 7.7 对抗性验收测试矩阵

| ID | 攻击/故障场景 | 必须观察到的结果 |
| --- | --- | --- |
| A1 | 主会话 Stop-Hook 被禁用后接收 A2A 终态 | 空闲态收到通知与 Snapshot，无同步续跑依赖 |
| A2 | 两个并发派单绑定同一 Todo | 仅一个成功，另一个 409，无重复 Job |
| A3 | 相同 clientRequestId 重放 | 返回同 Job/Attempt，boardRevision 不重复推进 |
| A4 | Todo 依赖环、自依赖、未知依赖 | prepare 前 400，零 Job/Attempt |
| A5 | 修改已派单 Todo 的 goal/门禁 | 409；必须新建合同 |
| A6 | 同 Job 同时绑定两个 Todo | 拒绝，原绑定不变 |
| A7 | 纵向第 2 项含秘密 prompt | 第 1 步宿主请求全文不含该秘密；通过第 1 步后才出现 |
| A8 | worker 声称后续步骤已完成 | 不改变 Step 状态，不解锁 |
| A9 | worker 提交伪造 atomicTaskFreeze | 400，零孤儿 |
| A10 | 派单后修改/删除原子脚本 | gate integrity 失败，不执行、不解锁 |
| A11 | runnableAtSubmit=false 的 required gate | 不得解锁；不得退回 worker receipt |
| A12 | atomic required=false 失败 | 只记 observe warning，记录证据 |
| A13 | checker 输出“未通过”但含 PASS 字样 | 解析为 revise，不误放行 |
| A14 | rubric observe 解析失败/session_lost | 仅 evaluator 在 observe 下 warning；executor/checker 丢失必须 blocked |
| A15 | rubric block 无 threshold 且只有 score | gate_error→blocked |
| A16 | humanGate approve 用旧 revision/digest | 409/version conflict |
| A17 | RPC 自报 person 调用 step_decide/todo review | 403；只能页面/relay |
| A18 | coach 回答 kind=question | 403 `QUESTION_REQUIRES_PERSON` |
| A19 | 未完成 ticket_self_check 就 ticket_submit | 拒绝并局部打回；超预算 blocked |
| A20 | 动态修改 running/passed Step | 409，历史不变 |
| A21 | 动态追加到 locked 队尾且 CAS 成功 | 新 Step 正确锁定，后续按序解锁 |
| A22 | 动态追加与门禁通过并发 | 一个赢；输家 409，无丢失更新 |
| A23 | Watchdog 在 Job working 时扫描 | 不入队、不递增 nudge |
| A24 | Watchdog 遇 FIFO unknown/rejected 队头 | 不盲推；resolve 前保持阻塞 |
| A25 | Watchdog 宿主状态查询失败 | suppress，不猜 idle |
| A26 | 连续重启后继续静默 | nudge 计数不重置，不突破 maxNudges |
| A27 | Todo 标题/目标含 token 形态字符串 | Snapshot/SSE 均脱敏，不泄露宿主凭据 |
| A28 | 1000 项 Todo 触发通知 | Snapshot ≤12KiB，20 项上限，truncated/omittedCount 正确 |
| A29 | SessionDelivery 合并多条含 Snapshot 通知 | 最终 UTF-8 ≤200KiB，不截断 JSON |
| A30 | SSE 订阅隐藏 origin 或空 allowedOrigins | 不收到任何 Todo/task 帧 |
| A31 | SSE cursor 过期 | 发 resync_required，客户端回 REST 全量投影 |
| A32 | JSON→SQLite→JSON 往返 | Todo、Job 绑定、验收与事件序号完全一致 |
| A33 | SQLite CAS 写失败 | 内存板与磁盘均不出现半更新 |
| A34 | 13 工具真实 DSH 激活 | 0 JsonSchemaError；无 bounds/items.required/缺 additionalProperties |
| A35 | 旧 11 工具回归 | 名称、参数、返回、权限与基线一致 |
| A36 | `/manifest` | 精确 251,804 bytes，增量 0 |
| A37 | 删除带活动 Job 的 Todo | 409；终态后可软删除且历史可查 |
| A38 | auto_advance 遇显式 humanGate=true | 派单前拒绝，不静默关闭人工关 |
| A39 | 所有 Step passed 但未做业务验收 | Job completed，Todo 仍 active/awaiting_acceptance |
| A40 | 通知已 ack 但未 task_review | Todo 不 terminal；ack 与验收分离 |

### 7.8 建议三路异模型审核员重点攻防

1. **magpie/group/work**：攻击“计划态与执行态分离是否真实落地”。重点检查 3.3、3.5、5.1，寻找可能产生第二套执行状态、默认人工关被误关、Job completed 被误当 Todo accepted 的漏洞。
2. **magpie/group/deepseek-v4.1**：攻击存储与并发。重点检查 3.6、4.1、5.5、7.7 的 A2/A3/A21/A22/A32/A33，验证 JSON/SQLite CAS、事件归属、动态追加与冷热迁移没有覆盖窗口。
3. **magpie-responses/grok/grok-4.7@500k**：攻击安全边界与跨仓协同。重点检查 5.2、6.3–6.6、7.7 的 A9–A19/A24–A36，要求逐条证明原子任务不可伪造、person 不可冒充、Watchdog 不盲推、13 工具 DSL 合规、manifest 零增量。

---

## 附录 A：现码符号存在性核对清单

本文引用的核心符号均已在 `814555e5` worktree 读取：

- `cases.ts`：`CaseRecord`、`openCase`、`projectCase`、`listCases`、`caseKey`
- `case-dag.ts`：`CaseGraphState`、`CaseDagNode`、`appendCaseNode`、`assertNoCaseGraphCycle`、`assertPassedCaseNodesUnchanged`、`evaluateAutoRouteEligibility`
- `case-view.ts`：`workbenchCases`、`projectWorkbenchCaseList`、`projectWorkbenchCase`
- `step-orchestration.ts`：`StepStatus`、`StepGatesConfig`、`StepSubmitMode`、`StepGateReceipts`、`StepDecider`、`StepDefinition`、`initializeSteps`、`transitionStep`、`foldStepsToExecutionStatus`
- `step-driver.ts`：`StepDriverAdapter`、`advanceStepJob`、`buildStepDispatchPrompt`、`buildReworkPrompt`、`runDefaultScriptGate`、`decideStepApproval`、`recoverBlockedStep`、`rollbackStepTo`
- `atomic-task.ts`：`loadAtomicTaskSpec`、`atomicTaskFreezeSchema`、`atomicTaskScriptGateSchema`、`runAtomicTaskScriptGate`、`resolveAtomicTaskOutcome`、`atomicTaskInstructions`
- `ticket.ts`：`Ticket`、`TicketSelfCheck`、`pendingItems`、`pendingSelfChecks`、`unsettledMust`、`submitTicket`、`invokeTicket`
- `ticket-executor.ts`：`runExecutorTicket`
- `human-review.ts`：`HumanReviewRequest`、`decideHumanReview`、`markHumanReviewApplied`
- `process-request.ts`：`ProcessRequest`、`QUESTION_REQUIRES_PERSON`、`answerProcessRequest`、`PROCESS_REQUEST_TTL_MS`
- `ledger.ts`：`LedgerState`、`LedgerJob`、`LedgerAttempt`、`BusinessAcceptance`、`prepare`、`transitionJobStep`、`acceptance`、`mutate`
- `delegation-mirror.ts`：`projectDelegationMirror`、`toL0ExecutionStatus`
- `session-delivery.ts`：`SessionDelivery`、`SessionDeliveryStatus`、`blockedHeadError`、`resolve`、`reconcile`、`MAX_BATCH_BYTES`
- `session-hosts.ts`：`SESSION_DELIVERY_MODES`、`sessionNoticeSchema`、`messageCorrelationSchema`、`deliverSessionMessage`
- `gateway.ts`：`reconcile`、`runReconcilePhase`、`emitStepJobTerminalNoticeIfReady`、`emitStepJobProgressIfActive`、`submitExecution`、`dispatchStepCompanionTurn`、`stepAdapter`、`REMOTE_AGENT_METHODS`、`buildGatewayServiceManifest`、`methodContractViolations`、`workbenchAllowedOrigins`、`workbenchSource`、`PAGE_ONLY_ROUTES`
- `workbench-events.ts`：`WorkbenchEventHub`、`WorkbenchEventName`、`matchesWorkbenchEventFilter`
- `gateway-storage.ts`：`LedgerDelta`、`LedgerBackend`、`GatewayWrapperState`
- `gateway-storage-sqlite.ts`：`persistDelta`、`loadLedgerState`
- `sqlite-schema.ts`：`GATEWAY_TABLES`、`SQLITE_SCHEMA_VERSION`、`applyGatewaySqliteSchema`
- `sqlite-migration.ts`：`migrateJsonStateToSqlite`、`verifySqliteState`、`exportSqliteToJson`
- `coordinator-spec.ts`：`COORDINATOR_TOOLS`、`COORDINATOR_TOOL_NAMES`、`coordinatorMcpTools`、`coordinatorDshParameters`、`validateCoordinatorArguments`
- `coordinator-tools.ts`：`runCoordinatorTool`、`taskDispatch`、`taskReview`

## 附录 B：本设计明确不改变的既有契约

- `LedgerState.version` 保持 1，新增可选集合。
- `SQLITE_SCHEMA_VERSION` 保持 1，新增表使用 `IF NOT EXISTS`。
- `StepStatus` 七态、`GateStage` 三态、`StepSubmitMode` 两态不改名、不增补竞争值。
- `BusinessAcceptance.reviewStatus` 仍为 `pending/accepted/changes_requested`。
- L0 `DelegationMirror` 六态不变。
- 既有 `SessionDeliveryStatus` 与 FIFO 阻塞语义不变。
- 既有 11 个 Layer B 工具原调用不变；新增能力显式 opt-in。
- `/manifest` 仍为 251,804 bytes，不新增公开方法。
