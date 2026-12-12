# A2A 派单、审批与任务单 MCP（`mcp-a2a-approval`）

`@1agents/acp-service` 提供轻量 stdio MCP Server（`acp-service mcp`），代理本机 `a2a-gateway`（默认 `http://127.0.0.1:36814`），对外直出 **14 个一级 MCP 工具**，让发起方智能体或外部 MCP 客户端全程通过 MCP 完成 **派单 → 查询/续派/取消/ack → 审批 → 任务单与验收**，无需直接调用网关 HTTP 端口。

## 为什么可以直接 `dreammate_invoke`（跳过 `search → inspect`）

已按本文注册到本机 DreamMate MCP 后，服务 ID、方法名与参数契约固定不变：

- `node`: `"localhost"`（或实际运行 `a2a-gateway` 的目标节点）
- `service_id`: `"mcp-a2a-approval"`
- **已知下列精确方法名与参数契约时，可直接调用 `dreammate_invoke`，无需先执行 `dreammate_search_tools` 或 `dreammate_inspect`。**
- 收到 DSH `steer` 推送的 `<system-reminder>` 过程审批提醒时，提醒正文内也会附带完整定位字段与 `mcp-a2a-approval.a2a_process_answer` 直调模板，可一步落盘。

## 一、A2A 任务发起与生命周期工具（8 个）

| `method` | 用途 | 必填 `params` | 可选 `params` |
| --- | --- | --- | --- |
| `mcp-a2a-approval.a2a_target_list` | 列出已登记执行目标（固定角色、通用宿主、路径智能体及健康状态） | 无（传 `{}`） | 无 |
| `mcp-a2a-approval.a2a_session_bind` | 绑定主会话到 `dsh-local` / `codex-local` 以自动接收审批 `steer` 与完成通知 | `originSessionId`, `host`, `sessionId` | 无 |
| `mcp-a2a-approval.a2a_task_dispatch` | 通过 MCP 发起 A2A 子任务（自动补 `clientRequestId` 与 `initiatedBy: coach`） | `originSessionId` +（`targetId` **或** `remote`+`cwd`+`prompt`） | `prompt`, `input`, `cwd`, `agentPreset`, `title`, `roleId`, `provider`, `model`, `lifecycle`, `notificationTarget`, `caseId`, `handoffId`, `purpose`, `resultRevision`, `parentJobRef`, `parentAttemptId`, `replacesJobRef`, `clientRequestId`, `coachAgent`, `coachSessionId` |
| `mcp-a2a-approval.a2a_task_get` | 单次查询任务状态/轮次/结果（禁止循环轮询） | `originSessionId` +（`jobId` **或** `remote`+`taskId`） | 无 |
| `mcp-a2a-approval.a2a_task_list` | 分页列出当前主会话发起的任务 | `originSessionId` | `targetId`, `executionStatus`, `limit`, `offset` |
| `mcp-a2a-approval.a2a_task_continue` | 同任务续派/返工（新建执行轮次） | `originSessionId`, `jobId` +（`prompt` 或 `input`） | `clientRequestId`, `coachAgent`, `coachSessionId` |
| `mcp-a2a-approval.a2a_task_cancel` | 取消并持久关闭任务 | `originSessionId`, `jobId` | `cascade` (`boolean`) |
| `mcp-a2a-approval.a2a_notice_ack` | 确认已处理完成通知（省略 `kind` 自动兼容 remote/execution） | `originSessionId`, `noticeId` | `kind` (`"remote"` \| `"execution"`) |

## 二、审批、任务单与业务验收工具（6 个）

| `method` | 用途 | 必填 `params` | 可选 `params` |
| --- | --- | --- | --- |
| `mcp-a2a-approval.a2a_pending_approvals` | 跨任务列出所有待审批过程请求（permission/plan/question）、待裁决任务单提议与活跃任务单 | 无（传 `{}`） | `originSessionId`, `jobId`, `includeResolved`, `limit` (1–200) |
| `mcp-a2a-approval.a2a_process_requests` | 查看单个任务上的全部过程请求（含已审批/已过期及审批人） | `originSessionId`, `jobId` | 无 |
| `mcp-a2a-approval.a2a_process_answer` | 审批/答复单条过程请求；自动生成幂等 `clientRequestId` 并强制记录为 `coach` | `originSessionId`, `jobId`, `requestId`, `outcome` | `note`, `stopTask` (仅 `rejected` 时可传 `true` 取消子任务), `answers` (仅 `question` + `accepted`), `clientRequestId`, `coachAgent`, `coachSessionId` |
| `mcp-a2a-approval.a2a_ticket_get` | 读取任务单详情（状态、轮次、意见 `items`、改进提议 `proposals`、历史） | `originSessionId`, `jobId` | 无 |
| `mcp-a2a-approval.a2a_ticket_proposal_decide` | 裁决任务单改进提议（运行结束后也可调用），强制记录为 `coach` | `originSessionId`, `jobId`, `proposalId`, `state` (`accepted`/`rejected`/`done`) | `note`, `coachAgent`, `coachSessionId` |
| `mcp-a2a-approval.a2a_execution_review` | 提交版本绑定业务验收结论，强制记录为 `coach` | `originSessionId`, `jobId`, `attemptId`, `resultRevision`, `resultDigest` (64位sha256), `reviewStatus` (`accepted`/`changes_requested`/`pending`) | `note`, `coachAgent`, `coachSessionId` |

### `outcome` 取值对照（`a2a_process_answer`）

- `permission`（工具权限）：`approved` | `rejected` | `cancelled`（高危操作拒绝并立即止损：`outcome: "rejected", stopTask: true`）
- `plan`（计划审批）：`approved` | `rejected` | `abandoned`
- `question`（提问答复）：`accepted`（必须附 `answers: { "<问题原文>": "<答案>" }`） | `cancelled`

### 直调示例（DreamMate `dreammate_invoke` / CLI）

1. **通过 MCP 发起 A2A 子任务（按 remote 直派）**：
```json
{
  "node": "localhost",
  "service_id": "mcp-a2a-approval",
  "method": "mcp-a2a-approval.a2a_task_dispatch",
  "params": {
    "originSessionId": "session-xxx",
    "remote": "scott-mac-dsh",
    "cwd": "/tmp/demo-work",
    "agentPreset": "standard",
    "title": "只读巡检任务",
    "prompt": "只读检查目录状态并汇报结论。",
    "coachAgent": "dsh",
    "coachSessionId": "session-xxx"
  }
}
```

2. **通过 MCP 向已登记目标/固定角色派单（按 targetId）**：
```json
{
  "node": "localhost",
  "service_id": "mcp-a2a-approval",
  "method": "mcp-a2a-approval.a2a_task_dispatch",
  "params": {
    "originSessionId": "session-xxx",
    "targetId": "ppt-beautifier",
    "title": "美化汇报稿",
    "prompt": "按合同美化 6 页文稿并输出可编辑 PPTX。"
  }
}
```

3. **一键查看全部待审批项**：
```json
{
  "node": "localhost",
  "service_id": "mcp-a2a-approval",
  "method": "mcp-a2a-approval.a2a_pending_approvals",
  "params": {}
}
```

4. **收到 `steer` 提醒后一步批准 / 拒绝并止损**：
```json
{
  "node": "localhost",
  "service_id": "mcp-a2a-approval",
  "method": "mcp-a2a-approval.a2a_process_answer",
  "params": {
    "originSessionId": "session-xxx",
    "jobId": "job-xxx",
    "requestId": "prc-xxx",
    "outcome": "rejected",
    "stopTask": true,
    "note": "越界写入受限目录，拒绝并终止任务"
  }
}
```

## 启动与注册到 DreamMate MCP

在运行 `a2a-gateway` 的本机执行（使用 `sharing: "local"`，仅本机回环调用方可见，不向未授权局域网节点暴露派单与审批能力）：

```sh
dreammate-node mcp add --config '{
  "mcpServers": {
    "a2a-approval": {
      "command": "acp-service",
      "args": ["mcp", "--url", "http://127.0.0.1:36814"],
      "sharing": "local"
    }
  }
}'
# 升级工具列表后刷新目录：
dreammate-node mcp refresh mcp-a2a-approval
```

也支持直接挂到任意标准 stdio MCP 客户端（Claude Code / Cursor / Antigravity / Codex）：

```json
{
  "mcpServers": {
    "a2a-approval": {
      "command": "acp-service",
      "args": ["mcp", "--url", "http://127.0.0.1:36814", "--agent", "claude-code"]
    }
  }
}
```

可用环境变量：`A2A_GATEWAY_URL`、`A2A_MCP_COACH_AGENT`、`A2A_MCP_COACH_SESSION_ID`。

## 权限与安全边界

- **强制教练身份（`coach`）**：所有通过本 MCP 发起的任务、落盘的审批、提议裁决与业务验收均自动写入 `kind: "coach"`，禁止且无法通过参数伪造 `kind: "person"`。
- **不触碰页面强人工关口（`PAGE_ONLY_ROUTES`）**：版本化人工审核决定（PPT 脚本/报告批准）、智能体发布上线、人类交接决定仍只能在工作台页面完成。
- **前提约束**：只有经 A2A 网关上报 `ProcessRequest` 的任务（外部 ACP 适配器或 `@1agents/dsh-a2a` 启用 `mode: "sdk"`）才会进入待审批列表；`headless --approval-policy never` 或宿主内部未上抛的子智能体不会进入网关账本。

## `--profile=coordinator`：外部 ACP 主理直连的精简工具面（Layer A 10 + Layer B 13）

`acp-service mcp --profile=coordinator`（或环境变量 `A2A_MCP_PROFILE=coordinator`）不再暴露上面的 `a2a_*` 全量工具，而是暴露 **精简的 Layer A（10 个）+ Layer B 协调者工具（13 个）**，供 `agy2` / Codex / Claude 等外部独立 ACP 主理开箱直连，语义与 DSH 插件内原生工具完全一致。`--profile` 非法值会被拒绝，默认 `full` 完全向后兼容。

**Layer A（精简会话身份、对话与小群）**：`session_identity`、`session_bind`、`conversation_send`、`conversation_reply`、`conversation_inbox`、`role_rules_get`、`room_create`、`room_members`、`room_post`、`room_history`。

**Layer B（13 个，与 DSH 插件 `packages/dsh-plugin/src/coordinator-spec.ts` 100% 同名同契约）**：

| 工具 | 用途 |
| --- | --- |
| `task_dispatch` | 派发新 A2A 子任务；首次派单前幂等 `session_bind`；省略 `targetId` 时仅自动选中唯一启用的 `agent_host`；固定角色/固定 cwd 目标不传 `cwd`/`agentPreset`；`replacesJobId`/`parentJobId` 自动拼 `replacesJobRef`/`parentJobRef`。 |
| `task_get` | 紧凑查询（默认不回吐大 prompt）：状态、轮次、`traceId`、结果摘要/产物、原子任务回执与 `atomicTaskGate`、待处理请求计数、最新验收。`includeAttempts`/`includePrompt` 显式索要大字段。 |
| `task_list` | 按 `executionStatus`/`targetId` 分页列出本会话任务，返回 `total/offset/limit` 与紧凑行。 |
| `task_continue` | 新建执行轮次继续或返工。 |
| `task_cancel` | 取消并持久关闭，`cascade` 可级联子任务。 |
| `task_review` | 版本绑定业务验收；缺省 `attemptId`/`resultRevision`/`resultDigest` 自动从当前轮次补齐；`decidedBy` 锁定 `coach/coordinator`。`rejected` 由网关以 `changes_requested` 落账并保留请求值（响应额外带 `recordedReviewStatus`）。 |
| `approval_list` | 传 `jobId` 返回该任务整棵委派子树请求，省略则汇总本会话待审批/待答项。 |
| `approval_answer` | 审批/答复过程请求；自动生成 `clientRequestId`，question 与提权 403 `forbidden` 由网关服务端硬守卫。 |
| `target_list` | 组合执行目标清单 + 只读扫描 `<cwd>/.1agents/tasks/*`（坏包跳过记入 `invalidTasks`，不跟随符号链接）。 |
| `exemplar_capture` | 收藏样板做双源蒸馏；`source.kind=dsh_session` 省略 `sessionId`/`host` 时默认当前会话/默认宿主。 |
| `telemetry_read` | 只读 `GET /workbench/telemetry/*`（`trace`/`timeline`/`handoff`/`distill`）；需 `A2A_WORKBENCH_TOKEN`；`format=markdown` 仅 `handoff`/`distill`。 |
| `todo_list` | 列出当前主会话的异步 Todo、原生 Job/Step 状态与验收状态。 |
| `todo_update` | 在当前会话创建、修改或删除未解锁 Todo；`expectedBoardRevision` 冲突返回 409。 |

**统一安全规则**：全部 13 个工具拒绝调用方自传 `originSessionId`（由已认证会话/默认总会话自动注入）；写操作一律以 `coach` 身份落账，绝不冒充 `person`。`task_get`/SSE 事件都不含完整 prompt / token / secret。

### PM 戳（阶段 1）

Layer B 的 `tools/list` 与 `tools/call` 都要求当前会话已有 SuperAgent 冻结的 PM 戳；无戳或 `pm: false` 时列表不展示 Layer B，调用返回 `PM stamp required`。原生 DSH 工具由 SuperAgent 的 `tools.restrict` 负责不注入，1ACP 原生执行器与三层 MCP 执行器再做 403/fail-closed 双保险。

PM 戳走**私有 RPC**，不进入 `/manifest`。HTTP `/invoke` 调用 `session_capability_declare` 时必须携带 SuperAgent 专属令牌（默认从 `ONEAGENTS_SUPERAGENT_TOKEN` 读取，以 `X-1agents-SuperAgent-Token` 请求头提交）；未配置或令牌不匹配返回 403。进程内 `gateway.invoke` 属于受信管理接口。

```json
{"method":"session_capability_declare","params":{"originSessionId":"<sessionId>","host":"dsh-superagent","sessionId":"<sessionId>","capabilities":{"pm":true,"resident":true,"homeCwd":"/absolute/project"}}}
```

- `session_capability_get({ originSessionId })` 返回 `{ originSessionId, capabilities: { pm, resident, homeCwd } | null }`。
- 声明会**不可变冻结**在会话绑定记录中，重启保留；相同值可幂等重放，不同值拒绝。公共 `session_bind` 的请求与返回契约保持不变，不暴露 `capabilities`。
- 1ACP 不从 prompt、目录名或模型自述推断 PM；只有持 SuperAgent 令牌的声明能授予 Layer B 能力。

### 声明式隔离写（PR-1b）

`task_dispatch` 与 `execution_submit` 支持：

```json
{"isolation":"worktree","isolationMerge":"ff-only"}
```

- `isolation` 只接受 `"worktree"`；`isolationMerge` 只接受 `"ff-only"`，且不能脱离 `isolation` 单独出现。
- PM 仍只传正常业务 `cwd`。网关验证它是 git 工作目录后，在受管根（默认 `<stateDirectory>/isolation-worktrees`，可用 `worktreeRoot` 覆盖）创建临时分支与 worktree；宿主收到的 `cwd` / `allowedDirectories` 只指向该临时树，主工作树不开放写。
- 非 git 目录直接失败，不降级直写；非法参数在创建 Job 前失败。
- `accepted` 前绝不合并。默认策略在验收后返回 `isolation.worktreePath`、`branch`、`diff`、`diffDigest`，状态为 `awaiting_manual_merge`；人/PM 显式 merge 后调用私有 `isolation_cleanup({ originSessionId, jobId })` 清理。
- 仅显式 `isolationMerge:"ff-only"` 时，验收后由网关快进合并并自动清理；目标工作树不干净、隔离树有未提交改动或无法快进时保留现场并返回 `cleanup_failed`。
- `isolation_cleanup` 默认要求分支已合入目标 HEAD，且隔离树没有未提交改动；squash/cherry-pick 或明确丢弃场景可传 `force:true` + 至少 10 字 `note`。清理路径被限定在受管根内，绝不删除业务主目录。
- 隔离元数据在 JSON/SQLite 中均持久化；重启可恢复未完成隔离，并依据 ledger 中的 `isolationToken` 认领 prepare 后崩溃的 Job。dirty 隔离树会返回 `dirty` / `changedFiles`，未清理前不会静默丢弃；仅 `.agents/skills` / `.claude/skills` 这类网关生成投影可作为 generated dirty 保留，不被误判为业务未提交改动。
- `ff-only` 固定合并验收时检查到的 `headCommit` SHA，不会合并检查后被后台推进的新提交。`continue` 只允许 `active` 隔离树；验收后需先按契约 merge/cleanup，再开新任务。
- `execution_get` / `task_get` 会返回 `isolation` 状态；`isolation_get` 可单独读取。两个 RPC 均为私有能力，不进入 `/manifest`。

```sh
# 外部主理直连精简协调者工具面（默认会话身份来自 A2A_DEFAULT_ORIGIN_SESSION_ID / A2A_DEFAULT_HOST_SESSION_ID）
acp-service mcp --url http://127.0.0.1:36814 --profile coordinator \
  --origin-session "$A2A_DEFAULT_ORIGIN_SESSION_ID" --session-host dsh-local
```
