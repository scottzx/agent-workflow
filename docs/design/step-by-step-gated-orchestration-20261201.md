# 同会话 Step-by-Step 强门禁编排与三伴生会话架构设计

> 日期：2026-12-01  
> 状态：**设计定稿（待分阶段实现）**  
> 术语依据：[统一名词库（Glossary）](../glossary.md)  
> 关联文档：[A（Super Agent）与 B（1ACP）配合边界](../superagent-1acp-boundary.md) · [5 层概念模型与统一资产架构](./compound-agent-architecture-synthesis-20261127.md) · [RSI 清单与 DAG 工作台设计](./rsi-checklist-dag-workbench-design-20261125.md)

---

## 一、背景与定位：补齐「三态编排」的中间层

在业务编排实践中，单靠「大段 SOP 提示词」或「跨工位交接（Handoff）」都存在结构性盲区：

- **传统 Skill / SOP（软约定）**：把全部步骤一次塞进提示词，上下文连续，但**缺乏硬门禁**。模型极易跳步、抢跑或在未取得前置产物时编造后续流程（例如数字人视频场景里，未真正拿到克隆音频就往下硬做口播视频）。
- **跨工位交接（`handoff`）**：面向**跨角色 / 跨机器 / 盲审隔离**，通过 `handoff_propose` 冻结产物快照并重开全新会话与新 Job；如果用于同一角色内部的先后工序，会丢失工作上下文并带来冷启动与重复读盘开销。
- **同会话 Step-by-Step 强门禁编排（本文设计）**：在**同一个执行角色、同一个连续执行会话**内，通过外层网关驱动的**渐进式披露（Progressive Disclosure）+ 强门阀控制**，确保「第 1 步真正过门禁并锁定产出后，才把第 2 步披露并续发给模型」。

三态编排边界对照如下：

| 编排模式 | 会话与上下文 | 顺序与质量如何保证 | 典型场景 |
| --- | --- | --- | --- |
| **1. 传统 Skill / SOP** | 同会话、连续 | 靠提示词自觉（软约束） | 探索性任务、无强因果依赖的小步骤 |
| **2. 同会话 Step-by-Step** | **同会话、连续**（`execution_continue` 续发，复用 KV Cache） | **网关强门阀 + 渐进式披露**（过不了门禁看不到下一步） | 同一角色内的强先后工序：数字人视频（克隆音频 → 驱动数字人 → 合成成片）、PR 交付（实现 → L1 脚本关口 → Draft PR） |
| **3. 跨工位交接（`handoff`）** | **新会话、刻意隔离**（跨 Job 冻结产物快照） | `handoff_propose` + digest 不可变快照 | 跨角色 / 跨权责 / 跨机器边界（如文案 → 剪辑、试跑 → 发布） |

### 核心兼容定位：现有单步机制 = `steps.length === 1` 的特例

本设计不推翻既有的 Job / Attempt / 质检单（`Ticket`）与 L0 协议，而是将其统一抽象为 **`steps.length === 1` 的退化特例**：

```text
1 Job（同一执行角色、同一工作目录、同一事项归属）
 ├── sessions（最多 3 条伴生会话：executor / checker / evaluator）
 ├── ticket（1 张共享质检单，内部按 stepId 分区渐进披露）
 └── steps[]（有序步骤清单：Step 1 → Step 2 → ... → Step N；老任务等价于 1 步）
      └── attempts[]（本步的首次执行 + 局部退修轮次，均由对应会话续发）
```

> **宏观与微观正交组合**：跨角色之间用 `handoff`（重隔离、冻结快照），单角色内部用 `Step-by-Step`（保上下文、强门阀、渐进披露）。

---

## 二、三伴生会话（Three Companion Sessions）架构

在一个多步 Job 内，系统维护 **3 条跨步延续的独立持久化会话通道**（均采用**懒创建**：仅当某一步实际启用对应检查时才首次创建；创建后在整张 Job 的后续步骤与局部返工轮次中持续通过 `execution_continue` 复用）：

| 会话槽位 | 角色定位 | 上下文与成本特征 | 隔离与盲审边界 |
| --- | --- | --- | --- |
| **`executor`**（执行工位会话） | 负责按步执行任务与局部返工 | 贯穿 `Step 1 → N` 连续上下文，复用 KV Cache；仅按当前步渐进接收任务指令 | 看不到未来步骤指令；看不到 `checker` / `evaluator` 内部推理，只接收结构化退修项 |
| **`checker`**（Checklist 交叉复审会话） | **守底线**：按步对照硬性 Checklist 给出 `PASS` / `REVISE` | 与 `executor` 相伴相生，跨步 & 跨返工轮次保持同一会话——记住上轮提过的问题与改过的内容，只审增量改动，避免「执行花 1 倍 token、复审花好几倍 token」 | **独立会话**（推荐异模型盲审）；只输入本步产物/diff、本步 Checklist 与质检单记录，剥离执行者自辩话术 |
| **`evaluator`**（评分评价会话） | **评好坏**：按统一 Rubric 标准对各步及最终成果做多维打分与证据引证 | 独立智能体，跨步保持同一会话——全流程使用同一把评分尺子，避免与「挑错模式」串味，同时保持跨工序评价一致性 | **独立会话**（独立评估模型/VLM）；只产出结构化分数与证据引证，不直接改稿 |

---

## 三、每步统一的三道门阀漏斗与短路规则

结构上，**每一步统一挂载三道自动检查槽位 + 一道可选人工关口**；业务配置上**按需开关**（未配置的关口自动 `skipped`）。即便某一步不需要人工审核或 AI 复审，也必须通过硬前置的**脚本关口**才能解锁下一步。

```mermaid
flowchart LR
    S["Step k: running<br/>(executor 同会话续发本步)"] --> G1{"1. 脚本关口 script<br/>(按步独立 · 0 token)"}
    G1 -- 失败 --> B1["局部打回 executor<br/>(携脱敏错误日志)"]
    G1 -- 通过/未配 --> G2{"2. Checklist 交叉复审<br/>(checker 伴生会话续发)"}
    G2 -- REVISE --> B2["写入质检单(stepId)<br/>局部打回 executor"]
    G2 -- PASS/未配 --> G3{"3. Rubric 评分评价<br/>(evaluator 伴生会话续发)"}
    G3 -- "block且未达标" --> B3["局部打回 executor<br/>(附失分项证据)"]
    G3 -- "通过 / observe / 未配" --> H{"4. 人工关口 humanGate?"}
    H -- "true" --> W["awaiting_approval<br/>(A2A 工作台呈报三道结果)"]
    W -- 批准 --> P["Step k: passed<br/>(冻结产物与 digest)"]
    W -- 退修 --> B4["局部打回 executor"]
    H -- "false" --> P
    P --> NEXT["解锁 Step k+1<br/>(同会话渐进披露)"]
    B1 -. 超限/会话断连 .-> BLK["blocked<br/>(转 A2A 工作台待人处理)"]
    B2 -. 超限/会话断连 .-> BLK
    B3 -. 超限/会话断连 .-> BLK
```

### 四道关口详述

1. **第 1 道 · 脚本关口（`script`，按步独立，0 token）**
   - 每一步各自声明确定性检查脚本/规则（如文件存在性、非空、音频时长/格式校验、Schema 校验、单测/构建、产物白名单等），彼此松耦合。
   - **短路原则**：脚本关口不通过时，**绝不调用 `checker` 或 `evaluator`**，直接携带退出码与脱敏日志（复用 `formatScriptGateBounceFeedback`）同会话局部打回 `executor`。
2. **第 2 道 · Checklist 交叉复审（`checklist`，`checker` 伴生会话续发）**
   - 仅在 `script` 通过后触发，校验本步红线/底线要求。
   - 结论 `REVISE` 时将结构化退修意见写入当前 Job 的质检单（标记当前 `stepId`），局部打回 `executor`；`executor` 修完重过 `script` 后，继续续发同一个 `checker` 会话复核增量改动。
   - **短路原则**：Checklist 未 `PASS` 前，**绝不调用 `evaluator`**，避免给底线未达标的半成品浪费评分 token。
3. **第 3 道 · Rubric 评分评价（`rubric`，`evaluator` 伴生会话续发）**
   - 仅在 `script` + `checklist` 全通过后触发，续发同一 `evaluator` 会话输出本步多维评分与证据引证。
   - 支持两种执行力度（`enforcement`）：
     - **`observe`（默认）**：仅观测并写入账本与演化层，**绝不阻断主流程**；若 `evaluator` 会话偶发断连或输出异常，记录告警进账本与工作台，主流程继续放行（与既有 `qa_rubric_observe` observe-only 契约及双上限校准原则一致）。
     - **`block`（校准达标或显式启用）**：分数低于阈值时触发局部打回 `executor`；会话断连或解析失败时 fail-closed 转 `blocked`。
4. **第 4 道 · 人工关口（`humanGate`，可选）**
   - **缺省 `humanGate: true`（fail-closed）**：未显式配置人工关口时按「需要人工确认」处理。
   - `humanGate: true`：自动门禁全过后转 `awaiting_approval`，将本步产物及三道自动检查结果汇总呈报给 A2A 工作台「待我确认」，由人或授权教练拍板（批准绑定 `revision + digest` / 退修 / 中止）。进入 `awaiting_approval` 前该步必须已有非空 `resultRevision` 与 `resultDigest` 作为候选，缺失则 fail-closed 拒绝（杜绝无候选的 `awaiting_approval` 死状态）。
   - `humanGate: false`：自动门禁全过后直接转 `passed`，锁定本步产物并自动解锁下一步；轻量步骤允许省略 `revision` / `digest`。

### 三条全局不变量

1. **物理渐进披露**：状态为 `locked` 的步骤，其 prompt、局部 Skill 与验收细则**绝不提前注入 `executor`**。
2. **单调锁死（局部打回）**：步骤一旦进入 `passed`，其产出文件列表与 `digest` 即冻结锁定；后续任意步骤失败只局部打回当前步，绝不重跑已 `passed` 的前序步骤（仅当人在工作台显式发起「回退重跑 Step K」时，才解冻 Step K 并将 Step K+1..N 重置为 `locked`。`rollback_to_step` 仅允许 `decidedBy.kind === 'person'`，允许人从 `passed` **或 `blocked`** 回退，解冻目标步并清零目标步与所有被重置后续步的局部弹回计数 `scriptBounceCount` / `qaRevisionCount` / `rubricBounceCount`）。
3. **单步交卷 ≠ 整单完成**：`executor` 完成单步 turn 只代表本步进入 `checking`；只有**全部步骤 `passed`**，整个 Job 才进入 `completed`。

---

## 四、完整状态机规范

### 4.1 状态枚举

- **单步主状态（`StepStatus` · 7 态）**：
  - `locked`：未解锁、未披露
  - `running`：已披露本步指令，`executor` 执行中（含首次与局部返工，由 `attemptCount` / `bounceCount` 区分）。`attemptCount` 统计本步首次执行以及每一次返工 / 恢复 / 回退重跑的执行轮次——每个 `gate_bounce` 退回 `running`、`request_changes`、`recover_retry` / `recover_reset_session`、`rollback_to_step` 都会递增它。
  - `checking`：自动门阀校验中
  - `awaiting_approval`：自动门禁全过，等待人工/教练拍板
  - `passed`：已通过且产物锁定（单步成功终态）
  - `blocked`：局部打回超限、会话断连或门禁异常，暂停于 A2A 工作台待人处理
  - `canceled`：已中止（单步取消终态）
- **门禁子阶段（`GateStage`，仅 `status === 'checking'` 时有值）**：`script` | `checklist` | `rubric`
- **阻塞原因（`BlockedReason`，仅 `status === 'blocked'` 时有值）**：
  - `bounce_limit_exceeded`：脚本 / Checklist / Rubric 局部打回次数达到本步上限
  - `session_lost`：某条伴生会话 `execution_continue` 失效或超上下文（附带 `blockedSessionRole: 'executor' | 'checker' | 'evaluator'`）
  - `gate_error`：门禁脚本执行异常或 `block` 模式复审/评分结果无法解析

### 4.2 状态迁移图

```mermaid
stateDiagram-v2
    [*] --> locked
    locked --> running : 前序步骤 passed / 自动披露并续发
    running --> checking : 交卷（turn_end 或 ticket_submit）
    running --> blocked : executor 会话断连或不可恢复失败
    checking --> running : script / checklist / block-rubric 失败且未超限
    checking --> blocked : 局部打回超限 / 会话断连 / 门禁异常
    checking --> awaiting_approval : 自动门禁全过 且 humanGate=true
    checking --> passed : 自动门禁全过 且 humanGate=false
    awaiting_approval --> passed : 人/教练批准（绑定 revision+digest）
    awaiting_approval --> running : 人/教练退修（附意见同会话打回）
    awaiting_approval --> canceled : 人/教练中止
    blocked --> running : 人选「重试原会话」或「批准重开断连会话」
    blocked --> passed : 人工接管补齐产物并复核放行
    blocked --> canceled : 人中止整单
    passed --> [*]
    canceled --> [*]
```

### 4.3 交卷触发模式（`submitMode`）

每一步按任务严谨度单独配置：

- **`turn_end`（默认，面向轻量业务步骤）**：`executor` 本轮 turn 正常结束即自动进入 `checking` 跑脚本关口（如数字人视频「拿到克隆音频」步骤，脚本直接校验音频文件）。
- **`ticket_submit`（严谨自检步骤）**：`executor` 必须先完成本步必填 `ticket_self_check` 并调用 `ticket_submit` 后才允许进入 `checking`；未打卡直接停下时复用既有 `firstRoundSubmitGate` 原会话打回（兼容 `pr-delivery`、`product-intro-outline`）。

### 4.4 向上折叠到 Job 状态与 L0 `DelegationMirror`

保持与 `dsh-superagent` 的 L0 六值协议（[delegation-mirror.ts](file:///Users/scott/Documents/01-开发项目/1agents/network/1acp/packages/service/src/execution/delegation-mirror.ts)）**100% 向后兼容**：

| 当前激活步骤状态 | `1acp` Job `executionStatus` | L0 `DelegationMirror.status` | A2A 工作台状态文案 |
| --- | --- | --- | --- |
| 首步派发前 | `submitted` | `queued` | 排队中 |
| `running`（无未决求助）或 `checking` | `working` | `running` | 执行中（第 `k/N` 步 · 执行中 / 脚本关口 / 交叉复审 / 评分中） |
| `running` 且存在未决 `process_request` | `input_required` | `waiting_for_user` | 待我确认（执行求助） |
| `awaiting_approval` | `input_required` | `waiting_for_user` | 待我确认（第 `k/N` 步人工关口） |
| `blocked` | `input_required` | `waiting_for_user` | 待我确认（第 `k/N` 步阻塞待处理） |
| **全部步骤均为 `passed`** | `completed` | `completed` | 已完成 |
| 任一步导致整单中止 | `canceled` / `failed` | `canceled` / `failed` | 已中止 / 失败 |

> 说明：`prepare({ stepDefinitions })` 播种步骤后，首步即处于 `running`（Job 折叠为 `working`）；`submitted` 仅适用于所有步骤仍 `locked` 的排队态。执行者调用既有 `ticket_show` / `ticket_mark` / `ticket_self_check` / `ticket_submit` 工具**无需额外传 `stepId`**——网关/账本自动以 `job.currentStepId` 锁定当前步（`ticket_show` 按当前步渐进披露，跨步打卡/标记被拒绝），只有显式传入且必须等于 `currentStepId` 时才被接受。

---

## 五、数据契约与账本扩展（L3 冻结兼容）

### 5.1 `workflow.json` 步骤编排声明（以数字人视频为例）

在既有 `workflow.json`（`schemaVersion: 1` 的单步微 DAG 保持全兼容）之上，扩展步骤化声明（拟 `schemaVersion: 2`，含 `sessions` 与 `steps[]`）：

```json
{
  "schemaVersion": 2,
  "sessions": {
    "executor": { "roleId": "digital-human-video" },
    "checker": { "routingProfile": "cross_model_checker", "blind": true },
    "evaluator": { "routingProfile": "rubric_evaluator", "rubricPath": "rubric.json" }
  },
  "steps": [
    {
      "id": "clone_audio",
      "title": "获取并验证克隆音频",
      "submitMode": "turn_end",
      "promptTemplate": "prompts/step1-clone-audio.md",
      "requiredArtifacts": ["audio/cloned.wav"],
      "gates": {
        "script": { "checks": ["S1_audio_exists_and_valid"], "maxBounces": 2 },
        "checklist": null,
        "rubric": null,
        "humanGate": false
      }
    },
    {
      "id": "drive_avatar",
      "title": "驱动数字人生成口播视频",
      "dependsOn": ["clone_audio"],
      "submitMode": "turn_end",
      "promptTemplate": "prompts/step2-drive-avatar.md",
      "injectArtifactsFrom": ["clone_audio"],
      "requiredArtifacts": ["video/avatar_raw.mp4"],
      "gates": {
        "script": { "checks": ["S2_video_duration_and_codec"], "maxBounces": 2 },
        "checklist": { "checklistRefs": ["C1..C4"], "maxRevisions": 2 },
        "rubric": { "dimensions": ["lip_sync", "expression"], "enforcement": "observe" },
        "humanGate": false
      }
    },
    {
      "id": "compose_final",
      "title": "字幕排版与最终成片",
      "dependsOn": ["drive_avatar"],
      "submitMode": "ticket_submit",
      "promptTemplate": "prompts/step3-compose-final.md",
      "injectArtifactsFrom": ["clone_audio", "drive_avatar"],
      "requiredArtifacts": ["output/final.mp4"],
      "gates": {
        "script": { "checks": ["S3_final_export_spec"], "maxBounces": 2 },
        "checklist": { "checklistRefs": ["C5..C8"], "maxRevisions": 2 },
        "rubric": { "dimensions": ["overall_quality", "subtitle_readability"], "enforcement": "observe" },
        "humanGate": true
      }
    }
  ]
}
```

### 5.2 账本（`LedgerJob` / `LedgerAttempt` / `Ticket`）增量字段

所有新增字段均为可选，保证旧账本零迁移读取：

1. **`LedgerJob` 新增字段**：
   - `sessions?: { executor?: CompanionSessionRef; checker?: CompanionSessionRef; evaluator?: CompanionSessionRef }`
     - 每条 `CompanionSessionRef` 记录：`sessionId`、`backendRunRef`、`targetSnapshot`、`status: 'active' | 'lost' | 'closed'`、`resetCount`、累计 token/耗时观测。
   - `steps?: StepRecord[]`
     - 每条 `StepRecord` 记录：`stepId`、`title`、`submitMode`、`status`、`gateStage?`、`attemptCount`、`scriptBounceCount`、`qaRevisionCount`、`blockedReason?`、`blockedSessionRole?`、`blockedDetail?`、`gateReceipts: { script?, checklist?, rubric?, human? }`、`frozenArtifacts?: { path, digest, size }[]`、`resultRevision?`、`resultDigest?`、`decidedBy?`、`startedAt?`、`passedAt?`。
   - `currentStepId?: string`（单步旧任务缺失时按隐式单步处理）。
2. **`LedgerAttempt` 新增字段**：
   - `stepId?: string`、`stepAttemptIndex?: number`、`sessionRole?: 'executor' | 'checker' | 'evaluator'`。
3. **`Ticket`（质检单）分区扩展**：
   - 仍挂在 `state.tickets[jobId]`，不新增独立质检单实体、不破坏既有 `ticket_show` / `ticket_self_check` / `ticket_mark` / `ticket_submit` 工具签名。
   - `TicketSelfCheck` 与 `TicketItem` 增加可选 `stepId?: string`。
   - 当 Job 处于多步模式时，`ticket_show` 默认只返回当前 `currentStepId` 的自检项与退修项（严格保持渐进式披露）。
4. **账本事件（`LedgerEvent`）**：
   - 新增可审计事件：`step.unlocked`、`step.checking`、`step.gate_passed`、`step.bounced`、`step.awaiting_approval`、`step.passed`、`step.blocked`、`step.session_reset`、`step.rolled_back`。

---

## 六、驱动权、异常兜底与 A2A 工作台体验

### 6.1 驱动权归属：`1acp` 网关内嵌自动驱动

- 步骤状态机与门阀推进由 **`1acp` 网关（`a2a-gateway`）内部自动驱动**，账本即真源。
- 优势：
  1. 网关重启或宿主短暂抖动后，可直接从 `LedgerJob.steps[]` 断点续跑；
  2. 对上游 `dsh-superagent`、CLI 与工作台完全透明，无需上游手工编排步间 `execution_continue`。

### 6.2 会话断连与超上下文兜底（Fail-Closed 转人工）

当任一伴生会话在 `execution_continue` 时因会话失效、宿主重启或上下文超限失败：

- **`executor` / `checker` 断连，或 `block` 模式的 `evaluator` 断连**：
  - **严禁静默新开会话**（避免在人不知情的情况下丢失上下文或重复产生高额成本）。
  - 网关立即将当前步置为 `blocked`，写入 `blockedReason: 'session_lost'` 与 `blockedSessionRole`，并同步刷新 Job 状态为 `input_required`（L0 `waiting_for_user`），推送至 A2A 工作台「待我确认」。
- **`observe` 模式的 `evaluator` 断连**：
  - 记录非阻塞告警进 `step.gateReceipts.rubric` 与账本事件，在工作台标记告警徽标，**不阻断主流程**推进。

### 6.3 A2A 工作台呈现与人工操作

1. **事项 / 任务详情页**：
   - 顶部展示 **Step-by-Step 进度条**（`Step 1 ✓ → Step 2 ●[交叉复审中] → Step 3 🔒`）；
   - 每步展开可查看该步锁定的产物列表 + digest，以及**三道检查结果卡片**（脚本日志 / Checklist 结论 / Rubric 评分）；
   - 侧栏/标签页并列展示 **3 条伴生会话（执行 / Checklist 检查 / 评价）** 的实时会话入口、模型路由与分会话 token/耗时对比。
2. **「待我确认（Approvals）」队列**：
   - **`awaiting_approval` 卡片**：呈现本步产物预览 + 三道自动检查汇总，提供 **批准放行 / 退修（写意见局部打回本步） / 中止**；
   - **`blocked` 卡片**：明确高亮阻塞原因（超限 / 具体哪条会话断连 / 门禁报错），提供 **3 个标准恢复动作**：
     1. **重试续发原会话**（适用于临时网络/宿主抖动）；
     2. **批准仅重开该条断连会话**（网关为断连槽位新建会话，自动注入前序已锁定步骤的产物摘要与 digest，并继续当前步；其余健康伴生会话不受影响）；
     3. **人工接管放行**（人工补齐产物并过脚本复核后标为 `passed`）或 **中止整单**。

---

## 七、分阶段落地拆分建议

为控制改动爆炸半径并保持每次 PR 均可独立验收，建议拆为 3 个阶段推进：

1. **Phase 1 · 账本与 Schema 基础**：
   - 扩展 `LedgerJob` / `LedgerAttempt` / `Ticket` 可选字段及 `workflow.json` `schemaVersion: 2` 解析校验；
   - 补齐 `DelegationMirror` 折叠映射与 1-Step 老账本 100% 向后兼容单测。
2. **Phase 2 · 网关步进引擎与三伴生会话驱动**：
   - 在 `packages/service/src/` 实现网关内嵌 Step-by-Step 调度器、三伴生会话懒创建与复用、三道门阀漏斗（`script` → `checklist` → `rubric` → `humanGate`）与 `ticket_show` 按 `stepId` 渐进披露；
   - 用一个真实多步角色（如数字人视频或简化版多步 demo 角色）完成端到端集成验证。
3. **Phase 3 · A2A 工作台可视化与人工恢复闭环**：
   - 工作台任务详情页接入步骤进度条、三道检查结果卡片与三伴生会话观测；
   - 「待我确认」接入 `awaiting_approval` 步骤级审批与 `blocked` 三动作恢复闭环（含「仅重开断连会话」RPC 与安全边界测试）。

---

## 八、远期演进预留（非现阶段实现范围）

> **范围红线**：本节仅记录结构预留，**不属于现阶段 Phase 1–3 的实现目标**；现阶段严格锁定「线性同会话 Step-by-Step + 三伴生会话 + 三道门阀」。

现阶段的线性步骤表本质上是通用**任务状态机**在单路径、无分支时的特例。只要现阶段守住两项零成本约束，未来即可无痛演进为可自动判断下一环节的完整任务编排状态机，而无需推翻现有 Schema 与账本：

1. **步骤依赖保持数组形态（`dependsOn: string[]`）**
   - 现阶段仅校验并执行线性依赖链；未来可直接扩展为带确定性转移条件（`when`）的有向边、条件分支（未命中分支标 `skipped`）以及并行扇出/汇合（Fan-out / Fan-in）。
2. **门禁回执与冻结产物保持结构化 JSON（`gateReceipts` / `frozenArtifacts`）**
   - 现阶段用于工作台呈报与步骤冻结；未来条件路由可直接读取这些确定性结构化事实（如脚本产出指标、Checklist 标签、Rubric 分数档位或外部效果事实 `CaseFact`）自动选择下一跳，无需依赖模型猜测流转路径。
3. **未来与跨角色 `handoff` 统一为事项（Case）级任务状态机**
   - 未来可在事项层将「同会话续发下一步（`continue_session`）」与「跨角色冻结快照交接（`handoff_target`）」抽象为同一状态机的两种转移动作，实现单角色微观步进与跨角色宏观编排的统一驱动。
