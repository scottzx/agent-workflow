import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { TaskState } from '@a2a-js/sdk';
import { createA2AServer } from '../src/a2a/server.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { JobLedger } from '../src/execution/ledger.js';
import { listWorkbenchTasks, workbenchSnapshot } from '../src/execution/workbench.js';
import { testCapacity } from './capacity-fixture.js';

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('Expected TCP address'));
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

async function stop(server: Server): Promise<void> {
  const done = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections();
  await done;
}

async function until<T>(operation: () => Promise<T>, predicate: (result: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const result = await operation();
    if (predicate(result)) return result;
    if (Date.now() > deadline) throw new Error('Test condition deadline');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

class DelayedAcpBackend implements A2ABackend {
  readonly runs: Array<{ target: A2ATarget; prompt: string; finish: (result: A2ARunResult) => void }> = [];
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    // Yield so early TASK_STATE_SUBMITTED is published before sessionId exists (mirrors oneagents-acp-*).
    await new Promise(resolve => setTimeout(resolve, 25));
    return { sessionId: input.sessionId ?? 'session-acp-child-1', cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(target: A2ATarget, prompt: string, options: { signal: AbortSignal }): Promise<A2ARunResult> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      this.runs.push({
        target,
        prompt,
        finish: result => {
          options.signal.removeEventListener('abort', abort);
          resolve(result);
        },
      });
      if (options.signal.aborted) abort();
    });
  }
}

test('JobLedger backfills backendRunRef.sessionId on observe without overwriting, and workbenchSnapshot supports fallback lookup', async () => {
  const ledger = new JobLedger(undefined, () => {});
  const prepared = ledger.prepare({
    originSessionId: 'origin-1',
    operation: 'spawn',
    clientRequestId: 'req-backfill-1',
    targetSnapshot: { targetId: 'legacy:local', provider: 'a2a', remote: 'local' },
    input: { prompt: 'do work' },
  });
  assert.equal(prepared.idempotent, false);
  const attemptId = prepared.attempt.attemptId;
  ledger.markDispatching(attemptId);
  // Early acceptance before backend created a sessionId.
  ledger.accept(attemptId, { provider: 'a2a', remote: 'local', taskId: 'task-early-1', contextId: 'ctx-1' }, { executionStatus: 'submitted', stale: false });
  assert.equal(ledger.getAttempt(attemptId).backendRunRef?.sessionId, undefined);

  // Historical fallback lookup still exposes backendSessionId before backfill.
  const beforeBackfill = listWorkbenchTasks(workbenchSnapshot({
    ledger: ledger.readonlyState(),
    runs: [],
    reviews: [],
    actorId: 'owner',
    backendSessionIdForAttempt: id => (id === attemptId ? 'session-from-wrapper' : undefined),
  }));
  assert.equal(beforeBackfill.items[0]?.backendSessionId, 'session-from-wrapper');

  // Later observation backfills sessionId even when executionStatus stays unchanged.
  const obs1 = ledger.observe(attemptId, { executionStatus: 'submitted', stale: false, backendSessionId: 'session-late-1' });
  assert.equal(obs1.persisted, true);
  assert.equal(obs1.attempt.backendRunRef?.sessionId, 'session-late-1');

  // A subsequent observation with a different sessionId must not overwrite the recorded sessionId.
  const obs2 = ledger.observe(attemptId, { executionStatus: 'submitted', stale: false, backendSessionId: 'session-other' });
  assert.equal(obs2.persisted, false);
  assert.equal(ledger.getAttempt(attemptId).backendRunRef?.sessionId, 'session-late-1');
});

test('early ACP submit backfills backendSessionId and manual retry recovery transitions failed -> completed and notifies parent', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'a2a-manual-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const capacity = testCapacity(root);
  const backend = new DelayedAcpBackend();
  let host: Awaited<ReturnType<typeof createA2AServer>> | undefined;
  let gateway: RemoteAgentGateway | undefined;
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host?.cardHandler(req, res);
    else void host?.handler(req, res);
  });
  const url = await listen(server);
  t.after(async () => {
    if (gateway) await gateway.close();
    if (host) await host.close();
    await stop(server);
  });
  host = await createA2AServer({
    backend,
    capacity,
    publicUrl: url,
    stateDirectory: join(root, 'host'),
    token: 'remote-test-token',
    defaultAgentPreset: 'oneagents-acp-codex',
  });
  gateway = new RemoteAgentGateway({
    stateDirectory: join(root, 'gateway'),
    port: 0,
    remotes: { local: { url, token: 'remote-test-token' } },
    pollIntervalMs: 50,
    capacityDirectory: capacity.directory,
    workbench: { reviewerId: 'owner' },
  });

  // Dispatch an ACP task whose initial TASK_STATE_SUBMITTED arrives before backend.prepare() returns sessionId.
  const spawned = await gateway.invoke('remote_agent_spawn', {
    remote: 'local',
    originSessionId: 'parent-session-1',
    cwd: root,
    prompt: 'build and install app',
    agentPreset: 'oneagents-acp-codex',
    title: 'iOS 安装任务',
  }) as { taskId: string; jobId?: string };

  await until(async () => backend.runs.length, count => count === 1);
  // Fail the initial A2A turn (mirrors permission timeout / empty final answer).
  backend.runs[0]!.finish({
    outcome: 'failed',
    text: '',
    failureReason: 'missing-final-answer',
    detail: 'permission request timed out',
  });

  // Wait until gateway observes TASK_STATE_FAILED and verify backendSessionId was backfilled onto workbench summary.
  const failedSummary = await until(
    async () => gateway!.workbenchList().items.find(item => item.backendTaskId === spawned.taskId),
    item => item?.executionStatus === 'failed',
  );
  assert.ok(failedSummary);
  assert.equal(failedSummary.backendSessionId, 'session-acp-child-1');

  const initialInbox = await gateway.invoke('remote_agent_inbox', { originSessionId: 'parent-session-1' }) as { notices: Array<{ state: string; taskId: string }> };
  assert.equal(initialInbox.notices.some(n => n.taskId === spawned.taskId && n.state === 'TASK_STATE_FAILED'), true);

  // Agent-initiated default resubmit() still refuses TASK_STATE_FAILED.
  await assert.rejects(
    host.resubmit({ sessionId: 'session-acp-child-1', summary: 'should fail without recovery flag' }),
    { code: 'TASK_NOT_RESUBMITTABLE' },
  );

  // Trusted host-side manual retry recovery succeeds and stamps manualRecovery.
  const recovered = await host.resubmit({
    sessionId: 'session-acp-child-1',
    summary: '人工重试已完成：已成功安装到 iPhone',
    allowFailedRecovery: true,
  });
  assert.equal(recovered.taskId, spawned.taskId);
  assert.equal(host.sessionTask('session-acp-child-1')?.state, TaskState[TaskState.TASK_STATE_COMPLETED]);

  // Trigger gateway refresh (mirrors workbench refresh / webhook push) and verify clean failed -> completed recovery.
  const detail = await gateway.refreshWorkbenchTask(failedSummary.jobId);
  assert.equal(detail.executionStatus, 'completed');
  assert.equal(detail.displayStatus, 'completed');
  assert.equal(detail.backendSessionId, 'session-acp-child-1');
  assert.equal(detail.events.some(ev => ev.type === 'attempt.observation_conflict'), false);
  const currentAttempt = detail.attempts.find(a => a.attemptId === detail.currentAttemptId);
  assert.equal(currentAttempt?.error, undefined);
  assert.equal(currentAttempt?.result?.resultSummary, '人工重试已完成：已成功安装到 iPhone');

  // Verify parent session inbox received the new TASK_STATE_COMPLETED notice!
  const recoveredInbox = await gateway.invoke('remote_agent_inbox', { originSessionId: 'parent-session-1' }) as {
    notices: Array<{ state: string; taskId: string; result: string }>;
  };
  const completedNotice = recoveredInbox.notices.find(n => n.taskId === spawned.taskId && n.state === 'TASK_STATE_COMPLETED');
  assert.ok(completedNotice, 'parent session inbox must receive TASK_STATE_COMPLETED notice after manual retry recovery');
  assert.match(completedNotice.result, /人工重试已完成：已成功安装到 iPhone/);
});
