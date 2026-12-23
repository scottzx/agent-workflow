/**
 * P1-6 execution core: versioned ticket_submit submissions, digest snapshots, idempotency records,
 * derived approval/chief-review facts, and stale human-gate invalidation hooks.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { LedgerJobView } from './ledger.js';
import type { StepRecord } from './step-orchestration.js';
import {
  pendingItems,
  pendingSelfChecks,
  type Ticket,
  type TicketActor,
  type TicketChange,
  type TicketSelfCheck,
  type TicketStatus,
  TicketError,
} from './ticket.js';

/** M1: executor may edit ticket fields in these statuses (repeat submit path included). */
export const EXECUTOR_TICKET_EDIT_STATUSES: readonly TicketStatus[] = ['drafting', 'in_revision', 'ready_for_review'];

export interface TicketSubmissionArtifact {
  path: string;
  digest?: string;
  size?: number;
  /** Worker-declared artifact without verified hash/size. */
  unverified?: boolean;
}

export interface TicketSubmissionSelfCheckSnapshot {
  id: string;
  kind: TicketSelfCheck['kind'];
  severity: 'must' | 'should';
  state: TicketSelfCheck['state'];
  note?: string;
  stepId?: string;
}

export interface TicketSubmission {
  submissionId: string;
  revision: number;
  parentSubmissionId?: string;
  digest: string;
  summary?: string;
  contentPointer?: string;
  statusAtSubmission: TicketStatus;
  source: 'worker';
  userGuidanceProvenance: 'session_asserted';
  guidanceMessageId?: string;
  round: number;
  stepId?: string;
  /** M9: frozen at submit instant; never recomputed from live selfChecks after persist. */
  selfChecksSnapshot: TicketSubmissionSelfCheckSnapshot[];
  artifacts?: TicketSubmissionArtifact[];
  submittedAt: string;
}

/** S4: persisted convenience mirror; authoritative facts remain status + latest submission. */
export interface TicketApproval {
  revision: number;
  latestSubmissionId: string;
}

export interface TicketSubmitIdempotencyRecord {
  jobId: string;
  stepKey: string;
  round: number;
  submissionId: string;
  revision: number;
  digest: string;
}

export interface ExecutorTicketSubmitPayload {
  round: number;
  actor: TicketActor;
  stepId?: string;
  validStepIds?: readonly string[];
  summary?: string;
  contentPointer?: string;
  guidanceMessageId?: string;
  artifacts?: TicketSubmissionArtifact[];
  forceResubmit?: boolean;
}

const fail = (message: string): never => { throw new TicketError(message); };

/**
 * M5 idempotency domain: (jobId, stepId, round, clientRequestId).
 * `round` must be part of the storage key so a new round starts in its own key domain rather than
 * colliding with (or being swallowed by) an earlier round's replay record.
 */
export function ticketSubmitIdempotencyKey(jobId: string, stepId: string | undefined, round: number, clientRequestId: string): string {
  return `ticket-submit:${jobId}:${stepId ?? '_'}:${round}:${clientRequestId}`;
}

/** Pre-round key format; retained only to recognize in-flight records written before round-scoped keys. */
export function legacyTicketSubmitIdempotencyKey(jobId: string, stepId: string | undefined, clientRequestId: string): string {
  return `ticket-submit:${jobId}:${stepId ?? '_'}:${clientRequestId}`;
}

/**
 * Look up a replay record for the current round. A legacy unscoped record is honored only within its own
 * round (read-only, no key rewriting); legacy records from other rounds never block a new round.
 */
export function findTicketSubmitReplay(
  requests: Record<string, TicketSubmitIdempotencyRecord> | undefined,
  jobId: string,
  stepId: string | undefined,
  round: number,
  clientRequestId: string,
): TicketSubmitIdempotencyRecord | undefined {
  if (!requests) return undefined;
  const key = ticketSubmitIdempotencyKey(jobId, stepId, round, clientRequestId);
  const direct = requests[key];
  if (direct) return direct.round === round ? direct : undefined;
  const legacy = requests[legacyTicketSubmitIdempotencyKey(jobId, stepId, clientRequestId)];
  return legacy?.round === round ? legacy : undefined;
}

export function snapshotSelfChecks(ticket: Ticket, stepId?: string): TicketSubmissionSelfCheckSnapshot[] {
  const inScope = (entryStepId: string | undefined) =>
    stepId === undefined || entryStepId === undefined || entryStepId === stepId;
  return (ticket.selfChecks ?? []).filter(check => inScope(check.stepId)).map(check => ({
    id: check.id,
    kind: check.kind,
    severity: check.severity,
    state: check.state,
    ...(check.note ? { note: check.note } : {}),
    ...(check.stepId ? { stepId: check.stepId } : {}),
  }));
}

/** M9 (+ declared artifacts / optional summary): digest fixed for a submission revision. */
export function computeSubmissionDigest(
  snapshot: TicketSubmissionSelfCheckSnapshot[],
  artifacts: TicketSubmissionArtifact[] | undefined,
  summary?: string,
): string {
  const parts: string[] = [JSON.stringify(snapshot)];
  if (artifacts?.length) {
    const normalized = artifacts.map(item => {
      const digest = item.digest?.trim() ?? '';
      const size = typeof item.size === 'number' ? String(item.size) : '';
      const verified = item.unverified ? 'unverified' : 'declared';
      return `${item.path}:${digest}:${size}:${verified}`;
    }).sort();
    parts.push(normalized.join('|'));
  }
  if (summary?.trim()) parts.push(summary.trim());
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

export function latestSubmission(ticket: Ticket): TicketSubmission | undefined {
  const list = ticket.submissions ?? [];
  return list.length ? list[list.length - 1] : undefined;
}

export function deriveTicketApproval(ticket: Ticket): TicketApproval | undefined {
  const latest = latestSubmission(ticket);
  if (!latest) return undefined;
  return { revision: latest.revision, latestSubmissionId: latest.submissionId };
}

/** S10: derived only; never persisted. */
export function isChiefReviewPending(ticket: Ticket, step: StepRecord | undefined): boolean {
  return ticket.status === 'ready_for_review' && step?.status === 'running';
}

/** S4: chief rejected when human gate requested changes and step candidate was cleared for resubmit. */
export function isChiefReviewRejected(ticket: Ticket, step: StepRecord | undefined): boolean {
  const human = step?.gateReceipts.human;
  if (!human || human.outcome !== 'changes_requested') return false;
  return ticket.status === 'ready_for_review' || ticket.status === 'in_revision';
}

export function validateDeclaredArtifacts(artifacts: TicketSubmissionArtifact[] | undefined): void {
  if (!artifacts?.length) return;
  for (const item of artifacts) {
    if (!item.path.trim()) fail('产物路径不能为空');
    if (item.unverified) continue;
    if (!item.digest?.trim()) fail(`产物 ${item.path} 声明校验时必须提供 digest`);
  }
}

function validateSubmitStepId(ticket: Ticket, stepId: string | undefined, options?: { validStepIds?: readonly string[] }): void {
  if (stepId === undefined) return;
  if (!stepId.trim()) fail('stepId 不能为空');
  if (options?.validStepIds) {
    if (!options.validStepIds.includes(stepId)) fail(`stepId ${stepId} 不是本任务的合法步骤`);
    return;
  }
  const knownStepIds = new Set<string>();
  for (const check of ticket.selfChecks ?? []) if (check.stepId) knownStepIds.add(check.stepId);
  for (const item of ticket.items) if (item.stepId) knownStepIds.add(item.stepId);
  if (knownStepIds.size > 0 && !knownStepIds.has(stepId)) fail(`stepId ${stepId} 不是本任务的合法步骤`);
}

function assertExecutorEditable(ticket: Ticket, what: string): void {
  if (!EXECUTOR_TICKET_EDIT_STATUSES.includes(ticket.status)) fail(`任务单状态是 ${ticket.status}，${what}`);
}

export function expectExecutorTicketEditable(ticket: Ticket, what: string): void {
  assertExecutorEditable(ticket, what);
}

/** M1 pre-submit gating (pendingItems / pendingSelfChecks unchanged semantics). */
export function assertTicketSubmitPreconditions(ticket: Ticket, stepId?: string): void {
  assertExecutorEditable(ticket, '现在不能提交');
  const left = pendingItems(ticket, stepId);
  const checks = pendingSelfChecks(ticket, stepId);
  const parts: string[] = [];
  if (left.length) parts.push(`还有 ${left.length} 条没处理：${left.map(item => item.id).join('、')}`);
  if (checks.length) parts.push(`还有 ${checks.length} 条必填自检未打卡：${checks.map(check => check.id).join('、')}`);
  if (parts.length) fail(parts.join('；'));
}

export function applyExecutorTicketSubmit(
  ticket: Ticket,
  payload: ExecutorTicketSubmitPayload,
): { ticket: Ticket; changes: TicketChange[]; submission: TicketSubmission; created: boolean } {
  validateSubmitStepId(ticket, payload.stepId, payload.validStepIds ? { validStepIds: payload.validStepIds } : undefined);
  assertTicketSubmitPreconditions(ticket, payload.stepId);
  const snapshot = snapshotSelfChecks(ticket, payload.stepId);
  validateDeclaredArtifacts(payload.artifacts);
  const digest = computeSubmissionDigest(snapshot, payload.artifacts, payload.summary);
  const prior = latestSubmission(ticket);
  if (prior && prior.digest === digest && !payload.forceResubmit) {
    ticket.status = 'ready_for_review';
    ticket.approval = { revision: prior.revision, latestSubmissionId: prior.submissionId };
    return { ticket, changes: [], submission: prior, created: false };
  }
  const revision = prior ? prior.revision + 1 : 1;
  const submission: TicketSubmission = {
    submissionId: randomUUID(),
    revision,
    ...(prior ? { parentSubmissionId: prior.submissionId } : {}),
    digest,
    ...(payload.summary ? { summary: payload.summary } : {}),
    ...(payload.contentPointer ? { contentPointer: payload.contentPointer } : {}),
    statusAtSubmission: ticket.status,
    source: 'worker',
    userGuidanceProvenance: 'session_asserted',
    ...(payload.guidanceMessageId ? { guidanceMessageId: payload.guidanceMessageId } : {}),
    round: payload.round,
    ...(payload.stepId ? { stepId: payload.stepId } : {}),
    selfChecksSnapshot: snapshot,
    ...(payload.artifacts?.length ? { artifacts: structuredClone(payload.artifacts) } : {}),
    submittedAt: new Date().toISOString(),
  };
  ticket.submissions = [...(ticket.submissions ?? []), submission];
  ticket.approval = { revision: submission.revision, latestSubmissionId: submission.submissionId };
  ticket.status = 'ready_for_review';
  const isResubmit = revision > 1;
  ticket.history.push({
    round: payload.round,
    by: payload.actor,
    action: isResubmit ? 'resubmitted' : 'submitted',
    ...(payload.summary ? { summary: payload.summary } : {}),
  });
  const eventType = isResubmit ? 'ticket.resubmitted' : 'ticket.submitted';
  const changes: TicketChange[] = [{
    type: eventType,
    data: {
      actor: payload.actor,
      round: payload.round,
      submissionId: submission.submissionId,
      revision: submission.revision,
      digest: submission.digest,
      createdNewVersion: true,
      ...(payload.forceResubmit ? { forced: true } : {}),
      ...(payload.stepId ? { stepId: payload.stepId } : {}),
    },
  }];
  return { ticket, changes, submission, created: true };
}

/** M7: refuse ticket_submit while an executor companion turn is still in flight for this step. */
export function hasInflightExecutorCompanionTurn(job: LedgerJobView, stepId: string | undefined): boolean {
  if (!stepId) return false;
  for (const attempt of job.attempts ?? []) {
    if (attempt.stepId !== stepId || attempt.sessionRole !== 'executor') continue;
    if (attempt.submissionStatus !== 'accepted') continue;
    if (!job.inFlightAttemptIds.includes(attempt.attemptId)) continue;
    if (attempt.executionStatus === 'completed' || attempt.executionStatus === 'failed' || attempt.executionStatus === 'canceled') continue;
    return true;
  }
  return false;
}

export function stepNeedsStaleCandidateInvalidation(step: StepRecord | undefined): boolean {
  if (!step) return false;
  return step.status === 'awaiting_approval' || (step.status === 'checking' && Boolean(step.resultRevision || step.resultDigest));
}
