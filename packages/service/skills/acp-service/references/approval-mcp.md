# A2A 统一协调者 MCP（`acp-service mcp`）

`@1agents/acp-service` 提供轻量 stdio MCP Server（`acp-service mcp`），代理本机 `a2a-gateway`（默认 `http://127.0.0.1:36814`）。

> 旧版 28 工具 Default Approval MCP（`--profile full` 与 `a2a_*` 前缀工具）已下线移除。`acp-service mcp` 现统一暴露 **Layer A（8 个会话/对话/小群工具）+ Layer B（5 个领域协调者工具）**，其中 5 个 Layer B 工具与 DSH 插件 `packages/dsh-plugin/src/coordinator-spec.ts` **100% 同名同契约**。

## 一、Layer A：会话身份、跨会话对话与小群（8 个）

| 工具 | 用途 |
| --- | --- |
| `session_identity` | 返回当前已绑定的 `originSessionId` 与 `host`。 |
| `session_bind` | 绑定当前会话到宿主（如 `dsh-local` / `codex-local`）以接收完成通知与审批 `steer`。 |
| `conversation_send` | 向另一个已登记会话发消息；传 `replyToMessageId` 时自动按父消息路由回投。 |
| `conversation_inbox` | 分页查看当前会话的跨会话收件箱（支持 `pendingOnly`、`unreadOnly`、`threadId`）。 |
| `room_create` | 创建小型多会话群聊（自动注入当前会话为创建者）。 |
| `room_members` | 查看或管理小群成员（`list` / `add` / `remove`）。 |
| `room_post` | 在小群发言并用 `@<sessionId>` 唤醒指定成员。 |
| `room_history` | 读取小群消息历史。 |

## 二、Layer B：统一协调者领域工具（5 个，需 PM 戳）

所有 5 个工具均拒绝调用方自传 `originSessionId`（由已认证总会话自动注入），写操作一律以 `coach` 身份落账，绝不冒充 `person`。

| 工具 | `action` | 用途与核心约束 |
| --- | --- | --- |
| `todo` | `list` \| `update` | 列出或维护当前总会话的异步 Todo 看板（upsert / delete，支持 `expectedBoardRevision` CAS 与 `clientRequestId` 幂等）。 |
| `task` | `dispatch` \| `continue` \| `query` \| `review` \| `cancel` \| `ack` | **派单强制进待办**：`dispatch` 必须四选一提供 `todoId` / `todo`（行内单条 `{ todoId, title, goal }`）/ `todoIds` / `todos`。支持 `targetId` 或 `remote`（自动归一为 `host:<remote>`）、`sandboxMode`、`isolation`/`isolationMerge`。`query` 传 `jobId` 查单条、省略则分页列单；同一调用方 30 秒内重复查询同一 job 会直接短路并返回当前账本状态与 `pollingReminder`（A2A 任务可异步执行、不阻塞，完成后系统会主动提醒）。账本由后台 reconcile 按 `pollIntervalMs`（默认 3 秒）刷新，不是 30 秒旧状态；列表内部详情读与 `review` 内部读带 `x-1agents-query-fresh: 1` 不占此窗口。 |
| `approval` | `list` \| `answer` \| `decide_proposal` | 查看待审批/委派子树请求，审批/答复 `ProcessRequest`（`outcome`: permission `approved\|rejected\|cancelled`、plan `approved\|rejected\|abandoned`、question `accepted\|cancelled`），或裁决任务单改进提议。 |
| `discover` | `targets` \| `role_rules` | `targets` 列出可用执行目标并只读扫描 `<cwd>/.1agents/tasks/*`；`role_rules` 读取角色规则与检查清单。 |
| `observe` | `telemetry` \| `exemplar` | `telemetry` 只读 `GET /workbench/telemetry/*`（`trace` / `timeline` / `handoff` / `distill`，需配置 `A2A_WORKBENCH_TOKEN`）；`exemplar` 收藏样板用于双源蒸馏。 |

### 子任务 `goal` 显性检查（档位 1）

所有经 `todo(action="update")`、`task(action="dispatch")` 或网关 `async_todo_dispatch` 提交的待办条目，`goal` 必须满足：

- 必填字符串，`trim()` 后非空；
- Unicode 码点数 `>= 8`；
- 拒绝纯占位词（如 `TODO`、`TBD`、`N/A`、`none`、`pending`、`test`、`待定`、`无`、`测试`、`待补充`、`...`、`---`）。
- `acceptance` 保持可选。

### 调用示例

1. **一行内联待办发起子任务（含只读 CR）**：
```json
{
  "name": "task",
  "arguments": {
    "action": "dispatch",
    "targetId": "magpie",
    "cwd": "/abs/path/to/worktree",
    "sandboxMode": "read-only",
    "todo": {
      "todoId": "cr-pr-155",
      "title": "只读 CR 审查",
      "goal": "只读审查本分支改动，输出 MUST/SHOULD/NIT 结论与验证证据"
    }
  }
}
```

2. **收到 `<system-reminder>` 后一步审批/拒绝并止损**：
```json
{
  "name": "approval",
  "arguments": {
    "action": "answer",
    "jobId": "job-xxx",
    "requestId": "prc-xxx",
    "outcome": "rejected",
    "stopTask": true,
    "note": "越界写入受限目录，拒绝并终止任务"
  }
}
```

## 三、启动与注册

```sh
# 外部主理直连统一协调者工具面（--profile 默认即 coordinator）
acp-service mcp --url http://127.0.0.1:36814 \
  --origin-session "$A2A_DEFAULT_ORIGIN_SESSION_ID" --session-host dsh-local
```

挂到标准 stdio MCP 客户端（Claude Code / Cursor / Antigravity / Codex）：

```json
{
  "mcpServers": {
    "a2a-coordinator": {
      "command": "acp-service",
      "args": ["mcp", "--url", "http://127.0.0.1:36814", "--agent", "claude-code"]
    }
  }
}
```

可用环境变量：`A2A_GATEWAY_URL`、`A2A_WORKBENCH_TOKEN`、`A2A_DEFAULT_ORIGIN_SESSION_ID`、`A2A_DEFAULT_HOST_SESSION_ID`、`A2A_DEFAULT_SESSION_HOST`、`A2A_MCP_COACH_AGENT`、`A2A_MCP_COACH_SESSION_ID`。

## 四、权限、PM 戳与声明式隔离写

- **强制教练身份（`coach`）**：所有写操作均以 `kind: "coach"` 落账，禁止冒充 `person`；页面强人工关口（`PAGE_ONLY_ROUTES`）与沙箱提权（`escalation: true`）仍仅限人工在工作台页面处理。
- **PM 戳（阶段 1）**：Layer B 的 `tools/list` 与 `tools/call` 均要求当前会话已有 SuperAgent 冻结的 `pm: true` 能力声明（私有 RPC `session_capability_declare` + `X-1agents-SuperAgent-Token`）；非 PM 会话仅见 Layer A，调用 Layer B 返回 `PM stamp required`。
- **声明式隔离写（PR-1b）**：`task(action="dispatch")` 支持 `isolation: "worktree"` 与可选 `isolationMerge: "ff-only"`（不可脱离 `isolation` 单独出现）。验收前绝不合并；默认保留现场进入 `awaiting_manual_merge`，仅显式 `ff-only` 时自动快进合并并清理。
