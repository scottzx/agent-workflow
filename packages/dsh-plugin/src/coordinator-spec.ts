/**
 * The Layer B coordinator tool contract: 13 tools an external or in-process main agent (a "coach")
 * uses to run the whole A2A loop — plan the session's Async Todos (`todo_list`/`todo_update`), dispatch
 * (with or without an inline Todo plan), inspect, list, continue, cancel, review, answer approvals,
 * discover targets/atomic tasks, capture exemplars and read telemetry.
 *
 * This file is the single source of truth for the names, the descriptions and the STRICT argument
 * shapes. It is shared by all three surfaces:
 *
 *   - DSH native tools (`index.ts` -> `ctx.tools.register`),
 *   - the in-process streamable HTTP MCP endpoint (`review.ts` -> `/1agents-acp/mcp`),
 *   - the lightweight stdio MCP process (`review-mcp.ts`).
 *
 * Security: every tool refuses a caller-supplied `originSessionId` (it is bound to the authenticated
 * session, never asserted by the caller) and every argument object is `additionalProperties: false`.
 */

export const COORDINATOR_TOOL_NAMES = [
  'task_dispatch', 'task_get', 'task_list', 'task_continue', 'task_cancel', 'task_review',
  'approval_list', 'approval_answer', 'target_list', 'exemplar_capture', 'telemetry_read',
  // Async Todo v1 (PR-C): the plan is a first-class part of the loop, not a side channel.
  'todo_list', 'todo_update',
] as const;

export type CoordinatorToolName = typeof COORDINATOR_TOOL_NAMES[number];

/** A JSON-Schema-shaped property; the same object feeds the MCP schema and the DSH tool parameters. */
export interface CoordinatorProperty {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  enum?: readonly string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  maxItems?: number;
  /** Array lower bound; a JSON-Schema bound for MCP + `validateCoordinatorArguments()`, never a DSH key. */
  minItems?: number;
  items?: CoordinatorProperty;
  properties?: Record<string, CoordinatorProperty>;
  required?: readonly string[];
  /**
   * Explicit openness of an object node. `false` (the default for an object with `properties`) rejects an
   * unknown key at both layers; `true` would keep a node open. It is the ONE object annotation DSH
   * accepts, so every object in this file states it instead of relying on a default.
   */
  additionalProperties?: boolean;
}

export interface CoordinatorToolSpec {
  name: CoordinatorToolName;
  description: string;
  parameters: Record<string, CoordinatorProperty>;
  required: readonly string[];
}

const jobId = (description: string): CoordinatorProperty => ({ type: 'string', description, minLength: 1, maxLength: 512 });
const stringArray = (description: string): CoordinatorProperty => ({
  type: 'array', description, maxItems: 64,
  items: { type: 'string', description: '绝对或仓库内路径。', minLength: 1, maxLength: 4096 },
});

// -------------------------------------------------------------------------------------------------
// Async Todo source properties (PR-C, §6.2). These are `CoordinatorProperty` SOURCE definitions, never
// ready-to-pass DSH parameters: they keep every JSON-Schema bound for the MCP schema and the runtime
// validator, and `coordinatorDshParameters()` strips the bounds while emitting the five DSL rules.
// Every object node states `additionalProperties: false` explicitly, and every field carries a
// description, because an untitled closed object is indistinguishable from an unfinished one to a model.
// -------------------------------------------------------------------------------------------------
const todoStr = (description: string, maxLength: number): CoordinatorProperty => ({ type: 'string', description, maxLength });
const todoBool = (description: string): CoordinatorProperty => ({ type: 'boolean', description });
const todoIds = (description: string): CoordinatorProperty => ({
  type: 'array', description, maxItems: 100, items: todoStr('一个 Todo ID。', 512),
});

export const todoGatesProperty: CoordinatorProperty = {
  type: 'object', description: '与 StepGatesConfig 同构的原生门禁；humanGate 省略时按 advancePolicy 推导。',
  properties: {
    script: { type: 'object', description: '确定性脚本门禁。', additionalProperties: false, properties: {
      checks: { type: 'array', description: '检查项 ID。', maxItems: 100, items: todoStr('检查项。', 512) },
      maxBounces: { type: 'integer', description: '脚本退回上限。', minimum: 0, maximum: 100 },
    } },
    checklist: { type: 'object', description: '独立 checker 复审门禁。', additionalProperties: false, properties: {
      checklistRefs: { type: 'array', description: '清单引用。', maxItems: 100, items: todoStr('清单引用。', 4096) },
      maxRevisions: { type: 'integer', description: '清单退回上限。', minimum: 0, maximum: 100 },
    } },
    rubric: { type: 'object', description: '评分门禁。', additionalProperties: false, properties: {
      dimensions: { type: 'array', description: '评分维度。', maxItems: 64, items: todoStr('维度名。', 128) },
      enforcement: { type: 'string', description: 'observe 或 block。', enum: ['observe', 'block'] },
      maxBounces: { type: 'integer', description: 'block 模式退回上限。', minimum: 0, maximum: 100 },
      threshold: { type: 'number', description: '0..1 阈值。', minimum: 0, maximum: 1 },
    } },
    humanGate: todoBool('是否要求工作台 person 放行；显式 false 与 person 出口互斥。'),
  },
  additionalProperties: false,
};

export const todoAcceptanceProperty: CoordinatorProperty = {
  type: 'object', description: '本 Todo 的完成定义；逐项结论只写板内 reviews。', additionalProperties: false,
  properties: {
    criteria: { type: 'array', description: '可核验完成标准。', minItems: 1, maxItems: 50, items: todoStr('一条标准。', 2000) },
    requiredArtifacts: { type: 'array', description: '必需产物相对路径。', maxItems: 50, items: todoStr('相对路径。', 1024) },
    allowHumanOverride: todoBool('默认 false 拒绝未通过的 script/checklist takeover；显式 true 仅允许工作台/relay 的 person 凭非空冻结产物、版本绑定与跳过审计接管，coach 或 /invoke 一律 403。'),
  },
  required: ['criteria'],
};

export const todoWakePolicyProperty: CoordinatorProperty = {
  type: 'object', description: '通知聚合与静默轻推策略。', additionalProperties: false,
  properties: {
    scope: { type: 'string', description: 'on_each/on_wave_all/on_failure_only。', enum: ['on_each', 'on_wave_all', 'on_failure_only'] },
    notifyOnTerminal: todoBool('终态是否附带 Snapshot。'),
    nudgeWhenIdle: todoBool('是否允许 Watchdog 轻推。'),
    quietGraceMs: { type: 'integer', description: '静默宽限毫秒。', minimum: 30000, maximum: 86400000 },
    maxNudges: { type: 'integer', description: '本 epoch 轻推上限。', minimum: 0, maximum: 10 },
  },
};

export const todoItemProperty: CoordinatorProperty = {
  type: 'object', description: '一项动态 Todo；delete=true 时 goal 可不填。', additionalProperties: false,
  properties: {
    todoId: todoStr('稳定 Todo ID。', 512), title: todoStr('标题。', 200), goal: todoStr('目标。', 4000),
    caseId: todoStr('可选 Case 分组。', 512), dependsOn: todoIds('会话层依赖。'),
    waveId: todoStr('可选波次 ID。', 512), replacesTodoId: todoStr('被替代 Todo；落盘保留历史。', 512),
    advancePolicy: { type: 'string', description: '仅横向派单与整单终验；不控制纵向释放。', enum: ['coordinator', 'auto_advance', 'person'] },
    submitMode: { type: 'string', description: '原生交卷模式。', enum: ['turn_end', 'ticket_submit'] },
    gates: todoGatesProperty, acceptance: todoAcceptanceProperty, wakePolicy: todoWakePolicyProperty,
    atomicTaskId: todoStr('Stage-1 原子任务包 ID。', 128),
    order: { type: 'integer', description: '排序值。', minimum: 0, maximum: 1000000 },
    delete: todoBool('软删除；不得删除活动 Job 绑定的 Todo。'),
  },
};

export const TODO_LIST_TOOL: CoordinatorToolSpec = {
  name: 'todo_list',
  description: '列出当前主会话的异步 Todo、原生 Job/Step 状态与验收状态；不派单、不唤醒。',
  parameters: {
    lifecycle: { type: 'string', description: '生命周期过滤。', enum: ['active', 'parked_waiting', 'blocked_human', 'terminal'] },
    caseId: todoStr('Case 分组过滤。', 512),
    limit: { type: 'integer', description: '1..100。', minimum: 1, maximum: 100 },
    offset: { type: 'integer', description: '非负偏移。', minimum: 0 },
  },
  required: [],
};

export const TODO_UPDATE_TOOL: CoordinatorToolSpec = {
  name: 'todo_update',
  description: '在当前会话创建、修改或删除未解锁 Todo；expectedBoardRevision 冲突返回 409。',
  parameters: {
    items: { type: 'array', description: '最多 50 项；delete=true 不要求 goal。', maxItems: 50, items: todoItemProperty },
    expectedBoardRevision: { type: 'integer', description: '乐观锁版本。', minimum: 0 },
    clientRequestId: todoStr('幂等键。', 512),
  },
  required: ['items'],
};

export const COORDINATOR_TOOLS: readonly CoordinatorToolSpec[] = [
  {
    name: 'task_dispatch',
    description: '派发一个新的 A2A 子任务（首次派单前自动幂等绑定当前会话到网关，落账 session_bindings）。省略 targetId 时若恰有 1 个启用的 agent_host 目标则自动选中，0 个或 >1 个则失败并提示先调 target_list。固定角色或固定 cwd 的目标不会收到 cwd/agentPreset。originSessionId 一律由当前会话注入。',
    parameters: {
      prompt: { type: 'string', description: '任务提示词（≤256KiB）。传统派单必填；todo/todos 模式可选，此时作为批次补充上下文（≤4000 字符）随计划一起下发给执行者。', minLength: 1, maxLength: 262144 },
      targetId: jobId('执行目标 ID；省略时自动解析唯一启用的 agent_host。'),
      title: { type: 'string', description: '任务标题；省略取 prompt 前 120 字符单行摘要。', maxLength: 512 },
      cwd: { type: 'string', description: '工作目录；固定角色/固定 cwd 目标不要传。', maxLength: 4096 },
      agentPreset: { type: 'string', description: 'ACP agent preset；固定角色目标不要传。', maxLength: 512 },
      sandboxMode: { type: 'string', enum: ['read-only'], description: '只读沙箱（沙箱只能收紧）。' },
      isolation: { type: 'string', enum: ['worktree'], description: '声明式隔离写：网关创建临时 git worktree，宿主仅向该树开放 rw。' },
      isolationMerge: { type: 'string', enum: ['ff-only'], description: '仅显式指定时允许验收后快进合并；默认返回 worktree + diff 由人/PM 显式 merge。' },
      atomicTaskId: { type: 'string', description: 'Stage-1 原子任务包 ID（<cwd>/.1agents/tasks/<id>/task.json）。', maxLength: 512 },
      readOnlyPaths: stringArray('额外只读宿主路径。'),
      deliveryMode: { type: 'string', enum: ['none', 'artifacts', 'workspace_files', 'workspace_git'], description: '交付方式。' },
      routingRoleId: { type: 'string', description: '路由角色 ID（读取 routing.json 选路，不加载提示词）。', maxLength: 512 },
      routingSlot: { type: 'string', enum: ['worker', 'reviewer'], description: '路由槽位。' },
      peerJobId: jobId('同族约束校验用的对端任务 ID。'),
      replacesJobId: jobId('被本任务替换的任务 ID；自动拼 replacesJobRef。'),
      parentJobId: jobId('父任务 ID；自动拼 parentJobRef。'),
      purpose: { type: 'string', description: '任务用途。', maxLength: 512 },
      clientRequestId: { type: 'string', description: '幂等键；省略自动生成。', maxLength: 512 },
      // Async Todo v1 (§6.2): ONE inline todo or an ordered 2..50-item vertical queue. They are mutually
      // exclusive WITH EACH OTHER and with `prompt`'s traditional role; `prompt` leaves the top-level
      // `required` list because a Todo dispatch carries its own `goal` per item. The CONDITIONAL rule
      // (`prompt` mandatory without todo/todos, every item's `goal` mandatory with them) is enforced by
      // `validateCoordinatorArguments()` — the DSH parameter tree must stay free of `required: string[]`.
      todo: { ...todoItemProperty, description: '一项内联 Todo（横向单步派单）；与 todos 互斥，需显式 todoId。' },
      todos: { type: 'array', description: '同一子智能体的有序渐进式待办，2..50 项。', minItems: 2, maxItems: 50, items: todoItemProperty },
    },
    required: [],
  },
  {
    name: 'task_get',
    description: '查询单个 A2A 任务的紧凑状态（默认不返回大 prompt）：执行状态、当前轮次、traceId、结果摘要与产物、原子任务回执与门禁、待处理请求计数与最新验收。includeAttempts 才带轮次历史，includePrompt 才带首轮提示词。',
    parameters: {
      jobId: jobId('任务 ID。'),
      includeAttempts: { type: 'boolean', description: '是否返回执行轮次历史（默认 false）。' },
      includePrompt: { type: 'boolean', description: '是否返回首轮提示词（默认 false，避免大字段）。' },
    },
    required: ['jobId'],
  },
  {
    name: 'task_list',
    description: '按来源会话分页列出本会话发起的 A2A 任务，可按 executionStatus/targetId 过滤。返回 total/offset/limit 与紧凑任务行。',
    parameters: {
      executionStatus: { type: 'string', description: '执行状态过滤。', maxLength: 64 },
      targetId: { type: 'string', description: '目标过滤。', maxLength: 512 },
      limit: { type: 'integer', description: '每页条数，1..100，默认 20。', minimum: 1, maximum: 100 },
      offset: { type: 'integer', description: '分页偏移，≥0，默认 0。', minimum: 0 },
    },
    required: [],
  },
  {
    name: 'task_continue',
    description: '对已有 A2A 任务新建一个执行轮次继续或返工。prompt 必填；自动补齐幂等 clientRequestId 并以 coach 身份落账。',
    parameters: {
      jobId: jobId('任务 ID。'),
      prompt: { type: 'string', description: '本轮提示词。', minLength: 1, maxLength: 262144 },
      deliveryMode: { type: 'string', enum: ['none', 'artifacts', 'workspace_files', 'workspace_git'], description: '交付方式。' },
      clientRequestId: { type: 'string', description: '幂等键；省略自动生成。', maxLength: 512 },
    },
    required: ['jobId', 'prompt'],
  },
  {
    name: 'task_cancel',
    description: '取消并持久关闭指定 A2A 任务；cascade=true 时级联取消子任务。',
    parameters: {
      jobId: jobId('任务 ID。'),
      cascade: { type: 'boolean', description: '是否级联取消子任务。' },
    },
    required: ['jobId'],
  },
  {
    name: 'task_review',
    description: '为已完成结果记录版本绑定的业务验收结论。缺省 attemptId/resultRevision/resultDigest 时自动从当前轮次补齐；decidedBy 自动锁定 coach/coordinator。网关只接受 accepted/changes_requested，rejected 以 changes_requested 落账并保留请求值。',
    parameters: {
      jobId: jobId('任务 ID。'),
      reviewStatus: { type: 'string', enum: ['accepted', 'changes_requested', 'rejected'], description: '验收结论。' },
      note: { type: 'string', description: '验收说明。', maxLength: 4000 },
      attemptId: { type: 'string', description: '轮次 ID；省略自动补齐。', maxLength: 512 },
      resultRevision: { type: 'string', description: '结果版本；省略自动补齐。', maxLength: 512 },
      resultDigest: { type: 'string', description: '64 位 SHA256 结果摘要；省略自动补齐。', maxLength: 64 },
      // Async Todo v1: a vertical queue job is reviewed PER ITEM. Omitted on a job with exactly one bound
      // todo, the binding is filled in; a multi-item queue without it is refused instead of guessed.
      todoId: { type: 'string', description: '队列任务的逐项验收目标；唯一绑定时自动补齐，多绑定时必填。', maxLength: 512 },
    },
    required: ['jobId', 'reviewStatus', 'note'],
  },
  {
    name: 'approval_list',
    description: '列出待审批/待答的 A2A 过程请求。传 jobId 返回该任务整棵委派子树的请求；省略则汇总本会话全会话的待审批项。',
    parameters: {
      jobId: jobId('可选：只看该任务的整棵委派子树。'),
    },
    required: [],
  },
  {
    name: 'approval_answer',
    description: '审批或答复 A2A 子任务的过程请求（permission/plan/question）。decidedBy 自动锁定 coach/coordinator，clientRequestId 自动生成；question 与提权 403 forbidden 由网关服务端硬守卫。',
    parameters: {
      jobId: jobId('任务 ID。'),
      requestId: jobId('过程请求 ID。'),
      outcome: { type: 'string', enum: ['approved', 'rejected'], description: '批准或拒绝。' },
      note: { type: 'string', description: '决策理由。', maxLength: 2000 },
      stopTask: { type: 'boolean', description: '拒绝并立即终止整个子任务。' },
    },
    required: ['jobId', 'requestId', 'outcome'],
  },
  {
    name: 'target_list',
    description: '组合执行目标清单与只读原子任务包扫描（<cwd>/.1agents/tasks/*）：返回可用目标与合法任务包摘要，坏包跳过并记录 invalidTasks。',
    parameters: {
      cwd: { type: 'string', description: '扫描目录；省略取当前会话 cwd。', maxLength: 4096 },
      includeDisabled: { type: 'boolean', description: '是否包含已停用目标。' },
    },
    required: [],
  },
  {
    name: 'exemplar_capture',
    description: '收藏一条样板用于双源蒸馏。originSessionId 自动锁定当前会话；source.kind=dsh_session 且省略 sessionId/host 时默认填当前会话与默认宿主。',
    parameters: {
      source: {
        type: 'object', description: '样板来源。',
        properties: {
          kind: { type: 'string', description: '来源类型。', enum: ['job', 'dsh_session'] },
          jobId: jobId('任务来源时的任务 ID。'),
          sessionId: { type: 'string', description: 'DSH 会话 ID。', maxLength: 128 },
          host: { type: 'string', description: '会话所在宿主。', maxLength: 128 },
          cwd: { type: 'string', description: '会话工作目录。', maxLength: 4096 },
        },
        required: ['kind'],
      },
      annotation: {
        type: 'object', description: '为什么值得蒸馏。',
        properties: {
          whyWorthDistilling: { type: 'string', description: '蒸馏价值说明。', minLength: 1, maxLength: 4000 },
          humanRedlines: { type: 'array', description: '人工红线。', maxItems: 32, items: { type: 'string', description: '红线。', maxLength: 1000 } },
        },
        required: ['whyWorthDistilling'],
      },
      artifactPaths: stringArray('样板产物路径。'),
      businessLine: { type: 'string', description: '业务线标识。', maxLength: 128 },
      targetRoleId: { type: 'string', description: '目标角色 ID。', maxLength: 128 },
      exemplarId: { type: 'string', description: '样板 ID；省略自动生成。', maxLength: 128 },
      requireTrajectory: { type: 'boolean', description: '是否要求轨迹。' },
      trajectoryView: { type: 'string', enum: ['brief', 'full'], description: '轨迹视图。' },
    },
    required: ['source', 'annotation'],
  },
  {
    name: 'telemetry_read',
    description: '只读读取 :36814 的 /workbench/telemetry/*：trace（拓扑）/timeline（轮次时间线）/handoff（交接单）/distill（蒸馏证据）。sessionId 省略取当前会话；format=markdown 仅 handoff/distill 支持。',
    parameters: {
      view: { type: 'string', enum: ['trace', 'timeline', 'handoff', 'distill'], description: '视图。' },
      traceId: { type: 'string', description: 'trace 视图的 traceId；省略则列出近期 trace。', maxLength: 512 },
      sessionId: { type: 'string', description: '会话 ID；省略取当前会话。', maxLength: 128 },
      format: { type: 'string', enum: ['json', 'markdown'], description: '输出格式。' },
      limit: { type: 'integer', description: '列表条数上限。', minimum: 1, maximum: 200 },
      recentTurns: { type: 'integer', description: 'handoff 近轮次数。', minimum: 1, maximum: 10 },
      recentJobs: { type: 'integer', description: 'handoff 近期任务数。', minimum: 0, maximum: 20 },
      includeTrajectory: { type: 'boolean', description: 'distill 是否带轨迹。' },
      trajectoryView: { type: 'string', enum: ['brief', 'full'], description: 'distill 轨迹视图。' },
    },
    required: ['view'],
  },
  TODO_LIST_TOOL,
  TODO_UPDATE_TOOL,
];

/** One MCP `tools/list` entry per tool; nested object schemas are preserved verbatim. */
export function coordinatorMcpTools(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  return COORDINATOR_TOOLS.map(spec => ({
    name: spec.name,
    description: spec.description,
    inputSchema: { type: 'object', properties: spec.parameters, required: [...spec.required], additionalProperties: false },
  }));
}

/**
 * DSH's native `@deepseek-ai/dsh-tools` parameter DSL:
 * - No JSON Schema bounds (`minLength`/`maxLength`/`minimum`/`maximum`/`maxItems`) — `@deepseek-ai/dsh-tools`'s
 *   `assertAuthorKeys` rejects them at `defineTool()` time; runtime `validateCoordinatorArguments` enforces all bounds.
 * - `required: true` is emitted ONLY on required property-map entries (optional properties and `array.items` MUST omit
 *   `required`; `@deepseek-ai/dsh-tools` throws `required must be true when present` for `required: false`).
 * - Every `type: 'object'` node declares explicit `additionalProperties: boolean` (`false` when `properties` is declared,
 *   `true` for open key-value objects without `properties`), and omits JSON Schema `required: string[]`.
 */
export function coordinatorDshParameters(spec: CoordinatorToolSpec): Record<string, unknown> {
  // The DSL's five rules, applied structurally instead of by hand (a hand-maintained tree drifts):
  //   1. only whitelisted keys; `enum` is copied for SCALAR types only — an array/object `enum` would be
  //      an unsupported key on a node that must express its shape through `items`/`properties`;
  //   2. no JSON-Schema bounds (`minLength`/`maxLength`/`minimum`/`maximum`/`minItems`/`maxItems`) — they
  //      stay in the MCP schema and in `validateCoordinatorArguments()`;
  //   3. `required` is only ever `true`, and only on a REQUIRED property-map entry (optional fields and
  //      `array.items` omit it entirely — `required: false` is rejected by the host);
  //   4. every `type: 'object'` states `additionalProperties` explicitly;
  //   5. no `required: string[]` array is emitted at any depth.
  const scalar = new Set<CoordinatorProperty['type']>(['string', 'number', 'integer', 'boolean']);
  const convert = (property: CoordinatorProperty, isRequired?: boolean): Record<string, unknown> => {
    const { description, type, enum: values, items, properties, required } = property;
    const node: Record<string, unknown> = { type, description };
    if (values && scalar.has(type)) node.enum = [...values];
    if (items) node.items = convert(items);
    if (type === 'object') {
      if (properties) {
        node.properties = Object.fromEntries(
          Object.entries(properties).map(([key, value]) => [key, convert(value, Boolean(required?.includes(key)))]),
        );
      }
      // An explicitly open node stays open; an object with properties is closed by default.
      node.additionalProperties = typeof property.additionalProperties === 'boolean'
        ? property.additionalProperties
        : !properties;
    }
    if (isRequired === true) node.required = true;
    return node;
  };
  return Object.fromEntries(Object.entries(spec.parameters).map(([key, value]) => [key, convert(value, spec.required.includes(key))]));
}

export type CoordinatorValidation = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

/** Strict, schema-driven validation. Unknown keys (including `originSessionId`) are a hard error. */
export function validateCoordinatorArguments(name: string, args: unknown): CoordinatorValidation {
  const spec = COORDINATOR_TOOLS.find(item => item.name === name);
  if (!spec) return { ok: false, error: `Unknown coordinator tool: ${name}` };
  const record = args === undefined ? {} : args;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return { ok: false, error: 'arguments must be an object' };
  const input = record as Record<string, unknown>;
  if ('originSessionId' in input) {
    return { ok: false, error: 'originSessionId is not accepted; it is bound to the authenticated session' };
  }
  const unknown = Object.keys(input).filter(key => !(key in spec.parameters));
  if (unknown.length) return { ok: false, error: `unexpected argument: ${unknown.join(', ')}` };
  const value: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(spec.parameters)) {
    const raw = input[key];
    if (raw === undefined || raw === null) {
      if (spec.required.includes(key)) return { ok: false, error: `${key} is required` };
      continue;
    }
    const normalized = validateProperty(property, raw, key);
    if ('error' in normalized) return { ok: false, error: normalized.error };
    value[key] = normalized.value;
  }
  return contextualValidation(name as CoordinatorToolName, value) ?? { ok: true, value };
}

/**
 * The CONDITIONAL rules a flat JSON schema cannot express (§6.2). They run after the shape validation,
 * so a caller gets ONE deterministic message instead of a guess:
 *
 *   - `task_dispatch`: `todo` and `todos` are mutually exclusive; without either, `prompt` is mandatory
 *     (the traditional dispatch is unchanged); with either, every item must carry its own `goal` and a
 *     batch-level `prompt` is OPTIONAL extra context (§6.2) that is forwarded to the gateway, never dropped;
 *   - `todo_update`: every non-delete item needs a `goal`; a `delete:true` item accepts ONLY
 *     `{todoId, delete}` (the `TodoUpdateItemInput` delete shape), so a delete can never smuggle a goal.
 */
function contextualValidation(name: CoordinatorToolName, value: Record<string, unknown>): CoordinatorValidation | undefined {
  if (name === 'task_dispatch') {
    if (value.isolationMerge !== undefined && value.isolation === undefined) return { ok: false, error: 'isolationMerge requires isolation="worktree"' };
    const todo = value.todo as Record<string, unknown> | undefined;
    const todos = value.todos as Record<string, unknown>[] | undefined;
    if (todo !== undefined && todos !== undefined) return { ok: false, error: 'pass either todo or todos, not both' };
    if (todo === undefined && todos === undefined) {
      if (value.prompt === undefined) return { ok: false, error: 'prompt is required' };
      return undefined;
    }
    // §6.2: with a Todo plan `prompt` is OPTIONAL — it is a batch-level supplement, not the instruction
    // (each item's `goal` is). It must therefore never be refused here.
    if (todo !== undefined && todo.goal === undefined) return { ok: false, error: 'todo.goal is required' };
    if (todos !== undefined) {
      const missing = todos.map((item, index) => (item.goal === undefined ? index : -1)).filter(index => index >= 0);
      if (missing.length) return { ok: false, error: `todos[${missing.join(',')}].goal is required` };
    }
    return undefined;
  }
  if (name === 'todo_update') {
    const items = value.items as Record<string, unknown>[];
    for (const [index, item] of items.entries()) {
      if (item.delete === true) {
        const extra = Object.keys(item).filter(key => key !== 'todoId' && key !== 'delete');
        if (item.todoId === undefined) return { ok: false, error: `items[${index}].todoId is required for delete` };
        if (extra.length) return { ok: false, error: `items[${index}]: a delete item accepts only todoId and delete (got ${extra.join(', ')})` };
        continue;
      }
      if (item.goal === undefined) return { ok: false, error: `items[${index}].goal is required` };
    }
    return undefined;
  }
  return undefined;
}

function validateProperty(property: CoordinatorProperty, raw: unknown, path: string): { value: unknown } | { error: string } {
  const fail = (message: string) => ({ error: `${path}: ${message}` });
  if (property.type === 'object') {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('must be an object');
    const record = raw as Record<string, unknown>;
    const allowed = property.properties ?? {};
    // An object WITH properties is closed unless the source explicitly opened it; a property-less object
    // is open by default (it forwards a key-value map, e.g. `source`/`annotation` are described here only
    // structurally and are checked by the gateway schema).
    const open = property.additionalProperties ?? !property.properties;
    const extra = open ? [] : Object.keys(record).filter(key => !(key in allowed));
    if (extra.length) return fail(`unexpected argument: ${extra.join(', ')}`);
    const value: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(allowed)) {
      const item = record[key];
      if (item === undefined || item === null) {
        if (property.required?.includes(key)) return fail(`${key} is required`);
        continue;
      }
      const normalized = validateProperty(child, item, `${path}.${key}`);
      if ('error' in normalized) return normalized;
      value[key] = normalized.value;
    }
    return { value };
  }
  if (property.type === 'array') {
    if (!Array.isArray(raw)) return fail('must be an array');
    if (property.minItems !== undefined && raw.length < property.minItems) return fail(`must have at least ${property.minItems} items`);
    if (property.maxItems !== undefined && raw.length > property.maxItems) return fail(`must have at most ${property.maxItems} items`);
    const value: unknown[] = [];
    for (let index = 0; index < raw.length; index += 1) {
      const normalized = validateProperty(property.items!, raw[index], `${path}[${index}]`);
      if ('error' in normalized) return normalized;
      value.push(normalized.value);
    }
    return { value };
  }
  if (property.type === 'string') {
    if (typeof raw !== 'string') return fail('must be a string');
    if (property.minLength !== undefined && raw.length < property.minLength) return fail(`must be at least ${property.minLength} characters`);
    if (property.maxLength !== undefined && raw.length > property.maxLength) return fail(`must be at most ${property.maxLength} characters`);
    if (property.enum && !property.enum.includes(raw)) return fail(`must be one of ${property.enum.join(', ')}`);
    return { value: raw };
  }
  if (property.type === 'integer') {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) return fail('must be an integer');
    if (property.minimum !== undefined && raw < property.minimum) return fail(`must be >= ${property.minimum}`);
    if (property.maximum !== undefined && raw > property.maximum) return fail(`must be <= ${property.maximum}`);
    return { value: raw };
  }
  if (property.type === 'number') {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return fail('must be a number');
    // A `number` bound is as binding as an `integer` one: `rubric.threshold` (0..1) must reject 1.5 and
    // -0.1 here, because the DSH parameter tree deliberately carries no JSON-Schema bounds.
    if (property.minimum !== undefined && raw < property.minimum) return fail(`must be >= ${property.minimum}`);
    if (property.maximum !== undefined && raw > property.maximum) return fail(`must be <= ${property.maximum}`);
    return { value: raw };
  }
  if (typeof raw !== 'boolean') return fail('must be a boolean');
  return { value: raw };
}
