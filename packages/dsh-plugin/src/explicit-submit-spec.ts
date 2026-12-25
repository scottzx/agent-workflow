/**
 * Executor lightweight explicit-submit tool contract (`task_submit`). Single source of truth for
 * DSH native (`ticket-tools.ts`), HTTP MCP (`review.ts`), and stdio MCP (`review-mcp.ts`).
 *
 * Scope is bound by `currentA2AExecution(sessionId)`; callers must not pass job/session/attempt ids.
 */
export const TASK_SUBMIT_TOOL = 'task_submit' as const;
export const TASK_SUBMIT_PATH = '/1agents-acp/task-submit' as const;
export const TASK_SUBMIT_STATUSES = ['completed', 'waiting', 'blocked'] as const;

export const TASK_SUBMIT_FORBIDDEN_ARGUMENT_KEYS = [
  'jobId',
  'sessionId',
  'attemptId',
  'stepId',
  'originSessionId',
] as const;

export interface TaskSubmitSpecProperty {
  type: 'string' | 'array';
  description: string;
  enum?: readonly string[];
  items?: { type: 'string' };
  maxItems?: number;
}

export const TASK_SUBMIT_PARAMETERS: Record<string, TaskSubmitSpecProperty> = {
  summary: {
    type: 'string',
    description: '必填交付摘要（≤4000 字符）；status="completed" 时将作为完成通知的最高优先级摘要。',
  },
  status: {
    type: 'string',
    enum: TASK_SUBMIT_STATUSES,
    description: '可选交卷状态：completed（已完成，默认）、waiting（后台/子任务仍在运行，请勿判终态）、blocked（受阻需介入）。',
  },
  artifacts: {
    type: 'array',
    items: { type: 'string' },
    maxItems: 50,
    description: '可选产物路径列表（≤50 条）。',
  },
  clientRequestId: {
    type: 'string',
    description: '可选幂等键；同键重复提交由网关返回原提交记录。',
  },
};

export const TASK_SUBMIT_REQUIRED = ['summary'] as const;

export const TASK_SUBMIT_DESCRIPTION =
  '显式提交本轮 A2A 任务的简短交付摘要与状态（无需任务单，适用于 explicit_submit 模式或主动标注等待/受阻）。'
  + '任务真正完成时传 summary 与 status="completed"；仍在等待后台命令/子任务时传 status="waiting"；受阻需要人工/主会话介入时传 status="blocked"。';

export type TaskSubmitValidation =
  | { ok: true; value: { summary: string; status: 'completed' | 'waiting' | 'blocked'; artifacts?: string[]; clientRequestId?: string } }
  | { ok: false; error: string };

export function validateTaskSubmitArguments(args: unknown): TaskSubmitValidation {
  if (args === null || args === undefined || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: 'arguments must be an object' };
  }
  const input = args as Record<string, unknown>;
  for (const forbidden of TASK_SUBMIT_FORBIDDEN_ARGUMENT_KEYS) {
    if (forbidden in input) return { ok: false, error: `unexpected argument: ${forbidden}` };
  }
  const unknown = Object.keys(input).filter(key => !(key in TASK_SUBMIT_PARAMETERS));
  if (unknown.length) return { ok: false, error: `unexpected argument: ${unknown.join(', ')}` };

  if (typeof input.summary !== 'string' || !input.summary.trim()) {
    return { ok: false, error: 'summary is required' };
  }
  const summary = input.summary.trim();
  if (summary.length > 4000) return { ok: false, error: 'summary must be at most 4000 characters' };

  let status: 'completed' | 'waiting' | 'blocked' = 'completed';
  if (input.status !== undefined && input.status !== null) {
    if (typeof input.status !== 'string' || !TASK_SUBMIT_STATUSES.includes(input.status as typeof TASK_SUBMIT_STATUSES[number])) {
      return { ok: false, error: 'status must be one of completed, waiting, blocked' };
    }
    status = input.status as 'completed' | 'waiting' | 'blocked';
  }

  let artifacts: string[] | undefined;
  if (input.artifacts !== undefined && input.artifacts !== null) {
    if (!Array.isArray(input.artifacts)) return { ok: false, error: 'artifacts must be an array of strings' };
    if (input.artifacts.length > 50) return { ok: false, error: 'artifacts must contain at most 50 entries' };
    const normalized: string[] = [];
    for (const item of input.artifacts) {
      if (typeof item !== 'string' || !item.trim() || item.length > 4096) {
        return { ok: false, error: 'artifacts entries must be non-empty strings (<=4096 chars)' };
      }
      normalized.push(item.trim());
    }
    artifacts = normalized;
  }

  let clientRequestId: string | undefined;
  if (input.clientRequestId !== undefined && input.clientRequestId !== null) {
    if (typeof input.clientRequestId !== 'string' || !input.clientRequestId.trim() || input.clientRequestId.trim().length > 512) {
      return { ok: false, error: 'clientRequestId must be a non-empty string (<=512 chars)' };
    }
    clientRequestId = input.clientRequestId.trim();
  }

  return {
    ok: true,
    value: {
      summary,
      status,
      ...(artifacts ? { artifacts } : {}),
      ...(clientRequestId ? { clientRequestId } : {}),
    },
  };
}

export function taskSubmitMcpTool(): { name: string; description: string; inputSchema: Record<string, unknown> } {
  return {
    name: TASK_SUBMIT_TOOL,
    description: TASK_SUBMIT_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: TASK_SUBMIT_PARAMETERS,
      required: [...TASK_SUBMIT_REQUIRED],
      additionalProperties: false,
    },
  };
}

export type TaskSubmitDshParameter =
  | { type: 'string'; description: string; enum?: string[]; required?: true }
  | { type: 'array'; description: string; items: { type: 'string' }; maxItems?: number };

export function taskSubmitDshParameters(): Record<string, TaskSubmitDshParameter> {
  return {
    summary: { type: 'string', description: TASK_SUBMIT_PARAMETERS.summary.description, required: true },
    status: { type: 'string', description: TASK_SUBMIT_PARAMETERS.status.description, enum: [...TASK_SUBMIT_STATUSES] },
    artifacts: { type: 'array', description: TASK_SUBMIT_PARAMETERS.artifacts.description, items: { type: 'string' }, maxItems: 50 },
    clientRequestId: { type: 'string', description: TASK_SUBMIT_PARAMETERS.clientRequestId.description },
  };
}

export function taskSubmitRpcFields(value: {
  summary: string;
  status: 'completed' | 'waiting' | 'blocked';
  artifacts?: string[];
  clientRequestId?: string;
}): Record<string, unknown> {
  return {
    summary: value.summary,
    status: value.status,
    ...(value.artifacts ? { artifacts: value.artifacts } : {}),
    ...(value.clientRequestId ? { clientRequestId: value.clientRequestId } : {}),
  };
}
