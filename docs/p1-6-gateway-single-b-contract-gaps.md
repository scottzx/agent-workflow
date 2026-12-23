# P1-6 gateway 单 B — 实现状态与对接契约

（设计文档 `ticket-submit-interface-design-v1.3.md` 在 strict path-fence 下不可读；正文同任务产物 `P1-6-gateway-contract-gaps.md`。）

## 已在 gateway 落地

- `ticket-submission-gateway.ts`：revision 账本、`clientRequestId`/`digest` 幂等、`forceResubmit`、`source=worker`、`userGuidanceProvenance=session_asserted`。
- RPC：`ticket_submission_get`、`reviewer_session_bind`/`get`；`ticket_submit` gateway 包装；`submission_update` 订阅事件。

## 依赖 execution / dsh-plugin

- execution：`invokeTicket` schema 不变；若需 ledger 级 submission 字段需单 A 扩展。
- dsh-plugin：`ticket_submit` 应透传 gateway 可选参数；不含 `questions`。

## 需 PM 从 v1.3.2 确认的条款

§12.6.2–§12.6.4、§8.1 幂等域、M3/M4/M6 reviewer 投递语义、V1–V10 验收、workbench 内嵌投影、sqlite 持久化 meta。
