/**
 * Lightweight explicit submission contract for `submitMode: "explicit_submit"` (PR 2 / P1).
 *
 * Unlike `ticket_submit`, this requires no pre-opened `Ticket` or self-check checklist: the worker
 * calls `task_submit({ summary, status?, artifacts?, clientRequestId? })` to declare whether the
 * round is `completed`, `waiting` (background/child tasks still running), or `blocked`.
 */
import { z } from 'zod';

const id = z.string().trim().min(1).max(512);

export const EXPLICIT_SUBMIT_STATUSES = ['completed', 'waiting', 'blocked'] as const;
export type ExplicitSubmitStatus = (typeof EXPLICIT_SUBMIT_STATUSES)[number];

export interface ExplicitSubmissionRecord {
  submissionId: string;
  status: ExplicitSubmitStatus;
  summary: string;
  artifacts?: string[];
  clientRequestId?: string;
  submittedAt: string;
  via?: 'dsh' | 'mcp' | 'cli';
  stepId?: string;
}

const executorBase = z.object({
  jobId: id,
  attemptId: id.optional(),
  sessionId: id.optional(),
  via: z.enum(['dsh', 'mcp', 'cli']).optional(),
}).strict();

const attested = (input: z.infer<typeof executorBase>) => (
  input.via === 'cli' ? !input.attemptId && !input.sessionId : Boolean(input.attemptId && input.sessionId)
);

const attestationMessage = 'attemptId and sessionId are required, except from the CLI, which names only the job';

export const explicitSubmitPayloadSchema = executorBase.extend({
  summary: z.string().trim().min(1).max(4000),
  status: z.enum(EXPLICIT_SUBMIT_STATUSES).default('completed'),
  artifacts: z.array(z.string().trim().min(1).max(4096)).max(50).optional(),
  clientRequestId: id.optional(),
}).strict().refine(attested, attestationMessage);

export type ExplicitSubmitPayload = z.infer<typeof explicitSubmitPayloadSchema>;
