# 角色管理、固定角色调用与临时任务

这是统一 API 技能的任务路由。`resident-agent` 若已安装，用于创建和维护专职角色；本技能负责实际接口调用。领域方法仍由角色引用的技能负责。创建角色是管理阶段，日常调用不重复创建或部署角色。

## 两层 MCP 分工（先读这个）

多会话 DSH 里工具面分两层，主会话优先按此组合：

- **层 1 · `oneagents-conversation`（会话身份锚点，DSH 内嵌 HTTP MCP，0 子进程）**：`session_identity`、`session_bind`、`conversation_send`、`role_rules_get` 常驻；A2A 子任务执行期自动出现 `ticket_show` / `ticket_mark` / `ticket_self_check` / `ticket_submit` / `handoff_propose`，人工接管后出现 `submit_to_review`；普通主会话动态裁剪任务单/交接工具。`session_bind` 与 `conversation_send` 的 origin/发件方身份都由已鉴权会话锁定，不接受调用方伪造。
- **层 2 · `a2a-gateway`（经 `dreammate-node` 渐进式披露）**：`dreammate_search_tools` → `dreammate_inspect` → `dreammate_invoke`，统一任务派发/查询/审批/验收/订阅/远端进程管理。

日常主会话用「`oneagents-conversation`（身份与留言）+ `a2a-gateway`（任务面）」，不再依赖静态全局会话环境变量驱动的 `mcp-a2a-approval`。

> **Pi（`pi-acp`）补充**：因 `pi-acp` 丢弃 ACP `mcpServers`，Pi 会话由 `~/.pi/agent/mcp.json` 提供全局 `dreammate-node`（`exposure: "direct"`），由 `~/.pi/agent/extensions/oneagents-conversation-bridge.js` 读取 DSH 插件写入的 `~/.1agents/pi-mcp-bridge/<sha256(agentSessionId)>.json` 动态挂载会话级 `oneagents-conversation`；同时网关侧通过 `session_alias_register` / `session_alias_resolve` 自动把 `PI_SESSION_ID` / `acpSessionId` 归一到规范 DSH `originSessionId`，防止退回 CLI 派单时丢失「A2A 子任务」标签。

## 三种工作

| 请求 | 操作 | 所需信息 |
| --- | --- | --- |
| 创建固定角色 | 配置角色与宿主，再登记 resident_agent 目标 | 职责、技能分发目录、预设、工作根目录及交付约定 |
| 调用固定角色 | `execution_submit` 到已有 resident_agent target | targetId、完整任务要求；cwd/preset/role 由目标固定 |
| 一次性临时任务 | `execution_submit` 到已有 agent_host target | targetId、执行端 cwd、preset、完整任务要求；无需创建角色 |

没有一条 `role_create` API 可完成全部创建与部署。`execution_target_create` 只登记目标，不生成 persona/profile、不安装技能、不配置宿主、不证明模型能执行。固定角色的持久配置可反复接单，每个独立任务仍创建独立执行上下文；同目录不等于同会话。

## 可选项目与角色候选探查

已配置 `projectDiscovery` 时，网关通过 Session Reader 的 `1session projects --json` CLI 读取项目/PWD 元数据，并只读检查 `.1agents/roles/*/profile.json` 结构。Reader 没有 projects HTTP 接口；不臆造该接口，不安装 Reader，不读会话全文、ROLE 或脚本，不加载角色代码。能力为可选集成，缺失时保留手填目录。

可信网关配置为 `projectDiscovery:{readerExecutable,allowedRoots,explicitRoots?,timeoutMs?,maxProjects?}`：readerExecutable 指向已安装 CLI，allowedRoots 为非空绝对路径列表，explicitRoots 可补充已知项目根，timeoutMs 默认 15000、maxProjects 默认 200。任务参数不能更换可执行文件或扩展根目录范围。公开配置示例位于工程 `.1agents/config/project-discovery.example.json`，示例本身不自动激活服务；未配置时接口明确返回未启用，不隐式扫描。

| 可信管理接口 | 参数与行为 |
| --- | --- |
| `execution_project_scan` | `{}`；显式扫描一次，返回并保存有界候选与诊断 |
| `execution_project_list` | `{}`；读取已保存快照，不触发 Reader |
| `execution_discovery_config_get` | `{}`；读取持久的 manual/interval 模式与 intervalMs，不扫描 |
| `execution_discovery_config_update` | `{mode:"manual"}` 或 `{mode:"interval",intervalMs:60000}`；intervalMs 在定频模式必须显式填写，范围 60000–86400000 |

默认 manual；用户选择定频后，由网关后台扫描，切回 manual 停止周期扫描。目录探查不派模型任务、不创建或注册目标、不产生任务完成通知、不唤醒原主会话；主会话只执行用户要求的一次管理动作，不循环 scan/list 等待变化。

快照及模式保存在 `.1agents/state/a2a-gateway/project-discovery/discovery.json`，失败时保留旧候选并标 partial/stale。依据诊断与读取时间使用候选，不能把陈旧目录当作当前可执行位置；本机路径也不能默认当作远端 cwd。角色候选仍需完成宿主映射、运行环境和目标登记，目录权限由实际执行端接单验证。本次只实现发现；一键填入任务 cwd、自动注册目标及新工作台 UI 不属于本次能力。

## 创建与更新角色（管理阶段）

1. 复用当前网关、宿主及认证配置，明确职责、工具权限、读写目录、输入和交付。技能名即工作目录 `.agents/skills/<name>` 的目录名；能力网络或分发目录只是来源，发现结果不等于已放进工作目录。
2. 创建薄 `ROLE.md` 与角色 profile。profile 字段为 `id/version/instructionsPath/skills/entrySkill`；skills 每项包含 `key/name`，`name` 即 `.agents/skills/<name>` 目录名，profile 不允许其他字段。不要把登记清单误当原生 profile，也不要把领域脚本和模板写入 persona。源码示例见工程 `.1agents/roles/ppt-beautifier`；项目运行数据统一放在 `./.1agents/`。
3. 在执行宿主 `a2a.roleSkills` 配置可信的 `profiles: {逻辑roleId:绝对profile路径}`；可选 `presetRoles` 仅为专用 preset 自动绑定。通用 preset 不隐式改成某领域角色。DSH/Codex 共用宿主加载入口；运行依赖和工具仍由宿主管理。
4. 有专用预设时安装/更新该预设；也可使用已可用的通用预设配合目标绑定的 roleId。凭据只在受保护宿主/网关配置。需要重载共享宿主时先确认没有运行中会话。
5. 复用已登记 connection，通过可信本机管理入口登记或更新 resident_agent target。最小登记参数如下，值均需替换为真实部署值：

```json
{
  "targetId": "my-role",
  "kind": "resident_agent",
  "name": "角色显示名",
  "connectionId": "registered-connection",
  "binding": {
    "cwd": "/absolute/existing/role-workspace",
    "agentPreset": "installed-preset",
    "roleId": "host-configured-role-id",
    "loadRole": true
  }
}
```

`execution_target_update` 参数是 `targetId/expectedConfigVersion?/patch`；`patch.binding` 按整体替换，保留未改的 cwd/preset/role/目录限制。目标管理方法只开放可信本机管理入口，不能当远端公开任务 API。

6. 在管理阶段用 `acp-service roles sync` 把技能（含资源）放进工作目录，或用 `roles check` 核验，并核验宿主配置；只有用户授权实际试单时才测试模型执行和通知闭环。HTTP 200、目标已登记或 preset 可见仅证明对应管理步骤。

目录约定：角色定义为 `.1agents/roles/<role>`，角色技能在其工作目录的 `.agents/skills`（`.claude/skills` 软链过去），角色 bundle/工作目录/产物/状态为 `.1agents/runtime/<role>`，项目网关账本与通知为 `.1agents/state/a2a-gateway`；私密配置在 `.1agents/config`，不提交 Git。

技能放进角色的工作目录：`acp-service roles sync --profile PROFILE --cwd 工作目录 --source 分发目录` 把 profile 点名的技能（含大文件资源）从分发目录复制到 `工作目录/.agents/skills/`，并把 `工作目录/.claude/skills` 软链到它；`roles check` 只核验与补链。DSH、Codex 在会话开始时读 `.agents/skills`，Claude Code 读 `.claude/skills`。技能不再经能力网络下载、不再锁定版本，新旧任务和续派都读目录当前内容；漂移由验收规则兜底。Skill Manager 只作分发源数据。

## 调用固定角色

先读已登记 target；确认已具备原主会话绑定和输入条件后提交。以下为 `execution_submit` 的合法结构，示例不代表已执行：

```json
{
  "originSessionId": "actual-parent-session-id",
  "targetId": "ppt-beautifier",
  "clientRequestId": "stable-request-id",
  "title": "演示文稿设计",
  "input": {
    "prompt": "按已冻结合同执行，说明输入路径、授权目录、受众、交付要求和验收边界；完成后给出真实产物链接。"
  }
}
```

固定目标禁止传 `input.cwd/agentPreset/roleId/driver`，即使值与绑定相同也拒绝。任务目录等检查和系统产物清单使用 `input.preflight/resultContract`，详细字段见 [A2A](a2a.md#派单前预检和系统结果元数据)。需要由项目总结→制作→独立验收自动推进的完整 PPT 交付，应选择部署中绑定 `driver=ppt_delivery` 的目标及其输入契约；普通 PPT 角色调用只执行当前合同。

## 派发临时任务

向已登记的 agent_host 目标调用同一个 `execution_submit`，每单提供执行端目录与 preset：

```json
{
  "originSessionId": "actual-parent-session-id",
  "targetId": "registered-agent-host",
  "clientRequestId": "stable-temporary-request-id",
  "input": {
    "cwd": "/absolute/existing/project",
    "agentPreset": "oneagents-acp-codex",
    "prompt": "只读总结该项目，在本任务授权目录保存报告；不得修改项目源码。"
  }
}
```

preset 必须在执行宿主真实可用，且与目标宿主类型匹配：`oneagents-acp-*`（外部 ACP Agent）仅适用于挂载 `@1agents/acp-service` DSH 插件的宿主（`DshA2ABackend`）；独立 `@1agents/dsh-a2a`（`HeadlessDshBackend`）宿主仅支持 `standard`（或省略 `agentPreset`）与宿主 profile 预配置模型，传 `oneagents-acp-*` 会报 `PRESET_UNSUPPORTED`，传请求级 `provider`/`model` 会报 `MODEL_SELECTION_UNSUPPORTED`（独立纯 DSH 宿主不走 ACP 是为了避免维护两套消息通知体系、简化系统保障长期稳健性；早期同时支持 DSH 与 ACP 为过渡策略，现明确收紧先确保 `standard` 跑通，后续再视情况评估是否放开 ACP）。要用普通 DSH 时显式选 `standard`。临时任务无需新建角色或复制技能。若需复用宿主已配置的网络角色，可显式传 `input.roleId`，仍不能自定义 profile、网络地址或缓存根。兼容旧客户端可使用 `remote_agent_spawn`，见 [A2A](a2a.md#远端任务工具)。

## 原子任务包与离线校验（Stage 1）

一个原子任务包放在 `<projectRoot>/.1agents/tasks/<atomicTaskId>/`，至少含 `task.json` 与 `SKILL.md`，可选 rubric 文件。`execution_submit` 传 `input.atomicTaskId` 即可，网关在派单前用与离线 CLI **完全相同**的加载器校验，并把规格 **冻结** 进账本；之后只读冻结副本，任务包中途被改也不影响本任务的门禁与下一步。

`task.json` 是 `.strict()` 契约，未知字段直接拒绝。字段约束：

| 字段 | 约束 |
| --- | --- |
| `schemaVersion` / `kind` | 固定 `1` / `atomic_task` |
| `id` / `version` | `id` 必填且与目录名一致（`^[a-z0-9][a-z0-9._-]{0,127}$`）；`version` 必填 |
| `skillPath` | 相对路径，默认 `SKILL.md`，必须真实存在且不得逃出任务包 |
| `inputs` / `outputs` | 可选端口数组，每项 `{name, path?, required?, description?}`，`path` 为相对路径 |
| `gates.script` | 可选 `{runner, required?}`；声明后网关在轮次 `completed` 时**实测** `runner`，以实测结果签发权威回执 |
| `gates.rubric` | 可选 `{path, enforcement?("observe"\|"block"), threshold?}`，`threshold` 在 0–1 |
| `suggestedNextSteps` | 最多 3 条 `{taskId, when, afterGate?, inputsHint?}`；与旧别名 `nextSteps` 二选一，不能同时出现 |

**离线命令（与网关同一校验）：**

```bash
# 权威 Schema 与最小合法样例（--json 输出纯 JSON：{ taskSchema, receiptSchema, examples }）
acp-service task schema
acp-service task schema --json

# 两种等价写法，退出码 0 = 合法（打印 id/version/digest/taskDir/门禁摘要）；1 = 非法（清晰字段错误，无堆栈）
acp-service task validate <projectRoot> <atomicTaskId>
acp-service task validate <projectRoot>/.1agents/tasks/<atomicTaskId>
```

**`atomicTaskReceipt` 权威回执**（worker 写回，`.strict()`）：

```json
{ "schemaVersion": 1, "atomicTaskId": "deck-polish", "ok": true,
  "checks": [{ "id": "layout", "ok": true, "detail": "grid verified" }] }
```

回执三通道按此顺序读取：`metadata.1agents.result.atomicTaskReceipt` → `<jobDirectory>/atomic-task-receipt.json`（realpath 校验且 ≤64 KiB）→ 最终答复末尾最后一个合法 ` ```json ` 块。声明了 `gates.script.runner` 的任务，网关会把**实测**回执写入 `<jobDirectory>/atomic-task-receipt.json`，worker 在正文里伪造 `ok:true` **不能**覆盖网关实测的 `ok:false`。`suggestedNextSteps` 永远由网关按冻结规格、且仅在 `completed && 回执 ok` 时下发；回执里自带的 `nextSteps`/`suggestedNextSteps` 会被丢弃。

**受控只读路径 `input.readOnlyPaths`**：需要让任务读取工作区之外的主机路径时，传 `input.readOnlyPaths: ["/abs/dir", "/abs/file.md"]`（1–32 条、绝对路径、真实存在）。网关在 `ledger.prepare` 之前 fail-closed 校验（realpath + 敏感路径黑名单：`/`、`/etc`、`/System`、`/Library`、`/usr`、`/bin`、`/sbin`、docker/containerd socket、`$HOME` 根与其祖先、`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.config/1agents`、`~/.1agents` 的 config/state/acp-profiles/certs 等），通过后作为宿主的 **只读** 授权（`ro`，绝不下发 `rw`）并随账本继承到 `execution_continue`。任一非法条目会让整单在 `ledger.prepare` 之前失败，零孤儿派单。**宿主只读放行生效于 DSH 插件宿主（`DshA2ABackend`，经 `applyPathFence` 授予 `ro`）；独立 `@1agents/dsh-a2a`（`HeadlessDshBackend`）只做 preflight 校验，不落 OS 层只读围栏。** 常规文件只按声明路径授予自身 `ro`，不会扩权到其父目录。

`outputs[].path`（如 `articles/{{slug}}.md`）会被自动推导为 `resultContract.allowedOutputRoots`（工作区内相对目录），避免正式产物只落在工作区被误判为 `artifact-outside-job-directory`。`{{<name>}}` 形式的前缀从 `input.<name>` 解析；解析不到或解析出不安全值时不授予宽泛根。

## 账本、通知与处理

提交参数共同使用 `originSessionId/targetId/input`，建议稳定 `clientRequestId`；返回后保存 `sourceId/jobId/attemptId` 及可用的 `remote/taskId/contextId/sessionId`，立即结束本轮。受理未知不自动换编号重派。父子任务用 `parentJobRef:{sourceId,jobId}` 和可选 `parentAttemptId/purpose/resultRevision/replacesJobRef` 关联，不另造“外层任务”术语。交给另一个角色用下面的交接，不用 `execution_continue` 换目标。

| 操作 | 方法与关键参数 |
| --- | --- |
| 通知后或用户明确要求的单次读取 | `execution_get {originSessionId,jobId}`；保留历史 attempt，查询不唤醒主会话 |
| 同一调用方 30 秒内重复查询同一 job | 对外 `/invoke` 路由直接短路并返回当前账本状态（后台 reconcile 每 `pollIntervalMs` 刷新，默认 3 秒；不是 30 秒旧状态），附 `pollingReminder`：A2A 任务可异步执行、不阻塞，任务完成或需要处理时系统会主动提醒；不要用它轮询推进任务。`acp-service rsi`、列表内部详情读、`task review` 内部读带 `x-1agents-query-fresh: 1` 豁免；`remote_agent_get` 仅在记录带 `ledgerJobId` 时共享窗口 |
| 同任务继续/返工 | `execution_continue {originSessionId,jobId,input,clientRequestId?}`；保留原 job，增加执行轮次 |
| 关闭任务并取消子任务 | `execution_cancel {originSessionId,jobId,cascade?}`；PPT 交付默认级联，通用任务需显式 cascade=true；未决取消不能冒记全部停止 |
| 记录业务接受/退回 | `execution_review {originSessionId,jobId,attemptId,resultRevision,resultDigest,reviewStatus,decidedBy,note?}`；reviewStatus 为 pending/accepted/changes_requested，值来自真实当前回执；decidedBy 必填，人写 `{kind:"person"}`，教练写 `{kind:"coach",agent,sessionId}`，`acp-service a2a invoke` 会按运行环境自动填写 |

通用 A2A 结果完成后由账本自动生成轮次内 `resultRevision` 与 `resultDigest`；从 `execution_get` 或 `remote_agent_get` 取真实值，不用技能 revision、请求中的父子关联版本或手工编号替代。digest 覆盖结果正文、回执引用、链接及宿主返回的文件大小/SHA256 清单；没有清单时不代表已验证文件字节。重复读取/重启保持版本稳定，结果变化追加新版本，`execution_get/list` 的 `resultHistory` 和 `attempts[].resultHistory` 留存版本快照。只接受当前已完成且结果可用的轮次及版本；新结果不继承旧验收。升级从缓存回执补齐旧任务缺失版本，不重派、不自动验收；需补登时核对本地既有结论与同一回执的身份、正文和产物清单后另调 `execution_review`。

**按实际通知类型选择收件箱和 ack，不能按提交方法推断。** 普通 resident_agent/agent_host 即使由 execution_submit 提交，也可能返回 A2A 通知。

| 通知定位 | 单次读取 | 保存结论后的确认 |
| --- | --- | --- |
| A2A 通知，含 remote/taskId | `remote_agent_get` 或已保存 job 的 `execution_get`；无 task 定位时用 `remote_agent_inbox` | `remote_agent_ack {originSessionId,noticeId}` |
| 领域交付通知，含 sourceId/jobId/attemptId | `execution_get` 或 `execution_inbox` | `execution_ack {originSessionId,noticeId}` |

业务接受和通知 ack 分开记录，均不能替代执行成功或独立验收证据。通知正文和已有产物不等于最终交付通过。主会话不主动轮询、不读子会话日志、不重复验收；真实通知后只核对合同要求的回执/新报告、记录结论并确认。现稿 PPT 只验收及 Codex 四步计数另用 [专用流程](async-caller.md)，普通任务不套用其报告字段与结论。

## 交接

交接是账本上的一条边，不是继续同一张任务，也不是执行者会话里的工具。主会话通过 DreamMate 的 `a2a-gateway`（`dreammate_search_tools` → `dreammate_inspect` → `dreammate_invoke` 渐进式披露），或 `acp-service a2a invoke <method>`，调用下面的方法。没有 `acp-service handoff` 子命令。执行中的 ACP 会话只有 `oneagents-conversation` 会话身份锚点提供的交回和任务单工具（`ticket_*` / `handoff_propose` / `submit_to_review`），不能在那里调用 `handoff_*`。

先取当前轮次已经记下来的版本，不要自己编 digest：

```sh
acp-service a2a invoke execution_get <<'JSON'
{"originSessionId":"actual-parent-session-id","jobId":"returned-job-id"}
JSON
```

`resultRevision` 和 `resultDigest` 必须与这次 `execution_get` 的当前结果一致。然后只提议，不派下一单：

```sh
acp-service a2a invoke handoff_propose <<'JSON'
{
  "originSessionId": "actual-parent-session-id",
  "jobId": "returned-job-id",
  "attemptId": "returned-attempt-id",
  "caseId": "case-1",
  "toTargetId": "maker",
  "purpose": "make",
  "artifactRevision": "returned-result-revision",
  "artifactDigest": "returned-64-hex-digest",
  "reason": "文稿已核对，可以制作"
}
JSON
```

`toTargetId` 必须是另一个已登记目标。提议返回 `status: "proposed"` 时，等人或教练接受；返回 `accepted` 只说明有一条已经达成、且不要求人再点的约定对上了，仍然没有下一张任务。

```sh
acp-service a2a invoke handoff_decide <<'JSON'
{
  "originSessionId": "actual-parent-session-id",
  "handoffId": "returned-handoff-id",
  "decision": "accept",
  "decidedBy": {"kind": "person"},
  "note": "同意交给制作"
}
JSON
```

`decision` 为 `accept` 或 `reject`。接受之后才开下一张任务，并带上同一个 `handoffId`。网关会核对目标、目的和父任务，调用方不要再自己填一套对不上的父子关系：

```sh
acp-service a2a invoke execution_submit <<'JSON'
{
  "originSessionId": "actual-parent-session-id",
  "targetId": "maker",
  "handoffId": "returned-handoff-id",
  "clientRequestId": "stable-handoff-submit-id",
  "input": {"prompt": "按交接带来的这一版产物继续，只写本任务目录或已登记的共享产物空间。"}
}
JSON
```

保存返回的子任务 `jobId` 后立即结束本轮。`handoff_get` 读取这件事上的交接、当前允许的下一跳和已登记的共享产物空间，不派单。

约定不是流程图。一条约定只说「这件事在验收通过或任务单关闭后，可以交给哪个目标」：

```sh
acp-service a2a invoke handoff_offer <<'JSON'
{
  "originSessionId": "actual-parent-session-id",
  "caseId": "case-1",
  "fromTargetId": "author",
  "toTargetId": "maker",
  "toPurpose": "make",
  "when": "acceptance_accepted",
  "requireHuman": false
}
JSON
```

`when` 只能是 `acceptance_accepted` 或 `ticket_closed`。达成且只有一条不要求人确认的约定成立时，账本会记下已接受的交接；两条同时成立时不挑选。无论哪种，都要再 `execution_submit` 带 `handoffId` 才有下一张任务。

三处目录不要混用。任务目录 `<cwd>/.1agents/jobs/<jobId>/` 只属于这一张任务。角色公开目录 `<cwd>/.1agents/roles/<roleId>/published/` 给其他角色看。共享产物空间是一个已经存在的宿主绝对路径，按 `caseId` 登记，几张任务可以在那里写要交接的文件：

```sh
acp-service a2a invoke handoff_space <<'JSON'
{"originSessionId":"actual-parent-session-id","caseId":"case-1","root":"/absolute/existing/shared"}
JSON
```

登记不创建目录。第一张任务提交时带上同一个 `caseId`，之后的交接和派单才能看见这块空间。宿主拒绝这块目录时，任务仍可在自己的任务目录里跑，提示里就不会出现共享路径。
