/**
 * P1-6 gateway-side adapter over execution single-A's authoritative ticket submission facts.
 *
 * Execution (`Ticket.submissions[]`, `executorTicketSubmit`, `ticket.submitted` / `ticket.resubmitted`)
 * is the ONLY authority for revision, digest, submissionId and idempotency. This module never mints
 * submission ids, never computes a competing digest, and never decides replay: it strips gateway-only
 * `questions`, forwards the optional submit fields to execution, and projects/announces what execution
 * returned.
 */
import { z } from 'zod';
import type { Ticket, TicketStatus } from '../execution/ticket.js';
import type { ExecutionStatus } from '../execution/ledger.js';

const id = z.string().trim().min(1).max(512);

export const ticketSubmissionOptionalFieldsSchema = z.object({
  summary: z.string().trim().max(4000).optional(),
  clientRequestId: id.optional(),
  guidanceMessageId: id.optional(),
  forceResubmit: z.boolean().optional(),
  /** Gateway RPC only; stripped before execution ticket_* parsers (never in DSH tool schema). */
  questions: z.array(z.object({ id: id, answer: z.string().max(8000) }).strict()).max(20).optional(),
}).strict();

export type TicketSubmissionOptionalFields = z.infer<typeof ticketSubmissionOptionalFieldsSchema>;

export const ticketSubmissionGetSchema = z.object({ originSessionId: id, jobId: id }).strict();
export const reviewerSessionBindSchema = z.object({
  originSessionId: id, jobId: id, bindByOriginSessionId: id, reviewerHost: id, reviewerSessionId: id,
}).strict();
export const reviewerSessionGetSchema = z.object({ originSessionId: id, jobId: id }).strict();

/** Read-only mirror of execution single-A's `TicketSubmission`. */
export interface ExecutionTicketSubmission {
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
  submittedAt: string;
}

/** Mirrors single-A `ExecutorTicketSubmitEcho` (the `ticket_submit` response echo fields). */
export interface TicketSubmitEcho {
  submissionId: string;
  revision: number;
  digest: string;
  summary?: string;
  contentPointerSummary?: string;
  source: string;
  createdNewVersion: boolean;
}

/** P1-6 subscriber notice payload; `submission_update` is the sole external semantic label. */
export interface SubmissionUpdatePayload {
  revision: number;
  submissionId: string;
  event: 'ticket.submitted' | 'ticket.resubmitted';
  ticketRound: number;
  createdNewVersion: boolean;
  forced?: boolean;
  digest?: string;
  summary?: string;
  contentPointer?: string;
}

export interface ReviewerSessionBinding {
  originSessionId: string;
  jobId: string;
  reviewerHost: string;
  reviewerSessionId: string;
  boundByOriginSessionId: string;
  boundAt: string;
  /** Idempotent notification_subscribe id that authorizes and delivers to the reviewer session. */
  subscriptionId: string;
}

export interface TicketSubmissionProjection {
  originSessionId: string;
  jobId: string;
  latest?: ExecutionTicketSubmission;
  history: ExecutionTicketSubmission[];
  reviewerSessionId?: string;
  reviewerHost?: string;
  subscriptionId?: string;
  userGuidanceProvenance: 'session_asserted';
}

export class TicketSubmissionError extends Error {
  constructor(readonly code: 'forbidden' | 'blocked', message: string) { super(message); }
}

const TERMINAL_EXECUTION = new Set<ExecutionStatus>(['completed', 'failed', 'canceled', 'rejected']);
const BLOCKED_TICKET: TicketStatus[] = ['closed', 'stopped'];

export function ledgerKey(originSessionId: string, jobId: string): string {
  return `${originSessionId}\u0000${jobId}`;
}

/** Strip only gateway-only `questions`; execution's optional submit fields pass through untouched. */
export function splitGatewayTicketParams(raw: unknown): { executionParams: Record<string, unknown>; gateway: TicketSubmissionOptionalFields } {
  const record = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {};
  const parsed = ticketSubmissionOptionalFieldsSchema.safeParse({
    ...(record.summary !== undefined ? { summary: record.summary } : {}),
    ...(record.clientRequestId !== undefined ? { clientRequestId: record.clientRequestId } : {}),
    ...(record.guidanceMessageId !== undefined ? { guidanceMessageId: record.guidanceMessageId } : {}),
    ...(record.forceResubmit !== undefined ? { forceResubmit: record.forceResubmit } : {}),
    ...(record.questions !== undefined ? { questions: record.questions } : {}),
  });
  if (!parsed.success) throw parsed.error;
  delete record.questions;
  return { executionParams: record, gateway: parsed.data };
}

export function latestExecutionSubmission(ticket: Ticket): ExecutionTicketSubmission | undefined {
  const list = (ticket as Ticket & { submissions?: ExecutionTicketSubmission[] }).submissions;
  return list?.length ? list[list.length - 1] : undefined;
}

export function submissionEventName(revision: number): 'ticket.submitted' | 'ticket.resubmitted' {
  return revision > 1 ? 'ticket.resubmitted' : 'ticket.submitted';
}

export function submissionFanoutEventKey(jobId: string, revision: number): string {
  return `submission_update:${jobId}:${revision}`;
}

export function submissionEcho(submission: ExecutionTicketSubmission, createdNewVersion: boolean): TicketSubmitEcho {
  const pointer = submission.contentPointer?.trim();
  const summaryPointer = pointer ? (pointer.length <= 120 ? pointer : `${pointer.slice(0, 117)}...`) : undefined;
  return {
    submissionId: submission.submissionId,
    revision: submission.revision,
    digest: submission.digest,
    ...(submission.summary ? { summary: submission.summary } : {}),
    ...(summaryPointer ? { contentPointerSummary: summaryPointer } : {}),
    source: submission.source ?? 'worker',
    createdNewVersion,
  };
}

export function submissionUpdatePayload(input: {
  submission: ExecutionTicketSubmission;
  createdNewVersion: boolean;
  forced?: boolean;
}): SubmissionUpdatePayload {
  const { submission } = input;
  return {
    revision: submission.revision,
    submissionId: submission.submissionId,
    event: submissionEventName(submission.revision),
    ticketRound: submission.round,
    createdNewVersion: input.createdNewVersion,
    ...(input.forced ? { forced: true } : {}),
    ...(submission.digest ? { digest: submission.digest } : {}),
    ...(submission.summary ? { summary: submission.summary } : {}),
    ...(submission.contentPointer ? { contentPointer: submission.contentPointer } : {}),
  };
}

export function assertTicketSubmitGatewayAllowed(executionStatus: ExecutionStatus, ticket: Ticket): void {
  if (TERMINAL_EXECUTION.has(executionStatus)) {
    throw new TicketSubmissionError('blocked', `任务已终态（${executionStatus}），不能 ticket_submit`);
  }
  if (BLOCKED_TICKET.includes(ticket.status)) {
    throw new TicketSubmissionError('blocked', `任务单已 ${ticket.status}，不能 ticket_submit`);
  }
}

export function projectTicketSubmission(
  ticket: Ticket,
  bindings: Record<string, ReviewerSessionBinding> | undefined,
  originSessionId: string,
  jobId: string,
): TicketSubmissionProjection {
  const key = ledgerKey(originSessionId, jobId);
  const binding = bindings?.[key];
  const history = [...((ticket as Ticket & { submissions?: ExecutionTicketSubmission[] }).submissions ?? [])];
  const latest = history.length ? history[history.length - 1] : undefined;
  return {
    originSessionId,
    jobId,
    ...(latest ? { latest } : {}),
    history,
    userGuidanceProvenance: 'session_asserted',
    ...(binding ? { reviewerSessionId: binding.reviewerSessionId, reviewerHost: binding.reviewerHost, subscriptionId: binding.subscriptionId } : {}),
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
