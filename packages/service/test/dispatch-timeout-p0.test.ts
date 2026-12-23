import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { validateCoordinatorArguments } from '../../dsh-plugin/dist/coordinator-spec.js';
import { runCoordinatorTool } from '../../dsh-plugin/dist/coordinator-tools.js';
import { resetCoordinatorClientRequestCache as resetPluginClientRequestCache } from '../../dsh-plugin/dist/coordinator-client-request.js';
import { resolveCatalogModelMatch } from '../../dsh-plugin/dist/a2a-executor.js';
import { createA2AApprovalMcpHandler } from '../src/a2a/approval-mcp.js';
import { resetCoordinatorClientRequestCache as resetServiceClientRequestCache } from '../src/a2a/coordinator-client-request.js';
import { createA2AServer } from '../src/a2a/server.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import type { A2ABackend, A2AOptionCatalog, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

class OptionBackend implements A2ABackend {
  readonly runs: Array<{ prompt: string; target: A2ATarget }> = [];
  readonly prepares: A2APrepareInput[] = [];
  failNextPrepare = false;
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    this.prepares.push(input);
    if (this.failNextPrepare) {
      this.failNextPrepare = false;
      throw new Error('transient prepare failure');
    }
    if (input.awaitOptions) {
      const optionCatalog: A2AOptionCatalog = {
        kind: 'standard', preset: 'standard',
        default: { provider: 'magpie', model: 'group/daily-choice' },
        groups: [
          {
            id: 'magpie',
            name: 'Magpie',
            models: [
              { id: 'group/daily-choice', name: 'Daily Choice', routingGroup: true },
              { id: 'gemini-helium', name: 'Gemini Helium' },
            ],
          },
        ],
      };
      return { sessionId: 'sess-1', cwd: input.cwd!, optionCatalog };
    }
    return {
      sessionId: 'sess-1',
      cwd: input.cwd!,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.model ? { model: input.model } : {}),
    };
  }
  async run(target: A2ATarget, prompt: string): Promise<A2ARunResult> {
    this.runs.push({ prompt, target });
    return { outcome: 'completed', text: 'ok' };
  }
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'dispatch-p0-'));
  const backend = new OptionBackend();
  const capacity = testCapacity(dir);
  let a2a: Awaited<ReturnType<typeof createA2AServer>>;
  const server: Server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') a2a.cardHandler(req, res);
    else void a2a.handler(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let gateway: RemoteAgentGateway | undefined;
  t.after(async () => {
    await gateway?.close();
    await a2a?.close();
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  a2a = await createA2AServer({ backend, token: 'test', stateDirectory: join(dir, 'a2a'), publicUrl: url, capacity });
  gateway = new RemoteAgentGateway({
    stateDirectory: join(dir, 'client'), port: 0,
    remotes: { local: { url, token: 'test' } }, pollIntervalMs: 50, capacityDirectory: capacity.directory,
  });
  return { dir, backend, gateway };
}

test('clientRequestId replay, execution_get and execution_list lookup', async t => {
  const { dir, gateway } = await setup(t);
  const clientRequestId = 'coordinator:replay-1';
  const first = await gateway!.invoke('async_todo_dispatch', {
    originSessionId: 'origin-1', targetId: 'host:local', cwd: dir, optionMode: 'select', clientRequestId,
    todo: { todoId: 'cr-1', title: 'CR', goal: '验证 clientRequestId 幂等反查与快速选参返回' },
  }) as Record<string, unknown>;
  assert.equal(first.awaitingOptions, true);
  assert.equal(first.displayState, 'awaiting_options_confirmation');
  assert.notEqual(first.executionStatus, 'working');
  assert.equal((first.nextStep as Record<string, unknown>)?.required, 'selectedOptions');
  const second = await gateway!.invoke('async_todo_dispatch', {
    originSessionId: 'origin-1', targetId: 'host:local', cwd: dir, optionMode: 'select', clientRequestId,
    todo: { todoId: 'cr-1', title: 'CR', goal: '验证 clientRequestId 幂等反查与快速选参返回' },
  }) as Record<string, unknown>;
  assert.equal(second.jobId, first.jobId);
  const looked = await gateway!.invoke('execution_get', { originSessionId: 'origin-1', clientRequestId }) as Record<string, unknown>;
  assert.equal(looked.jobId, first.jobId);
  assert.equal(looked.awaitingOptions, true);
  assert.equal(looked.displayState, 'awaiting_options_confirmation');
  const listed = await gateway!.invoke('execution_list', { originSessionId: 'origin-1', clientRequestId }) as { jobs: Array<{ jobId: string }>; total: number };
  assert.equal(listed.total, 1);
  assert.equal(listed.jobs[0]?.jobId, first.jobId);
});

test('dispatch supports 1-step selectedOptions without optionMode and rejects select+selectedOptions', async t => {
  const { dir, backend, gateway } = await setup(t);
  const validated = validateCoordinatorArguments('task', {
    action: 'dispatch', todoId: 'todo-x', targetId: 'host:1',
    selectedOptions: { kind: 'standard', confirmDefault: true },
  });
  assert.equal('error' in validated, false);
  const conflict = validateCoordinatorArguments('task', {
    action: 'dispatch', todoId: 'todo-x', targetId: 'host:1',
    optionMode: 'select', selectedOptions: { kind: 'standard', confirmDefault: true },
  });
  assert.equal('error' in conflict, true);

  const started = await gateway!.invoke('async_todo_dispatch', {
    originSessionId: 'origin-1', targetId: 'host:local', cwd: dir,
    selectedOptions: { kind: 'standard', provider: 'magpie', model: 'gemini-helium' },
    todo: { todoId: 'one-step-1', title: 'OneStep', goal: '验证一步直传 selectedOptions 不需要 optionMode' },
  }) as Record<string, unknown>;
  assert.equal(started.started, true);
  assert.equal(started.optionSource, 'explicit_selected');
  assert.equal(started.awaitingOptions, undefined);
  assert.ok(backend.prepares.some(p => p.provider === 'magpie' && p.model === 'gemini-helium'));
});

test('submission_unknown without remote ref converges safely on execution_continue and dispatches', async t => {
  const { dir, backend, gateway } = await setup(t);
  // Seed a no-remote-ref submission_unknown attempt directly in the ledger (simulating a transport timeout before accept).
  const target = { targetId: 'host:local', configVersion: 1, connectionId: 'local', connectionVersion: 1, provider: 'a2a', remote: 'local', cwd: dir };
  const prepared = gateway!.ledger.prepare({
    originSessionId: 'origin-1',
    targetSnapshot: target,
    input: { prompt: '收敛后的正式执行提示词', cwd: dir },
    clientRequestId: 'stuck-req-1',
  });
  gateway!.ledger.markDispatching(prepared.attempt.attemptId);
  gateway!.ledger.markUnknown(prepared.attempt.attemptId, 'transport timeout before accept');

  const beforeView = await gateway!.invoke('execution_get', { originSessionId: 'origin-1', jobId: prepared.job.jobId }) as Record<string, unknown>;
  assert.equal(beforeView.submissionStatus, 'submission_unknown');
  assert.equal(beforeView.awaitingOptions, true);
  assert.equal(beforeView.displayState, 'awaiting_options_confirmation');
  assert.notEqual(beforeView.executionStatus, 'working');

  const continued = await gateway!.invoke('execution_continue', {
    originSessionId: 'origin-1',
    jobId: prepared.job.jobId,
    clientRequestId: 'stuck-req-1',
    input: { selectedOptions: { kind: 'standard', confirmDefault: true } },
  }) as Record<string, unknown>;
  assert.equal(continued.jobId, prepared.job.jobId);
  assert.equal(continued.started, true);
  assert.deepEqual(gateway!.ledger.get('origin-1', prepared.job.jobId).unresolvedAttemptIds, []);
  assert.ok(backend.prepares.length >= 1);
});

test('coordinator-tools timeout returns structured outcome=unknown and reuses stable clientRequestId on retry, then clears on success', async () => {
  resetPluginClientRequestCache();
  const seenIds: string[] = [];
  let failOnce = true;
  const gateway = {
    async invoke(method: string, params: Record<string, unknown>) {
      if (method === 'session_bind') return { ok: true };
      if (method === 'async_todo_dispatch') {
        seenIds.push(String(params.clientRequestId));
        if (failOnce) {
          failOnce = false;
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        }
        return { jobId: 'job-1', attemptId: 'att-1', executionStatus: 'input_required', awaitingOptions: true };
      }
      if (method === 'execution_continue') {
        seenIds.push(String(params.clientRequestId));
        return { jobId: 'job-1', attemptId: 'att-2', executionStatus: 'working', started: true };
      }
      return {};
    },
  };
  const ctx = { sessionId: 'sess-timeout-1' };
  const first = await runCoordinatorTool(gateway, ctx, 'task', {
    action: 'dispatch', targetId: 'host:local', optionMode: 'select', todoId: 'todo-t1',
  }) as Record<string, unknown>;
  assert.equal(first.outcome, 'unknown');
  assert.equal(typeof first.clientRequestId, 'string');
  assert.ok((first.reconcile as Record<string, unknown>)?.hint);

  const retry = await runCoordinatorTool(gateway, ctx, 'task', {
    action: 'dispatch', targetId: 'host:local', optionMode: 'select', todoId: 'todo-t1',
  }) as Record<string, unknown>;
  assert.equal(retry.jobId, 'job-1');
  assert.equal(retry.clientRequestId, first.clientRequestId);
  assert.equal(retry.displayState, 'awaiting_options_confirmation');
  assert.equal(seenIds[0], seenIds[1]);

  // After success, two subsequent continues on the same job get distinct clientRequestIds (no conflict).
  const c1 = await runCoordinatorTool(gateway, ctx, 'task', { action: 'continue', jobId: 'job-1', prompt: 'round 2' }) as Record<string, unknown>;
  const c2 = await runCoordinatorTool(gateway, ctx, 'task', { action: 'continue', jobId: 'job-1', prompt: 'round 3' }) as Record<string, unknown>;
  assert.notEqual(c1.clientRequestId, c2.clientRequestId);
});

test('approval-mcp timeout returns structured outcome=unknown (non-error tool result) with stable clientRequestId', async () => {
  resetServiceClientRequestCache();
  const seenIds: string[] = [];
  const handler = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:1',
    defaultOriginSessionId: 'origin-mcp-1',
    fetch: (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; params?: Record<string, unknown> };
      if (body.method === 'session_capability_get') {
        return new Response(JSON.stringify({ capabilities: { pm: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (body.method === 'session_bind') {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (body.method === 'execution_target_list') {
        return new Response(JSON.stringify({ targets: [{ targetId: 'host:local', kind: 'agent_host', enabled: true, binding: { remote: 'local' } }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      if (body.method === 'async_todo_dispatch') {
        seenIds.push(String(body.params?.clientRequestId));
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  });
  const firstRes = await handler.handleJsonRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'task', arguments: { action: 'dispatch', targetId: 'host:local', cwd: '/tmp', optionMode: 'select', todoId: 'todo-mcp-1' } },
  }) as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> } };
  assert.equal(firstRes.result?.isError, undefined);
  assert.equal(firstRes.result?.structuredContent?.outcome, 'unknown');
  assert.equal(typeof firstRes.result?.structuredContent?.clientRequestId, 'string');
  const secondRes = await handler.handleJsonRpc({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'task', arguments: { action: 'dispatch', targetId: 'host:local', cwd: '/tmp', optionMode: 'select', todoId: 'todo-mcp-1' } },
  }) as { result?: { structuredContent?: Record<string, unknown> } };
  assert.equal(secondRes.result?.structuredContent?.clientRequestId, firstRes.result?.structuredContent?.clientRequestId);
  assert.equal(seenIds[0], seenIds[1]);
});

test('resolveCatalogModelMatch normalizes gemini/helium aliases to gemini-helium and preserves unknown rejection', () => {
  const models = [
    { id: 'group/daily-choice', name: 'Daily Choice (Routing Group)' },
    { id: 'gemini-helium', name: 'Gemini Helium' },
    { id: 'deepseek-v4', name: 'DeepSeek V4' },
  ];
  assert.equal(resolveCatalogModelMatch(models, 'gemini-helium')?.id, 'gemini-helium');
  assert.equal(resolveCatalogModelMatch(models, 'gemini')?.id, 'gemini-helium');
  assert.equal(resolveCatalogModelMatch(models, 'helium')?.id, 'gemini-helium');
  assert.equal(resolveCatalogModelMatch(models, 'HELIUM')?.id, 'gemini-helium');
  assert.equal(resolveCatalogModelMatch(models, 'Gemini Helium')?.id, 'gemini-helium');
  assert.equal(resolveCatalogModelMatch(models, 'missing-model'), undefined);
  // Routing-group form `group/gemini-helium` also resolves.
  const groupModels = [{ id: 'group/gemini-helium', name: 'Gemini Helium (Routing Group)' }];
  assert.equal(resolveCatalogModelMatch(groupModels, 'gemini')?.id, 'group/gemini-helium');
  assert.equal(resolveCatalogModelMatch(groupModels, 'helium')?.id, 'group/gemini-helium');
});
