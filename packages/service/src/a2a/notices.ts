/** Human-readable task results, with machine-readable acknowledgement locators at the end. */
import type { Task } from '@a2a-js/sdk';
import { noticeErrorSummary, readableErrorDigest, safeErrorText, type SafeErrorSummary } from '../safe-error-summary.js';
import { isBypassOrEscalationRequest } from '../execution/process-request.js';
import type { AtomicTaskReceipt, PublishedNextStep } from '../execution/atomic-task.js';
import type { TodoSnapshot } from '../execution/async-todo.js';
import type { StepRecord } from '../execution/step-orchestration.js';
import { boundedSentenceSummary, RESULT_BRIEF_MAX_CHARS, sanitizeNoticeBrief } from '../execution/result-brief.js';

export type { SafeErrorSummary } from '../safe-error-summary.js';
/**
 * The Todo sanitizer lives next to the snapshot builder (`execution/async-todo.ts`) because it is part of
 * the domain contract; it is re-exported here, beside the renderer that consumes it, so a future notice
 * type cannot accidentally build its own weaker copy.
 */
export { clipCodePoints, redactTodoText } from '../execution/async-todo.js';

export interface ArtifactLink { name: string; url: string; mediaType?: string }
export interface RemoteAgentNotice {
  noticeId: string;
  originSessionId: string;
  remote: string;
  taskId: string;
  contextId: string;
  cwd: string;
  agentPreset?: string;
  title?: string;
  state: string;
  result: string;
  /** Frozen bounded summary for completion notifications (optional). */
  resultBrief?: string;
  jobId?: string;
  attemptId?: string;
  sessionId?: string;
  artifactLinks?: ArtifactLink[];
  /** The whitelisted failure facts of a failed task. Absent for a task that did not fail. */
  error?: SafeErrorSummary;
  /**
   * The parsed Stage-1 atomic-task receipt of this round. Present only for a job dispatched with
   * `input.atomicTaskId`; it is the worker's structured report, re-validated by the gateway.
   */
  atomicTaskReceipt?: AtomicTaskReceipt;
  /**
   * The AUTHORITATIVE gate verdict of this round, resolved by the gateway from the frozen pre-dispatch
   * spec plus the execution status (`outcome.gate`). `atomicTaskReceipt.ok` is only the worker's claim:
   * a `TASK_STATE_FAILED` round can carry a receipt that says `ok: true`, and the notice must still
   * render "门禁：未通过". When absent (an older stored notice), the renderer falls back to
   * `state === 'TASK_STATE_COMPLETED' && receipt.ok`.
   */
  atomicTaskGate?: { passed: boolean; reason?: string };
  /**
   * Progressive disclosure: at most three next steps, derived from the pre-dispatch frozen task spec
   * and published only when the round completed with `ok: true`. Always present (possibly empty) for an
   * atomic task, so an empty list means "the gate did not pass", never "no opinion".
   */
  suggestedNextSteps?: PublishedNextStep[];
  /**
   * Async Todo v1 (§4.3): the owner-only wakeup frame of the bound todo board at ONE `boardRevision`.
   * It is a runtime-optional field — an older notice has none, so its rendered bytes are unchanged.
   * It is NEVER a second execution state: the authoritative states stay on the Job/Step records, and
   * subscribers never receive this field (`fanoutSubscribers()` builds its own payload).
   */
  asyncTodoSnapshot?: TodoSnapshot;
  /**
   * Present only for an owner attempt-failed wakeup while the ledger job remains non-terminal
   * (for example `input_required` with a blocked step). Orthogonal to whole-job terminal notices.
   */
  attemptFailure?: {
    jobId: string; attemptId: string; attemptStatus?: string; jobExecutionStatus?: string;
    stepId?: string; stepStatus?: string; blockedReason?: string;
    historicalBackfill?: boolean;
  };
  /** Idempotent owner wakeup when a task enters `awaiting_options` (confirm selectedOptions). */
  awaitingOptions?: {
    jobId: string; attemptId: string; clientRequestId?: string;
    nextStep: { action: 'continue'; jobId: string; required: 'selectedOptions'; hint: string };
  };
  createdAt: string;
}

/** Only explicit URL parts become attachment links; text and its Markdown links stay intact. */
export function artifactLinks(task: Task): ArtifactLink[] {
  const seen = new Set<string>();
  return task.artifacts.flatMap(artifact => artifact.parts.flatMap(part => {
    if (part.content?.$case !== 'url') return [];
    const url = part.content.value;
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || seen.has(url)) return [];
    } catch { return []; }
    seen.add(url);
    return [{ name: part.filename || artifact.name || '产物', url, ...(part.mediaType ? { mediaType: part.mediaType } : {}) }];
  }));
}

function excerpt(text: string, bytes: number): string {
  return Buffer.from(text).subarray(0, bytes).toString('utf8').replace(/\uFFFD$/u, '');
}
const labels: Record<string, string> = {
  TASK_STATE_COMPLETED: '任务已完成', TASK_STATE_FAILED: '任务失败', TASK_STATE_CANCELED: '任务已取消',
  TASK_STATE_REJECTED: '任务被拒绝', TASK_STATE_INPUT_REQUIRED: '任务需要补充输入', TASK_STATE_AUTH_REQUIRED: '任务需要授权',
};

/**
 * A notice carries a failure only for a task that did not complete. The record
 * is re-validated before it is rendered: a dirty stored notice must never
 * break the delivery of the whole round.
 */
function failureOf(notice: { state: string; error?: unknown }): SafeErrorSummary | undefined {
  if (notice.state === 'TASK_STATE_COMPLETED') return undefined;
  return noticeErrorSummary(notice.error);
}

/** The retry advice of a failure. A category without a policy says so plainly. */
function retryAdvice(error: SafeErrorSummary): string {
  if (error.retryable) return '可重试';
  switch (error.category) {
    case 'quota': case 'budget': case 'auth': return '不可原地重试，请切换模型或检查额度/凭据';
    case 'rate_limit': case 'timeout': return '可稍后退避重试';
    default: return '未声明可重试，请核查后决定';
  }
}

/** The failure line a coordinator reads first: the cause, the category and the retry policy. */
function failureSummary(error: SafeErrorSummary): string {
  const message = safeErrorText(error.message) || '远端未提供失败说明';
  const provider = error.providerCode ? `/${error.providerCode}` : '';
  const extra = [
    error.code ? `code=${error.code}` : '', error.detailCode ? `detailCode=${error.detailCode}` : '',
  ].filter(Boolean).join(' ');
  const line = `失败原因：${message}（${extra ? `${extra} ` : ''}category=${error.category}${provider}，${retryAdvice(error)}）`;
  return Buffer.byteLength(line) > 1024 ? `${line.slice(0, 1000)}…` : line;
}

/** Attempt-failed bodies embed `readableErrorDigest`; terminal bodies may also lead with it. */
export function noticeFailureSummaryRedundant(notice: RemoteAgentNotice, body: string): boolean {
  if (notice.attemptFailure) return true;
  return body.trimStart().startsWith('失败摘要：');
}

/** Stable step/job facts for attempt-failed notices (same on update and reconcile paths). */
export function buildAttemptFailureContext(
  view: { executionStatus: string; steps?: readonly StepRecord[]; currentStepId?: string },
  attempt?: { stepId?: string },
) {
  let step: StepRecord | undefined;
  if (attempt?.stepId) step = view.steps?.find(item => item.stepId === attempt.stepId);
  if (!step && view.currentStepId) step = view.steps?.find(item => item.stepId === view.currentStepId);
  if (!step) step = view.steps?.find(item => item.status === 'blocked');
  if (!step) step = view.steps?.find(item => item.status === 'running');
  return {
    jobExecutionStatus: view.executionStatus,
    ...(step?.stepId ? { stepId: step.stepId } : {}),
    ...(step?.status ? { stepStatus: step.status } : {}),
    ...(step?.blockedReason ? { blockedReason: step.blockedReason } : {}),
  };
}

/** Body text for an attempt-failed owner notice (whitelisted digest plus step context). */
export function attemptFailureNoticeResult(input: {
  jobId: string;
  attemptId: string;
  attemptStatus?: string;
  jobExecutionStatus?: string;
  stepId?: string;
  stepStatus?: string;
  blockedReason?: string;
  historicalBackfill?: boolean;
  failure?: SafeErrorSummary;
}): string {
  const digest = readableErrorDigest(input.failure ?? { category: 'unknown', message: '执行轮次失败', retryable: false });
  const lines = [
    ...(input.historicalBackfill ? ['[历史未提醒轮次补发] 该执行轮次失败发生于本次网关升级/重启前。'] : []),
    digest,
    ...(input.attemptStatus ? [`attemptStatus=${input.attemptStatus}`] : []),
    `jobExecutionStatus=${input.jobExecutionStatus ?? 'unknown'}`,
  ];
  if (input.stepId) lines.push(`stepId=${input.stepId}`);
  if (input.stepStatus) lines.push(`stepStatus=${input.stepStatus}`);
  if (input.blockedReason) lines.push(`blockedReason=${input.blockedReason}`);
  lines.push('说明：该执行轮次失败，整单可能仍待处理（非整单终态失败）。');
  return lines.join('\n');
}

/** One-line collapsed notice summary for DSH's ContextFormed `form: 'notice'` row (<= 120 chars). */
export function formatNoticeSummary(notice: RemoteAgentNotice): string {
  const label = notice.awaitingOptions
    ? '待确认选参'
    : notice.attemptFailure
      ? (notice.attemptFailure.historicalBackfill ? '历史执行轮次失败（补发）' : '执行轮次失败')
      : (labels[notice.state] ?? notice.state);
  const suffix = notice.title ? `（${notice.title}）` : '';
  const failure = failureOf(notice);
  const line = `A2A任务通知 · ${label}${suffix}${failure ? ` · ${failure.category}` : ''}`.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
}

/**
 * The compact gate conclusion of an atomic task: the gateway's verdict, the reason it did not pass,
 * and how many of the worker's checks were ok. Rendered as ONE line, so a coordinator reads the
 * verdict first. The verdict comes from `atomicTaskGate` — NEVER from `receipt.ok` alone, because a
 * failed round can carry a worker-authored `ok: true`.
 */
function atomicGateLine(notice: RemoteAgentNotice, receipt: AtomicTaskReceipt): string {
  const passed = receipt.checks.filter(check => check.ok).length;
  const checks = `检查 ${passed}/${receipt.checks.length} 通过`;
  const authoritative = notice.atomicTaskGate
    ? notice.atomicTaskGate.passed
    : notice.state === 'TASK_STATE_COMPLETED' && receipt.ok;
  if (authoritative) return `门禁：通过（${checks}）`;
  const reason = notice.atomicTaskGate?.reason;
  return `门禁：未通过（${reason ? `${oneLineText(reason)}；` : ''}${checks}）`;
}

/** Progressive disclosure lines: at most three, each bounded and reduced to one line. */
function atomicNextStepLines(steps: PublishedNextStep[]): string[] {
  return steps.slice(0, 3).map((step, index) => {
    const hint = step.inputsHint?.length ? `（准备：${step.inputsHint.map(item => oneLineText(item)).join('、')}）` : '';
    return `${index + 1}. ${oneLineText(step.taskId)} — ${oneLineText(step.when)}${hint}`;
  });
}

const MAX_RENDERED_SNAPSHOT_ITEMS = 10;
const SNAPSHOT_HEADER_RE = /^\[Async Todo Snapshot · board r(\d+)\]$/;
const SNAPSHOT_TOTALS_RE = /^active \d+ · parked_waiting \d+ · blocked_human \d+ · terminal \d+$/;
const SNAPSHOT_NOTE_RE = /^（.*(?:已折叠|未展开|无待处理项).*）$/;

/**
 * The compact wakeup block (§4.3). It renders pending items only (1 line per item, `done` folded
 * into the totals note) while leaving the full `TodoSnapshot` DTO untouched for RPC/workbench callers.
 */
export function formatTodoSnapshotBlock(snapshot: TodoSnapshot): string[] {
  const totals = snapshot.totals;
  const lines = [
    `[Async Todo Snapshot · board r${snapshot.boardRevision}]`,
    `active ${totals.active} · parked_waiting ${totals.parked_waiting} · blocked_human ${totals.blocked_human} · terminal ${totals.terminal}`,
  ];
  const pending = snapshot.items.filter(item => item.readiness !== 'done');
  const visible = pending.slice(0, MAX_RENDERED_SNAPSHOT_ITEMS);
  for (const item of visible) {
    const job = item.jobId ? ` job=${oneLineText(item.jobId)}` : '';
    const step = item.stepIndex !== undefined && item.stepTotal !== undefined ? ` step ${item.stepIndex}/${item.stepTotal}` : '';
    lines.push(`- ${oneLineText(item.todoId)} “${oneLineText(item.title)}” [${item.readiness}]${job}${step}`);
  }
  const totalPending = totals.active + totals.parked_waiting + totals.blocked_human;
  const omittedPending = Math.max(0, totalPending - visible.length);
  const notes: string[] = [];
  if (visible.length === 0 && totalPending === 0) notes.push('无待处理项');
  if (omittedPending > 0) notes.push(`另有 ${omittedPending} 项待处理未展开`);
  if (totals.terminal > 0) notes.push(`已结束 ${totals.terminal} 项已折叠`);
  if (notes.length) lines.push(`（${notes.join('；')}；完整列表查 todo）`);
  return lines;
}

/** Extract rendered `[Async Todo Snapshot]` blocks so queue merging can keep only the latest one. */
export function extractTodoSnapshotBlocks(text: string): {
  body: string;
  snapshots: { revision: number; block: string }[];
} {
  const lines = text.split('\n');
  const kept: string[] = [];
  const snapshots: { revision: number; block: string }[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const header = SNAPSHOT_HEADER_RE.exec(lines[i]!);
    if (header && i + 1 < lines.length && SNAPSHOT_TOTALS_RE.test(lines[i + 1]!)) {
      const start = i;
      i += 2;
      while (i < lines.length) {
        const line = lines[i]!;
        if (line.startsWith('- ')) {
          i += 1;
          // Legacy in-flight notices may still carry a 2-space indented hint/goal line after each item.
          while (i < lines.length && lines[i]!.startsWith('  ')) i += 1;
          continue;
        }
        break;
      }
      if (i < lines.length && SNAPSHOT_NOTE_RE.test(lines[i]!)) i += 1;
      snapshots.push({ revision: Number(header[1]), block: lines.slice(start, i).join('\n') });
      i -= 1;
      continue;
    }
    kept.push(lines[i]!);
  }
  const body = kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/u, '');
  return { body, snapshots };
}

/** Pick the snapshot with the highest `boardRevision`; ties keep the last one seen. */
export function pickLatestTodoSnapshot(snapshots: readonly { revision: number; block: string }[]): string | undefined {
  let picked: { revision: number; block: string } | undefined;
  for (const candidate of snapshots) {
    if (!picked || candidate.revision >= picked.revision) picked = candidate;
  }
  return picked?.block;
}

function oneLineText(value: string): string {
  const line = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return line.length <= 200 ? line : `${line.slice(0, 199)}…`;
}

function kvLines(entries: Array<[string, string | undefined]>): string[] {
  const lines: string[] = [];
  for (const [key, raw] of entries) {
    if (raw === undefined) continue;
    const value = oneLineText(raw);
    if (value) lines.push(`${key}=${value}`);
  }
  return lines;
}

function completionBody(notice: RemoteAgentNotice): string {
  if (notice.attemptFailure) {
    const text = notice.result.trim();
    if (Buffer.byteLength(text) <= 48 * 1024) return text;
    return `${excerpt(text, 48 * 1024)}\n（正文较长，完整状态请按 jobId 查询回执）`;
  }
  if (notice.state === 'TASK_STATE_COMPLETED') {
    const source = notice.resultBrief?.trim() || notice.result.trim();
    if (!source) return '远端尚未提供答复正文，请按 jobId 查询回执。';
    const brief = sanitizeNoticeBrief(source, { maxChars: RESULT_BRIEF_MAX_CHARS, executionStatus: 'completed', preserveShortProse: true });
    if (Buffer.byteLength(source) > 48 * 1024 && !brief.includes('查详情')) {
      return `${brief}\n（正文较长，完整回执请按 jobId 查询）`;
    }
    return brief || '远端尚未提供答复正文，请按 jobId 查询回执。';
  }
  const text = notice.result.trim();
  if (!text) return '远端尚未提供答复正文，请查询任务详情。';
  if (text.length <= RESULT_BRIEF_MAX_CHARS && Buffer.byteLength(text) <= 48 * 1024) return text;
  return `${boundedSentenceSummary(text, RESULT_BRIEF_MAX_CHARS)}\n（正文较长，完整回执请查询任务详情）`;
}

export function formatNotice(notice: RemoteAgentNotice): string {
  const failure = failureOf(notice);
  const text = notice.result.trim();
  const body = completionBody(notice);
  const steps = notice.suggestedNextSteps?.length ? atomicNextStepLines(notice.suggestedNextSteps) : [];
  const links: string[] = [];
  let remaining = 8 * 1024;
  for (const link of notice.artifactLinks ?? []) {
    // Encode Markdown delimiters without changing the link's destination.
    const name = excerpt(link.name, 256).replace(/[\r\n]/g, ' ').replace(/[\\[\]]/g, '\\$&');
    const url = link.url.replace(/[<>\s]/g, char => encodeURIComponent(char));
    const line = `- [${name}](<${url}>)`;
    const bytes = Buffer.byteLength(line) + 1;
    if (bytes > remaining) { links.push('（更多产物请查询任务回执）'); break; }
    links.push(line); remaining -= bytes;
  }
  const heading = notice.awaitingOptions
    ? '[A2A待确认选参] 任务等待选参确认'
    : notice.attemptFailure
      ? `${notice.attemptFailure.historicalBackfill ? '[A2A历史执行轮次失败补发]' : '[A2A执行轮次失败]'} ${labels[notice.state] ?? notice.state}`
      : `[A2A任务通知] ${labels[notice.state] ?? notice.state}`;
  const jobId = notice.jobId ?? notice.attemptFailure?.jobId ?? notice.awaitingOptions?.jobId;
  const attemptId = notice.attemptId ?? notice.attemptFailure?.attemptId ?? notice.awaitingOptions?.attemptId;
  const kv = kvLines([
    ['noticeId', notice.noticeId],
    ['jobId', jobId],
    ['attemptId', attemptId],
    ['sessionId', notice.sessionId],
    ...(!jobId ? [
      ['remote', notice.remote] as [string, string | undefined],
      ['taskId', notice.taskId] as [string, string | undefined],
      ['contextId', notice.contextId] as [string, string | undefined],
    ] : []),
    ['state', notice.state],
    ...(failure ? [
      ['errorCategory', failure.category] as [string, string | undefined],
      ['errorCode', failure.code ?? failure.providerCode] as [string, string | undefined],
      ['retryable', failure.retryable ? 'true' : 'false'] as [string, string | undefined],
    ] : []),
  ]);
  return [
    heading,
    ...(notice.title ? [oneLineText(notice.title)] : []), '',
    // The failure cause leads the body: a half-written answer must not hide it.
    ...(failure && !noticeFailureSummaryRedundant(notice, text) ? [failureSummary(failure), ''] : []),
    body,
    ...(links.length ? ['', '产物链接：', ...links] : []),
    // An atomic task leads with the gate verdict; the next steps appear ONLY when the gate passed.
    ...(notice.atomicTaskReceipt ? ['', atomicGateLine(notice, notice.atomicTaskReceipt)] : []),
    ...(steps.length ? ['', '建议下一步：', ...steps] : []),
    '', '---', ...kv,
    // Keep the Async Todo snapshot at the very end so queue merging can deduplicate cleanly.
    ...(notice.asyncTodoSnapshot ? ['', ...formatTodoSnapshotBlock(notice.asyncTodoSnapshot)] : []),
  ].join('\n');
}

export interface ProcessRequestNotice {
  originSessionId: string;
  jobId: string;
  attemptId: string;
  requestId: string;
  title?: string;
  kind: 'permission' | 'plan' | 'question';
  toolTitle?: string;
  toolDetail?: string;
  /** Marks this permission request as a sandbox bypass / privilege escalation, so only a person may approve it. */
  escalation?: boolean;
  planContent?: string;
  questions?: { id: string; question: string; header?: string; options?: { label: string; description?: string }[]; multiSelect?: boolean }[];
  deadlineAt: string;
  /**
   * P0.5: the task that actually asked. Set on an ancestor bubble-up, where `jobId` is the ancestor the
   * wakeup is addressed to but the pending request belongs to a deeper child (leaf) task.
   */
  sourceJobId?: string;
  /** P0.5: the delegation chain above `sourceJobId`, nearest parent first, for a multi-hop bubble-up. */
  ancestors?: { jobId: string; originSessionId: string }[];
}

const processLabels: Record<ProcessRequestNotice['kind'], string> = {
  permission: '子任务等待工具权限批准',
  plan: '子任务等待计划批准',
  question: '子任务等待问题答复',
};

function boundedDetail(text: string, limit = 8 * 1024): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return Buffer.byteLength(trimmed) > limit
    ? `${excerpt(trimmed, limit)}\n（内容较长，以上为节选；完整记录可通过 execution_process_requests 查询。）`
    : trimmed;
}

function formatProcessBody(notice: ProcessRequestNotice): string {
  if (notice.kind === 'permission') {
    const detail = notice.toolDetail ? boundedDetail(notice.toolDetail) : '';
    return [`工具：${notice.toolTitle ?? '未知工具'}`, ...(detail ? ['', '参数 / 说明：', detail] : [])].join('\n');
  }
  if (notice.kind === 'plan') {
    const plan = notice.planContent ? boundedDetail(notice.planContent) : '';
    return plan ? `计划正文：\n${plan}` : '执行者提交了计划审批，请通过 execution_process_requests 查看详情。';
  }
  const lines = (notice.questions ?? []).map((item, idx) => {
    const opts = item.options?.length ? `（选项：${item.options.map(option => option.label).join(' / ')}）` : '';
    return `${idx + 1}. ${item.question}${opts}`;
  });
  return lines.length ? boundedDetail(lines.join('\n')) : '执行者提出了问题，请通过 execution_process_requests 查看详情。';
}

/** One-line collapsed notice summary for DSH's ContextFormed `form: 'notice'` row (<= 120 chars). */
export function formatProcessRequestSummary(notice: ProcessRequestNotice): string {
  const bypass = isBypassOrEscalationRequest({ kind: notice.kind, toolTitle: notice.toolTitle, toolDetail: notice.toolDetail, escalation: notice.escalation });
  const what = notice.kind === 'permission'
    ? `工具「${notice.toolTitle ?? '未知工具'}」等待批准`
    : notice.kind === 'plan'
      ? '计划等待批准'
      : '问题等待答复';
  const suffix = notice.title ? `（${notice.title}）` : '';
  const marker = bypass ? '[高危提级 · 仅限人工批准] ' : '';
  const line = `${marker}A2A过程审批 · ${what}${suffix}`.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
}

/** System-reminder styled wakeup for a bound origin session when a child task waits on a process request. */
export function formatProcessRequestNotice(notice: ProcessRequestNotice): string {
  const bypass = isBypassOrEscalationRequest({ kind: notice.kind, toolTitle: notice.toolTitle, toolDetail: notice.toolDetail, escalation: notice.escalation });
  const mcpParams = bypass
    // A bypass request must never show an `approved` outcome: the coach is forbidden from approving it.
    ? `{"action":"answer","jobId":${JSON.stringify(notice.jobId)},"requestId":${JSON.stringify(notice.requestId)},"outcome":"rejected","note":"<理由与替代约束>"}`
    : `{"action":"answer","jobId":${JSON.stringify(notice.jobId)},"requestId":${JSON.stringify(notice.requestId)},"outcome":"approved|rejected","note":"<理由与替代约束>"}`;
  const answerPath = `/workbench/tasks/${notice.sourceJobId ?? notice.jobId}/process-requests/${notice.requestId}/answers`;
  const actionLine = notice.kind === 'question'
    ? `红线：问题仅限人工在工作台作答（POST ${answerPath}），教练禁止代答（服务端 403 拦截，勿传 outcome="accepted"）；请给出建议与取舍并提示用户作答。`
    : bypass
      ? `⚠️ 高危提级：教练禁止批准（outcome="approved" 将被 403 拦截），仅可拒绝或交由人工在工作台处理：approval(${mcpParams})`
      : `请评估后调用：approval(${mcpParams})（仅需终止整个子任务时加 stopTask=true；超授权交由人工）。`;
  const kv = kvLines([
    ['kind', notice.kind],
    ['jobId', notice.jobId],
    ['attemptId', notice.attemptId],
    ['requestId', notice.requestId],
    ['sourceJobId', notice.sourceJobId && notice.sourceJobId !== notice.jobId ? notice.sourceJobId : undefined],
    ['escalation', bypass ? 'true' : undefined],
    ['deadlineAt', notice.deadlineAt],
  ]);
  return [
    '<system-reminder>',
    `[A2A过程审批]${bypass ? ' [高危提级 · 仅限人工批准]' : ''} ${processLabels[notice.kind]}`,
    ...(notice.title ? [`任务：${notice.title}`] : []),
    // P0.5: a bubble-up tells the ancestor which deeper task really waits, so the note is never mistaken
    // for the ancestor's own request.
    ...(notice.sourceJobId && notice.sourceJobId !== notice.jobId ? [`来源子单：${notice.sourceJobId}（本提醒沿委派链向上冒泡，实际未决在子单）`] : []),
    ...(notice.ancestors?.length
      ? [`委派链：${[...notice.ancestors].reverse().map(item => `${item.jobId}@${item.originSessionId}`).join(' → ')} → ${notice.sourceJobId ?? notice.jobId}`]
      : []),
    '',
    formatProcessBody(notice),
    '',
    actionLine,
    '',
    '---',
    ...kv,
    '</system-reminder>',
  ].join('\n');
}

export type SubscriberRole = 'coordinator' | 'downstream' | 'observer';
export type SubscriberEventName = 'terminal' | 'handoff' | 'progress' | 'process_request' | 'process_request_resolved';

/** Read-only fan-out. It does not replace the owner's approval or the owner's ack. */
export interface SubscriberNotice {
  role: SubscriberRole;
  event: SubscriberEventName;
  originSessionId: string;
  caseId?: string;
  jobId?: string;
  status: string;
  title?: string;
  summary?: string;
  handoff?: { handoffId: string; status: string; purpose?: string; toTargetId?: string; childJobId?: string };
  artifacts?: { name: string; url?: string }[];
  /** `outcome` / `decidedByKind` / `answerPreview` are present only on `process_request_resolved`. */
  processRequest?: { requestId: string; kind: string; outcome?: string; decidedByKind?: 'person' | 'coach' | 'policy' | 'system'; answerPreview?: string };
  /** P0.5: the task that opened the request (equal to `jobId` unless this copy bubbled up an ancestor). */
  sourceJobId?: string;
  /** The whitelisted failure facts of a failed task. Absent for a task that did not fail. */
  error?: SafeErrorSummary;
  /**
   * P1-6: business semantic label on a `progress` subscriber event. `submission_update` is NOT a separate
   * event literal: the gateway publishes each ticket submission revision with this tag and a per-revision
   * eventKey, so subscriberMessageId/noticeId dedupe per revision (ticket nudges stay off this channel).
   */
  submissionUpdate?: {
    revision: number; submissionId: string;
    event: 'ticket.submitted' | 'ticket.resubmitted'; ticketRound: number;
    createdNewVersion: boolean;
    forced?: boolean;
    digest?: string;
    summary?: string;
    contentPointer?: string;
  };
}

const roleLabels: Record<SubscriberRole, string> = {
  coordinator: '总协调人 coordinator',
  downstream: '下游 downstream',
  observer: '观察者 observer',
};
const eventLabels: Record<SubscriberEventName, string> = {
  terminal: '终态',
  handoff: '交接',
  progress: '进度',
  process_request: '过程请求',
  process_request_resolved: '过程请求已决',
};

function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** One-line collapsed subscriber notice for DSH's ContextFormed `form: 'notice'` row (<= 120 chars). */
export function formatSubscriberNoticeSummary(notice: SubscriberNotice): string {
  const where = notice.caseId ? `case ${notice.caseId}` : notice.jobId ? `job ${notice.jobId}` : notice.originSessionId;
  const failure = subscriberFailure(notice);
  const semantic = notice.submissionUpdate ? ` · 任务单提交 r${notice.submissionUpdate.revision}` : '';
  const line = oneLine(`A2A订阅 · ${roleLabels[notice.role]} · ${eventLabels[notice.event]}${semantic} · ${notice.status} · ${where}${failure ? ` · ${failure.category}` : ''}`);
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
}

const subscriberFailedStatuses = new Set(['failed', 'canceled', 'rejected', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);

/** A subscriber sees the cause of a failed task, and only of a failed task. */
function subscriberFailure(notice: SubscriberNotice): SafeErrorSummary | undefined {
  if (notice.event !== 'terminal' || !subscriberFailedStatuses.has(notice.status)) return undefined;
  return noticeErrorSummary(notice.error);
}

/** Subscriber copy is explicitly read-only and names the role, case, job, status, and handoff or artifact summary. */
export function formatSubscriberNotice(notice: SubscriberNotice): string {
  const handoff = notice.handoff
    ? [`交接 ${notice.handoff.handoffId}：${notice.handoff.status}`,
      ...(notice.handoff.purpose ? [`用途：${notice.handoff.purpose}`] : []),
      ...(notice.handoff.toTargetId ? [`下游目标：${notice.handoff.toTargetId}`] : []),
      ...(notice.handoff.childJobId ? [`接力任务：${notice.handoff.childJobId}`] : [])]
    : [];
  const artifacts = (notice.artifacts ?? []).slice(0, 8).map(item => {
    const name = oneLine(item.name).slice(0, 120) || '产物';
    return item.url ? `- ${name} ${item.url}` : `- ${name}`;
  });
  const body = notice.summary ? boundedDetail(notice.summary, 4 * 1024) : '';
  const failure = subscriberFailure(notice);
  const kv = kvLines([
    ['caseId', notice.caseId],
    ['jobId', notice.jobId],
    ['originSessionId', notice.originSessionId],
    ['sourceJobId', notice.sourceJobId],
  ]);
  return [
    `[A2A订阅通知] ${eventLabels[notice.event]} · ${roleLabels[notice.role]}`,
    '只读订阅通知，不替代主归属会话的审批或主 ack。',
    ...(notice.title ? [`任务：${oneLine(notice.title).slice(0, 200)}`] : []),
    `状态：${oneLine(notice.status).slice(0, 80) || 'unknown'}`,
    ...(notice.submissionUpdate
      ? [`任务单提交（submission_update）：r${notice.submissionUpdate.revision} · ${notice.submissionUpdate.event} · ${notice.submissionUpdate.submissionId} · round ${notice.submissionUpdate.ticketRound} · createdNewVersion=${notice.submissionUpdate.createdNewVersion}${notice.submissionUpdate.forced ? ' · forced=true' : ''}${notice.submissionUpdate.digest ? ` · digest=${notice.submissionUpdate.digest.slice(0, 16)}` : ''}${notice.submissionUpdate.summary ? ` · summary=${oneLine(notice.submissionUpdate.summary).slice(0, 160)}` : ''}${notice.submissionUpdate.contentPointer ? ` · contentPointer=${oneLine(notice.submissionUpdate.contentPointer).slice(0, 120)}` : ''}`]
      : []),
    ...(failure ? [failureSummary(failure)] : []),
    ...(notice.processRequest
      ? [`过程请求：${notice.processRequest.kind} ${notice.processRequest.requestId}${notice.processRequest.outcome ? ` → ${notice.processRequest.outcome}` : ''}${notice.processRequest.decidedByKind ? `（decidedBy=${notice.processRequest.decidedByKind}）` : ''}${notice.processRequest.answerPreview ? ` · 回答：${oneLine(notice.processRequest.answerPreview).slice(0, 240)}` : ''}（仅通知，请主归属处理）`]
      : []),
    ...(handoff.length ? ['', ...handoff] : []),
    ...(body ? ['', body] : []),
    ...(artifacts.length ? ['', '产物摘要：', ...artifacts] : []),
    '',
    '---',
    ...kv,
  ].join('\n');
}
