/** Human-readable projections of the execution ledger. Reading never dispatches or acknowledges work. */
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { BusinessAcceptance, JobRef, LedgerActor, LedgerAttempt, LedgerEvent, LedgerJob, LedgerState } from './ledger.js';
import type { Ticket } from './ticket.js';
import type { ReportReviewRun } from './report-review.js';
import type { PptDeliveryRun } from './ppt-delivery.js';
import { deliveryProgress } from './delivery-progress.js';
import type { HumanReviewRequest, HumanReviewStatus } from './human-review.js';
import { projectProcessRequest, type ProcessRequest } from './process-request.js';
import { describeTaskDevelopment, projectWorkbenchAgents, type AgentDraft, type AgentRelease, type AgentTaskRef, type ResidentAgentRef, type WorkbenchAgentRow } from './agent-registry.js';
import type { Handoff, HandoffConvention, LegalNext } from './handoff.js';
import { factSatisfied, type FactOperator } from './externals.js';
import type { BlockedReason, CompanionSessionRole, GateStage, JobCompanionSessions, StepRecord, StepStatus } from './step-orchestration.js';
import type { AtomicTaskGate, AtomicTaskOutcome, AtomicTaskReceipt, PublishedNextStep } from './atomic-task.js';
import {
  clipCodePoints, projectTodoLifecycle, redactTodoText, todoJobFactsOf, todoJobIsFinished, todoLiveLifecycle, todoSnapshotReadiness,
  type AsyncTodoBoard, type TodoItem, type TodoJobFacts, type TodoJobLookup, type TodoLifecycle,
} from './async-todo.js';
// S1 (a2a side): the read-only derived relation projection shared by the workbench routes and the
// A2A Todo API. It is a PURE, non-authoritative view of the current ledger bytes: it never writes and
// never enters a contract, a gate or an acceptance decision.
import {
  deriveTodoRelationProjection, derivedRowKey,
  type TodoDerivedRelationRow,
  type TodoDerivedRelationScope,
} from '../a2a/todo-relation-view.js';

export interface WorkbenchServiceInfo {
  kind: 'a2a' | 'gateway_workflow' | 'activepieces' | 'unknown';
  source: 'backend_run' | 'target_snapshot' | 'workflow_run' | 'unrecorded';
  host?: string; port?: number; locality?: 'loopback' | 'network'; connectionAlias?: string;
}
export interface WorkbenchExecution {
  kind: 'temporary' | 'resident' | 'workflow' | 'unknown'; targetId: string; targetName?: string;
  roleId?: string; agentPreset?: string; presetStatus: 'recorded' | 'host_default' | 'unknown' | 'not_applicable';
  service?: string; serviceInfo?: WorkbenchServiceInfo; provider?: string; connectionId?: string;
}
export interface AcpTaskSummary {
  sourceId: string; jobId: string; title: string; originSessionId: string; caseId?: string; parentJobRef?: JobRef;
  parentAttemptId?: string; purpose?: string; targetId: string; currentAttemptId: string;
  executionStatus: string; displayStatus: string; phase: string; createdAt: string | null; updatedAt: string;
  stale: boolean; reviewStatus?: HumanReviewStatus; pendingReviewId?: string; pendingProcessRequestId?: string; progressSummary: string;
  /** A handoff this task proposed that nobody has answered yet. */
  pendingHandoffId?: string;
  channel: 'trial' | 'formal' | 'standalone'; agentId?: string; agentName?: string; agentPhase?: 'developing' | 'published';
  inFlightAttemptIds: string[]; unresolvedAttemptIds: string[]; execution: WorkbenchExecution;
  /** The origin session's execution_review for the current result, if one was recorded. */
  businessAcceptance?: BusinessAcceptance;
  /** Tools the finished attempt asked for that nobody approved; its result may be incomplete. */
  blockedTools?: string[];
  /** The round failed and nothing else drives this task, so a person can send it another round from the workbench. */
  canContinue?: boolean;
  /** A finished top-level result with no conclusion yet and no review flow of its own, so a person can mark it read. */
  canAccept?: boolean;
  initiatedBy?: LedgerActor;
  /** Compact ticket lights for the task row. Absent when the job has no ticket. */
  ticketSummary?: TicketSummary;
  /** Current attempt's execution-host task and session identifiers, when recorded by the backend. */
  backendTaskId?: string;
  backendSessionId?: string;
  /**
   * Top-level execution rounds of this job: the initial submit, every explicit `continue`, and a
   * migrated legacy round. Internal `step_turn` / `queue_delivery` attempts are not continuation rounds.
   */
  attemptCount?: number;
  /** Operation of the current attempt, e.g. `submit`, `continue`, `step_turn`. */
  currentAttemptOperation?: string;
  /** Start of the current attempt (creation/prepare anchor); lets an active row restart its timer after continue. */
  currentAttemptStartedAt?: string;
  /** Multi-step progress: 1-based current step, total, status and gate/block facts. Absent on single-step legacy jobs. */
  stepProgress?: { currentIndex: number; total: number; currentStepId?: string; currentStepTitle?: string; currentStatus?: StepStatus; gateStage?: GateStage; blockedReason?: BlockedReason; blockedSessionRole?: CompanionSessionRole };
}
export interface TicketSummary {
  status: string; round: number; selfCheckDone: number; selfCheckTotal: number;
  openMust: number; openProposals: number; mismatches: number;
}
export interface WorkbenchStage { stage: string; name: string; status: string; planned: boolean; jobId?: string; attemptId?: string }
export interface WorkbenchProgress { stage: string; phase: string; stages: WorkbenchStage[]; completedStages: string[];
  remainingStages: string[]; executionElapsedMs?: number; humanWaitingMs?: number; updatedAt: string;
  availableResults?: ReturnType<typeof deliveryProgress>['availableResults'] }
export interface WorkbenchDependency { from: string; to?: string; kind: 'parent' | 'depends_on' | 'replaces' | 'handoff'; label: string; parentAttemptId?: string;
  handoffId?: string; status?: Handoff['status'] }
export type WorkbenchReview = HumanReviewRequest & { canReview: boolean; resumeStatus?: 'pending' | 'applied'; resumeError?: string };
export type WorkbenchProcessRequest = ProcessRequest & { canAnswer: boolean };
export type WorkbenchAttempt = Omit<LedgerAttempt, 'input' | 'targetSnapshot' | 'backendRunRef'> & { backendRunRef?: Record<string, string>; execution: WorkbenchExecution };
export interface AcpTaskDetail extends AcpTaskSummary {
  /** The first attempt's prompt: what the task was asked to do. Other input fields stay private. */
  description?: string;
  attempts: WorkbenchAttempt[]; children: AcpTaskSummary[]; ancestors: AcpTaskSummary[];
  progress: WorkbenchProgress; reviews: WorkbenchReview[]; processRequests: WorkbenchProcessRequest[]; events: LedgerEvent[]; dependencies: WorkbenchDependency[];
  /** Conventions that apply to this job. Unachieved ones are not drawn as edges. */
  legalNext?: LegalNext[];
  artifacts: { revision: string; digest?: string; artifacts: unknown[] }[];
  /** The job's ticket, cloned. Absent when this job has none. */
  ticket?: Ticket;
  /** Micro-DAG node records from the task work directory's `run-state.json`, when that file is readable. */
  workflowRun?: { nodes: unknown[] };
  /** Full multi-step orchestration state (steps, gate receipts, frozen artifacts, 3 companion sessions). Absent on single-step legacy jobs. */
  stepOrchestration?: { currentStepId?: string; steps: StepRecord[]; sessions?: JobCompanionSessions };
  /** Stage 1 atomic task receipt (only present on jobs dispatched with `input.atomicTaskId`). */
  atomicTaskReceipt?: AtomicTaskReceipt;
  /** Authoritative Stage 1 gate verdict (only present on jobs dispatched with `input.atomicTaskId`). */
  atomicTaskGate?: AtomicTaskGate;
  /** Progressive-disclosure next steps, populated only when the atomic task completed with gate passed. */
  suggestedNextSteps?: PublishedNextStep[];
}
export interface WorkbenchSource { ledger: LedgerState; runs: readonly PptDeliveryRun[]; reviews: readonly HumanReviewRequest[];
  reportRuns?: readonly ReportReviewRun[]; processRequests?: readonly ProcessRequest[]; actorId: string; allowedOrigins?: readonly string[]; now?: number;
  /** On-demand Stage 1 atomic task outcome lookup, invoked only when projecting a single task detail (`GET /workbench/tasks/:jobId`). */
  atomicTaskOutcome?: (attemptId: string, executionStatus: string) => AtomicTaskOutcome | undefined;
  /** Optional hot+cold Todo job facts lookup (defaults to hot `ledger.jobs` when omitted by unit tests). */
  todoJobLookup?: (originSessionId: string) => TodoJobLookup;
  /** Optional fallback lookup for an attempt's backend session ID when `backendRunRef.sessionId` was not recorded at accept time. */
  backendSessionIdForAttempt?: (attemptId: string) => string | undefined; }
export type { AgentDraft, AgentRelease, WorkbenchAgentRow };
export interface WorkbenchSnapshot { sourceId: string; tasks: AcpTaskSummary[]; details: Record<string, AcpTaskDetail> }
export interface WorkbenchListQuery { filter?: 'all' | 'pending' | 'working' | 'failed'; limit?: number; offset?: number }
const stageNames: Record<string, string> = { summary: '文稿生成', human_review: '人工审核', make: '设计制作', validate: '机器校验', review: '独立验收', finished: '交付完成' };
const purposeNames: Record<string, string> = { project_script: '文稿生成', ppt_production: '设计制作', independent_review: '独立验收' };
const terminal = new Set(['completed', 'failed', 'canceled', 'rejected']);
const stateDescriptions: Record<string, string> = { not_started: '等待开始执行。', submitted: '任务已提交，等待执行角色开始。', working: '执行角色正在处理任务。',
  input_required: '任务等待补充输入。', auth_required: '任务等待完成认证。', completed: '执行已完成，可查看产物和执行记录。',
  failed: '执行失败，请查看异常原因。', canceled: '任务已取消，已有产物与历史保留。', rejected: '执行请求未被接受。', unknown: '执行状态尚未确认，请核实执行宿主。' };
function runDescription(run: PptDeliveryRun): string {
  if (terminal.has(run.executionStatus)) return stateDescriptions[run.executionStatus]!;
  if (run.stage === 'make' && !run.currentChild && !run.pending) return '文字稿已确认，等待启动设计制作。';
  return ({ summary: '文稿作者正在生成或修订文字稿。', make: '制作角色正在根据确认的文字稿设计 PPT。', validate: '正在检查制作产物的文件与结构。',
    review: '独立验收角色正在核对事实和页面效果。', finished: '交付已完成，可查看最终产物。' })[run.stage];
}
/** The next hops this job may take, with the condition each one waits for. A threshold compares measured facts. */
export function legalNextForJob(ledger: LedgerState, job: LedgerJob): LegalNext[] {
  if (!job.caseId) return [];
  const attempt = ledger.attempts[job.currentAttemptId];
  const acceptance = [...(ledger.acceptances[job.jobId] ?? [])].reverse().find(item => item.attemptId === job.currentAttemptId && item.resultDigest === attempt?.result?.resultDigest && item.resultRevision === attempt?.result?.resultRevision);
  const closed = ledger.tickets?.[job.jobId]?.status === 'closed';
  const facts = (ledger.facts ?? []).filter(item => item.originSessionId === job.originSessionId && item.caseId === job.caseId)
    .map(item => ({ metric: item.metric, value: item.value }));
  const applies = (rule: HandoffConvention) => rule.originSessionId === job.originSessionId && rule.caseId === job.caseId
    && (!rule.fromPurpose || rule.fromPurpose === job.purpose) && (!rule.fromTargetId || rule.fromTargetId === job.targetId) && rule.toTargetId !== job.targetId;
  return (ledger.conventions ?? []).filter(applies).map(rule => ({
    conventionId: rule.conventionId, toTargetId: rule.toTargetId, purpose: rule.toPurpose, requireHuman: rule.requireHuman, when: rule.when,
    achieved: rule.when === 'ticket_closed' ? Boolean(closed)
      : rule.when === 'fact_reached' ? Boolean(rule.condition && facts.some(fact => fact.metric === rule.condition!.metric
        && factSatisfied(fact.value, rule.condition!.operator as FactOperator, rule.condition!.value)))
      : acceptance?.reviewStatus === 'accepted' && attempt?.result?.resultAvailable === true,
  }));
}
function byNewest<T extends { updatedAt: string }>(items: T[]): T[] { return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }
function latestReview(reviews: readonly HumanReviewRequest[], job: LedgerJob): HumanReviewRequest | undefined {
  return byNewest(reviews.filter(r => r.jobId === job.jobId && r.attemptId === job.currentAttemptId).map(r => structuredClone(r)).reverse())[0];
}
function metadataText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text && text.length <= 512 && !/[\u0000-\u001f\u007f]/.test(text) ? text : undefined;
}
function metadataObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function serviceEndpoint(value: unknown): Pick<WorkbenchServiceInfo, 'host' | 'port' | 'locality'> | undefined {
  if (typeof value !== 'string' || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    const host = metadataText(url.hostname.replace(/^\[|\]$/g, ''));
    if (!host) return undefined;
    const locality = host === 'localhost' || host === '::1' || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host) ? 'loopback' : 'network';
    return { host, port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80, locality };
  } catch { return undefined; }
}
/** Separate a connection alias from the service this attempt was recorded against. */
function serviceView(attempt: LedgerAttempt | undefined, snapshot: Record<string, unknown>, binding: Record<string, unknown>, workflow: boolean): WorkbenchServiceInfo {
  const backend = attempt?.backendRunRef;
  const connectionAlias = metadataText(backend?.remote) ?? metadataText(snapshot.remote);
  const alias = connectionAlias ? { connectionAlias } : {};
  const recordedWorkflow = workflow || backend?.provider === 'report_review' || backend?.provider === 'resident_role' && Boolean(metadataText(backend.runId));
  if (recordedWorkflow || binding.driver === 'ppt_delivery') return { kind: 'gateway_workflow', source: recordedWorkflow ? 'workflow_run' : 'target_snapshot', ...alias };
  const provider = metadataText(backend?.provider) ?? metadataText(snapshot.provider) ?? metadataText(attempt?.provider);
  const kind: WorkbenchServiceInfo['kind'] = provider === 'a2a' ? 'a2a' : provider === 'activepieces' ? 'activepieces' : 'unknown';
  const actual = serviceEndpoint(backend?.endpoint), configured = serviceEndpoint(snapshot.endpoint);
  return { kind, source: actual ? 'backend_run' : configured ? 'target_snapshot' : 'unrecorded', ...(actual ?? configured), ...alias };
}
/** Historical identities come only from this execution's frozen facts, never today's target directory. */
function executionView(attempt: LedgerAttempt | undefined, targetId: string, workflow = false): WorkbenchExecution {
  const snapshot: Record<string, unknown> = attempt?.targetSnapshot ?? {}, binding = metadataObject(snapshot.binding);
  const serviceInfo = serviceView(attempt, snapshot, binding, workflow);
  const snapshotRole = metadataText(snapshot.roleId), bindingRole = metadataText(binding.roleId);
  const roleConflict = Boolean(snapshotRole && bindingRole && snapshotRole !== bindingRole);
  const roleId = roleConflict ? undefined : snapshotRole ?? bindingRole;
  const hasRole = Boolean(snapshotRole || bindingRole);
  const targetKind = metadataText(snapshot.targetKind);
  let kind: WorkbenchExecution['kind'] = 'unknown';
  if (serviceInfo.kind === 'gateway_workflow' || targetKind === 'workflow') kind = 'workflow';
  else if (roleConflict || targetKind === 'agent_host' && hasRole) kind = 'unknown';
  else if (targetKind === 'resident_agent' || hasRole) kind = 'resident';
  else if (targetKind === 'agent_host' || targetId.startsWith('host:')) kind = 'temporary';
  const snapshotPreset = metadataText(snapshot.agentPreset), bindingPreset = metadataText(binding.agentPreset);
  const presetConflict = Boolean(snapshotPreset && bindingPreset && snapshotPreset !== bindingPreset);
  const presetUnusable = snapshot.agentPreset !== undefined && !snapshotPreset || binding.agentPreset !== undefined && !bindingPreset;
  const hasFrozenTarget = Boolean(attempt && metadataText(snapshot.targetId) === targetId);
  const agentPreset = kind === 'workflow' || presetConflict ? undefined : snapshotPreset ?? bindingPreset;
  const presetStatus: WorkbenchExecution['presetStatus'] = kind === 'workflow' ? 'not_applicable'
    : agentPreset ? 'recorded' : kind === 'temporary' && hasFrozenTarget && !presetConflict && !presetUnusable && snapshot.historicalConfigUnknown !== true ? 'host_default' : 'unknown';
  const targetName = metadataText(snapshot.targetName), service = metadataText(snapshot.remote) ?? metadataText(attempt?.backendRunRef?.remote);
  const provider = metadataText(snapshot.provider) ?? metadataText(attempt?.provider) ?? metadataText(attempt?.backendRunRef?.provider);
  const connectionId = metadataText(snapshot.connectionId) ?? metadataText(attempt?.connectionId);
  return { kind, targetId: metadataText(targetId) ?? '', presetStatus, serviceInfo,
    ...(targetName ? { targetName } : {}), ...(roleId ? { roleId } : {}), ...(agentPreset ? { agentPreset } : {}),
    ...(service ? { service } : {}), ...(provider ? { provider } : {}), ...(connectionId ? { connectionId } : {}) };
}
function safeArtifact(input: unknown): unknown | undefined {
  if (typeof input === 'string') { try { const url = new URL(input); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? input : undefined; } catch { return undefined; } }
  if (!input || typeof input !== 'object') return undefined;
  const value = input as Record<string, unknown>;
  // Path-only artifacts (no url) are listed by name/path without a link; a present but unsafe url is still dropped.
  if (value.url !== undefined ? typeof value.url !== 'string' || !safeArtifact(value.url) : typeof value.path !== 'string') return undefined;
  const result: Record<string, unknown> = value.url !== undefined ? { url: value.url } : {};
  for (const key of ['name', 'path', 'mediaType', 'size', 'sha256']) if (['string', 'number'].includes(typeof value[key])) result[key] = value[key];
  return result;
}
function attemptView(attempt: LedgerAttempt, workflow = false): WorkbenchAttempt {
  const { input: _input, targetSnapshot: _snapshot, backendRunRef, ...view } = structuredClone(attempt);
  const refs: Record<string, string> = {};
  for (const key of ['provider', 'remote', 'taskId', 'contextId', 'sessionId', 'flowRunId', 'runId']) if (typeof backendRunRef?.[key] === 'string') refs[key] = backendRunRef[key];
  for (const result of [view.result, ...view.resultHistory ?? []]) if (result) {
    result.artifactLinks = result.artifactLinks.map(safeArtifact).filter(item => item !== undefined);
    if (result.resultArtifacts) result.resultArtifacts = result.resultArtifacts.map(safeArtifact).filter(item => item !== undefined);
    delete result.structuredResultRef;
  }
  return { ...view, ...(Object.keys(refs).length ? { backendRunRef: refs } : {}), execution: executionView(attempt, attempt.targetId, workflow) };
}
function eventView(event: LedgerEvent): LedgerEvent {
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !/token|password|secret|authorization|apiKey|input|prompt|endpoint/i.test(key)).map(([key, item]) => [key, clean(item)]));
    return value;
  };
  return { ...structuredClone(event), ...(event.data === undefined ? {} : { data: clean(event.data) }) };
}
function progress(job: LedgerJob, run: PptDeliveryRun | undefined, reviews: readonly HumanReviewRequest[], attempt: LedgerAttempt | undefined, now: number): WorkbenchProgress {
  if (!run) {
    const name = purposeNames[job.purpose ?? ''] ?? '任务执行', status = attempt?.executionStatus ?? job.executionStatus;
    return { stage: job.purpose ?? 'execution', phase: attempt?.phase ?? '', stages: [{ stage: job.purpose ?? 'execution', name, status, planned: false, jobId: job.jobId, attemptId: job.currentAttemptId }],
      completedStages: status === 'completed' ? [name] : [], remainingStages: status === 'completed' ? [] : [name], updatedAt: job.updatedAt };
  }
  const review = latestReview(reviews, job), latest = (purpose: string) => [...run.children].reverse().find(child => child.purpose === purpose);
  const script = latest('project_script'), maker = latest('ppt_production'), reviewer = latest('independent_review');
  const stage = (key: string, child: typeof script, status?: string): WorkbenchStage => ({ stage: key, name: stageNames[key]!, status: status ?? child?.child.executionStatus ?? 'not_started',
    planned: !child, ...(child ? { jobId: child.child.jobId, attemptId: child.child.attemptId } : {}) });
  const stages: WorkbenchStage[] = [stage('summary', script)];
  const human = run as PptDeliveryRun & { humanWaitStartedAt?: string; humanWaitingMs?: number };
  const requireReview = (run.policy as PptDeliveryRun['policy'] & { requireHumanReview?: boolean }).requireHumanReview;
  if (review || requireReview) stages.push({ stage: 'human_review', name: stageNames.human_review!, status: review?.status ?? 'not_started', planned: !review, jobId: job.jobId, attemptId: job.currentAttemptId });
  stages.push(stage('make', maker), { stage: 'validate', name: stageNames.validate!, status: run.validation ? 'completed' : run.stage === 'validate' ? run.executionStatus : 'not_started', planned: !run.validation && run.stage !== 'validate' },
    stage('review', reviewer, run.review?.verdict === 'passed' ? 'completed' : run.review?.verdict === 'changes_requested' ? 'changes_requested' : reviewer?.child.executionStatus));
  const complete = (s: WorkbenchStage) => ['completed', 'approved'].includes(s.status);
  return { stage: review?.status === 'pending' && !terminal.has(job.executionStatus) && !terminal.has(run.executionStatus) ? 'human_review' : run.stage, phase: run.phase, stages,
    completedStages: stages.filter(complete).map(s => s.name), remainingStages: stages.filter(s => !complete(s)).map(s => s.name),
    executionElapsedMs: run.metrics.elapsedMs, humanWaitingMs: (human.humanWaitingMs ?? 0) + (human.humanWaitStartedAt && Number.isFinite(Date.parse(human.humanWaitStartedAt)) ? Math.max(0, now - Date.parse(human.humanWaitStartedAt)) : 0),
    availableResults: deliveryProgress(run).availableResults, updatedAt: run.updatedAt };
}
function pendingProcessRequest(requests: readonly ProcessRequest[], job: LedgerJob, now: number): ProcessRequest | undefined {
  return requests.filter(request => request.jobId === job.jobId && request.attemptId === job.currentAttemptId)
    .map(request => projectProcessRequest(request, now)).filter(request => request.status === 'pending')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}
/** Same rule as the ledger view: acceptance counts only for the current completed result revision and digest. */
function currentAcceptance(job: LedgerJob, ledger: LedgerState): BusinessAcceptance | undefined {
  const attempt = ledger.attempts[job.currentAttemptId], result = attempt?.result;
  if (attempt?.executionStatus !== 'completed' || !result?.resultAvailable) return undefined;
  return (ledger.acceptances[job.jobId] ?? []).findLast(item => item.attemptId === attempt.attemptId
    && item.resultRevision === result.resultRevision && item.resultDigest === result.resultDigest);
}
/** A tool is blocked when its latest request was not approved; an agent's retry that a person allowed clears it. */
function blockedTools(requests: readonly ProcessRequest[], job: LedgerJob, now: number): string[] {
  if (job.executionStatus !== 'completed') return [];
  const latest = new Map<string, ProcessRequest>();
  for (const request of requests.filter(request => request.kind === 'permission' && request.jobId === job.jobId && request.attemptId === job.currentAttemptId)
    .map(request => projectProcessRequest(request, now)).sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    latest.set(JSON.stringify([request.toolTitle ?? '', request.toolDetail ?? '']), request);
  }
  return [...latest.values()].filter(request => request.answer?.outcome !== 'approved')
    .map(request => request.toolTitle ?? '').filter((name, index, all) => name && all.indexOf(name) === index);
}
function summarizeTicket(ticket: Ticket | undefined): TicketSummary | undefined {
  if (!ticket) return;
  const checks = ticket.selfChecks ?? [];
  return {
    status: ticket.status, round: ticket.round,
    selfCheckDone: checks.filter(check => check.state === 'pass' || check.state === 'na').length,
    selfCheckTotal: checks.length,
    openMust: ticket.items.filter(item => item.severity === 'must' && (item.state === 'open' || item.state === 'reopened')).length,
    openProposals: ticket.proposals.filter(proposal => proposal.state === 'open').length,
    mismatches: ticket.items.filter(item => item.crossCheck).length,
  };
}

/**
 * The index of the job's "current" step, shared by the workbench projection and the gateway's step-level
 * `progress` subscriber event so both name the same k/N. Preference order: the explicit `currentStepId`,
 * then the first active step (`running` / `checking` / `awaiting_approval` / `blocked`), then the first
 * step that has not yet finished (`passed` / `canceled`), and finally the last step (0 for an empty list).
 */
export function resolveActiveStepIndex(
  steps: readonly { stepId: string; status: StepStatus }[],
  currentStepId?: string,
): number {
  if (!steps.length) return 0;
  if (currentStepId) {
    const explicit = steps.findIndex(step => step.stepId === currentStepId);
    if (explicit >= 0) return explicit;
  }
  const active = steps.findIndex(step => ['running', 'checking', 'awaiting_approval', 'blocked'].includes(step.status));
  if (active >= 0) return active;
  const pending = steps.findIndex(step => step.status !== 'passed' && step.status !== 'canceled');
  if (pending >= 0) return pending;
  return steps.length - 1;
}

/** The next-step progress facts for a multi-step job, focused on the current active step (1-based index). */
function stepProgressOf(job: LedgerJob): NonNullable<AcpTaskSummary['stepProgress']> {
  const steps = job.steps!;
  const total = steps.length;
  const index = resolveActiveStepIndex(steps, job.currentStepId);
  const current = steps[index]!;
  return {
    currentIndex: index + 1, total,
    ...(current.stepId ? { currentStepId: current.stepId } : {}),
    ...(current.title ? { currentStepTitle: current.title } : {}),
    currentStatus: current.status,
    ...(current.gateStage ? { gateStage: current.gateStage } : {}),
    ...(current.blockedReason ? { blockedReason: current.blockedReason } : {}),
    ...(current.blockedSessionRole ? { blockedSessionRole: current.blockedSessionRole } : {}),
  };
}

/** `run-state.json` beside the ticket export. A missing, huge, or non-file path is omitted rather than failing the projection. */
function workflowRunOf(ticket: Ticket | undefined): { nodes: unknown[] } | undefined {
  const exportPath = ticket?.exportPath;
  if (!exportPath || !path.isAbsolute(exportPath)) return;
  const file = path.join(path.dirname(exportPath), 'run-state.json');
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1_048_576) return;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { nodes?: unknown };
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.nodes)) return;
    return { nodes: parsed.nodes };
  } catch { return; }
}

function summary(job: LedgerJob, run: PptDeliveryRun | undefined, reviews: readonly HumanReviewRequest[], ledger: LedgerState, actorId: string, requests: readonly ProcessRequest[], now: number, backendSessionIdForAttempt?: (attemptId: string) => string | undefined, attemptsForJob?: readonly LedgerAttempt[]): AcpTaskSummary {
  const attempt = ledger.attempts[job.currentAttemptId], review = latestReview(reviews, job), pending = review?.status === 'pending' && !terminal.has(job.executionStatus) && (!run || !terminal.has(run.executionStatus));
  const pendingRequest = terminal.has(job.executionStatus) ? undefined : pendingProcessRequest(requests, job, now);
  const awaitingResume = review?.resume?.status === 'pending' && !terminal.has(job.executionStatus);
  const resumeError = awaitingResume ? run?.diagnostics?.findLast(item => item.startsWith('Human continuation deferred:')) : undefined;
  const acceptance = currentAcceptance(job, ledger), blocked = blockedTools(requests, job, now);
  const toolBlocked = blocked.length > 0 && acceptance?.reviewStatus !== 'accepted';
  const unwatched = attempt?.unwatched && !terminal.has(job.executionStatus) ? attempt.unwatched : undefined;
  const displayStatus = toolBlocked ? 'tool_blocked' : pending || pendingRequest ? 'awaiting_human' : unwatched ? 'unwatched' : awaitingResume && !resumeError ? 'resuming' : review?.status === 'changes_requested' && !terminal.has(job.executionStatus) ? 'changes_requested' : job.executionStatus;
  const phase = pending ? 'human_review' : pendingRequest ? 'process_request' : awaitingResume ? 'human_resume' : run?.phase ?? attempt?.phase ?? job.purpose ?? '';
  const progressSummary = pending ? `${review.title}已形成，等待确认 ${review.revision}；通过后开始设计制作。`
    : pendingRequest ? (pendingRequest.kind === 'plan' ? '计划待批准，请在过程请求里提交。' : pendingRequest.kind === 'permission' ? `工具「${pendingRequest.toolTitle}」待批准，请在过程请求里提交。` : '有待回答的问题，请在过程请求里提交。')
    : awaitingResume ? resumeError ? `决定已保存，继续执行受阻：${resumeError.slice('Human continuation deferred:'.length).trim()}` : '本版决定已保存，等待系统继续处理。'
    : review?.status === 'changes_requested' && !terminal.has(job.executionStatus) ? run?.summaryRevisionPending ? '修改意见已保存，正在提交原作者。' : '修改意见已提交原作者，等待新版本。'
    : toolBlocked ? `执行已结束，但有 ${blocked.length} 个工具调用未获批准，结果可能不完整，请核对后再验收。`
    : unwatched ? `发起方在 ${unwatched.at} 停止等待（${unwatched.reason}）。任务可能仍在执行或已经结束，请重新查询执行宿主。`
    : attempt?.diagnostic || (run ? runDescription(run) : attempt?.result?.resultSummary || stateDescriptions[job.executionStatus] || '等待同步执行进展。');
  const execution = executionView(attempt, job.targetId, Boolean(run));
  const development = describeTaskDevelopment(attempt?.targetSnapshot?.development, { targetId: job.targetId, resident: execution.kind === 'resident', residentName: execution.targetName });
  const pendingHandoff = (ledger.handoffs ?? []).find(item => item.fromJobId === job.jobId && item.status === 'proposed');
  const ticketSummary = summarizeTicket(ledger.tickets?.[job.jobId]);
  const backendTaskId = metadataText(attempt?.backendRunRef?.taskId);
  const backendSessionId = metadataText(attempt?.backendRunRef?.sessionId) ?? metadataText(backendSessionIdForAttempt?.(job.currentAttemptId));
  const jobAttempts = attemptsForJob ?? Object.values(ledger.attempts).filter(item => item.jobId === job.jobId);
  const roundAttempts = jobAttempts.filter(item => item.operation === 'submit' || item.operation === 'continue' || item.operation === 'legacy_import');
  const attemptCount = Math.max(1, roundAttempts.length);
  const currentAttemptStartedAt = attempt?.createdAt ?? attempt?.timing?.preparedAt ?? undefined;
  return { sourceId: job.sourceId, jobId: job.jobId, title: job.title ?? `${purposeNames[job.purpose ?? ''] ?? '执行任务'} ${job.jobId.slice(0, 8)}`,
    channel: development.channel, ...(development.agentId ? { agentId: development.agentId, agentName: development.name, agentPhase: development.phase } : {}),
    originSessionId: job.originSessionId, ...(job.caseId ? { caseId: job.caseId } : {}), ...(job.parentJobRef ? { parentJobRef: job.parentJobRef } : {}), ...(job.parentAttemptId ? { parentAttemptId: job.parentAttemptId } : {}),
    ...(job.purpose ? { purpose: job.purpose } : {}), targetId: job.targetId, currentAttemptId: job.currentAttemptId, executionStatus: job.executionStatus, displayStatus, phase,
    createdAt: job.createdAt, updatedAt: [job.updatedAt, review?.updatedAt, pendingRequest?.updatedAt].filter((value): value is string => Boolean(value)).sort().at(-1)!, stale: attempt?.stale ?? true,
    inFlightAttemptIds: [...job.inFlightAttemptIds], unresolvedAttemptIds: [...job.unresolvedAttemptIds], execution,
    ...(review ? { reviewStatus: review.status } : {}), ...(pending && review.reviewerId === actorId ? { pendingReviewId: review.reviewId } : {}),
    ...(pendingRequest ? { pendingProcessRequestId: pendingRequest.requestId } : {}), progressSummary,
    ...(pendingHandoff ? { pendingHandoffId: pendingHandoff.handoffId } : {}),
    ...(acceptance ? { businessAcceptance: structuredClone(acceptance) } : {}), ...(blocked.length ? { blockedTools: blocked } : {}),
    ...(job.executionStatus === 'failed' && !run && !job.parentJobRef && !job.unresolvedAttemptIds.length ? { canContinue: true } : {}),
    ...(job.executionStatus === 'completed' && !run && !job.parentJobRef && !acceptance && attempt?.result?.resultAvailable && attempt.result.resultRevision && attempt.result.resultDigest ? { canAccept: true } : {}),
    ...(job.initiatedBy ? { initiatedBy: job.initiatedBy } : {}), ...(ticketSummary ? { ticketSummary } : {}),
    ...(backendTaskId ? { backendTaskId } : {}), ...(backendSessionId ? { backendSessionId } : {}),
    attemptCount, ...(attempt?.operation ? { currentAttemptOperation: attempt.operation } : {}),
    ...(currentAttemptStartedAt ? { currentAttemptStartedAt } : {}),
    ...(job.steps?.length ? { stepProgress: stepProgressOf(job) } : {}) };
}
function bubbleProcessWait(summaries: Map<string, AcpTaskSummary>, childrenByParent: Map<string, LedgerJob[]>): void {
  const tasks = [...summaries.values()];
  for (let depth = 0; depth < 5; depth++) {
    let changed = false;
    for (const task of tasks) {
      if (task.pendingReviewId || task.pendingProcessRequestId || terminal.has(task.executionStatus)) continue;
      const child = (childrenByParent.get(task.jobId) ?? [])
        .map(item => summaries.get(item.jobId))
        .filter((item): item is AcpTaskSummary => Boolean(item?.pendingProcessRequestId))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (!child?.pendingProcessRequestId) continue;
      task.pendingProcessRequestId = child.pendingProcessRequestId;
      if (!['awaiting_human', 'resuming', 'changes_requested'].includes(task.displayStatus)) {
        task.displayStatus = 'awaiting_human'; task.phase = 'process_request'; task.progressSummary = child.progressSummary;
        if (child.updatedAt > task.updatedAt) task.updatedAt = child.updatedAt;
      }
      changed = true;
    }
    if (!changed) break;
  }
}

// -------------------------------------------------------------------------------------------------
// One-shot linear indexes over a WorkbenchSource.
//
// Every projection below snapshots the source ONCE into O(1)/O(1)-amortised lookups, so a page read
// is O(J + A + E) instead of the old O(J×(A+E)) + O(J²) quadratic scans. Nothing here mutates the
// ledger state or hands a caller a reference into it.
// -------------------------------------------------------------------------------------------------
export interface WorkbenchIndex {
  jobs: LedgerJob[];
  jobsById: Map<string, LedgerJob>;
  /** Integer position of each job in `jobs`, so callers can restore global order in O(1) per lookup. */
  orderById: Map<string, number>;
  visible: Set<string>;
  runsByJobAttempt: Map<string, PptDeliveryRun>;
  runAttempts: Set<string>;
  attemptsByJob: Map<string, LedgerAttempt[]>;
  eventsByJob: Map<string, LedgerEvent[]>;
  childrenByParent: Map<string, LedgerJob[]>;
  handoffsByFromJob: Map<string, Handoff[]>;
  reviewsByJob: Map<string, HumanReviewRequest[]>;
  reviewsByAuthorJob: Map<string, HumanReviewRequest[]>;
  reviewOrder: Map<HumanReviewRequest, number>;
  processRequestsByJob: Map<string, ProcessRequest[]>;
}
function attemptKey(jobId: string, attemptId: string): string { return `${jobId}\u0000${attemptId}`; }
function pushInto<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}
/** Snapshot the ledger, runs, reviews, requests and report runs into linear indexes exactly once. */
export function indexWorkbenchSource(source: WorkbenchSource, options: { includeEvents?: boolean } = {}): WorkbenchIndex {
  const { ledger } = source;
  const includeEvents = options.includeEvents !== false;
  const allowed = source.allowedOrigins ? new Set(source.allowedOrigins) : undefined;
  const jobs = Object.values(ledger.jobs).filter(job => !allowed || allowed.has(job.originSessionId));
  const jobsById = new Map(jobs.map(job => [job.jobId, job]));
  const orderById = new Map(jobs.map((job, order) => [job.jobId, order]));
  const visible = new Set(jobs.map(job => job.jobId));
  const runsByJobAttempt = new Map<string, PptDeliveryRun>();
  const runAttempts = new Set<string>();
  for (const run of source.runs) {
    const key = attemptKey(run.jobId, run.attemptId);
    if (!runsByJobAttempt.has(key)) runsByJobAttempt.set(key, run);
    runAttempts.add(key);
  }
  const attemptsByJob = new Map<string, LedgerAttempt[]>();
  for (const attempt of Object.values(ledger.attempts)) pushInto(attemptsByJob, attempt.jobId, attempt);
  const eventsByJob = new Map<string, LedgerEvent[]>();
  if (includeEvents) {
    for (const event of ledger.events) pushInto(eventsByJob, event.jobId, event);
  }
  const childrenByParent = new Map<string, LedgerJob[]>();
  for (const job of jobs) if (job.parentJobRef?.jobId) pushInto(childrenByParent, job.parentJobRef.jobId, job);
  const handoffsByFromJob = new Map<string, Handoff[]>();
  for (const handoff of ledger.handoffs ?? []) pushInto(handoffsByFromJob, handoff.fromJobId, handoff);
  const reviewsByJob = new Map<string, HumanReviewRequest[]>();
  const reviewsByAuthorJob = new Map<string, HumanReviewRequest[]>();
  const reviewOrder = new Map<HumanReviewRequest, number>();
  source.reviews.forEach((review, order) => {
    reviewOrder.set(review, order);
    pushInto(reviewsByJob, review.jobId, review);
    if (review.authorJobId) pushInto(reviewsByAuthorJob, review.authorJobId, review);
  });
  const processRequestsByJob = new Map<string, ProcessRequest[]>();
  for (const request of source.processRequests ?? []) pushInto(processRequestsByJob, request.jobId, request);
  return { jobs, jobsById, orderById, visible, runsByJobAttempt, runAttempts, attemptsByJob, eventsByJob, childrenByParent,
    handoffsByFromJob, reviewsByJob, reviewsByAuthorJob, reviewOrder, processRequestsByJob };
}
/** Reviews this job owns directly or authored for a visible child, in the original source order. */
function ownReviewsFor(index: WorkbenchIndex, jobId: string, visible: ReadonlySet<string>): HumanReviewRequest[] {
  const direct = index.reviewsByJob.get(jobId), authored = index.reviewsByAuthorJob.get(jobId);
  if (!direct && !authored) return [];
  const seen = new Set<HumanReviewRequest>(), out: HumanReviewRequest[] = [];
  for (const review of [...(direct ?? []), ...(authored ?? [])]) {
    if (seen.has(review)) continue;
    if (review.jobId === jobId || (review.authorJobId === jobId && visible.has(review.jobId))) { seen.add(review); out.push(review); }
  }
  return out.sort((a, b) => index.reviewOrder.get(a)! - index.reviewOrder.get(b)!);
}
/** Build one summary per visible job, then bubble process-wait state up through each parent chain. */
function projectSummaryMap(source: WorkbenchSource, index: WorkbenchIndex, now: number): Map<string, AcpTaskSummary> {
  const summaries = new Map<string, AcpTaskSummary>();
  for (const job of index.jobs) {
    summaries.set(job.jobId, summary(job, index.runsByJobAttempt.get(attemptKey(job.jobId, job.currentAttemptId)),
      index.reviewsByJob.get(job.jobId) ?? [], source.ledger, source.actorId, index.processRequestsByJob.get(job.jobId) ?? [], now, source.backendSessionIdForAttempt,
      index.attemptsByJob.get(job.jobId) ?? []));
  }
  bubbleProcessWait(summaries, index.childrenByParent);
  applyReportSummaryOverrides(source, summaries);
  return summaries;
}
/** A report review owns its task's progress text and blocks the generic continue/accept affordances. */
function applyReportSummaryOverrides(source: WorkbenchSource, summaries: Map<string, AcpTaskSummary>): void {
  for (const report of source.reportRuns ?? []) {
    const task = summaries.get(report.jobId);
    if (!task || task.currentAttemptId !== report.attemptId) continue;
    delete task.canContinue; delete task.canAccept;
    if (!task.pendingProcessRequestId) task.progressSummary = report.resultSummary ?? '临时智能体正在分析项目，输出报告后进行文件检查与人工最终确认。';
  }
}

/** The artifacts a job's current run (or its attempts, when it is not a delivery run) exposes. */
function computeArtifacts(run: PptDeliveryRun | undefined, attempts: WorkbenchAttempt[]): AcpTaskDetail['artifacts'] {
  const artifacts: AcpTaskDetail['artifacts'] = [];
  for (const item of [...(run?.artifactHistory ?? []), ...(run?.validation ? [{ revision: run.revision, validation: run.validation }] : [])]) {
    if (!artifacts.some(a => a.revision === `revision-${item.revision}` && a.digest === item.validation.artifactDigest)) artifacts.push({ revision: `revision-${item.revision}`, digest: item.validation.artifactDigest, artifacts: item.validation.artifacts.map(safeArtifact).filter(a => a !== undefined) });
  }
  if (!run) for (const attempt of attempts) {
    const pathOnly = (attempt.result?.resultArtifacts ?? []).filter(item => !(item as { url?: string }).url);
    const links = [...(attempt.result?.artifactLinks ?? []), ...pathOnly];
    if (links.length) artifacts.push({ revision: attempt.result!.resultRevision ?? attempt.attemptId, digest: attempt.result!.resultDigest, artifacts: links });
  }
  return artifacts;
}
/** The artifacts for exactly one job, without building its full detail (used by the on-demand case view). */
export function projectTaskArtifacts(source: WorkbenchSource, jobId: string, index?: WorkbenchIndex): AcpTaskDetail['artifacts'] {
  const idx = index ?? indexWorkbenchSource(source);
  const job = idx.jobsById.get(jobId);
  if (!job) return [];
  const run = idx.runsByJobAttempt.get(attemptKey(jobId, job.currentAttemptId));
  const attempts = run ? [] : (idx.attemptsByJob.get(jobId) ?? []).map(attempt => attemptView(attempt, idx.runAttempts.has(attemptKey(jobId, attempt.attemptId))));
  return computeArtifacts(run, attempts);
}
/** Project one summary + full detail for a single job from the indexes and pre-bubbled summaries. */
function buildTaskDetail(job: LedgerJob, ctx: DetailContext): AcpTaskDetail {
  const { source, ledger, actorId, now, index, summaries, visible } = ctx;
  const run = index.runsByJobAttempt.get(attemptKey(job.jobId, job.currentAttemptId));
  const ownReviews = ownReviewsFor(index, job.jobId, visible);
  const ancestors: AcpTaskSummary[] = [], visited = new Set([job.jobId]); let parent = job.parentJobRef;
  while (parent?.sourceId === ledger.sourceId && visible.has(parent.jobId) && !visited.has(parent.jobId)) {
    visited.add(parent.jobId); ancestors.unshift(summaries.get(parent.jobId)!); parent = ledger.jobs[parent.jobId]?.parentJobRef;
  }
  const rawChildren = index.childrenByParent.get(job.jobId) ?? [];
  const children = rawChildren.filter(child => child.parentJobRef?.sourceId === ledger.sourceId).map(child => summaries.get(child.jobId)!);
  const dependencies: WorkbenchDependency[] = children.map(child => ({ from: job.jobId, to: child.jobId, kind: 'parent', label: '子任务', parentAttemptId: child.parentAttemptId }));
  if (job.parentJobRef?.sourceId === ledger.sourceId && visible.has(job.parentJobRef.jobId)) dependencies.unshift({ from: job.parentJobRef.jobId, to: job.jobId, kind: 'parent', label: '子任务', parentAttemptId: job.parentAttemptId });
  // `replaces` edges must appear in the same global job order as the base snapshot, even if a child happens to
  // sit before its parent in the ledger's insertion order. Sorting by the recorded integer position restores the
  // exact subsequence of index.jobs while keeping the scan at O(deg).
  const relatedOrder = (value: LedgerJob) => index.orderById.get(value.jobId) ?? Number.MAX_SAFE_INTEGER;
  for (const related of [job, ...rawChildren].sort((a, b) => relatedOrder(a) - relatedOrder(b))) {
    if (related.replacesJobRef?.sourceId === ledger.sourceId && visible.has(related.replacesJobRef.jobId)) dependencies.push({ from: related.replacesJobRef.jobId, to: related.jobId, kind: 'replaces', label: '接替执行' });
  }
  // Parent refs are not handoff order. A handoff edge exists only after one was proposed, accepted or taken.
  for (const handoff of index.handoffsByFromJob.get(job.jobId) ?? []) {
    if (handoff.status === 'rejected') continue;
    const taken = handoff.status === 'taken' && handoff.childJobId && visible.has(handoff.childJobId);
    dependencies.push({ from: job.jobId, ...(taken ? { to: handoff.childJobId } : {}), kind: 'handoff',
      label: handoff.status === 'taken' ? '已交接' : handoff.status === 'accepted' ? '待开下一单' : '提议交接',
      handoffId: handoff.handoffId, status: handoff.status });
  }
  const next = legalNextForJob(ledger, job);
  // Only this explicit domain workflow supplies its own stage ordering. Parent refs alone never imply dependencies.
  if (run) {
    const last = (purpose: string) => [...run.children].reverse().find(item => item.purpose === purpose)?.child.jobId;
    const chain = [last('project_script'), last('ppt_production'), last('independent_review')].filter((id): id is string => Boolean(id && visible.has(id)));
    for (let index2 = 1; index2 < chain.length; index2++) dependencies.push({ from: chain[index2 - 1]!, to: chain[index2]!, kind: 'depends_on', label: '阶段依赖' });
  }
  const attempts = (index.attemptsByJob.get(job.jobId) ?? []).map(attempt => attemptView(attempt, index.runAttempts.has(attemptKey(job.jobId, attempt.attemptId))));
  const artifacts = computeArtifacts(run, attempts);
  const humanEvents: LedgerEvent[] = ownReviews.flatMap(review => review.history.map((decision, index2) => ({ eventId: decision.decisionId, sourceId: ledger.sourceId, sequence: -(index2 + 1), jobId: review.jobId,
    attemptId: review.attemptId, jobVersion: 0, type: `human_review.${decision.action}`, observedAt: decision.at,
    data: { reviewId: review.reviewId, revision: review.revision, actor: decision.actor, ...(decision.note ? { note: decision.note } : {}) } })));
  const asked = (index.attemptsByJob.get(job.jobId) ?? []).slice()
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))[0]?.input as { prompt?: unknown } | undefined;
  const description = typeof asked?.prompt === 'string' && asked.prompt.trim() ? asked.prompt.slice(0, 20_000) : undefined;
  const ticket = ledger.tickets?.[job.jobId];
  const workflowRun = workflowRunOf(ticket);
  const currentAttempt = ledger.attempts[job.currentAttemptId];
  const atomicOutcome = source.atomicTaskOutcome?.(job.currentAttemptId, currentAttempt?.executionStatus ?? job.executionStatus);
  return { ...summaries.get(job.jobId)!, ...(description ? { description } : {}), attempts, children, ancestors, ...(next.length ? { legalNext: next } : {}),
    progress: progress(job, run, index.reviewsByJob.get(job.jobId) ?? [], currentAttempt, now),
    ...(ticket ? { ticket: structuredClone(ticket) } : {}), ...(workflowRun ? { workflowRun } : {}),
    ...(atomicOutcome?.atomicTaskReceipt ? { atomicTaskReceipt: structuredClone(atomicOutcome.atomicTaskReceipt) } : {}),
    ...(atomicOutcome ? { atomicTaskGate: structuredClone(atomicOutcome.gate), suggestedNextSteps: structuredClone(atomicOutcome.suggestedNextSteps) } : {}),
    processRequests: (source.processRequests ?? []).filter(request => request.jobId === job.jobId || children.some(child => child.jobId === request.jobId)).map(request => {
      const projected = projectProcessRequest(request, now);
      const owner = ledger.jobs[request.jobId];
      return { ...projected, canAnswer: projected.status === 'pending' && owner?.currentAttemptId === request.attemptId && !terminal.has(owner.executionStatus) };
    }),
    reviews: ownReviews.map(review => {
      const ownerRun = index.runsByJobAttempt.get(attemptKey(review.jobId, review.attemptId));
      const resumeError = review.resume?.status === 'pending' ? ownerRun?.diagnostics?.findLast(item => item.startsWith('Human continuation deferred:')) : undefined;
      return { ...structuredClone(review), canReview: review.status === 'pending' && review.reviewerId === actorId && ledger.jobs[review.jobId]?.currentAttemptId === review.attemptId && !terminal.has(ledger.jobs[review.jobId]!.executionStatus)
        && !ownerRun?.cancellationRequestedAt && (!ownerRun || !terminal.has(ownerRun.executionStatus))
        && latestReview(index.reviewsByJob.get(review.jobId) ?? [], ledger.jobs[review.jobId]!)?.reviewId === review.reviewId,
        ...(review.resume ? { resumeStatus: review.resume.status } : {}), ...(resumeError ? { resumeError: resumeError.slice('Human continuation deferred:'.length).trim() } : {}) };
    }),
    events: [...(index.eventsByJob.get(job.jobId) ?? []).map(eventView), ...humanEvents].sort((a, b) => a.observedAt.localeCompare(b.observedAt)), dependencies, artifacts,
    ...(job.steps?.length ? { stepOrchestration: { ...(job.currentStepId ? { currentStepId: job.currentStepId } : {}), steps: structuredClone(job.steps), ...(job.sessions ? { sessions: structuredClone(job.sessions) } : {}) } } : {}) };
}
interface DetailContext { source: WorkbenchSource; ledger: LedgerState; actorId: string; now: number; index: WorkbenchIndex; summaries: Map<string, AcpTaskSummary>; visible: ReadonlySet<string> }
/** Fill in a report-review task's own stage ladder on the already built detail(s). */
function applyReportDetailProgress(source: WorkbenchSource, ledger: LedgerState, details: Record<string, AcpTaskDetail>): void {
  for (const report of source.reportRuns ?? []) {
    const detail = details[report.jobId];
    if (!detail || detail.currentAttemptId !== report.attemptId) continue;
    const pending = report.humanReviews.at(-1), author = report.child;
    const stages: WorkbenchStage[] = [
      { stage: 'research', name: '临时智能体分析', status: author ? ledger.attempts[author.attemptId]?.executionStatus ?? 'unknown' : 'not_started', planned: !author,
        ...(author ? { jobId: author.jobId, attemptId: author.attemptId } : {}) },
      { stage: 'file_check', name: '报告文件检查', status: report.fileCheck ? report.fileCheck.passed ? 'completed' : 'failed' : 'not_started', planned: !report.fileCheck },
      { stage: 'human_review', name: '人工最终确认', status: pending?.status ?? 'not_started', planned: !pending, jobId: report.jobId, attemptId: report.attemptId },
    ];
    detail.progress = { stage: report.stage, phase: report.phase, stages,
      completedStages: stages.filter(stage => ['completed', 'approved'].includes(stage.status)).map(stage => stage.name),
      remainingStages: stages.filter(stage => !['completed', 'approved'].includes(stage.status)).map(stage => stage.name), updatedAt: report.updatedAt };
  }
}

export function workbenchSnapshot(source: WorkbenchSource): WorkbenchSnapshot {
  const { ledger, actorId } = source;
  const now = source.now ?? Date.now();
  const index = indexWorkbenchSource(source);
  const summaries = projectSummaryMap(source, index, now);
  const ctx: DetailContext = { source, ledger, actorId, now, index, summaries, visible: index.visible };
  const details: Record<string, AcpTaskDetail> = {};
  for (const job of index.jobs) details[job.jobId] = buildTaskDetail(job, ctx);
  applyReportDetailProgress(source, ledger, details);
  return structuredClone({ sourceId: ledger.sourceId, tasks: byNewest([...summaries.values()]), details });
}

/** Only the visible task summaries (bubbling + report overrides applied): no details, no events, no disk reads. */
export function projectWorkbenchSummaries(source: WorkbenchSource): AcpTaskSummary[] {
  return projectSummariesFromIndex(source, indexWorkbenchSource(source, { includeEvents: false }));
}
export function projectSummariesFromIndex(source: WorkbenchSource, index: WorkbenchIndex): AcpTaskSummary[] {
  const now = source.now ?? Date.now();
  return byNewest([...projectSummaryMap(source, index, now).values()]);
}

const taskNeedsPerson = (task: AcpTaskSummary) => Boolean(task.pendingReviewId || task.pendingProcessRequestId || task.pendingHandoffId);
const taskIsWorking = (task: AcpTaskSummary) => task.displayStatus === 'resuming'
  || !taskNeedsPerson(task) && task.displayStatus !== 'unwatched' && ['working', 'submitted', 'not_started'].includes(task.executionStatus);
const taskIsFailed = (task: AcpTaskSummary) => task.unresolvedAttemptIds.length > 0 || task.displayStatus === 'tool_blocked'
  || task.displayStatus === 'unwatched' || ['failed', 'rejected', 'unknown', 'auth_required', 'input_required'].includes(task.executionStatus)
  && !['awaiting_human', 'resuming'].includes(task.displayStatus);
const matchesTaskFilter = (task: AcpTaskSummary, filter: 'all' | 'pending' | 'working' | 'failed') => (
  filter === 'all' ? true : filter === 'pending' ? taskNeedsPerson(task) : filter === 'working' ? taskIsWorking(task) : taskIsFailed(task)
);

function listTasksCore(tasks: AcpTaskSummary[], visibleIds: ReadonlySet<string>, query: WorkbenchListQuery = {}) {
  const filter = query.filter ?? 'all', offset = Math.max(0, Math.trunc(query.offset ?? 0)), limit = Math.min(200, Math.max(1, Math.trunc(query.limit ?? 50)));
  const rootIds = new Set(tasks.filter(task => !task.parentJobRef || !visibleIds.has(task.parentJobRef.jobId)).map(task => task.jobId));
  const roots = tasks.filter(task => rootIds.has(task.jobId));
  const counts = { all: roots.length, pending: roots.filter(taskNeedsPerson).length, working: roots.filter(taskIsWorking).length, failed: roots.filter(taskIsFailed).length };
  const matches = tasks.filter(task => matchesTaskFilter(task, filter));
  return { items: structuredClone(matches.slice(offset, offset + limit)), total: matches.length, counts, offset, limit };
}
export function listWorkbenchTasks(snapshot: WorkbenchSnapshot, query: WorkbenchListQuery = {}) {
  return listTasksCore(snapshot.tasks, new Set(Object.keys(snapshot.details)), query);
}
/** Same output as `listWorkbenchTasks(workbenchSnapshot(source), query)` without building a snapshot. */
export function listWorkbenchTasksFromSource(source: WorkbenchSource, query: WorkbenchListQuery = {}) {
  const index = indexWorkbenchSource(source, { includeEvents: false });
  return listTasksCore(projectSummariesFromIndex(source, index), index.visible, query);
}
/**
 * Origin-scoped task list in ONE pass over summaries (without indexing `ledger.events` and without
 * paginating `listWorkbenchTasksFromSource` 4× across every filter). `counts` and `total` describe
 * the scoped set; `items` are cloned only for the returned page.
 */
export function listScopedWorkbenchTasksFromSource(
  source: WorkbenchSource,
  predicate: (task: AcpTaskSummary) => boolean,
  query: WorkbenchListQuery = {},
) {
  const filter = query.filter ?? 'all';
  const offset = Math.max(0, Math.trunc(query.offset ?? 0));
  const limit = Math.min(200, Math.max(1, Math.trunc(query.limit ?? 50)));
  const index = indexWorkbenchSource(source, { includeEvents: false });
  const scoped = projectSummariesFromIndex(source, index).filter(predicate);
  const counts = { all: scoped.length, pending: 0, working: 0, failed: 0 };
  const matches: AcpTaskSummary[] = [];
  for (const task of scoped) {
    const pending = taskNeedsPerson(task);
    const working = taskIsWorking(task);
    const failed = taskIsFailed(task);
    if (pending) counts.pending += 1;
    if (working) counts.working += 1;
    if (failed) counts.failed += 1;
    if (filter === 'all' || (filter === 'pending' ? pending : filter === 'working' ? working : failed)) matches.push(task);
  }
  return { items: structuredClone(matches.slice(offset, offset + limit)), total: matches.length, counts, offset, limit };
}
/** Filter projected summaries in one pass without building event indexes. */
export function filterWorkbenchSummariesFromSource(
  source: WorkbenchSource,
  predicate: (task: AcpTaskSummary) => boolean,
  filter: 'all' | 'pending' | 'working' | 'failed' = 'all',
  limit?: number,
): AcpTaskSummary[] {
  const index = indexWorkbenchSource(source, { includeEvents: false });
  const matches: AcpTaskSummary[] = [];
  for (const task of projectSummariesFromIndex(source, index)) {
    if (!predicate(task) || !matchesTaskFilter(task, filter)) continue;
    matches.push(task);
    if (limit !== undefined && matches.length >= limit) break;
  }
  return structuredClone(matches);
}

export function listWorkbenchAgents(snapshot: WorkbenchSnapshot, catalog: { drafts: readonly AgentDraft[]; releases: readonly AgentRelease[] }, residents: readonly ResidentAgentRef[] = []): { developing: WorkbenchAgentRow[]; published: WorkbenchAgentRow[] } {
  const tasks: AgentTaskRef[] = snapshot.tasks.map(task => ({ ...(task.agentId ? { agentId: task.agentId } : {}), ...(task.pendingReviewId ? { pendingReviewId: task.pendingReviewId } : {}), ...(task.pendingProcessRequestId ? { pendingProcessRequestId: task.pendingProcessRequestId } : {}) }));
  return projectWorkbenchAgents({ ...catalog, residents }, tasks);
}
/** Same output as `listWorkbenchAgents(workbenchSnapshot(source), ...)` without building a snapshot. */
export function listWorkbenchAgentsFromSource(source: WorkbenchSource, catalog: { drafts: readonly AgentDraft[]; releases: readonly AgentRelease[] }, residents: readonly ResidentAgentRef[] = []): { developing: WorkbenchAgentRow[]; published: WorkbenchAgentRow[] } {
  // Build the full index exactly once and reuse it for the summaries; do not index the source twice.
  const index = indexWorkbenchSource(source, { includeEvents: false });
  return listWorkbenchAgents({ sourceId: source.ledger.sourceId, tasks: projectSummariesFromIndex(source, index), details: {} }, catalog, residents);
}

/** The connected tree a job lives in (ancestors + full descendant subtree), so bubbling matches the full snapshot. */
function componentJobs(index: WorkbenchIndex, jobId: string): LedgerJob[] {
  let root = index.jobsById.get(jobId)!;
  const climbed = new Set<string>([root.jobId]);
  for (;;) {
    const parentId = root.parentJobRef?.jobId;
    if (!parentId || !index.visible.has(parentId) || climbed.has(parentId)) break;
    climbed.add(parentId);
    const parent = index.jobsById.get(parentId);
    if (!parent) break;
    root = parent;
  }
  const result: LedgerJob[] = [], seen = new Set<string>([root.jobId]), queue: LedgerJob[] = [root];
  while (queue.length) {
    const job = queue.shift()!; result.push(job);
    for (const child of index.childrenByParent.get(job.jobId) ?? []) { if (seen.has(child.jobId)) continue; seen.add(child.jobId); queue.push(child); }
  }
  return result;
}
/** One task, projected from only its own connected subgraph — never cloning unrelated jobs or reading their disks. */
export function projectWorkbenchTask(source: WorkbenchSource, jobId: string): AcpTaskDetail {
  const index = indexWorkbenchSource(source);
  if (!index.visible.has(jobId)) throw new Error('Task not found in authorized scope');
  const { ledger, actorId } = source, now = source.now ?? Date.now();
  const summaries = new Map<string, AcpTaskSummary>();
  for (const job of componentJobs(index, jobId)) {
    summaries.set(job.jobId, summary(job, index.runsByJobAttempt.get(attemptKey(job.jobId, job.currentAttemptId)),
      index.reviewsByJob.get(job.jobId) ?? [], ledger, actorId, index.processRequestsByJob.get(job.jobId) ?? [], now, source.backendSessionIdForAttempt,
      index.attemptsByJob.get(job.jobId) ?? []));
  }
  bubbleProcessWait(summaries, index.childrenByParent);
  applyReportSummaryOverrides(source, summaries);
  const ctx: DetailContext = { source, ledger, actorId, now, index, summaries, visible: index.visible };
  const detail = buildTaskDetail(index.jobsById.get(jobId)!, ctx);
  applyReportDetailProgress(source, ledger, { [jobId]: detail });
  return structuredClone(detail);
}

export function getWorkbenchTask(snapshot: WorkbenchSnapshot, jobId: string): AcpTaskDetail {
  const detail = Object.hasOwn(snapshot.details, jobId) ? snapshot.details[jobId] : undefined;
  if (!detail) throw new Error('Task not found in authorized scope');
  return structuredClone(detail);
}

// -------------------------------------------------------------------------------------------------
// PR-D: the read-only Todo view of the workbench (`GET /workbench/todos[/:todoId]`, §6.5, §7.5).
//
// The board is a PLAN, so this projection is deliberately poorer than the private RPC: it names the
// todo, its lifecycle/readiness (both pure projections of facts) and the native Job/Step state behind
// it — and nothing that could carry a secret. `goal` is replaced by a redacted, clipped preview;
// acceptance criteria, artifacts, prompts, tool arguments and host credentials never appear at all.
// Origin scoping uses the SAME polarity as every other workbench read: a CONFIGURED allow-list (even an
// empty one) restricts, so `allowedOrigins: []` answers an empty list and a detail 404 — never "all".
// -------------------------------------------------------------------------------------------------

/** One page of the read-only Todo list; counts describe the whole scoped set, not the page. */
export const WORKBENCH_TODO_LIMIT_MAX = 200;
export const WORKBENCH_TODO_LIMIT_DEFAULT = 50;
/** A preview is a hint for a row, never the stored text: the full goal stays behind the private RPC. */
export const WORKBENCH_TODO_GOAL_PREVIEW_CHARS = 240;
export const WORKBENCH_TODO_TITLE_CHARS = 200;

export interface WorkbenchTodoQuery {
  originSessionId?: string;
  lifecycle?: TodoLifecycle;
  caseId?: string;
  /** Expand one root's derived component only (read-only projection; never authoritative). */
  rootTodoId?: string;
  /** Explicit todo id filter, applied after the scope/case/root filtering. */
  todoIds?: readonly string[];
  /** Depth cap of a root expansion; only effective together with `rootTodoId`. */
  maxDepth?: number;
  limit?: number;
  offset?: number;
}

export interface WorkbenchTodoStepRow {
  stepId: string;
  title?: string;
  status: string;
  asyncTodoId?: string;
  gateStage?: string;
  blockedReason?: string;
  humanGate?: boolean;
  passedAt?: string;
  updatedAt?: string;
}

/** One bound Job of a todo, as NATIVE execution facts (never re-derived from the Todo lifecycle). */
export interface WorkbenchTodoJobRow {
  jobId: string;
  active: boolean;
  stepId?: string;
  boundAt: string;
  lastAttemptId?: string;
  executionStatus?: string;
  currentStepId?: string;
  currentStepTitle?: string;
  stepIndex?: number;
  stepTotal?: number;
  isQueueJob?: boolean;
  queueId?: string;
  steps: WorkbenchTodoStepRow[];
  taskHref: string;
}

/**
 * Deterministic, read-only trace statistics for ONE Todo.
 *
 * Every number is a count of stored ledger facts (attempts, timing anchors, step gate receipts and
 * BusinessAcceptance records of the Todo's bound `jobs[]`) or a timestamp subtraction — never an
 * LLM call, never a write, never an estimate. A Todo with no readable bound Job has the zero shape
 * (`attemptCount: 0`, `durationMs: null`, `latestJobId: null`, ...).
 */
export interface WorkbenchTodoTraceStats {
  /** Total execution rounds recorded for every bound Job of this Todo. */
  attemptCount: number;
  /** Rounds that failed / were canceled or rejected, plus continued rounds (a previous attempt exists). */
  retryCount: number;
  /** Cumulative measured duration (ms) of the completed or still-running bound Jobs; null when none. */
  durationMs: number | null;
  /** Gate receipts (and BusinessAcceptance records) whose outcome is a pass. */
  gatePassed: number;
  /** Every gate receipt (and BusinessAcceptance record) recorded on the bound Jobs' steps. */
  gateTotal: number;
  /** The most recently bound Job of this Todo for one-click drill-down; null when never bound. */
  latestJobId: string | null;
  /** That Job's trace identity (`traceId ?? jobId`); null when there is no readable bound Job. */
  latestTraceId: string | null;
}

/** A deterministic remaining-time band derived only from measured completed-Todo durations. */
export interface WorkbenchTodoTraceEstimate {
  medianMs: number;
  minMs: number;
  maxMs: number;
  sampleCount: number;
}

/**
 * The scoped, read-only trace projection of the Todo summary. It is aggregated strictly over the
 * CURRENT visible scope (`originSessionId` / `caseId` / `allowedOrigins` already applied) and is a
 * pure function of the ledger: the same ledger always answers the same numbers.
 */
export interface WorkbenchTodoTraceProjection {
  /** Distinct active (non-terminal) bound task chains inside the visible scope. */
  activeChains: number;
  /** Aggregated gate coverage: passed / total gate outcomes of the visible scope. */
  gatePassed: number;
  gateTotal: number;
  /** Rework / retry / cancel rounds plus superseded items. */
  reworkCount: number;
  /** Median measured duration (ms) of the completed Todos; null when there is no sample. */
  completedMedianDurationMs: number | null;
  /** Longest dependency-path node count across the remaining (not completed, not superseded) Todos. */
  remainingCriticalPathSteps: number;
  /** Deterministic estimate built from `completedMedianDurationMs` and the critical path; null when insufficient. */
  estimatedRemainingMs: WorkbenchTodoTraceEstimate | null;
}

/**
 * The REST view's readiness vocabulary: the wake frame's five values PLUS the two states a wake frame
 * deliberately collapses (`in_progress` = a bound Job is running, `waiting_input` = the Job waits on the
 * host's own input/auth). The workbench is free to say more than the 12KiB Snapshot; what matters is that
 * NEITHER vocabulary ever calls a running or human-blocked todo `dispatchable`.
 */
export type WorkbenchTodoReadiness = 'waiting_dependency' | 'dispatchable' | 'awaiting_acceptance' | 'human' | 'done'
  | 'in_progress' | 'waiting_input';

export interface WorkbenchTodoProgressBuckets {
  completed: number;
  in_progress: number;
  attention: number;
  failed: number;
  pending: number;
  superseded: number;
}

export type WorkbenchTodoProgressBucket = keyof WorkbenchTodoProgressBuckets;

export interface WorkbenchTodoWaveSummary {
  key: string;
  kind: 'wave' | 'layer';
  label: string;
  originSessionId?: string;
  order: number;
  total: number;
  buckets: WorkbenchTodoProgressBuckets;
  status: 'completed' | 'active' | 'attention' | 'failed' | 'pending';
}

export interface WorkbenchTodoFocusItem {
  todoId: string;
  originSessionId: string;
  title: string;
  lifecycle: TodoLifecycle;
  readiness: WorkbenchTodoReadiness;
  terminalReason?: string;
  jobId?: string;
  taskHref?: string;
  stepIndex?: number;
  stepTotal?: number;
  currentStepTitle?: string;
  blockedReason?: string;
  updatedAt: string;
}

export type WorkbenchTodoMilestoneKind =
  | 'todo_accepted'
  | 'todo_failed'
  | 'todo_canceled'
  | 'todo_superseded'
  | 'review_accepted'
  | 'review_changes_requested'
  | 'step_passed'
  | 'step_blocked'
  | 'step_awaiting_approval'
  | 'wave_settled';

export interface WorkbenchTodoMilestone {
  id: string;
  kind: WorkbenchTodoMilestoneKind;
  at: string;
  originSessionId: string;
  todoId?: string;
  title: string;
  stepTitle?: string;
  blockedReason?: string;
  taskHref?: string;
}

export interface WorkbenchTodoWatchdogSummary {
  nudgedOrigins: number;
  totalNudgesInEpoch: number;
  circuitOpenOrigins: string[];
  lastNudgeAt?: string;
}

export interface WorkbenchTodoSummary {
  total: number;
  effectiveTotal: number;
  completionPercent: number;
  buckets: WorkbenchTodoProgressBuckets;
  readinessCounts: Record<WorkbenchTodoReadiness, number>;
  waves: WorkbenchTodoWaveSummary[];
  attentionItems: WorkbenchTodoFocusItem[];
  inFlightItems: WorkbenchTodoFocusItem[];
  milestones: WorkbenchTodoMilestone[];
  watchdog: WorkbenchTodoWatchdogSummary;
  visibleOrigins: string[];
  traceProjection: WorkbenchTodoTraceProjection;
}

export interface WorkbenchTodoRow {
  todoId: string;
  originSessionId: string;
  title: string;
  goalPreview: string;
  caseId?: string;
  lifecycle: TodoLifecycle;
  readiness: WorkbenchTodoReadiness;
  advancePolicy: string;
  submitMode: string;
  dependsOn: string[];
  waveId?: string;
  waveKey?: string;
  replacesTodoId?: string;
  order: number;
  todoRevision: number;
  contractRevision: number;
  createdAt: string;
  updatedAt: string;
  terminalAt?: string;
  terminalReason?: string;
  wake: { scope: string; notifyOnTerminal: boolean; nudgeWhenIdle: boolean };
  latestReviewStatus?: string;
  jobs: WorkbenchTodoJobRow[];
  traceStats: WorkbenchTodoTraceStats;
  /**
   * The read-only DERIVED relation projection of this Todo.
   *
   * It is reconstructed from ledger facts that already exist (`dependsOn`, `parentJobRef` +
   * `asyncTodoId`), never written back, and never authoritative: `authoritative`, `contractEligible`
   * and `gateEligible` are all `false`, so no contract/gate/acceptance decision may read it.
   */
  derivedRelations?: TodoDerivedRelationRow;
}

export interface WorkbenchOriginMeta {
  sessionTitle?: string;
  workspaceLabel?: string;
}

export interface WorkbenchTodoList {
  originSessionId?: string;
  boardRevision: number;
  total: number;
  offset: number;
  limit: number;
  counts: Record<TodoLifecycle, number>;
  items: WorkbenchTodoRow[];
  summary: WorkbenchTodoSummary;
  /**
   * The SCOPE-level derived relation summary of this request.
   *
   * `aggregate` describes the whole scope (origin allow-list + case), never the current page — so
   * `aggregate.relationCount` is a scope fact while `pagination` describes the page slice.
   */
  derivedRelationsScope: TodoDerivedRelationScope;
  /** Optional readable labels for originSessionIds (populated by gateway fail-open session metadata lookup). */
  originMeta?: Record<string, WorkbenchOriginMeta>;
}

export interface WorkbenchTodoDetail extends WorkbenchTodoRow {
  boardRevision: number;
  /** The scope-level derived relation summary of this request (see {@link WorkbenchTodoList}). */
  derivedRelationsScope: TodoDerivedRelationScope;
}

/** The `jobId` → facts lookup the pure Todo projections need, consulting cold archive when wired. */
function workbenchTodoJobLookup(source: WorkbenchSource, originSessionId: string): TodoJobLookup {
  if (source.todoJobLookup) return source.todoJobLookup(originSessionId);
  return (jobId: string) => {
    const job = Object.hasOwn(source.ledger.jobs, jobId) ? source.ledger.jobs[jobId] : undefined;
    return !job || job.originSessionId !== originSessionId ? undefined : todoJobFactsOf(job);
  };
}

/** Redact, then clip: a budget applied first could cut a secret in half and leave its tail visible. */
function todoPreview(value: string, max: number): string {
  return clipCodePoints(redactTodoText(value), max);
}

function todoJobRow(ledger: LedgerState, originSessionId: string, link: TodoItem['jobs'][number]): WorkbenchTodoJobRow {
  const job = Object.hasOwn(ledger.jobs, link.jobId) ? ledger.jobs[link.jobId] : undefined;
  // A cold/archived job is still reported, but only through the link's own recorded facts.
  const owned = job && job.originSessionId === originSessionId ? job : undefined;
  // A compiled step title is derived from the todo goal, so it is redacted and clipped exactly like the
  // preview: the read-only board must never be the weaker path for a secret that reached a step title.
  const steps = (owned?.steps ?? []).map(step => ({
    stepId: step.stepId,
    ...(step.title ? { title: todoPreview(step.title, WORKBENCH_TODO_TITLE_CHARS) } : {}),
    status: step.status,
    ...(step.asyncTodoId ? { asyncTodoId: step.asyncTodoId } : {}),
    ...(step.gateStage ? { gateStage: step.gateStage } : {}),
    ...(step.blockedReason ? { blockedReason: step.blockedReason } : {}),
    ...(typeof step.gates?.humanGate === 'boolean' ? { humanGate: step.gates.humanGate } : {}),
    ...(step.passedAt ? { passedAt: step.passedAt } : {}),
    ...(step.updatedAt ? { updatedAt: step.updatedAt } : {}),
  }));
  const currentStepId = owned?.currentStepId;
  const currentIndex = currentStepId ? steps.findIndex(step => step.stepId === currentStepId) : -1;
  // The Job's own status wins; a link whose job moved cold still reports what it last recorded.
  const executionStatus = owned?.executionStatus ?? link.lastExecutionStatus;
  return {
    jobId: link.jobId,
    active: link.active,
    ...(link.stepId ? { stepId: link.stepId } : {}),
    boundAt: link.boundAt,
    ...(link.lastAttemptId ? { lastAttemptId: link.lastAttemptId } : {}),
    ...(executionStatus !== undefined ? { executionStatus } : {}),
    ...(currentStepId ? { currentStepId } : {}),
    ...(currentIndex >= 0 && steps.length ? {
      currentStepTitle: steps[currentIndex]!.title ?? steps[currentIndex]!.stepId,
      stepIndex: currentIndex + 1, stepTotal: steps.length,
    } : {}),
    ...(owned?.asyncTodoQueueId ? { isQueueJob: true, queueId: owned.asyncTodoQueueId } : {}),
    steps,
    taskHref: `#acp/tasks/${encodeURIComponent(link.jobId)}`,
  };
}

// -------------------------------------------------------------------------------------------------
// Trace projection — deterministic, read-only Task-chain statistics folded into the Todo view.
//
// It reads the SAME ledger records the Task detail reads (attempts, immutable timing anchors, step
// gateReceipts, BusinessAcceptance) and only aggregates them: no LLM call, no write, no new route,
// no manifest byte. Every lookup is origin-checked — a job that exists only in a hidden origin is
// never read, so a trace number can never widen the allow-list.
// -------------------------------------------------------------------------------------------------

/** attempts grouped by jobId once per request, so a page never rescans the whole attempt map per todo */
type WorkbenchTodoAttemptIndex = ReadonlyMap<string, readonly LedgerAttempt[]>;

function todoAttemptIndex(ledger: LedgerState): WorkbenchTodoAttemptIndex {
  const index = new Map<string, LedgerAttempt[]>();
  for (const attempt of Object.values(ledger.attempts)) {
    const list = index.get(attempt.jobId);
    if (list) list.push(attempt);
    else index.set(attempt.jobId, [attempt]);
  }
  return index;
}

/** The origin-owned bound Jobs of one Todo — the ONLY jobs a trace statistic may read. */
function todoTraceJobs(ledger: LedgerState, todo: TodoItem): LedgerJob[] {
  const seen = new Set<string>();
  const jobs: LedgerJob[] = [];
  for (const link of todo.jobs) {
    if (seen.has(link.jobId)) continue;
    seen.add(link.jobId);
    const job = Object.hasOwn(ledger.jobs, link.jobId) ? ledger.jobs[link.jobId] : undefined;
    if (job && job.originSessionId === todo.originSessionId) jobs.push(job);
  }
  return jobs;
}

const TRACE_RETRY_STATUSES: ReadonlySet<string> = new Set(['failed', 'canceled', 'rejected']);
/** Job-level statuses whose elapsed time counts as measured execution time. */
const TRACE_DURATION_JOB_STATUSES: ReadonlySet<string> = new Set(['completed', 'working', 'input_required', 'auth_required', 'submitted']);

/**
 * One attempt's measured duration: `preparedAt` to its write-once `terminalAt`, or — for a round
 * that is still running — to the caller-supplied `now`. A round with no usable anchor (and a
 * terminal round without a `terminalAt`) is `null`, never a guessed zero.
 */
function traceAttemptDurationMs(attempt: LedgerAttempt, now: number): number | null {
  const startText = attempt.timing?.preparedAt ?? attempt.createdAt ?? undefined;
  const start = startText === undefined ? Number.NaN : Date.parse(startText);
  if (!Number.isFinite(start)) return null;
  const terminalText = attempt.timing?.terminalAt;
  const terminal = terminalText === undefined ? Number.NaN : Date.parse(terminalText);
  if (Number.isFinite(terminal)) return Math.max(0, terminal - start);
  if (attempt.executionStatus === 'completed' || TRACE_RETRY_STATUSES.has(attempt.executionStatus)) return null;
  return Math.max(0, now - start);
}

/**
 * Gate outcomes recorded for ONE bound Job: every step gateReceipt (`script` / `checklist` /
 * `rubric` / `human`) plus every BusinessAcceptance record of that job. A receipt counts as passed
 * only on its explicit success outcome (`pass`, `approved`, `takeover_passed`); a `bounce`,
 * `warning`, `skipped`, `changes_requested` or `pending` record counts toward the total only.
 */
function traceGateCounts(ledger: LedgerState, job: LedgerJob): { passed: number; total: number } {
  let passed = 0;
  let total = 0;
  for (const step of job.steps ?? []) {
    const receipts = step.gateReceipts;
    for (const stage of ['script', 'checklist', 'rubric'] as const) {
      const receipt = receipts?.[stage];
      if (!receipt) continue;
      total += 1;
      if (receipt.outcome === 'pass') passed += 1;
    }
    if (receipts?.human) {
      total += 1;
      if (receipts.human.outcome === 'approved' || receipts.human.outcome === 'takeover_passed') passed += 1;
    }
  }
  for (const acceptance of ledger.acceptances[job.jobId] ?? []) {
    total += 1;
    if (acceptance.reviewStatus === 'accepted') passed += 1;
  }
  return { passed, total };
}

/** Deterministic trace statistics of ONE Todo: purely aggregated from the ledger records above. */
function todoTraceStats(ledger: LedgerState, todo: TodoItem, attemptsByJob: WorkbenchTodoAttemptIndex, now: number): WorkbenchTodoTraceStats {
  const jobs = todoTraceJobs(ledger, todo);
  let attemptCount = 0;
  let retryCount = 0;
  let durationMs = 0;
  let measured = false;
  let gatePassed = 0;
  let gateTotal = 0;
  for (const job of jobs) {
    const attempts = attemptsByJob.get(job.jobId) ?? [];
    attemptCount += attempts.length;
    for (const attempt of attempts) {
      if (attempt.previousAttemptId !== undefined || (!attempt.supersededByAttemptId && TRACE_RETRY_STATUSES.has(attempt.executionStatus))) retryCount += 1;
    }
    if (TRACE_DURATION_JOB_STATUSES.has(job.executionStatus)) {
      for (const attempt of attempts) {
        const value = traceAttemptDurationMs(attempt, now);
        if (value === null) continue;
        durationMs += value;
        measured = true;
      }
    }
    const gates = traceGateCounts(ledger, job);
    gatePassed += gates.passed;
    gateTotal += gates.total;
  }
  // "Latest" is the link with the newest `boundAt` (a tie keeps the later link in `jobs[]`); it is
  // always a link the Todo row already shows. The trace falls back to its own jobId (a root task's
  // trace is its own jobId, PR-T1), and is null when no ledger record reads.
  let latestLink: TodoItem['jobs'][number] | undefined;
  for (const link of todo.jobs) {
    if (!latestLink || link.boundAt >= latestLink.boundAt) latestLink = link;
  }
  const latestJob = latestLink && Object.hasOwn(ledger.jobs, latestLink.jobId) ? ledger.jobs[latestLink.jobId] : undefined;
  const latestTraceId = latestJob && latestJob.originSessionId === todo.originSessionId
    ? latestJob.traceId ?? latestJob.jobId
    : null;
  return {
    attemptCount,
    retryCount,
    durationMs: measured ? durationMs : null,
    gatePassed,
    gateTotal,
    latestJobId: latestLink?.jobId ?? null,
    latestTraceId,
  };
}

/**
 * The readiness of one todo for the READ view (Round 2 CR M1).
 *
 * It re-projects the lifecycle from CURRENT Job facts — the board's stored value is a cache that a
 * Job-side write may lag one round behind — and then adds the two states the compact wake vocabulary
 * has no word for. The one thing it may never return for a running or human-blocked todo is
 * `dispatchable`.
 */
export function workbenchTodoReadiness(todo: TodoItem, board: AsyncTodoBoard, lookup: TodoJobLookup,
  lifecycle: TodoLifecycle = todoLiveLifecycle(todo, board, lookup)): WorkbenchTodoReadiness {
  const facts: TodoJobFacts[] = todo.jobs
    .filter(link => link.active)
    .map(link => lookup(link.jobId))
    .filter((item): item is TodoJobFacts => item !== undefined);
  if (facts.some(item => item.executionStatus === 'input_required' || item.executionStatus === 'auth_required')) return 'waiting_input';
  const readiness = todoSnapshotReadiness(todo, board, lookup);
  if (readiness === 'waiting_dependency' && lifecycle === 'active' && facts.some(item => !todoJobIsFinished(item))) return 'in_progress';
  return readiness;
}

/** The read-only row of ONE todo. Every text field is redacted and clipped; nothing else is exposed. */
function projectWorkbenchTodoRow(source: WorkbenchSource, board: AsyncTodoBoard, todo: TodoItem,
  lookup: TodoJobLookup = workbenchTodoJobLookup(source, board.originSessionId),
  lifecycle: TodoLifecycle = todoLiveLifecycle(todo, board, lookup),
  traceStats?: WorkbenchTodoTraceStats,
  derivedRelations?: TodoDerivedRelationRow): WorkbenchTodoRow {
  return {
    todoId: todo.todoId,
    originSessionId: todo.originSessionId,
    title: todoPreview(todo.title, WORKBENCH_TODO_TITLE_CHARS),
    goalPreview: todoPreview(todo.goal, WORKBENCH_TODO_GOAL_PREVIEW_CHARS),
    ...(todo.caseId !== undefined ? { caseId: todo.caseId } : {}),
    lifecycle,
    readiness: workbenchTodoReadiness(todo, board, lookup, lifecycle),
    advancePolicy: todo.advancePolicy,
    submitMode: todo.submitMode,
    dependsOn: [...todo.dependsOn],
    ...(todo.waveId !== undefined ? { waveId: todo.waveId } : {}),
    ...(todo.waveKey !== undefined ? { waveKey: todo.waveKey } : {}),
    ...(todo.replacesTodoId !== undefined ? { replacesTodoId: todo.replacesTodoId } : {}),
    order: todo.order,
    todoRevision: todo.todoRevision,
    contractRevision: todo.contractRevision,
    createdAt: todo.createdAt,
    updatedAt: todo.updatedAt,
    ...(todo.terminalAt !== undefined ? { terminalAt: todo.terminalAt } : {}),
    ...(todo.terminalReason !== undefined ? { terminalReason: todo.terminalReason } : {}),
    wake: { scope: todo.wakePolicy.scope, notifyOnTerminal: todo.wakePolicy.notifyOnTerminal, nudgeWhenIdle: todo.wakePolicy.nudgeWhenIdle },
    ...(todo.reviews.length ? { latestReviewStatus: todo.reviews[todo.reviews.length - 1]!.reviewStatus } : {}),
    jobs: todo.jobs.map(link => todoJobRow(source.ledger, board.originSessionId, link)),
    traceStats: traceStats ?? todoTraceStats(source.ledger, todo, todoAttemptIndex(source.ledger), source.now ?? Date.now()),
    ...(derivedRelations ? { derivedRelations } : {}),
  };
}

/** The origins the caller's allow-list actually exposes, in a deterministic order. */
function visibleTodoOrigins(source: WorkbenchSource, originSessionId?: string): string[] {
  const allowed = source.allowedOrigins ? new Set(source.allowedOrigins) : undefined;
  const boards = source.ledger.asyncTodos ?? {};
  const candidates = originSessionId !== undefined ? [originSessionId] : Object.keys(boards).sort();
  return candidates.filter(origin => (allowed === undefined || allowed.has(origin)) && Object.hasOwn(boards, origin));
}

const WORKBENCH_TODO_FOCUS_MAX = 6;
const WORKBENCH_TODO_MILESTONES_MAX = 50;

function emptyProgressBuckets(): WorkbenchTodoProgressBuckets {
  return { completed: 0, in_progress: 0, attention: 0, failed: 0, pending: 0, superseded: 0 };
}

function emptyReadinessCounts(): Record<WorkbenchTodoReadiness, number> {
  return {
    waiting_dependency: 0,
    dispatchable: 0,
    awaiting_acceptance: 0,
    human: 0,
    done: 0,
    in_progress: 0,
    waiting_input: 0,
  };
}

/** Mutually exclusive progress bucket for one Todo; failed/canceled never count as completed. */
export function classifyWorkbenchTodoBucket(row: {
  lifecycle: TodoLifecycle;
  readiness: WorkbenchTodoReadiness;
  terminalReason?: string;
}): WorkbenchTodoProgressBucket {
  if (row.lifecycle === 'terminal') {
    if (row.terminalReason === 'superseded') return 'superseded';
    if (row.terminalReason === 'failed' || row.terminalReason === 'canceled') return 'failed';
    return 'completed';
  }
  if (row.lifecycle === 'blocked_human'
    || row.readiness === 'human'
    || row.readiness === 'waiting_input'
    || row.readiness === 'awaiting_acceptance') {
    return 'attention';
  }
  if (row.readiness === 'in_progress') return 'in_progress';
  return 'pending';
}

function waveStatusOf(buckets: WorkbenchTodoProgressBuckets): WorkbenchTodoWaveSummary['status'] {
  if (buckets.attention > 0) return 'attention';
  if (buckets.in_progress > 0) return 'active';
  if (buckets.failed > 0) return 'failed';
  const effective = buckets.completed + buckets.in_progress + buckets.attention + buckets.failed + buckets.pending;
  if (effective > 0 && buckets.completed === effective) return 'completed';
  if (effective === 0 && buckets.superseded > 0) return 'completed';
  return 'pending';
}

function explicitWaveLabel(todo: Pick<TodoItem, 'waveId' | 'waveKey'>): string | undefined {
  if (todo.waveId !== undefined && todo.waveId.trim()) return todoPreview(todo.waveId, 80);
  if (todo.waveKey?.startsWith('wave:')) {
    const raw = todo.waveKey.slice('wave:'.length).trim();
    if (raw) return todoPreview(raw, 80);
  }
  return undefined;
}

/** Cycle-safe topological depth of todos within one origin board; missing deps are ignored cleanly. */
function computeTodoLayerDepths(todos: readonly TodoItem[]): Map<string, number> {
  const byId = new Map(todos.map(item => [item.todoId, item]));
  const indegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const todo of todos) {
    indegree.set(todo.todoId, 0);
    children.set(todo.todoId, []);
  }
  for (const todo of todos) {
    let count = 0;
    for (const dep of todo.dependsOn) {
      if (!byId.has(dep) || dep === todo.todoId) continue;
      count += 1;
      children.get(dep)!.push(todo.todoId);
    }
    indegree.set(todo.todoId, count);
  }
  const depth = new Map<string, number>();
  const queue = todos
    .filter(item => (indegree.get(item.todoId) ?? 0) === 0)
    .sort((a, b) => (a.order - b.order) || a.todoId.localeCompare(b.todoId));
  for (const item of queue) depth.set(item.todoId, 0);
  while (queue.length) {
    const current = queue.shift()!;
    const currentDepth = depth.get(current.todoId) ?? 0;
    for (const childId of children.get(current.todoId) ?? []) {
      depth.set(childId, Math.max(depth.get(childId) ?? 0, currentDepth + 1));
      const next = (indegree.get(childId) ?? 1) - 1;
      indegree.set(childId, next);
      if (next === 0) queue.push(byId.get(childId)!);
    }
  }
  const fallbackLayer = depth.size ? Math.max(...depth.values()) + 1 : 0;
  for (const todo of todos) {
    if (!depth.has(todo.todoId)) depth.set(todo.todoId, fallbackLayer);
  }
  return depth;
}

/** The median of a numeric sample; null when the sample is empty. */
function traceMedianOf(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Linear-interpolated quantile of an already sorted sample (0..1). */
function traceQuantileOf(sorted: readonly number[], q: number): number {
  if (!sorted.length) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * q;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  if (lower === upper) return sorted[lower]!;
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (pos - lower);
}

/**
 * Longest dependency-path node count over the given remaining Todos (a lone node counts 1).
 *
 * Every edge follows `dependsOn` inside the set only (a missing dependency or a self-edge is
 * ignored). A node already on the current DFS stack contributes 0 instead of recursing, so a
 * cyclic board is bounded and deterministic (iteration order is the sorted todoId) — it can never
 * loop forever.
 */
function computeRemainingCriticalPathSteps(todos: readonly TodoItem[]): number {
  const byId = new Map(todos.map(todo => [todo.todoId, todo] as const));
  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const longest = (todoId: string): number => {
    const cached = memo.get(todoId);
    if (cached !== undefined) return cached;
    if (visiting.has(todoId)) return 0;
    visiting.add(todoId);
    let best = 1;
    for (const dep of byId.get(todoId)?.dependsOn ?? []) {
      if (dep === todoId || !byId.has(dep)) continue;
      best = Math.max(best, 1 + longest(dep));
    }
    visiting.delete(todoId);
    memo.set(todoId, best);
    return best;
  };
  let max = 0;
  for (const todoId of [...byId.keys()].sort()) max = Math.max(max, longest(todoId));
  return max;
}

/**
 * The scoped trace projection of the Todo summary; computed from the SAME entries the scoped summary
 * already counts (so `allowedOrigins` / `originSessionId` / `caseId` visibility is exactly the same).
 */
function buildWorkbenchTodoTraceProjection(
  entries: readonly { todo: TodoItem; lifecycle: TodoLifecycle; readiness: WorkbenchTodoReadiness; traceStats: WorkbenchTodoTraceStats }[],
): WorkbenchTodoTraceProjection {
  let gatePassed = 0;
  let gateTotal = 0;
  let reworkCount = 0;
  const activeChainIds = new Set<string>();
  const durations: number[] = [];
  const remaining: TodoItem[] = [];
  for (const entry of entries) {
    const { todo, lifecycle, readiness, traceStats } = entry;
    gatePassed += traceStats.gatePassed;
    gateTotal += traceStats.gateTotal;
    reworkCount += traceStats.retryCount;
    reworkCount += todo.reviews.filter(review => review.reviewStatus === 'changes_requested').length;
    const bucket = classifyWorkbenchTodoBucket({ lifecycle, readiness, terminalReason: todo.terminalReason });
    if (bucket === 'superseded') reworkCount += 1;
    if (lifecycle !== 'terminal' && todo.jobs.length > 0) {
      activeChainIds.add(traceStats.latestTraceId ?? traceStats.latestJobId ?? todo.todoId);
    }
    if (bucket === 'completed') {
      if (traceStats.durationMs !== null) durations.push(traceStats.durationMs);
    } else if (bucket !== 'superseded') {
      remaining.push(todo);
    }
  }
  const completedMedianDurationMs = traceMedianOf(durations);
  const remainingCriticalPathSteps = computeRemainingCriticalPathSteps(remaining);
  let estimatedRemainingMs: WorkbenchTodoTraceEstimate | null = null;
  // Estimation is allowed only when a REAL positive sample exists and a path remains. With no
  // completed-duration sample the median is null and so is the estimate; with one sample the
  // bounds use the permitted deterministic 0.7x / 1.5x band (never a fabricated quartile), with
  // two or more the sample's p25 / p75 interpolate. `sampleCount` is the number of usable samples.
  if (completedMedianDurationMs !== null && completedMedianDurationMs > 0 && remainingCriticalPathSteps > 0) {
    const sorted = [...durations].sort((a, b) => a - b);
    const low = durations.length >= 2 ? traceQuantileOf(sorted, 0.25) : completedMedianDurationMs * 0.7;
    const high = durations.length >= 2 ? traceQuantileOf(sorted, 0.75) : completedMedianDurationMs * 1.5;
    estimatedRemainingMs = {
      medianMs: Math.round(completedMedianDurationMs * remainingCriticalPathSteps),
      minMs: Math.round(low * remainingCriticalPathSteps),
      maxMs: Math.round(high * remainingCriticalPathSteps),
      sampleCount: durations.length,
    };
  }
  return {
    activeChains: activeChainIds.size,
    gatePassed,
    gateTotal,
    reworkCount,
    completedMedianDurationMs,
    remainingCriticalPathSteps,
    estimatedRemainingMs,
  };
}

function attentionRank(item: WorkbenchTodoFocusItem): number {
  if (item.readiness === 'human') return 0;
  if (item.readiness === 'waiting_input') return 1;
  if (item.lifecycle === 'terminal' && (item.terminalReason === 'failed' || item.terminalReason === 'canceled')) return 2;
  if (item.readiness === 'awaiting_acceptance') return 3;
  return 4;
}

function buildWorkbenchTodoSummary(
  source: WorkbenchSource,
  origins: readonly string[],
  entries: readonly {
    board: AsyncTodoBoard;
    todo: TodoItem;
    lifecycle: TodoLifecycle;
    readiness: WorkbenchTodoReadiness;
    traceStats: WorkbenchTodoTraceStats;
  }[],
  caseIdFilter: string | undefined,
): WorkbenchTodoSummary {
  const buckets = emptyProgressBuckets();
  const readinessCounts = emptyReadinessCounts();
  const attentionCandidates: WorkbenchTodoFocusItem[] = [];
  const inFlightCandidates: WorkbenchTodoFocusItem[] = [];
  const milestoneMap = new Map<string, WorkbenchTodoMilestone>();
  const seenJobSteps = new Set<string>();
  const multiOrigin = origins.length > 1;
  const entriesByOrigin = new Map<string, typeof entries[number][]>();

  const pushMilestone = (milestone: WorkbenchTodoMilestone) => {
    if (!milestone.at || milestoneMap.has(milestone.id)) return;
    milestoneMap.set(milestone.id, milestone);
  };

  for (const entry of entries) {
    const { todo, lifecycle, readiness } = entry;
    const bucket = classifyWorkbenchTodoBucket({ lifecycle, readiness, terminalReason: todo.terminalReason });
    buckets[bucket] += 1;
    readinessCounts[readiness] += 1;
    const group = entriesByOrigin.get(todo.originSessionId) ?? [];
    group.push(entry);
    entriesByOrigin.set(todo.originSessionId, group);

    const activeLink = todo.jobs.find(link => link.active) ?? todo.jobs[todo.jobs.length - 1];
    const ownedJob = activeLink && Object.hasOwn(source.ledger.jobs, activeLink.jobId)
      ? source.ledger.jobs[activeLink.jobId]
      : undefined;
    const job = ownedJob && ownedJob.originSessionId === todo.originSessionId ? ownedJob : undefined;
    const steps = job?.steps ?? [];
    const currentIdx = job?.currentStepId ? steps.findIndex(step => step.stepId === job.currentStepId) : -1;
    const currentStep = currentIdx >= 0 ? steps[currentIdx] : undefined;
    const blockedStep = currentStep?.status === 'blocked'
      ? currentStep
      : steps.find(step => step.status === 'blocked');
    const title = todoPreview(todo.title, WORKBENCH_TODO_TITLE_CHARS);
    const taskHref = activeLink ? `#acp/tasks/${encodeURIComponent(activeLink.jobId)}` : undefined;

    if (bucket === 'attention' || bucket === 'failed' || bucket === 'in_progress') {
      const focus: WorkbenchTodoFocusItem = {
        todoId: todo.todoId,
        originSessionId: todo.originSessionId,
        title,
        lifecycle,
        readiness,
        ...(todo.terminalReason ? { terminalReason: todo.terminalReason } : {}),
        ...(activeLink ? { jobId: activeLink.jobId, taskHref } : {}),
        ...(currentIdx >= 0 && steps.length ? {
          stepIndex: currentIdx + 1,
          stepTotal: steps.length,
          currentStepTitle: todoPreview(currentStep!.title || currentStep!.stepId, WORKBENCH_TODO_TITLE_CHARS),
        } : {}),
        ...(blockedStep?.blockedReason ? { blockedReason: blockedStep.blockedReason } : {}),
        updatedAt: todo.updatedAt,
      };
      if (bucket === 'in_progress') inFlightCandidates.push(focus);
      else attentionCandidates.push(focus);
    }

    const hasTerminal = Boolean(todo.terminalAt && todo.terminalReason);
    if (hasTerminal && todo.terminalAt && todo.terminalReason) {
      const kindMap: Record<NonNullable<TodoItem['terminalReason']>, WorkbenchTodoMilestoneKind> = {
        accepted: 'todo_accepted',
        failed: 'todo_failed',
        canceled: 'todo_canceled',
        superseded: 'todo_superseded',
      };
      pushMilestone({
        id: `todo:${todo.originSessionId}:${todo.todoId}:terminal:${todo.terminalReason}:${todo.terminalAt}`,
        kind: kindMap[todo.terminalReason],
        at: todo.terminalAt,
        originSessionId: todo.originSessionId,
        todoId: todo.todoId,
        title,
        ...(taskHref ? { taskHref } : {}),
      });
    } else {
      // Non-terminal todo: keep only the single latest review/step milestone for this todo.
      let latestTodoMilestone: WorkbenchTodoMilestone | undefined;
      const considerMilestone = (candidate: WorkbenchTodoMilestone) => {
        if (!latestTodoMilestone || candidate.at >= latestTodoMilestone.at) {
          latestTodoMilestone = candidate;
        }
      };

      for (const review of todo.reviews) {
        if (review.reviewStatus !== 'accepted' && review.reviewStatus !== 'changes_requested') continue;
        considerMilestone({
          id: `review:${todo.originSessionId}:${todo.todoId}:${review.reviewId}`,
          kind: review.reviewStatus === 'accepted' ? 'review_accepted' : 'review_changes_requested',
          at: review.recordedAt,
          originSessionId: todo.originSessionId,
          todoId: todo.todoId,
          title,
          ...(taskHref ? { taskHref } : {}),
        });
      }

      for (const link of todo.jobs) {
        const candidateJob = Object.hasOwn(source.ledger.jobs, link.jobId) ? source.ledger.jobs[link.jobId] : undefined;
        if (!candidateJob || candidateJob.originSessionId !== todo.originSessionId || !candidateJob.steps?.length) continue;
        const linkHref = `#acp/tasks/${encodeURIComponent(link.jobId)}`;
        for (const step of candidateJob.steps) {
          if (step.asyncTodoId && step.asyncTodoId !== todo.todoId) continue;
          const stepTitle = todoPreview(step.title || step.stepId, WORKBENCH_TODO_TITLE_CHARS);
          const stepTodoId = step.asyncTodoId ?? todo.todoId;
          if (step.status === 'blocked' && step.updatedAt) {
            const dedupe = `${link.jobId}:${step.stepId}:blocked:${step.updatedAt}`;
            if (!seenJobSteps.has(dedupe)) {
              seenJobSteps.add(dedupe);
              considerMilestone({
                id: `step:${dedupe}`,
                kind: 'step_blocked',
                at: step.updatedAt,
                originSessionId: todo.originSessionId,
                todoId: stepTodoId,
                title,
                stepTitle,
                ...(step.blockedReason ? { blockedReason: step.blockedReason } : {}),
                taskHref: linkHref,
              });
            }
          } else if (step.status === 'awaiting_approval' && step.updatedAt) {
            const dedupe = `${link.jobId}:${step.stepId}:awaiting:${step.updatedAt}`;
            if (!seenJobSteps.has(dedupe)) {
              seenJobSteps.add(dedupe);
              considerMilestone({
                id: `step:${dedupe}`,
                kind: 'step_awaiting_approval',
                at: step.updatedAt,
                originSessionId: todo.originSessionId,
                todoId: stepTodoId,
                title,
                stepTitle,
                taskHref: linkHref,
              });
            }
          } else if (step.passedAt) {
            const dedupe = `${link.jobId}:${step.stepId}:passed:${step.passedAt}`;
            if (!seenJobSteps.has(dedupe)) {
              seenJobSteps.add(dedupe);
              considerMilestone({
                id: `step:${dedupe}`,
                kind: 'step_passed',
                at: step.passedAt,
                originSessionId: todo.originSessionId,
                todoId: stepTodoId,
                title,
                stepTitle,
                taskHref: linkHref,
              });
            }
          }
        }
      }
      if (latestTodoMilestone) pushMilestone(latestTodoMilestone);
    }
  }

  const waves: WorkbenchTodoWaveSummary[] = [];
  const watchdog: WorkbenchTodoWatchdogSummary = {
    nudgedOrigins: 0,
    totalNudgesInEpoch: 0,
    circuitOpenOrigins: [],
  };
  const boards = source.ledger.asyncTodos ?? {};

  for (const origin of origins) {
    const board = boards[origin];
    if (!board) continue;
    const originEntries = entriesByOrigin.get(origin) ?? [];
    const depths = computeTodoLayerDepths(originEntries.map(item => item.todo));
    const waveMap = new Map<string, {
      key: string; kind: 'wave' | 'layer'; label: string; minDepth: number; minOrder: number;
      buckets: WorkbenchTodoProgressBuckets; total: number;
    }>();
    for (const item of originEntries) {
      const explicit = explicitWaveLabel(item.todo);
      const depth = depths.get(item.todo.todoId) ?? 0;
      const key = explicit !== undefined ? `wave:${explicit}` : `layer:${depth}`;
      const existing = waveMap.get(key) ?? {
        key: multiOrigin ? `${origin}:${key}` : key,
        kind: explicit !== undefined ? 'wave' as const : 'layer' as const,
        label: explicit !== undefined ? explicit : String(depth + 1),
        minDepth: depth,
        minOrder: item.todo.order,
        buckets: emptyProgressBuckets(),
        total: 0,
      };
      existing.minDepth = Math.min(existing.minDepth, depth);
      existing.minOrder = Math.min(existing.minOrder, item.todo.order);
      existing.total += 1;
      existing.buckets[classifyWorkbenchTodoBucket({
        lifecycle: item.lifecycle, readiness: item.readiness, terminalReason: item.todo.terminalReason,
      })] += 1;
      waveMap.set(key, existing);
    }
    const sortedWaves = [...waveMap.values()].sort((a, b) => (a.minDepth - b.minDepth)
      || (a.minOrder - b.minOrder) || a.key.localeCompare(b.key));
    sortedWaves.forEach((wave, index) => {
      waves.push({
        key: wave.key,
        kind: wave.kind,
        label: wave.label,
        ...(multiOrigin ? { originSessionId: origin } : {}),
        order: index,
        total: wave.total,
        buckets: wave.buckets,
        status: waveStatusOf(wave.buckets),
      });
    });

    // Wave settlements as milestones (skip when filtering by a caseId that owns no items on this board).
    if (board.waveSettlements && (caseIdFilter === undefined || originEntries.length > 0)) {
      for (const [dedupeKey, settledAt] of Object.entries(board.waveSettlements)) {
        const rawWaveKey = dedupeKey.split('#')[0] ?? dedupeKey;
        const cleanLabel = rawWaveKey.startsWith('wave:')
          ? rawWaveKey.slice('wave:'.length)
          : rawWaveKey.startsWith('depends:')
            ? (rawWaveKey.slice('depends:'.length) || 'root')
            : rawWaveKey;
        pushMilestone({
          id: `wave:${origin}:${dedupeKey}`,
          kind: 'wave_settled',
          at: settledAt,
          originSessionId: origin,
          title: todoPreview(cleanLabel || 'wave', 80),
        });
      }
    }

    const wd = board.watchdog;
    if (wd && (wd.nudgesInEpoch > 0 || wd.circuitOpen === true)) {
      if (wd.nudgesInEpoch > 0) {
        watchdog.nudgedOrigins += 1;
        watchdog.totalNudgesInEpoch += wd.nudgesInEpoch;
      }
      if (wd.lastNudgeAt && (!watchdog.lastNudgeAt || wd.lastNudgeAt > watchdog.lastNudgeAt)) {
        watchdog.lastNudgeAt = wd.lastNudgeAt;
      }
      const boardItems = Object.values(board.items);
      // SUMMARY-ONLY HEURISTIC — not the gate. The authoritative Watchdog budget is the MIN of
      // maxNudges over the fresh (not-yet-reminded) candidates plus the quiet/lastNudge checks, so
      // this rough pill (max over all board items) may over- or under-report and never suppresses a
      // nudge on its own. It exists only to hint that the Watchdog is near a cap on the page.
      const maxNudges = boardItems.length
        ? Math.max(...boardItems.map(item => item.wakePolicy.maxNudges))
        : 1;
      if (wd.circuitOpen === true || wd.nudgesInEpoch >= maxNudges) watchdog.circuitOpenOrigins.push(origin);
    }
  }

  attentionCandidates.sort((a, b) => (attentionRank(a) - attentionRank(b))
    || (b.updatedAt < a.updatedAt ? -1 : b.updatedAt > a.updatedAt ? 1 : 0)
    || a.todoId.localeCompare(b.todoId));
  inFlightCandidates.sort((a, b) => (b.updatedAt < a.updatedAt ? -1 : b.updatedAt > a.updatedAt ? 1 : 0)
    || a.todoId.localeCompare(b.todoId));

  const milestones = [...milestoneMap.values()]
    .sort((a, b) => (b.at < a.at ? -1 : b.at > a.at ? 1 : 0) || a.id.localeCompare(b.id))
    .slice(0, WORKBENCH_TODO_MILESTONES_MAX);

  const total = entries.length;
  const effectiveTotal = Math.max(0, total - buckets.superseded);
  const completionPercent = effectiveTotal > 0 ? Math.round((buckets.completed / effectiveTotal) * 100) : 0;

  return {
    total,
    effectiveTotal,
    completionPercent,
    buckets,
    readinessCounts,
    waves,
    attentionItems: attentionCandidates.slice(0, WORKBENCH_TODO_FOCUS_MAX),
    inFlightItems: inFlightCandidates.slice(0, WORKBENCH_TODO_FOCUS_MAX),
    milestones,
    watchdog,
    visibleOrigins: [...origins],
    traceProjection: buildWorkbenchTodoTraceProjection(entries),
  };
}

/**
 * `GET /workbench/todos`: one page of the scoped, filtered Todo rows.
 *
 * An unauthorized or unknown `originSessionId` answers an EMPTY page with a zero revision — never a
 * fallback to every board. `counts` and `summary` describe the scoped set BEFORE the lifecycle filter
 * and pagination (so a UI can show accurate global progress while filtering or paging), and always
 * respect `allowedOrigins` and `caseId`.
 */
export function listWorkbenchTodos(source: WorkbenchSource, query: WorkbenchTodoQuery = {}): WorkbenchTodoList {
  const offset = Number.isSafeInteger(query.offset) && (query.offset ?? 0) > 0 ? query.offset! : 0;
  const limit = Number.isSafeInteger(query.limit) && (query.limit ?? 0) > 0
    ? Math.min(query.limit!, WORKBENCH_TODO_LIMIT_MAX) : WORKBENCH_TODO_LIMIT_DEFAULT;
  const counts: Record<TodoLifecycle, number> = { active: 0, parked_waiting: 0, blocked_human: 0, terminal: 0 };
  const boards = source.ledger.asyncTodos ?? {};
  const origins = visibleTodoOrigins(source, query.originSessionId);
  const allScoped: { board: AsyncTodoBoard; todo: TodoItem; lookup: TodoJobLookup; lifecycle: TodoLifecycle; readiness: WorkbenchTodoReadiness; traceStats: WorkbenchTodoTraceStats }[] = [];
  const filtered: typeof allScoped = [];
  const attemptsByJob = todoAttemptIndex(source.ledger);
  const traceNow = source.now ?? Date.now();
  for (const origin of origins) {
    const board = boards[origin];
    if (!board) continue;
    const lookup = workbenchTodoJobLookup(source, origin);
    for (const todo of Object.values(board.items)) {
      if (query.caseId !== undefined && todo.caseId !== query.caseId) continue;
      const lifecycle = todoLiveLifecycle(todo, board, lookup);
      const readiness = workbenchTodoReadiness(todo, board, lookup, lifecycle);
      const traceStats = todoTraceStats(source.ledger, todo, attemptsByJob, traceNow);
      counts[lifecycle] += 1;
      const entry = { board, todo, lookup, lifecycle, readiness, traceStats };
      allScoped.push(entry);
      if (query.lifecycle !== undefined && lifecycle !== query.lifecycle) continue;
      filtered.push(entry);
    }
  }
  filtered.sort((a, b) => (a.todo.originSessionId === b.todo.originSessionId
    ? (a.todo.order === b.todo.order
      ? (a.todo.todoId < b.todo.todoId ? -1 : a.todo.todoId > b.todo.todoId ? 1 : 0)
      : a.todo.order - b.todo.order)
    : (a.todo.originSessionId < b.todo.originSessionId ? -1 : 1)));
  const boardRevision = origins.reduce((max, origin) => Math.max(max, boards[origin]?.boardRevision ?? 0), 0);
  const summary = buildWorkbenchTodoSummary(source, origins, allScoped, query.caseId);
  // S1: the derived relation scope. ONE derivation per request, computed from the CURRENT ledger
  // bytes and then reused by every row of this page — the rows and the scope summary therefore can
  // never disagree, and nothing is cached between requests.
  const wanted = query.todoIds !== undefined ? new Set(query.todoIds) : undefined;
  const scopedIds = filtered
    .map(entry => entry.todo.todoId)
    .filter(todoId => wanted === undefined || wanted.has(todoId));
  const derived = deriveTodoRelationProjection(source.ledger, {
    ...(query.originSessionId !== undefined ? { originSessionId: query.originSessionId } : {}),
    ...(source.allowedOrigins !== undefined ? { allowedOrigins: source.allowedOrigins } : {}),
    ...(query.caseId !== undefined ? { caseId: query.caseId } : {}),
    ...(query.rootTodoId !== undefined ? { rootTodoId: query.rootTodoId } : {}),
    ...(query.maxDepth !== undefined ? { maxDepth: query.maxDepth } : {}),
    todoIds: scopedIds,
    limit,
    offset,
  });
  const byTodoId = new Map(filtered.map(entry => [derivedRowKey(entry.todo), entry]));
  // A root expansion OR an explicit todoIds filter is resolved BY the derivation, so the page is then
  // exactly the derived slice — otherwise `total` (derived) and `items` (unfiltered) would contradict.
  const expanded = query.rootTodoId !== undefined || query.maxDepth !== undefined || wanted !== undefined;
  const page = expanded
    ? derived.scope.items
      .map(row => byTodoId.get(derivedRowKey(row)))
      .filter((entry): entry is (typeof filtered)[number] => entry !== undefined)
    : filtered.slice(offset, offset + limit);
  return {
    ...(query.originSessionId !== undefined ? { originSessionId: query.originSessionId } : {}),
    boardRevision,
    total: expanded ? derived.scope.pagination.total : scopedIds.length,
    offset,
    limit,
    counts,
    items: page.map(entry => projectWorkbenchTodoRow(source, entry.board, entry.todo, entry.lookup, entry.lifecycle,
      entry.traceStats, derived.rows.get(derivedRowKey(entry.todo)))),
    summary,
    derivedRelationsScope: derived.scope,
  };
}

/**
 * `GET /workbench/todos/:todoId`: one row, or `undefined` for EVERY negative answer.
 *
 * A hidden origin, a todo that lives in another origin and a todo that does not exist are deliberately
 * indistinguishable (404), so the route cannot be used to probe what exists elsewhere (§6.5).
 */
export function getWorkbenchTodo(source: WorkbenchSource, todoId: string, originSessionId?: string,
  options: { caseId?: string; rootTodoId?: string; maxDepth?: number } = {}): WorkbenchTodoDetail | undefined {
  const boards = source.ledger.asyncTodos ?? {};
  for (const origin of visibleTodoOrigins(source, originSessionId)) {
    const board = boards[origin];
    if (!board || !Object.hasOwn(board.items, todoId)) continue;
    const todo = board.items[todoId];
    if (!todo) continue;
    // The scope is the todo's OWN origin, so a detail can never widen the allow-list.
    const derived = deriveTodoRelationProjection(source.ledger, {
      originSessionId: origin,
      ...(source.allowedOrigins !== undefined ? { allowedOrigins: source.allowedOrigins } : {}),
      ...((options.caseId ?? todo.caseId) !== undefined ? { caseId: options.caseId ?? todo.caseId } : {}),
      ...(options.rootTodoId !== undefined ? { rootTodoId: options.rootTodoId } : {}),
      ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
      todoIds: [todoId],
      limit: 1,
      offset: 0,
    });
    return {
      ...projectWorkbenchTodoRow(source, board, todo, undefined, undefined, undefined, derived.rows.get(derivedRowKey(todo))),
      boardRevision: board.boardRevision,
      derivedRelationsScope: derived.scope,
    };
  }
  return undefined;
}
