/**
 * Regression coverage for the fail-closed approval tier guard and the `client.open` split-brain fix.
 *
 * - A sandbox-bypass / privilege-escalation permission gate can only be approved by a person; a coach (or an
 *   anonymous caller) gets HTTP 403 `forbidden`, while a rejection or a person's approval still works.
 * - `decidedBy.kind === 'person'` is never forgeable: only the workbench page or its authenticated page relay may
 *   answer as a person. A plain workbench bearer token (HTTP) or the `execution_process_answer` MCP/RPC method that
 *   claims `person` fails closed (HTTP 403 / `ProcessRequestError('forbidden')`), even for a non-bypass tool.
 * - A bypass notice never advertises an `approved` outcome to a coach and carries the human-only marker.
 * - The real Node 22 HTTP server must not mistake the (always-true after reading) `req.destroyed` for a client
 *   disconnect, while a client that actually aborts during a slow workbench queue leaves no orphan request and
 *   enqueues no coach notice.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { openTicket } from '../src/execution/ticket.js';
import { formatProcessRequestNotice, formatProcessRequestSummary, type ProcessRequestNotice } from '../src/a2a/notices.js';
import { ProcessRequestError } from '../src/execution/process-request.js';
import { createA2AApprovalMcpHandler } from '../src/a2a/approval-mcp.js';
import { runTicketCli } from '../bin/ticket.js';

const token = 'local-test-bearer-token-0001';
const relaySecret = 'local-test-page-relay-secret-abcd1234';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'approval-bypass-'));
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    workbench: { token, reviewerId: 'local-owner', reviewerName: '本机用户', allowedOrigins: ['allowed-root'], pageRelaySecret: relaySecret },
  };
  let host = await serveA2AGateway(config, { report: false });
  await new Promise<void>(resolve => setImmediate(resolve));
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  const request = (path: string, init: RequestInit = {}, credential: string | null = token) =>
    fetch(`http://127.0.0.1:${host.port}` + path, {
      ...init, headers: { ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...(init.headers ?? {}) },
    });
  return {
    root, config, request,
    get gateway() { return host.gateway; },
    get port() { return host.port; },
    restart: async () => { await host.close(); host = await serveA2AGateway(config, { report: false }); },
  };
}

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** A running task whose current attempt can open process requests. */
function seedJob(gateway: any, originSessionId = 'allowed-root') {
  const prepared = gateway.ledger.prepare({ originSessionId, title: '提权测试任务', targetSnapshot: { targetId: 'legacy:host' }, input: {} });
  gateway.ledger.markDispatching(prepared.attempt.attemptId);
  gateway.ledger.accept(prepared.attempt.attemptId, { taskId: 'task-1', sessionId: 'dsh-1' }, { executionStatus: 'working' });
  return { jobId: prepared.job.jobId as string, attemptId: prepared.attempt.attemptId as string };
}

function noticeOf(overrides: Partial<ProcessRequestNotice>): ProcessRequestNotice {
  return {
    originSessionId: 'origin-1', jobId: 'job-1', attemptId: 'attempt-1', requestId: 'prc-1',
    kind: 'permission', toolTitle: 'bash', toolDetail: '{"command":"ls"}', deadlineAt: '2099-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('a bypass notice is marked human-only and never advertises an approved outcome', () => {
  const bypass = noticeOf({ toolTitle: 'danger-full-access', toolDetail: 'sandbox bypass', escalation: true });
  const text = formatProcessRequestNotice(bypass);
  assert.match(text, /\[高危提级 · 仅限人工批准\]/, 'the human-only marker is present in the notice');
  assert.match(text, /403/, 'the coach is told an approval would be rejected with 403');
  assert.match(text, /"outcome":"rejected"/, 'the direct-invoke example only shows rejection');
  assert.doesNotMatch(text, /"outcome":"approved\|rejected"/, 'the approved|rejected template is never shown for a bypass');
  const summary = formatProcessRequestSummary(bypass);
  assert.match(summary, /^\[高危提级 · 仅限人工批准\]/, 'the collapsed summary leads with the marker');

  // An ordinary permission tool keeps the previous copy verbatim.
  const normal = noticeOf({});
  assert.doesNotMatch(formatProcessRequestNotice(normal), /高危提级/);
  assert.match(formatProcessRequestNotice(normal), /"outcome":"approved\|rejected"/);
  assert.match(formatProcessRequestSummary(normal), /^A2A过程审批 · 工具「bash」等待批准/);
});

test('over HTTP a coach or anonymous caller cannot approve a bypass, and no plain bearer may forge a person', async t => {
  const f = await fixture(t);
  const { jobId, attemptId } = seedJob(f.gateway);
  const path = `/workbench/tasks/${jobId}/process-requests`;
  const open = (requestId: string, extra: Record<string, unknown> = {}) => f
    .request(path, post({ requestId, jobId, attemptId, sessionId: 'dsh-1', kind: 'permission', toolTitle: 'bash', toolDetail: 'danger-full-access', ...extra }))
    .then(response => response.status);

  assert.equal(await open('prc-b1'), 200);
  const coach = { kind: 'coach', agent: 'claude-code', sessionId: 'coach-session' };
  let res = await f.request(`${path}/prc-b1/answers`, post({ clientRequestId: 'coach-1', outcome: 'approved', note: 'x', decidedBy: coach }));
  assert.equal(res.status, 403);
  assert.equal((await res.json() as any).error, 'forbidden');

  // No decidedBy (anonymous) also fails closed.
  res = await f.request(`${path}/prc-b1/answers`, post({ clientRequestId: 'anon-1', outcome: 'approved' }));
  assert.equal(res.status, 403);

  // A plain workbench bearer token may NOT forge decidedBy.kind === 'person' to self-approve a bypass gate.
  res = await f.request(`${path}/prc-b1/answers`, post({ clientRequestId: 'forge-1', outcome: 'approved', decidedBy: { kind: 'person' } }));
  assert.equal(res.status, 403);
  assert.equal((await res.json() as any).error, 'forbidden');
  assert.equal((f.gateway as any).state.processRequests.find((r: any) => r.requestId === 'prc-b1').answer, undefined, 'the forged person answer was not recorded');

  // Only the authenticated page relay may answer the same bypass gate as a person.
  res = await f.request(`${path}/prc-b1/answers`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Workbench-Page-Relay': relaySecret },
    body: JSON.stringify({ clientRequestId: 'relay-1', outcome: 'approved' }) });
  assert.equal(res.status, 200);
  assert.equal((await res.json() as any).processRequests.find((r: any) => r.requestId === 'prc-b1').answer.decidedBy.kind, 'person');

  // A coach may reject a text-detected bypass request with guidance.
  assert.equal(await open('prc-b2', { toolTitle: 'run_task', toolDetail: 'please 沙箱提权' }), 200);
  res = await f.request(`${path}/prc-b2/answers`, post({ clientRequestId: 'coach-2', outcome: 'rejected', note: '改用非提权方案', decidedBy: coach }));
  assert.equal(res.status, 200);

  // Forgery of a person is rejected even for an ordinary (non-bypass) tool: no plain bearer may claim person.
  assert.equal(await open('prc-n1', { toolTitle: 'read_file', toolDetail: '{"path":"a.ts"}' }), 200);
  res = await f.request(`${path}/prc-n1/answers`, post({ clientRequestId: 'forge-2', outcome: 'approved', decidedBy: { kind: 'person' } }));
  assert.equal(res.status, 403);
  assert.equal((await res.json() as any).error, 'forbidden');

  // A coach still approves an ordinary tool call.
  res = await f.request(`${path}/prc-n1/answers`, post({ clientRequestId: 'coach-3', outcome: 'approved', note: '只读查看', decidedBy: coach }));
  assert.equal(res.status, 200);
});

test('the execution_process_answer RPC cannot claim decidedBy.kind === "person"', async t => {
  const f = await fixture(t);
  const { jobId, attemptId } = seedJob(f.gateway);
  const path = `/workbench/tasks/${jobId}/process-requests`;
  // Open a real bypass gate so an accepted person claim would otherwise pass the escalation guard.
  assert.equal(await f.request(path, post({ requestId: 'prc-rpc', jobId, attemptId, sessionId: 'dsh-1', kind: 'permission',
    toolTitle: 'bash', toolDetail: 'danger-full-access' })).then(response => response.status), 200);

  await assert.rejects(
    f.gateway.invoke('execution_process_answer', { originSessionId: 'allowed-root', jobId, requestId: 'prc-rpc',
      clientRequestId: 'rpc-forge', outcome: 'approved', decidedBy: { kind: 'person' } }),
    (error: unknown) => error instanceof ProcessRequestError && error.code === 'forbidden' && /cannot claim decidedBy\.kind="person"/.test(error.message),
  );
  assert.equal((f.gateway as any).state.processRequests.find((r: any) => r.requestId === 'prc-rpc').answer, undefined, 'the forged RPC person answer was not recorded');

  // A coach using the same RPC may still reject the bypass with guidance.
  const rejected = await f.gateway.invoke('execution_process_answer', { originSessionId: 'allowed-root', jobId, requestId: 'prc-rpc',
    clientRequestId: 'rpc-coach', outcome: 'rejected', note: '改用非提权方案', decidedBy: { kind: 'coach', agent: 'claude-code', sessionId: 'coach-session' } }) as any;
  assert.equal(rejected.answer.outcome, 'rejected');
});

test('over /invoke ticket_proposal is non-forgeable: no person claim, no omitted by, no coach governance — only the workbench page/relay decides as a person', async t => {
  const f = await fixture(t);
  const { jobId, attemptId } = seedJob(f.gateway);
  const originSessionId = 'allowed-root';

  // One governance proposal (human-only, two-key) and one ordinary proposal on the same ticket.
  f.gateway.ledger.changeTicket(originSessionId, jobId, () => {
    const opened = openTicket('demo-role', 'case-1');
    opened.ticket.proposals.push(
      { id: 'G1-1', kind: 'permission_escalation', text: 'allow extra write path', evidence: 'needed for release manifest', raisedInRound: 1, state: 'open' },
      { id: 'R1-1', kind: 'check', text: 'add a regression check', raisedInRound: 1, state: 'open' },
    );
    return opened;
  });
  const proposalState = (id: string) => f.gateway.ledger.ticket(originSessionId, jobId).proposals.find(p => p.id === id)?.state;
  const invokeRaw = async (params: Record<string, unknown>) => {
    const res = await f.request('/invoke', post({ method: 'ticket_proposal', params }));
    const body = await res.json().catch(() => undefined) as { error?: string } | undefined;
    return { status: res.status, body };
  };

  // by.kind === 'person' (no via) → 403 forbidden, governance proposal stays open.
  let r = await invokeRaw({ originSessionId, jobId, proposalId: 'G1-1', state: 'accepted', by: { kind: 'person' } });
  assert.equal(r.status, 403, 'a claimed person is refused over RPC');
  assert.equal(r.body?.error, 'forbidden');
  assert.equal(proposalState('G1-1'), 'open', 'the forged person settlement is not persisted');

  // by.kind === 'person' with a claimed via: 'page' → still 403 (RPC cannot forge the page person channel).
  r = await invokeRaw({ originSessionId, jobId, proposalId: 'G1-1', state: 'accepted', by: { kind: 'person', via: 'page' } });
  assert.equal(r.status, 403);
  assert.equal(r.body?.error, 'forbidden');
  assert.equal(proposalState('G1-1'), 'open');

  // Omitted `by` → 403 (never silently defaults an ordinary/governance decision to person over RPC).
  r = await invokeRaw({ originSessionId, jobId, proposalId: 'G1-1', state: 'accepted' });
  assert.equal(r.status, 403);
  assert.equal(r.body?.error, 'forbidden');
  assert.equal(proposalState('G1-1'), 'open');

  // A coach cannot two-key a governance proposal → 403 forbidden, still open.
  r = await invokeRaw({ originSessionId, jobId, proposalId: 'G1-1', state: 'accepted', by: { kind: 'coach', agent: 'coordinator', sessionId: 'coach-1' } });
  assert.equal(r.status, 403);
  assert.equal(r.body?.error, 'forbidden');
  assert.equal(proposalState('G1-1'), 'open');

  // A coach may still settle an ordinary (non-governance) proposal → 200.
  r = await invokeRaw({ originSessionId, jobId, proposalId: 'R1-1', state: 'accepted', by: { kind: 'coach', agent: 'coordinator', sessionId: 'coach-1' } });
  assert.equal(r.status, 200);
  assert.equal(proposalState('R1-1'), 'accepted');

  // /invoke execution_process_answer claiming a person is now 403 (PR #62 CR S-3 status alignment).
  const openRequest = await f.request(`/workbench/tasks/${jobId}/process-requests`, post({ requestId: 'prc-s3', jobId, attemptId, sessionId: 'dsh-1', kind: 'permission', toolTitle: 'bash', toolDetail: '{"command":"ls"}' }));
  assert.equal(openRequest.status, 200);
  const forgedAnswer = await f.request('/invoke', post({ method: 'execution_process_answer', params: { originSessionId, jobId, requestId: 'prc-s3', clientRequestId: 's3-forge', outcome: 'approved', decidedBy: { kind: 'person' } } }));
  assert.equal(forgedAnswer.status, 403);
  assert.equal((await forgedAnswer.json() as { error: string }).error, 'forbidden');
  assert.equal((f.gateway as any).state.processRequests.find((x: any) => x.requestId === 'prc-s3').answer, undefined, 'the forged RPC person answer was not recorded');

  // A plain workbench bearer token cannot settle a governance proposal: page/relay only.
  const bearer = await f.request(`/workbench/tasks/${jobId}/ticket/proposals/G1-1`, post({ state: 'accepted', note: 'bearer' }));
  assert.equal(bearer.status, 403);
  assert.equal((await bearer.json() as { error: string }).error, 'page_action_required');
  assert.equal(proposalState('G1-1'), 'open');

  // The real page relay decides the same governance proposal as a person, recorded with via: 'relay'.
  const relayed = await f.request(`/workbench/tasks/${jobId}/ticket/proposals/G1-1`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Workbench-Page-Relay': relaySecret },
    body: JSON.stringify({ state: 'accepted', note: 'relay approves' }) });
  assert.equal(relayed.status, 200);
  const saved = f.gateway.ledger.ticket(originSessionId, jobId).proposals.find(p => p.id === 'G1-1');
  assert.equal(saved?.state, 'accepted');
  assert.deepEqual(saved?.by, { kind: 'person', via: 'relay' });
});


test('real Node 22 server: a normal POST persists, and a client that aborts during a slow queue leaves no orphan or notice', async t => {
  const received: unknown[] = [];
  const dshServer = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    received.push(raw);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ type: 'server-response', rpcId: 'x', result: { ok: true, value: { accepted: true } } }));
  });
  await new Promise<void>(resolve => dshServer.listen(0, '127.0.0.1', resolve));
  const dshAddr = dshServer.address() as AddressInfo;
  t.after(() => new Promise<void>(resolve => dshServer.close(() => resolve())));

  const f = await fixture(t);
  f.config.sessionHosts = { localDsh: { kind: 'dsh', url: `http://127.0.0.1:${dshAddr.port}` } };
  await f.restart();
  await f.gateway.invoke('session_bind', { originSessionId: 'allowed-root', host: 'localDsh', sessionId: 'dsh-origin-session' });
  const { jobId, attemptId } = seedJob(f.gateway);
  const path = `/workbench/tasks/${jobId}/process-requests`;
  const body = (requestId: string) => ({ requestId, jobId, attemptId, sessionId: 'dsh-1', kind: 'permission', toolTitle: 'bash', toolDetail: '{"command":"ls"}' });

  // (a) A normal POST after the body is fully read persists the request. Node 22 marks `req.destroyed` true
  // once the body is consumed; the handler must not treat that as a client disconnect.
  const ok = await f.request(path, post(body('prc-normal')));
  assert.equal(ok.status, 200);
  assert.ok((f.gateway as any).state.processRequests.some((r: any) => r.requestId === 'prc-normal'), 'the normal request was persisted');

  // (b) Occupy the workbench queue, then abort the client mid-flight.
  const gateway = f.gateway as any;
  const enqueued: any[] = [];
  const sessions = gateway.sessions;
  const originalEnqueue = sessions.enqueue.bind(sessions);
  sessions.enqueue = (input: any) => { enqueued.push(input); return originalEnqueue(input); };
  const originalWorkbench = gateway.workbench.bind(gateway);
  gateway.workbench = (operation: () => Promise<unknown>) => originalWorkbench(async () => {
    await new Promise(resolve => setTimeout(resolve, 300));
    return operation();
  });

  const aborter = new AbortController();
  const pending = f.request(path, { ...post(body('prc-abort')), signal: aborter.signal }).catch(() => 'aborted');
  await new Promise(resolve => setTimeout(resolve, 120));
  aborter.abort();
  await pending;
  await new Promise(resolve => setTimeout(resolve, 400));
  gateway.workbench = originalWorkbench;
  sessions.enqueue = originalEnqueue;

  assert.equal(gateway.state.processRequests.some((r: any) => r.requestId === 'prc-abort'), false, 'no orphan process request persisted');
  assert.equal(enqueued.some(item => item.messageId === 'process-request:prc-abort'), false, 'no coach notice enqueued');
});

test('over /invoke a malformed ticket_proposal is a 400 (schema parsed before authz), not a 403', async t => {
  const f = await fixture(t);
  const { jobId } = seedJob(f.gateway);
  const originSessionId = 'allowed-root';
  const invokeRaw = async (params: unknown) => {
    const res = await f.request('/invoke', post({ method: 'ticket_proposal', params }));
    return res.status;
  };

  // Every malformed shape must be a schema error (HTTP 400), never mistaken for a permission denial (403).
  assert.equal(await invokeRaw(null), 400, 'params:null fails schema validation → 400');
  assert.equal(await invokeRaw('abc'), 400, 'params:"abc" fails schema validation → 400');
  assert.equal(await invokeRaw({ originSessionId, jobId, proposalId: 'R1-1', state: 'invalid' }), 400, 'omitted by + invalid state fails schema validation → 400');

  // A schema-valid but unauthorized claim is still a forbidden decision (HTTP 403).
  assert.equal(await invokeRaw({ originSessionId, jobId, proposalId: 'R1-1', state: 'accepted', by: { kind: 'person' } }), 403);
});

test('the CLI never infers a person to settle a proposal: no coach env fails fast with zero /invoke, coach env settles ordinary and keeps the governance 403 reason', async t => {
  const f = await fixture(t);
  const { jobId } = seedJob(f.gateway);
  const originSessionId = 'allowed-root';
  f.gateway.ledger.changeTicket(originSessionId, jobId, () => {
    const opened = openTicket('demo-role', 'case-1');
    opened.ticket.proposals.push(
      { id: 'G1-1', kind: 'permission_escalation', text: 'allow extra write path', evidence: 'needed for release', raisedInRound: 1, state: 'open' },
      { id: 'R1-1', kind: 'check', text: 'add a regression check', raisedInRound: 1, state: 'open' },
    );
    return opened;
  });
  const proposalState = (id: string) => f.gateway.ledger.ticket(originSessionId, jobId).proposals.find(p => p.id === id)?.state;

  // A stand-in gateway that counts every request that reaches it: the fail-fast path must send none.
  let hits = 0;
  const counter = createServer((req, res) => { hits++; req.resume(); res.end('{}'); });
  await new Promise<void>(resolve => counter.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => counter.close(() => resolve())));
  const counterUrl = `http://127.0.0.1:${(counter.address() as AddressInfo).port}`;

  const coachEnvKeys = ['DSH_SESSION_ID', 'ONEAGENTS_SESSION_ID', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID'] as const;
  const savedEnv = new Map(coachEnvKeys.map(key => [key, process.env[key]]));
  const restoreEnv = () => { for (const key of coachEnvKeys) { const value = savedEnv.get(key); if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
  t.after(restoreEnv);
  const clearCoachEnv = () => { for (const key of coachEnvKeys) delete process.env[key]; };

  // No coach marker: the CLI fails locally with workbench guidance and never opens an HTTP request.
  clearCoachEnv();
  await assert.rejects(
    runTicketCli(['proposal', '--job', jobId, '--id', 'R1-1', 'accept', '--origin', originSessionId, '--url', counterUrl]),
    /CLI 不再以环境变量推断人（person）身份结算提议；请前往任务工作台页面（\/workbench\/ui）由人裁决提议/,
  );
  assert.equal(hits, 0, 'the fail-fast path sent no /invoke request');
  assert.equal(proposalState('R1-1'), 'open', 'nothing was settled as a person');

  // A coach session may settle an ordinary proposal over /invoke, recorded as that coach session.
  process.env.DSH_SESSION_ID = 'coach-session-1';
  await runTicketCli(['proposal', '--job', jobId, '--id', 'R1-1', 'accept', '--origin', originSessionId, '--url', `http://127.0.0.1:${f.port}`]);
  const settled = f.gateway.ledger.ticket(originSessionId, jobId).proposals.find(p => p.id === 'R1-1');
  assert.equal(settled?.state, 'accepted');
  assert.deepEqual(settled?.by, { kind: 'coach', agent: 'dsh', sessionId: 'coach-session-1' });

  // A coach still cannot two-key a governance proposal over the CLI; the 403 keeps its full Chinese reason (S2).
  await assert.rejects(
    runTicketCli(['proposal', '--job', jobId, '--id', 'G1-1', 'accept', '--origin', originSessionId, '--url', `http://127.0.0.1:${f.port}`]),
    (error: unknown) => error instanceof Error
      && /必须显式由人（person）双钥匙裁决/.test(error.message)
      && !/^ticket_proposal failed: forbidden$/.test(error.message),
  );
  assert.equal(proposalState('G1-1'), 'open');
});

test('the coordinator MCP keeps the gateway\'s readable message on a 403 forbidden instead of the bare "forbidden"', async () => {
  const message = '治理提议 G1-1（permission_escalation）必须显式由人（person）双钥匙裁决，教练或未声明身份者不可自批';
  const fakeFetch = (async (_url: unknown, init?: { body?: string }) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
    if (parsed.method === 'session_capability_get') {
      return { ok: true, status: 200, async text() { return JSON.stringify({ capabilities: { pm: true } }); } };
    }
    return {
      ok: false,
      status: 403,
      async text() { return JSON.stringify({ error: 'forbidden', message }); },
      async json() { return { error: 'forbidden', message }; },
    };
  }) as unknown as typeof globalThis.fetch;
  const mcp = createA2AApprovalMcpHandler({ gatewayUrl: 'http://127.0.0.1:1', coachAgent: 'dsh-coach', defaultOriginSessionId: 'origin-x', fetch: fakeFetch });
  const result = await mcp.invokeTool('approval', { action: 'decide_proposal', jobId: 'job-1', proposalId: 'G1-1', state: 'accepted' });
  assert.equal(result.isError, true);
  const text = result.content.map(part => part.text).join('\n').trim();
  assert.match(text, /必须显式由人（person）双钥匙裁决/, 'the readable message survives to the model');
  assert.notEqual(text, 'forbidden', 'the bare error code is not shown when a readable message exists');
});
