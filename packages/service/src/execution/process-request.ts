/** Live ACP questions, plan approvals and tool permissions. Callers persist each returned value before the waiting call resumes. */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { permissionArgvSchema, permissionPathsSchema, permissionRiskSchema, permissionToolKindSchema,
  type PermissionRisk, type PermissionToolKind } from './permission-facts.js';
import { inferOtherOptionLabel, legacyAnswerForDetail, selectedValues, type AnswerDetailMap } from './process-answer-view.js';

const id = z.string().trim().min(1).max(512);
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const plain = (max: number) => z.string().max(max).refine(value => !control.test(value), 'Control characters are not allowed');
const optionSchema = z.object({
  label: plain(500).pipe(z.string().trim().min(1)),
  description: plain(2000).pipe(z.string().trim().min(1)).optional(),
}).strict();
export const processQuestionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  question: plain(4000).pipe(z.string().trim().min(1)),
  header: plain(200).pipe(z.string().trim().min(1)).optional(),
  options: z.array(optionSchema).max(20).optional(),
  multiSelect: z.boolean().optional(),
  /** The option that asks for free text ("其他/请说明"). Inferred once at open time; old records stay readable. */
  otherOptionLabel: plain(500).pipe(z.string().trim().min(1)).optional(),
}).strict().transform(question => question.otherOptionLabel ? question
  : { ...question, ...(inferOtherOptionLabel(question) ? { otherOptionLabel: inferOtherOptionLabel(question) } : {}) });
export type ProcessQuestion = z.infer<typeof processQuestionSchema>;
const answerValue = z.union([plain(8000), z.array(plain(8000)).max(20)]);
const answerText = plain(8000).pipe(z.string().trim().min(1));
export const processAnswerDetailSchema = z.object({
  value: z.union([answerText, z.array(answerText).max(20)]),
  /** Free text for the "other" option; trimmed and bounded like every other plain answer. */
  otherText: plain(8000).pipe(z.string().trim().min(1)).optional(),
}).strict();
export const processRequestAnswerSchema = z.object({
  clientRequestId: id,
  outcome: z.enum(['accepted', 'cancelled', 'approved', 'rejected', 'abandoned']),
  answers: z.record(z.string().trim().min(1).max(4000), answerValue).optional(),
  answerDetails: z.record(z.string().trim().min(1).max(4000), processAnswerDetailSchema).optional(),
  /** Why it was decided so: a person's reason for a rejection, or the coach's for either. Shown on the page and, when the task is stopped, in the notice to the origin session. */
  note: plain(2000).pipe(z.string().trim().min(1)).optional(),
  /** Who decided. The page answers as a person; the coach answers through the gateway and names its agent session.
   * `policy`/`system` are reserved for the gateway's own fail-closed read-only decisions and can never be
   * asserted by an external caller (the HTTP route rejects them). They never satisfy a person-only gate. */
  decidedBy: z.object({ kind: z.enum(['person', 'coach', 'policy', 'system']), agent: id.optional(), sessionId: id.optional() }).strict()
    .refine(by => by.kind === 'coach' || (!by.agent && !by.sessionId), 'Only a coach names an agent session').optional(),
  /** Reject and cancel the task, so the agent cannot retry the tool another way. */
  stopTask: z.literal(true).optional(),
  /** Optional fail-closed guard: refuses the answer if it targets a different attempt than the request belongs to. */
  expectedAttemptId: id.optional(),
  /** Optional fail-closed guard: the ticket round the person saw when opening the card. */
  expectedRound: z.number().int().min(1).optional(),
}).strict();
export type ProcessRequestAnswerInput = z.infer<typeof processRequestAnswerSchema>;

type ProcessKind = 'question' | 'plan' | 'permission';
const processKind = z.enum(['question', 'plan', 'permission']);
/** The tool name and the arguments a person approves. Tool output never enters the record. */
const toolTitle = plain(500).pipe(z.string().trim().min(1));
const toolDetail = plain(16 * 1024);

interface PermissionFactsInput {
  toolKind?: PermissionToolKind;
  argv?: readonly string[];
  paths?: readonly string[];
  risk?: PermissionRisk;
}
function assertBody(input: { kind: ProcessKind; questions?: ProcessQuestion[]; planContent?: string; toolTitle?: string; toolDetail?: string; escalation?: boolean } & PermissionFactsInput, ctx: z.RefinementCtx): void {
  if (input.kind === 'question' && !input.questions?.length) ctx.addIssue({ code: 'custom', path: ['questions'], message: 'A question request needs questions' });
  if (input.kind === 'plan' && !input.planContent) ctx.addIssue({ code: 'custom', path: ['planContent'], message: 'A plan request needs plan text' });
  if (input.kind === 'permission' && !input.toolTitle) ctx.addIssue({ code: 'custom', path: ['toolTitle'], message: 'A permission request needs the tool title' });
  if (input.kind !== 'plan' && input.planContent) ctx.addIssue({ code: 'custom', path: ['planContent'], message: 'Only a plan request has plan text' });
  if (input.kind !== 'question' && input.questions) ctx.addIssue({ code: 'custom', path: ['questions'], message: 'Only a question request has questions' });
  if (input.kind !== 'permission' && (input.toolTitle || input.toolDetail)) ctx.addIssue({ code: 'custom', path: ['toolTitle'], message: 'Only a permission request names a tool' });
  if (input.kind !== 'permission' && input.escalation !== undefined) ctx.addIssue({ code: 'custom', path: ['escalation'], message: 'Only a permission request has escalation' });
  if (input.kind !== 'permission' && (input.toolKind !== undefined || input.argv !== undefined || input.paths !== undefined || input.risk !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['toolKind'], message: 'Only a permission request has structured tool facts' });
  }
  if (input.kind === 'permission' && (input.argv !== undefined || input.paths !== undefined || input.risk !== undefined) && input.toolKind === undefined) {
    ctx.addIssue({ code: 'custom', path: ['toolKind'], message: 'Structured tool facts require a toolKind' });
  }
}

export const processRequestCreateSchema = z.object({
  requestId: id.optional(),
  jobId: id,
  attemptId: id,
  sessionId: id,
  kind: processKind,
  questions: z.array(processQuestionSchema).min(1).max(20).optional(),
  planContent: plain(64 * 1024).pipe(z.string().trim().min(1)).optional(),
  toolTitle: toolTitle.optional(),
  toolDetail: toolDetail.optional(),
  /** Marks this permission request as involving sandbox escalation / bypass, so only a human may approve it. */
  escalation: z.boolean().optional(),
  /** Structured, bounded facts used by the gateway policy layer. Optional for backwards compatibility. */
  toolKind: permissionToolKindSchema.optional(),
  argv: permissionArgvSchema.optional(),
  paths: permissionPathsSchema.optional(),
  risk: permissionRiskSchema.optional(),
}).strict().superRefine(assertBody);
export type ProcessRequestCreateInput = z.infer<typeof processRequestCreateSchema>;

export const PROCESS_REQUEST_TTL_MS = 5 * 60 * 1000;
export type ProcessRequestStatus = 'pending' | 'answered' | 'cancelled' | 'expired';
export interface ProcessRequestAnswer extends ProcessRequestAnswerInput { at: string }
export interface ProcessRequest {
  requestId: string;
  jobId: string;
  attemptId: string;
  sessionId: string;
  kind: ProcessKind;
  questions?: ProcessQuestion[];
  planContent?: string;
  toolTitle?: string;
  toolDetail?: string;
  /** Involves sandbox escalation / bypass: only a person may approve it. */
  escalation?: boolean;
  toolKind?: PermissionToolKind;
  argv?: string[];
  paths?: string[];
  risk?: PermissionRisk;
  status: ProcessRequestStatus;
  createdAt: string;
  deadlineAt: string;
  updatedAt: string;
  answer?: ProcessRequestAnswer;
}
export const processRequestSchema = z.object({
  requestId: id,
  jobId: id,
  attemptId: id,
  sessionId: id,
  kind: processKind,
  questions: z.array(processQuestionSchema).min(1).max(20).optional(),
  planContent: plain(64 * 1024).pipe(z.string().trim().min(1)).optional(),
  toolTitle: toolTitle.optional(),
  toolDetail: toolDetail.optional(),
  escalation: z.boolean().optional(),
  toolKind: permissionToolKindSchema.optional(),
  argv: permissionArgvSchema.optional(),
  paths: permissionPathsSchema.optional(),
  risk: permissionRiskSchema.optional(),
  status: z.enum(['pending', 'answered', 'cancelled', 'expired']),
  createdAt: z.string().datetime(),
  deadlineAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  answer: processRequestAnswerSchema.extend({ at: z.string().datetime() }).optional(),
}).strict().superRefine(assertBody);

export class ProcessRequestError extends Error {
  constructor(readonly code: 'forbidden' | 'expired' | 'already_decided' | 'idempotency_conflict' | 'not_found' | 'invalid' | 'stale', message: string) { super(message); }
}

/**
 * P0.5 §5.4: a question is a first-class human answer point. One message states the rule for every
 * entry point (pure function, workbench route, RPC/MCP), so the wording never drifts between them.
 */
export const QUESTION_REQUIRES_PERSON = 'Question process requests require a human person decision via the workbench page or page relay';

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stable(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function sameProcessRequest(record: ProcessRequest, input: ProcessRequestCreateInput): boolean {
  return record.jobId === input.jobId && record.attemptId === input.attemptId && record.sessionId === input.sessionId
    && record.kind === input.kind && stable(comparableQuestions(record.questions)) === stable(comparableQuestions(input.questions))
    && (record.planContent ?? '') === (input.planContent ?? '')
    && (record.toolTitle ?? '') === (input.toolTitle ?? '') && (record.toolDetail ?? '') === (input.toolDetail ?? '')
    && Boolean(record.escalation) === Boolean(input.escalation)
    && (record.toolKind ?? '') === (input.toolKind ?? '')
    && (record.risk ?? '') === (input.risk ?? '')
    && stable(record.argv ?? null) === stable(input.argv ?? null)
    && stable(record.paths ?? null) === stable(input.paths ?? null);
}

/** The inferred `otherOptionLabel` is metadata, not part of the caller's request identity. */
function comparableQuestions(questions?: ProcessQuestion[]): unknown {
  return questions?.map(({ otherOptionLabel: _inferred, ...rest }) => rest) ?? null;
}

export function createProcessRequest(input: ProcessRequestCreateInput, at = new Date(), ttlMs = PROCESS_REQUEST_TTL_MS): ProcessRequest {
  const parsed = processRequestCreateSchema.parse(input);
  const createdAt = at.toISOString();
  return {
    requestId: parsed.requestId ?? randomUUID(), jobId: parsed.jobId, attemptId: parsed.attemptId, sessionId: parsed.sessionId, kind: parsed.kind,
    ...(parsed.questions ? { questions: parsed.questions } : {}), ...(parsed.planContent ? { planContent: parsed.planContent } : {}),
    ...(parsed.toolTitle ? { toolTitle: parsed.toolTitle } : {}), ...(parsed.toolDetail ? { toolDetail: parsed.toolDetail } : {}),
    ...(parsed.toolKind ? { toolKind: parsed.toolKind } : {}),
    ...(parsed.argv ? { argv: parsed.argv } : {}),
    ...(parsed.paths ? { paths: parsed.paths } : {}),
    ...(parsed.risk ? { risk: parsed.risk } : {}),
    ...(parsed.escalation ? { escalation: true } : {}),
    status: 'pending', createdAt, updatedAt: createdAt, deadlineAt: new Date(at.getTime() + ttlMs).toISOString(),
  };
}

/**
 * True when the request is a permission gate that asks to bypass the sandbox or escalate privileges.
 * Only `kind === 'permission'` can qualify; a plain tool call (bash, read_file, ...) is never a bypass.
 * The text patterns are matched case-insensitively across the tool title and detail.
 */
const BYPASS_PATTERNS = [
  'danger-full-access', 'bypasspermissions', 'bypass-permissions', 'bypass_permissions',
  'escalate sandbox', 'sandbox escalation', '沙箱提权', '绕过沙箱', '跳过审批', '提权到完全访问',
];
const BYPASS_SANDBOX_PERMISSIONS = /sandbox_permissions[\s\S]*danger/i;

export function isBypassOrEscalationRequest(request: Pick<ProcessRequest, 'kind' | 'toolTitle' | 'toolDetail' | 'escalation'>): boolean {
  if (request.kind !== 'permission') return false;
  if (request.escalation === true) return true;
  const haystack = `${request.toolTitle ?? ''}\n${request.toolDetail ?? ''}`;
  if (BYPASS_SANDBOX_PERMISSIONS.test(haystack)) return true;
  const lower = haystack.toLowerCase();
  return BYPASS_PATTERNS.some(pattern => lower.includes(pattern));
}

/**
 * `replay` marks an answer that repeats an already recorded `clientRequestId`. The content rules that
 * only describe a NEW answer (the "other" option needs text, an answer is not blank) are skipped there:
 * a record written before those rules existed must still replay idempotently instead of turning into a
 * 400. Every authorization rule stays in force on both paths.
 */
function assertAnswer(request: ProcessRequest, input: ProcessRequestAnswerInput, options?: { replay?: boolean }): void {
  // Fail closed: a sandbox-bypass or privilege-escalation permission request can only be approved by a person.
  // A coach (or an anonymous caller with no decidedBy) may still reject it with guidance, but never approve it.
  if (isBypassOrEscalationRequest(request) && input.outcome === 'approved' && input.decidedBy?.kind !== 'person') {
    throw new ProcessRequestError('forbidden', 'coach_cannot_approve_bypass: Sandbox bypass or privilege escalation requests require human (person) approval and cannot be approved by a coach.');
  }
  // `policy`/`system` are gateway-internal decision identities. They may only close a read-only
  // permission decision, never a question, plan, or a permission that was escalated.
  if ((input.decidedBy?.kind === 'policy' || input.decidedBy?.kind === 'system') && request.kind !== 'permission') {
    throw new ProcessRequestError('forbidden', 'policy_and_system_decisions_are_permission_only');
  }
  if (input.stopTask && input.outcome !== 'rejected') throw new ProcessRequestError('invalid', 'Only a rejection stops the task');
  if (input.note && input.outcome !== 'rejected' && input.decidedBy?.kind !== 'coach') throw new ProcessRequestError('invalid', 'Only a rejection, or the coach, gives a reason');
  // P0.5 §5.4 fail-closed backstop: a question may only be decided by a person, on EVERY write entry.
  // A coach that names itself here is refused for both accept and cancel, exactly like a coach approving
  // a privilege escalation. An accepted question additionally demands a positive `person` claim: a
  // missing `decidedBy` (an anonymous bearer / an RPC caller) can no longer slip through the page lane.
  // A `cancelled` outcome stays open so the DSH adapter's `dsh-cancel:` cleanup can still close a
  // request when the local UI is dismissed; it is not an answer to the question.
  if (request.kind === 'question' && input.decidedBy?.kind === 'coach') {
    throw new ProcessRequestError('forbidden', QUESTION_REQUIRES_PERSON);
  }
  if (request.kind === 'question' && input.outcome === 'accepted' && input.decidedBy?.kind !== 'person') {
    throw new ProcessRequestError('forbidden', QUESTION_REQUIRES_PERSON);
  }
    if (request.kind === 'question') {
    if (input.outcome !== 'accepted' && input.outcome !== 'cancelled') throw new ProcessRequestError('invalid', 'Question answers must be accepted or cancelled');
    if (input.outcome === 'cancelled' && input.answers && Object.keys(input.answers).length) throw new ProcessRequestError('invalid', 'A cancelled question has no answers');
    if (input.outcome === 'cancelled' && input.answerDetails && Object.keys(input.answerDetails).length) throw new ProcessRequestError('invalid', 'A cancelled question has no answer details');
    if (input.outcome === 'accepted') {
      const expected = request.questions?.map(question => question.question) ?? [];
      const answers = input.answers ?? {};
      if (expected.length !== Object.keys(answers).length || expected.some(question => !Object.hasOwn(answers, question))) {
        throw new ProcessRequestError('invalid', 'Answers must address the recorded questions');
      }
      const details: AnswerDetailMap = input.answerDetails ?? {};
      if (Object.keys(details).length && (expected.length !== Object.keys(details).length || expected.some(question => !Object.hasOwn(details, question)))) {
        throw new ProcessRequestError('invalid', 'Answer details must address the recorded questions');
      }
      if (!options?.replay) {
        for (const question of expected) {
          if (!selectedValues(answers[question]).length) throw new ProcessRequestError('invalid', 'An answer must not be blank');
        }
      }
      if (!options?.replay) {
        for (const question of request.questions ?? []) {
          const other = question.otherOptionLabel;
          if (!other) continue;
          const detail = details[question.question];
          const values = selectedValues(detail ? detail.value : answers[question.question]);
          if (!values.includes(other)) continue;
          const text = typeof detail?.otherText === 'string' ? detail.otherText.trim() : '';
          if (!text) throw new ProcessRequestError('invalid', 'The other option requires explanatory text');
        }
      }
    }
    return;
  }
  if (request.kind === 'permission') {
    if (!['approved', 'rejected', 'cancelled'].includes(input.outcome)) throw new ProcessRequestError('invalid', 'Permission answers must be approved, rejected, or cancelled');
    if (input.answers) throw new ProcessRequestError('invalid', 'A permission answer has no question answers');
    if (input.answerDetails) throw new ProcessRequestError('invalid', 'A permission answer has no answer details');
    return;
  }
  if (!['approved', 'rejected', 'abandoned'].includes(input.outcome)) throw new ProcessRequestError('invalid', 'Plan answers must be approved, rejected, or abandoned');
  if (input.answers) throw new ProcessRequestError('invalid', 'A plan answer has no question answers');
  if (input.answerDetails) throw new ProcessRequestError('invalid', 'A plan answer has no answer details');
}

/** A repeated clientRequestId returns the recorded answer. A late answer does not change an expired request. */
export function answerProcessRequest(request: ProcessRequest, input: ProcessRequestAnswerInput, at = new Date()): { request: ProcessRequest; idempotent: boolean } {
  const parsed = processRequestAnswerSchema.parse(input);
  // The structured detail is authoritative: derive the legacy value from it so existing readers (DSH's
  // selected + custom mapper, old workbench cards) see exactly the same answer as the new structured view.
  if (parsed.answerDetails && request.kind === 'question') {
    parsed.answers = Object.fromEntries(Object.entries(parsed.answerDetails).map(([key, detail]) => [key, legacyAnswerForDetail(detail)]));
  }
  const replay = request.answer?.clientRequestId === parsed.clientRequestId;
  // A fresh (non-replay) answer that names a different attempt is stale: fail closed before recording it.
  // A replay carries the original clientRequestId, so it never trips this guard.
  if (!replay && parsed.expectedAttemptId !== undefined && parsed.expectedAttemptId !== request.attemptId) {
    throw new ProcessRequestError('stale', 'This process request belongs to a different attempt');
  }
  if (replay) {
    // A replay is judged against the recorded answer, not against the rules a NEW answer must satisfy:
    // a record written before the structured "other" text existed replays as it was recorded.
    assertAnswer(request, parsed, { replay: true });
    if (request.answer!.outcome !== parsed.outcome || stable(request.answer!.answers ?? null) !== stable(parsed.answers ?? null)
      || stable(request.answer!.answerDetails ?? null) !== stable(parsed.answerDetails ?? null)
      || (request.answer!.note ?? '') !== (parsed.note ?? '') || Boolean(request.answer!.stopTask) !== Boolean(parsed.stopTask)) {
      throw new ProcessRequestError('idempotency_conflict', 'clientRequestId conflicts with a recorded answer');
    }
    return { request: structuredClone(request), idempotent: true };
  }
  assertAnswer(request, parsed);
  if (request.status === 'expired') throw new ProcessRequestError('expired', 'This process request has expired');
  if (request.answer || request.status !== 'pending') throw new ProcessRequestError('already_decided', 'This process request is no longer pending');
  if (Date.parse(request.deadlineAt) <= at.getTime()) throw new ProcessRequestError('expired', 'This process request has expired');
  const next = structuredClone(request);
  next.status = parsed.outcome === 'cancelled' || parsed.outcome === 'abandoned' ? 'cancelled' : 'answered';
  next.answer = { ...parsed, at: at.toISOString() };
  next.updatedAt = next.answer.at;
  return { request: next, idempotent: false };
}

export function expireProcessRequest(request: ProcessRequest, at = new Date()): ProcessRequest {
  const next = structuredClone(request);
  if (next.status === 'pending') { next.status = 'expired'; next.updatedAt = at.toISOString(); }
  return next;
}

/** Reading a pending request past its deadline shows expired and does not change the stored record. */
export function projectProcessRequest(request: ProcessRequest, now = Date.now()): ProcessRequest {
  const next = structuredClone(request);
  if (next.status === 'pending' && Date.parse(next.deadlineAt) <= now) next.status = 'expired';
  return next;
}
