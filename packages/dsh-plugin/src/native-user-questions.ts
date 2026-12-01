/**
 * DSH's own `ask_user_question` (the `user-questions/request` waterfall) inside an A2A subtask goes to the
 * gateway workbench as a process request, like ACP plan approvals and tool permissions. The workbench is the
 * place both the coach and a person can answer it; agents outside an A2A task, and ACP presets (which already
 * route through `adapter.ts`), keep DSH's own UI answerer.
 *
 * Two gateway shapes are produced:
 * - a `plan-review` intent becomes a `kind: 'plan'` request whose answer approves or rejects the plan;
 * - any other structured question becomes a `kind: 'question'` request whose answers map back to DSH's
 *   `AskUserQuestionAnswer`.
 *
 * Safety: a batch carrying `intent.kind === 'approval'` is a native host approval-question channel that is
 * independent of `approval/request`; it is handed straight back to the host UI rather than mapped into a gateway
 * `kind: 'question'`, because that generic question kind has no human-only gate and could otherwise be answered by a
 * coach to bypass the native approval flow. `native-approvals.ts` remains the single permission/escalation gate.
 * Oversized or duplicate-text batches also fall back to the host UI so a gateway 400 or an answer-key collision can
 * never happen.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-user-questions';
import { currentA2AExecution } from '@1agents/acp-service/a2a';
import type { ProcessQuestionInput, ProcessRequestClient, ProcessRequestOpenInput, ProcessRequestView } from './process-requests.js';

/** Host contract subset this module touches; kept local so it type-checks without a linked DSH install. */
interface NativeQuestionOption { label: string; description?: string }
type NativeQuestionIntent =
  | { kind: 'plan-review'; approve: string; callId?: string }
  | { kind: 'approval'; approve: string; reject: string; always?: string; subject?: unknown; display?: unknown };
interface NativeQuestionItem {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: NativeQuestionOption[];
  multiSelect?: boolean;
  intent?: NativeQuestionIntent;
}
interface NativeQuestionRequestEvent {
  questions: NativeQuestionItem[];
  agent?: { id: string; session?: { header?: { agentPreset?: string } } };
  signal?: AbortSignal;
  wait?: { callId: string; timed?: boolean };
}
interface NativeQuestionAnswerItem { id: string; selected: string[]; custom?: string }
export interface NativeQuestionAnswer { answers: NativeQuestionAnswerItem[] }

/** Disallowed control characters, matching `processQuestionSchema`'s `plain` refinement in the service. */
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const GATEWAY_MAX_QUESTIONS = 20;
const PLAN_CONTENT_MAX_CHARS = 64 * 1024;
const QUESTION_MAX_CHARS = 4000;
const ID_MAX_CHARS = 64;
const HEADER_MAX_CHARS = 200;
const OPTION_MAX_ITEMS = 20;
const LABEL_MAX_CHARS = 500;
const DESCRIPTION_MAX_CHARS = 2000;
const CANCELLED_MESSAGE = 'User question was cancelled or expired';

/** Strip only the control characters the gateway schema rejects (tab, newline and carriage return survive). */
function stripControl(value: string): string {
  return value.replace(CONTROL_CHARS, '');
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

/** The exact label a DSH option is stored as on the gateway: control characters stripped, trimmed, bounded. */
function normalizeOptionLabel(value: unknown): string {
  return truncate(stripControl(typeof value === 'string' ? value : '').trim(), LABEL_MAX_CHARS).trim();
}

/** Map one DSH option to a schema-valid gateway option; drops the option when its label is empty. */
function mapOption(value: unknown): NativeQuestionOption | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as { label?: unknown; description?: unknown };
  const label = normalizeOptionLabel(raw.label);
  if (!label) return undefined;
  if (typeof raw.description === 'string') {
    const description = truncate(stripControl(raw.description).trim(), DESCRIPTION_MAX_CHARS).trim();
    if (description) return { label, description };
  }
  return { label };
}

/** Map one DSH question to a `processQuestionSchema`-valid gateway question. */
function mapQuestion(question: NativeQuestionItem, index: number): ProcessQuestionInput {
  const rawId = stripControl(typeof question.id === 'string' ? question.id : '').trim();
  const id = truncate(rawId || String(index), ID_MAX_CHARS).trim() || String(index);

  // Fold a non-redundant `detail` into the question text, then bound it to the gateway's 4000-char limit.
  let text = stripControl(typeof question.question === 'string' ? question.question : '');
  const detail = stripControl(typeof question.detail === 'string' ? question.detail : '').trim();
  if (detail && !text.includes(detail)) text = text.trim() ? `${text.trim()}\n\n${detail}` : detail;
  text = text.trim();
  if (!text) text = detail || id || String(index);
  // Re-trim after truncation: the gateway's schema trims `question` again, and the answer dictionary is keyed
  // by that stored text, so trailing whitespace left by a cut would break the answer lookup.
  text = truncate(text, QUESTION_MAX_CHARS).trim();
  if (!text) text = id || String(index);

  const input: ProcessQuestionInput = { id, question: text };
  // A header is optional context only: keep a short, non-empty one, otherwise omit it entirely.
  const header = stripControl(typeof question.header === 'string' ? question.header : '').trim();
  if (header && header.length <= HEADER_MAX_CHARS) input.header = header;
  if (Array.isArray(question.options)) {
    const options = question.options.slice(0, OPTION_MAX_ITEMS).map(mapOption).filter((option): option is NativeQuestionOption => option !== undefined);
    if (options.length) input.options = options;
  }
  if (question.multiSelect === true) input.multiSelect = true;
  return input;
}

/** Pure mapping of a DSH question batch to gateway process-question inputs (schema-valid, order preserved). */
export function mapNativeQuestionsToProcessInput(questions: NativeQuestionItem[]): ProcessQuestionInput[] {
  return questions.map((question, index) => mapQuestion(question, index));
}

/** The plan markdown a plan-review carries: its `detail`, falling back to the question text, bounded and cleaned. */
function planContentOf(question: NativeQuestionItem): string {
  const detail = stripControl(typeof question.detail === 'string' ? question.detail : '').trim();
  const fallback = stripControl(typeof question.question === 'string' ? question.question : '').trim();
  return truncate(detail || fallback, PLAN_CONTENT_MAX_CHARS).trim();
}

/** Options a rejection selects: every label except the plan's approving one. */
function rejectionLabels(question: NativeQuestionItem, approve: string): string[] {
  return (question.options ?? []).map(option => option.label).filter(label => label !== approve);
}

/** Map a plan-review view back to DSH's answer; a closed or undecided view is a cancellation. */
function mapPlanView(question: NativeQuestionItem, approve: string, view: ProcessRequestView): NativeQuestionAnswer {
  if (view.status === 'answered' && view.answer?.outcome === 'approved') {
    return { answers: [{ id: question.id, selected: [approve] }] };
  }
  if (view.status === 'answered' && view.answer?.outcome === 'rejected') {
    const note = typeof view.answer.note === 'string' ? view.answer.note.trim() : '';
    const item: NativeQuestionAnswerItem = { id: question.id, selected: rejectionLabels(question, approve) };
    if (note) item.custom = note;
    return { answers: [item] };
  }
  throw new Error(CANCELLED_MESSAGE);
}

/**
 * Pure mapping of a gateway question view back to DSH's structured answer. Answers are keyed by the mapped
 * question text; a value that names an offered option is a selection, otherwise it is free-form custom text.
 * The workbench stores and echoes back the *normalized* option labels (control characters stripped, trimmed and
 * bounded by `mapOption`), while DSH's own options still carry the original labels, so a returned value is
 * resolved by both its original and its normalized label to the original label. This keeps an option whose label
 * had surrounding whitespace or control characters a real `selected` instead of degrading to `custom`.
 * A closed or undecided view is a cancellation.
 */
export function mapProcessViewToNativeAnswers(
  view: ProcessRequestView,
  questions: NativeQuestionItem[],
  mapped: ProcessQuestionInput[],
): NativeQuestionAnswer {
  if (view.status !== 'answered' || view.answer?.outcome !== 'accepted' || !view.answer.answers) {
    throw new Error(CANCELLED_MESSAGE);
  }
  const dictionary = view.answer.answers;
  const answers: NativeQuestionAnswerItem[] = questions.map((question, index) => {
    const raw = dictionary[mapped[index].question];
    // `originalOptionLabel -> originalOptionLabel` covers the common identity case; each mapped (normalized) label
    // resolves back to the original option label it came from so a normalized echo still hits a real selection.
    const selectedLookup = new Map<string, string>();
    for (const option of question.options ?? []) selectedLookup.set(option.label, option.label);
    for (const mappedOption of mapped[index]?.options ?? []) {
      const original = (question.options ?? []).find(option => normalizeOptionLabel(option.label) === mappedOption.label);
      selectedLookup.set(mappedOption.label, original ? original.label : mappedOption.label);
    }
    if (typeof raw === 'string') {
      const label = selectedLookup.get(raw);
      return label !== undefined ? { id: question.id, selected: [label] } : { id: question.id, selected: [], custom: raw };
    }
    if (Array.isArray(raw)) {
      const selected: string[] = [];
      const custom: string[] = [];
      for (const value of raw) {
        if (typeof value !== 'string' || value === '') continue;
        const label = selectedLookup.get(value);
        if (label !== undefined) selected.push(label);
        else custom.push(value);
      }
      const item: NativeQuestionAnswerItem = { id: question.id, selected };
      if (custom.length) item.custom = custom.join('\n');
      return item;
    }
    return { id: question.id, selected: [] };
  });
  return { answers };
}

/** Runs ahead of the host UI answerer for every agent; only A2A subtasks with questions are intercepted. */
export function registerNativeUserQuestions(ctx: Context, client: ProcessRequestClient): () => void {
  return ctx.on('user-questions/request', async (req: NativeQuestionRequestEvent, next: () => Promise<NativeQuestionAnswer>): Promise<NativeQuestionAnswer> => {
    const agent = req.agent;
    const binding = agent ? currentA2AExecution(agent.id) : undefined;
    // Not an A2A subtask, or the ACP adapter already opened its own workbench request: let the host UI answer.
    if (!agent || !binding) return next();
    if (String(agent.session?.header?.agentPreset ?? '').startsWith('oneagents-acp-')) return next();
    if (!Array.isArray(req.questions) || req.questions.length === 0) return next();
    // Never intercept an approval intent: it belongs to native-approvals.ts, the only permission/escalation gate.
    if (req.questions.some(question => question.intent?.kind === 'approval')) return next();
    // Above the gateway's own cap: fall back rather than risk a 400.
    if (req.questions.length > GATEWAY_MAX_QUESTIONS) return next();

    const planQuestion = req.questions.length === 1 && req.questions[0].intent?.kind === 'plan-review' ? req.questions[0] : undefined;
    const planContent = planQuestion ? planContentOf(planQuestion) : '';
    const isPlan = planQuestion !== undefined && planContent !== '';
    const mapped = isPlan ? [] : mapNativeQuestionsToProcessInput(req.questions);
    if (!isPlan) {
      // Duplicate mapped question text would collide in the answers dictionary and cross the wires: fall back.
      const texts = mapped.map(question => question.question);
      if (new Set(texts).size !== texts.length) return next();
    }

    const signal = req.signal ?? new AbortController().signal;
    const kind: 'question' | 'plan' = isPlan ? 'plan' : 'question';
    // The server only accepts `approved | rejected | abandoned` for a plan; a plain `cancelled` there is an HTTP 400
    // that the best-effort `.catch(() => {})` below would swallow, leaving an orphan pending plan card. So a plan
    // cancellation must be reported as `abandoned` (a question still cancels as `cancelled`). Mirrors adapter.ts.
    const cancelOutcome = kind === 'plan' ? 'abandoned' : 'cancelled';
    const body: unknown = isPlan ? planContent : mapped;
    // A stable call id keeps one call's record; without one a fresh uuid keeps identical questions from reusing
    // an earlier answer. Same de-dup hashing as native-approvals.ts.
    const requestId = `prc-${createHash('sha256').update(JSON.stringify([binding.jobId, binding.attemptId, kind, [req.wait?.callId ?? randomUUID(), body]])).digest('hex').slice(0, 32)}`;
    const openInput: ProcessRequestOpenInput = {
      requestId, jobId: binding.jobId, attemptId: binding.attemptId, sessionId: agent.id, kind,
      ...(isPlan ? { planContent } : { questions: mapped }),
    };
    // A signal already aborted before we open would make the open + fallback cancel a pure round-trip; bail out
    // first (aligned with adapter.ts) so a cancelled call never touches the gateway.
    if (signal.aborted) signal.throwIfAborted();
    let opened: { requestId: string };
    try {
      opened = await client.open(openInput);
    } catch {
      // A slow server may still persist the gate after our open timed out: best-effort idempotent cancel it so no
      // orphan card is left pending while the host UI answers.
      void client.report({ jobId: binding.jobId, requestId, clientRequestId: `dsh-open-fallback:${requestId}`, outcome: cancelOutcome }).catch(() => {});
      return next();
    }
    let view: ProcessRequestView;
    try {
      view = await client.wait({ jobId: binding.jobId, requestId: opened.requestId, signal });
    } catch (error) {
      // Close the possibly persisted gate before propagating the failure.
      void client.report({ jobId: binding.jobId, requestId: opened.requestId, clientRequestId: `dsh-cancel:${opened.requestId}`, outcome: cancelOutcome }).catch(() => {});
      throw error;
    }
    if (isPlan) {
      const approve = planQuestion && planQuestion.intent?.kind === 'plan-review' ? planQuestion.intent.approve : '';
      return mapPlanView(planQuestion as NativeQuestionItem, approve, view);
    }
    return mapProcessViewToNativeAnswers(view, req.questions, mapped);
  }, { prepend: true });
}
