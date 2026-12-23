/** Human-readable task results, with machine-readable acknowledgement locators at the end. */
import type { Task } from '@a2a-js/sdk';
import { noticeErrorSummary, readableErrorDigest, safeErrorText, type SafeErrorSummary } from '../safe-error-summary.js';
import { isBypassOrEscalationRequest } from '../execution/process-request.js';
import type { AtomicTaskReceipt, PublishedNextStep } from '../execution/atomic-task.js';
import type { TodoSnapshot } from '../execution/async-todo.js';
import type { StepRecord } from '../execution/step-orchestration.js';
import { boundedSentenceSummary, RESULT_BRIEF_MAX_CHARS } from '../execution/result-brief.js';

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

/** Body text for an attempt-failed owner notice (job/attempt ids plus whitelisted digest). */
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
    `jobId=${input.jobId}`,
    `attemptId=${input.attemptId}`,
    ...(input.attemptStatus ? [`attemptStatus=${input.attemptStatus}`] : []),
    `jobExecutionStatus=${input.jobExecutionStatus ?? 'unknown'}`,
  ];
  if (input.stepId) lines.push(`stepId=${input.stepId}`);
  if (input.stepStatus) lines.push(`stepStatus=${input.stepStatus}`);
  if (input.blockedReason) lines.push(`blockedReason=${input.blockedReason}`);
  lines.push('说明：本提醒表示该执行轮次失败；整单任务可能仍处于需处理状态（非整单终态失败）。');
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

/** The one-line readiness hint of a snapshot row; it never restates a Job/Step status. */
const readinessHints: Record<TodoSnapshot['items'][number]['readiness'], string> = {
  human: '需工作台人工放行',
  awaiting_acceptance: '等待主会话验收',
  dispatchable: '依赖已满足',
  waiting_dependency: '依赖未满足',
  done: '已结束',
};

/**
 * The compact wakeup block (§4.3). It is a PREVIEW of one `boardRevision`, never the full plan: the
 * exact todo, its Job/Step facts and its acceptance history always come from `todo_get`/`todo_list`.
 * Every string here was already redacted and code-point clipped by `buildTodoSnapshot()`.
 */
export function formatTodoSnapshotBlock(snapshot: TodoSnapshot): string[] {
  const totals = snapshot.totals;
  const lines = [
    `[Async Todo Snapshot · board r${snapshot.boardRevision}]`,
    `active ${totals.active} · parked_waiting ${totals.parked_waiting} · blocked_human ${totals.blocked_human} · terminal ${totals.terminal}`,
  ];
  for (const item of snapshot.items) {
    const job = item.jobId ? ` job=${oneLineText(item.jobId)}` : '';
    const step = item.stepIndex !== undefined && item.stepTotal !== undefined ? ` step ${item.stepIndex}/${item.stepTotal}` : '';
    lines.push(`- ${oneLineText(item.todoId)} “${oneLineText(item.title)}” [${item.readiness}]${job}${step}`);
    const hint = readinessHints[item.readiness];
    if (item.readiness !== 'human') lines.push(`  ${hint}${item.goalPreview ? `：${oneLineText(item.goalPreview)}` : ''}`);
    else lines.push(`  ${hint}`);
  }
  if (snapshot.omittedCount > 0) lines.push(`（另有 ${snapshot.omittedCount} 项未展开；完整列表请调用 todo_list）`);
  return lines;
}

function oneLineText(value: string): string {
  const line = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return line.length <= 200 ? line : `${line.slice(0, 199)}…`;
}

function executionGetPointer(notice: RemoteAgentNotice): string | undefined {
  if (!notice.jobId) return undefined;
  return `全文：请调用 execution_get ${JSON.stringify({ originSessionId: notice.originSessionId, jobId: notice.jobId })} 读取完整回执。`;
}

function completionBody(notice: RemoteAgentNotice): string {
  if (notice.attemptFailure) {
    const text = notice.result.trim();
    if (Buffer.byteLength(text) <= 48 * 1024) return text;
    const pointer = !notice.taskId.trim()
      ? `（正文较长，以上为节选；完整状态可通过 execution_get（jobId=${notice.attemptFailure.jobId}）查询。）`
      : '（正文较长，以上为节选；完整答复可通过 remote_agent_get 或 remote_agent_inbox 查询。）';
    return `${excerpt(text, 48 * 1024)}\n\n${pointer}`;
  }
  const brief = notice.resultBrief?.trim();
  if (brief) return brief;
  const text = notice.result.trim();
  if (!text) return '远端尚未提供答复正文，可查询任务详情。';
  if (text.length <= RESULT_BRIEF_MAX_CHARS && Buffer.byteLength(text) <= 48 * 1024) return text;
  if (Buffer.byteLength(text) > 48 * 1024) {
    return `${boundedSentenceSummary(text, RESULT_BRIEF_MAX_CHARS)}\n\n（正文较长；完整答复请通过 execution_get 或 remote_agent_get 查询。）`;
  }
  return boundedSentenceSummary(text, RESULT_BRIEF_MAX_CHARS) || text;
}

export function formatNotice(notice: RemoteAgentNotice): string {
  const failure = failureOf(notice);
  const text = notice.result.trim();
  const noWrapperAttemptFailure = Boolean(notice.attemptFailure && !notice.taskId.trim());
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
    if (bytes > remaining) { links.push('（更多产物链接请通过 remote_agent_get 或 remote_agent_inbox 查询。）'); break; }
    links.push(line); remaining -= bytes;
  }
  const heading = notice.awaitingOptions
    ? '[A2A待确认选参] 任务等待选参确认'
    : notice.attemptFailure
      ? `${notice.attemptFailure.historicalBackfill ? '[A2A历史执行轮次失败补发]' : '[A2A执行轮次失败]'} ${labels[notice.state] ?? notice.state}`
      : `[A2A任务通知] ${labels[notice.state] ?? notice.state}`;
  const footer = noWrapperAttemptFailure
    ? `以上为执行轮次失败提醒（本次轮次未创建远端 taskId）。可通过 a2a-gateway 的 execution_get（jobId=${notice.attemptFailure!.jobId}）核验最新任务与步骤状态，并在原任务授权范围内处理；确认后调用 remote_agent_ack。`
    : '以上正文和链接为远端任务结果。可通过 a2a-gateway 的 remote_agent_get 或 remote_agent_inbox 核验状态与完整结果。请在原任务授权范围内处理，保存处理结论后调用 remote_agent_ack。';
  return [
    heading,
    ...(notice.title ? [notice.title] : []), '',
    // The failure cause leads the body: a half-written answer must not hide it.
    ...(failure && !noticeFailureSummaryRedundant(notice, text) ? [failureSummary(failure), ''] : []),
    body,
    ...(links.length ? ['', '产物链接：', ...links] : []),
    // An atomic task leads with the gate verdict; the next steps appear ONLY when the gate passed.
    ...(notice.atomicTaskReceipt ? ['', atomicGateLine(notice, notice.atomicTaskReceipt)] : []),
    ...(steps.length ? ['', '建议下一步（渐进式披露）：', ...steps] : []),
    // The Async Todo wakeup frame sits after the result/next steps and BEFORE the locator block, so a
    // coordinator reads what changed and then the pointer it must ack. Absent ⇒ this join is byte-identical.
    ...(notice.asyncTodoSnapshot ? ['', ...formatTodoSnapshotBlock(notice.asyncTodoSnapshot)] : []), '',
    ...(notice.jobId ? [`jobId=${notice.jobId}`] : []),
    ...(notice.attemptId ? [`attemptId=${notice.attemptId}`] : []),
    ...(notice.sessionId ? [`sessionId=${notice.sessionId}`] : []),
    ...(executionGetPointer(notice) ? [executionGetPointer(notice)!] : []),
    footer,
    '', '---', '任务定位信息：',
    JSON.stringify({ noticeId: notice.noticeId, originSessionId: notice.originSessionId, remote: notice.remote,
      taskId: notice.taskId, contextId: notice.contextId, state: notice.state,
      ...(notice.jobId ? { jobId: notice.jobId } : {}),
      ...(notice.attemptId ? { attemptId: notice.attemptId } : {}),
      ...(notice.sessionId ? { sessionId: notice.sessionId } : {}),
      ...(notice.resultBrief ? { resultBrief: notice.resultBrief } : {}),
      ...(notice.attemptFailure ? { attemptFailure: notice.attemptFailure } : {}),
      ...(failure ? { error: failure } : {}) }),
  ].join('\n');
}

/** Bounded text for domain `execution_notices` rows. */
export function formatExecutionNoticeText(input: {
  originSessionId: string;
  jobId: string;
  attemptId: string;
  executionStatus: string;
  title?: string;
  resultBrief?: string;
  resultSummary?: string;
}): string {
  const body = input.resultBrief?.trim()
    || boundedSentenceSummary(input.resultSummary ?? '', RESULT_BRIEF_MAX_CHARS)
    || '任务状态已更新，详细回执请通过 execution_get 查询。';
  return [
    `[A2A执行通知] ${input.executionStatus}`,
    ...(input.title ? [input.title] : []),
    '',
    body,
    '',
    `jobId=${input.jobId}`,
    `attemptId=${input.attemptId}`,
    `全文：请调用 execution_get ${JSON.stringify({ originSessionId: input.originSessionId, jobId: input.jobId })} 读取完整回执。`,
    '',
    '请通过 execution_inbox / execution_ack 处理通知；业务验收使用 execution_review，分别记录。',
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
  const directInvoke = notice.kind === 'question'
    ? `本问题只由人决定（服务端硬兜底，教练不得代答）：
- 人来回答：任务工作台页面 POST ${answerPath}（页面及其受信中继自动记 decidedBy={"kind":"person"}）。
- 教练不得通过 approval(action="answer")（仅支持 permission/plan 的 approved|rejected）或 a2a-gateway.execution_process_answer 代答：kind="question" 会被服务端拒绝（网关 403 forbidden）。`
    : `快速处理：
- 首选 Coordinator 工具：approval(${mcpParams})（自动补 clientRequestId 并记为 coach；拒绝并让子会话继续时只传 note，拒绝并终止整个子任务时才加 stopTask=true）
- 备用网关：service_id="a2a-gateway", method="execution_process_answer"（需自传 originSessionId、clientRequestId 与 decidedBy={"kind":"coach","agent":"...","sessionId":"..."}）`;
  const dangerLine = bypass
    ? '⚠️ 高危提级：本请求涉及沙箱提权/bypass，教练严禁批准——调用 outcome="approved" 将被网关 403 forbidden 拒绝。'
    : undefined;
  const guidance = notice.kind === 'question'
    ? '你是教练，不能代答这个问题：kind="question" 只能由人（工作台页面或受信页面中继）决定。请在原任务授权范围内评估，把已知信息、建议答案和取舍写清楚，提示用户到任务工作台作答；需要推进时只能等人工结论，不要提交 outcome="accepted"。若接口返回 403 forbidden，说明服务端按硬兜底拦截了非 person 代答；若返回 already_decided 或 expired，说明已被处理或已超时，无需重复提交。'
    : bypass
      ? '本请求涉及沙箱提权/bypass，教练严禁批准。你只能：① 用 outcome="rejected" + note="<理由与替代约束>" 拒绝本次调用，并指导子会话改用非提权方案继续；或 ② 保持待决并提示用户到任务工作台由人工批准。切勿提交 outcome="approved"，否则网关会返回 403 forbidden。若接口返回 already_decided 或 expired，说明已被处理或已超时，无需重复提交。'
      : '请在原任务授权范围内评估本次请求：若风险可控且符合任务授权，请立即用 outcome="approved" 批准。拒绝有两种模式：① outcome="rejected" + note="<理由与替代约束>"（不传 stopTask）——只拒绝本次工具调用，并把 note 注入子会话，让子会话据此调整方案继续执行；② outcome="rejected" + stopTask=true——拒绝并立即终止整个子任务（仅在高危或明确要求终止时使用）。若超出授权范围或涉及高危操作，请勿擅自批准，交由用户在任务工作台处理。若接口返回 already_decided 或 expired，说明已被处理或已超时，无需重复提交。';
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
    `截止时间：${notice.deadlineAt}`,
    '',
    formatProcessBody(notice),
    '',
    ...(dangerLine ? [dangerLine, ''] : []),
    guidance,
    '',
    directInvoke,
    '',
    '---',
    '过程请求定位信息：',
    JSON.stringify({
      kind: notice.kind,
      originSessionId: notice.originSessionId,
      jobId: notice.jobId,
      attemptId: notice.attemptId,
      requestId: notice.requestId,
      ...(notice.sourceJobId ? { sourceJobId: notice.sourceJobId } : {}),
      ...(bypass ? { escalation: true } : {}),
      deadlineAt: notice.deadlineAt,
    }),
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
  return [
    `[A2A订阅通知] ${eventLabels[notice.event]} · ${roleLabels[notice.role]}`,
    '这是只读订阅通知，不替代主归属会话的审批或主 ack。',
    ...(notice.title ? [`任务：${oneLine(notice.title).slice(0, 200)}`] : []),
    `状态：${oneLine(notice.status).slice(0, 80) || 'unknown'}`,
    ...(notice.submissionUpdate
      ? [`任务单提交（submission_update）：revision ${notice.submissionUpdate.revision} · ${notice.submissionUpdate.event} · submission ${notice.submissionUpdate.submissionId} · round ${notice.submissionUpdate.ticketRound} · createdNewVersion=${notice.submissionUpdate.createdNewVersion}${notice.submissionUpdate.forced ? ' · forced=true' : ''}${notice.submissionUpdate.digest ? ` · digest=${notice.submissionUpdate.digest.slice(0, 16)}` : ''}${notice.submissionUpdate.summary ? ` · summary=${oneLine(notice.submissionUpdate.summary).slice(0, 160)}` : ''}${notice.submissionUpdate.contentPointer ? ` · contentPointer=${oneLine(notice.submissionUpdate.contentPointer).slice(0, 120)}` : ''}`]
      : []),
    ...(failure ? [failureSummary(failure)] : []),
    ...(notice.caseId ? [`caseId：${notice.caseId}`] : []),
    ...(notice.jobId ? [`jobId：${notice.jobId}`] : []),
    `主归属：${notice.originSessionId}`,
    ...(notice.processRequest
      ? [`过程请求：${notice.processRequest.kind} ${notice.processRequest.requestId}${notice.processRequest.outcome ? ` → ${notice.processRequest.outcome}` : ''}${notice.processRequest.decidedByKind ? `（decidedBy=${notice.processRequest.decidedByKind}）` : ''}${notice.processRequest.answerPreview ? ` · 回答：${oneLine(notice.processRequest.answerPreview).slice(0, 240)}` : ''}（仅通知，请主归属处理）`]
      : []),
    // P0.5: every process-request copy names the task that opened the request (equal to `jobId` on the
    // owner copy), so an external consumer can route the answer without guessing.
    ...(notice.sourceJobId ? [`来源子单：${notice.sourceJobId}`] : []),
    ...(handoff.length ? ['', ...handoff] : []),
    ...(body ? ['', body] : []),
    ...(artifacts.length ? ['', '产物摘要：', ...artifacts] : []),
    '',
    '请通过主归属会话查询任务或交接详情。订阅者确认本通知不会代替主归属的 remote_agent_ack、execution_ack 或审批。',
  ].join('\n');
}
