import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createA2AServer } from '../src/a2a/server.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

class SlowPrepareBackend implements A2ABackend {
  prepareDelayMs = 0;
  runDelayMs = 0;
  sessionId = 'session-7cfddff9';
  resultText = '产出文档完成：case2-report.md';
  completedCount = 0;
  private completionWaiters: Array<() => void> = [];

  waitForCompletion(targetCount: number): Promise<void> {
    if (this.completedCount >= targetCount) return Promise.resolve();
    return new Promise(resolve => {
      this.completionWaiters.push(() => {
        if (this.completedCount >= targetCount) resolve();
      });
    });
  }

  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    if (this.prepareDelayMs > 0) await delay(this.prepareDelayMs);
    return {
      sessionId: input.sessionId ?? this.sessionId,
      cwd: input.cwd!,
      ...(input.agentPreset ? { agentPreset: input.agentPreset } : {}),
    };
  }

  async run(_target: A2ATarget, _prompt: string): Promise<A2ARunResult> {
    if (this.runDelayMs > 0) await delay(this.runDelayMs);
    this.completedCount += 1;
    for (const notify of this.completionWaiters) notify();
    return { outcome: 'completed', text: this.resultText };
  }
}

async function setup(t: TestContext, options?: {
  clientTimeoutMs?: number;
  lookupOverrideStatus?: number;
  delaySendMessageResponseMs?: number;
}) {
  const dir = await mkdtemp(join(tmpdir(), 'submission-unknown-reconcile-'));
  const backend = new SlowPrepareBackend();
  const capacity = testCapacity(dir);
  let a2a: Awaited<ReturnType<typeof createA2AServer>>;
  let lookupHits = 0;
  let delayNextSendResponseMs = options?.delaySendMessageResponseMs ?? 0;

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (pathname === '/.well-known/agent-card.json') {
      void a2a.cardHandler(req, res);
      return;
    }
    if (pathname === '/a2a/tasks/lookup') {
      lookupHits += 1;
      if (options?.lookupOverrideStatus !== undefined) {
        res.writeHead(options.lookupOverrideStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unsupported' }));
        return;
      }
      void a2a.handler(req, res);
      return;
    }
    // Simulate a network stall AFTER the server finishes accepting/creating the task:
    // the A2A handler runs to completion, but the HTTP response is delayed past clientTimeoutMs
    // so the gateway aborts with timeout while the remote task runs and completes.
    if (req.method === 'POST' && pathname === '/a2a' && delayNextSendResponseMs > 0) {
      const waitMs = delayNextSendResponseMs;
      delayNextSendResponseMs = 0;
      const origEnd = res.end.bind(res);
      res.end = ((...args: Parameters<ServerResponse['end']>) => {
        setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) origEnd(...args);
        }, waitMs);
        return res;
      }) as ServerResponse['end'];
    }
    void a2a.handler(req, res);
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

  a2a = await createA2AServer({
    backend,
    token: 'test-token',
    stateDirectory: join(dir, 'a2a'),
    publicUrl: url,
    capacity,
  });
  gateway = new RemoteAgentGateway({
    stateDirectory: join(dir, 'gateway'),
    port: 0,
    remotes: { local: { url, token: 'test-token' } },
    pollIntervalMs: 60_000,
    clientTimeoutMs: options?.clientTimeoutMs ?? 300,
    capacityDirectory: capacity.directory,
  });

  return { dir, url, backend, a2a, gateway, getLookupHits: () => lookupHits };
}

test('reconcile recovers submission_unknown task from remote, backfills sessionId/resultSummary, notifies parent, and is idempotent', async t => {
  // Delay the POST /a2a response beyond clientTimeoutMs (300ms) so the gateway times out
  // after the remote A2A server has already admitted and started the Task.
  const { dir, url, backend, gateway, getLookupHits } = await setup(t, {
    clientTimeoutMs: 300,
    delaySendMessageResponseMs: 800,
  });

  // Dispatch via execution_submit; expect timeout error so ledger records submission_unknown.
  const submitted = await gateway.invoke('execution_submit', {
    originSessionId: 'origin-parent-1',
    targetId: 'host:local',
    title: 'Case 2 远端反查回归',
    clientRequestId: 'case2-req-1',
    input: { prompt: '生成 case2 报告', cwd: dir },
  }) as {
    jobId: string;
    currentAttemptId: string;
    submissionStatus: string;
    executionStatus: string;
    error?: string;
  };
  assert.match(submitted.error ?? '', /aborted|timeout/i);
  assert.equal(submitted.submissionStatus, 'submission_unknown');
  assert.equal(submitted.executionStatus, 'unknown');

  // Wait for the remote backend to finish running the task and persist terminal state.
  await backend.waitForCompletion(1);
  // Give the SDK event bus a brief tick to persist the completed status update to FileA2AStore.
  await delay(80);

  const listed = await gateway.invoke('execution_list', {
    originSessionId: 'origin-parent-1',
  }) as { jobs: Array<{ jobId: string; currentAttemptId: string; executionStatus: string }> };
  assert.equal(listed.jobs.length, 1);
  const jobId = listed.jobs[0]!.jobId;
  const attemptId = listed.jobs[0]!.currentAttemptId;

  // Before reconcile: submission_unknown with no backendRunRef.
  const before = await gateway.invoke('execution_get', {
    originSessionId: 'origin-parent-1',
    jobId,
  }) as {
    submissionStatus: string;
    executionStatus: string;
    unresolvedAttemptIds: string[];
    attempts: Array<{ attemptId: string; submissionStatus: string; backendRunRef?: Record<string, unknown> }>;
  };
  assert.equal(before.submissionStatus, 'submission_unknown');
  assert.equal(before.executionStatus, 'unknown');
  assert.deepEqual(before.unresolvedAttemptIds, [attemptId]);
  assert.equal(before.attempts[0]?.backendRunRef, undefined);

  // Also verify direct lookup endpoint auth & jobId guard.
  const unauth = await fetch(`${url}/a2a/tasks/lookup?attemptId=${encodeURIComponent(attemptId)}`);
  assert.equal(unauth.status, 401);
  const badReq = await fetch(`${url}/a2a/tasks/lookup`, {
    headers: { Authorization: 'Bearer test-token' },
  });
  assert.equal(badReq.status, 400);
  const wrongJob = await fetch(`${url}/a2a/tasks/lookup?attemptId=${encodeURIComponent(attemptId)}&jobId=wrong-job`, {
    headers: { Authorization: 'Bearer test-token' },
  });
  assert.equal(wrongJob.status, 200);
  assert.deepEqual(await wrongJob.json(), { found: false });

  // Run reconcile(): must look up remote task, claim it, backfill sessionId/taskId/resultSummary, and emit notice.
  await gateway.reconcile();
  assert.ok(getLookupHits() >= 1);

  const after = await gateway.invoke('execution_get', {
    originSessionId: 'origin-parent-1',
    jobId,
  }) as {
    submissionStatus: string;
    executionStatus: string;
    unresolvedAttemptIds: string[];
    result?: { resultSummary?: string };
    attempts: Array<{
      attemptId: string;
      submissionStatus: string;
      executionStatus: string;
      backendRunRef?: { taskId?: string; contextId?: string; sessionId?: string; remote?: string };
      result?: { resultSummary?: string };
    }>;
  };
  assert.equal(after.submissionStatus, 'accepted');
  assert.equal(after.executionStatus, 'completed');
  assert.deepEqual(after.unresolvedAttemptIds, []);
  const recoveredAttempt = after.attempts.find(a => a.attemptId === attemptId);
  assert.ok(recoveredAttempt);
  assert.equal(recoveredAttempt.submissionStatus, 'accepted');
  assert.equal(recoveredAttempt.executionStatus, 'completed');
  assert.equal(recoveredAttempt.backendRunRef?.sessionId, 'session-7cfddff9');
  assert.ok(typeof recoveredAttempt.backendRunRef?.taskId === 'string' && recoveredAttempt.backendRunRef.taskId.length > 0);
  assert.ok(typeof recoveredAttempt.backendRunRef?.contextId === 'string' && recoveredAttempt.backendRunRef.contextId.length > 0);
  assert.match(after.result?.resultSummary ?? '', /产出文档完成/);

  // Parent session received completion notice in inbox.
  const inbox = await gateway.invoke('remote_agent_inbox', {
    originSessionId: 'origin-parent-1',
  }) as { notices: Array<{ state: string; result: string; taskId: string }> };
  assert.equal(inbox.notices.length, 1);
  assert.equal(inbox.notices[0]?.state, 'TASK_STATE_COMPLETED');
  assert.equal(inbox.notices[0]?.taskId, recoveredAttempt.backendRunRef?.taskId);
  assert.match(inbox.notices[0]?.result ?? '', /产出文档完成/);

  // Idempotency: repeated reconcile() produces no duplicate wrappers or duplicate notices.
  const hitsAfterFirst = getLookupHits();
  await gateway.reconcile();
  await gateway.reconcile();
  assert.equal(getLookupHits(), hitsAfterFirst, 'already-recovered attempt should not trigger further remote lookups');

  const inboxAfter = await gateway.invoke('remote_agent_inbox', {
    originSessionId: 'origin-parent-1',
  }) as { notices: Array<{ state: string; result: string; taskId: string }> };
  assert.equal(inboxAfter.notices.length, 1);

  const wrapperJobs = (gateway as unknown as { state: { jobs: Array<{ taskId: string }> } }).state.jobs;
  assert.equal(wrapperJobs.filter(j => j.taskId === recoveredAttempt.backendRunRef?.taskId).length, 1);
});

test('reconcile stays fail-closed when remote returns found=false', async t => {
  const { dir, gateway, getLookupHits } = await setup(t);
  const prepared = gateway.ledger.prepare({
    originSessionId: 'origin-missing-1',
    targetSnapshot: {
      targetId: 'host:local',
      configVersion: 1,
      connectionId: 'local',
      connectionVersion: 1,
      provider: 'a2a',
      remote: 'local',
      cwd: dir,
    },
    input: { prompt: 'never reached remote', cwd: dir },
  });
  gateway.ledger.markDispatching(prepared.attempt.attemptId);
  gateway.ledger.markUnknown(prepared.attempt.attemptId, 'Ambiguous dispatch outcome (remote acceptance unknown): timeout');

  await gateway.reconcile();
  assert.ok(getLookupHits() >= 1);

  const view = gateway.ledger.get('origin-missing-1', prepared.job.jobId);
  assert.equal(view.attempts[0]?.submissionStatus, 'submission_unknown');
  assert.equal(view.executionStatus, 'unknown');
  assert.deepEqual(view.unresolvedAttemptIds, [prepared.attempt.attemptId]);
});

test('reconcile stays fail-closed when legacy remote returns 404 or 405 on /tasks/lookup', async t => {
  for (const status of [404, 405]) {
    const { dir, gateway, getLookupHits } = await setup(t, { lookupOverrideStatus: status });
    const prepared = gateway.ledger.prepare({
      originSessionId: `origin-legacy-${status}`,
      targetSnapshot: {
        targetId: 'host:local',
        configVersion: 1,
        connectionId: 'local',
        connectionVersion: 1,
        provider: 'a2a',
        remote: 'local',
        cwd: dir,
      },
      input: { prompt: 'legacy host test', cwd: dir },
    });
    gateway.ledger.markDispatching(prepared.attempt.attemptId);
    gateway.ledger.markUnknown(prepared.attempt.attemptId, 'Ambiguous dispatch outcome (remote acceptance unknown): timeout');

    await gateway.reconcile();
    assert.ok(getLookupHits() >= 1);

    const view = gateway.ledger.get(`origin-legacy-${status}`, prepared.job.jobId);
    assert.equal(view.attempts[0]?.submissionStatus, 'submission_unknown');
    assert.equal(view.executionStatus, 'unknown');
    assert.deepEqual(view.unresolvedAttemptIds, [prepared.attempt.attemptId]);
  }
});
