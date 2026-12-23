import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildGatewayServiceManifest, serveA2AGateway, SessionRotationError } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import { sessionHostSchema } from '../src/a2a/session-hosts.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

class ControlledBackend implements A2ABackend {
  readonly gates = new Map<string, { release: (text?: string) => void }>();
  private seq = 0;

  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    this.seq += 1;
    return { sessionId: input.sessionId ?? `sess-${this.seq}`, cwd: input.cwd!, agentPreset: input.agentPreset };
  }

  async run(_target: A2ATarget, prompt: string): Promise<A2ARunResult> {
    if (prompt.includes('WAIT:active-job')) {
      const outcome = await new Promise<string>(resolve => {
        this.gates.set('WAIT:active-job', { release: (text = 'done:WAIT:active-job') => resolve(text) });
      });
      return { outcome: 'completed', text: outcome };
    }
    return { outcome: 'completed', text: `done:${prompt}` };
  }

  async close() { return { processReleased: true as const, acp: false }; }
  async status() { return { attached: true, activeTurn: false }; }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  return `http://127.0.0.1:${port}`;
}

async function stop(server: Server): Promise<void> {
  if (!server.listening) return;
  const done = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections();
  await done;
}

async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, label: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function startFixture(t: TestContext, storageBackend: 'json' | 'sqlite') {
  const dir = mkdtempSync(join(tmpdir(), `a2a-session-rotate-${storageBackend}-`));
  const workDir = mkdtempSync(join(tmpdir(), `a2a-session-rotate-cwd-${storageBackend}-`));
  const capacity = testCapacity(dir);
  const backend = new ControlledBackend();
  const delivered: Array<{ originSessionId?: string; messageId?: string; sessionId?: string }> = [];

  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const a2aServer: Server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const a2aUrl = await listen(a2aServer);
  host = await createA2AServer({
    backend,
    capacity,
    publicUrl: a2aUrl,
    stateDirectory: join(dir, 'a2a-host'),
    token: 'host-tok',
    defaultAgentPreset: 'standard',
  });

  const dshServer: Server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) as { rpcId?: string; args?: { sessionId?: string; messageId?: string } } : {};
      delivered.push({ sessionId: body.args?.sessionId, messageId: body.args?.messageId });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } }));
    })().catch(() => { if (!res.headersSent) { res.writeHead(400); res.end(); } });
  });
  const dshUrl = await listen(dshServer);

  let app: Awaited<ReturnType<typeof open>> | undefined;
  t.after(async () => {
    for (const gate of backend.gates.values()) gate.release('done:cleanup');
    if (app) await app.close();
    await host.close();
    await stop(a2aServer);
    await stop(dshServer);
    rmSync(dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  const stateDirectory = join(dir, 'gw');
  const open = () => serveA2AGateway({
    stateDirectory,
    port: 0,
    pollIntervalMs: 50,
    capacityDirectory: capacity.directory,
    storageBackend,
    remotes: { local: { url: a2aUrl, token: 'host-tok' } },
    workbench: { token: 'wb-tok', reviewerId: 'local-owner', reviewerName: 'Local Owner' },
    sessionHosts: {
      'dsh-local': sessionHostSchema.parse({ kind: 'dsh', url: dshUrl, timeoutMs: 2000 }),
    },
  }, { report: false });

  app = await open();

  return {
    dir,
    workDir,
    backend,
    delivered,
    get app() { return app!; },
    async restart() {
      if (app) await app.close();
      app = await open();
      return app;
    },
  };
}

test('HTTP session_rotate requires SuperAgent token and stays absent from public manifest', async t => {
  const f = await startFixture(t, 'json');
  const manifestBefore = JSON.stringify(buildGatewayServiceManifest(36814));
  const previous = process.env.ONEAGENTS_SUPERAGENT_TOKEN;
  process.env.ONEAGENTS_SUPERAGENT_TOKEN = 'rotate-secret-tok';
  t.after(() => {
    if (previous === undefined) delete process.env.ONEAGENTS_SUPERAGENT_TOKEN;
    else process.env.ONEAGENTS_SUPERAGENT_TOKEN = previous;
  });

  const s1 = 'session-11111111-1111-4111-8111-111111111111';
  const s2 = 'session-22222222-2222-4222-8222-222222222222';
  await f.app.gateway.invoke('session_bind', { originSessionId: s1, host: 'dsh-local', sessionId: s1 });
  await f.app.gateway.invoke('session_bind', { originSessionId: s2, host: 'dsh-local', sessionId: s2 });

  const base = `http://127.0.0.1:${f.app.port}`;
  const callRotate = (token?: string) => fetch(`${base}/invoke`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { 'x-1agents-superagent-token': token } : {}),
    },
    body: JSON.stringify({
      method: 'session_rotate',
      params: {
        fromOriginSessionId: s1,
        toOriginSessionId: s2,
        host: 'dsh-local',
        clientRequestId: 'rot-empty-1',
        reason: 'empty pm rotate',
      },
    }),
  });

  assert.equal((await callRotate()).status, 403);
  assert.equal((await callRotate('wrong')).status, 403);
  const ok = await callRotate('rotate-secret-tok');
  assert.equal(ok.status, 200);
  const receipt = await ok.json() as { migrated: { jobs: string[]; todos: number }; successionDepth: number };
  assert.deepEqual(receipt.migrated.jobs, []);
  assert.equal(receipt.migrated.todos, 0);
  assert.equal(receipt.successionDepth, 1);

  // Retired shell write is rejected with 409 SESSION_ROTATED_OUT over HTTP.
  const retiredSubmit = await fetch(`${base}/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      method: 'execution_submit',
      params: { originSessionId: s1, targetId: 'host:local', input: { cwd: f.workDir, prompt: 'nope' } },
    }),
  });
  assert.equal(retiredSubmit.status, 409);
  const errBody = await retiredSubmit.json() as { error: string };
  assert.equal(errBody.error, 'SESSION_ROTATED_OUT');

  // Manifest remains byte-identical and never publishes session_rotate.
  const manifestAfter = JSON.stringify(buildGatewayServiceManifest(36814));
  assert.equal(manifestAfter, manifestBefore);
  assert.equal(Object.hasOwn(buildGatewayServiceManifest(36814).methods!, 'session_rotate'), false);
});

for (const storageBackend of ['json', 'sqlite'] as const) {
  test(`session_rotate validates errors, enforces idempotency, rotates 3-tier state, and survives restart (${storageBackend})`, async t => {
    const f = await startFixture(t, storageBackend);
    const gw = () => f.app.gateway;
    const s1 = 'session-aaaa0000-0000-4000-8000-000000000001';
    const s2 = 'session-bbbb0000-0000-4000-8000-000000000002';
    const s3 = 'session-cccc0000-0000-4000-8000-000000000003';
    const unbound = 'session-dddd0000-0000-4000-8000-000000000004';
    const nonempty = 'session-eeee0000-0000-4000-8000-000000000005';

    await gw().invoke('session_bind', { originSessionId: s1, host: 'dsh-local', sessionId: s1 });
    await gw().invoke('session_bind', { originSessionId: s2, host: 'dsh-local', sessionId: s2 });
    await gw().invoke('session_bind', { originSessionId: s3, host: 'dsh-local', sessionId: s3 });
    await gw().invoke('session_bind', { originSessionId: nonempty, host: 'dsh-local', sessionId: nonempty });

    // Validation errors before rotation.
    await assert.rejects(
      gw().invoke('session_rotate', { fromOriginSessionId: s1, toOriginSessionId: s1, host: 'dsh-local', clientRequestId: 'bad-self' }),
      (err: unknown) => err instanceof SessionRotationError && err.reasonCode === 'INVALID_PARAMS',
    );
    await assert.rejects(
      gw().invoke('session_rotate', { fromOriginSessionId: s1, toOriginSessionId: s2, host: 'unknown-host', clientRequestId: 'bad-host' }),
      (err: unknown) => err instanceof SessionRotationError && err.reasonCode === 'INVALID_PARAMS',
    );
    await assert.rejects(
      gw().invoke('session_rotate', { fromOriginSessionId: s1, toOriginSessionId: unbound, host: 'dsh-local', clientRequestId: 'bad-bind' }),
      (err: unknown) => err instanceof SessionRotationError && err.reasonCode === 'TARGET_NOT_BOUND',
    );

    // Non-empty target rejected.
    await gw().invoke('async_todo_upsert', {
      originSessionId: nonempty,
      items: [{ todoId: 'busy-todo', title: 'Busy', goal: 'Occupy target board so rotate rejects it' }],
    });
    await assert.rejects(
      gw().invoke('session_rotate', { fromOriginSessionId: s1, toOriginSessionId: nonempty, host: 'dsh-local', clientRequestId: 'bad-nonempty' }),
      (err: unknown) => err instanceof SessionRotationError && err.reasonCode === 'TARGET_NOT_EMPTY',
    );

    // Configure enabled heartbeat on S1.
    await gw().invoke('async_todo_watchdog_configure', {
      originSessionId: s1,
      heartbeat: { enabled: true, quietGraceMs: 60_000, maxNudges: 2, intervalMs: 60_000 },
    });

    // 1) Settled job (completed + accepted) bound to settled todo.
    const settledSubmit = await gw().invoke('async_todo_dispatch', {
      originSessionId: s1,
      targetId: 'host:local',
      cwd: f.workDir,
      todo: { todoId: 'todo-settled', title: 'Settled', goal: 'Complete and accept this settled baseline job' },
      prompt: 'DONE:settled',
    }) as { jobId: string; attemptId: string };
    const settledView = await waitFor(async () => {
      const view = await gw().invoke('execution_get', { originSessionId: s1, jobId: settledSubmit.jobId }) as {
        executionStatus: string; currentAttemptId: string; result?: { resultRevision: string; resultDigest: string };
      };
      return view.executionStatus === 'completed' && view.result ? view : undefined;
    }, 'settled job completion');
    await gw().invoke('async_todo_review', {
      originSessionId: s1,
      todoId: 'todo-settled',
      jobId: settledSubmit.jobId,
      reviewStatus: 'accepted',
      decidedBy: { kind: 'coach', agent: 'pm', sessionId: s1 },
    });
    const settledTodoCheck = await gw().invoke('async_todo_get', { originSessionId: s1, todoId: 'todo-settled' }) as { item: { lifecycle: string } };
    assert.equal(settledTodoCheck.item.lifecycle, 'terminal');
    await gw().invoke('execution_review', {
      originSessionId: s1,
      jobId: settledSubmit.jobId,
      attemptId: settledView.currentAttemptId,
      resultRevision: settledView.result!.resultRevision,
      resultDigest: settledView.result!.resultDigest,
      reviewStatus: 'accepted',
      decidedBy: { kind: 'coach', agent: 'pm', sessionId: s1 },
    });
    const s1InboxSettled = await gw().invoke('remote_agent_inbox', { originSessionId: s1 }) as { notices: Array<{ noticeId: string }> };
    for (const notice of s1InboxSettled.notices) {
      await gw().invoke('remote_agent_ack', { originSessionId: s1, noticeId: notice.noticeId });
    }

    // 2) Completed-but-unreviewed job (leaves unacked remote notice + no accepted review).
    const unreviewedSubmit = await gw().invoke('execution_submit', {
      originSessionId: s1,
      targetId: 'host:local',
      input: { cwd: f.workDir, prompt: 'DONE:unreviewed' },
    }) as { jobId: string };
    const unreviewedView = await waitFor(async () => {
      const view = await gw().invoke('execution_get', { originSessionId: s1, jobId: unreviewedSubmit.jobId }) as {
        executionStatus: string; currentAttemptId: string; result?: { resultRevision: string; resultDigest: string };
      };
      const inbox = await gw().invoke('remote_agent_inbox', { originSessionId: s1 }) as { notices: Array<{ jobId?: string; noticeId: string }> };
      return view.executionStatus === 'completed' && view.result && inbox.notices.some(n => n.jobId === unreviewedSubmit.jobId) ? view : undefined;
    }, 'unreviewed job completion and notice');

    // 3) Running job bound to active todo with pending ProcessRequest.
    const runningSubmit = await gw().invoke('async_todo_dispatch', {
      originSessionId: s1,
      targetId: 'host:local',
      cwd: f.workDir,
      todo: { todoId: 'todo-active', title: 'Active', goal: 'Stay running across session rotation and transfer' },
      prompt: 'WAIT:active-job',
    }) as { jobId: string; attemptId: string };
    await waitFor(() => f.backend.gates.has('WAIT:active-job'), 'running job gate');
    const openedRequest = await gw().openProcessRequest(runningSubmit.jobId, {
      jobId: runningSubmit.jobId,
      attemptId: runningSubmit.attemptId,
      sessionId: 'sess-active',
      kind: 'permission',
      toolTitle: 'read_file',
    }) as { requestId: string };

    // Rotate S1 -> S2.
    const receipt = await gw().invoke('session_rotate', {
      fromOriginSessionId: s1,
      toOriginSessionId: s2,
      host: 'dsh-local',
      clientRequestId: 'rotate-s1-s2',
      reason: 'weekly quota hit',
    }) as {
      rotationId: string;
      migrated: { jobs: string[]; todos: number; processRequests: number; executionNotices: number; remoteNotices: number; heartbeatMigrated: boolean };
      successionDepth: number;
    };
    assert.deepEqual(receipt.migrated.jobs, [runningSubmit.jobId, unreviewedSubmit.jobId].sort());
    assert.equal(receipt.migrated.todos, 1);
    assert.equal(receipt.migrated.processRequests, 1);
    assert.ok(receipt.migrated.remoteNotices >= 1);
    assert.equal(receipt.migrated.heartbeatMigrated, true);
    assert.equal(receipt.successionDepth, 1);

    // Idempotent replay returns exact receipt; conflicting payload fails with IDEMPOTENCY_CONFLICT.
    const replayed = await gw().invoke('session_rotate', {
      fromOriginSessionId: s1,
      toOriginSessionId: s2,
      host: 'dsh-local',
      clientRequestId: 'rotate-s1-s2',
      reason: 'weekly quota hit',
    });
    assert.deepEqual(replayed, receipt);
    await assert.rejects(
      gw().invoke('session_rotate', {
        fromOriginSessionId: s1,
        toOriginSessionId: s2,
        host: 'dsh-local',
        clientRequestId: 'rotate-s1-s2',
        reason: 'different reason',
      }),
      (err: unknown) => err instanceof SessionRotationError && err.reasonCode === 'IDEMPOTENCY_CONFLICT',
    );
    await assert.rejects(
      gw().invoke('session_rotate', {
        fromOriginSessionId: s1,
        toOriginSessionId: s3,
        host: 'dsh-local',
        clientRequestId: 'rotate-s1-s3-dup',
      }),
      (err: unknown) => err instanceof SessionRotationError && err.reasonCode === 'ALREADY_ROTATED',
    );

    // Heartbeat migrated to S2 and disabled on S1.
    const hb1 = await gw().invoke('async_todo_watchdog_configure', { originSessionId: s1 }) as { heartbeat: { enabled: boolean } };
    const hb2 = await gw().invoke('async_todo_watchdog_configure', { originSessionId: s2 }) as { heartbeat: { enabled: boolean } };
    assert.equal(hb1.heartbeat.enabled, false);
    assert.equal(hb2.heartbeat.enabled, true);

    // Active job carries originHistory & rotatedFromOriginSessionId.
    const activeOnS2 = await gw().invoke('execution_get', { originSessionId: s2, jobId: runningSubmit.jobId }) as {
      originSessionId: string; rotatedFromOriginSessionId?: string; originHistory?: string[];
    };
    assert.equal(activeOnS2.originSessionId, s2);
    assert.equal(activeOnS2.rotatedFromOriginSessionId, s1);
    assert.deepEqual(activeOnS2.originHistory, [s1]);

    // Recomputed contractDigest lets S2 patch metadata on migrated todo without tripping frozen-contract guard.
    await gw().invoke('async_todo_upsert', {
      originSessionId: s2,
      items: [{
        todoId: 'todo-active',
        title: 'Active',
        goal: 'Stay running across session rotation and transfer',
        order: 99,
      }],
    });

    // S2 answers pending process request, reviews unreviewed job, and acks migrated notice.
    await gw().invoke('execution_process_answer', {
      originSessionId: s2,
      jobId: runningSubmit.jobId,
      requestId: openedRequest.requestId,
      clientRequestId: 'ans-rotate-1',
      outcome: 'approved',
      decidedBy: { kind: 'coach', agent: 'pm', sessionId: s2 },
      note: 'approved after rotation',
    });
    await gw().invoke('execution_review', {
      originSessionId: s2,
      jobId: unreviewedSubmit.jobId,
      attemptId: unreviewedView.currentAttemptId,
      resultRevision: unreviewedView.result!.resultRevision,
      resultDigest: unreviewedView.result!.resultDigest,
      reviewStatus: 'accepted',
      decidedBy: { kind: 'coach', agent: 'pm', sessionId: s2 },
    });
    const s2Inbox = await gw().invoke('remote_agent_inbox', { originSessionId: s2 }) as { notices: Array<{ noticeId: string; jobId?: string }> };
    const migratedNotice = s2Inbox.notices.find(item => item.jobId === unreviewedSubmit.jobId);
    assert.ok(migratedNotice);
    await gw().invoke('remote_agent_ack', { originSessionId: s2, noticeId: migratedNotice.noticeId });

    // Complete running job and verify notice lands on S2.
    f.backend.gates.get('WAIT:active-job')!.release('done:after-rotate');
    await waitFor(async () => {
      const view = await gw().invoke('execution_get', { originSessionId: s2, jobId: runningSubmit.jobId }) as { executionStatus: string };
      return view.executionStatus === 'completed';
    }, 'running job completed on S2');
    await waitFor(async () => {
      const inbox = await gw().invoke('remote_agent_inbox', { originSessionId: s2 }) as {
        notices: Array<{ jobId?: string; title?: string; originSessionId?: string }>;
      };
      return inbox.notices.some(n => n.originSessionId === s2 && (n.jobId === runningSubmit.jobId || n.title === 'Active'));
    }, 'completion notice routed to S2');
    const s1InboxAfter = await gw().invoke('remote_agent_inbox', { originSessionId: s1 }) as {
      notices: Array<{ jobId?: string; title?: string }>;
    };
    assert.equal(s1InboxAfter.notices.some(n => n.jobId === runningSubmit.jobId || n.title === 'Active'), false);

    // Settled job/todo stay immutably on S1; S2 can read them via succession chain, but cannot mutate them.
    const settledReadByS2 = await gw().invoke('execution_get', { originSessionId: s2, jobId: settledSubmit.jobId }) as { originSessionId: string };
    assert.equal(settledReadByS2.originSessionId, s1);
    const listDefault = await gw().invoke('execution_list', { originSessionId: s2 }) as { jobs: Array<{ jobId: string }> };
    assert.equal(listDefault.jobs.some(job => job.jobId === settledSubmit.jobId), false);
    const listAll = await gw().invoke('execution_list', { originSessionId: s2, includePredecessors: true }) as { jobs: Array<{ jobId: string }> };
    assert.equal(listAll.jobs.some(job => job.jobId === settledSubmit.jobId), true);
    const eventsSettled = await gw().invoke('execution_events', { originSessionId: s2, jobId: settledSubmit.jobId }) as { events: unknown[] };
    assert.ok(eventsSettled.events.length > 0);
    const prSettled = await gw().invoke('execution_process_requests', { originSessionId: s2, jobId: settledSubmit.jobId }) as { requests: unknown[] };
    assert.deepEqual(prSettled.requests, []);
    const todoSettledGet = await gw().invoke('async_todo_get', { originSessionId: s2, todoId: 'todo-settled' }) as {
      inheritedFromOriginSessionId?: string; item: { todoId: string };
    };
    assert.equal(todoSettledGet.inheritedFromOriginSessionId, s1);
    assert.equal(todoSettledGet.item.todoId, 'todo-settled');
    const todoListAll = await gw().invoke('async_todo_list', { originSessionId: s2, includePredecessors: true }) as { items: Array<{ todoId: string }> };
    assert.equal(todoListAll.items.some(item => item.todoId === 'todo-settled'), true);

    await assert.rejects(
      gw().invoke('execution_review', {
        originSessionId: s2,
        jobId: settledSubmit.jobId,
        attemptId: settledView.currentAttemptId,
        resultRevision: settledView.result!.resultRevision,
        resultDigest: settledView.result!.resultDigest,
        reviewStatus: 'changes_requested',
        decidedBy: { kind: 'coach', agent: 'pm', sessionId: s2 },
      }),
      /Job not found in origin scope/,
    );

    // Split-brain guard blocks retired shell S1 mutating RPCs.
    await assert.rejects(
      gw().invoke('execution_submit', { originSessionId: s1, targetId: 'host:local', input: { cwd: f.workDir, prompt: 'stale' } }),
      (err: unknown) => err instanceof SessionRotationError && err.reasonCode === 'SESSION_ROTATED_OUT',
    );
    await assert.rejects(
      gw().invoke('async_todo_upsert', { originSessionId: s1, items: [{ todoId: 'stale-todo', title: 'Stale', goal: 'Must be rejected on retired shell' }] }),
      (err: unknown) => err instanceof SessionRotationError && err.reasonCode === 'SESSION_ROTATED_OUT',
    );

    // 2-hop rotation S2 -> S3: S3 cannot rotate back to S1 (cycle) and still reads S1 settled job read-only.
    await assert.rejects(
      gw().invoke('session_rotate', { fromOriginSessionId: s2, toOriginSessionId: s1, host: 'dsh-local', clientRequestId: 'cycle-s2-s1' }),
      (err: unknown) => err instanceof SessionRotationError && err.reasonCode === 'ROTATION_CYCLE',
    );
    const hop2 = await gw().invoke('session_rotate', {
      fromOriginSessionId: s2,
      toOriginSessionId: s3,
      host: 'dsh-local',
      clientRequestId: 'rotate-s2-s3',
      reason: 'second shift',
    }) as { successionDepth: number };
    assert.equal(hop2.successionDepth, 2);

    // Restart gateway and confirm persistence parity on both JSON and SQLite.
    await f.restart();
    const settledReadByS3 = await gw().invoke('execution_get', { originSessionId: s3, jobId: settledSubmit.jobId }) as { originSessionId: string };
    assert.equal(settledReadByS3.originSessionId, s1);
    const runningReadByS3 = await gw().invoke('execution_get', { originSessionId: s3, jobId: runningSubmit.jobId }) as {
      originSessionId: string; originHistory?: string[];
    };
    assert.equal(runningReadByS3.originSessionId, s3);
    assert.deepEqual(runningReadByS3.originHistory, [s1, s2]);
    await assert.rejects(
      gw().invoke('execution_submit', { originSessionId: s2, targetId: 'host:local', input: { cwd: f.workDir, prompt: 'stale-s2' } }),
      (err: unknown) => err instanceof SessionRotationError && err.reasonCode === 'SESSION_ROTATED_OUT',
    );
  });
}
