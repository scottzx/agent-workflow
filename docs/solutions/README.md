# 仓库知识层（`docs/solutions/`）

本目录是本仓库的统一结构化经验与避坑知识层（对应架构 `A5` 知识层），供开工前检索节点 `learnings_lookup` 与人工排障复用，避免同类缺陷在多个 PR 或角色迭代中反复复发。

## 目录结构

```text
docs/solutions/
├── README.md                  # 本约定说明（不作为知识条目索引）
├── <module>/<slug>.md         # 经验卡片（YAML frontmatter + 正文）
├── rejected-edits.jsonl       # 正文只追加不回滚的失败教训 / 退化记录
├── backlog.jsonl              # 持久化演进优化清单（待排期改造项，不进入 learnings_lookup 约束召回）
└── index-meta.json            # 可选：索引元数据（如将历史条目标记为 stale）
```

## 经验卡片 Frontmatter 约定

每个 `docs/solutions/<module>/<slug>.md` 顶部必须声明 YAML frontmatter：

```yaml
---
module: packages/service/src/rsi
tags: [rsi, l1-gate, worktree]
problem_type: regression
status: active
source: PR #25 CR-M1
paths:
  - packages/service/src/rsi/
---
```

字段说明：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `module` | 是 | 所属模块路径或逻辑域（如 `scripts/local-deployment`、`packages/service/src/rsi`） |
| `tags` | 是 | 关键词列表，用于路径与主题匹配 |
| `problem_type` | 是 | 问题类别（如 `regression`、`security`、`compatibility`、`performance`、`governance`） |
| `status` | 是 | `active` 或 `stale`；`stale` 条目不会在开工检索中被召回 |
| `source` | 是 | 证据来源（如 PR 编号、CR 意见编号、线上故障记录） |
| `paths` | 否 | 适用的仓库相对路径前缀列表；省略时按 `module` 参与匹配 |

## `rejected-edits.jsonl` 只追加约束

- `rejected-edits.jsonl` 按行存储被拒绝、打回或回滚的改动教训（每行一条独立 JSON，包含 `id`、`module`、`tags`、`problem_type`、`rule`、`source`、`createdAt` 以及可选 `paths`）。
- **正文只追加，不回滚、不原地删除**：哪怕某次角色改动因回归被不对称回滚，`rejected-edits.jsonl` 里的历史正文也必须完整保留。
- **标记过时仅改索引元数据**：当一条历史约束不再适用时，通过 `markKnowledgeStale` 写入 `docs/solutions/index-meta.json`（记录 `status: "stale"`、`reason`、`updatedAt`），绝不改写或截断 `rejected-edits.jsonl` 原文。

## `backlog.jsonl` 演进优化清单约定

- `backlog.jsonl` 按行持久化跨会话待排期的系统改造与程序化硬锁优化项（每行一条独立 JSON，包含 `id`、`title`、`kind`、`layer`、`priority`、`status`、`source`、`createdAt`、`acceptance` 以及可选 `roleId`、`sourceRef`、`updatedAt`、`linkedPr`、`mergeCommit`、`note`）。
- `kind` 取值 `feature | harden_check | fix | governance | proposal | refactor | docs`；`priority` 取值 `P0 | P1 | P2 | P3`；`status` 取值 `open | in_progress | done | dropped`；`createdAt` / `updatedAt` 必须是带 `Z` 或数值偏移的 ISO-8601 UTC 瞬间。
- 与经验卡片（活跃避坑约束）严格分离：`compileKnowledgeIndex` / `learnings_lookup` **不索引** `backlog.jsonl`，避免把尚未实现的待办需求误召回为开工约束。
- 对应 PR 合入 `main` 后将条目标记为 `status: "done"` 并记录 `linkedPr`，同时把新固化的约束沉淀为经验卡片或 L1 检查。

### CLI（`acp-service rsi backlog`）

```sh
# 新增一条待排期项（--kind 默认 feature、--layer 默认 A5、--priority 默认 P2）
acp-service rsi backlog add --title "给伴生会话的事件队列" --source "session-xxxx" \
  --acceptance "接受后能按事件消费" --kind feature --layer A5 --priority P2 \
  --role-id pr-delivery --source-ref "ticket:job-1:R1-1" --note "本轮" --repo . --json

# 按状态 / 角色 / 优先级 / 类别筛选
acp-service rsi backlog list --status open --role-id pr-delivery --priority P1 --json

# 收口一条（默认 status done），可同时记 PR 与合并提交
acp-service rsi backlog done --id BL-005 --pr 43 --commit <sha> --note "三绿合入" --json
```

- `--repo` 省略时按向上查找最近 `.git` 的方式定位仓库根；找不到 `.git` 时直接失败（fail-closed，不像 `rsi lookup` 回退到当前目录），绝不猜测写入路径。
- 可选 `roleId`：该条目归属的角色（`.1agents/roles/<roleId>` 的目录名，禁止分隔符），伴生优化子会话按角色筛选消费。
- 可选 `sourceRef`：幂等来源键（如 `ticket:<jobId>:<proposalId>`）。同一 `sourceRef` 再次 `add` 返回已存条目且 `created: false`，不会重复追加；所有读写变更均通过进程内队列与跨进程锁文件串行化，防止并发丢行。
- 提案被裁决为 `accepted` 时（含工作台页面与 `/invoke` 的 `ticket_proposal`），网关在显式配置 `workbench.projectRoot` 的前提下自动按上述 `sourceRef` 幂等入列一条 `open` 条目：`eval_change | permission_escalation | promote_formal` → `governance` / `P0`，`check | locked` → `harden_check` / `P1`，`role | qa` → `proposal` / `P1`；非目录安全格式的 `roleId` 会自动省略，未配置 `projectRoot` 时不写入任何目录，且若台账文件被外部改坏仅告警而不回滚已落账的提案裁决。

## 开工前检索

在开始修改目标文件前，总管或执行者可调用 CLI 检索最多 3 条高相关活跃约束：

```sh
acp-service rsi lookup --paths packages/service/src/rsi/outline-run.ts,packages/service/src/execution/ticket.ts --json
```

`learnings_lookup`（`type: "learnings_lookup"`）是 v1「一轮检查图」的检索节点类型，召回结果上限固定为 3 条（`packages/service/src/rsi/learnings-lookup.ts` 的 `MAX_LEARNINGS_RECALL = 3`），避免向执行者注入长篇噪声。`rsi run` / `rsi calibrate` 使用的内置检查图是 `packages/service/src/rsi/engine.ts` 的 `defaultOutlineWorkflow()`，其真实节点链为 `produce → check_schema → check_rules / check_digest → l1_crosscheck → qa_review → l2_crosscheck`，并带 `programBounce`（`l1_crosscheck → produce`）与 `qaRevise`（`l2_crosscheck → produce`）两条回边；该内置图中没有 `learnings_lookup` 节点。内置检查图是「一轮检查图」，不是 `.1agents/workflows/<workflowId>.json` 下的一等可交付工作流——后者由步骤链、伴生会话槽位与关口声明组成。
