/**
 * One read-only queue of everything a person still has to decide.
 * The approvals tab, the sidebar badge and a case inbox all call this, so they cannot drift apart.
 */
import type { Handoff } from './handoff.js';
import type { HumanReviewRequest } from './human-review.js';
import { projectProcessRequest, type ProcessRequest } from './process-request.js';
import { isGovernanceProposalKind, type Ticket, type TicketProposal } from './ticket.js';
import { describeTaskDevelopment } from './agent-registry.js';
import type { WorkbenchSource } from './workbench.js';
import type { LedgerJob } from './ledger.js';
import type { BlockedReason, CompanionSessionRole, FrozenStepArtifact, StepGateReceipts, StepRecord } from './step-orchestration.js';

export type ApprovalKind = 'process_request' | 'step_gate' | 'review' | 'handoff' | 'proposal';
/** Everything except the step-level gate: a case inbox keeps this narrower kind so its own projection stays unchanged. */
export type CaseApprovalKind = Exclude<ApprovalKind, 'step_gate'>;
export type ApprovalChannel = 'trial' | 'formal' | 'standalone';

export interface ApprovalCounts {
  process_request: number;
  step_gate: number;
  review: number;
  handoff: number;
  proposal: number;
}

/** A handoff the page can accept or reject without reading the case again. */
export interface ApprovalHandoff {
  handoffId: string;
  toTargetId: string;
  purpose: string;
  reason: string;
  artifactRevision: string;
  artifactDigest: string;
  snapshots?: Handoff['snapshots'];
}

/** The step-level facts a person needs to release or recover one `awaiting_approval` / `blocked` step. */
export interface ApprovalStepGate {
  stepId: string;
  stepTitle: string;
  /** 1-based position of this step in the job's ordered steps. */
  stepIndex: number;
  totalSteps: number;
  mode: 'awaiting_approval' | 'blocked';
  blockedReason?: BlockedReason;
  blockedSessionRole?: CompanionSessionRole;
  blockedDetail?: string;
  resultRevision?: string;
  resultDigest?: string;
  gateReceipts: StepGateReceipts;
  frozenArtifacts?: FrozenStepArtifact[];
}

export interface ApprovalItem {
  kind: CaseApprovalKind;
  id: string;
  jobId: string;
  originSessionId: string;
  caseId?: string;
  channel: ApprovalChannel;
  title: string;
  summary: string;
  createdAt: string;
  updatedAt: string;
  canDecide: boolean;
  deadlineAt?: string;
  revision?: string;
  digest?: string;
  roleId?: string;
  proposalId?: string;
  proposalKind?: TicketProposal['kind'];
  text?: string;
  evidence?: string;
  /** The pending process request, so the page can answer it in place. */
  processRequest?: ProcessRequest & { canAnswer: boolean };
  handoff?: ApprovalHandoff;
  /** Present only on a `step_gate` item. */
  stepGate?: ApprovalStepGate;
}

/** A `step_gate` item: a normal approval item whose `kind` is `step_gate` and which always names its step gate. */
export type StepGateApprovalItem = Omit<ApprovalItem, 'kind' | 'stepGate'> & { kind: 'step_gate'; stepGate: ApprovalStepGate };

export type AnyApprovalItem = ApprovalItem | StepGateApprovalItem;

export interface ApprovalsView {
  totalPending: number;
  counts: ApprovalCounts;
  /** Newest `createdAt` among the pending items, or null when the queue is empty. */
  latestCreatedAt: string | null;
  items: AnyApprovalItem[];
}

/** The narrow view a scoped (case inbox) read returns: it never carries a step-level gate item. */
export interface ScopedApprovalsView {
  totalPending: number;
  counts: ApprovalCounts;
  latestCreatedAt: string | null;
  items: ApprovalItem[];
}

export interface ApprovalsScope {
  /** Only items whose job is in this set. A case inbox passes its jobs. */
  jobIds?: ReadonlySet<string>;
  /** When set, a proposal must also name this case. */
  caseId?: string;
}

const PRIORITY: Record<ApprovalKind, number> = { process_request: 0, step_gate: 1, review: 2, handoff: 3, proposal: 4 };
const emptyCounts = (): ApprovalCounts => ({ process_request: 0, step_gate: 0, review: 0, handoff: 0, proposal: 0 });

function channelOf(source: WorkbenchSource, jobId: string): ApprovalChannel {
  const job = source.ledger.jobs[jobId];
  const attempt = job ? source.ledger.attempts[job.currentAttemptId] : undefined;
  const snapshot = attempt?.targetSnapshot as { development?: unknown; targetKind?: unknown; targetName?: unknown } | undefined;
  const resident = snapshot?.targetKind === 'resident_agent';
  const name = typeof snapshot?.targetName === 'string' ? snapshot.targetName : undefined;
  return describeTaskDevelopment(snapshot?.development, { targetId: job?.targetId ?? '', resident, ...(name ? { residentName: name } : {}) }).channel;
}

function visible(source: WorkbenchSource, jobId: string, scope?: ApprovalsScope): boolean {
  const job = source.ledger.jobs[jobId];
  if (!job) return false;
  if (source.allowedOrigins && !source.allowedOrigins.includes(job.originSessionId)) return false;
  if (scope?.jobIds && !scope.jobIds.has(jobId)) return false;
  return true;
}

function reviewItem(source: WorkbenchSource, review: HumanReviewRequest): ApprovalItem | undefined {
  if (review.status !== 'pending' || review.reviewerId !== source.actorId) return;
  const job = source.ledger.jobs[review.jobId];
  if (!job) return;
  return { kind: 'review', id: review.reviewId, jobId: review.jobId, originSessionId: job.originSessionId,
    ...(job.caseId ? { caseId: job.caseId } : {}), channel: channelOf(source, review.jobId), title: review.title,
    summary: `确认 ${review.revision}`, createdAt: review.createdAt, updatedAt: review.updatedAt, canDecide: true,
    revision: review.revision, digest: review.digest };
}

function processItem(source: WorkbenchSource, request: ProcessRequest, now: number): ApprovalItem | undefined {
  const projected = projectProcessRequest(request, now);
  if (projected.status !== 'pending') return;
  const job = source.ledger.jobs[request.jobId];
  if (!job) return;
  const title = projected.kind === 'plan' ? '计划待批准' : projected.kind === 'permission' ? `工具「${projected.toolTitle ?? ''}」待批准` : '有待回答的问题';
  const summary = projected.kind === 'plan' ? projected.planContent ?? '' : projected.kind === 'permission' ? projected.toolTitle ?? '' : projected.questions?.[0]?.question ?? '';
  return { kind: 'process_request', id: projected.requestId, jobId: request.jobId, originSessionId: job.originSessionId,
    ...(job.caseId ? { caseId: job.caseId } : {}), channel: channelOf(source, request.jobId), title, summary,
    createdAt: projected.createdAt, updatedAt: projected.updatedAt, canDecide: true, deadlineAt: projected.deadlineAt,
    processRequest: { ...projected, canAnswer: true } };
}

function handoffItem(source: WorkbenchSource, handoff: Handoff): ApprovalItem | undefined {
  if (handoff.status !== 'proposed') return;
  const job = source.ledger.jobs[handoff.fromJobId];
  if (!job) return;
  return { kind: 'handoff', id: handoff.handoffId, jobId: handoff.fromJobId, originSessionId: job.originSessionId,
    caseId: handoff.caseId, channel: channelOf(source, handoff.fromJobId), title: '交接提议',
    summary: `${handoff.reason}（交给 ${handoff.toTargetId}）`, createdAt: handoff.createdAt, updatedAt: handoff.updatedAt,
    canDecide: true, revision: handoff.artifactRevision, digest: handoff.artifactDigest,
    handoff: { handoffId: handoff.handoffId, toTargetId: handoff.toTargetId, purpose: handoff.purpose, reason: handoff.reason,
      artifactRevision: handoff.artifactRevision, artifactDigest: handoff.artifactDigest, ...(handoff.snapshots ? { snapshots: handoff.snapshots } : {}) } };
}

const PROPOSAL_TITLES: Partial<Record<TicketProposal['kind'], string>> = {
  locked: '规范红线',
  check: '检查项提议',
  eval_change: '考卷变更提议',
  permission_escalation: '越权申请提议',
  promote_formal: '晋升 formal 提议',
};

function proposalItem(source: WorkbenchSource, jobId: string, ticket: Ticket, proposal: TicketProposal, scope?: ApprovalsScope): ApprovalItem | undefined {
  if (proposal.state !== 'open') return;
  if (proposal.kind !== 'locked' && proposal.kind !== 'check' && !isGovernanceProposalKind(proposal.kind)) return;
  if (scope?.caseId && ticket.caseId !== scope.caseId) return;
  const job = source.ledger.jobs[jobId];
  if (!job) return;
  return { kind: 'proposal', id: `${jobId}:${proposal.id}`, jobId, originSessionId: job.originSessionId,
    caseId: ticket.caseId || job.caseId, channel: channelOf(source, jobId),
    title: PROPOSAL_TITLES[proposal.kind] ?? '规范提议', summary: proposal.text,
    createdAt: job.updatedAt, updatedAt: job.updatedAt, canDecide: true, roleId: ticket.roleId,
    proposalId: proposal.id, proposalKind: proposal.kind, text: proposal.text,
    ...(proposal.evidence ? { evidence: proposal.evidence } : {}) };
}

const BLOCKED_REASON_LABEL: Record<BlockedReason, string> = {
  bounce_limit_exceeded: '打回超限', session_lost: '会话断连', gate_error: '门禁异常',
};
const SESSION_ROLE_LABEL: Record<CompanionSessionRole, string> = {
  executor: '执行工位', checker: '交叉复审', evaluator: '评分评价',
};

/** One step waiting for a person: `awaiting_approval` (release) or `blocked` (recover). `running`/`checking`/... never qualify. */
function stepGateItem(source: WorkbenchSource, job: LedgerJob, step: StepRecord, index: number): StepGateApprovalItem | undefined {
  if (step.status !== 'awaiting_approval' && step.status !== 'blocked') return;
  const total = job.steps!.length, k = index + 1;
  const blocked = step.status === 'blocked';
  const mode: ApprovalStepGate['mode'] = blocked ? 'blocked' : 'awaiting_approval';
  const reasonLabel = step.blockedReason ? BLOCKED_REASON_LABEL[step.blockedReason] : '阻塞待处理';
  const roleLabel = step.blockedSessionRole ? SESSION_ROLE_LABEL[step.blockedSessionRole] : undefined;
  const title = blocked
    ? `第 ${k}/${total} 步 · ${step.title} · 阻塞待处理（${reasonLabel}${roleLabel ? `：${roleLabel}` : ''}）`
    : `第 ${k}/${total} 步 · ${step.title} · 待人工放行`;
  const summary = blocked
    ? (step.blockedDetail ? `阻塞原因：${reasonLabel}${roleLabel ? `（${roleLabel}）` : ''}；${step.blockedDetail}` : `阻塞原因：${reasonLabel}${roleLabel ? `（${roleLabel}）` : ''}`)
    : `三道自动检查已通过，等待人工放行${step.resultRevision ? `（${step.resultRevision}）` : ''}。`;
  const stepGate: ApprovalStepGate = {
    stepId: step.stepId, stepTitle: step.title, stepIndex: k, totalSteps: total, mode,
    ...(step.blockedReason ? { blockedReason: step.blockedReason } : {}),
    ...(step.blockedSessionRole ? { blockedSessionRole: step.blockedSessionRole } : {}),
    ...(step.blockedDetail ? { blockedDetail: step.blockedDetail } : {}),
    ...(step.resultRevision ? { resultRevision: step.resultRevision } : {}),
    ...(step.resultDigest ? { resultDigest: step.resultDigest } : {}),
    gateReceipts: step.gateReceipts,
    ...(step.frozenArtifacts ? { frozenArtifacts: step.frozenArtifacts } : {}),
  };
  return { kind: 'step_gate', id: `${job.jobId}:${step.stepId}`, jobId: job.jobId, originSessionId: job.originSessionId,
    ...(job.caseId ? { caseId: job.caseId } : {}), channel: channelOf(source, job.jobId), title, summary,
    createdAt: step.updatedAt || job.updatedAt, updatedAt: step.updatedAt || job.updatedAt,
    canDecide: true, ...(step.resultRevision ? { revision: step.resultRevision } : {}),
    ...(step.resultDigest ? { digest: step.resultDigest } : {}), stepGate };
}

/** Pending process requests, reviews this person may decide, proposed handoffs, open locked/check proposals and step gates. */
export function projectApprovals(source: WorkbenchSource, scope: ApprovalsScope): ScopedApprovalsView;
export function projectApprovals(source: WorkbenchSource): ApprovalsView;
export function projectApprovals(source: WorkbenchSource, scope?: ApprovalsScope): ApprovalsView | ScopedApprovalsView {
  const now = source.now ?? Date.now();
  const items: AnyApprovalItem[] = [];
  for (const request of source.processRequests ?? []) {
    if (!visible(source, request.jobId, scope)) continue;
    const item = processItem(source, request, now);
    if (item) items.push(item);
  }
  // A step-level gate is only surfaced on the global approvals queue. Any scoped read (e.g. a case
  // inbox, whose own projection type carries no `step_gate` kind) stays narrow and reaches the same
  // steps via the task detail page.
  if (!scope) {
    for (const job of Object.values(source.ledger.jobs)) {
      if (!job.steps?.length) continue;
      if (!visible(source, job.jobId, scope)) continue;
      job.steps.forEach((step, index) => {
        const item = stepGateItem(source, job, step, index);
        if (item) items.push(item);
      });
    }
  }
  for (const review of source.reviews) {
    if (!visible(source, review.jobId, scope)) continue;
    const item = reviewItem(source, review);
    if (item) items.push(item);
  }
  for (const handoff of source.ledger.handoffs ?? []) {
    if (!visible(source, handoff.fromJobId, scope)) continue;
    const item = handoffItem(source, handoff);
    if (item) items.push(item);
  }
  for (const [jobId, ticket] of Object.entries(source.ledger.tickets ?? {})) {
    if (!visible(source, jobId, scope)) continue;
    for (const proposal of ticket.proposals) {
      const item = proposalItem(source, jobId, ticket, proposal, scope);
      if (item) items.push(item);
    }
  }
  items.sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind] || a.createdAt.localeCompare(b.createdAt));
  const counts = emptyCounts();
  for (const item of items) counts[item.kind] += 1;
  const latestCreatedAt = items.reduce<string | null>((latest, item) => !latest || item.createdAt > latest ? item.createdAt : latest, null);
  return { totalPending: items.length, counts, latestCreatedAt, items };
}
