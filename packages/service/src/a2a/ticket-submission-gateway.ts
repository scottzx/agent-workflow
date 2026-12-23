/**
 * P1-6 gateway-side ticket submission ledger (single B): revisions, idempotency, and read-only projection.
 * Execution owns ticket state; this module never writes the execution ledger or ticket events.
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pendingItems, unsettledMust, type Ticket, type TicketStatus } from '../execution/ticket.js';
import type { ExecutionStatus } from '../execution/ledger.js';

const id = z.string().trim().min(1).max(512);

export const ticketSubmissionOptionalFieldsSchema = z.object({
  clientRequestId: id.optional(),
  guidanceMessageId: id.optional(),
  forceResubmit: z.boolean().optional(),
  /** Gateway RPC only; stripped before execution ticket_* parsers. */
  questions: z.array(z.object({ id: id, answer: z.string().max(8000) }).strict()).max(20).optional(),
}).strict();

export type TicketSubmissionOptionalFields = z.infer<typeof ticketSubmissionOptionalFieldsSchema>;

export const ticketSubmissionGetSchema = z.object({ originSessionId: id, jobId: id }).strict();

export const reviewerSessionBindSchema = z.object({
  originSessionId: id,
  jobId: id,
  bindByOriginSessionId: id,
  reviewerHost: id,
  reviewerSessionId: id,
}).strict();

export const reviewerSessionGetSchema = z.object({ originSessionId: id, jobId: id }).strict();

export interface TicketSubmissionRecord {
  revision: number;
  submissionId: string;
  requestDigest: string;
  clientRequestId?: string;
  guidanceMessageId?: string;
  source: 'worker';
  userGuidanceProvenance: 'session_asserted';
  attemptId: string;
  sessionId?: string;
  stepId?: string;
  ticketRound: number;
  ticketStatus: TicketStatus;
  /** `ticket.submitted` for the first submission revision, `ticket.resubmitted` for every later revision. */
  event: 'ticket.submitted' | 'ticket.resubmitted';
  submittedAt: string;
  /** Explicit snapshot after submit; never silent-clear pending work in projection. */
  pendingItemIds: string[];
  unsettledMustIds: string[];
}

export interface TicketSubmissionLedger {
  originSessionId: string;
  jobId: string;
  latestRevision: number;
  byClientRequestId: Record<string, TicketSubmissionRecord>;
  byDigest: Record<string, TicketSubmissionRecord>;
  history: TicketSubmissionRecord[];
}

export interface ReviewerSessionBinding {
  originSessionId: string;
  jobId: string;
  reviewerHost: string;
  reviewerSessionId: string;
  boundByOriginSessionId: string;
  boundAt: string;
}

export interface TicketSubmissionProjection {
  originSessionId: string;
  jobId: string;
  latest?: TicketSubmissionRecord;
  history: TicketSubmissionRecord[];
  reviewerSessionId?: string;
  reviewerHost?: string;
  userGuidanceProvenance: 'session_asserted';
}

export class TicketSubmissionError extends Error {
  constructor(readonly code: 'conflict' | 'forbidden' | 'blocked', message: string,
    readonly replay?: TicketSubmissionRecord) {
    super(message);
  }
}

const TERMINAL_EXECUTION = new Set<ExecutionStatus>(['completed', 'failed', 'canceled', 'rejected']);
const BLOCKED_TICKET: TicketStatus[] = ['closed', 'stopped'];

export function ledgerKey(originSessionId: string, jobId: string): string {
  return `${originSessionId}\u0000${jobId}`;
}

export function splitGatewayTicketParams(raw: unknown): { executionParams: Record<string, unknown>; gateway: TicketSubmissionOptionalFields } {
  const record = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {};
  const parsed = ticketSubmissionOptionalFieldsSchema.safeParse({
    ...(record.clientRequestId !== undefined ? { clientRequestId: record.clientRequestId } : {}),
    ...(record.guidanceMessageId !== undefined ? { guidanceMessageId: record.guidanceMessageId } : {}),
    ...(record.forceResubmit !== undefined ? { forceResubmit: record.forceResubmit } : {}),
    ...(record.questions !== undefined ? { questions: record.questions } : {}),
  });
  if (!parsed.success) throw parsed.error;
  delete record.clientRequestId;
  delete record.guidanceMessageId;
  delete record.forceResubmit;
  delete record.questions;
  return { executionParams: record, gateway: parsed.data };
}

export function submissionRequestDigest(input: {
  jobId: string; attemptId: string; stepId?: string; ticketRound: number;
  pendingItemIds: string[]; unsettledMustIds: string[];
}): string {
  const payload = JSON.stringify([
    input.jobId, input.attemptId, input.stepId ?? '', input.ticketRound,
    [...input.pendingItemIds].sort(), [...input.unsettledMustIds].sort(),
  ]);
  return createHash('sha256').update(payload).digest('hex');
}

export function assertTicketSubmitGatewayAllowed(executionStatus: ExecutionStatus, ticket: Ticket): void {
  if (TERMINAL_EXECUTION.has(executionStatus)) {
    throw new TicketSubmissionError('blocked', `任务已终态（${executionStatus}），不能 ticket_submit`);
  }
  if (BLOCKED_TICKET.includes(ticket.status)) {
    throw new TicketSubmissionError('blocked', `任务单已 ${ticket.status}，不能 ticket_submit`);
  }
}

function emptyLedger(originSessionId: string, jobId: string): TicketSubmissionLedger {
  return { originSessionId, jobId, latestRevision: 0, byClientRequestId: {}, byDigest: {}, history: [] };
}

export function projectTicketSubmission(
  ledgers: Record<string, TicketSubmissionLedger> | undefined,
  bindings: Record<string, ReviewerSessionBinding> | undefined,
  originSessionId: string,
  jobId: string,
): TicketSubmissionProjection {
  const key = ledgerKey(originSessionId, jobId);
  const ledger = ledgers?.[key];
  const binding = bindings?.[key];
  const history = ledger?.history ? [...ledger.history] : [];
  const latest = history.length ? history[history.length - 1] : undefined;
  return {
    originSessionId,
    jobId,
    ...(latest ? { latest } : {}),
    history,
    userGuidanceProvenance: 'session_asserted',
    ...(binding ? { reviewerSessionId: binding.reviewerSessionId, reviewerHost: binding.reviewerHost } : {}),
  };
}

export function prepareTicketSubmissionRecord(input: {
  ledger: TicketSubmissionLedger;
  gateway: TicketSubmissionOptionalFields;
  attemptId: string;
  sessionId?: string;
  stepId?: string;
  ticket: Ticket;
  pendingItemIds: string[];
  unsettledMustIds: string[];
}): { record?: TicketSubmissionRecord; replay?: TicketSubmissionRecord } {
  const requestDigest = submissionRequestDigest({
    jobId: input.ledger.jobId,
    attemptId: input.attemptId,
    stepId: input.stepId,
    ticketRound: input.ticket.round,
    pendingItemIds: input.pendingItemIds,
    unsettledMustIds: input.unsettledMustIds,
  });
  if (input.gateway.clientRequestId) {
    const prior = input.ledger.byClientRequestId[input.gateway.clientRequestId];
    if (prior) {
      // §8.1: clientRequestId idempotency wins over digest/forceResubmit. Even when the payload differs,
      // the ORIGINAL submission is returned (no new revision, no error).
      return { replay: prior };
    }
  }
  if (!input.gateway.forceResubmit) {
    const priorDigest = input.ledger.byDigest[requestDigest];
    if (priorDigest) return { replay: priorDigest };
  }
  const revision = input.ledger.latestRevision + 1;
  const record: TicketSubmissionRecord = {
    revision,
    submissionId: randomUUID(),
    requestDigest,
    source: 'worker',
    userGuidanceProvenance: 'session_asserted',
    attemptId: input.attemptId,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.stepId ? { stepId: input.stepId } : {}),
    ...(input.gateway.clientRequestId ? { clientRequestId: input.gateway.clientRequestId } : {}),
    ...(input.gateway.guidanceMessageId ? { guidanceMessageId: input.gateway.guidanceMessageId } : {}),
    ticketRound: input.ticket.round,
    ticketStatus: input.ticket.status,
    event: revision > 1 ? 'ticket.resubmitted' : 'ticket.submitted',
    submittedAt: new Date().toISOString(),
    pendingItemIds: [...input.pendingItemIds],
    unsettledMustIds: [...input.unsettledMustIds],
  };
  return { record };
}

export function commitTicketSubmissionRecord(ledger: TicketSubmissionLedger, record: TicketSubmissionRecord): void {
  ledger.latestRevision = record.revision;
  ledger.history.push(record);
  if (record.clientRequestId) ledger.byClientRequestId[record.clientRequestId] = record;
  ledger.byDigest[record.requestDigest] = record;
}

export function ensureSubmissionLedger(
  store: Record<string, TicketSubmissionLedger> | undefined,
  originSessionId: string,
  jobId: string,
): { map: Record<string, TicketSubmissionLedger>; ledger: TicketSubmissionLedger } {
  const map = store ?? {};
  const key = ledgerKey(originSessionId, jobId);
  const ledger = map[key] ?? emptyLedger(originSessionId, jobId);
  map[key] = ledger;
  return { map, ledger };
}

export function submissionFanoutEventKey(jobId: string, revision: number): string {
  return `submission_update:${jobId}:${revision}`;
}

/** Strip gateway-only keys from executor ticket params (mark/self_check/submit/show). */
export function stripGatewayOnlyTicketFields(raw: unknown): Record<string, unknown> {
  return splitGatewayTicketParams(raw).executionParams;
}

export function snapshotPendingWork(ticket: Ticket, stepId?: string): { pendingItemIds: string[]; unsettledMustIds: string[] } {
  return {
    pendingItemIds: pendingItems(ticket, stepId).map(item => item.id),
    unsettledMustIds: unsettledMust(ticket, stepId).map(item => item.id),
  };
}

export function assertReviewerBindAuthorized(input: {
  bindByOriginSessionId: string;
  jobOriginSessionId: string;
  parentOriginSessionId?: string;
}): void {
  if (input.bindByOriginSessionId === input.jobOriginSessionId) return;
  if (input.parentOriginSessionId && input.bindByOriginSessionId === input.parentOriginSessionId) return;
  throw new TicketSubmissionError('forbidden', '只有任务主归属 origin 或其 structural parent 的 origin 可绑定 reviewerSessionId');
}
