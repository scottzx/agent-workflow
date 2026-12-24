# A（Super Agent）与 B（1ACP）配合边界

> 共识记录（2026-11-29）。只记录边界，不写实现方案、不写新需求。
> A = `dsh-superagent`（`/Users/scott/src/dsh-superagent`）；B = `1acp`（本仓 `a2a-gateway`）。行号以当日 `HEAD` 为准。

## 1. 原则

- **事实与结论分工**：B 管执行事实与账本证据；A 管授权与验收结论。
- **Ticket 是授权单元**：A 的 Ticket 不因对接 B 而降级，它承载 mandate，不是 B 的任务单副本。
- **job 只是执行后端**：B 的 job 只服务 A 某次 Assignment，不能反过来定义 Ticket 的授权范围。
- **状态单向**：B 不反向修改 A 状态机；A 只依据 B 返回的结构化执行结果更新 mirror 与 report。

## 2. 三通道（不合并）

「通道 / 载体 / 授权」三者不同：会话可达（能发消息）不等于获得 mandate（可代表 A 决策或验收）。

| 通道 | 载体 | 授权边界 |
|---|---|---|
| 执行 | A2AExecutor 四方法 `execution_submit` / `execution_continue` / `execution_get` / `execution_cancel` | 只执行 A 的 Assignment；不代表人可以验收 |
| 教练/验收 | Coach 客户端 8 方法，manifest fail-closed | 代表 A 做过程答复、验收、继续与取消 |
| 会话 | `session_bind` / `session_message_send` | 只传话与唤醒；不改变 job 状态，不构成授权 |

- **执行通道**：四方法定义见 A `src/executor/a2a.ts:230-234`；直连 `POST /invoke`，不加载 manifest（A `src/executor/a2a.ts:352-360`）。`originSessionId` 标识 A 的归属。
- **教练/验收通道**：8 方法为 `execution_get` / `execution_process_requests` / `execution_process_answer` / `execution_review` / `execution_continue` / `execution_cancel` / `ticket_get` / `session_message_send`（A `src/app/tools/gateway-manifest.ts:20-29`）；manifest 缺任一方法即 fail-closed（A `src/app/tools/gateway-manifest.ts:244-246`；B RPC 注册 `packages/service/src/a2a/gateway.ts:221-266`）。最终验收必须显式绑定 revision + digest。
- **会话通道**：`session_bind` 必填 `originSessionId` / `host` / `sessionId`，`host` 须为 `sessionHosts` 别名（B `packages/service/src/a2a/session-delivery.ts:47,340-357`）；`session_message_send` 发送方须自称 `fromSessionId`，接收方见 `msg_from_session_id`，`a2a-notice:` / `execution-notice:` / `process-request:` / `sub-notice:` 前缀 fail-closed（B `packages/service/src/a2a/gateway.ts:161-170,2072-2073`、`session-delivery.ts:42-45`）。已绑定 session 的 job 终态 notice 自动投递（B `gateway.ts:1933`）。

## 3. 自动 vs 人工

| 类别 | 动作 | 依据 |
|---|---|---|
| 自动 | Assignment 开始 → `execution_submit` / `execution_continue` | A `src/executor/a2a.ts:608-610` |
| 自动 | 新 Input 自动投递（继续当前 job，或按边界开新 job） | A `src/executor/a2a.ts:705-735` |
| 自动 | 5s 轮询 `execution_get` + 更新 mirror | A `src/app/runtime.ts:172`（`pollIntervalMs: 5000`）、`src/executor/a2a.ts:555-573,744-760` |
| 自动 | 状态折叠为 L0 六值 `queued` / `running` / `waiting_for_user` / `completed` / `failed` / `canceled`，再转 report | A `src/executor/a2a.ts:76-104` → `127-162` |
| 自动 | A Ticket 结束 → `execution_cancel` | A `src/core/tickets.ts:369-386`、`src/executor/a2a.ts:514-519` |
| 人工 | `execution_review`：仅 Coach 工具或 B 工作台人点 | A `src/app/tools/coach.ts:530-532,556-557`；B `gateway.ts:3124-3126`（`PAGE_ONLY_ROUTES`） |
| 人工 | `superagent_ticket_approve`：必须显式给 `result_revision` + `result_digest`，且与当前结果一致 | A `src/app/tools/coach.ts:505-537`，校验 `442-453` / `472-477` |
| 人工 | reopen / stop / escalate | A `src/app/tools/coach.ts:540-562,565-587` |
| 人工 | 双钥匙提议只能 escalate，不能代批 | A `src/app/tools/coach.ts:519,565-576` |
| 人工 | 建 Ticket 需 Eval accept 或显式 `superagent_delegate` | A `src/core/tickets.ts:33-37`、`src/app/tools/superagent.ts:191` |

## 4. 反向通道（三层）

结论：notice 是**文本消息**，只让 agent「知道」终态，不写入 A 的 store；`Assignment.delegation` mirror / `executionStatus` / `review_status` 是**结构化状态**，只能由 `execution_get` 轮询获取并驱动 report，notice 不能替代——即「通知链路不需要轮询，状态链路仍然需要」。

严格区分「文本通知」与「结构化状态同步」：

| 层 | 机制 | 边界 |
|---|---|---|
| ① 终态 notice | **当前未启用**：A 侧宿主实测未配置 `DSH_A2A_SESSION_HOST`（ticket c77c21c0；3082 宿主环境无该变量，tmux / profile / launchd 各层均无），按 `A 仓 docs/003-execution.md:90`「Unset skips the binding」宿主从不调用 `session_bind`；`session_binding_get(superagent-pm-dsh-superagent)` 返回 `bound:false` 佐证。B `gateway.ts:1933` 的 a2a-notice 投递因此不会发生 | 未启用时只有 ②③；即使启用也只让 A 知道终态，不含 mirror 字段，不能当验收 |
| ② 显式投递 | `session_message_send`（B `gateway.ts:2088-2091`） | 文本消息；不改 job 状态 |
| ③ 订阅 fanout + 5s 轮询兜底 | fanout 到订阅会话；A 轮询 `execution_get`（A `src/executor/a2a.ts:744-760`） | fanout 是通知，轮询才是 A 的 mirror 来源 |

> B 的 notification fanout 当前跳过 owner session（B `packages/service/src/a2a/gateway.ts:701`），而 A 的 `originSessionId` 即 owner，故订阅路径需先改这一点。

## 5. 未对齐项

| 项 | 现状与边界 |
|---|---|
| case | 仅显式 `caseId` 透传（A `src/executor/a2a.ts:641`）；B `requireCase` 返回 400 是正确的（B `gateway.ts:770`）；A 须转明确错误，不自动 `case_open` |
| handoff | 不对接，且分开命名；B `handoff_*` 只指账本边（B `packages/service/src/execution/handoff.ts:1-4`） |
| ticket | 同名不同义：B 是 QA 退修单（B `packages/service/src/execution/ticket.ts:1-7`），A 是授权工作项 |
| proposal | A 只读 `pending_proposal_count`（B `packages/service/src/execution/delegation-mirror.ts:121`） |
| 订阅 | 订阅体系不桥接；B 的 `notification_subscribe` 没有 A 侧消费者 |
| 完成语义 | B `completed` ≠ A `ready`；没有 accepted 且冻结 revision / digest 时，A 只能 `waiting`（A `src/executor/a2a.ts:127-162`） |

## 6. 决策记录

- **cwd 已由 A 解决**：A 提供绝对 cwd，B 只校验、不猜目录（A `src/core/model.ts:155-169`、`src/executor/a2a.ts:621-638`）；`A2ADelegationSpec` 已含 `cwd`，实测 `targetSnapshot.cwd` 自动继承；早前的 400 归为修复前状态。
- **事件名已改**：A 的 eventType `ticket.ready` / `ticket.blocked` 改为 `report.ready` / `report.blocked`（A `src/client/locales.ts:449-450`）。
- **改造单独立单**：事件推送改造单独立单，不混 PR 5。
- 历史配置（2026-11-29 实测 A 侧宿主曾配置 `DSH_A2A_TARGET_ID=legacy:scott-mac-dsh`）；自 PR #156 起本仓自动导入的通用宿主 ID 前缀统一改为 `host:<remote>`（零历史兼容），部署后 A 侧宿主环境变量需同步改为 `host:scott-mac-dsh`。

## 7. 待用户决策

1. 是否给 A 引入 case 语义？（两边建议：不做，只保留显式 `caseId` 透传。）
2. 事件推送 / 订阅改造是否单独立单？（两边建议：立单，不混 PR 5。）

## 8. 后续双边契约互链

- **PM 会话换壳与 ACP 受控启动契约（2026-12-24，Phase 0 已冻结）**：见 [pm-session-rotation-and-acp-launch-contract.md](design/pm-session-rotation-and-acp-launch-contract.md)（涵盖 A1 `profiles.json` `launch.customAgent`/`launch.appDataDir`、常驻 PM `timeline_*` 裁剪及初始化时序、B1 私有 RPC `session_rotate` 三层归属与只读继任链、以及 `agent-preset/selected` 协作约定）。
