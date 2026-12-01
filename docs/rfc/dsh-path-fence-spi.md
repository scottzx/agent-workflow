# RFC：DSH 路径围栏的上游 SPI 补齐（SandboxProvider 集成边界 · 外部 ACP 子进程工作区协商）

- 状态：草案（Draft）
- 范围：DeepSeek Harness（DSH）宿主上游 SPI；本仓 `@1agents/dsh-path-fence` / `@1agents/dsh-a2a` / `@1agents/dsh-acp` 的经验输入
- 前置：PR #69（独立插件 `@1agents/dsh-path-fence`）、PR #73（插件与 `DshA2ABackend` 接线）、PR-3（`HeadlessDshBackend` 路径安全对齐，本 RFC 随其落地）
- 目标读者：DSH 宿主维护者、插件作者、A2A 执行器维护者
- 关键结论：本仓插件已用现有 Cordis 接缝把能做的事做到位；剩余两类边界（跨平台读隔离 / 服务替换 / 审批结构体；外部 ACP 子进程围栏协商）**只能由上游 SPI 补齐**，不宜继续在插件侧用文本诱导或事后审计伪装成等价围栏。

## 0. 术语

| 术语 | 含义 |
| --- | --- |
| 1A | 工具面路径围栏：在 `tools/pre-execute` 对单次工具调用的读/写路径做边界判定。 |
| 2A | 进程级沙箱：`SandboxProvider` 生成 OS 级约束（macOS Seatbelt、Linux bwrap/Landlock）。 |
| 3A | 动态目录授权：`request_directory_access` 经人工审批后临时追加可访问根。 |
| protectedRoots | 禁止读取的根集合（主仓工作树根、凭据叶子等）。 |
| writableRoots | 允许写入的根集合（工作区、任务目录、共享产物空间等）。 |
| `enforcement` | 沙箱后端强度：`full`（读写均可拒绝）或 `partial`（读隔离弱于写隔离）。 |
| SPI | Service Provider Interface，本 RFC 指需要上游 DSH 提供的能力契约。 |

## 1. 背景与现状

`@1agents/dsh-path-fence` 是一个**独立、运行时零外部依赖**的 DSH 插件，仅用 Node 22 内置 `node:*`，通过现有 Cordis 接缝（`ctx.on('tools/pre-execute')`、`ctx.on('tools/post-execute')`、`ctx.tools.register`、`ctx.approval.request`、session projection 与结构化类型接口）在**不改动宿主源码**的前提下，已经落地了三类能力：

1. **1A · 工具面路径围栏**：在 `tools/pre-execute` 统一规范化（`~` 展开、逐段 symlink 解析、`realpathSync.native` 收尾）并对 `read` / `write` / `list` / `grep` / `read_image` / `office_*` / `present` / `apply_patch` / `working_directory` 等工具做读写边界判定，越界返回结构化 `PATH_OUT_OF_BOUNDARY` / `PATH_INVALID`，并给出可执行的 `request_directory_access` 指引；多路径校验失败时按 `PATH_INVALID > PATH_UNSAFE > PATH_OUT_OF_BOUNDARY` 保留最高严重度 code，避免被最后一个失败覆盖。
2. **2A · 进程级沙箱**：实现 `SandboxProvider`，在 macOS 生成 Seatbelt（SBPL）profile，在 Linux 生成 bwrap / Landlock 授权；并在 `tools/post-execute` 重写真实 DSH 沙箱的 `danger-full-access` 提权诱导文案（`[sandbox: escalation available — retry …]`），避免把用户引向绕过围栏。
3. **3A · 动态目录授权 + 子智能体血缘继承**：注册 `request_directory_access` 工具，按 3A 规则分类（`rw` 恒为提权；`ro` 只有在会话 `allowedExtraRoots` 白名单内才非提权），经 `ctx.approval.request` 走人工审批，批准后写 `oneagents/sandbox-roots` 授予；`origin: 'subagent'` 与 `header.parentSession` 的血缘会话继承父围栏、只能收紧不能放宽，深度与 fail-closed 策略稳定。

在本仓范围内，接入点分两条：

- `DshA2ABackend`（`packages/dsh-plugin/src/a2a-executor.ts`，内嵌 `@1agents/acp-service`）在 host 的 `pathFence` 服务上写 `setPathBoundary({ boundary: 'strict', … })`、`grantRoot(...)`，并对真实 linked git worktree 只授予最小 `.git` 目录、保护主仓工作树根；对被黑名单拒绝的声明目录显式 `console.warn`，绝不静默无痕降级。
- `HeadlessDshBackend`（`packages/dsh-a2a/src/executor.js`，独立包）以 `dsh --add-dir` 子进程方式运行，**不经过** `tools/pre-execute`。PR-3 之前它把 `grantedDirectories` 原样交给 `--add-dir`，既没有高敏宿主路径黑名单，也不为 linked git worktree 授予 `.git`。PR-3 已对齐：在传递前复用与 PR #73 一致的高敏黑名单（`/`、`/Users`、`/root`、`/etc`、`/System`、`$HOME` 与 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.docker`、`~/.kube`、`~/.git-credentials`、`~/.dsh`、`~/.config/{1agents,gh,gcloud}`、`~/Library/Keychains`，以及 `~/.1agents` 整体作为 `~/.1agents/acp-profiles` / `~/.1agents/certs` 凭据叶子的祖先被拒；`~/.1agents/artifacts` 与 `~/.1agents/runtime` 子树保持可授权），并对真实 linked git worktree 自动追加最小 `.git` 目录（gitdir + `commonDir/{objects,refs,info}`，绝不授予主仓工作树根）。

对照 DSH 宿主源码与真实运行经验，仍有**两类能力边界必须由上游 SPI 补齐**，否则插件只能"在接缝允许的范围内尽力"，无法与 macOS Seatbelt 等价、也无法覆盖外部 ACP 子进程。以下 SPI-1、SPI-2 分别描述。

## 2. SPI-1 · DSH SandboxProvider 与插件集成边界

### 2.1 跨平台读隔离：Linux 读拒绝应可达 `full`

**现状**：macOS Seatbelt 可以用 `(deny file-read*)` 对 `protectedRoots` 做真实读拒绝；Linux 侧目前只能依靠 bwrap 的只读挂载与可写根集合，对"在可写/可读根集合之外仍能读到"的读路径无法给出与 Seatbelt 等价的拒绝，`ConfinedArgv.enforcement` 只能标注为 `partial`。换句话说，Linux 上"写不进"能保证，但"读不到"不能保证。

**需求**：DSH `SandboxProvider` 暴露足够的读隔离原语，让 Linux 后端（Landlock 的 `LANDLOCK_ACCESS_FS_READ_FILE` 白/黑名单，或 bwrap 的读白名单模式）能对 `protectedRoots` 实施**读拒绝**，使 Linux 侧从 `partial` 升级到与 macOS 等价的 `full`。建议以"读白名单 + 显式读拒绝集"为契约，而不是仅"写白名单 + 只读挂载"，因为后者无法表达"某棵子树整体禁止读取"。

**验收标准**：同一个 fence policy 在 macOS 与 Linux 上产生同一 `enforcement` 语义；`buildSeatbeltProfile` 与 `buildLinuxProfile` 对同一 `protectedRoots` 的读拒绝结果一致；在真实内核用例中（非受限宿主）`cat protectedRoots/任意文件` 被拒，而工作区内读正常。

### 2.2 结构化错误与服务替换人体工学

两个子问题：

1. **结构化错误码的零依赖可达性**：外部零依赖插件不应为了在 `tool/result` 上保留 `SANDBOX_UNAVAILABLE` 之类的结构化错误码而硬依赖 `@deepseek-ai/dsh-error`（这会破坏"运行时零外部依赖"的约束，并引入版本耦合）。当前插件只能抛带 `code` 字段的普通 `Error`，能否被宿主 `tool/result` 结构化透传取决于宿主实现细节，属于隐式契约。
   - **需求**：宿主提供稳定的错误码通道（例如 `tool/result` 允许插件以纯 JSON 的 `{ code, message, retryable }` 产出错误，宿主原样透传给模型/前端），插件无需 import 宿主错误包即可被识别为可恢复/不可用状态，而不是退化成普通字符串异常。
   - **验收标准**：一个未链接 DSH、只用 `node:*` 的插件抛出的 `{ code: 'SANDBOX_UNAVAILABLE' }` 在 `tool/result` 上、在 workbench 前端、在模型回放中三处均可见该 `code`。
2. **`sandbox` 服务的优先级/委托覆写机制**：当前插件要替换内置 `sandbox` 服务，必须先在 profile 里手动删除官方 `id: sandbox` 行，否则 Cordis 会因重复注册报错（PR #69 的 `SANDBOX_PROVIDER_CONFLICT` 即由此而来）。这对使用者极不友好，也让"装插件即生效"的体验无法成立。
   - **需求**：Cordis / DSH 提供"外部插件声明优先、内置服务自动让位或委托"的机制（如 `provide` 优先级、`service.override` 或显式 `delegate`），让插件通过注册声明即可接管 `sandbox`，不必要求使用者手改 profile 删除内置行。
   - **验收标准**：在**未修改 profile** 的默认安装上，注册 `@1agents/dsh-path-fence` 的 `SandboxProvider` 后不报冲突；可通过配置显式回退到内置 provider；替换后缺失的官方能力（如 Windows ACL runner、Linux Landlock 兜底）在文档中如实标注。

### 2.3 3A 审批结构体支持显式 `escalation?: boolean`

**现状**：3A 的提权语义只能塞进审批请求的 `reason` / `displayReason` 文本（`sandbox escalation` / `沙箱提权` / `danger-full-access` 等），宿主 `native-approvals.ts` 的 `NATIVE_BYPASS_PATTERNS` 与独立包 `approvals.js` 的 `ESCALATION_PATTERNS` 都靠**关键词匹配**来判定"仅限人工批准"。这是双重脆弱：文案一改即失效，且两处正则必须手工保持同步（PR-3 已让 SDK runtime → workbench 路径复用同一组关键词，但仍属文本匹配）。此外，一条本应人工的请求若文案被绕过或本地化遗漏，可能被非人工应答器自动通过。

**需求**：DSH 的审批请求结构体（`ApprovalRequestEvent` 及 `ctx.approval.request` 入参、workbench `process-requests` 的 `kind: 'permission'` 载荷）新增显式 `escalation?: boolean` 字段，语义为"只有人可批准，任何非人工应答者不得自动通过"。文本关键词匹配降级为向后兼容兜底，而非唯一判定。

**验收标准**：`request_directory_access` 对 `rw` 与白名单外 `ro` 置 `escalation: true`、对白名单内 `ro` 置 `false`；宿主与工作台据此路由到人工通道，不再依赖文案；任一非人工应答器对 `escalation: true` 的请求必须 fail-closed 返回 `unavailable`；缺失该字段的旧客户端仍走关键词兜底。

## 3. SPI-2 · 外部 ACP CLI 与子进程工作区围栏协商

`oneagents-acp-*` 预设（Claude Code / Codex / Gemini / Antigravity 等）以**外部 ACP 子进程**方式运行，其工具调用发生在子进程内部，**无法经过 DSH 的 `tools/pre-execute`**。因此 1A 工具围栏对这些预设天然失效：父流程能做的最多是"创建会话时指定 cwd/工作区"，无法拦截子进程后续对任意宿主路径的读写。这是一个现实且高频的缺口——很多团队正是用外部 ACP CLI 跑代码任务。

**需求**：提出一套基于 ACP 的**统一工作区围栏协商草案**，与 `HeadlessDshBackend` 的 `--add-dir` 授权模型对齐：

1. **能力声明**：ACP `initialize` / `session/new` 阶段，客户端声明 `workspace.fence` capability（支持的围栏级别：`strict` / `standard`；是否支持动态目录授权；是否支持只读根与读写根区分；是否支持 `escalation` 字段）。子进程不声明即视为"无子进程围栏"。
2. **初始围栏下发**：会话创建时下发 `workspaceRoot`（必填）与 `protectedRoots`（禁止访问，含凭据叶子黑名单与主仓工作树根）、`writableRoots`，语义与 DSH `setPathBoundary` 对齐；`sandbox escalation` 仅在显式 `escalation: true` 时允许提升。
3. **`--add-dir` 语义等价**：子进程 CLI 暴露与 `dsh --add-dir` 等价的追加可写根参数；客户端只能追加，不能替换或放宽初始围栏；追加请求同样经人工审批（3A）。
4. **动态授权回传**：子进程内工具越界时，通过 ACP 反向请求 `request_directory_access`（携带规范化路径、`access: ro|rw`、`escalation`），由客户端/工作台审批后回传授权结果，子进程据此更新自身围栏——即把 3A 从"父进程工具"下沉为"子进程可协商的协议能力"。
5. **血缘继承**：子进程派生的子智能体沿用父会话围栏，深度与失效策略与 DSH 侧一致。

**验收标准**：对任一支持的 `oneagents-acp-*` 预设，父流程能证明"子进程不会读到 `protectedRoots`、不会写到 `writableRoots` 之外、任何提权都经过人工"，且其授权路径与 `HeadlessDshBackend` 的黑名单/worktree 最小授权口径一致；不声明 capability 的旧 CLI 退化为现有行为，但工作台显式标注"围栏不可保证"。

## 4. 演进与向后兼容

在上游 SPI-1 / SPI-2 尚未合入之前，本仓的保障边界如下，三条路径各自明确：

- **`DshA2ABackend`（内嵌，PR #73）**：已具备 1A + 2A + 3A + 血缘继承的完整围栏；Linux 侧读隔离为 `partial`（受 SPI-1.1 限制），提权判定依赖文本关键词（受 SPI-1.3 限制）。
- **`HeadlessDshBackend`（独立包，PR-3）**：已具备高敏宿主路径黑名单与 linked git worktree 最小 `.git` 授权，作为"子进程 `--add-dir`"路径的第一道防线；它不经过 `tools/pre-execute`，因此 1A 的逐工具边界判定在 headless 子进程内部不可用，只能在授权面上收紧（黑名单 + 最小授权）。
- **外部 ACP `oneagents-acp-*`**：在 SPI-2 落地前，父流程只能约束 cwd 与初始工作区，**无法拦截子进程内部的越界读写**；该能力缺口需在上游以协议协商补齐，本仓不通过"文本诱导/事后审计"伪装成等价围栏。

向后兼容原则：

1. 新增 SPI 字段（`escalation?: boolean`、`workspace.fence` capability）一律**可选且向后兼容**；缺失时回退到现有文本关键词与 `--add-dir` 行为。
2. 服务替换机制（SPI-1.2）必须允许**默认回退到内置 provider**，插件缺席或崩溃时不改变宿主既有行为。
3. 任何把 Linux 读隔离升级到 `full` 的改动，需保持 `enforcement: 'full' | 'partial'` 语义稳定，避免下游把 `partial` 误当 `full`。
4. SPI-2 的围栏协商为**追加式**：不支持 capability 的旧 CLI 仍可按现有方式运行（退化为无子进程围栏），但工作台应显式标注"该预设未声明围栏 capability，围栏不可保证"。

### 4.1 威胁模型与不变量

围栏要防的是"被诱导的智能体/子进程读写不该碰的宿主路径"，而非对抗已取得 root 的本地攻击者。据此定义必须始终成立的不变量：

| 威胁 | 场景 | 当前缓解（本仓） | 上游补齐 |
| --- | --- | --- | --- |
| 凭据外泄（读） | `read('~/.ssh/id_rsa')`、`~/.1agents/acp-profiles/**`、`~/.1agents/certs` | 1A 黑名单 + `assertSafeExtraRoot`；headless 侧 `sanitizeGrantedDirectories` | Linux 读拒绝达 `full`（SPI-1.1） |
| 凭据外泄（写授权面） | 声明 `~/.1agents` 或 `/etc` 为 `--add-dir` | PR-3 黑名单在 `--add-dir` 前拦截并 `console.warn` | — |
| 路径穿越/符号链接绕过 | `link/../secret`、`/etc -> /private/etc`、伪造 `~` | 逐段 symlink 解析 + `realpathSync.native` | — |
| 主仓工作树污染 | linked worktree 中 worker 写主仓工作树 | 仅授权 gitdir + `commonDir/{objects,refs,info}`，主仓工作树根只读保护 | — |
| 越权提权 | `rw` / 白名单外 `ro` 目录申请被自动批准 | 文本关键词 → 人工通道 | 显式 `escalation` 字段（SPI-1.3） |
| 服务被静默替换 | 插件与内置 `sandbox` 冲突/覆盖 | `SANDBOX_PROVIDER_CONFLICT` fail-closed | 优先级/委托覆写（SPI-1.2） |
| 子进程越界 | `oneagents-acp-*` 内部读写任意路径 | 仅约束 cwd/初始工作区 | ACP 围栏协商（SPI-2） |

三条硬不变量（任何实现都不得违反）：

- **I1 · 黑名单优先于一切授权**：命中高敏路径的授权请求一律拒绝，且在授权面（`grantRoot` / `--add-dir`）显式留痕，绝不静默降级。
- **I2 · 只收紧不放宽**：延续/继承/合并围栏时只能追加或收紧，不得因省略 preflight 而缩小，也不得因合并而放宽已有人工审批的 `ro` 为 `rw`。
- **I3 · fail-closed**：无法证明安全（服务不可读、结构体异常、沙箱不可用、子进程未声明 capability 而调用方要求强围栏）时拒绝执行，而非退化为无围栏。

## 5. 备选方案与否决理由

- **纯插件侧继续加固（不引入 SPI）**：否决。插件已到接缝上限；Linux 读拒绝、服务替换、外部子进程围栏都无法在插件侧真正实现，继续堆文本匹配只会制造"看起来更安全"的假象。
- **用事后审计替代事前拦截**：否决。审计在越界读取/写入发生后才可见，无法阻止凭据外泄，不能作为围栏等价物。
- **要求所有外部 ACP CLI 改走 DSH 内置工具**：不可行。外部 CLI 的工具执行在其进程内，迁移成本与生态依赖都不现实；应改为协议协商（SPI-2）。
- **文本关键词匹配长期保留为唯一判定**：否决。文案本地化与重构都会使其失效；应升级为显式 `escalation` 字段，关键词仅作兜底。

## 6. 与已落地代码的映射（便于上游对照）

- 高敏黑名单真源：`packages/dsh-path-fence/src/roots.ts`（`assertSafeExtraRoot` / `homeSensitiveRules`）与 `packages/dsh-plugin/src/a2a-executor.ts`（`isGrantableExtraRoot`）——已对齐 `~/.1agents` 作为凭据叶子祖先被拒、`~/.1agents/{artifacts,runtime}` 子树可授权。
- worktree 最小授权真源：`packages/dsh-path-fence/src/roots.ts`（`detectWorktreeGitGrants`）与 `packages/dsh-a2a/src/executor.js`（`worktreeGitDirectories`，严格校验 `<commonDir>/worktrees/<单段名>` + `basename(commonDir) === '.git'` + `HEAD` 存在，伪造 `.git` 零授权）。
- 提权判定：`packages/dsh-plugin/src/native-approvals.ts`（`NATIVE_BYPASS_PATTERNS`）与 `packages/dsh-a2a/src/approvals.js`（`ESCALATION_PATTERNS`）——SPI-1.3 落地后可删除文本匹配，改用显式字段。
- 沙箱后端：`packages/dsh-path-fence/src/sandbox-provider.ts`（`buildSeatbeltProfile` / bwrap / Landlock，`enforcement` 收窄为 `'full' | 'partial'`）——SPI-1.1 落地后 Linux 读拒绝可达 `full`。

## 7. 非目标

- 不改动 DSH 既有审批/沙箱默认行为；
- 不引入新的外部运行时依赖；
- 不在本 RFC 内确定 ACP capability 的具体 JSON Schema 命名（留待 SPI-2 实现 PR 讨论）；
- 不覆盖 DSH 桌面端与本仓工作台 UI 的展示细节。

## 8. 落地路线（建议分阶段）

| 阶段 | 内容 | 依赖 | 风险 |
| --- | --- | --- | --- |
| P0（已完成，本仓） | 插件 1A/2A/3A/血缘；`DshA2ABackend` 接线；`HeadlessDshBackend` 黑名单 + worktree 最小授权 | 无 | 低 |
| P1（SPI-1.3） | 审批结构体新增 `escalation?: boolean`，关键词降级为兜底 | 上游审批契约 | 低（可选字段，向后兼容） |
| P2（SPI-1.2） | `sandbox` 服务优先级/委托覆写 | Cordis 服务注册机制 | 中（需保证可回退内置 provider） |
| P3（SPI-1.1） | Linux 读拒绝达 `full` | Landlock/bwrap 后端 | 中（需真实内核用例） |
| P4（SPI-2） | 外部 ACP CLI 围栏协商 | ACP capability 扩展 | 高（跨项目协议） |

每一阶段都必须满足 §4.1 的 I1/I2/I3 不变量，并附带跨平台一致性用例；未达标阶段保持上一阶段"明确标注的 `partial` / 不可保证"状态，不以文案掩盖差距。

## 9. 开放问题

1. `escalation` 字段放在审批请求顶层还是 `metadata` 子对象？顶层更直观，但需评估对现有 `.strict()` 校验的影响。
2. `workspace.fence` capability 与 ACP 现有 `session/new` 参数如何并存而不破坏旧客户端？
3. Linux 读拒绝用 Landlock 还是 bwrap 读白名单作为默认后端？两者的 `enforcement` 是否都能稳定标为 `full`？
4. 服务替换的优先级语义：插件高于内置是全局默认，还是需显式 `override: true` 声明？

本 RFC 不改变任何现有行为，仅作为向 DSH 上游提交的能力补齐提案与验收标准。
