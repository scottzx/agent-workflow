# PRD：任务拓扑与动态路由数据埋点基座（Task Topology & Routing Telemetry Foundation）

> 日期：2026-12-04
> 状态：**产品定稿 · 方案 A 已拍板（PR-T1 实现落盘中）**
> 基线：`origin/main @ dcb3c897`
> 关联文档：[同会话 Step-by-Step 强门禁编排与三伴生会话架构](./step-by-step-gated-orchestration-20261201.md) · [A2A 任务账本与执行闭环](./a2a-job-ledger-plan.md) · [A2A 工作台与人工闭环](./a2a-workbench-plan-20261117.md) · [复合智能体分阶段 PR 计划](./compound-agent-staged-pr-plan-20261127.md)
> 术语依据：[统一名词库（Glossary）](../glossary.md)

---

## 一、背景：为什么现在必须补「因果埋点」

本仓库已经具备完整的**执行事实**（`Job` / `Attempt` / `Ticket` / `Step` / `Handoff` / `Case`）与**投递事实**（`SessionDelivery` / 通知 / ack），但这些事实回答的是「**某个任务走到哪一步了**」，回答不了产品与治理层面真正需要的四个问题：

1. **一条任务是怎么长出来的？** 谁派给谁、中途打回几轮、在哪一跳从「一个人干」变成「三个人并发干」。
2. **谁在真正干活，谁在当调度？** 一个会话可能既亲自执行、又派出子任务；它到底是「执行者」还是「协调大总管」，目前只能靠人肉读日志判断。
3. **时间花在哪了？** 排队、执行、等人批、通知送达、通知确认——五个环节混在一个 `updatedAt` 里，无法归因，也无法为容量与路由策略提供依据。
4. **成本与并行到底换来了什么？** 并发派 3 个子任务是否真的比串行快，多花的 token 换来多少墙钟收益，没有任何量化口径。

**核心缺口**：现有链路缺少「**因果边**」与「**不可变时间锚**」。没有因果边，拓扑无法重建；没有不可变时间锚，任何耗时统计都会被后续轮询反复覆盖而失真。

本 PRD 定义这套数据基座的**采集边界、归因机制、数据模型、接口契约与量化验收标准**，并按 3 个 PR 分阶段落地。

---

## 二、采集边界：方案 A（已拍板）

### 2.1 决策

采集范围采用**方案 A：凡经过 `1acp` A2A 网关的任务与消息一律埋点**。

| 采集对象 | 是否采集 | 说明 |
| --- | --- | --- |
| `execution_submit` 派发的任务（含 `remote_agent_spawn` / `remote_agent_message` 等复用路径） | ✅ | 因果边的**主干** |
| `execution_continue` 同任务续派 / 打回重做 | ✅ | 构成 `rework_loop` |
| 父子任务拆解（`parentJobRef`）、交接（`handoffId`）、异模型评审（`peerJobId`） | ✅ | `decompose` / `handoff` / `review_of` |
| 完成通知、执行通知的送达与 ack | ✅ | `return_to_router` + `noticeDeliveredAt` / `noticeAckedAt` |
| `session_message_send` / `session_send` 跨会话协同消息 | ✅ | `cross_session_msg`（仅在有任务上下文时） |
| 人工审批等待（`processRequest`、工作台步骤裁决） | ✅ | `humanWaitMs` |
| 后续 PR-T2 接入的 DSH 权威指标（token / 成本 / 真实并发） | ✅ | 预留 `executedTokens` 等字段 |
| **纯本地闲聊**（无任务、无 `correlation.job_id`、无 trace 上下文的留言） | ❌ | 不写假 trace，避免污染拓扑 |

### 2.2 边界原则

- **网关是唯一采集点**：只有经过 A2A 网关的流量才有因果意义。本地 DSH 内部对话不产生边。
- **无上下文不埋点**：跨会话消息若解析不到任何任务/回流/显式 trace 关联，**不写边**，而不是硬挂一个 `message:${messageId}` 假 trace。
- **埋点不改变业务**：任何埋点失败必须 fail-open，绝不阻断或回滚任务派发、通知送达与人工裁决。
- **隐私红线**：遥测只存**标识符、种类、置信度、时间戳、延迟毫秒**。prompt 原文、工具入参、token、cookie、`.env` 一律禁止进入遥测存储。

---

## 三、因果归因：双轨机制

因果归因必须同时满足「**默认零负担**」与「**需要时可精确指定**」，因此采用双轨：

### 3.1 第一轨：`inferred`（默认，零额外入参）

调用方**什么都不用传**，网关按固定优先级自行推导：

| 优先级 | 推导来源 | 边类型 | 置信度 |
| --- | --- | --- | --- |
| 1 | 显式 `causedBy.jobIds` | `reroute` | `explicit` |
| 2 | 显式 `causedBy.noticeIds`（回流通知） | `reroute`（带 `noticeId` + `latencyMs`） | `explicit` |
| 3 | 显式 `parentJobRef` | `decompose` | `explicit` |
| 4 | 显式 `peerJobId` / `routingFallback.peerJobId` | `review_of` | `explicit` |
| 5 | 显式 `handoffId` | `handoff` | `explicit` |
| 6 | **会话因果派生**：某任务 P 的执行会话 ID 精确等于本次提交的 `originSessionId`（取 `attempt.createdAt` 最近、排除自指） | `decompose` | `explicit` |
| 7 | **回流窗口自动再路由**：该 `originSessionId` 有未消费的 `return_to_router` 记录 | `reroute` | `inferred` |
| 8 | 均未命中 | 新独立根任务 `traceId = jobId` | — |

> 第 6 条是「零负担」的关键：子任务由父任务的执行会话提交时，父会话 ID 天然等于子任务的 `originSessionId`，无需任何新入参即可建立 `decompose` 边。

### 3.2 第二轨：`explicit`（可选，精确指定）

调用方可在**已有开放对象**中传入，不新增工具、不增加 manifest 体积：

```jsonc
// execution_submit / execution_continue：input 已是开放对象，零 manifest 增量
{ "input": { "prompt": "...", "traceId": "trace-xxx", "causedBy": { "jobIds": ["job-a"], "noticeIds": ["notice-b"] } } }

// session_message_send：schema 增量新增两个可选字段（网关侧剥离，不透传）
{ "fromSessionId": "s1", "toSessionId": "s2", "text": "...", "traceId": "trace-xxx", "causedBy": { "jobIds": ["job-a"] } }
```

`causedBy` 采用 **Zod strict** 校验，未知键直接拒绝；非法格式在 `ledger.prepare` **之前**抛错，保证**零孤儿任务**。

### 3.3 边方向与租户隔离

**方向规则（派发侧边）**：`decompose` / `reroute` / `handoff` / `review_of` / `cross_session_msg` 描述的都是「**提交方把活儿派出去了**」，因此：

- `fromSessionId` = 真正发起派发 / 路由 / 拆解的会话；
- `toSessionId` **省略**，目标执行会话在投影期由 `attemptOwner.get(toAttemptId)` 解析。

> 若在 prepare 阶段把 `toSessionId` 写成 `originSessionId`，就等于声称派发者同时是执行者，会让 `routerRatio` 与 `routedOutCount` 全部失真。

`return_to_router` 是唯一的反方向边：`fromSessionId` = 执行会话，`toSessionId` = 路由接收会话。

**`return_to_router` 不计入路由边**：它是任务完成后的回调，不是外派决策。若把它算进 `ROUTING_EDGE_KINDS`，单跳任务在通知送达后会立刻不再满足 `singleHop`，叶节点 worker 也会被记上一笔它从未做出的外派。

**租户隔离**：`causedBy.jobIds` / `peerJobId` / `correlation.job_id` 指向的任务，必须满足 `canReferenceJob(sessionId, jobId)`（该会话是任务的 origin，或确实执行过该任务的某个 attempt）；`causedBy.noticeIds` 回退查全局通知表时，也必须满足 `facts.originSessionId === 提交方会话`。不满足者按**不可解析**忽略，绝不并入他人 trace、绝不写入他人 trace 的边。

### 3.4 零孤儿与零悬空边约束

因果解析分两段执行：

1. **`plan`（纯读）**：解析 traceId 与待写边，**不消费**回流窗口、**不写**任何边。
2. **`commit`（prepare 成功后）**：`ledger.prepare` 持久化成功且非幂等重放后，才消费回流窗口并写入边。

因此：派发前任何校验失败 → 回流窗口不被误消费，也不产生指向失败任务的悬空边。

---

## 四、核心资产（4 块）

### 4.1 资产一：`traceId` + `TopologyEdge`（6 类边）

**`traceId`**：一条因果链的稳定标识。根任务的 `traceId` 等于自身 `jobId`；被拆解、再路由、交接、续派的任务继承上游 `traceId`；`execution_continue` **永不覆写**。

**6 类边**：

| 边类型 | 语义 | 关键字段 |
| --- | --- | --- |
| `decompose` | 父任务拆出子任务 | `fromJobId` / `fromAttemptId` → `toJobId` / `toAttemptId` |
| `return_to_router` | 任务结果回流给发起方 | `noticeId`、`latencyMs`（通知创建 → 送达/确认） |
| `reroute` | 收到回流后再次派发（含同任务打回） | `noticeId`、`latencyMs`、`fromJobId === toJobId` 表示同任务回路 |
| `handoff` | 跨角色交接 | `handoffId` |
| `cross_session_msg` | 跨会话协同消息 | `messageId` |
| `review_of` | 对另一任务产物的评审 | `peerJobId` → `toJobId` |

**边身份确定性**：`edgeId = sha256(稳定输入)`，同一因果事件重复记录（重投、重复 ack）**只保留一条边**。

**存储形态**：JSON 后端写 `<stateDirectory>/telemetry-edges.jsonl`（懒建目录、启动容错加载、坏行跳过并告警）；SQLite 后端写增量表 `telemetry_edges`（`INSERT OR IGNORE`，4 个索引）。

### 4.2 资产二：双轨回流再路由窗口（Routing Return Buffer + fan-in 汇聚）

**为什么需要窗口**：协调者（router）的循环是「收到通知 → 处理 → 再派下一棒」。若不记录「通知已回流但尚未再派发」这一状态，第 7 条推导（自动再路由）就无从判断。

**`RoutingReturnTracker` 语义**：

- **窗口**：默认 `30 * 60 * 1000`（30 分钟）；每个 `originSessionId` 最多保留 **64** 条近期条目。
- **幂等 upsert**：按 `(originSessionId, noticeId)` 唯一。先到 `deliveredAt`、后到 `ackedAt` 时**合并补齐** `ackedAt`，不重复建项。
- **不复活已消费条目**：已 `consumedAt` 的条目，后续重复 ack 只更新字段，不会重新进入窗口。
- **锚点**：`ackedAt ?? deliveredAt`（优先 ack），用于窗口过滤与 `latencyMs` 计算。
- **消费**：`consumeForDispatch(originSessionId, nowMs)` 按锚点升序返回窗口内**全部**未消费条目并标记消费——多条回流并发到达时天然形成 **fan-in 汇聚**，一次派发消费全部，并为**每条**回流各写一条 `reroute` 边。
- **超时**：窗口外条目直接跳过（不报错、不清理业务状态）。
- **近期索引**：`peekTraceIdForNotice(originSessionId, noticeId)` 支持显式 `causedBy.noticeIds` 反查 `traceId` / `jobId` / `attemptId` / `fromSessionId` / `anchorAt`，**已消费也能查到**。

### 4.3 资产三：不可变六段时间戳 `AttemptTiming`

```ts
export interface AttemptTiming {
  preparedAt: string;        // 落账
  dispatchedAt?: string;     // 开始派发
  workingStartedAt?: string; // 进入 working
  terminalAt?: string;       // 进入终态
  noticeDeliveredAt?: string;// 通知送达宿主队列
  noticeAckedAt?: string;    // 通知被 ack
  humanWaitMs?: number;      // 人工等待累计（唯一可累加字段）
}
```

**不可变语义（硬约束）**：

- 每个时间戳**只写一次**（`??=`）。后续任何重复 `reconcile` / `observe` / `update` **绝不覆盖**已写入值。
- `preparedAt` 在 `prepare` 时写入；老记录（PR-T1 之前）在 `markDispatching` 时从 `createdAt` 补齐。
- 状态进入 `working` → 写 `workingStartedAt`；进入终态 → 写 `terminalAt`；派发被明确拒绝 → 同样写 `terminalAt`。
- `humanWaitMs` 是唯一累加字段，仅接受**有限正数**，`<= 0` 与非有限值一律忽略。

**派生耗时（纯函数 `computeAttemptDurations`）**：

| 段 | 计算 |
| --- | --- |
| `queueMs` | `dispatchedAt ?? workingStartedAt` − `preparedAt` |
| `executionMs` | `max(0, (terminalAt − workingStartedAt) − humanWaitMs)`；缺 `workingStartedAt` 则为 `undefined`（**绝不瞎猜**） |
| `humanWaitMs` | 直接取累计值（非负） |
| `noticeDeliveryMs` | `noticeDeliveredAt` − `terminalAt` |
| `noticeAckMs` | `noticeAckedAt` − (`noticeDeliveredAt ?? terminalAt`) |
| `totalMs` | 最末锚点 − `preparedAt` |

**为什么把 `humanWaitMs` 从 `executionMs` 扣除**：等人批的时间既不是排队也不是执行，混入 `executionMs` 会系统性高估模型耗时，污染容量与路由决策。

### 4.4 资产四：DSH 权威成本指标与动态角色光谱

**权威指标（PR-T2 接入）**：token 用量、真实成本、宿主侧并发，一律以 DSH 权威数据为准，网关只做关联与投影，不自造估算。

**动态角色光谱**（PR-T1 即产出）：

| 指标 | 定义 |
| --- | --- |
| `executedAttempts` | 该会话实际执行的 attempt 数 |
| `executedMs` | 该会话执行耗时合计（`executionMs`） |
| `executedTokens` | 该会话消耗 token（PR-T1 无 metrics 时为 `0`） |
| `routedOutCount` | 该会话**派出**的、跑在别处（或交给别的会话）的**去重 attempt 数** |
| `routerRatio` | 协调占比，见下 |
| `maxConcurrency` | 该 trace 内真实同时在途任务数的最大值（`jobs.length ? ≥1 : 0`） |
| `parallelSpeedup` | `childrenExecMsSum / traceWallMs`，可算时返回数字，否则 `undefined` |

**`routerRatio` 精确定义（对齐验收 F5，写死防歧义）**：

```
若 routedOutCount === 0                → routerRatio = 0
否则若 (executedMs + delegatedMs) > 0  → routerRatio = delegatedMs / (executedMs + delegatedMs)
否则                                   → routerRatio = routedOutCount / (executedAttempts + routedOutCount)
```

**关键边界（F5 三条硬口径）**：

1. **纯单跳无路由**（整条 trace 仅 1 个 job 且无 `reroute` / `handoff` / `decompose` / `cross_session_msg` 路由边）→ **`routerRatio === 0`**。
   即使 `S0` 派给了另一个会话 `S_exec` 执行，`S0` 也**不是**协调大总管：单跳没有二次路由闭环。
   同样，`S_exec` 只执行不派出 → `routedOutCount === 0` → `routerRatio === 0`。
2. **纯路由协调者**（自己一次 attempt 都没执行，只派出子任务）→ `executedMs === 0`、`delegatedMs > 0` → **`routerRatio === 1`**。
3. **混合会话**（既执行又派出）→ **`0 < routerRatio < 1`**。

> 去重口径：`routedOutCount` 以**目标 attempt id** 为去重键（无 attempt 时退化为 `job:` / `notice:` 键）。这样「job 的 origin 会话派出」与「显式边描述同一次派出」不会重复计数。

---

## 五、接口约定（L0 冻结 + `/manifest` 红线）

### 5.1 L0 严格冻结

- `DelegationMirror.status`：**零改动**。
- `messageCorrelationSchema`（`packages/service/src/a2a/session-hosts.ts`）：**零改动**。该 schema 有编译期 L0 约束 `correlationFitsL0`，任何字段变化都会破坏与 `@1agents/dreammate-network` 的值兼容性。

### 5.2 `/manifest` 256 KiB 红线

- 基线 `dcb3c897` 实测 **~249,353 bytes**，余量 **~12.8 KiB**。
- **禁止新增任何 MCP 工具**。
- `execution_submit` / `execution_continue` 的 `input` 已是开放对象，`input.traceId` / `input.causedBy` **零 manifest 增量**。
- `session_message_send` 仅增量添加两个**可选**、极精简的网关侧字段 `traceId` / `causedBy`，并在网关边界剥离，不透传给 `session-delivery` / `session-hosts`。
- 该方法的 manifest 参数通过 `caseMethodParameters(sessionMessageSendSchema)` 发布：**运行期 `sessionMessageSendSchema.parse(params)` 仍逐字执行全部 `minLength` / `maxLength` / strict 校验**，只是发布的 JSON-Schema 注解被压缩，因此两个新字段**零 manifest 增长**。
- PR-T1 实测 `buildGatewayServiceManifest(36814)` = **249,240 bytes**，比 `origin/main @ dcb3c897` 基线（249,353）**少 113 字节**，余量 **12,544 bytes**；测试同时断言 `< 256 * 1024` 与 `<= 249_500`（兄弟 PR 的中间预算）。

### 5.3 幂等与摘要

`telemetryInput` 纳入 `execution_submit` / `execution_continue` 的 `requestDigestInput`：同一 `clientRequestId` 携带不同 `traceId` / `causedBy` **不得**被误判为幂等重放。

### 5.4 HTTP 路由（PR-T3 才开）

PR-T1 **不开**任何 HTTP 路由。PR-T3 只新增 `/workbench/telemetry/*` 只读路由，复用 PR-T1 已导出的纯函数 `projectTraceTopology` 与 `RemoteAgentGateway.projectTraceTopology(traceId)`。

**PR-T3 实现口径**（已落地）：

| 路由 | 方法 | 语义 |
| --- | --- | --- |
| `/workbench/telemetry/traces` | GET | 近期 trace 摘要列表。`limit` 上限 200、默认 50，**限制本次请求实际投影多少条 trace**；同时回传 `total`，页面据此说明截断。排序按「该 trace 自身携带的最新事实」（`endedAt` → `lastEdgeAt` → `startedAt`），不用请求时刻的墙钟。 |
| `/workbench/telemetry/traces/:traceId` | GET | 复用 `projectTraceTopology(traceId)`，返回与进程内投影**逐字段相同**的对象。未知 trace → `404 trace_not_found`；非法 `traceId` → `400 invalid_trace_id`。 |
| `/workbench/telemetry/sessions` | GET | 跨近期 trace 聚合会话级角色光谱，附 `totals` 汇总行。`routerRatio` 按**求和后的耗时**重算（无耗时时退回计数），不是对各 trace 比值取平均。 |

- 三条路由全部非 GET 返回 405，鉴权与只读口径与既有 `/workbench/*` 一致（bearer token 或已登录同源页面；带 `Origin` 的 bearer 请求 403；未配置 workbench 时 503）。
- 只读：**路由自身不触发任何写入** —— 不写账本、不追加遥测边、不改存储健康。HTTP 处理器在 `finally` 中对该请求统一执行一次 best-effort `gateway.flush()`，这是既有请求边界行为；遥测路由不产生待写状态，因此不会借这次 flush 落任何字节（测试以 ledger 快照与 `telemetry-edges.jsonl` 逐字节前后比对证明）。
- 输出字段口径：`nodes[].title` 是 `execution_submit` 时**调用方自填**的任务标题，属调用方可控文本（非网关推断事实），展示端须按不可信文本渲染。除标识符、数值、时间戳、边类型与置信度外，路由不输出 prompt 正文、工具入参、cookie、token 或 `.env` 内容。
- 聚合复用 `topology-telemetry.ts` 新增的纯函数 `summarizeTraceTopology` / `compareTraceSummaryRecency` / `aggregateSessionSpectrum` / `summarizeSessionSpectrum`；**不重复实现**拓扑或指标计算。
- 成本口径沿用 PR-T2「绝不猜测为 0」：空 trace（0 attempts）的 `totalCostUsd` 为 `undefined`；会话或整窗任一侧未定价时，对应成本字段保持缺省而非部分求和。
- `costSpeedup` 的单位是 **USD/ms**（`childrenCostUsdSum / traceWallMs`），是 `parallelSpeedup` 的金额口径而非无量纲倍率；字段名保持不变以不破坏 PR-T2 契约。

### 5.5 SQLite 迁移兼容性

- `SQLITE_SCHEMA_VERSION` 保持 `1`。
- `GATEWAY_TABLES` 数组**一字不变**（它驱动离线 `migrate` / `verify` / `export-json` 的行映射与行数校验）。
- 新表 `telemetry_edges` 作为**增量表**，建表语句与 4 个索引放在 `applyGatewaySqliteSchema` 的 `GATEWAY_TABLES` 循环**之后**。
- 冷热归档（`archiveColdState` / `archiveColdBatch`）**不删除** `telemetry_edges`：遥测边是审计事实，不参与冷热分区。

### 5.6 主健康门禁隔离

- 遥测写盘**严禁**走 `runStorage()`。
- 任何遥测 I/O 失败必须 `try/catch` 告警后 **fail-open**，**不得**把 `storageFailed` 置为 `true`，**不得**让 `/health` 返回 503。

---

## 六、PR 路线图（3 PR）

### PR-T1：数据埋点基座（本 PR）

**范围**：PRD 落盘 + `AttemptTiming` / `traceId` + `topology-telemetry.ts`（边模型、回流窗口、边存储、纯投影）+ SQLite 增量表 + `SessionDelivery` 送达回调 + 网关全链路接线 + 测试 + changelog。

**不包含**：任何 HTTP 路由、任何新 MCP 工具、DSH 权威 token 采集、工作台可视化。

**授权路径（10 组）**：

```
docs/design/task-topology-and-routing-telemetry-prd-20261204.md
packages/service/src/execution/ledger.ts
packages/service/src/execution/topology-telemetry.ts
packages/service/src/a2a/gateway.ts
packages/service/src/a2a/gateway-storage.ts
packages/service/src/a2a/gateway-storage-sqlite.ts
packages/service/src/a2a/sqlite-schema.ts
packages/service/src/a2a/session-delivery.ts
packages/service/test/**
changelog/2026-12-04.md
```

### PR-T2：DSH 权威成本与并发指标

**范围**：从 DSH 宿主读取权威 token / 成本 / 真实并发，写入 `attempt.metrics`；`executedTokens` 从 `0` 变为真实值；`parallelSpeedup` 增加成本口径（`costSpeedup`）。

**前置**：PR-T1 的 `TopologyEdge` / `AttemptTiming` / 投影函数保持契约不变，只做**字段扩充**。

### PR-T3：只读遥测 HTTP 路由与工作台视图

**范围**：新增 `/workbench/telemetry/traces`、`/workbench/telemetry/traces/:traceId`、`/workbench/telemetry/sessions` 只读路由；工作台新增「拓扑 / 角色光谱」面板。

**约束**：只读；不新增 MCP 工具；`/manifest` 体积不受影响；复用 PR-T1 纯函数，不重复实现计算逻辑。

**实际落地**：三条路由均为 GET，非 GET 返回 405，鉴权与既有 `/workbench/*` 一致；`/manifest` 仍为 249,240 bytes，方法集合无新增项。工作台新增 `#acp/telemetry` 顶层模块（懒加载 chunk），展示 Trace 列表与详情（节点、拓扑边、耗时五段拆解、并行加速比、token 与成本）以及跨 trace 的会话角色光谱。PR-T2 CR 遗留的 S4（重建 metadata 保留已消费 usage）与 S6（空 trace `totalCostUsd` 为 `undefined`）同轮收口，详见 `changelog/2026-12-05.md`。

**授权路径**：

```
packages/service/src/a2a/gateway.ts
packages/service/src/a2a/executor.ts
packages/service/src/a2a/workbench-ui.ts
packages/service/src/execution/topology-telemetry.ts
packages/service/workbench-ui/**
packages/service/test/**
docs/design/task-topology-and-routing-telemetry-prd-20261204.md
changelog/2026-12-05.md
```

---

## 七、量化验收标准

### 7.1 功能验收（F1–F6）

| 编号 | 验收项 | 判据 |
| --- | --- | --- |
| **F1** | 全链路无额外入参闭环 | 派工 → 通知送达 → ack → 派 CR → 回流 → `continue` attempt 2 → `session_message_send` 给部署会话，全程**不传任何因果参数**，仍得到完整 `return_to_router` / `reroute` / `cross_session_msg` 边与完整 `AttemptTiming` |
| **F2** | 双轨归因 | ① 回流窗口按 `(origin, noticeId)` 幂等，先 delivered 后 acked 合并为一条；② 多条并发回流 fan-in 为一次派发、每条各一条 `inferred` `reroute` 边；③ 显式 `causedBy` 覆盖推导且**不消费**窗口；④ 窗口超时条目被跳过、已消费条目不被复活；⑤ 非法 `causedBy` / `traceId` 在 `ledger.prepare` 前 fail-closed，**零孤儿任务**、窗口不被消费、无悬空边 |
| **F3** | 时间戳不可变 | 多次 `reconcile` / `observe` / `update` 后 `dispatchedAt` / `workingStartedAt` / `terminalAt` **逐字节不变**；`humanWaitMs` 可累加且从 `executionMs` **准确扣除一次**；未知 attempt 或空 patch 为安全 no-op；缺 `workingStartedAt` 时 `executionMs === undefined` |
| **F4** | 会话因果拆解 | 父任务执行会话 ID 等于子任务 `originSessionId` 时，**无任何入参**即产生 `decompose` 边，且子任务继承父 `traceId` |
| **F5** | 角色光谱口径 | 单跳无路由 `routerRatio === 0`；纯路由协调者 `routerRatio === 1`；混合会话 `0 < routerRatio < 1`；并发 2 子任务 `maxConcurrency === 2` 且 `parallelSpeedup > 1`；相邻不重叠区间不计并发 |
| **F6** | 只读投影 | `projectTraceTopology(traceId)` 为纯读：不写账本、不写遥测、不改存储健康；输出 `nodes` / `edges` / `concurrencyGroups` / `maxConcurrency` / `shape` / `parallelSpeedup` / `timingSummary` / `sessionProfiles` |

### 7.2 安全与红线验收（S1–S5）

| 编号 | 验收项 | 判据 |
| --- | --- | --- |
| **S1** | `/manifest` 红线 | `Buffer.byteLength(JSON.stringify(buildGatewayServiceManifest(36814)), 'utf8') < 256 * 1024`；方法集合中**无**任何 telemetry/topology 命名的新工具；`session_message_send` 参数仅新增可选 `traceId` / `causedBy` |
| **S2** | 双后端持久化 + 迁移零回归 | JSONL 与 SQLite 两种后端重启后边与时间戳仍可读；`SQLITE_SCHEMA_VERSION === 1`；`GATEWAY_TABLES` 未变；`telemetry_edges` 表与 4 个索引存在；重复 `applyGatewaySqliteSchema` 幂等；既有 `migrate` / `verify` / `export-json` 无回归 |
| **S3** | 遥测 fail-open | 遥测写盘抛错时 `append` 不抛、业务派发成功、`storageHealthy` 保持 `true`（`/health` 不 503）；坏 JSONL 行被跳过并告警；查询失败退化为 `[]` |
| **S4** | 隐私防泄漏 | prompt 原文、工具入参、token、cookie、`.env` 内容**零进入** JSONL / SQLite 遥测；`sanitizeTopologyEdge` 白名单重建，多余键被丢弃；负数 `latencyMs` 钳为 `0`，非有限值被丢弃 |
| **S5** | L0 冻结 | `messageCorrelationSchema` 与 `DelegationMirror.status` 零改动；`session-hosts.ts` 不被修改；网关私有的 `traceId` / `causedBy` 不透传给 `session-delivery` / 宿主信封 |

### 7.3 可证伪性

上述每条验收在 `packages/service/test/topology-telemetry.test.ts` 中都有**可证伪断言**：断言在旧实现上必须失败、在新实现上通过。特别是 F5 的三条 `routerRatio` 口径与 S3 的 `storageHealthy` 断言，均以**具体数值**而非「存在性」判定。

---

## 八、数据模型附录

### 8.1 `TopologyEdge`

```ts
interface TopologyEdge {
  edgeId: string;                 // sha256(稳定输入)，幂等去重
  traceId: string;
  kind: 'decompose' | 'return_to_router' | 'reroute' | 'handoff' | 'cross_session_msg' | 'review_of';
  confidence: 'explicit' | 'inferred';
  fromSessionId?: string; fromJobId?: string; fromAttemptId?: string;
  toSessionId?: string;   toJobId?: string;   toAttemptId?: string;
  noticeId?: string; messageId?: string; handoffId?: string;
  latencyMs?: number;             // 有限非负整数
  recordedAt: string;
}
```

### 8.2 `telemetry_edges`（SQLite，`STRICT`）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `edge_id` | TEXT PRIMARY KEY | 确定性边身份 |
| `trace_id` | TEXT NOT NULL | 因果链 |
| `kind` | TEXT NOT NULL | 6 类边 |
| `confidence` | TEXT NOT NULL | `explicit` / `inferred` |
| `from_session_id` / `from_job_id` / `from_attempt_id` | TEXT | 上游 |
| `to_session_id` / `to_job_id` / `to_attempt_id` | TEXT | 下游 |
| `notice_id` / `message_id` / `handoff_id` | TEXT | 事件锚 |
| `latency_ms` | INTEGER | 延迟毫秒 |
| `recorded_at` | TEXT NOT NULL | 记录时刻 |

索引：`idx_telemetry_edges_trace`、`idx_telemetry_edges_recorded`、`idx_telemetry_edges_from_job`、`idx_telemetry_edges_to_job`。

### 8.3 `TraceShape`

`'single_hop' | 'sequential' | 'parallel_fanout' | 'rework_loop' | 'hybrid_dag'`

判定优先级：`rework_loop`（存在同 job 的 `reroute`）→ `single_hop`（≤1 job）→ `parallel_fanout`（`maxConcurrency ≥ 2`）→ `hybrid_dag`（>1 种路由边）→ `sequential`。

> `rework_loop` 优先于 `single_hop`：同任务多轮打回的回路存在于 **attempt 序列**中，而不是第二个 job 里。

---

## 九、开放问题（交由 PR-T2 / PR-T3 决策）

1. **DSH 权威指标的采样时机**：在 `accept` 时拉取还是在 `terminal` 时回填？倾向前者记录起始、后者记录总量。
2. **遥测数据保留期**：JSONL 是否需要按 trace 滚动归档？当前设计为只追加，不自动清理。
3. **跨 gateway 实例的 trace 合并**：多网关各自持有 `traceId` 时，是否需要统一的 trace 命名空间？当前以 `sourceId + traceId` 作为实际唯一键。
4. **`parallelSpeedup` 的成本口径**：PR-T2 引入 `costSpeedup` 后，两个口径是否需要在工作台并列展示。
