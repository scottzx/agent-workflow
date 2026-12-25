/**
 * Executor ticket tool contract (P0 `ticket_*` four-piece set). Single source of truth for DSH
 * native (`ticket-tools.ts`), HTTP MCP (`review.ts`), and stdio MCP (`review-mcp.ts`).
 *
 * Scope is bound by `currentA2AExecution(sessionId)`; callers must not pass job/session/attempt ids.
 */

/** Keys workers must never pass on any ticket tool (gateway RPC may accept additional fields such as `questions`). */
export const TICKET_FORBIDDEN_ARGUMENT_KEYS = [
  'jobId',
  'sessionId',
  'attemptId',
  'stepId',
  'reviewerSessionId',
  'source',
  'userGuidance',
  'seal',
  'questions',
] as const;

export interface TicketProperty {
  type: 'string' | 'boolean';
  description: string;
  enum?: readonly string[];
}

export type TicketToolName = 'ticket_show' | 'ticket_mark' | 'ticket_self_check' | 'ticket_submit';

export interface TicketToolSpec {
  name: TicketToolName;
  description: string;
  parameters: Record<string, TicketProperty>;
  required: readonly string[];
}

export const TICKET_TOOL_SPECS: readonly TicketToolSpec[] = [
  {
    name: 'ticket_show',
    description:
      '查看本会话 A2A 任务的预置自检清单和待处理意见：自检项的 pending/pass/na，以及意见的编号、轻重、位置、问题、建议、证据和重开说明。',
    parameters: {},
    required: [],
  },
  {
    name: 'ticket_mark',
    description:
      '把任务单上一条 open 或 reopened 的意见标为 done（已改）或 disputed（不同意），并写说明。只在被打回修改时可用。',
    parameters: {
      id: { type: 'string', description: '意见编号，如 P1-P2、Q1-3。' },
      state: { type: 'string', enum: ['done', 'disputed'], description: 'done：已改；disputed：不同意。' },
      note: { type: 'string', description: '怎么改的（改了哪一页、改成了什么），或者不同意的理由和依据的文件。' },
    },
    required: ['id', 'state', 'note'],
  },
  {
    name: 'ticket_self_check',
    description:
      '把教练预置自检清单上的一项标为 pass（已核验通过）或 na（本任务不适用），并写核验依据。全部必填自检项完成后才允许调用 ticket_submit 交稿。',
    parameters: {
      id: { type: 'string', description: '自检项编号，如 A1、S1、P5。' },
      status: { type: 'string', enum: ['pass', 'na'], description: 'pass：已核验通过；na：本任务不适用。' },
      note: { type: 'string', description: '自检依据（核验了哪些文件、运行了什么检查、或不适用的原因）。' },
    },
    required: ['id', 'status', 'note'],
  },
  {
    name: 'ticket_submit',
    description:
      '必填自检已打卡、任务单上的意见全部处理完后提交，交给宿主检查；还有未打卡的必填自检或待处理意见时会被拒绝。'
      + '再次提交时可选 clientRequestId（幂等键）、guidanceMessageId（会话内弱提示，不作强证据）、forceResubmit（强制新建提交版本）。',
    parameters: {
      summary: { type: 'string', description: '可选交付摘要（≤4000 字符）；提交后将作为完成通知最高优先级摘要。' },
      clientRequestId: { type: 'string', description: '可选幂等键；同键重复提交由网关返回原 submission。' },
      guidanceMessageId: { type: 'string', description: '可选会话消息提示 id，仅弱提示，不作强证据。' },
      forceResubmit: { type: 'boolean', description: '为 true 时即使内容 digest 与上一版相同也强制新建 revision（仅 worker 会话）。' },
    },
    required: [],
  },
];

/** @deprecated Use `TICKET_TOOL_SPECS`; kept for importers that expect `parameters` only. */
export const TICKET_TOOLS = TICKET_TOOL_SPECS.map(spec => ({
  name: spec.name,
  description: spec.description,
  parameters: spec.parameters,
}));

export type TicketTool = TicketToolName;
export const TICKET_PATH = '/1agents-acp/ticket';

export type TicketValidation =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

function findTicketSpec(name: string): TicketToolSpec | undefined {
  return TICKET_TOOL_SPECS.find(spec => spec.name === name);
}

/** Strict validation shared by DSH native, HTTP MCP, stdio MCP, and the loopback ticket handler. */
export function validateTicketArguments(name: string, args: unknown): TicketValidation {
  const spec = findTicketSpec(name);
  if (!spec) return { ok: false, error: `Unknown ticket tool: ${name}` };
  const record = args === undefined ? {} : args;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, error: 'arguments must be an object' };
  }
  const input = record as Record<string, unknown>;
  for (const forbidden of TICKET_FORBIDDEN_ARGUMENT_KEYS) {
    if (forbidden in input) return { ok: false, error: `unexpected argument: ${forbidden}` };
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
    if (property.type === 'string') {
      if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: `${key} must be a non-empty string` };
      if (property.enum && !property.enum.includes(raw)) return { ok: false, error: `${key} is invalid` };
      value[key] = raw;
      continue;
    }
    if (property.type === 'boolean') {
      if (typeof raw !== 'boolean') return { ok: false, error: `${key} must be a boolean` };
      value[key] = raw;
      continue;
    }
    return { ok: false, error: `${key} has unsupported type` };
  }
  return { ok: true, value };
}

/** MCP `tools/list` inputSchema per ticket tool; mirrors coordinator `coordinatorMcpTools()`. */
export function ticketMcpTools(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  return TICKET_TOOL_SPECS.map(spec => ({
    name: spec.name,
    description: spec.description,
    inputSchema: {
      type: 'object',
      properties: spec.parameters,
      required: [...spec.required],
      additionalProperties: false,
    },
  }));
}

export type TicketDshParameter =
  | { type: 'string'; description: string; enum?: string[]; required?: true }
  | { type: 'boolean'; description: string; required?: true };

/** DSH native `@deepseek-ai/dsh-tools` parameter DSL; see `coordinatorDshParameters()`. */
export function ticketDshParameters(spec: TicketToolSpec): Record<string, TicketDshParameter> {
  const convert = (property: TicketProperty, isRequired: boolean): TicketDshParameter => {
    if (property.type === 'boolean') {
      return isRequired
        ? { type: 'boolean', description: property.description, required: true }
        : { type: 'boolean', description: property.description };
    }
    return {
      type: 'string',
      description: property.description,
      ...(property.enum ? { enum: [...property.enum] } : {}),
      ...(isRequired ? { required: true as const } : {}),
    };
  };
  return Object.fromEntries(
    Object.entries(spec.parameters).map(([key, value]) => [key, convert(value, spec.required.includes(key))]),
  );
}

/** Optional `ticket_submit` fields forwarded on the gateway RPC params (execution side still owns semantics). */
export function ticketSubmitRpcFields(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof value.summary === 'string') out.summary = value.summary;
  if (typeof value.clientRequestId === 'string') out.clientRequestId = value.clientRequestId;
  if (typeof value.guidanceMessageId === 'string') out.guidanceMessageId = value.guidanceMessageId;
  if (typeof value.forceResubmit === 'boolean') out.forceResubmit = value.forceResubmit;
  return out;
}

