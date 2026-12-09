/** Polls the gateway workbench for a question, plan or tool permission answer. The token stays in plugin config. */
import { setTimeout as delay } from 'node:timers/promises';

export interface ProcessQuestionInput {
  id: string;
  question: string;
  header?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}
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
}
export interface ProcessRequestView {
  requestId: string;
  jobId: string;
  kind: 'question' | 'plan' | 'permission';
  status: 'pending' | 'answered' | 'cancelled' | 'expired';
  deadlineAt: string;
  answer?: { clientRequestId: string; outcome: string; answers?: Record<string, string | string[]>; note?: string; stopTask?: true };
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
  if (!closed && outcome === 'accepted' && view.answer?.answers) return { outcome: 'accepted', answers: view.answer.answers };
  return { outcome: 'cancelled' };
}
export interface ProcessRequestClient {
  open(input: ProcessRequestOpenInput): Promise<{ requestId: string; deadlineAt: string; status: string }>;
  wait(input: { jobId: string; requestId: string; signal: AbortSignal }): Promise<ProcessRequestView>;
  report(input: { jobId: string; requestId: string; clientRequestId: string; outcome: string; answers?: Record<string, string | string[]>;
    /** Marks a decision the user made in the DSH desktop UI, relayed for its page. Never set on cancel/abandon fallbacks. */
    asPerson?: boolean }): Promise<void>;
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
      const response = await send(`/workbench/tasks/${encodeURIComponent(input.jobId)}/process-requests`, 'POST', AbortSignal.timeout(openTimeoutMs), input);
      const body = await response.json() as { requestId?: unknown; deadlineAt?: unknown; status?: unknown };
      if (typeof body.requestId !== 'string' || typeof body.deadlineAt !== 'string') throw new Error('Process request record is incomplete');
      return { requestId: body.requestId, deadlineAt: body.deadlineAt, status: typeof body.status === 'string' ? body.status : 'pending' };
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
        body: JSON.stringify({ clientRequestId: input.clientRequestId, outcome: input.outcome, ...(input.answers ? { answers: input.answers } : {}) }),
      });
      if (response.status === 409) return;
      if (!response.ok) throw new Error(`Process request answer was not recorded (${response.status})`);
    },
  };
}
