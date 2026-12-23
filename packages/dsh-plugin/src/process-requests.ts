/** Polls the gateway workbench for a question, plan or tool permission answer. The token stays in plugin config. */
import { setTimeout as delay } from 'node:timers/promises';
import type { PermissionRisk, PermissionToolKind } from './permission-facts.js';

export interface ProcessQuestionInput {
  id: string;
  question: string;
  header?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}
/** One answer from DSH's local `userQuestions.ask` UI. */
export interface LocalQuestionAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
}
/** The structured answer the gateway persists; `otherText` is the only recognised free-text field. */
export interface ProcessAnswerDetail {
  value: string | string[];
  otherText?: string;
}
export type LegacyAnswerValue = string | string[];
export interface ProcessRequestOpenInput {
  requestId: string;
  jobId: string;
  attemptId: string;
  sessionId: string;
  kind: 'question' | 'plan' | 'permission';
  questions?: ProcessQuestionInput[];
  planContent?: string;
  toolTitle?: string;
  toolDetail?: string;
  /** Marks this permission request as a sandbox bypass / privilege escalation gate (only a human may approve it). */
  escalation?: boolean;
  /** Structured, bounded facts from a real tool call. Optional for backwards compatibility; omitted facts never widen permission. */
  toolKind?: PermissionToolKind;
  argv?: string[];
  paths?: string[];
  risk?: PermissionRisk;
}
export interface ProcessRequestView {
  requestId: string;
  jobId: string;
  kind: 'question' | 'plan' | 'permission';
  status: 'pending' | 'answered' | 'cancelled' | 'expired';
  deadlineAt: string;
  answer?: { clientRequestId: string; outcome: string; answers?: Record<string, string | string[]>;
    answerDetails?: Record<string, ProcessAnswerDetail>; note?: string; stopTask?: true };
}

/**
 * The "other, please specify" rule mirrors the service's `isOtherOptionText` exactly. The gateway owns the
 * rule; when the local DSH UI answers outside the gateway, this copy keeps both surfaces fail-closed on the
 * same set of labels. `packages/dsh-plugin/test/helpers/other-option-cases.json` is checked against both.
 */
const OTHER_LABEL_EXACT = /^(其他|其它|其他选项|其它选项|请说明|请补充(说明|内容|文字)?|请填写|自定义|自定义项|补充说明|说明|other|others|custom|customize|specify|something else|none of the above|other option|other choice)$/i;
const OTHER_PHRASE = /(请说明|请补充说明|请填写|please\s+specify|specify\s+below|fill\s+in\s+below)/i;
const OTHER_DESCRIPTION_MAX_CHARS = 24;
function parentheticalHint(value: string): string | undefined {
  const match = /[（(]([^（()）]*)[）)]\s*$/.exec(value);
  return match ? match[1] : undefined;
}
function normalizeHint(value: string): string {
  return value
    .replace(/^[A-Za-z]\s*[.、:：)）]\s*/, '')
    .replace(/^[A-Za-z]\s+(?=\S)/, '')
    .replace(/^[（(]\s*/, '')
    .replace(/\s*[）)]$/, '')
    .trim();
}
export function isOtherOptionText(value: string | undefined): boolean {
  if (!value) return false;
  const text = value.trim();
  if (!text) return false;
  const hint = parentheticalHint(text);
  if (hint !== undefined) {
    const inner = normalizeHint(hint);
    if (OTHER_LABEL_EXACT.test(inner) || OTHER_PHRASE.test(inner)) return true;
    return OTHER_LABEL_EXACT.test(normalizeHint(text.slice(0, text.length - hint.length - 2)));
  }
  return OTHER_LABEL_EXACT.test(normalizeHint(text));
}
function isOtherOptionDescription(value: string | undefined): boolean {
  if (!value) return false;
  const text = value.trim();
  if (!text) return false;
  const hint = parentheticalHint(text);
  if (hint !== undefined) return OTHER_LABEL_EXACT.test(normalizeHint(hint)) || OTHER_PHRASE.test(hint);
  return text.length <= OTHER_DESCRIPTION_MAX_CHARS && OTHER_PHRASE.test(text);
}
export function inferOtherOptionLabel(question: ProcessQuestionInput): string | undefined {
  const options = question.options ?? [];
  const byLabel = options.find(option => isOtherOptionText(option.label));
  if (byLabel) return byLabel.label;
  return options.find(option => isOtherOptionDescription(option.description))?.label;
}

export class LocalAnswerError extends Error {
  constructor(readonly code: 'OTHER_REQUIRES_TEXT' | 'ANSWER_REJECTED', message: string) {
    super(message);
    this.name = 'LocalAnswerError';
  }
}

/**
 * Convert a local DSH answer into the workbench report payload. The selected option labels are kept —
 * `custom` is never used to replace them — and the free text travels only as `answerDetails.otherText`.
 * Selecting "other" without text is rejected locally so a half answer can never be delivered or reported.
 */
export function buildLocalAnswerPayload(questions: readonly ProcessQuestionInput[], items: readonly LocalQuestionAnswerItem[]):
  { answers: Record<string, LegacyAnswerValue>; answerDetails: Record<string, ProcessAnswerDetail> } {
  const answers: Record<string, LegacyAnswerValue> = {};
  const answerDetails: Record<string, ProcessAnswerDetail> = {};
  for (const item of items) {
    const matched = questions.find(q => q.id === item.id) ?? questions[Number(item.id)];
    const key = matched?.question ?? item.id;
    const selected = (Array.isArray(item.selected) ? item.selected : []).map(value => String(value).trim()).filter(value => value !== '');
    const custom = typeof item.custom === 'string' ? item.custom.trim() : '';
    const other = matched ? inferOtherOptionLabel(matched) : undefined;
    if (other && selected.includes(other) && !custom) {
      throw new LocalAnswerError('OTHER_REQUIRES_TEXT', `Question "${key}" selected "${other}" but no explanatory text was provided`);
    }
    // A free-text question has no selected labels: its text IS the value, and there is no otherText.
    if (!selected.length && custom) {
      answers[key] = custom;
      answerDetails[key] = { value: custom };
      continue;
    }
    if (!selected.length) continue;
    // `value` keeps every selected label, including the "other" one; the free text lives only in otherText.
    answerDetails[key] = custom ? { value: selected, otherText: custom } : { value: selected };
    answers[key] = custom ? [...selected, custom] : (selected.length === 1 ? selected[0]! : selected);
  }
  return { answers, answerDetails };
}

/**
 * Maps a workbench process-request view to the ACP-shaped answer the adapter consumes.
 *
 * The permission branch forwards a non-empty, trimmed `note` and an explicit `stopTask: true` so the adapter can
 * steer the rejection reason back into the child session without silently dropping it. The question/plan branches
 * keep their previous shape. Pure and host-free so it can be unit tested without a linked DeepSeek Harness install.
 */
export function acpFromProcessView(kind: 'question' | 'plan' | 'permission', view: ProcessRequestView): Record<string, unknown> {
  const outcome = view.answer?.outcome;
  const closed = view.status === 'expired' || view.status === 'cancelled' || outcome === 'cancelled' || outcome === 'abandoned';
  if (kind === 'permission') {
    if (!closed && (outcome === 'approved' || outcome === 'rejected')) {
      const note = typeof view.answer?.note === 'string' && view.answer.note.trim() ? view.answer.note.trim() : undefined;
      return { outcome, ...(note ? { note } : {}), ...(view.answer?.stopTask === true ? { stopTask: true } : {}) };
    }
    return { outcome: 'cancelled' };
  }
  if (kind === 'plan') return { outcome: !closed && (outcome === 'approved' || outcome === 'rejected') ? outcome : 'abandoned' };
  if (!closed && outcome === 'accepted' && view.answer?.answers) {
    return { outcome: 'accepted', answers: view.answer.answers,
      ...(view.answer.answerDetails ? { answerDetails: view.answer.answerDetails } : {}) };
  }
  return { outcome: 'cancelled' };
}
export interface ProcessRequestClient {
  open(input: ProcessRequestOpenInput): Promise<{ requestId: string; deadlineAt: string; status: string }>;
  wait(input: { jobId: string; requestId: string; signal: AbortSignal }): Promise<ProcessRequestView>;
  report(input: { jobId: string; requestId: string; clientRequestId: string; outcome: string; answers?: Record<string, string | string[]>;
    answerDetails?: Record<string, ProcessAnswerDetail>;
    /** Marks a decision the user made in the DSH desktop UI, relayed for its page. Never set on cancel/abandon fallbacks. */
    asPerson?: boolean }): Promise<void>;
}

const FACT_FIELDS = ['toolKind', 'argv', 'paths', 'risk'] as const;

/**
 * A strict `processRequestCreateSchema` rejects extra fact keys with HTTP 400 and either
 * `unrecognized_keys` details or the gateway's generic `Invalid workbench parameters` body.
 * Only this explicit schema rejection triggers the legacy retry; 409/5xx/network errors never do.
 */
function isStrictFactRejection(status: number, text: string): boolean {
  return status === 400 && /unrecognized_keys|unknown key|unknown field|unexpected key|additional propert|invalid workbench parameters/i.test(text);
}

async function parseOpenResult(response: Response): Promise<{ requestId: string; deadlineAt: string; status: string }> {
  const body = await response.json() as { requestId?: unknown; deadlineAt?: unknown; status?: unknown };
  if (typeof body.requestId !== 'string' || typeof body.deadlineAt !== 'string') throw new Error('Process request record is incomplete');
  return { requestId: body.requestId, deadlineAt: body.deadlineAt, status: typeof body.status === 'string' ? body.status : 'pending' };
}

export function createWorkbenchProcessClient(options: { url: string; token?: string; pollMs?: number; openTimeoutMs?: number; pageRelaySecret?: string }): ProcessRequestClient {
  const url = new URL(options.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('a2a.workbench.url must be an HTTP(S) URL without credentials');
  const origin = url.origin;
  const pollMs = options.pollMs ?? 200;
  const openTimeoutMs = options.openTimeoutMs ?? 15_000;
  const endpoint = (path: string) => new URL(path, origin);
  // A gateway without a workbench token (trusted network) accepts requests without a bearer.
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(options.token?.trim() ? { Authorization: `Bearer ${options.token}` } : {}) };
  async function send(path: string, method: string, signal: AbortSignal, body?: unknown): Promise<Response> {
    const response = await fetch(endpoint(path), { method, headers, signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) throw new Error(`Process request ${method} failed (${response.status})`);
    return response;
  }
  return {
    async open(input) {
      const path = `/workbench/tasks/${encodeURIComponent(input.jobId)}/process-requests`;
      const signal = AbortSignal.timeout(openTimeoutMs);
      const hasFacts = FACT_FIELDS.some(field => field in input);
      const response = await fetch(endpoint(path), { method: 'POST', headers, signal, body: JSON.stringify(input) });
      if (response.status === 400 && hasFacts) {
        const text = await response.text();
        if (isStrictFactRejection(response.status, text)) {
          // An older strict gateway rejects the structured fact fields; without the human card the
          // native/ACP permission-failure path would be skipped. Retry once with the same requestId
          // and legacy fields only, so the existing idempotent gate semantics stay intact.
          const legacy: ProcessRequestOpenInput = { ...input };
          for (const field of FACT_FIELDS) delete legacy[field];
          const retry = await fetch(endpoint(path), { method: 'POST', headers, signal, body: JSON.stringify(legacy) });
          if (!retry.ok) throw new Error(`Process request POST failed (${retry.status})`);
          return parseOpenResult(retry);
        }
        throw new Error(`Process request POST failed (${response.status})`);
      }
      if (!response.ok) throw new Error(`Process request POST failed (${response.status})`);
      return parseOpenResult(response);
    },
    async wait(input) {
      for (;;) {
        input.signal.throwIfAborted();
        const response = await send(`/workbench/tasks/${encodeURIComponent(input.jobId)}/process-requests/${encodeURIComponent(input.requestId)}`, 'GET', input.signal);
        const view = await response.json() as ProcessRequestView;
        if (view.status !== 'pending') return view;
        if (Date.parse(view.deadlineAt) <= Date.now()) return { ...view, status: 'expired' };
        await delay(pollMs, undefined, { signal: input.signal });
      }
    },
    async report(input) {
      const pageRelaySecret = input.asPerson === true ? options.pageRelaySecret?.trim() : undefined;
      // A person decision made in the DSH desktop UI travels for its page, so only that evidence carries
      // the relay header. A cancel/abandon fallback (no `asPerson`) stays an ordinary bearer report and
      // can never forge a human answer to a question.
      const reportHeaders = pageRelaySecret ? { ...headers, 'X-Workbench-Page-Relay': pageRelaySecret } : headers;
      const response = await fetch(endpoint(`/workbench/tasks/${encodeURIComponent(input.jobId)}/process-requests/${encodeURIComponent(input.requestId)}/answers`), {
        method: 'POST', headers: reportHeaders, signal: AbortSignal.timeout(5_000),
        body: JSON.stringify({ clientRequestId: input.clientRequestId, outcome: input.outcome,
          ...(input.answers ? { answers: input.answers } : {}), ...(input.answerDetails ? { answerDetails: input.answerDetails } : {}) }),
      });
      // Only a recorded idempotent replay is a no-op. A 400 (e.g. the gateway refusing an "other" answer
      // without text) is a real rejection and MUST reach the caller instead of being silently swallowed.
      if (response.status === 409) return;
      if (!response.ok) throw new Error(`Process request answer was not recorded (${response.status})`);
    },
  };
}
