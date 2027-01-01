/**
 * The executor's tools for its task ticket, which lives in the gateway's execution ledger on the executor's job.
 * Each call resolves the calling session to the job and attempt it is running, as bound by the A2A executor from the
 * gateway's own dispatch metadata, so the system decides whose ticket it is and that the caller acts as its executor.
 * The gateway re-checks that the attempt is current and unfinished and, once the host reported it, that it runs in
 * this session; it cannot tell this plugin from another local caller holding the same IDs (not defended in the MVP).
 */
import { currentA2AExecution, EXECUTION_QUERY_POLLING_BYPASS_HEADER, runExecutorTicket, type ExecutorTicketArgs } from '@1agents/acp-service/a2a';
import type { defineTool } from '@deepseek-ai/dsh-tools';
import {
  TICKET_TOOL_SPECS,
  ticketDshParameters,
  ticketSubmitRpcFields,
  validateTicketArguments,
  type TicketTool,
  type TicketToolSpec,
} from './ticket-spec.js';
import {
  TASK_SUBMIT_DESCRIPTION,
  TASK_SUBMIT_TOOL,
  taskSubmitDshParameters,
  taskSubmitRpcFields,
  validateTaskSubmitArguments,
} from './explicit-submit-spec.js';
import { loadDshToolsSync } from './host-runtime.js';

export interface TicketGateway {
  invoke(method: string, params: Record<string, unknown>, options?: { bypassPollingGuard?: boolean }): Promise<unknown>;
}
export type { TicketTool };

/** The gateway's /invoke route on the workbench origin this host is configured with. */
export function createTicketGateway(options: { url: string; token?: string }): TicketGateway {
  const endpoint = new URL('/invoke', new URL(options.url).origin);
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(options.token?.trim() ? { Authorization: `Bearer ${options.token}` } : {}) };
  return {
    async invoke(method, params, invokeOptions) {
      const response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: invokeOptions?.bypassPollingGuard
          ? { ...headers, [EXECUTION_QUERY_POLLING_BYPASS_HEADER]: '1' } : headers,
        body: JSON.stringify({ method, params }) });
      const body = await response.json().catch(() => ({})) as { error?: unknown; message?: unknown };
      if (!response.ok) {
        const readable = typeof body.message === 'string' && body.message.trim()
          ? body.message
          : typeof body.error === 'string' ? body.error : `网关返回 ${response.status}`;
        const err = new Error(readable) as Error & { code?: string; status?: number };
        if (typeof body.error === 'string' && body.error.trim()) err.code = body.error.trim();
        err.status = response.status;
        throw err;
      }
      return body;
    },
  };
}

function toExecutorArgs(tool: TicketTool, value: Record<string, unknown>): ExecutorTicketArgs {
  if (tool === 'ticket_mark') return { id: value.id as string, state: value.state as string, note: value.note as string };
  if (tool === 'ticket_self_check') return { id: value.id as string, status: value.status as string, note: value.note as string };
  return {};
}

/** Runs one tool for a session; a rule the gateway enforces comes back as text for the agent. */
export async function runTicketTool(
  gateway: TicketGateway,
  sessionId: string,
  tool: TicketTool,
  args: ExecutorTicketArgs | Record<string, unknown> = {},
  via: 'dsh' | 'mcp' = 'dsh',
): Promise<string> {
  const execution = currentA2AExecution(sessionId);
  if (!execution) throw new Error('本会话不是正在执行的 A2A 任务会话，没有任务单。');
  const parsed = validateTicketArguments(tool, args);
  if (!parsed.ok) throw new Error('error' in parsed ? parsed.error : 'invalid arguments');
  const submitRpc = tool === 'ticket_submit' ? ticketSubmitRpcFields(parsed.value) : {};
  return (await runExecutorTicket(
    (method, params) => gateway.invoke(method, { ...params, ...(method === 'ticket_submit' ? submitRpc : {}) }),
    { jobId: execution.jobId, attemptId: execution.attemptId, sessionId },
    via,
    tool,
    toExecutorArgs(tool, parsed.value),
  )).text;
}

const output = { schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string', required: true } } },
  render: (_args: unknown, value: { message: string }) => [{ type: 'text' as const, text: value.message }] } as const;

export function ticketTools(gateway: TicketGateway, defineToolFn: typeof defineTool = loadDshToolsSync().defineTool) {
  return TICKET_TOOL_SPECS.map((spec: TicketToolSpec) => defineToolFn({
    name: spec.name,
    description: spec.description,
    output,
    parameters: ticketDshParameters(spec),
    execute: async (rawArgs: unknown, exec: { agent?: { id: string } }) => {
      if (!exec.agent) throw new Error(`${spec.name} requires an owning agent session`);
      const parsed = validateTicketArguments(spec.name, rawArgs ?? {});
      if (!parsed.ok) throw new Error('error' in parsed ? parsed.error : 'invalid arguments');
      return { message: await runTicketTool(gateway, exec.agent.id, spec.name, parsed.value) };
    },
  }));
}

/** Runs the lightweight explicit-submit tool (`task_submit`) for an active A2A execution session. */
export async function runTaskSubmitTool(
  gateway: TicketGateway,
  sessionId: string,
  args: Record<string, unknown> = {},
  via: 'dsh' | 'mcp' = 'dsh',
): Promise<string> {
  const execution = currentA2AExecution(sessionId);
  if (!execution) throw new Error('本会话不是正在执行的 A2A 任务会话，不能调用 task_submit。');
  const parsed = validateTaskSubmitArguments(args);
  if (!parsed.ok) throw new Error('error' in parsed ? parsed.error : 'invalid arguments');
  try {
    const res = await gateway.invoke('execution_result_submit', {
      jobId: execution.jobId,
      attemptId: execution.attemptId,
      sessionId,
      via,
      ...taskSubmitRpcFields(parsed.value),
    }) as { submission?: { submissionId?: string; status?: string }; replayed?: boolean };
    const status = res?.submission?.status ?? parsed.value.status;
    const subId = res?.submission?.submissionId ?? '';
    return `已显式提交（status=${status}${subId ? ` submissionId=${subId}` : ''}${res?.replayed ? ' replayed=true' : ''}）。`;
  } catch (error) {
    return `task_submit 被拒绝：${error instanceof Error ? error.message : String(error)}`;
  }
}

export function taskSubmitTool(gateway: TicketGateway, defineToolFn: typeof defineTool = loadDshToolsSync().defineTool) {
  return defineToolFn({
    name: TASK_SUBMIT_TOOL,
    description: TASK_SUBMIT_DESCRIPTION,
    output,
    parameters: taskSubmitDshParameters(),
    execute: async (rawArgs: unknown, exec: { agent?: { id: string } }) => {
      if (!exec.agent) throw new Error(`${TASK_SUBMIT_TOOL} requires an owning agent session`);
      const parsed = validateTaskSubmitArguments(rawArgs ?? {});
      if (!parsed.ok) throw new Error('error' in parsed ? parsed.error : 'invalid arguments');
      return { message: await runTaskSubmitTool(gateway, exec.agent.id, parsed.value, 'dsh') };
    },
  });
}

