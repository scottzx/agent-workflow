/**
 * The executor for the 13 Layer B coordinator tools. It carries no DSH host dependency so the SAME
 * implementation runs behind the native tools, the in-process HTTP MCP endpoint and the stdio MCP
 * process. Every write is stamped as a `coach` (never a `person`) and every session id comes from the
 * authenticated caller, never from the tool arguments.
 */
import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { COORDINATOR_TOOLS, validateCoordinatorArguments, type CoordinatorToolName } from './coordinator-spec.js';

export interface CoordinatorGateway { invoke(method: string, params: Record<string, unknown>): Promise<unknown> }

export interface CoordinatorContext {
  /** The authenticated session that owns every call (never caller-supplied). */
  sessionId: string;
  /** Default host binding for `session_bind` / `source.kind=dsh_session`. */
  defaultHost: string;
  /** Current DSH session cwd; used as the dispatch / atomic-task scan default. */
  cwd?: string;
  /** The workbench read endpoints (`telemetry_read`) need its URL and bearer token. */
  workbench?: { url: string; token?: string };
  fetch?: typeof globalThis.fetch;
  /** Per-process `execution_target_list` snapshot cache key; tests can bypass it. */
}

export type CoordinatorToolResult = Record<string, unknown> | unknown[] | string;

/** Sessions already bound to their host by an earlier dispatch, keyed by session+host. */
const boundSessions = new Set<string>();

/** Test hook: forget which sessions were auto-bound. */
export function resetCoordinatorBindingCache(): void { boundSessions.clear(); }

function coach(ctx: CoordinatorContext) {
  return { kind: 'coach' as const, agent: 'coordinator', sessionId: ctx.sessionId };
}

function compact(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Fail closed unless SuperAgent froze a PM stamp for this authenticated session. */
export async function assertCoordinatorPm(gateway: CoordinatorGateway, sessionId: string): Promise<void> {
  const view = compact(await gateway.invoke('session_capability_get', { originSessionId: sessionId }));
  const capabilities = compact(view.capabilities);
  if (capabilities.pm !== true) throw new Error('PM stamp required: Layer B coordinator tools are only available to declared PM sessions');
}

/** Bind the calling session once, before the first dispatch. A failure is surfaced, never swallowed. */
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

/** The single enabled `agent_host` a bare dispatch may pick automatically; anything else fails closed. */
async function resolveTarget(gateway: CoordinatorGateway, targetId: string | undefined): Promise<{ target?: TargetRow; targetId?: string }> {
  if (targetId) {
    const target = (await listTargets(gateway)).find(item => item.targetId === targetId);
    return { ...(target ? { target } : {}), targetId };
  }
  const hosts = (await listTargets(gateway)).filter(item => item.kind === 'agent_host' && item.enabled !== false);
  if (hosts.length === 1) return { target: hosts[0], targetId: hosts[0]!.targetId };
  throw new Error(`无法自动选择执行目标：当前有 ${hosts.length} 个启用的 agent_host 目标。请先调用 target_list 并显式传 targetId。`);
}

/** A fixed-role or fixed-cwd target must not receive a caller cwd/agentPreset override. */
function isFixedRole(target: TargetRow | undefined): boolean {
  return Boolean(target && (target.kind === 'resident_agent' || target.roleId || target.binding?.roleId || target.binding?.loadRole));
}

async function sourceIdOf(gateway: CoordinatorGateway, originSessionId: string, jobId: string): Promise<string> {
  const view = compact(await gateway.invoke('execution_get', { originSessionId, jobId }));
  const sourceId = typeof view.sourceId === 'string' ? view.sourceId : '';
  if (!sourceId) throw new Error(`无法解析任务 ${jobId} 的 sourceId`);
  return sourceId;
}

/**
 * One compact Todo row: the PLAN facts plus the NATIVE Job/Step state the gateway projected, never the
 * full todo. It deliberately keeps `lifecycle` and `executionStatus` in separate fields so a reader
 * cannot mistake the plan state for the execution state.
 */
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
    updatedAt: todo.updatedAt,
  };
}

/** The Todo ids a job is bound to: its horizontal `asyncTodoId` plus every queue step's own id. */
function boundTodoIdsOf(view: Record<string, unknown>): string[] {
  const ids = [
    ...(typeof view.asyncTodoId === 'string' ? [view.asyncTodoId] : []),
    ...(Array.isArray(view.steps) ? view.steps.map(step => compact(step).asyncTodoId) : []),
  ].filter((id): id is string => typeof id === 'string' && id.length > 0);
  return [...new Set(ids)];
}

/** `todo_list`: the plan of THIS session with the native state of every bound Job. It never dispatches. */
async function todoList(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const listed = compact(await gateway.invoke('async_todo_list', {
    originSessionId: ctx.sessionId,
    ...(args.lifecycle !== undefined ? { lifecycle: args.lifecycle } : {}),
    ...(args.caseId !== undefined ? { caseId: args.caseId } : {}),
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

/** `todo_update`: create / edit / soft-delete up to 50 planned todos; `expectedBoardRevision` is the CAS. */
async function todoUpdate(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const items = (Array.isArray(args.items) ? args.items : []).map(raw => {
    const item = compact(raw);
    // The delete shape is exactly `{todoId, delete:true}` — a goal must never ride along on a delete.
    return item.delete === true ? { todoId: item.todoId, delete: true } : item;
  });
  const result = compact(await gateway.invoke('async_todo_upsert', {
    originSessionId: ctx.sessionId, items,
    ...(args.expectedBoardRevision !== undefined ? { expectedBoardRevision: args.expectedBoardRevision } : {}),
    clientRequestId: typeof args.clientRequestId === 'string' ? args.clientRequestId : `coordinator:${randomUUID()}`,
    decidedBy: coach(ctx),
  }));
  return {
    boardRevision: result.boardRevision ?? 0,
    replayed: result.replayed === true,
    todos: (Array.isArray(result.items) ? result.items : []).map(todoRow),
  };
}

async function taskDispatch(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  // Async Todo v1 (§6.2): `todo` (one inline todo) or `todos` (a 2..50 vertical queue) turns this into a
  // Todo dispatch. It still binds the session first and still honours a fixed-role/fixed-cwd target; the
  // ONLY difference is the gateway method it lands on (async_todo_dispatch, whose atomic todo binding is
  // written inside the same transaction as the Job).
  await ensureBound(gateway, ctx);
  if (args.todo !== undefined || args.todos !== undefined) return taskDispatchTodo(gateway, ctx, args);
  const prompt = String(args.prompt);
  const { target, targetId } = await resolveTarget(gateway, typeof args.targetId === 'string' ? args.targetId : undefined);
  const resolvedTargetId = targetId!;
  const input: Record<string, unknown> = { prompt };
  // A fixed-role/fixed-cwd target keeps its own binding: never override cwd or agentPreset.
  if (args.cwd !== undefined && !isFixedRole(target) && !target?.binding?.cwd) input.cwd = args.cwd;
  if (args.agentPreset !== undefined && !isFixedRole(target)) input.agentPreset = args.agentPreset;
  for (const key of ['sandboxMode', 'isolation', 'isolationMerge', 'atomicTaskId', 'readOnlyPaths', 'deliveryMode', 'routingRoleId', 'routingSlot', 'peerJobId'] as const) {
    if (args[key] !== undefined) input[key] = args[key];
  }
  const params: Record<string, unknown> = {
    originSessionId: ctx.sessionId,
    targetId: resolvedTargetId,
    input,
    clientRequestId: typeof args.clientRequestId === 'string' ? args.clientRequestId : `coordinator:${randomUUID()}`,
    initiatedBy: coach(ctx),
  };
  if (typeof args.title === 'string' && args.title.trim()) params.title = args.title.trim();
  else params.title = singleLine(prompt).slice(0, 120);
  if (typeof args.purpose === 'string') params.purpose = args.purpose;
  if (typeof args.parentJobId === 'string') {
    params.parentJobRef = { sourceId: await sourceIdOf(gateway, ctx.sessionId, args.parentJobId), jobId: args.parentJobId };
  }
  if (typeof args.replacesJobId === 'string') {
    params.replacesJobRef = { sourceId: await sourceIdOf(gateway, ctx.sessionId, args.replacesJobId), jobId: args.replacesJobId };
  }
  const view = compact(await gateway.invoke('execution_submit', params));
  return {
    jobId: view.jobId, attemptId: view.attemptId, executionStatus: view.executionStatus, targetId: view.targetId ?? resolvedTargetId,
    traceId: view.traceId ?? view.jobId,
    ...(view.taskId ? { taskId: view.taskId } : {}),
    ...(view.sessionId ? { sessionId: view.sessionId } : {}),
    ...(view.isolation ? { isolation: view.isolation } : {}),
    ...(args.atomicTaskId !== undefined ? { atomicTaskId: args.atomicTaskId } : {}),
    ...(args.sandboxMode !== undefined ? { sandboxMode: args.sandboxMode } : {}),
    ...(args.isolation !== undefined ? { isolationMode: args.isolation } : {}),
    ...(args.isolationMerge !== undefined ? { isolationMergeMode: args.isolationMerge } : {}),
    ...(args.readOnlyPaths !== undefined ? { readOnlyPaths: args.readOnlyPaths } : {}),
  };
}

/**
 * The Todo dispatch path of `task_dispatch`. It resolves the target exactly like the traditional path
 * (including the fixed-role/fixed-cwd rule) and then calls `async_todo_dispatch`, so the whole
 * `execution_submit` preflight/routing/idempotency is reused instead of re-implemented.
 *
 * A caller `prompt` is forwarded as batch-level supplementary context (§6.2); the instruction of every
 * dispatch is the item `goal`, and the gateway folds the supplement into the compiled step goals.
 */
async function taskDispatchTodo(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (typeof args.parentJobId === 'string') {
    throw new Error('parentJobId is not accepted for a Todo dispatch: a todo job cannot be given a parent');
  }
  const { target, targetId } = await resolveTarget(gateway, typeof args.targetId === 'string' ? args.targetId : undefined);
  const resolvedTargetId = targetId!;
  const params: Record<string, unknown> = {
    originSessionId: ctx.sessionId, targetId: resolvedTargetId, initiatedBy: coach(ctx),
    clientRequestId: typeof args.clientRequestId === 'string' ? args.clientRequestId : `coordinator:${randomUUID()}`,
    ...(args.todo !== undefined ? { todo: args.todo } : { todos: args.todos }),
  };
  if (args.cwd !== undefined && !isFixedRole(target) && !target?.binding?.cwd) params.cwd = args.cwd;
  if (args.agentPreset !== undefined && !isFixedRole(target)) params.agentPreset = args.agentPreset;
  for (const key of ['sandboxMode', 'isolation', 'isolationMerge', 'readOnlyPaths', 'deliveryMode', 'routingRoleId', 'routingSlot', 'peerJobId', 'purpose'] as const) {
    if (args[key] !== undefined) params[key] = args[key];
  }
  // §6.2: a batch-level `prompt` is optional context, forwarded verbatim (never dropped, never required).
  if (typeof args.prompt === 'string' && args.prompt.trim()) params.prompt = args.prompt.trim();
  // Only the INLINE single form may name an atomic task: a board todo already froze its own.
  if (typeof args.atomicTaskId === 'string' && args.todo !== undefined) params.atomicTaskId = args.atomicTaskId;
  if (typeof args.title === 'string' && args.title.trim()) params.title = args.title.trim();
  if (typeof args.replacesJobId === 'string') params.replacesJobId = args.replacesJobId;
  const view = compact(await gateway.invoke('async_todo_dispatch', params));
  return {
    jobId: view.jobId, attemptId: view.attemptId, executionStatus: view.executionStatus, targetId: view.targetId ?? resolvedTargetId,
    traceId: view.traceId ?? view.jobId, boardRevision: view.boardRevision ?? 0,
    todoBindings: Array.isArray(view.todoBindings) ? view.todoBindings : [],
    ...(view.taskId ? { taskId: view.taskId } : {}),
    ...(view.sessionId ? { sessionId: view.sessionId } : {}),
    ...(view.isolation ? { isolation: view.isolation } : {}),
    ...(args.atomicTaskId !== undefined ? { atomicTaskId: args.atomicTaskId } : {}),
    ...(args.sandboxMode !== undefined ? { sandboxMode: args.sandboxMode } : {}),
    ...(args.isolation !== undefined ? { isolationMode: args.isolation } : {}),
    ...(args.isolationMerge !== undefined ? { isolationMergeMode: args.isolationMerge } : {}),
    ...(args.readOnlyPaths !== undefined ? { readOnlyPaths: args.readOnlyPaths } : {}),
  };
}

async function taskGet(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const includeAttempts = args.includeAttempts === true, includePrompt = args.includePrompt === true;
  const view = compact(await gateway.invoke('execution_get', { originSessionId: ctx.sessionId, jobId: args.jobId }));
  const result = compact(view.result);
  const acceptance = compact(view.businessAcceptance);
  const history = Array.isArray(view.acceptanceHistory) ? view.acceptanceHistory : [];
  const latestAcceptance = Object.keys(acceptance).length ? acceptance : (history.at(-1) as Record<string, unknown> | undefined);
  const resultMetadata = compact(view.resultMetadata);
  const attempts = Array.isArray(view.attempts) ? view.attempts : [];
  // Async Todo v1: a bound job answers with its plan too, so a coordinator never has to correlate ids by
  // hand. The lookup is best-effort: a missing board record must never fail a task read.
  const boundTodoIds = boundTodoIdsOf(view);
  let asyncTodo: Record<string, unknown> | undefined;
  if (boundTodoIds.length) {
    const todos: Record<string, unknown>[] = [];
    for (const todoId of boundTodoIds.slice(0, 5)) {
      try { todos.push(todoRow(compact(await gateway.invoke('async_todo_get', { originSessionId: ctx.sessionId, todoId })).item)); }
      catch { /* the job's own facts still answer the call */ }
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
    // One compact detail read per returned row fills the exact pending/receipt counters the list row promises.
    let detail: Record<string, unknown> = {};
    try { detail = compact(await gateway.invoke('execution_get', { originSessionId: ctx.sessionId, jobId: job.jobId })); }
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
  const view = compact(await gateway.invoke('execution_continue', {
    originSessionId: ctx.sessionId, jobId: args.jobId, input: { prompt: args.prompt },
    clientRequestId: typeof args.clientRequestId === 'string' ? args.clientRequestId : `coordinator:${randomUUID()}`,
    initiatedBy: coach(ctx), ...(args.deliveryMode !== undefined ? { deliveryMode: args.deliveryMode } : {}),
  }));
  return { jobId: view.jobId, attemptId: view.attemptId, executionStatus: view.executionStatus, traceId: view.traceId ?? view.jobId };
}

async function taskCancel(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const view = compact(await gateway.invoke('execution_cancel', {
    originSessionId: ctx.sessionId, jobId: args.jobId, ...(args.cascade !== undefined ? { cascade: args.cascade } : {}),
  }));
  return { jobId: view.jobId ?? args.jobId, executionStatus: view.executionStatus, cancelled: view.executionStatus === 'canceled' };
}

async function taskReview(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const requested = String(args.reviewStatus);
  // The gateway ledger records only accepted / changes_requested / pending. A `rejected` verdict is a
  // hard "not accepted", so it lands as changes_requested with the reason preserved in the note.
  const recorded = requested === 'rejected' ? 'changes_requested' : requested;
  const note = typeof args.note === 'string' ? args.note : '';
  const explicitTodoId = typeof args.todoId === 'string' ? args.todoId : undefined;
  // Async Todo v1 (§6.2): a VERTICAL queue is reviewed per item, through `async_todo_review`. The same
  // method is used when the caller explicitly names a `todoId` on a horizontal job (it then also records
  // the board-side review). Everything else keeps the ordinary coach acceptance path byte for byte.
  const jobView = compact(await gateway.invoke('execution_get', { originSessionId: ctx.sessionId, jobId: args.jobId }));
  const boundTodoIds = boundTodoIdsOf(jobView);
  if (typeof jobView.asyncTodoQueueId === 'string' || explicitTodoId !== undefined) {
    let todoId = explicitTodoId;
    if (todoId === undefined) {
      // Never guess inside a queue: an explicit todoId is required unless the job binds exactly one.
      if (boundTodoIds.length !== 1) {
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
    const view = compact(await gateway.invoke('execution_get', { originSessionId: ctx.sessionId, jobId: args.jobId }));
    const result = compact(view.result);
    attemptId ??= typeof view.currentAttemptId === 'string' ? view.currentAttemptId : undefined;
    resultRevision ??= typeof view.resultRevision === 'string' ? view.resultRevision : (typeof result.resultRevision === 'string' ? result.resultRevision : undefined);
    resultDigest ??= typeof view.resultDigest === 'string' ? view.resultDigest : (typeof result.resultDigest === 'string' ? result.resultDigest : undefined);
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

interface AtomicTaskSummaryRow { id: string; version: string; title?: string; summary?: string; taskDir: string; hasScriptGate: boolean; suggestedNextStepCount: number }

/** A safe, symlink-escaping atomic-task scan: a bad package is reported, never fatal. */
async function scanAtomicTasks(cwd: string | undefined): Promise<{ atomicTasks: AtomicTaskSummaryRow[]; invalidTasks: { taskDir: string; error: string }[] }> {
  const atomicTasks: AtomicTaskSummaryRow[] = [], invalidTasks: { taskDir: string; error: string }[] = [];
  if (!cwd) return { atomicTasks, invalidTasks };
  let base: string;
  try {
    // `.1agents/tasks` itself must resolve INSIDE the workspace: a symlinked tasks directory could
    // otherwise point anywhere on the host and be scanned as if it were this project's.
    const root = await realpath(cwd);
    if (!root) return { atomicTasks, invalidTasks };
    base = await realpath(join(root, '.1agents', 'tasks'));
    if (!(base === root || base.startsWith(`${root}${sep}`))) return { atomicTasks, invalidTasks };
  } catch { return { atomicTasks, invalidTasks }; }
  let entries;
  try { entries = await readdir(base, { withFileTypes: true }); }
  catch { return { atomicTasks, invalidTasks }; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue; // a symlinked task dir is never followed
    const taskDir = join(base, entry.name);
    try {
      // Containment check after resolving: a nested symlink must not escape the tasks root.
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

async function targetList(gateway: CoordinatorGateway, ctx: CoordinatorContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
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
  if (!ctx.workbench?.url) throw new Error('telemetry_read 需要已配置的工作台 URL（a2a.workbench.url）');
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
    } catch { /* a non-JSON error body keeps the status line */ }
    throw new Error(message);
  }
  if (format === 'markdown') return text;
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

function singleLine(value: string): string { return value.replace(/\s+/g, ' ').trim(); }

/** Run one coordinator tool and return its data object. Throws on any policy/validation failure. */
export async function runCoordinatorTool(
  gateway: CoordinatorGateway, ctx: CoordinatorContext, name: string, rawArgs: unknown,
): Promise<CoordinatorToolResult> {
  const validated = validateCoordinatorArguments(name, rawArgs);
  if ('error' in validated) throw new Error(validated.error);
  const args = validated.value;
  switch (name as CoordinatorToolName) {
    case 'task_dispatch': return taskDispatch(gateway, ctx, args);
    case 'task_get': return taskGet(gateway, ctx, args);
    case 'task_list': return taskList(gateway, ctx, args);
    case 'task_continue': return taskContinue(gateway, ctx, args);
    case 'task_cancel': return taskCancel(gateway, ctx, args);
    case 'task_review': return taskReview(gateway, ctx, args);
    case 'approval_list': return approvalList(gateway, ctx, args);
    case 'approval_answer': return approvalAnswer(gateway, ctx, args);
    case 'target_list': return targetList(gateway, ctx, args);
    case 'exemplar_capture': return exemplarCapture(gateway, ctx, args);
    case 'telemetry_read': return telemetryRead(ctx, args);
    case 'todo_list': return todoList(gateway, ctx, args);
    case 'todo_update': return todoUpdate(gateway, ctx, args);
    default: throw new Error(`Unknown coordinator tool: ${name}`);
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
