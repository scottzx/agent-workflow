/**
 * The executor for the 5 unified Layer B coordinator tools (`todo`, `task`, `approval`, `discover`,
 * `observe`). Carries no DSH host dependency so the SAME implementation runs behind DSH native tools,
 * the in-process HTTP MCP endpoint and the stdio MCP process.
 */
import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { COORDINATOR_TOOLS, validateCoordinatorArguments, type CoordinatorToolName } from './coordinator-spec.js';
import {
  AWAITING_OPTIONS_CONTINUE_NEXT_STEP,
  buildCoordinatorUnknownOutcome,
  clearStableClientRequestId,
  CoordinatorInvokeUnknown,
  continueClientRequestScope,
  dispatchClientRequestScope,
  isAbortLikeError,
  resolveStableClientRequestId,
} from './coordinator-client-request.js';

export interface CoordinatorGateway {
  invoke(method: string, params: Record<string, unknown>, options?: { bypassPollingGuard?: boolean }): Promise<unknown>;
}

export interface CoordinatorContext {
  /** The authenticated session that owns every call (never caller-supplied). */
  sessionId: string;
  /** Default host binding for `session_bind` / `source.kind=dsh_session`. */
  defaultHost: string;
  /** Current DSH session cwd; used as the dispatch / atomic-task scan default. */
  cwd?: string;
  /** The workbench read endpoints (`observe(action="telemetry")`) need its URL and bearer token. */
  workbench?: { url: string; token?: string };
  /** Host-provided role rules reader for `discover(action="role_rules")`. */
  roleRules?: (args: { roleId: string; phase?: 'all' | 'implement' | 'review' | 'gate' | 'coach'; projectRoot?: string }) => Promise<unknown>;
  fetch?: typeof globalThis.fetch;
}

export type CoordinatorToolResult = Record<string, unknown> | unknown[] | string;

const boundSessions = new Set<string>();

/** Test hook: forget which sessions were auto-bound. */
export function resetCoordinatorBindingCache(): void { boundSessions.clear(); }

function coach(ctx: CoordinatorContext) {
  return { kind: 'coach' as const, agent: 'coordinator', sessionId: ctx.sessionId };
}

function compact(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function invokeGatewayResilient(
  gateway: CoordinatorGateway,
  method: string,
  params: Record<string, unknown>,
  meta: { sessionId: string; scope: string; clientRequestId: string; jobId?: string },
  options?: { bypassPollingGuard?: boolean },
): Promise<unknown> {
  try {
    return await gateway.invoke(method, params, options);
  } catch (error) {
    if (!isAbortLikeError(error)) throw error;
    const jobId = typeof params.jobId === 'string' ? params.jobId : undefined;
    throw new CoordinatorInvokeUnknown(
      buildCoordinatorUnknownOutcome({ clientRequestId: meta.clientRequestId, scope: meta.scope, ...(jobId ? { jobId } : {}) }),
      error,
    );
  }
}

function enrichTaskDispatchResult(view: Record<string, unknown>, clientRequestId: string): Record<string, unknown> {
  const jobId = typeof view.jobId === 'string' ? view.jobId : undefined;
  const attemptId = typeof view.attemptId === 'string' ? view.attemptId : undefined;
  const base = {
    ...view,
    clientRequestId,
    ...(view.awaitingOptions === true ? { displayState: 'awaiting_options_confirmation' } : {}),
  };
  if (view.awaitingOptions === true && jobId) {
    return {
      ...base,
      nextStep: { ...AWAITING_OPTIONS_CONTINUE_NEXT_STEP, jobId, ...(attemptId ? { attemptId } : {}) },
    };
  }
  if (view.started === true) {
    return { ...base, nextStep: ASYNC_TASK_NEXT_STEP_HINT };
  }
  return { ...base, nextStep: ASYNC_TASK_NEXT_STEP_HINT };
}

/**
 * Compact next-step hint for a successful async dispatch/continue. Callers must end their turn and
 * wait for the system-pushed completion/approval notice instead of polling in the same turn.
 * Keep verbatim with packages/service/src/a2a/approval-mcp.ts::ASYNC_TASK_NEXT_STEP_HINT.
 */
export const ASYNC_TASK_NEXT_STEP_HINT = '任务已异步派发/续派：请立即结束当前 turn，等待系统自动推送完成/审批通知；禁止在同一 turn 内轮询 task(action="query")、observe(action="telemetry") 或 conversation_inbox。';

/** Fail closed unless SuperAgent froze a PM stamp for this authenticated session. */
export async function assertCoordinatorPm(gateway: CoordinatorGateway, sessionId: string): Promise<void> {
  const view = compact(await gateway.invoke('session_capability_get', { originSessionId: sessionId }));
  const capabilities = compact(view.capabilities);
  if (capabilities.pm !== true) throw new Error('PM stamp required: Layer B coordinator tools are only available to declared PM sessions');
}

async function ensureBound(gateway: CoordinatorGateway, ctx: CoordinatorContext): Promise<void> {
  const key = `${ctx.sessionId}\u0000${ctx.defaultHost}`;
  if (boundSessions.has(key)) return;
  await gateway.invoke('session_bind', { originSessionId: ctx.sessionId, host: ctx.defaultHost, sessionId: ctx.sessionId });
  boundSessions.add(key);
}

interface TargetRow {
  targetId: string; kind?: string; name?: string; enabled?: boolean; roleId?: string;
  binding?: { cwd?: string; roleId?: string; agentPreset?: string; loadRole?: boolean };
}

async function listTargets(gateway: CoordinatorGateway): Promise<TargetRow[]> {
  const result = compact(await gateway.invoke('execution_target_list', {}));
  return Array.isArray(result.targets) ? result.targets as TargetRow[] : [];
}

async function resolveTarget(gateway: CoordinatorGateway, targetId: string | undefined): Promise<{ target?: TargetRow; targetId?: string }> {
  if (targetId) {
    const target = (await listTargets(gateway)).find(item => item.targetId === targetId);
    return { ...(target ? { target } : {}), targetId };
  }
  const hosts = (await listTargets(gateway)).filter(item => item.kind === 'agent_host' && item.enabled !== false);
  if (hosts.length === 1) return { target: hosts[0], targetId: hosts[0]!.targetId };
  throw new Error(`无法自动选择执行目标：当前有 ${hosts.length} 个启用的 agent_host 目标。请先调用 discover(action="targets") 并显式传 targetId。`);
}

function isFixedRole(target: TargetRow | undefined): boolean {
  return Boolean(target && (target.kind === 'resident_agent' || target.roleId || target.binding?.roleId || target.binding?.loadRole));
}

function todoRow(raw: unknown): Record<string, unknown> {
  const todo = compact(raw);
  const jobs = Array.isArray(todo.jobs) ? todo.jobs.map(compact) : [];
  const reviews = Array.isArray(todo.reviews) ? todo.reviews.map(compact) : [];
  const latestReview = reviews[reviews.length - 1];
  return {
    todoId: todo.todoId, title: todo.title ?? '', lifecycle: todo.lifecycle,
    ...(todo.terminalReason !== undefined ? { terminalReason: todo.terminalReason } : {}),
    advancePolicy: todo.advancePolicy, submitMode: todo.submitMode,
    ...(todo.caseId !== undefined ? { caseId: todo.caseId } : {}),
    ...(todo.issueId !== undefined ? { issueId: todo.issueId } : {}),
    dependsOn: Array.isArray(todo.dependsOn) ? todo.dependsOn : [],
    order: todo.order, todoRevision: todo.todoRevision,
    jobs: jobs.map(job => ({
      jobId: job.jobId, active: job.active === true,
      ...(job.stepId !== undefined ? { stepId: job.stepId } : {}),
      ...(job.executionStatus !== undefined ? { executionStatus: job.executionStatus } : {}),
      ...(job.currentStepId !== undefined ? { currentStepId: job.currentStepId } : {}),
      ...(Array.isArray(job.steps) ? { stepCount: job.steps.length } : {}),
      ...(job.latestAcceptance !== undefined ? { latestAcceptance: job.latestAcceptance } : {}),
      ...(job.queueDelivery !== undefined ? { queueDelivery: job.queueDelivery } : {}),
    })),
    reviewCount: reviews.length,
    ...(latestReview ? { latestReview } : {}),
    ...(todo.prs !== undefined ? { prs: todo.prs } : {}),
    updatedAt: todo.updatedAt,
  };
}

function boundTodoIdsOf(view: Record<string, unknown>): string[] {
  const ids = [
    ...(typeof view.asyncTodoId === 'string' ? [view.asyncTodoId] : []),
    ...(Array.isArray(view.steps) ? view.steps.map(step => compact(step).asyncTodoId) : []),
  ].filter((id): id is string => typeof id === 'string' && id.length > 0);
  return [...new Set(ids)];
}

async function todoList(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const listed = compact(await gateway.invoke('async_todo_list', {
    originSessionId: ctx.sessionId,
    ...(args.lifecycle !== undefined ? { lifecycle: args.lifecycle } : {}),
    ...(args.caseId !== undefined ? { caseId: args.caseId } : {}),
    ...(args.includePrs !== undefined ? { includePrs: args.includePrs } : {}),
    ...(args.limit !== undefined ? { limit: args.limit } : {}),
    ...(args.offset !== undefined ? { offset: args.offset } : {}),
  }));
  const items = Array.isArray(listed.items) ? listed.items : [];
  return {
    boardRevision: listed.boardRevision ?? 0,
    total: typeof listed.total === 'number' ? listed.total : items.length,
    offset: typeof listed.offset === 'number' ? listed.offset : 0,
    limit: typeof listed.limit === 'number' ? listed.limit : items.length,
    todos: items.map(todoRow),
  };
}

async function todoUpdate(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const scope = 'todo:update';
  const clientRequestId = resolveStableClientRequestId(ctx.sessionId, scope, typeof args.clientRequestId === 'string' ? args.clientRequestId : undefined);
  const items = (Array.isArray(args.items) ? args.items : []).map(raw => {
    const item = compact(raw);
    return item.delete === true ? { todoId: item.todoId, delete: true } : item;
  });
  const result = compact(await invokeGatewayResilient(gateway, 'async_todo_upsert', {
    originSessionId: ctx.sessionId, items,
    ...(args.expectedBoardRevision !== undefined ? { expectedBoardRevision: args.expectedBoardRevision } : {}),
    clientRequestId,
    decidedBy: coach(ctx),
  }, { sessionId: ctx.sessionId, scope, clientRequestId }));
  clearStableClientRequestId(ctx.sessionId, scope);
  return {
    clientRequestId,
    boardRevision: result.boardRevision ?? 0,
    replayed: result.replayed === true,
    todos: (Array.isArray(result.items) ? result.items : []).map(todoRow),
  };
}

async function taskDispatch(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  await ensureBound(gateway, ctx);
  const scope = dispatchClientRequestScope(args);
  const clientRequestId = resolveStableClientRequestId(ctx.sessionId, scope, typeof args.clientRequestId === 'string' ? args.clientRequestId : undefined);
  const requestedTargetId = typeof args.targetId === 'string'
    ? args.targetId
    : (typeof args.remote === 'string' ? `host:${args.remote}` : undefined);
  const { target, targetId } = await resolveTarget(gateway, requestedTargetId);
  const resolvedTargetId = targetId!;
  const params: Record<string, unknown> = {
    originSessionId: ctx.sessionId,
    targetId: resolvedTargetId,
    initiatedBy: coach(ctx),
    clientRequestId,
    ...(args.todoId !== undefined ? { todoId: args.todoId } : {}),
    ...(args.todo !== undefined ? { todo: args.todo } : {}),
    ...(args.todoIds !== undefined ? { todoIds: args.todoIds } : {}),
    ...(args.todos !== undefined ? { todos: args.todos } : {}),
    ...(args.expectedBoardRevision !== undefined ? { expectedBoardRevision: args.expectedBoardRevision } : {}),
    ...(args.expectedTodoRevision !== undefined ? { expectedTodoRevision: args.expectedTodoRevision } : {}),
  };
  if (args.cwd !== undefined && !isFixedRole(target) && !target?.binding?.cwd) params.cwd = args.cwd;
  if (args.agentPreset !== undefined && !isFixedRole(target)) params.agentPreset = args.agentPreset;
  for (const key of ['optionMode', 'selectedOptions', 'sandboxMode', 'isolation', 'isolationMerge', 'readOnlyPaths', 'deliveryMode', 'routingRoleId', 'routingSlot', 'peerJobId', 'purpose'] as const) {
    if (args[key] !== undefined) params[key] = args[key];
  }
  if (typeof args.prompt === 'string' && args.prompt.trim()) params.prompt = args.prompt.trim();
  if (typeof args.atomicTaskId === 'string' && args.todo !== undefined) params.atomicTaskId = args.atomicTaskId;
  if (typeof args.title === 'string' && args.title.trim()) params.title = args.title.trim();
  if (typeof args.replacesJobId === 'string') params.replacesJobId = args.replacesJobId;
  const view = compact(await invokeGatewayResilient(gateway, 'async_todo_dispatch', params, { sessionId: ctx.sessionId, scope, clientRequestId }));
  clearStableClientRequestId(ctx.sessionId, scope);
  return enrichTaskDispatchResult({
    jobId: view.jobId, attemptId: view.attemptId, executionStatus: view.executionStatus, targetId: view.targetId ?? resolvedTargetId,
    traceId: view.traceId ?? view.jobId, boardRevision: view.boardRevision ?? 0,
    todoBindings: Array.isArray(view.todoBindings) ? view.todoBindings : [],
    ...(view.awaitingOptions === true ? { awaitingOptions: true } : {}),
    ...(view.optionSelection ? { optionSelection: view.optionSelection } : {}),
    ...(view.started === true ? { started: true } : {}),
    ...(view.optionSource ? { optionSource: view.optionSource } : {}),
    ...(view.appliedOptions ? { appliedOptions: view.appliedOptions } : {}),
    ...(view.notice ? { notice: view.notice } : {}),
    ...(view.taskId ? { taskId: view.taskId } : {}),
    ...(view.sessionId ? { sessionId: view.sessionId } : {}),
    ...(view.isolation ? { isolation: view.isolation } : {}),
    ...(args.atomicTaskId !== undefined ? { atomicTaskId: args.atomicTaskId } : {}),
    ...(args.sandboxMode !== undefined ? { sandboxMode: args.sandboxMode } : {}),
    ...(args.isolation !== undefined ? { isolationMode: args.isolation } : {}),
    ...(args.isolationMerge !== undefined ? { isolationMergeMode: args.isolationMerge } : {}),
    ...(args.readOnlyPaths !== undefined ? { readOnlyPaths: args.readOnlyPaths } : {}),
  }, clientRequestId);
}

async function taskGet(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const includeAttempts = args.includeAttempts === true, includePrompt = args.includePrompt === true;
  const queryParams: Record<string, unknown> = { originSessionId: ctx.sessionId };
  if (typeof args.jobId === 'string') queryParams.jobId = args.jobId;
  if (typeof args.clientRequestId === 'string') queryParams.clientRequestId = args.clientRequestId;
  const view = compact(await gateway.invoke('execution_get', queryParams));
  const result = compact(view.result);
  const acceptance = compact(view.businessAcceptance);
  const history = Array.isArray(view.acceptanceHistory) ? view.acceptanceHistory : [];
  const latestAcceptance = Object.keys(acceptance).length ? acceptance : (history.at(-1) as Record<string, unknown> | undefined);
  const resultMetadata = compact(view.resultMetadata);
  const attempts = Array.isArray(view.attempts) ? view.attempts : [];
  const boundTodoIds = boundTodoIdsOf(view);
  let asyncTodo: Record<string, unknown> | undefined;
  if (boundTodoIds.length) {
    const todos: Record<string, unknown>[] = [];
    for (const todoId of boundTodoIds.slice(0, 5)) {
      try { todos.push(todoRow(compact(await gateway.invoke('async_todo_get', { originSessionId: ctx.sessionId, todoId })).item)); }
      catch { /* best-effort */ }
    }
    asyncTodo = {
      todoIds: boundTodoIds,
      ...(typeof view.asyncTodoQueueId === 'string' ? { queueId: view.asyncTodoQueueId } : {}),
      ...(todos.length ? { todos } : {}),
    };
  }
  return {
    jobId: view.jobId, sourceId: view.sourceId, title: view.title ?? '', targetId: view.targetId,
    executionStatus: view.executionStatus, currentAttemptId: view.currentAttemptId,
    traceId: view.traceId ?? view.jobId, updatedAt: view.updatedAt,
    resultSummary: view.resultSummary ?? result.resultSummary ?? '',
    resultArtifacts: Array.isArray(result.resultArtifacts) ? result.resultArtifacts : (Array.isArray(view.artifactLinks) ? view.artifactLinks : []),
    ...(view.isolation ? { isolation: view.isolation } : {}),
    ...(view.awaitingOptions === true ? {
      awaitingOptions: true,
      displayState: view.displayState ?? 'awaiting_options_confirmation',
      ...(view.nextStep ? { nextStep: view.nextStep } : {}),
    } : {}),
    ...(view.optionSelection ? { optionSelection: view.optionSelection } : {}),
    ...(view.atomicTaskReceipt ? { atomicTaskReceipt: view.atomicTaskReceipt } : {}),
    ...(view.atomicTaskGate ? { atomicTaskGate: view.atomicTaskGate } : {}),
    ...(Array.isArray(view.suggestedNextSteps) ? { suggestedNextSteps: view.suggestedNextSteps } : {}),
    ...(resultMetadata.validation ? { validation: resultMetadata.validation } : {}),
    pendingProcessRequestCount: typeof view.pendingProcessRequestCount === 'number' ? view.pendingProcessRequestCount : 0,
    ...(view.pendingApprovalId ? { pendingApprovalId: view.pendingApprovalId } : {}),
    ...(view.pendingProcessRequest ? { pendingProcessRequest: view.pendingProcessRequest } : {}),
    ...(latestAcceptance ? { latestAcceptance } : {}),
    ...(asyncTodo ? { asyncTodo } : {}),
    ...(view.error ? { error: view.error } : {}),
    ...(view.pollingReminder !== undefined ? { pollingReminder: view.pollingReminder } : {}),
    ...(includeAttempts ? { attempts: attempts.map(attempt => {
      const row = compact(attempt);
      return { attemptId: row.attemptId, executionStatus: row.executionStatus, submissionStatus: row.submissionStatus, phase: row.phase,
        createdAt: row.createdAt, updatedAt: row.updatedAt, resultSummary: compact(row.result).resultSummary,
        resultRevision: row.resultRevision, resultDigest: row.resultDigest,
        ...(includePrompt ? { input: row.input } : {}) };
    }) } : {}),
  };
}

async function taskList(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const limit = typeof args.limit === 'number' ? args.limit : 20, offset = typeof args.offset === 'number' ? args.offset : 0;
  const listed = compact(await gateway.invoke('execution_list', {
    originSessionId: ctx.sessionId,
    ...(args.executionStatus !== undefined ? { executionStatus: args.executionStatus } : {}),
    ...(args.targetId !== undefined ? { targetId: args.targetId } : {}),
    limit, offset,
  }));
  const jobs = Array.isArray(listed.jobs) ? listed.jobs : [];
  const rows = await Promise.all(jobs.map(async raw => {
    const job = compact(raw);
    let detail: Record<string, unknown> = {};
    try { detail = compact(await gateway.invoke('execution_get', { originSessionId: ctx.sessionId, jobId: job.jobId }, { bypassPollingGuard: true })); }
    catch { detail = {}; }
    return {
      jobId: job.jobId, title: job.title ?? '', executionStatus: job.executionStatus, targetId: job.targetId, updatedAt: job.updatedAt,
      pendingProcessRequestCount: typeof detail.pendingProcessRequestCount === 'number' ? detail.pendingProcessRequestCount : 0,
      ...(detail.pendingApprovalId ? { pendingApprovalId: detail.pendingApprovalId } : {}),
      ...(typeof detail.atomicTaskId === 'string' ? { atomicTaskId: detail.atomicTaskId } : {}),
      ...(detail.atomicTaskReceipt ? { hasReceipt: true } : {}),
      ...(Array.isArray(detail.suggestedNextSteps) ? { suggestedNextStepCount: detail.suggestedNextSteps.length } : {}),
    };
  }));
  return { total: typeof listed.total === 'number' ? listed.total : rows.length, offset, limit, jobs: rows };
}

async function taskContinue(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const jobId = String(args.jobId);
  const scope = continueClientRequestScope(jobId);
  const clientRequestId = resolveStableClientRequestId(ctx.sessionId, scope, typeof args.clientRequestId === 'string' ? args.clientRequestId : undefined);
  const continueInput: Record<string, unknown> = {
    ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
    ...(args.selectedOptions !== undefined ? { selectedOptions: args.selectedOptions } : {}),
  };
  const view = compact(await invokeGatewayResilient(gateway, 'execution_continue', {
    originSessionId: ctx.sessionId, jobId, input: continueInput,
    clientRequestId,
    initiatedBy: coach(ctx), ...(args.deliveryMode !== undefined ? { deliveryMode: args.deliveryMode } : {}),
  }, { sessionId: ctx.sessionId, scope, clientRequestId, jobId }));
  clearStableClientRequestId(ctx.sessionId, scope);
  return {
    clientRequestId, jobId: view.jobId, attemptId: view.attemptId, executionStatus: view.executionStatus, traceId: view.traceId ?? view.jobId,
    ...(view.started === true ? { started: true } : {}),
    ...(view.optionSource ? { optionSource: view.optionSource } : {}),
    ...(view.appliedOptions ? { appliedOptions: view.appliedOptions } : {}),
    ...(view.notice ? { notice: view.notice } : {}),
    nextStep: ASYNC_TASK_NEXT_STEP_HINT,
  };
}

async function taskCancel(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const view = compact(await gateway.invoke('execution_cancel', {
    originSessionId: ctx.sessionId, jobId: args.jobId, ...(args.cascade !== undefined ? { cascade: args.cascade } : {}),
  }));
  return { jobId: view.jobId ?? args.jobId, executionStatus: view.executionStatus, cancelled: view.executionStatus === 'canceled' };
}

async function taskReview(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const requested = String(args.reviewStatus);
  const recorded = requested === 'rejected' ? 'changes_requested' : requested;
  const note = typeof args.note === 'string' ? args.note : '';
  const explicitTodoId = typeof args.todoId === 'string' ? args.todoId : undefined;
  // Review is a write path that only needs the current persisted revision/digest; never let a
  // courtesy task-query window make this internal read see an older snapshot.
  const jobView = compact(await gateway.invoke('execution_get', { originSessionId: ctx.sessionId, jobId: args.jobId }, { bypassPollingGuard: true }));
  const boundTodoIds = boundTodoIdsOf(jobView);
  const queueJob = typeof jobView.asyncTodoQueueId === 'string';
  const hasBoundAsyncTodo = typeof jobView.asyncTodoId === 'string';
  if (queueJob || explicitTodoId !== undefined || hasBoundAsyncTodo) {
    let todoId = explicitTodoId;
    if (todoId === undefined) {
      // Queues and multiple bindings always demand an explicit todoId; only one bound asyncTodoId
      // on a non-queue job is unambiguous enough to fill in automatically.
      if (queueJob || !hasBoundAsyncTodo || boundTodoIds.length !== 1) {
        throw new Error(`任务 ${String(args.jobId)} 绑定了 ${boundTodoIds.length} 个 Todo；请显式传 todoId（不猜选）`);
      }
      todoId = boundTodoIds[0]!;
    }
    const reviewed = compact(await gateway.invoke('async_todo_review', {
      originSessionId: ctx.sessionId, todoId, jobId: args.jobId, reviewStatus: recorded,
      ...(note ? { note: requested === 'rejected' ? `[rejected] ${note}` : note } : {}),
      decidedBy: coach(ctx),
    }));
    const review = compact(reviewed.review);
    return {
      jobId: args.jobId, todoId, reviewStatus: requested,
      ...(recorded !== requested ? { recordedReviewStatus: recorded } : {}),
      recordedAt: typeof review.recordedAt === 'string' ? review.recordedAt : new Date().toISOString(),
      ...(reviewed.acceptance ? { businessAcceptance: reviewed.acceptance } : {}),
      ...(reviewed.awaitingPerson === true ? { awaitingPerson: true, blockedHuman: true,
        ...(typeof reviewed.hint === 'string' ? { hint: reviewed.hint } : {}) } : {}),
    };
  }
  let attemptId = typeof args.attemptId === 'string' ? args.attemptId : undefined;
  let resultRevision = typeof args.resultRevision === 'string' ? args.resultRevision : undefined;
  let resultDigest = typeof args.resultDigest === 'string' ? args.resultDigest : undefined;
  if (!attemptId || !resultRevision || !resultDigest) {
    const result = compact(jobView.result);
    attemptId ??= typeof jobView.currentAttemptId === 'string' ? jobView.currentAttemptId : undefined;
    resultRevision ??= typeof jobView.resultRevision === 'string' ? jobView.resultRevision : (typeof result.resultRevision === 'string' ? result.resultRevision : undefined);
    resultDigest ??= typeof jobView.resultDigest === 'string' ? jobView.resultDigest : (typeof result.resultDigest === 'string' ? result.resultDigest : undefined);
  }
  if (!attemptId || !resultRevision || !resultDigest) throw new Error('无法从当前轮次补齐 attemptId/resultRevision/resultDigest，请显式传入');
  const view = compact(await gateway.invoke('execution_review', {
    originSessionId: ctx.sessionId, jobId: args.jobId, attemptId, resultRevision, resultDigest,
    reviewStatus: recorded, ...(note ? { note: requested === 'rejected' ? `[rejected] ${note}` : note } : {}),
    decidedBy: coach(ctx),
  }));
  const acceptance = compact(view.businessAcceptance);
  const history = Array.isArray(view.acceptanceHistory) ? view.acceptanceHistory : [];
  const recordedAt = (typeof acceptance.recordedAt === 'string' ? acceptance.recordedAt : undefined)
    ?? (typeof (history.at(-1) as Record<string, unknown> | undefined)?.recordedAt === 'string' ? String((history.at(-1) as Record<string, unknown>).recordedAt) : new Date().toISOString());
  return { jobId: args.jobId, attemptId, reviewStatus: requested, ...(recorded !== requested ? { recordedReviewStatus: recorded } : {}), recordedAt };
}

async function taskAck(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const noticeId = String(args.noticeId);
  if (args.kind === 'execution') return compact(await gateway.invoke('execution_ack', { originSessionId: ctx.sessionId, noticeId }));
  if (args.kind === 'remote') return compact(await gateway.invoke('remote_agent_ack', { originSessionId: ctx.sessionId, noticeId }));
  const remoteRes = compact(await gateway.invoke('remote_agent_ack', { originSessionId: ctx.sessionId, noticeId }));
  if (remoteRes.acknowledged) return remoteRes;
  return compact(await gateway.invoke('execution_ack', { originSessionId: ctx.sessionId, noticeId }));
}

async function approvalList(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = typeof args.jobId === 'string'
    ? compact(await gateway.invoke('execution_process_requests', { originSessionId: ctx.sessionId, jobId: args.jobId }))
    : compact(await gateway.invoke('execution_pending_approvals', { originSessionId: ctx.sessionId }));
  const candidate = typeof args.jobId === 'string' ? response.requests : response.processRequests;
  const rows = Array.isArray(candidate) ? candidate as Record<string, unknown>[] : [];
  const items = rows.map(row => {
    const request = compact(row);
    const questions = Array.isArray(request.questions) ? request.questions : [];
    const first = compact(questions[0]);
    const options = Array.isArray(first.options) ? first.options : undefined;
    return {
      requestId: request.requestId, sourceJobId: request.sourceJobId ?? request.jobId, jobId: request.jobId,
      kind: request.kind, status: request.status, escalation: request.escalation === true,
      toolTitle: request.toolTitle ?? '', ...(request.toolDetail ? { toolDetail: request.toolDetail } : {}),
      ...(first.question ? { question: first.question } : {}), ...(options ? { options } : {}),
      createdAt: request.createdAt, deadlineAt: request.deadlineAt,
      canAnswer: typeof request.canAnswer === 'boolean' ? request.canAnswer : request.status === 'pending',
    };
  });
  return { total: items.length, items };
}

async function approvalAnswer(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const clientRequestId = `coordinator:${randomUUID()}`;
  const result = compact(await gateway.invoke('execution_process_answer', {
    originSessionId: ctx.sessionId, jobId: args.jobId, requestId: args.requestId, clientRequestId,
    outcome: args.outcome, decidedBy: coach(ctx),
    ...(args.note !== undefined ? { note: args.note } : {}), ...(args.stopTask === true ? { stopTask: true } : {}),
  }));
  const answer = compact(result.answer);
  return {
    requestId: result.requestId ?? args.requestId, status: result.status, outcome: answer.outcome ?? args.outcome,
    ...(answer.clientRequestId !== undefined && answer.clientRequestId !== clientRequestId ? { alreadyDecided: true } : {}),
  };
}

async function approvalDecideProposal(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return compact(await gateway.invoke('ticket_proposal_decide', {
    originSessionId: ctx.sessionId, jobId: args.jobId, proposalId: args.proposalId, state: args.state,
    decidedBy: coach(ctx),
    ...(args.note !== undefined ? { note: args.note } : {}),
    ...(args.expectedAttemptId !== undefined ? { expectedAttemptId: args.expectedAttemptId } : {}),
    ...(args.expectedRound !== undefined ? { expectedRound: args.expectedRound } : {}),
  }));
}

interface AtomicTaskSummaryRow { id: string; version: string; title?: string; summary?: string; taskDir: string; hasScriptGate: boolean; suggestedNextStepCount: number }

async function scanAtomicTasks(cwd: string | undefined): Promise<{ atomicTasks: AtomicTaskSummaryRow[]; invalidTasks: { taskDir: string; error: string }[] }> {
  const atomicTasks: AtomicTaskSummaryRow[] = [], invalidTasks: { taskDir: string; error: string }[] = [];
  if (!cwd) return { atomicTasks, invalidTasks };
  let base: string;
  try {
    const root = await realpath(cwd);
    if (!root) return { atomicTasks, invalidTasks };
    base = await realpath(join(root, '.1agents', 'tasks'));
    if (!(base === root || base.startsWith(`${root}${sep}`))) return { atomicTasks, invalidTasks };
  } catch { return { atomicTasks, invalidTasks }; }
  let entries;
  try { entries = await readdir(base, { withFileTypes: true }); }
  catch { return { atomicTasks, invalidTasks }; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const taskDir = join(base, entry.name);
    try {
      const real = await realpath(taskDir);
      if (!(real === base || real.startsWith(`${base}${sep}`))) throw new Error('task dir escapes .1agents/tasks');
      const stat = await lstat(real);
      if (!stat.isDirectory()) throw new Error('task dir is not a directory');
      const spec = JSON.parse(await readFile(join(real, 'task.json'), 'utf8')) as Record<string, unknown>;
      const id = typeof spec.id === 'string' ? spec.id.trim() : '';
      const version = typeof spec.version === 'string' ? spec.version : (typeof spec.version === 'number' ? String(spec.version) : '');
      if (!id) throw new Error('task.json has no id');
      if (!version) throw new Error('task.json has no version');
      const gates = spec.gates && typeof spec.gates === 'object' ? spec.gates as Record<string, unknown> : {};
      const steps = Array.isArray(spec.suggestedNextSteps) ? spec.suggestedNextSteps : (Array.isArray(spec.nextSteps) ? spec.nextSteps : []);
      atomicTasks.push({ id, version, ...(typeof spec.title === 'string' ? { title: spec.title } : {}),
        ...(typeof spec.summary === 'string' ? { summary: spec.summary } : {}), taskDir: real,
        hasScriptGate: Boolean(gates.script), suggestedNextStepCount: steps.length });
    } catch (error) {
      invalidTasks.push({ taskDir, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { atomicTasks, invalidTasks };
}

async function discoverTargets(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const includeDisabled = args.includeDisabled === true;
  const targets = (await listTargets(gateway))
    .filter(target => includeDisabled || target.enabled !== false)
    .map(target => ({
      targetId: target.targetId, targetKind: target.kind ?? 'agent_host', name: target.name ?? target.targetId,
      enabled: target.enabled !== false,
      ...(target.roleId ?? target.binding?.roleId ? { roleId: target.roleId ?? target.binding?.roleId } : {}),
      ...(target.binding?.cwd ? { cwd: target.binding.cwd } : {}),
      ...(target.binding?.agentPreset ? { agentPreset: target.binding.agentPreset } : {}),
    }));
  const cwd = typeof args.cwd === 'string' ? args.cwd : ctx.cwd;
  const scanned = await scanAtomicTasks(cwd);
  return { targets, atomicTasks: scanned.atomicTasks, ...(scanned.invalidTasks.length ? { invalidTasks: scanned.invalidTasks } : {}) };
}

async function discoverRoleRules(ctx: CoordinatorContext, args: Record<string, unknown>): Promise<CoordinatorToolResult> {
  if (!ctx.roleRules) {
    throw new Error('discover(action="role_rules") requires a host roleRules reader');
  }
  const res = await ctx.roleRules({
    roleId: String(args.roleId),
    ...(args.phase !== undefined ? { phase: args.phase as 'all' | 'implement' | 'review' | 'gate' | 'coach' } : {}),
    ...(args.projectRoot !== undefined ? { projectRoot: String(args.projectRoot) } : {}),
  });
  return typeof res === 'string' ? res : compact(res);
}

async function exemplarCapture(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const source = { ...(args.source as Record<string, unknown>) };
  if (source.kind === 'dsh_session') {
    if (source.sessionId === undefined) source.sessionId = ctx.sessionId;
    if (source.host === undefined) source.host = ctx.defaultHost;
  }
  return compact(await gateway.invoke('exemplar_capture', {
    originSessionId: ctx.sessionId, source, annotation: args.annotation,
    ...(args.artifactPaths !== undefined ? { artifactPaths: args.artifactPaths } : {}),
    ...(args.businessLine !== undefined ? { businessLine: args.businessLine } : {}),
    ...(args.targetRoleId !== undefined ? { targetRoleId: args.targetRoleId } : {}),
    ...(args.exemplarId !== undefined ? { exemplarId: args.exemplarId } : {}),
    ...(args.requireTrajectory !== undefined ? { requireTrajectory: args.requireTrajectory } : {}),
    ...(args.trajectoryView !== undefined ? { trajectoryView: args.trajectoryView } : {}),
  }));
}

async function telemetryRead(ctx: CoordinatorContext, args: Record<string, unknown>): Promise<CoordinatorToolResult> {
  if (!ctx.workbench?.url) throw new Error('observe(action="telemetry") 需要已配置的工作台 URL（a2a.workbench.url）');
  const fetchFn = ctx.fetch ?? globalThis.fetch;
  const view = String(args.view);
  const sessionId = typeof args.sessionId === 'string' ? args.sessionId : ctx.sessionId;
  const format = args.format === 'markdown' ? 'markdown' : 'json';
  const build = (path: string, query: Record<string, string | number | boolean | undefined> = {}) => {
    const url = new URL(path, new URL(ctx.workbench!.url).origin);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
    return url;
  };
  const headers: Record<string, string> = ctx.workbench.token?.trim() ? { Authorization: `Bearer ${ctx.workbench.token}` } : {};
  let url: URL;
  if (view === 'trace') {
    if (typeof args.traceId === 'string') url = build(`/workbench/telemetry/traces/${encodeURIComponent(args.traceId)}`);
    else url = build('/workbench/telemetry/traces', { ...(typeof args.limit === 'number' ? { limit: args.limit } : {}) });
  } else if (view === 'timeline') {
    if (format === 'markdown') throw new Error('timeline 视图只返回 JSON，不支持 markdown');
    url = build(`/workbench/telemetry/sessions/${encodeURIComponent(sessionId)}/timeline`);
  } else if (view === 'handoff') {
    url = build(`/workbench/telemetry/sessions/${encodeURIComponent(sessionId)}/handoff`, {
      ...(typeof args.recentTurns === 'number' ? { recentTurns: args.recentTurns } : {}),
      ...(typeof args.recentJobs === 'number' ? { recentJobs: args.recentJobs } : {}),
      ...(format === 'markdown' ? { format: 'markdown' } : {}),
    });
  } else {
    url = build(`/workbench/telemetry/sessions/${encodeURIComponent(sessionId)}/distill-evidence`, {
      ...(typeof args.includeTrajectory === 'boolean' ? { includeTrajectory: args.includeTrajectory ? '1' : '0' } : {}),
      ...(args.trajectoryView !== undefined ? { trajectoryView: String(args.trajectoryView) } : {}),
      ...(format === 'markdown' ? { format: 'markdown' } : {}),
    });
  }
  const response = await fetchFn(url, { method: 'GET', redirect: 'error', headers, signal: AbortSignal.timeout(30_000) });
  const text = await response.text();
  if (!response.ok) {
    let message = `工作台返回 ${response.status}`;
    try { const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
      if (typeof parsed.message === 'string' && parsed.message.trim()) message = parsed.message;
      else if (typeof parsed.error === 'string' && parsed.error.trim()) message = parsed.error;
    } catch { /* keep status line */ }
    throw new Error(message);
  }
  if (format === 'markdown') return text;
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

/** Run one of the 5 unified coordinator tools. Throws on any policy/validation failure. */
export async function runCoordinatorTool(
  gateway: CoordinatorGateway, ctx: CoordinatorContext, name: string, rawArgs: unknown,
): Promise<CoordinatorToolResult> {
  try {
    const validated = validateCoordinatorArguments(name, rawArgs);
    if ('error' in validated) throw new Error(validated.error);
    const args = validated.value;
    switch (name as CoordinatorToolName) {
    case 'todo':
      return await (args.action === 'update' ? todoUpdate(gateway, ctx, args) : todoList(gateway, ctx, args));
    case 'task':
      switch (String(args.action)) {
        case 'dispatch': return await taskDispatch(gateway, ctx, args);
        case 'continue': return await taskContinue(gateway, ctx, args);
        case 'query': return await ((typeof args.jobId === 'string' || typeof args.clientRequestId === 'string')
          ? taskGet(gateway, ctx, args) : taskList(gateway, ctx, args));
        case 'review': return await taskReview(gateway, ctx, args);
        case 'cancel': return await taskCancel(gateway, ctx, args);
        case 'ack': return await taskAck(gateway, ctx, args);
        default: throw new Error(`Unknown task action: ${String(args.action)}`);
      }
    case 'approval':
      switch (String(args.action)) {
        case 'list': return await approvalList(gateway, ctx, args);
        case 'answer': return await approvalAnswer(gateway, ctx, args);
        case 'decide_proposal': return await approvalDecideProposal(gateway, ctx, args);
        default: throw new Error(`Unknown approval action: ${String(args.action)}`);
      }
    case 'discover':
      return await (args.action === 'role_rules' ? discoverRoleRules(ctx, args) : discoverTargets(gateway, ctx, args));
    case 'observe':
      return await (args.action === 'exemplar' ? exemplarCapture(gateway, ctx, args) : telemetryRead(ctx, args));
      default:
        throw new Error(`Unknown coordinator tool: ${name}`);
    }
  } catch (error) {
    if (error instanceof CoordinatorInvokeUnknown) return error.outcome;
    throw error;
  }
}

/** Run one tool and render it as the JSON text an MCP/DSH tool returns. */
export async function runCoordinatorToolText(
  gateway: CoordinatorGateway, ctx: CoordinatorContext, name: string, rawArgs: unknown,
): Promise<string> {
  const result = await runCoordinatorTool(gateway, ctx, name, rawArgs);
  return typeof result === 'string' ? result : JSON.stringify(result);
}

export { COORDINATOR_TOOLS };
