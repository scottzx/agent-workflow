/**
 * The Layer B coordinator tool contract: 11 tools an external or in-process main agent (a "coach")
 * uses to run the whole A2A loop — dispatch, inspect, list, continue, cancel, review, answer
 * approvals, discover targets/atomic tasks, capture exemplars and read telemetry.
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
  items?: CoordinatorProperty;
  properties?: Record<string, CoordinatorProperty>;
  required?: readonly string[];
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

export const COORDINATOR_TOOLS: readonly CoordinatorToolSpec[] = [
  {
    name: 'task_dispatch',
    description: '派发一个新的 A2A 子任务（首次派单前自动幂等绑定当前会话到网关，落账 session_bindings）。省略 targetId 时若恰有 1 个启用的 agent_host 目标则自动选中，0 个或 >1 个则失败并提示先调 target_list。固定角色或固定 cwd 的目标不会收到 cwd/agentPreset。originSessionId 一律由当前会话注入。',
    parameters: {
      prompt: { type: 'string', description: '任务提示词（≤256KiB）。', minLength: 1, maxLength: 262144 },
      targetId: jobId('执行目标 ID；省略时自动解析唯一启用的 agent_host。'),
      title: { type: 'string', description: '任务标题；省略取 prompt 前 120 字符单行摘要。', maxLength: 512 },
      cwd: { type: 'string', description: '工作目录；固定角色/固定 cwd 目标不要传。', maxLength: 4096 },
      agentPreset: { type: 'string', description: 'ACP agent preset；固定角色目标不要传。', maxLength: 512 },
      sandboxMode: { type: 'string', enum: ['read-only'], description: '只读沙箱（沙箱只能收紧）。' },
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
    },
    required: ['prompt'],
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
  const convert = (property: CoordinatorProperty, isRequired?: boolean): Record<string, unknown> => {
    const { description, type, enum: values, items, properties, required } = property;
    const node: Record<string, unknown> = { type, description };
    if (values) node.enum = [...values];
    if (items) node.items = convert(items);
    if (type === 'object') {
      if (properties) {
        node.properties = Object.fromEntries(
          Object.entries(properties).map(([key, value]) => [key, convert(value, Boolean(required?.includes(key)))]),
        );
        node.additionalProperties = false;
      } else {
        node.additionalProperties = true;
      }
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
  return { ok: true, value };
}

function validateProperty(property: CoordinatorProperty, raw: unknown, path: string): { value: unknown } | { error: string } {
  const fail = (message: string) => ({ error: `${path}: ${message}` });
  if (property.type === 'object') {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('must be an object');
    const record = raw as Record<string, unknown>;
    const allowed = property.properties ?? {};
    const extra = Object.keys(record).filter(key => !(key in allowed));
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
    return { value: raw };
  }
  if (typeof raw !== 'boolean') return fail('must be a boolean');
  return { value: raw };
}
