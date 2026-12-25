# RFC：1ACP 分层项目管理与泛化 Issue / PR 协作协议（acp-pm/v1）

- 状态：已对齐（Aligned · 2026-12-25 已完成 `1ACP` × `dsh-superagent` 双仓边界对齐，待用户确认后建特性分支实施）
- 协议版本：`acp-pm/v1`
- 目标代码包：`packages/pm`（`@1agents/acp-pm`，本仓独立纯领域子包，Node `>=22.13.0`，零 DSH/React/DOM 依赖，复用 `node:sqlite` WAL + `zod` + `node:crypto`，随 `@1agents/acp-service` 统一打包发布）
- 关联基线：
  - 边界共识：[superagent-1acp-boundary.md](../superagent-1acp-boundary.md)
  - 同风格 RFC 参考：[external-task-hub-protocol.md](./external-task-hub-protocol.md)
  - Async Todo 契约：[async-todo.ts](../../packages/service/src/execution/async-todo.ts)
  - 摘要冻结语义：[handoff.ts](../../packages/service/src/execution/handoff.ts)
  - 工作区路径解析（**避坑参照**）：[session-timeline.ts](../../packages/service/src/execution/session-timeline.ts)
  - Worktree 隔离记录：[worktree-isolation.ts](../../packages/service/src/execution/worktree-isolation.ts)
  - 网关与私有 SuperAgent 通道：[gateway.ts](../../packages/service/src/a2a/gateway.ts)
  - 群聊与会话投递（Phase 2 扩展锚点）：[rooms.ts](../../packages/service/src/a2a/rooms.ts)、[session-delivery.ts](../../packages/service/src/a2a/session-delivery.ts)
  - SQLite WAL 规范：[sqlite-db.ts](../../packages/service/src/a2a/sqlite-db.ts)
  - 业务能力包与协调者工具规范：[tool-catalog.ts](../../packages/dsh-plugin/src/tool-catalog.ts)、[coordinator-spec.ts](../../packages/dsh-plugin/src/coordinator-spec.ts)
- 仓外背景文档（仅路径说明，不作跨仓相对链接）：
  - 早期历史设计：工作区 `_archive/1agents_app/docs/features/{issue-model,project-model,verification-gate,turn-model,pm-standalone}/`
  - 上层生态共识：工作区 `docs/architecture/{organic-workspace-tree-and-memory-consolidation-20261212,four-layer-capability-packs-and-rsi-ssot-20261217,tool-consolidation-and-superagent-slimming-20261209}.md`
- 目标读者：`1acp` 维护者、`dsh-superagent` 维护者、多级项目 PM 与 A2A 执行 Worker 集成方

---

## 1. 摘要、历史痛点复盘与核心设计原则

### 1.1 背景与历史痛点复盘（早期 `1agents_app`）

早期 `1agents_app`（2026-06 至 2026-08）已经探索过把本地 Task 升级为 GitHub 风格 Issue 时间线，并规划过项目模型、验证门与独立 PM CLI，但受制于当时宿主形态，留下了 5 项结构性局限：

1. **隐式全文自动写回造成噪音与上下文膨胀**：早期 Go 后端拦截 `done` 事件，把最后一条 assistant 消息全文无截断自动 `AppendReply` 到时间线，过程推演与临时排查全量落入议题，新会话拼接 `=== ISSUE BACKGROUND ===` 时极易撑爆上下文。
2. **PR 与验证门未形成显式闭环**：只落地了“Issue 讨论那一半”，`verification-gate` 停在草案阶段，并把整个 Session 粗略等同于 PR，缺少显式的“泛化交付提案 → 评论/评价 → 合并闭环”实体。
3. **全局黑盒数据库脱离项目目录**：任务与回复全部塞进 `~/.1agents/meta.db`，人类在项目目录里无法直接浏览、审阅或版本化 Markdown 文档，也无法与当前 `.1agents/` 本地资产化体系对齐。
4. **缺少跨会话通信与通知底座**：当时只有前端轮询和早期 `workspace-inbox` 雏形，没有成熟的 `RoomService`、`SessionDelivery`、折叠通知行或统一事件总线。
5. **绑死已停更 Go 工作台单体**：无法覆盖今天 DSH 原生会话、外部 ACP Agent（Codex / Claude / Antigravity / Pi）与独立 CLI 的多宿主体系。

今天在 `1ACP` + DSH 体系下重建项目管理子模块，实现 5 项核心转变：

| 维度 | 早期 `1agents_app` | 本协议 `acp-pm/v1` |
| --- | --- | --- |
| 写回方式 | 后端拦截 `done`，全文自动倒进时间线 | Agent / 人显式调用 `issue` / `pr` 工具，仅写结构化精炼结论（`summary` ≤ 400 字符） |
| 交付模型 | 仅有 Issue，把 Session 粗略当作 PR | 正式引入 Issue + 泛化 PR（`code` / `artifacts` / `report` 三态合一），衔接 `AsyncTodo` |
| 存储与可见性 | 全局 `~/.1agents/meta.db` 黑盒 | 分级 `<scopeRoot>/.1agents/pm/` Markdown 为内容 SSOT，SQLite 仅作可重建的多级检索索引 |
| 多级项目作用域 | 扁平 `projects` 表 | 严格白名单 PM Scope（非 Git 根）× 最近活跃已登记祖先接管，联动 `dsh-superagent` |
| 宿主与演进 | 绑死已停更 Go 工作台 | 纯领域子包 `packages/pm`，随 `@1agents/acp-service` 统一分发，原生 DSH / ACP / CLI 同构 |

### 1.2 五条硬设计原则

1. **显式结构化精炼写回**：禁止隐式拦截并倾倒完整聊天转录。所有 Issue 评论与 PR 交付/评价必须通过工具或 CLI 显式写入，强制要求精炼 `summary` 与有界 `body`（≤ 8 KiB），长报告外链至本地文件。
2. **分级本地目录落盘（内容 SSOT）× 全局 SQLite 树形元数据索引（多级检索）**：每个已登记 PM 作用域把可读的 Markdown + Frontmatter 落盘在自身 `<scopeRoot>/.1agents/pm/` 下作为唯一内容事实源；`pm-index.sqlite` 只作为支持根 PM 穿透子 1/2/3+ 级查询调度的高性能索引，随时可由白名单目录重建。
3. **严格白名单 PM Scope（非 Git 根）× 最近活跃祖先接管**：只有经 `dsh-superagent` 私有通道或显式 CLI 登记进 `pm_scopes` 的目录才拥有独立 PM 身份与 `.1agents/pm/`；未单独登记的子目录自动向上命中最近活跃已登记祖先并共用其 PM 目录；绝不按 `.git` 向上塌缩。
4. **泛化 PR 提案 × `AsyncTodo` 松耦合衔接**：一次 `AsyncTodo` 可显式提交一个泛化 PR 结果（代码分支、冻结产物包或调研报告）。MVP 阶段 PR 的创建、评价、`approve`、`merge` 只更新 PR 与关联 Issue（并在关联 Issue 追加精炼联动评论），**不自动改写 `AsyncTodo` 终态，不绕过现有门禁或 `BusinessAcceptance`**；`todo(action="list")` 仅只读投影关联 PR 摘要。
5. **MVP 范围严格收敛**：首期聚焦“本地落盘 + 白名单多级检索 + `issue`/`pr` 显式写结论 + Issue↔PR 联动评价 + `AsyncTodo` 只读投影”。主动通知推送（`RoomService` 群聊卡片、`SessionDelivery` 折叠通知、SSE 红点、桌面横幅）不在 MVP 范围内，仅预留统一 `PmEvent` 内部钩子留待 Phase 2 接通。

---

## 2. 术语表与现有模块边界

### 2.1 核心术语与概念边界

| 术语 | 归属层级 | 含义与边界 |
| --- | --- | --- |
| `PM Scope` | 组织/目录级 | 经显式白名单登记的项目（或子项目）根目录，以 `realpath` 规范化绝对路径为唯一主键（`scopeRoot`），对应独立 `<scopeRoot>/.1agents/pm/`。 |
| `Issue` | 项目级 · 跨会话持久 | 需求、任务、缺陷或议题的持久容器（局部短号 `#N` + 全局 `iss_*`），承载背景、验收标准、`open`/`closed` 状态与精炼评论流。 |
| `PR` | 项目级 · 显式交付单元 | 面向评审与闭环的泛化交付提案（局部短号 `!M` + 全局 `pr_*`），支持 `code` / `artifacts` / `report` 三态载体，可关联 `todoId` 与 `closes`/`relates` Issue。 |
| `AsyncTodo` | 会话级 · 短期排程板 | 某 PM 会话内的具体拆单计划（见 [async-todo.ts](../../packages/service/src/execution/async-todo.ts)），不作为第二套执行状态机；可选携带 `issueId` 回指 Issue。 |
| `Job / Attempt` | 执行级 · 运行账本 | `1ACP` 网关记录的单次异步委派执行事实；PR 可记录可选 `jobId` / `attemptId` 证据指针。 |
| `Ticket` | 单 Job 内 · QA 退修单 | 单次 Job 内部微观检查与 QA 返工项（同名但与 `dsh-superagent` 的授权 Ticket 不同，详见 [superagent-1acp-boundary.md](../superagent-1acp-boundary.md)）。 |
| `Handoff` | 账本边 | 任务间按 `revision + digest` 冻结字节的交接边（见 [handoff.ts](../../packages/service/src/execution/handoff.ts)）；本协议仅复用其摘要冻结思想，不接管交接状态机。 |
| `Room` | 会话通信级 | 多会话小群（见 [rooms.ts](../../packages/service/src/a2a/rooms.ts)）；MVP 不主动向群内推送 PM 事件，Phase 2 再挂接。 |
| 外部业务系统 | 企业上位视图 | Plane / GitHub / 飞书等外部系统居于本协议之上，本协议仅在可选 `externalRef` 字段预留同步锚点，不内建双向同步引擎。 |

### 2.2 与 `1ACP` 现有模块的复用与隔离边界

| 现有模块 | 关系 | 具体边界说明 |
| --- | --- | --- |
| [session-timeline.ts](../../packages/service/src/execution/session-timeline.ts)（`resolveCanonicalWorkspace`） | **严禁复用** | 该函数优先调用 `discoverGitRoot()` 向上寻找 `.git` 根，在 Monorepo 多级子 PM 场景会把 `/proj/frontend` 错塌缩回 `/proj`。`packages/pm` 必须使用独立的 `resolvePmScopeRoot(cwd)`。 |
| [worktree-isolation.ts](../../packages/service/src/execution/worktree-isolation.ts) | 只读映射复用 | 当 `cwd` 命中 `1ACP` 托管的临时隔离 worktree 时，仅通过其 `worktreePath` → `originalCwd` 映射还原回源业务目录后再参与 PM Scope 前缀匹配。 |
| [gateway.ts](../../packages/service/src/a2a/gateway.ts)（回环 `/invoke` + `x-1agents-superagent-token`） | 通道复用 | 复用既有 `superagentCapabilityTokenEnv`（默认 `ONEAGENTS_SUPERAGENT_TOKEN`）与 `timingSafeEqual` 校验模式，承载 `pm_scope_*` 私有管理 RPC；对 `/manifest` 保持 0 字节增量。 |
| [sqlite-db.ts](../../packages/service/src/a2a/sqlite-db.ts) | 规范复用 | 复用 `node:sqlite` 懒加载、`PRAGMA journal_mode = WAL` fail-closed、`synchronous = NORMAL`、`foreign_keys = ON`、`busy_timeout = 5000` 及 `engines.node >= 22.13.0` 兼容性约定（禁止使用 22.15+ 新增的 `DatabaseSyncOptions` 字段）。 |
| [handoff.ts](../../packages/service/src/execution/handoff.ts) | 算法语义复用 | `kind="artifacts"` 泛化 PR 复用规范化 SHA-256 `deliveryDigest` 冻结语义，确保评论/评审/合并与精确文件字节强绑定。 |
| [async-todo.ts](../../packages/service/src/execution/async-todo.ts) | 极小可选扩展 + 只读投影 | `TodoItem` 仅增可选 `issueId?: string`（不影响既有 `contractDigest`）；`todo(action="list")` 只读附加关联 PR 摘要；互不写入对方状态机。 |
| [tool-catalog.ts](../../packages/dsh-plugin/src/tool-catalog.ts) | 能力包接入 | 新增 `CapabilityPack`：`id: 'pm'`，tools 为 `['issue', 'pr']`，随 `oneagentsToolCatalog` 动态推送给原生 DSH 与外部 ACP/Pi 会话。 |
| [coordinator-spec.ts](../../packages/dsh-plugin/src/coordinator-spec.ts) | 契约风格复用 | 延续“少而精的聚合工具 + `additionalProperties: false` + 严禁调用方传身份字段”的契约风格。 |
| [rooms.ts](../../packages/service/src/a2a/rooms.ts)、[session-delivery.ts](../../packages/service/src/a2a/session-delivery.ts) | Phase 2 预留 | MVP 不调用群聊/队列投递；`packages/pm` 仅通过纯内存/持久化 `PmEvent` 回调接口预留接入点。 |

---

## 3. 多级 PM Scope 白名单、`resolvePmScopeRoot` 算法与 `dsh-superagent` 对接契约

### 3.1 避坑条款：为什么绝不能复用 `resolveCanonicalWorkspace`

[session-timeline.ts](../../packages/service/src/execution/session-timeline.ts) 中的 `resolveCanonicalWorkspace(cwd)` 为了把同一个 Git 仓库里的会话与工作树归并为同一遥测工作区，会优先执行 `discoverGitRoot(resolved)` 向上查找 `.git` 目录。这在遥测聚合中是正确的，但在多级 PM 场景下会直接破坏作用域隔离：

- 假设 `/repo/.git` 是一个 Monorepo，其下由 `dsh-superagent` 显性创建了三个 PM：`/repo`（根 PM）、`/repo/frontend`（前端子 PM）、`/repo/backend`（后端子 PM）。
- 若复用 `resolveCanonicalWorkspace('/repo/frontend')`，返回值会被塌缩为 `/repo`，导致前端子 PM 的 Issue/PR 全部误写进根 PM 目录，子一级检索完全失效。

因此 `acp-pm/v1` 规定：**PM 作用域根目录不是 Git 根目录，而是经白名单登记的业务目录；普通子目录绝不执行 `discoverGitRoot` 上溯。**

### 3.2 支持的两种多级拓扑

```text
拓扑 A：非 Git 根目录 + 独立 Git 子仓           拓扑 B：单 Git 仓库（Monorepo）+ 多级子模块 PM
/workspace/  [pm_scope: active]                /monorepo/  (.git)  [pm_scope: active]
├── .1agents/pm/                               ├── .1agents/pm/
├── network/                                   ├── frontend/       [pm_scope: active]
│   └── 1acp/ (.git) [pm_scope: active]        │   └── .1agents/pm/
│       └── .1agents/pm/                       ├── backend/        [pm_scope: active]
└── harness/                                   │   ├── .1agents/pm/
    └── dsh-config/  (未登记为子 PM)            │   └── auth-core/  [pm_scope: active]
        └── 写回自动归入 /workspace/.1agents/pm/ │       └── .1agents/pm/
                                               └── docs/           (未登记为子 PM)
                                                   └── 写回自动归入 /monorepo/.1agents/pm/
```

同时支持通过 `linkedChildScopes` 声明跨物理目录的“虚线/软链子作用域边”，供根 PM 在组织树重排或跨目录集成时统一穿透检索。

### 3.3 `resolvePmScopeRoot(cwd)` 确定性解析算法

给定任意请求路径 `cwd`（来自会话工作目录、Worker 执行目录或 CLI `--cwd`）：

1. **绝对路径与 `realpath` 规范化**：若 `cwd` 非绝对路径则直接拒绝（`PM_SCOPE_UNREGISTERED`）；对活目录执行 `realpathSync(cwd)` 消除软链与 `..`，并去除末尾路径分隔符（根目录 `/` 除外）。若目录暂不存在，保留 `path.resolve(cwd)` 去尾斜杠结果。
2. **仅还原 `1ACP` 托管的临时隔离 Worktree**：检查 `resolved` 是否等于或位于某条活跃 `WorktreeIsolationRecord.worktreePath`（或其 `executionCwd`）下（来源：[worktree-isolation.ts](../../packages/service/src/execution/worktree-isolation.ts)）。若命中，将命中的 `worktreePath` 前缀替换为对应的 `originalCwd`（再次规范化）。**除该托管映射外，绝不对任何目录调用 `discoverGitRoot()`。**
3. **白名单最长前缀匹配（最近活跃已登记祖先）**：在 `pm_scopes` 中筛选满足 `status = 'active'` 且满足以下路径边界条件的记录：
   - `candidate === normalized`，或
   - `normalized.startsWith(candidate === '/' ? '/' : candidate + '/')`（严禁裸字符串 `startsWith`，防止 `/proj-v2` 误匹配 `/proj`）。
   - 取 `candidate.length` 最大的一条作为解析结果 `scopeRoot`。
4. **未命中 fail-closed**：若没有任何 `status = 'active'` 的祖先命中，拒绝创建 `.1agents/pm/` 或写入任何 Issue/PR，返回错误码 `PM_SCOPE_UNREGISTERED`，提示先在 `dsh-superagent` 显性创建对应项目 PM 或执行 `acp-service pm scope register <dir>`。

**典型解析行为**：
- `/proj` 已登记，`/proj/frontend` 未登记 → `resolvePmScopeRoot('/proj/frontend/src')` 返回 `/proj`（共用项目根目录）。
- `/proj` 与 `/proj/frontend` 均已登记为 `active` → `resolvePmScopeRoot('/proj/frontend/src')` 返回 `/proj/frontend`。
- `/proj/frontend` 后被 `pm_scope_archive` 标记为 `archived` → `resolvePmScopeRoot('/proj/frontend/src')` 自动回落到最近活跃上级 `/proj`（原有 `/proj/frontend/.1agents/pm/` 保留磁盘冷存，仅可供只读回查）。

### 3.4 `dsh-superagent` ↔ `1ACP` 私有 Scope 管理通道

复用 [gateway.ts](../../packages/service/src/a2a/gateway.ts) 既有的私有回环通道：
- 传输入口：`POST /invoke`（仅回环、拒绝带 `Origin` 的浏览器请求）
- 鉴权方式：校验请求头 `x-1agents-superagent-token` 与环境变量 `gateway.config.superagentCapabilityTokenEnv`（默认 `ONEAGENTS_SUPERAGENT_TOKEN`）通过 `timingSafeEqual` 严格比对；缺失或不匹配返回 `403 superagent_capability_auth_required`。
- 发布隔离：以下 4 个方法**既不加入 `REMOTE_AGENT_METHODS`，也不加入 `buildGatewayServiceManifest` 的 `metadata.local_only_methods`**，严格守住 `/manifest` 零字节增量快照测试。

#### 方法 1：`pm_scope_register`

触发时机：`dsh-superagent` 显性创建或升格项目 PM / 子 PM（含工作区自动建 PM）时调用；幂等执行并原子创建 `<scopeRoot>/.1agents/pm/{issues,prs}` 目录结构。

**入参 Schema：**

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["scopeRoot"],
  "properties": {
    "scopeRoot": { "type": "string", "minLength": 1, "maxLength": 4096 },
    "parentScopeRoot": { "type": "string", "minLength": 1, "maxLength": 4096 },
    "label": { "type": "string", "minLength": 1, "maxLength": 120 },
    "roleId": { "type": "string", "minLength": 1, "maxLength": 128 },
    "originSessionId": { "type": "string", "minLength": 1, "maxLength": 512 },
    "linkedChildScopes": {
      "type": "array",
      "maxItems": 64,
      "items": { "type": "string", "minLength": 1, "maxLength": 4096 }
    }
  }
}
```

规则：
- 若省略 `parentScopeRoot`，按 `resolvePmScopeRoot(path.dirname(normalizedScopeRoot))` 自动推导最近活跃已登记父 Scope；未命中时为根 Scope（`parentScopeRoot: null`）。
- 显式传入 `parentScopeRoot` 时，目标必须已存在于 `pm_scopes` 中（否则返回 `PM_SCOPE_UNREGISTERED`），并做祖先防环校验（成环返回 `PM_LINK_CYCLE`）。
- `roleId` 绑定 `dsh-superagent` 侧稳定角色标识（`superagent.id` 或 `sessionIdOfSuperagent`），作为服务端判定本级 PM 归属权与跨级写保护的依据；可选 `originSessionId` 仅供 `pm_events` 记录调用来源会话审计归因。
- 对已 `archived` 的 `scopeRoot` 重新调用 `pm_scope_register` 视为显式复醒：恢复 `status = 'active'`、清空 `archivedAt`，并触发该 Scope 增量 `reindex`。
- 登记完成后立即写入初始目录骨架（绝不覆盖已有 `ISSUE.md` / `PR.md`），返回规范化后的 `ScopeRecord`。

#### 方法 2：`pm_scope_update`

触发时机：PM 重命名、挂接父级调整或虚线/软链子目录关联（`linkedChildScopes`）变更。

**入参 Schema：**

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["scopeRoot"],
  "properties": {
    "scopeRoot": { "type": "string", "minLength": 1, "maxLength": 4096 },
    "parentScopeRoot": { "type": ["string", "null"], "minLength": 1, "maxLength": 4096 },
    "label": { "type": "string", "minLength": 1, "maxLength": 120 },
    "roleId": { "type": ["string", "null"], "minLength": 1, "maxLength": 128 },
    "originSessionId": { "type": "string", "minLength": 1, "maxLength": 512 },
    "linkedChildScopes": {
      "type": "array",
      "maxItems": 64,
      "items": { "type": "string", "minLength": 1, "maxLength": 4096 }
    }
  }
}
```

规则：`parentScopeRoot` 与 `linkedChildScopes` 合并后的有向图必须无环（检测失败返回 `PM_LINK_CYCLE`）；所有被引用 Scope 必须已登记。

#### 方法 3：`pm_scope_archive`

触发时机：**仅「30 天自动归档 / 显式归档（`archived`）」触发 `pm_scope_archive`**；临时停用（`disabled`）不触发目录冷存。复醒（如 `promote(rawCwd)`）时再调用 `pm_scope_register`。

**入参 Schema：**

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["scopeRoot"],
  "properties": {
    "scopeRoot": { "type": "string", "minLength": 1, "maxLength": 4096 },
    "reason": { "type": "string", "maxLength": 500 },
    "originSessionId": { "type": "string", "minLength": 1, "maxLength": 512 }
  }
}
```

规则：置 `status = 'archived'` 并记录 `archivedAt`；磁盘 `<scopeRoot>/.1agents/pm/` 文件完整冷存，历史索引保留供只读查询；后续指向该目录的新写请求由 `resolvePmScopeRoot` 自动塌缩回最近活跃上级（若无活跃上级则 fail-closed 返回 `PM_SCOPE_UNREGISTERED`）；直接以其下属活跃子 PM 为父的节点，树投影查询自动路径压缩上挂至最近活跃祖先。

#### 方法 4：`pm_scope_list`

**入参 Schema：**

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "rootScope": { "type": "string", "minLength": 1, "maxLength": 4096 },
    "includeArchived": { "type": "boolean", "default": false },
    "originSessionId": { "type": "string", "minLength": 1, "maxLength": 512 }
  }
}
```

返回以 `rootScope`（省略则返回全局森林）为起点的已登记 PM 作用域列表，含 `scopeRoot`、`parentScopeRoot`、`label`、`roleId`、`status`、`linkedChildScopes`、`depth`、`lastIndexedAt`。

#### `dsh-superagent` 侧集成与启动回放约定（2026-12-25 双仓对齐）

- **生命周期统一挂点**：常规创建（`POST superagents`）、升格、重命名与父级挂接变更统一收口在 `dsh-superagent` 的 `addSuperagent` / `updateSuperagent`；工作区名册自动建 PM 须同步覆盖 `workspace-roster` 的 `promote(rawCwd)`；30 天自动归档须补齐回写 `pm_scope_archive`；会话轮换（`session-rotate`）不改目录，无需触碰 Scope。
- **父级与虚线边映射**：`dsh-superagent` 通过父节点的 `boundWorkspace` 将 `parentSessionId` 反解为 `parentScopeRoot`；非物理前缀的虚线/软链父子关系同步投影进 `linkedChildScopes`。
- **启动幂等全量回放（3 条防踩坑硬约束）**：挂载于 `ensureSuperagentSession` 之后：
  1. 无 `ONEAGENTS_SUPERAGENT_TOKEN` 或网关未就绪时 **warn-only，绝不阻断 SA 启动**；
  2. **严禁对已归档（`archived`）PM 调用 `pm_scope_register`**（避免误触发显式复醒），只回放 `layer === 'pm'` 且活跃的项目/子项目 PM（并过滤同目录 `specialist`）；
  3. **显式排除 L0 `Alice` 的 `stateDir`**（部署 sqlite/锁目录，不是业务项目目录，绝不在其下初始化 `.1agents/pm/`）。
- **`scopeRoot` 与 `homeCwd` 映射口径**：`dsh-superagent` 现网项目 PM 的 `Superagent.directory` 与冻结的 `sessionCapabilities.homeCwd` 均指向业务项目根目录 `<project-root>`；角色自身档案目录 `<project-root>/.1agents/roles/<id>` 独立计算，与 `<scopeRoot>/.1agents/pm/` 同级互补、无冲突。
- **路径归一化禁令**：`dsh-superagent` 调用 `pm_scope_*` 时必须新增独立的 RFC 口径 `realpath` 规范化函数（去尾斜杠、不做 git 根上溯、**绝不复用会经 `commondir` 折叠通用 git worktree 的 `canonicalWorkspacePath`**），且禁止将新登记 PM 直接绑定到临时隔离 worktree 目录。

#### 脱离 `dsh-superagent` 的 CLI 显式兜底

单机或脚本场景下，人类维护者可通过独立 CLI 显式管理同一套白名单（直写同一 `pm-index.sqlite`）：

```sh
acp-service pm scope register <dir> [--parent <parentDir>] [--label <name>] [--role <roleId>]
acp-service pm scope update   <dir> [--parent <parentDir>|none] [--label <name>] [--link <childDir>...]
acp-service pm scope archive  <dir> [--reason <text>]
acp-service pm scope list     [--root <dir>] [--include-archived]
```

---

## 4. 本地文件夹落盘规范（SSOT）与多级索引自愈

### 4.1 分级目录落盘布局

```text
<project-root>/                                    ← 已登记根 PM（可非 Git 根）
├── .1agents/pm/
│   ├── issues/
│   │   └── 0001-user-auth/
│   │       ├── ISSUE.md                           ← YAML Frontmatter + 精炼正文与验收标准
│   │       └── comments/
│   │           ├── 0001-20261225T140000Z-person.md
│   │           └── 0002-20261225T141200Z-system-pr.md
│   └── prs/
│       └── 0001-e2e-integration/
│           ├── PR.md                              ← YAML Frontmatter + 精炼交付结论与载体摘要
│           └── comments/
│               └── 0001-20261225T143000Z-agent-pm.md
├── frontend/                                      ← 已登记子一级前端 PM
│   └── .1agents/pm/
│       ├── issues/0001-login-ui/
│       │   └── ISSUE.md
│       └── prs/0001-login-form/
│           └── PR.md
└── backend/                                       ← 已登记子一级后端 PM
    ├── .1agents/pm/
    │   ├── issues/0001-oauth-api/
    │   │   └── ISSUE.md
    │   └── prs/0001-token-endpoint/
    │       └── PR.md
    └── auth-core/                                 ← 已登记子二级模块 PM
        └── .1agents/pm/
            ├── issues/0001-jwt-signer/
            │   └── ISSUE.md
            └── prs/0001-rs256-impl/
                └── PR.md
```

约定：
- **目录命名**：`NNNN-<slug>`（`NNNN` 为 4 位左补零局部自增短号，超 9999 自动扩展位宽；`<slug>` 仅保留小写 ASCII `[a-z0-9-]`，最大 48 字符，纯非 ASCII 标题兜底为 `item`）。
- **并发安全的评论追加**：每条 comment / review / system 联动记录落盘为独立文件 `NNNN-YYYYMMDDTHHMMSSZ-<authorTag>.md`（`NNNN` 为该 Issue/PR 内自增序号），杜绝多会话并发回复改写同一文件导致的覆盖冲突。
- **原子写入协议**：写任意 `.md` 文件一律执行 `同目录写入 .<filename>.<pid>.<rand>.tmp → fsync → rename`；目录不存在时按 `0o755` 创建（不包含密钥）。
- **禁止污染未登记目录**：任何 `.1agents/pm/` 文件夹只能存在于 `pm_scopes` 白名单登记的 `scopeRoot` 下。
- **是否入 Git**：`<scopeRoot>/.1agents/pm/` 为人类可读纯文本资产，推荐按项目需要纳入 Git 版本管理；索引库 `pm-index.sqlite` 存放在网关 `stateDirectory`（默认不散落进业务子仓）。

### 4.2 YAML Frontmatter + Markdown 规范样例

#### `ISSUE.md`

```markdown
---
schemaVersion: 1
type: issue
id: iss_01j9pm00000000000000000001
scopeRoot: /workspace/monorepo
number: 1
title: 完成 OAuth2 登录与 Token 刷新闭环
kind: requirement
state: open
labels:
  - auth
  - p1
parentIssueId: null
links:
  - toId: iss_01j9pm00000000000000000002
    relation: sub_issue
  - toId: iss_01j9pm00000000000000000003
    relation: sub_issue
acceptanceCriteria:
  - 前端登录页与后端 Token 端点联调通过
  - JWT RS256 签名与过期刷新单测全绿
authorKind: person
authorId: scott
externalRef: null
createdAt: 2026-12-25T14:00:00.000Z
updatedAt: 2026-12-25T14:00:00.000Z
closedAt: null
closedByPrId: null
---

## 背景与目标

为统一桌面端与 Web 端会话，把现有密码登录升级为 OAuth2 授权码 + Refresh Token 流程。

## 关键范围

- 前端：`frontend#1`
- 后端：`backend#1`（底层签名见 `backend/auth-core#1`）
```

#### `PR.md`

```markdown
---
schemaVersion: 1
type: pr
id: pr_01j9pm00000000000000000010
scopeRoot: /workspace/monorepo/backend
number: 1
revision: 1
title: 实现 /oauth/token 与 RS256 签名刷新端点
kind: code
state: open
labels: []
todoId: todo-3
originSessionId: session-pm-backend
jobId: job_01j9abc
attemptId: att_01j9xyz
linkedIssues:
  - issueId: iss_01j9pm00000000000000000003
    relation: closes
  - issueId: iss_01j9pm00000000000000000001
    relation: relates
payload:
  code:
    branch: feat/oauth-token
    baseBranch: main
    commitSha: 9f3c2a1b4d5e6f708192a3b4c5d6e7f8091a2b3c
    worktreePath: null
    diffStat: 4 files changed, 218 insertions(+), 12 deletions(-)
deliveryDigest: null
summary: 完成授权码换取与 Refresh Token 轮换接口，集成 RS256 签名校验，42 项单测通过。
keyChanges:
  - 新增 POST /oauth/token 与过期轮换黑名单
  - 复用 auth-core 的 RS256 密钥加载器
verification:
  - pnpm test -- oauth-token 通过（42/42）
openQuestions:
  - Refresh Token 默认 TTL（7 天 vs 30 天）待根 PM 拍板
authorKind: agent
authorId: session-worker-07
createdAt: 2026-12-25T14:25:00.000Z
updatedAt: 2026-12-25T14:25:00.000Z
mergedAt: null
mergedBy: null
---

## 精炼交付结论

完成授权码换取与 Refresh Token 轮换接口，集成 RS256 签名校验，42 项单测通过。

## 关键变更

- 新增 `POST /oauth/token` 与过期轮换黑名单
- 复用 `auth-core` 的 RS256 密钥加载器

## 验证结果

- `pnpm test -- oauth-token` 通过（42/42）

## 待确认问题

- Refresh Token 默认 TTL（7 天 vs 30 天）待根 PM 拍板
```

#### `comments/NNNN-<ts>-<authorTag>.md`

```markdown
---
schemaVersion: 1
type: comment
id: cmt_01j9pm00000000000000000101
targetType: pr
targetId: pr_01j9pm00000000000000000010
scopeRoot: /workspace/monorepo/backend
seq: 1
authorKind: agent
authorId: session-pm-root
verdict: comment
summary: 同意当前端点契约，Refresh Token TTL 先按 7 天配置并在后续 Issue 评估延长。
refs:
  - backend!1
  - iss_01j9pm00000000000000000001
sourcePrId: null
createdAt: 2026-12-25T14:30:00.000Z
---

同意当前端点契约，Refresh Token TTL 先按 7 天配置并在后续 Issue 评估延长。

- 如无新增安全告警，可等待前端联调完成后标记 `approve`。
```

### 4.3 跨级编号与短引用规则

- **全局唯一主键**：所有实体均分配 Crockford Base32 ULID（前缀 `iss_` / `pr_` / `cmt_` / `evt_`），跨设备/跨子目录永不撞号。
- **作用域内短号**：每个 `scopeRoot` 各自独立递增 `number`（Issue 用 `#N`，PR 用 `!M`）。
- **相对短引用渲染**：当查询方位于 `viewerScope` 时，按目标 `scopeRoot` 相对于 `viewerScope` 的路径计算短引用：
  - 目标即本级：`#1`、`!1`
  - 目标为物理子目录：`frontend#1`、`backend/auth-core!2`
  - 目标经 `linkedChildScopes` 挂接且非物理子目录：`<label>#1`（或 `<basename>!1`）
  - 无法形成相对子路径时回退为 `<label>@<shortScopeId>#1`（或全局 `id`）。

### 4.4 双写顺序与索引自愈协议

1. **工具/CLI 写入路径**：校验参数与权限 → 分配 `id` / `number` → 原子落盘 `.md` 文件并计算文件 `sha256` 与 `mtimeMs` → 单事务写入 `pm-index.sqlite`（`pm_issues`/`pm_prs`/`pm_comments`/`pm_links`/`pm_events`/`pm_idempotency`）。
2. **文件写入成功但索引更新失败**：`pm-index.sqlite` 是派生索引，下一次 `reindex`（或工具返回警告后重试）会按文件真实内容补齐，绝不出现“索引有但文件不存在”的悬空状态。
3. **人工直接编辑或 `git pull` 变更**：
   - 运行 `acp-service pm reindex [root]`（或工具调用触发按需轻量脏检）：**仅扫描 `pm_scopes` 白名单内已登记目录**，绝不扫描未登记目录。
   - 对每个 `ISSUE.md` / `PR.md` / `comments/*.md`，先比较 `mtimeMs`；变化时再算 `sha256`，与索引 `content_sha256` 不一致才解析 Frontmatter 并 UPSERT；磁盘已删除的文件在索引中标记删除（仅当目录本身仍可读时才修剪，避免目录临时卸载误删）。

---

## 5. SQLite 全局元数据索引 Schema（完整 STRICT DDL 与子树查询）

### 5.1 数据库打开与 PRAGMA 约束

索引库默认位置：`<gatewayStateDirectory>/pm-index.sqlite`（单机 CLI 未指定网关目录时可按配置或默认 `~/.1agents/state/a2a-gateway/pm-index.sqlite` 打开）。严格遵循 [sqlite-db.ts](../../packages/service/src/a2a/sqlite-db.ts)：

- 懒加载 `node:sqlite`，仅在调用 PM 功能时加载。
- 打开时**fail-closed** 校验 `PRAGMA journal_mode = WAL` 返回 `wal`（拒绝置于 NFS/SMB/WSL1 `/mnt/c`）。
- 应用 `PRAGMA synchronous = NORMAL`、`PRAGMA foreign_keys = ON`、`PRAGMA busy_timeout = 5000`、`PRAGMA temp_store = MEMORY`、`PRAGMA cache_size = -16000`。
- 不传 Node 22.13–22.15 尚不支持的 `DatabaseSyncOptions` 扩展选项；所有 SQL 语句使用位置 `?` 参数绑定。

### 5.2 完整可执行 `STRICT` DDL（8 张表）

```sql
CREATE TABLE IF NOT EXISTS pm_schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

INSERT OR IGNORE INTO pm_schema_meta (key, value) VALUES ('schema_version', '1');

CREATE TABLE IF NOT EXISTS pm_scopes (
  scope_root               TEXT PRIMARY KEY,
  parent_scope_root        TEXT REFERENCES pm_scopes(scope_root) ON DELETE SET NULL,
  label                    TEXT NOT NULL,
  role_id                  TEXT,
  status                   TEXT NOT NULL CHECK (status IN ('active', 'archived')),
  linked_child_scopes_json TEXT NOT NULL DEFAULT '[]',
  archive_reason           TEXT,
  next_issue_number        INTEGER NOT NULL DEFAULT 1 CHECK (next_issue_number >= 1),
  next_pr_number           INTEGER NOT NULL DEFAULT 1 CHECK (next_pr_number >= 1),
  last_indexed_at          TEXT,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  archived_at              TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pm_scopes_parent_status
  ON pm_scopes (parent_scope_root, status);

CREATE TABLE IF NOT EXISTS pm_issues (
  issue_id                 TEXT PRIMARY KEY,
  scope_root               TEXT NOT NULL REFERENCES pm_scopes(scope_root),
  number                   INTEGER NOT NULL CHECK (number >= 1),
  title                    TEXT NOT NULL,
  kind                     TEXT NOT NULL CHECK (kind IN ('task', 'requirement', 'bug', 'discussion')),
  state                    TEXT NOT NULL CHECK (state IN ('open', 'closed')),
  labels_json              TEXT NOT NULL DEFAULT '[]',
  parent_issue_id          TEXT,
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
  author_kind              TEXT NOT NULL CHECK (author_kind IN ('person', 'agent', 'system')),
  author_id                TEXT NOT NULL,
  external_ref_json        TEXT,
  file_path                TEXT NOT NULL,
  file_mtime_ms            REAL NOT NULL DEFAULT 0,
  content_sha256           TEXT NOT NULL,
  comment_count            INTEGER NOT NULL DEFAULT 0,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  closed_at                TEXT,
  closed_by_pr_id          TEXT,
  UNIQUE (scope_root, number)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pm_issues_scope_state_updated
  ON pm_issues (scope_root, state, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pm_issues_parent
  ON pm_issues (parent_issue_id);
CREATE INDEX IF NOT EXISTS idx_pm_issues_kind_state
  ON pm_issues (kind, state);

CREATE TABLE IF NOT EXISTS pm_prs (
  pr_id              TEXT PRIMARY KEY,
  scope_root         TEXT NOT NULL REFERENCES pm_scopes(scope_root),
  number             INTEGER NOT NULL CHECK (number >= 1),
  revision           INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  title              TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('code', 'artifacts', 'report')),
  state              TEXT NOT NULL CHECK (state IN ('draft', 'open', 'changes_requested', 'approved', 'merged', 'closed')),
  labels_json        TEXT NOT NULL DEFAULT '[]',
  todo_id            TEXT,
  origin_session_id  TEXT,
  job_id             TEXT,
  attempt_id         TEXT,
  delivery_digest    TEXT,
  payload_json       TEXT NOT NULL DEFAULT '{}',
  summary            TEXT NOT NULL,
  latest_verdict     TEXT CHECK (latest_verdict IS NULL OR latest_verdict IN ('comment', 'request_changes', 'approve')),
  author_kind        TEXT NOT NULL CHECK (author_kind IN ('person', 'agent', 'system')),
  author_id          TEXT NOT NULL,
  external_ref_json  TEXT,
  file_path          TEXT NOT NULL,
  file_mtime_ms      REAL NOT NULL DEFAULT 0,
  content_sha256     TEXT NOT NULL,
  comment_count      INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  merged_at          TEXT,
  merged_by          TEXT,
  UNIQUE (scope_root, number)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pm_prs_scope_state_updated
  ON pm_prs (scope_root, state, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pm_prs_todo_origin
  ON pm_prs (origin_session_id, todo_id);
CREATE INDEX IF NOT EXISTS idx_pm_prs_job
  ON pm_prs (job_id);

CREATE TABLE IF NOT EXISTS pm_links (
  from_type  TEXT NOT NULL CHECK (from_type IN ('issue', 'pr')),
  from_id    TEXT NOT NULL,
  to_type    TEXT NOT NULL CHECK (to_type IN ('issue', 'pr')),
  to_id      TEXT NOT NULL,
  relation   TEXT NOT NULL CHECK (relation IN ('closes', 'relates', 'sub_issue', 'depends_on')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (from_type, from_id, to_type, to_id, relation)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pm_links_to
  ON pm_links (to_type, to_id, relation);

CREATE TABLE IF NOT EXISTS pm_comments (
  comment_id     TEXT PRIMARY KEY,
  target_type    TEXT NOT NULL CHECK (target_type IN ('issue', 'pr')),
  target_id      TEXT NOT NULL,
  scope_root     TEXT NOT NULL REFERENCES pm_scopes(scope_root),
  seq            INTEGER NOT NULL CHECK (seq >= 1),
  author_kind    TEXT NOT NULL CHECK (author_kind IN ('person', 'agent', 'system')),
  author_id      TEXT NOT NULL,
  verdict        TEXT CHECK (verdict IS NULL OR verdict IN ('comment', 'request_changes', 'approve')),
  summary        TEXT NOT NULL,
  refs_json      TEXT NOT NULL DEFAULT '[]',
  source_pr_id   TEXT,
  file_path      TEXT NOT NULL,
  file_mtime_ms  REAL NOT NULL DEFAULT 0,
  content_sha256 TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  UNIQUE (target_type, target_id, seq)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pm_comments_target_seq
  ON pm_comments (target_type, target_id, seq);
CREATE INDEX IF NOT EXISTS idx_pm_comments_scope_created
  ON pm_comments (scope_root, created_at DESC);

CREATE TABLE IF NOT EXISTS pm_events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type   TEXT NOT NULL,
  scope_root   TEXT NOT NULL,
  target_type  TEXT NOT NULL CHECK (target_type IN ('scope', 'issue', 'pr', 'comment')),
  target_id    TEXT NOT NULL,
  actor_kind   TEXT NOT NULL CHECK (actor_kind IN ('person', 'agent', 'system')),
  actor_id     TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at   TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pm_events_scope_id
  ON pm_events (scope_root, event_id);

CREATE TABLE IF NOT EXISTS pm_idempotency (
  actor_id        TEXT NOT NULL,
  action          TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_digest  TEXT NOT NULL,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (actor_id, action, idempotency_key)
) STRICT;
```

### 5.3 多级子树递归 CTE 查询样例（兼容物理嵌套 + 虚线软链边 + 防环）

根 PM 查询 `scopeMode: "subtree"`（支持 `maxDepth`、默认只包含 `active`，可按 `includeArchived` 放开只读回查）时，通过以下递归 CTE 同时遍历 `parent_scope_root` 树边与 `linked_child_scopes_json` 虚线边，并以 `visited` 路径串硬防环：

```sql
WITH RECURSIVE scope_tree(scope_root, depth, visited) AS (
  SELECT s.scope_root, 0, '|' || s.scope_root || '|'
  FROM pm_scopes s
  WHERE s.scope_root = ?1
    AND (?2 = 1 OR s.status = 'active')

  UNION ALL

  SELECT child.scope_root,
         t.depth + 1,
         t.visited || child.scope_root || '|'
  FROM scope_tree t
  JOIN pm_scopes p ON p.scope_root = t.scope_root
  JOIN pm_scopes child
    ON child.parent_scope_root = t.scope_root
    OR EXISTS (
      SELECT 1
      FROM json_each(p.linked_child_scopes_json) AS lk
      WHERE lk.value = child.scope_root
    )
  WHERE t.depth < ?3
    AND (?2 = 1 OR child.status = 'active')
    AND instr(t.visited, '|' || child.scope_root || '|') = 0
),
dedup_scopes(scope_root, min_depth) AS (
  SELECT scope_root, MIN(depth)
  FROM scope_tree
  GROUP BY scope_root
)
SELECT i.*, d.min_depth AS scope_depth, s.label AS scope_label
FROM dedup_scopes d
JOIN pm_scopes s ON s.scope_root = d.scope_root
JOIN pm_issues i ON i.scope_root = d.scope_root
WHERE (
  (?4 = 'self'     AND d.min_depth = 0) OR
  (?4 = 'children' AND d.min_depth = 1) OR
  (?4 = 'subtree'  AND d.min_depth >= 0)
)
ORDER BY d.min_depth ASC, i.updated_at DESC
LIMIT ?5 OFFSET ?6;
```

> 注：参数 `?1` 为 `viewerScope`，`?2` 为 `includeArchived`（`0|1`），`?3` 为 `maxDepth`（默认 `8`，上限 `16`），`?4` 为 `scopeMode`，`?5`/`?6` 为分页参数。在 `scopeMode='children'` 时若中间存在已归档节点且要求路径压缩穿透，可在外层递归中仅对 `status='active'` 的节点累加可见深度（实现于 `packages/pm/src/store/queries.ts`）。

---

## 6. 状态机、泛化 PR 契约与 `AsyncTodo` 松耦合集成

### 6.1 Issue 状态机

| 当前状态 | 动作 | 目标状态 | 说明 |
| --- | --- | --- | --- |
| （无） | `issue(create)` | `open` | 分配全局 `iss_*` 与局部 `#N`，落盘 `ISSUE.md`。 |
| `open` | `issue(close)` | `closed` | 记录 `closedAt`（可选 `closedByPrId`）。Worker 硬禁调用。 |
| `open` | `pr(merge)` 且 `autoCloseIssues=true` | `closed` | 仅对 `closes` 关联 Issue 生效，写入 `closedByPrId` 与精炼 `system` 联动评论。 |
| `closed` | `issue(reopen)` | `open` | 清空 `closedAt` / `closedByPrId`。 |
| `open` / `closed` | `issue(comment)` | 原状态 | 仅追加评论文件，不改变状态；`closed` 下仍允许补充复盘评论。 |

### 6.2 泛化 PR 状态机

| 当前状态 | 触发动作 | 目标状态 | 约束与副作用 |
| --- | --- | --- | --- |
| （无） | `pr(open)` | `draft` / `open` | 默认 `open`；强制精炼 `summary` 与合法 `kind` 载荷；写 `pm_links` 并向关联 Issue 追加精炼联动评论。 |
| `draft` | `pr(update)` | `draft` / `open` | 可更新标题/载体/摘要并递增 `revision`（当涉及内容或产物变更时重算 `deliveryDigest`）。 |
| `open` / `changes_requested` / `approved` | `pr(update)` | `open` | 返工提交新 `revision` 并自动追加一条修订说明评论；此前 `approved` 自动失效退回 `open` 防字节漂移。 |
| `open` / `approved` | `pr(review, verdict='request_changes')` | `changes_requested` | 写评价评论文件并联动关联 Issue。 |
| `open` / `changes_requested` | `pr(review, verdict='approve')` | `approved` | 须传入 `expectedRevision`（`artifacts` 载体同时校验 `expectedDeliveryDigest`）；Worker 禁止自批。 |
| `draft` / `open` / `changes_requested` / `approved` | `pr(merge)` | `merged` | 终态。校验 `expectedRevision`（及可选 `expectedDeliveryDigest`）；联动关联 Issue（`autoCloseIssues=true` 时自动关闭 `closes` Issue）；**不改写 `AsyncTodo` 状态**。 |
| `draft` / `open` / `changes_requested` / `approved` | `pr(close)` | `closed` | 终态（放弃/取代，未合并）；联动关联 Issue 记录关闭摘要。 |
| 任意状态 | `pr(comment)` | 原状态 | 写精炼评价评论（`verdict: 'comment'`）并向关联 Issue 追加引用摘要。 |

### 6.3 泛化 PR 三态载荷 Schema 与 `deliveryDigest`

```json
{
  "code": {
    "branch": "feat/oauth-token",
    "baseBranch": "main",
    "commitSha": "9f3c2a1b4d5e6f708192a3b4c5d6e7f8091a2b3c",
    "worktreePath": null,
    "diffStat": "4 files changed, 218 insertions(+), 12 deletions(-)"
  },
  "artifacts": {
    "files": [
      {
        "path": "outputs/architecture-deck.pptx",
        "sha256": "6fde7ce70123456789abcdef0123456789abcdef0123456789abcdef5431763a",
        "sizeBytes": 182730,
        "mediaType": "application/vnd.openxmlformats-officedocument.presentationml.presentation"
      }
    ]
  },
  "report": {
    "reportPaths": ["docs/research/oauth-comparison.md"]
  }
}
```

- `kind: "code"` 必填 `payload.code`（至少含 `branch`、`baseBranch`；推荐 `commitSha`、`diffStat`）。
- `kind: "artifacts"` 必填 `payload.artifacts.files`（至少 1 项，路径为相对 `scopeRoot` 或可核验路径，`sha256` 为 64 位小写 hex）。其 `deliveryDigest` 复用 [external-task-hub-protocol.md](./external-task-hub-protocol.md) §5.4 规范化算法：
  1. 每个文件映射为 `<path>:<sha256>:<sizeBytes>`；
  2. 按 UTF-8 码点升序排序；
  3. 构造无空白 JSON `{"revision":<int>,"artifacts":[...]}`；
  4. 取 SHA-256 小写 64 位 hex。
- `kind: "report"` 必填精炼 `summary`，`payload.report.reportPaths` 可选引用本地详文路径（不把万字长文塞进 PR 正文）。

### 6.4 Issue ↔ PR 精炼联动规则

每当发生以下 PR 动作时，系统在所有 `linkedIssues`（`closes` 与 `relates`）对应的 Issue `comments/` 下原子追加一条 `authorKind: "system"` 的单行精炼联动记录（带 `sourcePrId` 与短引用，绝不重复堆砌 PR 全文）：

- `pr(open)` → `关联 PR <shortRef> 已提交（<kind> r<revision>）：<summary>`
- `pr(update)` → `关联 PR <shortRef> 已更新至 r<revision>：<summary>`
- `pr(review)` → `PR <shortRef> 评审结论 [<verdict>]（by <authorId>）：<summary>`
- `pr(comment)` → `PR <shortRef> 新增评价（by <authorId>）：<summary>`（仅当 `linkIssue: true`，默认 `true`）
- `pr(merge)` → `PR <shortRef> 已合并（r<revision>）<autoCloseIssues ? '并关闭本 Issue' : ''}：<summary>`
- `pr(close)` → `PR <shortRef> 已关闭（未合并）：<summary>`

### 6.5 与 `AsyncTodo` 的松耦合衔接（不互写状态机）

1. **`TodoItem` 极小可选扩展**：在 [async-todo.ts](../../packages/service/src/execution/async-todo.ts) 的 `todoItemInputSchema` / `TodoItem` 新增可选 `issueId?: string`。输入兼容全局 `iss_*` 与当前 Scope 短号（如 `#1`），落库前按 `resolvePmScopeRoot(cwd)` 统一归一为全局 `iss_*`（防止子 PM 归档或跨级引用歧义）。该字段**不纳入 `contractDigest`**，保证已有历史 Todo 板与摘要哈希 100% 字节兼容。
2. **`pr(open/update)` 绑定执行锚点**：可传 `todoId`（当当前会话存在该 `todoId` 时自动写入 `originSessionId`）；若是 A2A Worker 会话，由网关鉴权上下文自动注入 `jobId` / `attemptId` 与上游 `todoId`（如有），拒绝模型伪造他人 `todoId` 或 `originSessionId`。
3. **`todo(action="list")` 只读投影**：查询待办板时，按 `(originSessionId, todoId)` 从 `pm_prs` 查询关联 PR 列表并默认只读挂载最近 **最多 3 条**紧凑摘要到返回视图的 `prs[]` 字段（控制列表返回体积，并支持可选 `includePrs: false` 显式关闭投影）：

```json
{
  "todoId": "todo-3",
  "title": "实现 OAuth Token 刷新接口",
  "lifecycle": "parked_waiting",
  "prs": [
    {
      "prId": "pr_01j9pm00000000000000000010",
      "shortRef": "backend!1",
      "revision": 1,
      "kind": "code",
      "state": "open",
      "latestVerdict": "comment",
      "summary": "完成授权码换取与 Refresh Token 轮换接口，集成 RS256 签名校验，42 项单测通过。",
      "filePath": "/workspace/monorepo/backend/.1agents/pm/prs/0001-token-endpoint/PR.md"
    }
  ]
}
```

4. **硬不变量（MVP 冻结）**：PR 的 `open`、`update`、`comment`、`review(approve)`、`merge`、`close` **绝不自动修改 `AsyncTodo` 状态、绝不替代 `atomicTaskReceipt` 或脚本/Rubric 门禁、绝不代签 `BusinessAcceptance`**。最终是否验收通过仍由既有门禁与 PM / 真人按原通道裁决。

---

## 7. 统一工具契约（`issue` / `pr`）与 `CapabilityPack` 权限矩阵

### 7.1 新增 `CapabilityPack`（`pm`）

在 [tool-catalog.ts](../../packages/dsh-plugin/src/tool-catalog.ts) 的 `CapabilityPackId` 与 `buildDefaultToolCatalog()` 中新增：

```ts
{
  id: 'pm',
  title: '分层项目管理（Issue 与泛化 PR）',
  description: '在已登记白名单 PM Scope 内管理跨会话 Issue、提交与评审泛化 PR，并支持根 PM 多级子树穿透检索',
  tools: ['issue', 'pr'],
  defaultFor: ['pm', 'specialist', 'org-builder', 'worker', 'short-lived'],
}
```

> **接线与鉴权关键约束（2026-12-25 双仓对齐）**：
> - **`defaultFor` 必须显式枚举**：[tool-catalog.ts](../../packages/dsh-plugin/src/tool-catalog.ts) 的 `resolveToolsForCapabilityRole()` 不识别 `'all'`，因此必须显式列出 `['pm', 'specialist', 'org-builder', 'worker', 'short-lived']`（漏掉 `'specialist'` 或 `'org-builder'` 会导致非 PM 常驻专职与 `Bob` 拿不到 `issue` / `pr`）。
> - **Worker 独立注册通道**：`1ACP` 现网 `resolveCoordinatorToolsForSession()` 对 `isA2AWorker: true` 返回空集以隔离 `delegation`，因此 `pm` 能力包的 `issue` / `pr` 工具必须走独立的 `resolveToolsForCapabilityRole()` 通道注册，确保 Worker 能拿到 `pm` 工具而绝不放开 `delegation`。
> - **`session_capability_declare` 身份字段扩展**：在 [session-delivery.ts](../../packages/service/src/a2a/session-delivery.ts) 的 `sessionCapabilitySchema` 中新增 2 个向后兼容的可选字段，解决现网 `Alice` 与项目 PM 同为 `pm: true` 无法区分、`Bob` 无法识别为 `org-builder` 的鉴权缺口：
>   - `roleKind?: 'alice' | 'bob' | 'pm' | 'specialist'`
>   - `roleId?: string`（与 `pm_scope_register.roleId` 对齐，供服务端判定本级 PM 归属权与跨级写保护）
> - **`dsh-superagent` 侧同步**：更新 `resolveBobCatalogTools` 按 `'org-builder'` 放开 `pm` 包，并同步对齐其 fallback `DEFAULT_ONEAGENTS_TOOL_CATALOG`。

- 原生 DSH 工具（`ctx.tools.register`）与外部 ACP `/1agents-acp/mcp`（含 Pi bridge）共享同一份 Spec（`additionalProperties: false`），100% 同构。
- **身份锁定**：所有入参**拒绝**调用方传递 `authorKind`、`authorId`、`authorSessionId`、`originSessionId`、`jobId`、`attemptId`；这些字段一律由已鉴权会话上下文注入。
- **精炼防废话硬限额**：`summary` 上限 `400` 字符（Unicode 码点），`body` 上限 `8192` 字节（UTF-8）；超限直接返回 `PM_SUMMARY_TOO_LARGE` / `PM_BODY_TOO_LARGE`，禁止静默截断。

### 7.2 工具 1：`issue`

支持 `action`: `"list" | "get" | "create" | "update" | "comment" | "close" | "reopen"`。

**Input Schema（严格契约）：**

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["action"],
  "properties": {
    "action": {
      "type": "string",
      "enum": ["list", "get", "create", "update", "comment", "close", "reopen"]
    },
    "cwd": { "type": "string", "minLength": 1, "maxLength": 4096 },
    "issueId": { "type": "string", "minLength": 1, "maxLength": 128 },
    "scopeMode": {
      "type": "string",
      "enum": ["self", "children", "subtree"],
      "default": "self"
    },
    "maxDepth": { "type": "integer", "minimum": 1, "maximum": 16, "default": 8 },
    "includeArchived": { "type": "boolean", "default": false },
    "groupBy": { "type": "string", "enum": ["none", "scope", "state"], "default": "none" },
    "state": { "type": "string", "enum": ["open", "closed", "all"], "default": "open" },
    "kind": { "type": "string", "enum": ["task", "requirement", "bug", "discussion"] },
    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 30 },
    "offset": { "type": "integer", "minimum": 0, "default": 0 },
    "title": { "type": "string", "minLength": 1, "maxLength": 200 },
    "summary": { "type": "string", "minLength": 1, "maxLength": 400 },
    "body": { "type": "string", "maxLength": 8192 },
    "labels": {
      "type": "array",
      "maxItems": 20,
      "items": { "type": "string", "minLength": 1, "maxLength": 64 }
    },
    "acceptanceCriteria": {
      "type": "array",
      "maxItems": 50,
      "items": { "type": "string", "minLength": 1, "maxLength": 500 }
    },
    "parentIssueId": { "type": ["string", "null"], "minLength": 1, "maxLength": 128 },
    "links": {
      "type": "array",
      "maxItems": 32,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["toId", "relation"],
        "properties": {
          "toId": { "type": "string", "minLength": 1, "maxLength": 128 },
          "relation": { "type": "string", "enum": ["relates", "sub_issue", "depends_on"] }
        }
      }
    },
    "refs": {
      "type": "array",
      "maxItems": 20,
      "items": { "type": "string", "minLength": 1, "maxLength": 128 }
    },
    "idempotencyKey": { "type": "string", "minLength": 1, "maxLength": 128 }
  }
}
```

**典型调用示例（根 PM 穿透子 1/2/3 级检索）：**

```json
{
  "action": "list",
  "scopeMode": "subtree",
  "maxDepth": 3,
  "state": "open",
  "groupBy": "scope"
}
```

**返回示例：**

```json
{
  "viewerScope": "/workspace/monorepo",
  "scopeMode": "subtree",
  "groups": [
    {
      "scopeRoot": "/workspace/monorepo",
      "label": "monorepo",
      "depth": 0,
      "items": [
        {
          "issueId": "iss_01j9pm00000000000000000001",
          "shortRef": "#1",
          "title": "完成 OAuth2 登录与 Token 刷新闭环",
          "kind": "requirement",
          "state": "open",
          "filePath": "/workspace/monorepo/.1agents/pm/issues/0001-user-auth/ISSUE.md",
          "updatedAt": "2026-12-25T14:00:00.000Z"
        }
      ]
    },
    {
      "scopeRoot": "/workspace/monorepo/backend/auth-core",
      "label": "auth-core",
      "depth": 2,
      "items": [
        {
          "issueId": "iss_01j9pm00000000000000000003",
          "shortRef": "backend/auth-core#1",
          "title": "实现 RS256 签名与轮换密钥加载器",
          "kind": "task",
          "state": "open",
          "filePath": "/workspace/monorepo/backend/auth-core/.1agents/pm/issues/0001-jwt-signer/ISSUE.md",
          "updatedAt": "2026-12-25T14:15:00.000Z"
        }
      ]
    }
  ],
  "total": 2
}
```

### 7.3 工具 2：`pr`

支持 `action`: `"list" | "get" | "open" | "update" | "comment" | "review" | "merge" | "close"`。

**Input Schema（严格契约）：**

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["action"],
  "properties": {
    "action": {
      "type": "string",
      "enum": ["list", "get", "open", "update", "comment", "review", "merge", "close"]
    },
    "cwd": { "type": "string", "minLength": 1, "maxLength": 4096 },
    "prId": { "type": "string", "minLength": 1, "maxLength": 128 },
    "scopeMode": {
      "type": "string",
      "enum": ["self", "children", "subtree"],
      "default": "self"
    },
    "maxDepth": { "type": "integer", "minimum": 1, "maximum": 16, "default": 8 },
    "includeArchived": { "type": "boolean", "default": false },
    "state": {
      "type": "string",
      "enum": ["draft", "open", "changes_requested", "approved", "merged", "closed", "all"],
      "default": "open"
    },
    "kind": { "type": "string", "enum": ["code", "artifacts", "report"] },
    "todoId": { "type": "string", "minLength": 1, "maxLength": 512 },
    "draft": { "type": "boolean", "default": false },
    "title": { "type": "string", "minLength": 1, "maxLength": 200 },
    "summary": { "type": "string", "minLength": 1, "maxLength": 400 },
    "body": { "type": "string", "maxLength": 8192 },
    "labels": {
      "type": "array",
      "maxItems": 20,
      "items": { "type": "string", "minLength": 1, "maxLength": 64 }
    },
    "keyChanges": {
      "type": "array",
      "maxItems": 30,
      "items": { "type": "string", "minLength": 1, "maxLength": 400 }
    },
    "verification": {
      "type": "array",
      "maxItems": 30,
      "items": { "type": "string", "minLength": 1, "maxLength": 400 }
    },
    "openQuestions": {
      "type": "array",
      "maxItems": 20,
      "items": { "type": "string", "minLength": 1, "maxLength": 400 }
    },
    "closesIssues": {
      "type": "array",
      "maxItems": 20,
      "items": { "type": "string", "minLength": 1, "maxLength": 128 }
    },
    "relatesIssues": {
      "type": "array",
      "maxItems": 20,
      "items": { "type": "string", "minLength": 1, "maxLength": 128 }
    },
    "payload": { "type": "object", "additionalProperties": true },
    "verdict": { "type": "string", "enum": ["comment", "request_changes", "approve"] },
    "expectedRevision": { "type": "integer", "minimum": 1 },
    "expectedDeliveryDigest": { "type": "string", "minLength": 64, "maxLength": 64 },
    "autoCloseIssues": { "type": "boolean", "default": false },
    "linkIssue": { "type": "boolean", "default": true },
    "refs": {
      "type": "array",
      "maxItems": 20,
      "items": { "type": "string", "minLength": 1, "maxLength": 128 }
    },
    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 30 },
    "offset": { "type": "integer", "minimum": 0, "default": 0 },
    "idempotencyKey": { "type": "string", "minLength": 1, "maxLength": 128 }
  }
}
```

> 注：运行时 `zod` 按 `action` 与 `kind` 做二次严格校验（例如 `payload` 按 `kind` 严格校验 `code` / `artifacts` / `report` 内部字段且拒绝多余键；`open` 必填 `title` + `kind` + `summary`；`review` 必填 `prId` + `verdict` + `summary`；`approve`/`merge` 必填 `expectedRevision`）。

**典型调用示例（Worker 提交 `artifacts` 泛化 PR 衔接 Todo）：**

```json
{
  "action": "open",
  "kind": "artifacts",
  "todoId": "todo-5",
  "title": "交付架构宣讲 PPT 初稿（18 页）",
  "summary": "已完成 18 页初稿与关键流程图导出，字体与配色均已对齐视觉规范 v0.1。",
  "keyChanges": [
    "新增四层架构总览与多级 PM 调度示意图",
    "压缩单页文字密度，补充讲者备注"
  ],
  "verification": [
    "LibreOffice 导出 PDF 逐页渲染无溢出"
  ],
  "closesIssues": ["iss_01j9pm00000000000000000008"],
  "payload": {
    "artifacts": {
      "files": [
        {
          "path": "outputs/arch-deck-v1.pptx",
          "sha256": "6fde7ce70123456789abcdef0123456789abcdef0123456789abcdef5431763a",
          "sizeBytes": 182730
        }
      ]
    }
  }
}
```

### 7.4 逐层角色权限与多级读写边界矩阵

对齐 `1ACP` 的 `resolveSessionCapabilityRole()`（见 [tool-catalog.ts](../../packages/dsh-plugin/src/tool-catalog.ts)）与生态四层权限红线。`CapabilityPack` / `tools/list` 仅控制工具名粒度（`issue` / `pr`），**所有动作级权限（如 `pr(open)` vs `pr(merge)`、跨级禁合下级）必须由 `packages/pm` 服务端结合 `roleKind` + `roleId` + `scopeRoot` 归属硬拦截**（拒绝时返回 `PM_ROLE_FORBIDDEN` / `PM_SCOPE_FORBIDDEN`）：

| 角色 / 会话形态 | `issue` 允许动作 | `pr` 允许动作 | 跨级子树访问 |
| --- | --- | --- | --- |
| **L1 · `Alice`（`roleKind: 'alice'`）** | `list` / `get` / `comment` / `create`（指派给一级 PM） | `list` / `get` / `comment` / `review` | 全局穿透读；对任意下级可写精炼评价，不越权代合子项目 PR |
| **L1 · 项目 PM（`roleKind: 'pm'`）** | 本级全动作（`list` / `get` / `create` / `update` / `comment` / `close` / `reopen`） | 本级全动作（`list` / `get` / `open` / `update` / `comment` / `review` / `merge` / `close`） | 本级全读写 + 子树穿透读 + 子树 Issue/PR 写 `comment` / `review` 评价（默认禁止直接 `merge` / `close` 下级子 PM） |
| **L1 · `Bob`（`roleKind: 'bob'`）** | 仅 `list` / `get`（不授关单权） | 仅 `list` / `get`（不授合并权） | 只读组织视图 |
| **L1 · 非 PM 常驻专职（`roleKind: 'specialist'`）** | `list` / `get` / `comment` | `list` / `get` / `open` / `update` / `comment` | 锁死当前所属 Scope，禁止 `approve` / `merge` / `close` |
| **L2 · 默认短周期会话** | 全动作（面向人直操） | 全动作（面向人直操） | 仅作用于 `resolvePmScopeRoot(cwd)` 及其子树 |
| **L3 · A2A 执行 Worker** | `list` / `get` / `comment` | `list` / `get` / `open` / `update` / `comment` | 锁死派单目录解析出的 Scope；**硬禁** `pr(approve/merge/close)` 与 `issue(close)` |
| **独立只读 CR Worker**（`sandboxMode: "read-only"`） | `list` / `get` / `comment` | `list` / `get` / `comment` / `review`（`comment` / `request_changes` / `approve`） | 仅可读与评审目标 PR；**硬禁** `merge` / `close` |

> **Phase 1 vs Phase 2 的 `pr(merge)` 关口策略**：Phase 1 允许**本级项目 PM**（`roleKind === 'pm'` 且校验 `roleId` / Scope 归属，显式排除 `Alice`）与 **L2 默认短周期会话**通过工具调用 `pr(merge)` 以跑通闭环；`pm_prs` 已预留 `labels_json` 列，针对带 `needsHumanDecision` 标签 PR 的 `PAGE_ONLY_ROUTES` 真人页面硬关口留待 **Phase 2** 随 `:36814` / `:3082` PM 评审面板一并实现。

### 7.5 统一错误码表

| 错误码 | 含义 | 可重试 |
| --- | --- | --- |
| `PM_SCOPE_UNREGISTERED` | 当前 `cwd` 向上未命中任何活跃已登记 `pm_scopes` 白名单记录 | `false` |
| `PM_SCOPE_FORBIDDEN` | 试图越出当前会话授权 Scope 或跨子树执行受限写操作 | `false` |
| `PM_ROLE_FORBIDDEN` | 当前角色无权执行该动作（如 Worker 调 `pr(merge)` / `issue(close)`） | `false` |
| `PM_NOT_FOUND` | 目标 `issueId` / `prId` 不存在或不在当前可见作用域内 | `false` |
| `PM_INVALID_STATE` | 当前状态不允许目标迁移（如向 `merged` PR 再次 `update`） | `false` |
| `PM_REVISION_CONFLICT` | `expectedRevision` 或 `expectedDeliveryDigest` 与当前 PR 版本不匹配 | `false` |
| `PM_SUMMARY_TOO_LARGE` | `summary` 超过 400 字符精炼硬限额 | `false` |
| `PM_BODY_TOO_LARGE` | `body` 超过 8192 字节硬限额 | `false` |
| `PM_LINK_CYCLE` | `pm_scope_update` 或 Issue `parentIssueId`/`sub_issue` 形成有向环 | `false` |
| `PM_IDEMPOTENCY_CONFLICT` | 同一 `idempotencyKey` 对应了不同的规范化入参摘要 | `false` |
| `PM_INDEX_UNAVAILABLE` | `pm-index.sqlite` 不支持 WAL（fail-closed）或磁盘写入失败 | `false` |

---

## 8. 包落位规划、CLI、Phase 2 通知预留与分期实施路线

### 8.1 `packages/pm/` 目录与打包挂载规划

```text
network/1acp/packages/pm/
├── package.json              # @1agents/acp-pm，private workspace 包，随 @1agents/acp-service 打包
├── tsconfig.json
├── tsconfig.build.json
├── src/
│   ├── index.ts              # 统一纯领域导出（零 DSH/React/DOM 依赖）
│   ├── schema.ts             # Zod 契约、状态机、错误码、deliveryDigest 规范化
│   ├── scope.ts              # resolvePmScopeRoot、防环校验、相对短引用计算
│   ├── markdown.ts           # YAML Frontmatter + Markdown 序列化/解析与原子写
│   ├── store/
│   │   ├── db.ts             # node:sqlite WAL fail-closed 打开与 STRICT DDL 迁移
│   │   ├── queries.ts        # 递归 CTE 子树检索、groupBy、Todo PR 只读投影
│   │   └── reindex.ts        # 白名单目录 mtime + sha256 增量重建索引
│   ├── service.ts            # PmService（协调文件落盘、索引更新、Issue↔PR 联动、PmEvent 钩子）
│   ├── events.ts             # PmEvent 类型定义与订阅器接口（Phase 2 通知扩展点）
│   └── cli.ts                # `acp-service pm ...` 独立 CLI 子命令实现
└── test/
    ├── scope.test.ts         # Monorepo/非 Git 根/worktree 还原/归档回落/未登记拒写
    ├── markdown.test.ts      # 原子写、Frontmatter 往返、并发独立评论文件、短号与 ULID
    ├── subtree.test.ts       # 多级子树 CTE、虚线边、防环、maxDepth、groupBy
    ├── workflow.test.ts      # 泛化 PR 三态、deliveryDigest、Issue↔PR 联动、AsyncTodo 松耦合
    └── permissions.test.ts   # Worker/CR/PM 权限红线、超长 summary/body 拒写、幂等冲突
```

构建与打包挂载点（实施阶段触碰）：
- `pnpm-workspace.yaml`（已含 `packages/*`，无需新增通配）；
- 根 `package.json` 的 `build` / `test:integration` 加入 `@1agents/acp-pm`；
- `packages/service` 引入 `@1agents/acp-pm`，挂接私有 `pm_scope_*` RPC、`acp-service pm` CLI 与 `AsyncTodo` 只读 PR 投影；
- `packages/dsh-plugin` 在 `tool-catalog.ts`、`index.ts` 与 `review.ts` 注册 `pm` 能力包及 `issue` / `pr` 双端同构工具。

### 8.2 独立 CLI 命令清单（`acp-service pm`）

```sh
# 白名单 Scope 管理（脱离 dsh-superagent 时同样可用）
acp-service pm scope register <dir> [--parent <dir>] [--label <name>] [--role <roleId>]
acp-service pm scope update   <dir> [--parent <dir>|none] [--label <name>] [--link <childDir>...]
acp-service pm scope archive  <dir> [--reason <text>]
acp-service pm scope list     [--root <dir>] [--include-archived] [--json]

# 索引自愈（仅扫描白名单目录）
acp-service pm reindex [rootDir] [--json]

# Issue / PR 与工具契约 1:1 同构
acp-service pm issue list|get|create|update|comment|close|reopen [--cwd <dir>] [--json] ...
acp-service pm pr    list|get|open|update|comment|review|merge|close [--cwd <dir>] [--json] ...
```

### 8.3 Phase 2 通知与 UI 扩展预留（MVP 不实现投递）

`packages/pm` 在每次写操作成功并落账 `pm_events` 后，仅通过纯函数回调发出 `PmEvent`（MVP 默认挂空监听器，零外部副作用）：

```ts
export type PmEventType =
  | 'pm.scope.registered'
  | 'pm.scope.updated'
  | 'pm.scope.archived'
  | 'pm.issue.created'
  | 'pm.issue.commented'
  | 'pm.issue.closed'
  | 'pm.issue.reopened'
  | 'pm.pr.opened'
  | 'pm.pr.updated'
  | 'pm.pr.commented'
  | 'pm.pr.reviewed'
  | 'pm.pr.merged'
  | 'pm.pr.closed';

export interface PmEvent {
  eventId: number;
  eventType: PmEventType;
  scopeRoot: string;
  targetType: 'scope' | 'issue' | 'pr' | 'comment';
  targetId: string;
  actorKind: 'person' | 'agent' | 'system';
  actorId: string;
  summary: string;
  filePath?: string;
  createdAt: string;
}

export type PmEventListener = (event: PmEvent) => void;
```

Phase 2 接入时无需改动 `packages/pm` 领域核心，只需在 `packages/service` 挂载一个监听器扇出至：
- [rooms.ts](../../packages/service/src/a2a/rooms.ts)（`RoomService` 紧凑群聊卡片，仅显式 `@mention` 唤醒，复用防抖与 `maxAutoHops` 熔断）；
- [session-delivery.ts](../../packages/service/src/a2a/session-delivery.ts)（已 `session_bind` 会话的队列合并与 DSH 原生折叠通知行）；
- `WorkbenchEventHub` SSE + macOS 桌面通知（仅高优事件：PR 待人审 / `request_changes` / `@user` 拍板）；
- `workbench-ui` 多级 PM 树 + Issue/PR 评审面板。

### 8.4 分期实施路线与验收标准

严格遵守仓库“特性分支先打包安装实测、验收通过后再合 `main`”铁律：

| 阶段 | 交付范围 | 核心验收标准（DoD） |
| --- | --- | --- |
| **Phase 1A** | `packages/pm` 纯领域核心（Scope 白名单、`resolvePmScopeRoot`、Markdown 原子落盘、`pm-index.sqlite` STRICT DDL + 递归 CTE、`reindex`、Issue↔PR 联动、`PmEvent` 预留）+ `acp-service pm` CLI + 单测 | ① Monorepo 与非 Git 根两种多级拓扑下，未登记子目录自动归入根 PM、已登记子 PM 独立落盘；② 临时 worktree 正确还原源目录；③ 根 PM 一条 `subtree` 查询穿透看到子 1/2 级 Issue/PR 及相对短号；④ 手改 `.md` 后 `reindex` 准确回灌且不扫描未登记目录；⑤ 非法 WAL 路径 fail-closed 拒启。 |
| **Phase 1B** | `packages/service` 私有 `pm_scope_*` RPC（复用 `x-1agents-superagent-token`，不入 `REMOTE_AGENT_METHODS` 亦不入 `metadata.local_only_methods`）+ `sessionCapabilitySchema` 可选 `roleKind`/`roleId` 扩展 + `pm_prs.labels_json` 预留 + `AsyncTodo` 可选 `issueId` 归一化与 `todo(list)` 默认最近 3 条 `prs[]`（支持 `includePrs: false`） | ① 无/错 `x-1agents-superagent-token` 返回 `403`；② `/manifest` 快照字节不变；③ 历史 Todo 板 `contractDigest` 不变、`#N` 准确归一为 `iss_*` 且 `todo(list)` 默认投影 ≤3 条；④ PR `approve/merge` 绝不改写 `AsyncTodo` 终态。 |
| **Phase 1C** | `packages/dsh-plugin` `CapabilityPack('pm')` 接入（独立于 `resolveCoordinatorToolsForSession` 向 Worker 暴露 `pm` 包而不放开 `delegation`）+ 服务端 `roleKind`+`roleId` 动作级硬拦截 + `dsh-superagent` 特性分支联调（`WorkbenchClient`、生命周期挂点、启动幂等回放、Bob/Fallback 目录对齐） | ① 原生 DSH 与外部 ACP/Pi 会话均能调通 `issue` / `pr`；② Worker 调 `pr(merge)` / `issue(close)`、`Alice` 代合子 PM、`Bob` 写操作、上级 PM 越权合下级均被服务端硬拒；③ 超长 `summary`/`body` 返回结构化错误；④ 真机跑通“根 PM 登记 → 建子 PM → 建 Issue → Todo 派单 → Worker 提泛化 PR 写精炼结论 → PR 写评价联动 Issue → 根 PM 子树总览”完整闭环。 |
| **Phase 2** | 通知总线（`RoomService` / `SessionDelivery` / SSE / 桌面通知）+ `workbench-ui` 多级 PM 面板 + 带 `needsHumanDecision` 标签 PR 的 `PAGE_ONLY_ROUTES` 真人关口 + 可选外部 `externalRef` 同步适配 | 另行立单评审后推进，不阻塞 Phase 1 落地。 |

---

## 9. 评审确认清单（Sign-off · 2026-12-25 双仓已对齐）

以下 6 项已由 `1ACP` 与 `dsh-superagent` 双方核查对齐（待用户最终确认后提交入仓并建特性分支编码）：

- [x] **1. `dsh-superagent` 联动时机与 Token**：已对齐——常规创建/升格/重命名/父级变更收口在 `addSuperagent` / `updateSuperagent`，同步补齐 `workspace-roster` 自动建 PM（`promote(rawCwd)`）与仅针对 30 天/显式归档（不含 `disabled`）的 `pm_scope_archive` 回调；启动回放排除已归档 PM 与 `Alice` 的 `stateDir`，无 token 或网关未就绪时 warn-only；复用 `ONEAGENTS_SUPERAGENT_TOKEN`。
- [x] **2. 跨级评价权限口径与身份扩展**：已对齐——默认**禁止**上级 PM 直接 `merge`/`close` 下级子 PM 的 PR 与 Issue，严守跨目录 PM 主权；在 `sessionCapabilitySchema` 扩展可选 `roleKind?: 'alice' | 'bob' | 'pm' | 'specialist'` 与 `roleId?: string` 支撑服务端动作级硬拦截。
- [x] **3. `todo(action="list")` 投影默认开关**：已对齐——默认附带每个 Todo 的紧凑 `prs[]` 摘要并**限最近最多 3 条**，同时支持 `includePrs: false` 显式关闭投影。
- [x] **4. `AsyncTodo` 可选 `issueId` 解析规则**：已对齐——输入兼容全局 `iss_*` 与当前 Scope 短号（如 `#1`），落库前按 `resolvePmScopeRoot(cwd)` 统一归一为全局 `iss_*`，且不纳入 `contractDigest`。
- [x] **5. `pr(merge)` 与 `PAGE_ONLY_ROUTES` / `needsHumanDecision`**：已对齐——Phase 1 允许本级 L1 项目 PM（校验 `roleId` 与 Scope 归属，显式排除 `Alice`）与 L2 交互会话通过工具调用 `pr(merge)`；`pm_prs` 预留 `labels_json` 列，将 `needsHumanDecision` 强制走工作台真人页面的 `PAGE_ONLY_ROUTES` 硬关口留在 Phase 2 随 PM 评审面板一并实现。
- [x] **6. `packages/pm` 随包嵌入与体积校验**：已对齐——仅依赖本仓已有 `zod` 与 Node 内置模块（`node:sqlite` / `node:crypto` / `node:fs`），使用受控严格子集 Frontmatter 编解码器，不引入额外重型 YAML 包。
