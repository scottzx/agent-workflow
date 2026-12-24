# PM 会话换壳与 ACP 受控启动双边契约（`1acp` ↔ `dsh-superagent`）

- 状态：Phase 0 已冻结（双方技术对齐并经用户拍板，隔离 worktree 开发中）
- 基线原则：延续 [superagent-1acp-boundary.md](../superagent-1acp-boundary.md)（事实与结论分工、三通道分离、授权单向）
- 关联仓文档：`dsh-superagent/docs/`（角色换壳状态机、`handoff` 注入、`Superagent.agentPreset` / `sessionHistory` 与 `dsh-pm` 角色规范，双仓互链）
- 本期范围：**A1（MVP · 仅 `antigravity`）**、**B1（一等私有 RPC `session_rotate`）**、**单向新班次并归档旧壳（暂不做 park/resume）**、**常驻 PM（`pm: true`）裁剪 `timeline_*`**

## 1. ACP Profile `launch` 受控启动（A1）

### 1.1 `profiles.json` 扩展 Schema

在 `$DSH_HOME/plugins/1agents-acp/profiles.json`（或 `ACP_PROFILES_FILE`）的单个 profile 条目上新增可选 `launch` 子对象：

```json
{
  "profiles": {
    "agy2-pm": {
      "agent": "antigravity",
      "label": "Antigravity · agy2 PM",
      "home": "~/.1agents/acp-profiles/agy2",
      "launch": {
        "customAgent": "dsh-pm",
        "appDataDir": "antigravity-cli-pm"
      }
    }
  }
}
```

### 1.2 强校验与安全边界

1. **按底层 `agent` 分发**：本期仅 `agent: "antigravity"` 允许配置 `launch`；其他 `agent` 出现 `launch` 一律 fail-closed 报错。
2. **字段白名单**：仅允许 `customAgent` 与 `appDataDir` 两个可选字符串字段；拒绝任意未知键（如 `args`、`argv`、`dangerouslySkipPermissions`）。
3. **标识符正则**：两个字段统一匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`（禁止 `-` 开头、`/`、`\`、`..` 及空白），防止参数注入或路径逃逸出 `~/.gemini/<appDataDir>`。
4. **服务端组装 argv**：
   - `customAgent` → `['--agent', customAgent]`
   - `appDataDir` → `['--app-data-dir', appDataDir]`
   - 仅由服务端 `resolveAgentLaunchSafe` → `bridge.js`（`createServiceAgentRegistry().resolve(agentLaunch)` + `extraArgs`）拼装为完整 `agentArgv` 传入 `runtime.ensureSession`；绝不开放客户端 WS 传任意 argv，也永不放行 `--dangerously-skip-permissions`。
   - profile 的 `extraArgs` 不得与客户端 `launch.argv` 同时出现（触发 `INVALID_LAUNCH`）。
5. **脱敏投影**：`discover(action="profiles")` 等清单输出继续只暴露脱敏元信息，不暴露 `home`、`env` 或 `launch.appDataDir`。
6. **热注册**：`packages/dsh-plugin/src/index.ts` 每 15s 自动重新发现 `profiles.json` 并注册 `oneagents-acp-<profileId>` preset，无需重启 DSH。

### 1.3 `dsh-pm` 提示词与隔离配置约定

- 保持原 `HOME`（复用 `agy2` 登录态与 keychain）+ `--app-data-dir <isolatedName>` 可使 AGY 在 `~/.gemini/<isolatedName>/` 下独立读取 `settings.json`（如 `permissions.deny: ["command(*)", "write_file(*)"]`、`permissions.allow: ["mcp(dsh-superagent/*)", "mcp(oneagents-conversation/*)"]`），已由 `agy 1.6.3` 实测通过（登录态正常复用，allow 列表 HTTP MCP 0 审批弹窗）。
- **关键契约细节**：`excludeDefaultComponents: true` 会连带剥离 AGY 默认提示词中“MCP schema 文件位于 `~/.gemini/<appDataDir>/mcp/<server>/<tool>.json`”的引导语。`dsh-pm.md` 或 `systemPrompt.append` 必须显式补充该路径说明，以便模型使用只读 `read_file` 读取 lazy MCP schema。
- **Phase 2 实测补充（`agy 1.6.3`）**：`read_file` 不接受字面量 `~/` 路径（会报 `path is not absolute`）；`dsh-pm.md` 或 `systemPrompt.append` 应提示模型使用展开后的绝对路径（`<home>/.gemini/<appDataDir>/mcp/<server>/<tool>.json`）。

## 2. PM 会话 `timeline_*` 裁剪与初始化时序

### 2.1 双面裁剪行为

当 `session_capability_get(originSessionId)` 返回 `capabilities.pm === true` 时，`oneagents-conversation` 必须对 HTTP MCP 与 stdio 兜底保持完全一致的裁剪语义：

- **HTTP MCP（`REVIEW_MCP_HTTP_PATH`）**：
  - `tools/list`：隐藏全部 `DSH_TIMELINE_TOOL_NAMES`（`timeline_*`）；
  - `tools/call`：对任何 `timeline_*` fail-closed 返回 `isError: true`，不执行 `runTimelineTool`。
- **stdio 回环（`TIMELINE_MCP_PATH`）**：
  - `__timeline_list__`：返回 `{ tools: [] }`；
  - 任意 `timeline_*` 调用：返回 HTTP `403`，不执行 `bridge.callTool`。
- 普通会话与非 PM 执行工位完全不受影响；拒绝文案统一引导改用 1ACP `todo` / `task`。

### 2.2 初始化时序不变量

> `dsh-superagent` **必须**在触发新壳首次 ACP `ensureSession` / `tools/list` **之前**完成 `session_capability_declare(pm: true)`，确保首轮 `tools/list` 即刻呈现 Layer B 协调者工具且已隐藏 `timeline_*`。

## 3. 私有 RPC `session_rotate`（B1）

### 3.1 入口与鉴权

- 仅经网关回环 `POST /invoke` 调用，**强制校验 `X-1agents-SuperAgent-Token`**（复用 `gateway.config.superagentCapabilityTokenEnv`，缺失或不匹配返回 HTTP `403`）。
- 属于私有控制面 RPC，**绝不加入 `REMOTE_AGENT_METHODS` 或 `/manifest`**（保持对外 manifest 字节级不变）。

### 3.2 请求与响应契约

**请求参数（`.strict()`）：**

```json
{
  "fromOriginSessionId": "session-old-pm",
  "toOriginSessionId": "session-new-pm",
  "host": "dsh-local",
  "clientRequestId": "rotate-pm-20261224-01",
  "reason": "weekly usage limited on agy2"
}
```

- `fromOriginSessionId`、`toOriginSessionId`、`host`、`clientRequestId` 必填（非空字符串，≤512 字符）；
- `reason` 可选（≤1000 字符）；
- 网关在执行前先经 `resolveOriginSessionId` 归一别名。

**成功响应：**

```json
{
  "rotationId": "uuid",
  "fromOriginSessionId": "session-old-pm",
  "toOriginSessionId": "session-new-pm",
  "host": "dsh-local",
  "rotatedAt": "2026-12-24T01:00:00.000Z",
  "reason": "weekly usage limited on agy2",
  "migrated": {
    "jobs": ["job-1"],
    "todos": 2,
    "processRequests": 1,
    "executionNotices": 1,
    "remoteNotices": 0,
    "subscriptions": 1,
    "reviewerBindings": 0,
    "cases": 1,
    "heartbeatMigrated": true
  },
  "successionDepth": 1
}
```

空载 PM（0 job / 0 todo，但目标已绑定且空）允许平滑建链旋转。

### 3.3 三层归属模型

1. **活跃与未结清态（原子迁至 `toOriginSessionId`，保留 `originHistory[]` 与 `rotatedFromOriginSessionId` 审计字段）**：
   - 非终态 `jobs`（不在 `completed` / `failed` / `canceled` / `rejected`）；
   - 已终态但未结清的 `jobs`：
     - `executionStatus === 'completed'` 且当前 attempt `result.resultAvailable === true` 但尚无匹配的 `accepted` 业务验收记录；
     - 存在 pending `ProcessRequest`、未 ack `ExecutionNotice` 或未 ack `NoticeRecord`；
     - 被 `from` 看板上任一未删且 `lifecycle !== 'terminal'` 的 Todo 引用；
   - 与上述未结清任务关联或自身未终态的 `asyncTodos` 条目（迁移时同步更新 `item.originSessionId = toOriginSessionId` 并重算 `contractDigest`，确保 `asyncTodoFactsLookup` 与冻结契约校验不断裂）；**不删除** `from` 看板行，仅保留已结清条目（或空 `{}`）并递增 `boardRevision`，确保 SQLite delta upsert 双板一致；
   - `from` 看板启用中的 `heartbeat` 配置迁至 `to` 看板，并将 `from` 看板 `heartbeat.enabled` 置 `false`；
   - 未 ack 的 `executionNotices` / `notices`、与迁出任务相关的 `processRequests`（通过 job 归属自动跟随）、`subscriptions`、未完成 `executionCancellations`、`reviewerSessionBindings`（重键为 `ledgerKey(to, jobId)`）、以及迁出任务引用的未关闭 `cases`。
   - **投递表不变量**：绝不修改 `SessionDelivery` 中已 `accepted` 的历史行（保持 `parseSessionDeliveryState` 严格一致）。换壳后的新通知直投 `toOriginSessionId` 绑定；换壳瞬间已入队旧壳的残留通知由 `dsh-superagent` 的 `KV.sessions.forwards` 兜底。
2. **已结清历史单（不可变 + 只读追溯）**：
   - 已结清的终态 `jobs` 与 `terminal` Todo 保持原 `fromOriginSessionId` 不可变。
   - 沿无环 `sessionRotations` 链（反向追溯上限深度 `32`），`toOriginSessionId` 可只读访问前任已结清历史：
     - `execution_get`（按 `jobId` 单查，前任历史单直接返回只读快照，不触发远端 refresh 与轮询节流写入）；
     - `execution_list`（传 `includePredecessors: true` 时合并前任历史单并按 `updatedAt` 倒序去重分页，默认 `false` 保持既有行为；该参数在 `executionListSchema` 校验前剥离以保持 `/manifest` 字节级不变 `252,716` 字节）；
     - `execution_events`（传 `jobId` 时按继任链校验读权；省略 `jobId` 且 `includePredecessors: true` 时合并，同样在公开 schema 校验前剥离以保持 `/manifest` 不变）；
     - `execution_process_requests`（只读查前任子树）；
     - `async_todo_get`（本板未命中时按继任链只读回溯）；
     - `async_todo_list`（传 `includePredecessors: true` 时附带前任历史条目，默认 `false`）。
   - 对前任已结清历史单的任何写操作（`execution_review`、`execution_continue`、`execution_cancel`、`execution_process_answer` 等）一律 fail-closed。
3. **退休旧壳双重防脑裂**：
   - `sessionRotations[fromOriginSessionId]` 持久化 `{ rotationId, fromOriginSessionId, toOriginSessionId, host, clientRequestId, requestDigest, rotatedAt, reason?, receipt }`。
   - 已退休的 `fromOriginSessionId` 调用以下写操作一律拒绝并返回 `409 SESSION_ROTATED_OUT`：`execution_submit`、`execution_continue`、`execution_review`、`execution_cancel`、`execution_process_answer`、`async_todo_upsert`、`async_todo_delete`、`async_todo_dispatch`、`async_todo_review`、`ticket_proposal_decide`、`remote_agent_spawn`、`remote_agent_message`、`handoff_propose`、`handoff_decide`、`case_open`、`case_node_append`、`case_route_propose`、`case_route_decide`。
   - 配合 `dsh-superagent` 侧 `pre-step` 拦截构成双端防脑裂。

### 3.4 幂等与错误码

| HTTP 状态 | 错误码 | 触发条件 |
| --- | --- | --- |
| `400` | `INVALID_PARAMS` | `from === to`、未知 `host` 或参数校验失败 |
| `403` | `superagent_capability_auth_required` | 缺失或无效的 `X-1agents-SuperAgent-Token` |
| `409` | `IDEMPOTENCY_CONFLICT` | 同一 `clientRequestId` 对应了不同的请求摘要（同键同参幂等返回原回执） |
| `409` | `ALREADY_ROTATED` | `fromOriginSessionId` 已作为来源旋转过 |
| `409` | `ROTATION_CYCLE` | 将形成环或继任链深度超过 `32` |
| `409` | `TARGET_NOT_BOUND` | `toOriginSessionId` 尚未绑定到指定的 `host`（或绑定宿主不一致） |
| `409` | `TARGET_NOT_EMPTY` | `toOriginSessionId` 已有热任务、未删除 Todo 或未 ack 通知 |
| `409` | `SESSION_ROTATED_OUT` | 已退休的 `fromOriginSessionId` 试图发起写操作或新派单 |

## 4. `agent-preset/selected` 协作与 Phase 2 联调验收

### 4.1 监听防拉扯约定

- `dsh-superagent` 在 `Superagent` 记录期望的 `agentPreset`（默认 `dsh-superagent-superagent`，可为 `oneagents-acp-agy2-pm` 等），其 `agent-preset/selected` 监听器仅在事件 preset 与该期望值不一致时纠偏；
- `1acp` `dsh-plugin` 的 `selectAcpRoute` 仅在目标 preset 属于 `oneagents-acp-*` 时记录 ACP 路由，两者互不冲突。

### 4.2 切壳与进程槽位回收

- 本期采用**单向新班次（`agy#1 → standard#2 → agy#3`）+ 归档旧壳**。
- `dsh-plugin` 已有 ~2s 的 `DSH_ACP_ARCHIVE_SWEEP_MS` 归档回收扫描，旧壳被 `dsh-superagent` 归档后，其 ACP 子进程与并发槽位会在 ~2s 内自动释放。

### 4.3 Phase 2 五场景 E2E 验收清单

1. `oneagents-acp-agy2-pm` 启动验证：无 `run_command`/`write_file`/`edit_file`/`invoke_subagent`，保留 `read_file`，`systemPrompt.append` 含 schema 路径说明，0 审批跑通 `/orchestrator/mcp` + `oneagents-conversation`，且 `timeline_*` 在 HTTP MCP 与 stdio 均不可见/拒调；
2. PM 派发在途 A2A task 并触发挂起 `ProcessRequest`；
3. 执行 1 跳 `rotate-session`（`acp-agy-pm → standard`），按顺序完成新壳 `session_bind` → `session_capability_declare(pm: true)` → `session_rotate` → 归档旧壳；
4. 验证新壳无缝查询/审批/验收旧壳在途单并接收终态通知，旧壳写操作触发 `SESSION_ROTATED_OUT` 且 `pre-step` 防脑裂，旧 ACP 子进程 ~2s 释放，前任已结清历史单只读可查；
5. 再次 1 跳切回新的 `acp-agy-pm` 班次，验证 2 跳继任链追溯、`clientRequestId` 幂等重放及网关重启（JSON + SQLite）一致性。
