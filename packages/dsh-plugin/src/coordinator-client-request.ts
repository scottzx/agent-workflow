/**
 * Stable clientRequestId + structured unknown outcomes for coordinator gateway invokes.
 * Mirrored in packages/service/src/a2a/coordinator-client-request.ts (keep in sync).
 */
import { randomUUID } from 'node:crypto';

const pendingByScope = new Map<string, string>();

export function resetCoordinatorClientRequestCache(): void {
  pendingByScope.clear();
}

function scopeKey(sessionId: string, scope: string): string {
  return `${sessionId}\u0000${scope}`;
}

export function dispatchClientRequestScope(args: Record<string, unknown>): string {
  if (typeof args.todoId === 'string' && args.todoId.trim()) return `dispatch:todo:${args.todoId.trim()}`;
  if (args.todo && typeof args.todo === 'object' && !Array.isArray(args.todo)) {
    const todoId = (args.todo as Record<string, unknown>).todoId;
    if (typeof todoId === 'string' && todoId.trim()) return `dispatch:todo:${todoId.trim()}`;
  }
  if (Array.isArray(args.todoIds) && args.todoIds.length) {
    return `dispatch:todoIds:${args.todoIds.map(String).sort().join(',')}`;
  }
  if (Array.isArray(args.todos) && args.todos.length) {
    const ids = args.todos.map(item => (item && typeof item === 'object' ? String((item as Record<string, unknown>).todoId ?? '') : '')).filter(Boolean).sort();
    if (ids.length) return `dispatch:todos:${ids.join(',')}`;
  }
  return 'dispatch:anonymous';
}

export function continueClientRequestScope(jobId: string): string {
  return `continue:job:${jobId}`;
}

export function resolveStableClientRequestId(sessionId: string, scope: string, explicit?: string): string {
  const key = scopeKey(sessionId, scope);
  if (typeof explicit === 'string' && explicit.trim()) {
    const id = explicit.trim();
    pendingByScope.set(key, id);
    return id;
  }
  const existing = pendingByScope.get(key);
  if (existing) return existing;
  const created = `coordinator:${randomUUID()}`;
  pendingByScope.set(key, created);
  return created;
}

export function touchStableClientRequestId(sessionId: string, scope: string, clientRequestId: string): void {
  pendingByScope.set(scopeKey(sessionId, scope), clientRequestId);
}

/** Clear the pending idempotency key after a definitive gateway response so later distinct calls get a fresh key. */
export function clearStableClientRequestId(sessionId: string, scope: string): void {
  pendingByScope.delete(scopeKey(sessionId, scope));
}

export interface CoordinatorUnknownOutcome {
  [key: string]: unknown;
  outcome: 'unknown';
  clientRequestId: string;
  jobId?: string;
  attemptId?: string;
  reconcile: {
    hint: string;
    actions: Array<{ action: 'task_query'; by: Array<'clientRequestId' | 'jobId'> }>;
    suggestedQuery?: Record<string, unknown>;
  };
}

/** Structured outcome for transport timeout/abort (returned as tool JSON, not a hard error). */
export class CoordinatorInvokeUnknown extends Error {
  readonly outcome: CoordinatorUnknownOutcome;
  constructor(outcome: CoordinatorUnknownOutcome, cause?: unknown) {
    super('coordinator_invoke_unknown');
    this.name = 'CoordinatorInvokeUnknown';
    this.outcome = outcome;
    if (cause !== undefined) this.cause = cause;
  }
}

export function isAbortLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: string }).name;
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /aborted due to timeout|operation was aborted|AbortError|timed out/i.test(message);
}

export function buildCoordinatorUnknownOutcome(input: {
  clientRequestId: string;
  jobId?: string;
  attemptId?: string;
  scope: string;
}): CoordinatorUnknownOutcome {
  return {
    outcome: 'unknown',
    clientRequestId: input.clientRequestId,
    ...(input.jobId ? { jobId: input.jobId } : {}),
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    reconcile: {
      hint: '网关调用超时或连接中断，不等于派单失败。请用相同 clientRequestId 重试 task dispatch/continue，或 task(action="query", jobId=...) / 按 clientRequestId 反查后再 continue(selectedOptions)。',
      actions: [{ action: 'task_query', by: ['clientRequestId', 'jobId'] }],
      suggestedQuery: { action: 'query', clientRequestId: input.clientRequestId, ...(input.jobId ? { jobId: input.jobId } : {}) },
    },
  };
}

export const AWAITING_OPTIONS_CONTINUE_NEXT_STEP = {
  action: 'continue' as const,
  required: 'selectedOptions' as const,
  hint: '任务停在选参确认：请 task(action="continue", jobId, selectedOptions=...) 正式启动；可省略 selectedOptions 表示确认当前默认配置。',
};

