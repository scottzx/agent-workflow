import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Sandbox-bypass / privilege-escalation markers, kept in lock-step with
 * `NATIVE_BYPASS_PATTERNS` in `packages/dsh-plugin/src/native-approvals.ts`.
 *
 * The 3A `request_directory_access` tool puts these markers into the approval's
 * `reason` / `displayReason` (there is no custom field on the DSH approval
 * contract). The SDK runtime -> workbench path is a DIFFERENT gate than the
 * native-approvals one, so it must apply the same keyword match here to keep an
 * escalating request human-only instead of letting a non-human answerer approve it.
 */
const ESCALATION_PATTERNS = [
  'danger-full-access', 'bypasspermissions', 'bypass-permissions', 'bypass_permissions',
  'escalate sandbox', 'sandbox escalation', '沙箱提权', '绕过沙箱', '跳过审批', '提权到完全访问',
];
const ESCALATION_SANDBOX_PERMISSIONS = /sandbox_permissions[\s\S]*danger/i;

/**
 * True when an SDK `approval/request` asks to bypass the sandbox or escalate privileges, matched across
 * its tool name and reasons. Mirrors `isNativeBypassRequest` so both approval gates classify a request
 * identically. A whitelisted plain `ro` directory request carries ordinary wording and never matches.
 */
export function isEscalationApproval(params = {}) {
  const display = params?.displayReason;
  const haystack = [params?.toolName ?? '', params?.reason ?? '', display?.en ?? '', display?.zh ?? ''].join('\n');
  if (ESCALATION_SANDBOX_PERMISSIONS.test(haystack)) return true;
  const lower = haystack.toLowerCase();
  return ESCALATION_PATTERNS.some(pattern => lower.includes(pattern));
}

/** One runtime request gets one durable workbench permission request. */
export async function requestApproval(workbench, execution, sessionId, params, signal) {
  if (!workbench?.url || !execution?.jobId || !execution?.attemptId) return { outcome: 'cancelled' };
  const origin = new URL(workbench.url).origin;
  const headers = { 'Content-Type': 'application/json', ...(workbench.token ? { Authorization: `Bearer ${workbench.token}` } : {}) };
  const requestId = `prc-${randomUUID().replaceAll('-', '')}`;
  const path = `/workbench/tasks/${encodeURIComponent(execution.jobId)}/process-requests`;
  const send = async (suffix, method, body, requestSignal = signal) => {
    const response = await fetch(new URL(path + suffix, origin), { method, headers, signal: requestSignal,
      redirect: 'error', ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw new Error(`Approval gateway returned ${response.status}`);
    return response.json();
  };
  const escalation = isEscalationApproval(params);
  try {
    const opened = await send('', 'POST', { requestId, jobId: execution.jobId, attemptId: execution.attemptId, sessionId,
      kind: 'permission', toolTitle: String(params.toolName ?? 'DSH operation').slice(0, 500),
      toolDetail: String(params.reason ?? '').slice(0, 16384), ...(escalation ? { escalation: true } : {}) });
    if (opened.requestId !== requestId) throw new Error('Approval receipt identity mismatch');
    for (;;) {
      signal.throwIfAborted();
      const view = await send(`/${requestId}`, 'GET');
      if (view.requestId !== requestId || view.jobId !== execution.jobId) throw new Error('Approval identity mismatch');
      if (view.status === 'answered') {
        const outcome = view.answer?.outcome === 'approved' ? 'allowed-once' : view.answer?.outcome === 'rejected' ? 'rejected' : 'cancelled';
        const result = { outcome };
        const note = typeof view.answer?.note === 'string' ? view.answer.note.trim() : '';
        if (note) result.note = note;
        if (view.answer?.stopTask === true) result.stopTask = true;
        return result;
      }
      if (view.status !== 'pending' || !Number.isFinite(Date.parse(view.deadlineAt)) || Date.parse(view.deadlineAt) <= Date.now()) break;
      await delay(workbench.pollMs ?? 200, undefined, { signal });
    }
  } catch { /* Lost or cancelled approval can never authorize execution. */ }
  try { await send(`/${requestId}/answers`, 'POST', { clientRequestId: `cancel:${requestId}`, outcome: 'cancelled' }, AbortSignal.timeout(5000)); } catch {}
  return { outcome: 'cancelled' };
}
