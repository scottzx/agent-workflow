# A2A 工作台、标准派单与双源蒸馏

本文件覆盖三件事，全部建立在**只读**前提上：

1. **A2A 工作台**（`/workbench/ui/`）：用页面看会话分支、任务链与门禁覆盖，不写任务状态；
2. **标准派单与异模型只读 CR**：`execution_submit` 的选路参数、交付模式与只读审查约束；
3. **中途接力交接单与事后双源蒸馏**：接管被打断的会话，或把一个已完成的会话冻成可复用证据。

写操作（派单、审批、验收、发布、回退）仍以各自引用文件的契约为准；本文件只补充**看**、**派**、**接力**、**蒸馏**四类动作的准确参数和边界。

## 1. A2A 工作台（`/workbench/ui/`）

打开 `<gateway origin>/workbench/ui/`。页面只与自己的网关通信（`/workbench/ui/api`），不会把登录 cookie 带去别处。读取用同源登录态或 Bearer token；写操作另需页面从 `/session` 拿到、之后每次写回带的 `X-Workbench-Csrf`。

### 四个一级模块

| 模块 | 看什么 | 典型动作 |
| --- | --- | --- |
| 会话与协作 | 近期会话 / 任务链列表，选中后的纵向分支树与轮次时间线 | 定位「这条会话派了哪些任务、哪个分支没合入」 |
| 待审批 | 待审队列：任务单改进提议、过程请求（工具权限 / 计划 / 提问）、人工关口，未读项带圆点 | 裁决、退修、重开断连会话 |
| 工作流 | 一等资产工作流（`.1agents/workflows/<workflowId>.json`）的步骤、人工关口、脚本检查、槽位（角色 / 路由 / 盲审 / 模型）与版本生命周期 | 看版本 promote / rollback 记录 |
| 智能体 | 「开发中」草稿与「已上线」名字；常驻角色直接出现在已上线 | 新建草稿、路径登记、发布 |

一级模块是 hash 路由（`#acp/telemetry`、`#acp/approvals`、`#acp/workflows`、`#acp/agents`），刷新和分享链接都还原同一视图。

### 会话分支主轴与下钻

- 左栏选一条会话 → 右栏给该会话的**纵向分支树**：主干是当前会话，子会话 / 任务分支用同一组颜色对应分叉与合入，`×` 表示未合入（失败或取消），`↗` / `↙` 是发出的、收到的跨会话消息。
- 点树上的任务节点进入**任务详情**（`#acp/tasks/<jobId>`）。详情是覆盖层，不丢标签页；面包屑「← 返回任务链列表」回到上一级，而不是回到浏览器历史。
- 桌面布局是「列表 + 详情」双栏；窗口太窄时详情独占整屏，由 `is-full-detail` 切换。

### 任务链与门禁筛选

会话视图的工具栏有两个筛选：

- **任务链**：`全部任务（N）` 或某条链（`jobCount · T首轮–T末轮`）。
- **门禁/状态**：`全部 · 门禁覆盖 gated/total（已过 passed）`、`仅无门禁`、`打回 / 待审`、`仅未合入分支`。

筛选是纯前端投影，不改任何任务状态。门禁口径来自账本里每轮记录的审查结果：`已过门禁` / `门禁打回` / `待门禁` / `无门禁`。

### H5 移动端

窄屏下任务表格换成**逐任务卡片**（`.acp-mobile-card`），桌面表格整体隐藏；顶部标签栏切换模块后，新面板从顶部开始，不继承上一个面板的滚动位置。移动端只做查看与轻量裁决，长任务说明和 diff 仍建议回桌面看。

### 只读 API 清单

页面用的就是这些接口。它们都以 Bearer token 或同源登录页鉴权，且**只读**：不写账本、不追加遥测、不 flush、不改存储健康状态。

**现网 5 条只读路由（`origin/main` 已提供）**：

| 方法 | 路径 | 参数 | 说明 |
| --- | --- | --- | --- |
| GET | `/workbench/telemetry/traces` | `limit` 1–200（可选） | 近期任务链摘要 |
| GET | `/workbench/telemetry/traces/:traceId` | — | 单条任务链拓扑（节点、关系、并发、成本） |
| GET | `/workbench/telemetry/sessions` | `limit`（可选） | 近期会话列表 |
| GET | `/workbench/telemetry/sessions/:sessionId/timeline` | — | 会话轮次时间线 |
| GET | `/workbench/telemetry/sessions/:sessionId/handoff` | `recentTurns` 1–10、`recentJobs` 0–20、`includeWorkspace` `0\|1\|true\|false`、`format` `json\|markdown` | 中途接力交接单，见第 3 节 |

**规划路由（需随 PR-D1 底座合入后才生效，当前 `origin/main` 上请求会 404，不要在现网依赖）**：

| 方法 | 路径 | 参数 | 说明 |
| --- | --- | --- | --- |
| GET | `/workbench/telemetry/sessions/:sessionId/distill-evidence` | `format` `json\|markdown`、`includeTrajectory` `0\|1\|true\|false`、`trajectoryView` `brief\|full` | 双源蒸馏证据聚合视图，见第 4 节「入口二」 |

统一约定：

- 查询串**严格校验**：未知键、越界值、非法枚举一律 `400`，不静默钳制到默认值。
- 非 GET 一律 `405`。
- `sessionId` 是**一个**路径段：任何文件访问之前先校验，非法即 `400`。
- 「这条会话没有可读日志」是正常答案：`200` + `available: false`（交接单为 `journalAvailable: false`），不是请求失败。

## 2. 标准派单与异模型只读 CR

### 选路参数：`routingRoleId` + `routingSlot` ≠ 顶层 `roleId`

| 参数 | 作用 | 不要拿它做什么 |
| --- | --- | --- |
| `input.routingRoleId`（或 `input.roleId`）+ `input.routingSlot: "worker" \| "reviewer"` | 读 `.1agents/roles/<roleId>/routing.json`，按槽位选 provider / model / deliveryMode，并在派单边界自动回退 | 不加载该角色的提示词 |
| 顶层 `roleId` | 仅作**无绑定角色**时的 `agent_host` 兜底；`lifecycleMode: "formal"` 时进入 formal 快照只读核验 | **绝不**把项目角色目录名直接当顶层 `roleId` 派给 `agent_host` |

冲突是 fail-closed 的：已经显式传了（或目标绑定了）`provider` / `model`，再传 `routingSlot` / `routingRoleId` 会被直接拒绝，且**不落账**（不会留下孤儿 attempt）。`routingSlot` 只适用于 `standard` 预设；向 ACP 预设传槽位同样直接报错，而不是「忽略槽位但报了一个没发生的路由」。

`routing.json` v2 的形状（值必须替换成真实部署值）：

```json
{
  "schemaVersion": 2,
  "worker": {
    "primary": { "provider": "provider-a", "model": "model-a", "deliveryMode": "workspace_files" },
    "fallbacks": [{ "provider": "provider-b", "model": "model-b", "deliveryMode": "workspace_files" }],
    "fallbackOn": ["quota", "rate_limit", "http_429", "http_5xx", "timeout"],
    "maxFallbackDurationMs": 60000
  },
  "reviewer": {
    "primary": { "provider": "provider-c", "model": "model-c", "deliveryMode": "none", "readOnly": true },
    "fallbacks": [],
    "fallbackOn": ["quota", "rate_limit", "http_429", "http_5xx", "timeout"],
    "maxFallbackDurationMs": 60000
  }
}
```

`deliveryMode` 只有四个合法值：`artifacts`、`workspace_git`、`workspace_files`、`none`。拼错（如 `readonly`）在解析 `routing.json` 时就失败，不会退化成一个默认模式。

### 标准 Worker 派单（最小参数）

```json
{
  "originSessionId": "actual-parent-session-id",
  "targetId": "registered-standard-worker-target",
  "clientRequestId": "stable-idempotency-key",
  "input": {
    "prompt": "自包含的任务说明：目标、允许改动的路径、验收口径、不得做的事。",
    "routingRoleId": "your-role-id",
    "routingSlot": "worker",
    "deliveryMode": "workspace_files"
  }
}
```

- `input.prompt` 必填（≤ 256 KiB），远端会话不会继承主会话上下文。
- `deliveryMode` 与 `resultContract.deliveryMode` 同时出现时必须一致，否则报错。
- `cwd` / `agentPreset` 是对 `agent_host` 临时任务的要求；固定角色目标不接受覆盖。

### 异模型独立只读 CR（最小参数）

```json
{
  "originSessionId": "actual-parent-session-id",
  "targetId": "registered-standard-reviewer-target",
  "input": {
    "prompt": "只读审查 peerJobId 的交付：找出 MUST/SHOULD 问题，给出证据与修复建议。不得修改文件、不得提交、不得推送。",
    "routingRoleId": "pr-delivery",
    "routingSlot": "reviewer",
    "peerJobId": "worker-job-id",
    "sandboxMode": "read-only",
    "deliveryMode": "none"
  }
}
```

四条硬约束：

1. **`peerJobId` 必填**（或用 `parentJobRef.jobId`）。reviewer 槽位要靠它核对「审查者与执行者不是同一模型族」这条不变量；缺 peer 身份、或 peer 没有记录实际路由，一律 fail-closed，而不是跳过校验。
2. **只读槽位要求 `deliveryMode: "none"`**。`routing.json` 里任一候选声明 `readOnly: true`，整个槽位按只读处理，任何会写文件的交付模式都会被拒。
3. **`input.sandboxMode` 只接受 `"read-only"`**。路由槽位声明 `readOnly`、或工作流槽位是盲审（`blind: true`）时，网关会自动带 `sandboxMode: "read-only"` 并在 prompt 末尾追加一行只读约束；不要再手写一份互相矛盾的指令。
4. **异模型族**：reviewer 与 worker 的**实际**模型族必须不同。声明一个和账本记录不一致的 `peerActualEndpoint` 会被拒绝。

显式 `input.routingFallback: { slot, peerJobId?, peerActualEndpoint? }` 是 `routing.json` 之外的高级入口，语义相同（readOnly 槽位同样必须能证明 peer 的实际路由）。日常派单优先用 `routingRoleId` + `routingSlot`。

### 通知与查询的严格参数

- `task(action="ack")` 的参数是 `{ action: "ack", noticeId, kind? }`：`noticeId` 必填；`kind` 只能是 `"remote"` 或 `"execution"`（省略时先按 `remote_agent_ack` 匹配，未命中再按 `execution_ack`）。`originSessionId` 由已鉴权会话自动注入，不接受调用方手传。
- `task(action="query")` 传 `jobId` 查单条详情（支持 `includeAttempts`、`includePrompt`），省略 `jobId` 则分页列单（支持 `targetId`、`executionStatus`、`limit`、`offset`）。
- 单条 `task(action="query")` 与网关对外 `/invoke` 的 `execution_get` 对**同一调用方、同一 job** 有 30 秒轮询节流：窗口内的重复查询直接短路，不触发远端刷新，仍返回当前账本状态（`jobId`、`executionStatus` 等原字段不变），并附加可选 `pollingReminder: { throttled: true, windowMs: 30000, retryAfterMs, message }`，友好提醒“A2A 任务可异步执行、不阻塞调用方；任务完成或需要你处理时系统会主动提醒，无需反复查询”。**新鲜度**：账本由后台 reconcile 按 `pollIntervalMs`（默认 3000ms）持续刷新；短路返回的是当前已保存的账本快照，不是 30 秒前的旧状态——窗口内只是省掉额外的按需远端刷新。首次查询和 30 秒窗口外的查询正常刷新；不同任务、不同调用方互不影响。分页列表的内部详情读、`task(action="review")` 的内部读和 `acp-service rsi` 的 `/invoke` 调用（CLI/outline 轮询）显式发送 `x-1agents-query-fresh: 1` 请求头绕过守卫，仍按需刷新。旧的 `remote_agent_get` 在同调用方、同任务下共享该窗口——仅当任务记录带 `ledgerJobId` 时与 `execution_get` 同键，否则按 `task:<taskId>` 独立计数。
- 这些 schema 都是 **strict**：多传未定义键（包括 `originSessionId`）会直接报错，而不是被忽略。

### 教练审批边界

- 过程请求的 `outcome` 只有 `approved` / `rejected` / `accepted` / `cancelled` / `abandoned`。
- **教练不得批准提权**：任何放宽 sandbox、扩大工具权限、越过只读边界的请求，一律 `rejected`，并给出**非提权**的替代路径（缩小任务范围、拆成只读审查、交人工裁决）。
- 教练经 `/invoke` 只能以 `coach` 身份记录。页面专属路由（发布、审核决定、续派、验收、任务单裁决、步骤 `decide`/`recover`/`rollback`、工作流 `promote`/`rollback`）必须由人在工作台页面完成；`step_rollback` 经 `/invoke` 一律 fail-closed。

## 3. 中途接力交接单

### 什么时候取

- 会话被配额、限流、宿主重启或上下文长度打断，接手方是另一个会话或另一个模型；
- 只想快速确认「前任停在哪、还有哪些任务在飞、哪些审批等人、哪个 worktree 有未提交改动」，不想重读整份 transcript。

两种等价入口：

- MCP / Coordinator 工具 `observe(action="telemetry", view="handoff")`：`{ action: "telemetry", view: "handoff", sessionId?, recentTurns?, recentJobs?, format? }`（需配置 `A2A_WORKBENCH_TOKEN`），`format: "markdown"` 直接返回可粘贴文本；
- HTTP：`GET /workbench/telemetry/sessions/<sessionId>/handoff?format=markdown`。

同一会话只取一次，读完就动手；不要为了「等状态变化」轮询交接单。

### 四段只读边界

| 段 | 内容 | 边界 |
| --- | --- | --- |
| `session` | 会话身份、`endState`、`journalAvailable` | 不返回 token、指纹或绝对日志路径 |
| `recentTurns` | 最近若干轮，默认 3、上限 10 | `userText` 与 `assistantTail` 各截断 400 字并已脱敏；工具调用只出 `{name, summary, status}`，不出 stdout / 文件内容 |
| `a2aLedger` | `activeJobs`（最新 20 条 + 真实总数）、`pendingApprovals`、`recentTerminalJobs`、`pendingInboxMessages` | 只读投影，不写账本、不追加遥测 |
| `workspaceLiveState` | 每个 worktree 的 `git status --porcelain`（最多 12 个，每个 ≤ 2s） | 只跑 `git worktree list` 与 `git status`，永不 `add` / `commit` / `stash` / `fetch` |

### fail-open 怎么读

交接单本身**永远返回**，缺失的段各自降级：

- `journalAvailable: false` + `journalReason`：本地没有可读日志（可能已冷归档或不在本机）。这是「少了一段」，不是「这个会话没做过事」。
- `a2aLedger.available: false` + `reason`（`ledger_unavailable` / `approvals_unavailable` / `inbox_unavailable`）：账本没读到。**空列表不代表没有在途任务或待回消息**。
- `workspaceLiveState` 的 `git_unavailable` / `not_a_repository` / `probe_failed`：工作区状态未知，别把它当成「工作区干净」。

未配置网关读取凭据时，交接单仍从本地日志与工作区取证，并在 `a2aLedger.available` 上明确说明账本未读取；不会伪装成「没有在飞的任务」。

## 4. 事后双源蒸馏入口

「双源」指**过程**（脱敏轨迹）与**门禁**（账本里的审查、验收事实）两路证据：轨迹说明「怎么做的」，门禁说明「做没做对」，两者都不完整时不要下结论。

### 入口一：`exemplar_capture` 冻结只读标杆包

参数是 **strict** 对象，多传一个键直接报错。两种调用形状必须先分清——`originSessionId` 属于**顶层**，不属于 `source`：

**从网关 job 冻结**（`originSessionId` 必填，`source` 只放 `kind` + `jobId`）：

```json
{
  "originSessionId": "actual-parent-session-id",
  "source": { "kind": "job", "jobId": "worker-job-id" },
  "annotation": { "whyWorthDistilling": "为什么这轮值得沉淀成样板" }
}
```

**从本机 DSH 会话冻结**（不需要 `originSessionId`，`sessionId` 放 `source`）：

```json
{
  "source": { "kind": "dsh_session", "sessionId": "dsh-session-id" },
  "annotation": {
    "whyWorthDistilling": "为什么这轮值得沉淀成样板",
    "humanRedlines": ["人工画过的红线（可选）"]
  }
}
```

- 把 `originSessionId` 塞进 `source`（`source: { kind: "job", jobId, originSessionId }`）会被 `.strict()` 直接拒绝：`source` 只接受 `{ kind, jobId?, sessionId?, host?, cwd? }`，而 `kind: "job"` 时 `sessionId` / `host` / `cwd` 也不允许出现。
- 其余可选键（顶层的）：`artifactPaths`、`businessLine`、`targetRoleId`、`exemplarId`、`requireTrajectory`。
- 确定性冻结，**无模型参与**：从 job 冻结时自动带出已登记产物（可再用 `artifactPaths` 合并）；从本地 DSH 会话冻结需要网关配置 `exemplar.dshHome`。
- 只返回紧凑摘要与 digest，**不回传原始会话正文**；`trajectoryBrief` 只给指针，正文在只读包的 `artifacts/trajectory-brief.md`。
- `requireTrajectory: true` 让「拿不到脱敏轨迹」变成 `trajectory_unavailable` 失败，而不是悄悄降级成一个没有过程的样板。
- 同一份证据不要重复 capture：先 `exemplar_list` / `exemplar_get` 看有没有已冻结的。

### 入口二：`GET …/distill-evidence` 聚合视图（PR-D1 后续路由）

> **尚未合入 `origin/main`**：该路由随 PR-D1 底座生效，当前版本上请求它只会 404。现在做事后蒸馏，用上面的 `exemplar_capture` + 第 3 节的交接单 + `docs/solutions/` 经验卡片；不要把下面的证据视图当成已可用的能力。

```
GET /workbench/telemetry/sessions/<sessionId>/distill-evidence
    ?includeTrajectory=1&trajectoryView=brief|full&format=json|markdown
```

- 返回 `trajectory`（已脱敏、已按字符预算裁剪：`brief` 24k、`full` 96k）+ `gateEvidence`（门禁/验收事实）。
- `includeTrajectory=0` 只取账本侧证据；轨迹读不到时给 `trajectoryUnavailableReason` 机器码，而不是整条请求失败。
- 与交接单同一套只读约定：GET、严格查询串、不写账本。

### 蒸馏回流路径

1. `role-distiller` 读标杆包根目录的 `trajectory-brief.json` 与 `artifacts/trajectory-brief.md`，先把临时探索噪音与本机环境硬编码剥掉，再产出试跑版角色包、业务记忆卡、改进待办与黄金基线。
2. 可复用的**历史经验**沉淀到 `docs/solutions/`（该目录是只追加的经验卡片索引，开工前可用 `acp-service rsi lookup --paths <files>` 检索）。
3. 还没排期的**改进项**用 `acp-service rsi backlog add --title … --source … --acceptance …` 记账（落在 `docs/solutions/backlog.jsonl`），不要写进角色包当 TODO。
4. 轨迹正文不回流：角色包、业务卡与黄金基线只允许摘录要点与结构化字段。

脱敏不等于可公开：交接单与蒸馏证据仍属内部材料，不要整段贴进对外内容或提交到公开仓库。

## 小型群聊 `room`（Step 2）

四个 Layer A 原语在 DSH 原生工具、HTTP MCP、stdio MCP 与 `acp-service mcp --profile coordinator` 中同名：

| 工具 | 用途 |
| --- | --- |
| `room_create` | 建群，返回 `roomId`。创建者自动加入；初始成员最多 15 人，群成员硬上限 16。可选 `maxAutoHops: 6\|7\|8`（默认 8）。 |
| `room_members` | `action: "list" \| "add" \| "remove"`；`add` 需要 `memberSessionId` + `memberHost`；只有本人或创建者可移除成员。 |
| `room_post` | 发消息；正文用 `@<sessionId>` 提及成员。只有被提及的其他成员被唤醒，发件人永不回投。 |
| `room_history` | 仅成员可读，默认最近 50 条；`limit` 最大 100，`before` 按 `seq` 向前翻页。 |

四条硬边界：

1. **仅 @mention 唤醒**：无提及、只 @ 自己或 @ 非成员都只落历史，不唤醒任何人。
2. **短窗合批**：默认 2 秒防抖；同一接收者在该窗口内收到的多条提及合并为紧凑 Markdown，不发送原始 JSON。单帧按 200 KiB UTF-8 上限拆分，避免超过宿主 256 KiB 硬限制。
3. **防机器人互 @ 熔断**：连续 agent 唤醒达到 `maxAutoHops` 后只落历史、不再唤醒；人类在工作台页面发帖会重置计数。群成员数永远不超过 16。
4. **实时事件**：`GET /workbench/rooms/:id` 返回快照；`GET /workbench/rooms/:id/events` 返回 SSE（`snapshot`、`room_message`、`room_members`、`room_wake`、`process_request`、`process_request_resolved`）。无游标连接只拿快照；携带 `afterEventId` 或标准 `Last-Event-ID` 时精确重放，游标过期或来自重启前时返回 `resync_required`。在线态不做伪上报，`presence` 固定为 `not_tracked`，只提供真实的 `lastPostedAt`。

身份边界：调用方不能传 `sessionId` / `host` / `authorKind`，由工具层注入当前认证会话。以人类身份发帖只能走工作台页面（或可信页面 relay）的 `POST /workbench/rooms/:id/posts`，Bearer 直调会被 403。房间 RPC 与 HTTP 路由都不进入公开 `/manifest`。
