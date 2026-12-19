---
name: acp-service
version: 1.1.1
description: 使用 @1agents/acp-service 管理 ACP 会话与 DSH 插件，通过 A2A 调用固定角色、派发临时任务、查询父子任务和执行轮次、记录业务验收及处理通知，并回投 Codex/DSH 原会话。也用于小型多会话群聊（room_create/room_members/room_post/room_history）、查看 A2A 工作台（会话分支、任务链、门禁覆盖、待审批、H5 移动端）与 `origin/main` 现已提供的 5 条只读工作台路由（`/traces`、`/traces/:traceId`、`/sessions`、`/sessions/:id/timeline`、`/sessions/:id/handoff`），按 routing.json 标准路由派单（routingRoleId/routingSlot）和异模型只读 CR 审查（sandboxMode read-only、peerJobId），在中途接力时取只读交接单（a2a_session_handoff），并在事后用 exemplar_capture 收藏样板做双源蒸馏（`/distill-evidence` 证据视图是需随 PR-D1 底座合入后才生效的后续路由，本版不提供）。还用于把已记录产物交给另一个角色（handoff_propose、handoff_decide、handoff_offer）、登记共享产物空间、项目/角色候选探查、目标登记、网络技能更新和一键把内置技能同步到各智能体全局目录（skill install/status/uninstall）。用户说群聊、小群、room、交接、下一跳、交给另一个角色、共享产物、接力、复盘、蒸馏或 caseId 时使用。不用于无关的系统巡检或模型配置；执行中的 ACP 会话没有 handoff 工具。
---

# ACP Service

本技能属于 **agent-workflow**（一芥天地 / DreamMate World，一芥智能）。npm 包名仍是 `@1agents/acp-service`，命令名仍是 `acp-service`。

`@1agents/acp-service` 将 Agent runtime、CLI、ACP 服务、DSH 插件和 A2A 实现打进同一个 npm 包。原生 Agent 的可执行文件、登录凭据和模型配置由执行主机提供。

## 选择调用入口

| 用户需求 | 使用入口 | 详细说明 |
| --- | --- | --- |
| 在当前主机运行 Codex、Claude 等 Agent，管理命名会话、队列或流程 | `acp-service <agent> ...` | [ACP CLI 与服务](references/acp.md) |
| 从客户端连接常驻 Agent 服务，使用标准会话与流式交互 | `acp-service serve`，ACP over WebSocket | [ACP CLI 与服务](references/acp.md) |
| 在 DSH 界面使用外部 Agent、原生模型和模式控制 | DSH 中安装同一个包，选择 `ACP · Agent` 预设 | [DSH 插件](references/dsh.md) |
| 手动或定频从本机项目目录发现角色候选 | 可选 Reader CLI 适配，`execution_project_scan/list` 与 `execution_discovery_config_*` | [候选探查](references/roles-and-tasks.md#可选项目与角色候选探查) |
| 创建或调整固定角色，接入网络技能及版本缓存 | 可用时用 `resident-agent` 完成角色管理；API 登记用 `execution_target_*` | [角色管理与任务调用](references/roles-and-tasks.md) |
| 调用已登记的固定角色 | `execution_submit`，指定 resident_agent 的 targetId | [角色管理与任务调用](references/roles-and-tasks.md) |
| 派发一次性临时任务，无需创建角色 | 向 agent_host 目标 `execution_submit`；兼容 `remote_agent_spawn` | [角色管理与任务调用](references/roles-and-tasks.md) |
| 编写/校验原子任务包（Stage 1）、查权威 Schema、给任务追加只读主机路径 | `input.atomicTaskId`；离线 `acp-service task schema\|validate`；`input.readOnlyPaths`（仅 `ro` + 黑名单） | [原子任务包与离线校验](references/roles-and-tasks.md#原子任务包与离线校验stage-1) |
| 查询任务/执行轮次、续派、关闭、记录验收、处理通知 | `execution_*`；按通知类型选择 ack | [角色管理与任务调用](references/roles-and-tasks.md) |
| 把已记录产物交给另一个角色，或登记共享产物空间 | 主会话调用 `handoff_*`；接受后再 `execution_submit` 并带 `handoffId` | [交接](references/roles-and-tasks.md#交接) |
| 把消息或 A2A 完成通知送回已存在的 Codex/DSH 主会话 | 配置 gateway `sessionHosts`，使用 `session_bind`、`session_send` 和投递查询工具 | [原会话排队投递](references/a2a.md#原会话排队投递本次新增) |
| 发起 A2A 子任务、绑定会话、审批过程请求、处理任务单提议或管理待办 | 统一协调者 MCP `acp-service mcp`（Layer A 8 + Layer B 5：`todo`/`task`/`approval`/`discover`/`observe`，与 DSH 原生 1:1 同契约） | [统一协调者 MCP](references/approval-mcp.md) |
| 创建小型多会话群聊、拉取成员、发消息或读历史 | `room_create` / `room_members` / `room_post` / `room_history`；SSE 用 `GET /workbench/rooms/:id/events` | [工作台与标准派单](references/workbench-and-dispatch.md#小型群聊roomstep-2) |
| 为其他 A2A 客户端开放 DSH 能力 | DSH `a2a` 配置、Agent Card、标准 JSON-RPC/SSE | [A2A 调度与收件箱](references/a2a.md) |
| 查看 A2A 工作台（会话分支 / 任务链 / 门禁覆盖 / 待审批 / H5 移动端）与遥测复盘 | `/workbench/ui/` 页面与其只读 `GET /workbench/telemetry/*` 接口 | [工作台与标准派单](references/workbench-and-dispatch.md) |
| 按 routing.json 标准派单（`routingRoleId` + `routingSlot`），或派异模型只读 CR（`sandboxMode: "read-only"` + `peerJobId`） | `task(action="dispatch")`（强制绑定待办）或网关 `execution_submit` | [工作台与标准派单](references/workbench-and-dispatch.md) |
| 中途接力被配额或中断打断的会话，或事后收藏样板做双源蒸馏 | `observe(action="telemetry", view="handoff")`、`GET /workbench/telemetry/sessions/<sessionId>/handoff`、`observe(action="exemplar")`（`GET …/distill-evidence` 是需随 PR-D1 底座合入后才生效的后续路由） | [工作台与标准派单](references/workbench-and-dispatch.md) |

先检查现有服务和安装版本；服务已经可用时直接复用。需要哪种入口就读对应引用文件。不要为了派发一次远端任务重新安装或重启正常运行的服务。

项目探查默认手动，仅读取受控目录元数据和 profile 结构；候选不自动登记为可执行目标，不创建任务、不加载角色代码，也不唤醒主会话。定频由网关后台显式配置，不将主会话轮询作为探查流程。

ACP 管理 Agent 会话、交互与工具权限；A2A 管理跨 Agent 的任务、状态、结果及订阅通知。A2A 指向 DSH 后，DSH 的预设决定由标准 Agent 还是外部 ACP Agent 执行。

## 两层 MCP 分工（多会话 DSH 优先）

DSH 多会话场景把工具面拆成两层，避免每个主会话都依赖静态全局会话环境变量：

1. **层 1：`oneagents-conversation`（会话身份锚点，DSH 内嵌 HTTP MCP，0 子进程）**
   - `session_identity`：只读当前会话身份（`sessionId` / `defaultHost` / `origin`）。
   - `session_bind`：一键把当前会话绑定到宿主；`originSessionId` 与 `sessionId` 都由已鉴权会话锁定，不接受调用方传，之后自动接收 A2A 完成通知与跨会话留言。
   - `conversation_send`：跨对话留言，发件方身份由 HMAC 鉴权的当前会话自动锁死，不接受调用方传 `fromSessionId`；目标绑定时并入其队列与 A2A 通知合并投递。
   - `role_rules_get`：只读热加载当前项目 `.1agents/roles/<roleId>/` 角色规则，不接受 `projectRoot`。
   - 仅在 A2A 子任务执行期自动出现：`ticket_show` / `ticket_mark` / `ticket_self_check` / `ticket_submit` / `handoff_propose`，以及人工接管后的 `submit_to_review`；普通主会话的动态 `tools/list` 会裁剪掉这些任务单/交接工具，减少上下文占用。
   - HTTP 能力按底层真实 Agent 决定：`antigravity` / `claude` / `codex` 及其包装 profile（如 `agy2`）广播 `mcpCapabilities.http: true`，走内嵌 HTTP、0 子进程；其它（如 `grok-build`、包装 `grok-build` 的 `codex-temp`）广播 `http: false`，保留 stdio 兜底。

2. **层 2：`a2a-gateway`（经 `dreammate-node` 渐进式披露）**
   - 通过 `dreammate_search_tools` → `dreammate_inspect` → `dreammate_invoke` 逐层发现并调用：统一任务派发 / 查询 / 审批 / 验收 / 订阅 / 远端进程管理。
   - 多会话 DSH 优先使用 `oneagents-conversation`（会话身份与留言）+ `a2a-gateway`（任务面）组合，不再依赖静态全局会话环境变量驱动的 `mcp-a2a-approval`。

### Pi（`pi-acp`）会话的 MCP 桥接与网关别名兜底

`pi-acp` 适配器不把 ACP `session/new` 的 `mcpServers` 转发给底层 `pi`，因此 DSH 中的 Pi 会话通过以下三项机制与 AGY 对齐（不修改 `pi` / `pi-acp` 源码）：

- **层 2 全局静态挂载（`~/.pi/agent/mcp.json`）**：配置 `dreammate-node`（`url: "http://127.0.0.1:36908/mcp"`, `exposure: "direct"`），可用 `pi mcp list` 自检连通性。
- **层 1 会话级动态桥接（`oneagents-conversation`）**：DSH 插件在 ACP 会话绑定时同步原子写入 `0o600` 回环描述文件 `~/.1agents/pi-mcp-bridge/<sha256(agentSessionId)>.json`；Pi 扩展 `~/.pi/agent/extensions/oneagents-conversation-bridge.js`（源码位于 `packages/dsh-plugin/assets/pi-extension/oneagents-conversation-bridge.js`）在 `session_start` / `before_agent_start` 按当前 `PI_SESSION_ID` 读取并调用 `pi.registerMcpServer('oneagents-conversation', { url, headers, exposure: 'direct' })`（仅接受 loopback HTTP URL，DSH 换端口/令牌自动重挂）。
- **网关侧会话别名兜底（`session_alias_register` / `session_alias_resolve`）**：DSH 插件同时把 `PI_SESSION_ID` / `acpSessionId` 注册为当前 DSH `originSessionId` 的别名（持久化于 `gateway.json` 与 SQLite `session_aliases` 表）。即使模型退回 CLI 误传底层 `PI_SESSION_ID` 调用 `execution_submit` / `execution_get` / `execution_list` / `session_bind`，网关入口也会自动归一到规范 DSH `originSessionId`，确保顶栏「A2A 子任务」标签与通知回投不丢失；排查时可用 `echo '{"sessionId":"<id>"}' | acp-service a2a invoke session_alias_resolve` 只读核对。

## 只读协作事件流与来源过滤（Step 1）

- **`GET /workbench/tasks` / `GET /workbench/approvals` 支持可选 `originSessionId`（1..512）**：只返回归属该来源会话的任务；审批还包含其整棵委派子树（请求祖先链含该来源）。未传时行为完全不变。
- **`GET /workbench/events`（SSE，只读）**：与其余 `/workbench/*` 同一鉴权与跨域守卫，`text/event-stream`，支持 `originSessionId` / `jobId` / `afterEventId`（或 `Last-Event-ID`）/ `includeSnapshot=0|1`。首帧 `snapshot`，随后 `task_updated` / `process_request` / `process_request_resolved`；事件按来源（含祖先来源）与任务过滤，环形缓冲（默认 200）淘汰后旧游标收到 `resync_required`。连接上限默认 64，15s 心跳，`server.close()` 主动关闭所有流。
- 事件与 `task_get` 均不泄露 prompt / token / secret；`resultSummaryPreview` 截断 ≤240 字符。

## 安装与技能发现

需要 Node.js `>=22.15.0`。安装指定版本或用户提供的构建包；A2A 命令以实际安装版本的帮助输出为准，源码功能不代表 npm 上的旧版本已包含它。

```sh
npm install -g @1agents/acp-service
acp-service --version
acp-service --help
acp-service a2a --help
acp-service --skill list
acp-service --skill show acp-service
```

此技能随包保存在 `skills/acp-service/`，可独立导出，包含引用文档和 UI 元数据：

```sh
acp-service --skill export acp-service > acp-service-skill.tar
# 用户需要为当前项目安装技能时：
acp-service --skill install acp-service --agent codex --scope repo
```

`--skill` 同时保留内嵌 runtime 的 `acpx` 技能。`acp-service` **不带参数会启动 ACP 常驻服务**；查看帮助要显式传 `--help`。

### 一键同步到多智能体全局目录（`skill` 子命令）

`--skill` 是单项目安装；要把**同一个**内置技能一次性铺到本机各智能体的全局技能目录，用子命令 `skill`（与 `--skill` 互不影响）：

```sh
acp-service skill status                     # 只读：每个目标当前是 链接 / 拷贝(current|stale) / 未安装 / 不归本安装器管理
acp-service skill install                    # 默认软链：npm 升级后各智能体自动跟随
acp-service skill install --mode copy        # 复制快照并写 .acp-service-skill.json 标记（有加载器不跟随软链时用）
acp-service skill uninstall                  # 只删本安装器创建的条目
```

- 目标：`agents`(`~/.agents/skills`)、`claude`、`codex`、`dsh`、`gemini`、`antigravity`(`~/.gemini/antigravity/skills`)、`grok`、`magpie`(`~/.config/magpie/library/skills`)，并自动发现 `~/.1agents/acp-profiles/<name>/.agents/skills`。
- 常用参数：`--agent <a,b>` 只处理指定智能体（显式指定会为其创建目录）；`--force` 才允许替换/删除不归本安装器管理的同名条目；`--dry-run` 只报告不落盘；`--home <dir>`、`--no-profiles` 用于隔离环境；`--json` 供脚本读取。`--mode` 只属于 `install`，`uninstall` 与 `status` 都拒绝它。
- 退出码：全部成功（含 `unchanged`/`skipped`/`absent`）为 `0`；参数错误，或 `install`/`uninstall` 有目标被拒（`blocked`）且未加 `--dry-run` 时为 `1`。被拒时报告仍完整输出，脚本据此判断「没装成」，不会把全部 `blocked` 误判为成功。
- 与同包内嵌 `dsh-a2a` 安装器兼容：`@1agents/dsh-a2a` 会写 `.installed-by-dsh-a2a.json` 安装同一份技能。带该标记的目录被识别为**同包自有拷贝**（`status` 显示 `拷贝（current|stale…；由同包 dsh-a2a 写入）`），不是 `foreign`，因此免 `--force` 即可升级、接管或卸载；两个标记文件都不参与 `skillTreeDigest`，内容一致的拷贝直接判为 `current`。
- 安全边界：未指定 `--agent` 时只处理本机已安装的智能体（其余 `skipped`）；同名目录或指向别处的软链默认 `blocked`，原内容零改动；安装前先校验 `SKILL.md` frontmatter，非法即失败；替换已存在条目走「同目录临时准备 → 旧条目改名备份 → `rename` 切换（失败回滚）→ 清理备份」，绝不先 `rm` 后 `rename`。

全部判定与参数以 `acp-service skill --help` 为准。

## 异步调用纪律

常驻角色的技能放在其工作目录的 `.agents/skills/`（Claude Code 经 `.claude/skills` 软链读取），由 DSH、Codex 或 Claude Code 在会话开始时自行加载；宿主只在第一条消息前加角色说明和技能指南路径。不再有技能锁，续派读目录当前内容。技能的复制与更新在派单前的独立阶段用 `acp-service roles sync` 完成，详见项目 `.1agents/README.md`。

开发、部署与回归先独立完成。所有任务提交并保存回执后必须立即结束本轮；只有实际通知唤醒后才单次读取回执、记录结论、ack 并答复。禁止主会话主动轮询 get/list/inbox、sleep/wait 等完成、读取子会话日志/进程，或重复文件/hash/图像/事实验收。用户明确要求单次查询/取消时只执行该动作；受理未知不自动重派。此纪律限定主会话调用，不关闭后台网关的状态核对能力。

`task(action="query", jobId)` / 对外 `/invoke` 的 `execution_get` 还会对同一调用方、同一 job 的 30 秒内重复查询直接短路并返回当前账本状态，附可选 `pollingReminder`（含 `message`、`retryAfterMs` 等）。账本由后台 reconcile 按 `pollIntervalMs`（默认 3 秒）持续刷新，所以返回的是当前已保存视图，不是冻结 30 秒前的旧状态；节流窗口内只是不再额外触发远端刷新。收到提醒说明 A2A 任务正在异步执行、不阻塞调用方；完成或需要处理时系统会主动提醒，无需继续轮询。`acp-service rsi` 等需要按需刷新的内部编排、分页列表的内部详情读和 `task(action="review")` 的内部读会显式发送 `x-1agents-query-fresh: 1` 头绕过该守卫；首次查询与窗口外查询不受影响，不同任务/调用方互不影响。

普通固定角色/临时任务按下面及 [API 路由](references/roles-and-tasks.md) 直接提交。`scripts/a2a-caller.py` 是现稿 PPT 独立只验收与 Codex 计步专用入口，仅该场景读取 [只验收计步流程](references/async-caller.md)；不要为普通任务伪造 PPT 报告字段或沿用其“不接受原稿”的结论。

## 远端任务的最短工作流

如果宿主已有 DreamMate 工具，检索服务 `a2a-gateway`，按需查看方法契约，再通过 `dreammate_invoke` 调用。没有 DreamMate 时，使用同名 CLI `a2a invoke`；两者调用同一个 gateway。

### 统一协调者 MCP（5 个领域工具，替代旧版 28 工具 `a2a_*`）

`acp-service mcp` 与 DSH 插件共享同一套 **5 个 Layer B 领域工具**（需 PM 戳；外部 stdio 客户端另附 8 个 Layer A 会话/对话/小群工具）：

- **`todo`**（`action: "list" | "update"`）：查询或维护当前总会话待办板；非删除项 `goal` 必填且 ≥ 8 码点、禁止占位词。
- **`task`**（`action: "dispatch" | "continue" | "query" | "review" | "cancel" | "ack"`）：`dispatch` 强制四选一进待办（`todoId | todo | todoIds | todos`），单任务支持内联 `todo: { todoId, title, goal }`，`remote` 自动归一为 `host:<remote>`；自动补 `clientRequestId` 并锁定 `initiatedBy/decidedBy: coach`。
- **`approval`**（`action: "list" | "answer" | "decide_proposal"`）：查看待审批、审批过程请求（`approved | rejected`，`question` 与提权由网关硬拒 403）、裁决任务单改进提议。
- **`discover`**（`action: "targets" | "role_rules"`）：列举可用目标与 `.1agents/tasks/*` 原子任务包，或只读加载角色规则。
- **`observe`**（`action: "telemetry" | "exemplar"`）：只读 `/workbench/telemetry/*`（需 `A2A_WORKBENCH_TOKEN`）或收藏蒸馏样板。

完整示例、注册命令及与页面强人工关口（`PAGE_ONLY_ROUTES`）的安全边界见 [统一协调者 MCP](references/approval-mcp.md)。

1. 取得当前主会话的稳定 ID，作为 `originSessionId`；保留真实会话归属，不使用每次随机生成的 ID。
   如需自动回投，先将该 ID 用 `session_bind` 绑定到已配置宿主和真实原会话 ID；未绑定时保留原收件箱/webhook 路径。
2. 固定角色使用已登记 target 绑定的执行位置和预设；临时任务明确 agent_host target、远端绝对目录及预设。完整任务说明均需自包含，远端会话不会自动继承主会话上下文。
3. 调用已登记目标的 `execution_submit`（或兼容 `remote_agent_spawn`），保存 job/attempt/task/context/session 与实际预设；受理不等于完成。随后立即结束本轮。
4. 真实通知唤醒后，只读取一次交付回执及本次合同要求的新报告，核对身份与版本绑定，保存处理结论，再按通知类型 ack。需要业务接受时另记 `execution_review`。独立角色的验收不由主会话重复执行。
5. 统一账本任务使用 `execution_continue` 保留 job、新建 attempt；独立工作重新 submit。兼容流程用 `remote_agent_message` 复用远端会话并返回新 taskId。关闭父任务用 `execution_cancel`，需要时指定 cascade，详见 API 路由。
6. 要把这一轮产物交给另一个角色时，先 `handoff_get` 或 `execution_get` 取当前 `resultRevision` 与 `resultDigest`，再 `handoff_propose`。提议和接受都不派单；`handoff_decide` 接受后，另调 `execution_submit` 并带上返回的 `handoffId`。不要在执行中的 ACP 会话里找 handoff 工具，那里没有。

```json
{
  "remote": "wsl-dsh",
  "originSessionId": "actual-parent-session-id",
  "cwd": "/home/scott",
  "agentPreset": "standard",
  "prompt": "执行只读系统健康巡检：采集 CPU、内存、磁盘与服务状态，给出时间和证据；不得修改设置、重启、安装或读取凭据。"
}
```

工作目录与预设必须存在于远端部署，且先区分远端 A2A 宿主类型：
- **完整 DSH + ACP 插件宿主（`@1agents/acp-service` / `DshA2ABackend`）**：支持 `standard`（可传 `provider`/`model` 选目录内模型）及该宿主实际启用的 `oneagents-acp-*` 外部 ACP 预设（如 `oneagents-acp-codex`、`oneagents-acp-grok-build`）。
- **独立纯 DSH 宿主（`@1agents/dsh-a2a` / `oneagents-dsh-a2a` / `HeadlessDshBackend`）**：不经 ACP 服务，**仅支持 `standard`（或省略 `agentPreset`）与宿主 profile 自身配置的模型**；向这类宿主传 `oneagents-acp-*` 或其它非 `standard` 预设会直接失败（`PRESET_UNSUPPORTED`），传请求级 `provider`/`model` 也会失败（`MODEL_SELECTION_UNSUPPORTED`）。不走 ACP 是为了避免维护两套消息通知体系、简化系统以保障长期稳健性；早期同时支持 DSH 与 ACP 属于过渡策略，现已明确收紧入口，先确保 `standard` 稳定跑通，后续再视情况评估是否放开 ACP。

需要外部 ACP Agent（如 `oneagents-acp-codex`、`oneagents-acp-grok-build`）时，必须派发到挂载 `@1agents/acp-service` DSH 插件的目标；向 `@1agents/dsh-a2a` 目标派单时仅传 `standard` 或省略 `agentPreset`，且不传 `provider`/`model`。省略 `agentPreset` 会用 **A2A 服务端配置的默认预设**，它可能与 DSH 界面默认值不同。

## 会话、模式与模型

| 概念 | 当前行为 |
| --- | --- |
| `cwd` | gateway 的 spawn 必填；是远端现有绝对路径，不能传本机路径代替 |
| `agentPreset` | 选择 DSH Agent 的组成；gateway 可省略并使用远端 A2A 默认值。`oneagents-acp-*` 仅适用于 `@1agents/acp-service` DSH 插件宿主；`@1agents/dsh-a2a`（headless/SDK）宿主仅接受 `standard` 或省略，传其它值报 `PRESET_UNSUPPORTED` |
| 标准 DSH 模型 | `standard` 使用该 DSH 部署的默认 provider/model，不固定为某一厂商；完整 DSH 插件宿主支持请求级 `provider`/`model`，`@1agents/dsh-a2a` 宿主仅使用 profile 预配置模型（请求级覆盖报 `MODEL_SELECTION_UNSUPPORTED`） |
| ACP Agent 模型/模式 | 由原生 Agent 提供，通过其公布的配置选项或模式切换 |
| A2A `modelId` / `modeId` | spawn 和 `metadata.1agents` 没有这些参数。模型名称写进 prompt 不会改 ACP 配置。试跑时在 DSH 的 ACP 设置里被该 Agent 接受的值，按工作区和 Agent 记在插件里，之后该 Agent 的新建会话会自动回放 |

例如某部署默认配置为 `minimax-cn / MiniMax-M3` 时，`standard` 会调用它。应读取 DSH 模型目录/配置，并用会话实际请求记录中的 provider/model 核对；Agent 自述身份不足以证明模型路由。

## 可靠性与宿主边界

- ACP service session ID、原生 Agent session ID、A2A task ID、A2A context ID、DSH session ID 是不同标识。保存返回值，按各自 API 使用。
- gateway 重启可恢复任务记录和未确认通知；DSH 执行主机重启会将被中断的非终态任务标为失败，不能承诺自动续跑。
- 网络离线可能返回缓存与 `stale: true`，不等于远端任务失败。SendMessage 响应不明确时先核对，不盲目重发。
- DSH 的直接 webhook 为尽力投递；gateway 的持久收件箱和后台查询负责补齐，配置宿主通知接收端后还能重试投递。
- 本次源码新增的 `session_*` 工具通过 Codex 原生 `queue` 或 DSH 宿主 `queue` 投递到原会话；需先配置和绑定，不能假设已安装旧版本或现有部署包含它。普通 MCP 连接本身不提供回投，且此包没有接管 Codex 原生 `spawn_subagent`。
- 投递 `accepted` 只代表宿主接受排队，不代表模型执行、业务处理或通知已确认。处理完结果后按实际通知类型调用 `remote_agent_ack` 或 `execution_ack`；自动回投不自动记录业务接受。
- `session_delivery_get` 返回 `unknown` 时先核对宿主是否已入队；`rejected` 表示已明确拒绝，需要先排除阻碍。两者均不自动重发，并阻塞同一 origin 后续投递。`session_delivery_resolve` 只处理这两种状态；`accepted: false` 必须表示确认未受理且可重新尝试，不能表示“还没处理”。
- 同一 `originSessionId/messageId` 只能对应同一正文；重试复用原 ID。公开 `session_send` 禁止使用保留前缀 `a2a-notice:`。DSH 的稳定 requestId 有助于幂等，不能据此承诺 exactly-once 或跨重启无重复。
- 宿主传输 ID 稳定派生自 `sha256([originSessionId, messageId])`，隔离不同 origin 的同名消息；工具仍使用原 messageId，`hostReceiptId` 由宿主回执决定。
- 投递记录写盘失败会停止继续投递并使健康检查返回 503。先修复存储再重启 gateway，按已持久化记录恢复；不要依赖失败后的内存状态继续发送或解除阻塞。
- 任务权限取决于用户授权、执行主机、DSH/原生 Agent 策略；“只读”任务应在 prompt 中写明动作边界。不要默认启用 `--approve-all` 或将凭据放进 prompt、结果和工具参数。

报告时说明受理、执行、完成和通知处理各阶段的实际状态，给出真实任务 ID及关键结果；无法验证的硬件或模型能力应明确标注。
