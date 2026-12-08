/**
 * P0.5 §5.4 regression: `ask_user_question` is a first-class citizen.
 *
 * 1. HARD BACKSTOP — a `kind: "question"` request is decided by a PERSON only. The pure function refuses an
 *    explicit coach, and the `execution_process_answer` RPC/MCP entry refuses every non-person channel
 *    (HTTP 403 `forbidden`), while the workbench page / authenticated page relay answers normally and a
 *    replay stays idempotent. A non-escalation `permission` request still lets the coach decide.
 * 2. MULTI-HOP BUBBLE-UP — a 3-level chain (root → mid → leaf) wakes every DIFFERENT bound ancestor origin
 *    session with one `steer` notice that names `sourceJobId` and the delegation chain, de-duplicates a
 *    shared origin, and terminates on a `parentJobRef` cycle instead of looping.
 * 3. TOP-DOWN AGGREGATION — `execution_get` and `execution_process_requests` on the TOP-LEVEL parent see the
 *    leaf's pending question, keep its original `requestId`, and name `sourceJobId`; the count returns to 0
 *    once a person answers.
 * 4. REVERSE CLEAR — `process_request_resolved` reaches the subscribers (owner and ancestors) exactly once,
 *    with `requestId` / `sourceJobId` / `outcome`, and an idempotent replay broadcasts nothing new.
 * 5. GATE EVIDENCE — `questionCount`, `answeredQuestionCount`, `totalQuestionWaitMs` and the redacted,
 *    bounded `questions[]` plus its Markdown section.
 * 6. /manifest stays under the 251,808-byte red line (≥10 KiB headroom under 256 KiB).
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildGatewayServiceManifest, serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { GATE_EVIDENCE_MAX_QUESTIONS, buildGateEvidencePacket, formatGateEvidenceMarkdown } from '../src/execution/gate-evidence.js';
import { QUESTION_REQUIRES_PERSON, ProcessRequestError, answerProcessRequest, createProcessRequest, type ProcessRequest } from '../src/execution/process-request.js';

const token = 'p05-question-workbench-page-token-0001';
const relaySecret = 'p05-question-workbench-relay-secret-0001';
const MANIFEST_RED_LINE_BYTES = 251_808;
const at = new Date('2026-12-08T02:00:00.000Z');

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
/** A workbench page request relayed by the host that serves the page (DSH): the only person channel. */
const relayed = (body: unknown): RequestInit => ({ ...post(body), headers: { 'Content-Type': 'application/json', 'X-Workbench-Page-Relay': relaySecret } });

/** A DSH session host that records every `/session/deliver` call, so a wakeup is observable as a fact. */
async function sessionHost(t: TestContext) {
  const received: { sessionId: string; mode: string; messageId: string; text: string; summary?: string }[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const rpc = JSON.parse(raw);
    const payload = rpc.payload.args.request;
    const text = typeof payload.text === 'string' ? payload.text : payload.content[0].text;
    received.push({ sessionId: payload.sessionId, mode: payload.mode ?? 'queue', messageId: payload.messageId, text, summary: payload.summary });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ type: 'server-response', rpcId: rpc.rpcId, result: { ok: true, value: { accepted: true } } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

async function until(predicate: () => boolean, label: string, attempts = 60): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'p05-question-'));
  const sessions = await sessionHost(t);
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    workbench: { token, reviewerId: 'local-owner', reviewerName: '本机用户', allowedOrigins: ['root-origin', 'pm-origin', 'leaf-origin'], pageRelaySecret: relaySecret },
    sessionHosts: { localDsh: { kind: 'dsh', url: sessions.url } },
  };
  let host = await serveA2AGateway(config, { report: false });
  await new Promise<void>(resolve => setImmediate(resolve));
  (host.gateway as any).advanceDelivery = async () => {};
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  const request = (path: string, init: RequestInit = {}, auth: string | null = token) => fetch(`http://127.0.0.1:${host.port}` + path, {
    ...init, headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(init.headers ?? {}) },
  });
  return {
    root, config, sessions, request,
    get gateway() { return host.gateway; },
    get port() { return host.port; },
    restart: async () => { await host.close(); host = await serveA2AGateway(config, { report: false }); (host.gateway as any).advanceDelivery = async () => {}; },
  };
}

/** A running task whose current attempt may open process requests. */
function seedJob(gateway: any, originSessionId: string, title: string) {
  const prepared = gateway.ledger.prepare({ originSessionId, title, targetSnapshot: { targetId: 'legacy:host' }, input: {} });
  gateway.ledger.markDispatching(prepared.attempt.attemptId);
  gateway.ledger.accept(prepared.attempt.attemptId, { taskId: `task-${originSessionId}`, sessionId: `dsh-${originSessionId}` }, { executionStatus: 'working' });
  return { jobId: prepared.job.jobId as string, attemptId: prepared.attempt.attemptId as string };
}

/** Stitch a real 3-level delegation chain onto the ledger (root → mid → leaf), cycle-safe by construction. */
function linkParent(gateway: any, childJobId: string, parentJobId: string, parentAttemptId: string) {
  const state = gateway.ledger.readonlyState();
  state.jobs[childJobId].parentJobRef = { sourceId: state.sourceId, jobId: parentJobId };
  state.jobs[childJobId].parentAttemptId = parentAttemptId;
}

const question = (requestId: string, jobId: string, attemptId: string, text = '深层子单要部署到哪个环境？') => ({
  requestId, jobId, attemptId, sessionId: 'dsh-leaf', kind: 'question' as const,
  questions: [{ id: '0', question: text, options: [{ label: 'local' }, { label: 'network' }] }],
});

/** root (SuperAgent) → mid (子目录 PM) → leaf (底层执行子单), each with its own bound session. */
async function delegationChain(f: Awaited<ReturnType<typeof fixture>>) {
  const gateway = f.gateway as any;
  const root = seedJob(gateway, 'root-origin', '顶层委派');
  const mid = seedJob(gateway, 'pm-origin', '子目录 PM');
  const leaf = seedJob(gateway, 'leaf-origin', '底层执行子单');
  linkParent(gateway, mid.jobId, root.jobId, root.attemptId);
  linkParent(gateway, leaf.jobId, mid.jobId, mid.attemptId);
  for (const [origin, session] of [['root-origin', 'dsh-root'], ['pm-origin', 'dsh-pm'], ['leaf-origin', 'dsh-leaf']] as const) {
    await gateway.invoke('session_bind', { originSessionId: origin, host: 'localDsh', sessionId: session });
  }
  return { root, mid, leaf };
}

test('a question is decided by a person only: the coach and every RPC channel are refused, the page relay answers once', async t => {
  const f = await fixture(t);
  const gateway = f.gateway as any;
  const { jobId, attemptId } = seedJob(gateway, 'root-origin', '提问硬兜底');
  const path = `/workbench/tasks/${jobId}/process-requests`;
  const body = question('prc-q-hard', jobId, attemptId);

  // ---- pure function: an explicit coach is refused, the page-side caller (no decidedBy) is not.
  const stored = createProcessRequest({ ...body, sessionId: 'dsh-leaf' }, at);
  const coach = { kind: 'coach' as const, agent: 'claude-code', sessionId: 'coach-session' };
  assert.throws(() => answerProcessRequest(stored, { clientRequestId: 'cli-1', outcome: 'accepted', answers: { '深层子单要部署到哪个环境？': 'local' }, decidedBy: coach }, at),
    (error: ProcessRequestError) => error.code === 'forbidden' && error.message === QUESTION_REQUIRES_PERSON,
    'a coach may never answer a question, even through the pure function');
  assert.equal(answerProcessRequest(stored, { clientRequestId: 'page-1', outcome: 'accepted', answers: { '深层子单要部署到哪个环境？': 'local' } }, at).request.status,
    'answered', 'the page-side caller that omits decidedBy still answers');

  // ---- the real page opens the request; only the page/relay may then answer it.
  assert.equal((await f.request(path, post(body))).status, 200);
  const rpcAnswer = (extra: Record<string, unknown>) => gateway.invoke('execution_process_answer',
    { originSessionId: 'root-origin', jobId, requestId: 'prc-q-hard', ...extra });

  // An RPC/MCP caller cannot claim to be a person …
  await assert.rejects(rpcAnswer({ clientRequestId: 'rpc-person', outcome: 'accepted', answers: { '深层子单要部署到哪个环境？': 'local' }, decidedBy: { kind: 'person' } }),
    /cannot claim decidedBy\.kind="person"/);
  // … and a coach (or an anonymous agent) may not answer a question at all.
  await assert.rejects(rpcAnswer({ clientRequestId: 'rpc-coach', outcome: 'accepted', answers: { '深层子单要部署到哪个环境？': 'local' }, decidedBy: coach }),
    (error: ProcessRequestError) => error.code === 'forbidden' && error.message === QUESTION_REQUIRES_PERSON);
  await assert.rejects(rpcAnswer({ clientRequestId: 'rpc-anon', outcome: 'accepted', answers: { '深层子单要部署到哪个环境？': 'local' } }),
    (error: ProcessRequestError) => error.code === 'forbidden' && error.message === QUESTION_REQUIRES_PERSON);

  // Over HTTP the same refusal is a 403 `forbidden`, level with the escalation gate.
  const overHttp = await f.request('/invoke', post({ method: 'execution_process_answer',
    params: { originSessionId: 'root-origin', jobId, requestId: 'prc-q-hard', clientRequestId: 'rpc-http', outcome: 'accepted',
      answers: { '深层子单要部署到哪个环境？': 'local' }, decidedBy: coach } }));
  assert.equal(overHttp.status, 403);
  assert.equal((await overHttp.json() as any).error, 'forbidden');
  // Nothing was recorded by any refused channel.
  assert.equal(gateway.state.processRequests.find((item: any) => item.requestId === 'prc-q-hard').answer, undefined,
    'a refused non-person answer leaves no decision on the record');

  // The page relay answers as a person, and the record says so.
  const answer = { clientRequestId: 'page-1', outcome: 'accepted', answers: { '深层子单要部署到哪个环境？': 'local' }, decidedBy: { kind: 'person' } };
  const answered = await f.request(`${path}/prc-q-hard/answers`, relayed(answer));
  assert.equal(answered.status, 200);
  const detail = await answered.json() as any;
  assert.equal(detail.processRequests[0].status, 'answered');
  assert.equal(detail.processRequests[0].answer.decidedBy.kind, 'person');
  // An idempotent replay returns the same recorded answer; a fresh decision conflicts.
  const replay = await (await f.request(`${path}/prc-q-hard/answers`, relayed(answer))).json() as any;
  assert.equal(replay.processRequests[0].answer.at, detail.processRequests[0].answer.at);
  assert.equal((await f.request(`${path}/prc-q-hard/answers`, relayed({ ...answer, clientRequestId: 'page-2' }))).status, 409);

  // ---- a non-escalation permission request still lets the coach decide.
  const permission = { requestId: 'prc-p-coach', jobId, attemptId, sessionId: 'dsh-leaf', kind: 'permission' as const,
    toolTitle: 'run_terminal_command', toolDetail: '{"command":"pnpm test"}' };
  assert.equal((await f.request(path, post(permission))).status, 200);
  const approved = await gateway.invoke('execution_process_answer', { originSessionId: 'root-origin', jobId, requestId: 'prc-p-coach',
    clientRequestId: 'coach-allow', outcome: 'approved', note: '只读自查，符合授权', decidedBy: coach }) as any;
  assert.deepEqual([approved.status, approved.answer.outcome, approved.answer.decidedBy], ['answered', 'approved', coach],
    'an ordinary tool permission still accepts the coach decision');
});

test('a leaf question bubbles up every different bound ancestor session exactly once', async t => {
  const f = await fixture(t);
  const { root, mid, leaf } = await delegationChain(f);
  const opened = await f.request(`/workbench/tasks/${leaf.jobId}/process-requests`, post(question('prc-q-hop', leaf.jobId, leaf.attemptId)));
  assert.equal(opened.status, 200);

  await until(() => f.sessions.received.length >= 3, 'three ancestor/intermediary wakeups');
  // Give a fourth (wrong) delivery a chance to appear before asserting the count.
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(f.sessions.received.length, 3, 'one steer per bound origin: the leaf origin, then mid and root');
  assert.deepEqual(f.sessions.received.map(item => item.sessionId).sort(), ['dsh-leaf', 'dsh-pm', 'dsh-root']);
  assert.ok(f.sessions.received.every(item => item.mode === 'steer'), 'every bubble-up is a real-time steer');

  const bySession = new Map(f.sessions.received.map(item => [item.sessionId, item]));
  assert.match(bySession.get('dsh-pm')!.text, /来源子单：/);
  assert.match(bySession.get('dsh-pm')!.text, new RegExp(`"sourceJobId":"${leaf.jobId}"`), 'the ancestor copy names the task that really waits');
  assert.match(bySession.get('dsh-root')!.text, new RegExp(`委派链：${root.jobId}@root-origin → ${mid.jobId}@pm-origin → ${leaf.jobId}`),
    'the whole delegation chain is stated, root first');
  assert.match(bySession.get('dsh-root')!.text, /子任务等待问题答复/);

  // The ancestor wakeup carries the ancestor's own correlation, so a receiving session can route on it.
  const pmDelivery = await (f.gateway as any).invoke('session_delivery_get', { originSessionId: 'pm-origin', messageId: `process-request:prc-q-hop:ancestor:pm-origin` }) as any;
  assert.equal(pmDelivery.mode, 'steer');
  assert.equal(pmDelivery.correlation.job_id, mid.jobId);
  assert.equal(pmDelivery.correlation.pending_approval_id, 'prc-q-hop');
  const rootDelivery = await (f.gateway as any).invoke('session_delivery_get', { originSessionId: 'root-origin', messageId: `process-request:prc-q-hop:ancestor:root-origin` }) as any;
  assert.equal(rootDelivery.correlation.job_id, root.jobId);

  // ---- cycle guard: mid → root → mid must terminate, and the already-notified origins stay deduplicated.
  const state = (f.gateway as any).ledger.readonlyState();
  state.jobs[root.jobId].parentJobRef = { sourceId: state.sourceId, jobId: mid.jobId };
  state.jobs[root.jobId].parentAttemptId = mid.attemptId;
  f.sessions.received.length = 0;
  const cycled = await f.request(`/workbench/tasks/${root.jobId}/process-requests`, post(question('prc-q-cycle', root.jobId, root.attemptId, '防环验证：继续吗？')));
  assert.equal(cycled.status, 200, 'a parentJobRef cycle must not block opening a request');
  await until(() => f.sessions.received.length >= 2, 'the cycle-safe ancestor walk');
  await new Promise(resolve => setTimeout(resolve, 120));
  const cycledSessions = f.sessions.received.map(item => item.sessionId);
  assert.deepEqual(cycledSessions.sort(), ['dsh-pm', 'dsh-root'], 'the cycle stops instead of re-notifying');
});

test('the top-level parent aggregates a deep pending question and clears it once a person answers', async t => {
  const f = await fixture(t);
  const gateway = f.gateway as any;
  const { root, leaf } = await delegationChain(f);
  const text = '核心子单：交付目录用哪一个？';
  assert.equal((await f.request(`/workbench/tasks/${leaf.jobId}/process-requests`, post(question('prc-q-agg', leaf.jobId, leaf.attemptId, text)))).status, 200);

  // `execution_process_requests` on the TOP-LEVEL parent returns the leaf request with its own ids.
  const listed = await gateway.invoke('execution_process_requests', { originSessionId: 'root-origin', jobId: root.jobId }) as any;
  const leafRow = listed.requests.find((item: any) => item.requestId === 'prc-q-agg');
  assert.ok(leafRow, 'the leaf question is visible from the top-level parent');
  assert.equal(leafRow.sourceJobId, leaf.jobId, 'the row names the task that opened it');
  assert.equal(leafRow.jobId, leaf.jobId, 'the original requestId/jobId pair is preserved for the answer route');
  assert.equal(leafRow.status, 'pending');
  assert.equal(leafRow.canAnswer, true, 'the row stays answerable, and `sourceJobId` says on whose route');

  // `execution_get` on the same parent mirrors the deep pending state.
  const view = await gateway.invoke('execution_get', { originSessionId: 'root-origin', jobId: root.jobId, includeDelegationMirror: true }) as any;
  assert.equal(view.pendingProcessRequestCount, 1);
  assert.equal(view.pendingApprovalId, 'prc-q-agg');
  assert.equal(view.pendingProcessRequest.requestId, 'prc-q-agg');
  assert.equal(view.pendingProcessRequest.kind, 'question');
  assert.equal(view.pendingProcessRequest.sourceJobId, leaf.jobId);
  assert.equal(view.delegationMirror.pending_approval_id, 'prc-q-agg', 'the L0 mirror also reflects the deep pending question');

  // A person answers on the LEAF's own route (exactly what sourceJobId points at).
  const answers = await f.request(`/workbench/tasks/${leaf.jobId}/process-requests/prc-q-agg/answers`,
    relayed({ clientRequestId: 'page-agg', outcome: 'accepted', answers: { [text]: 'network' } }));
  assert.equal(answers.status, 200);

  const after = await gateway.invoke('execution_get', { originSessionId: 'root-origin', jobId: root.jobId, includeDelegationMirror: true }) as any;
  assert.equal(after.pendingProcessRequestCount, 0, 'the top-level count returns to 0 after the human answer');
  assert.equal(after.pendingApprovalId, undefined);
  assert.equal(after.delegationMirror.pending_approval_id ?? null, null, 'the mirror drops the cleared approval');
  const listedAfter = await gateway.invoke('execution_process_requests', { originSessionId: 'root-origin', jobId: root.jobId }) as any;
  const resolvedRow = listedAfter.requests.find((item: any) => item.requestId === 'prc-q-agg');
  assert.equal(resolvedRow.status, 'answered');
  assert.equal(resolvedRow.sourceJobId, leaf.jobId);
  assert.equal(resolvedRow.answer.decidedBy.kind, 'person');
});

test('a resolved question broadcasts one process_request_resolved to owner and ancestor subscribers, and a replay broadcasts none', async t => {
  const f = await fixture(t);
  const gateway = f.gateway as any;
  const { root, mid, leaf } = await delegationChain(f);
  const watcher = { host: 'localDsh', sessionId: 'dsh-watcher' };
  for (const [originSessionId, jobId] of [['root-origin', root.jobId], ['pm-origin', mid.jobId], ['leaf-origin', leaf.jobId]] as const) {
    await gateway.invoke('notification_subscribe', { originSessionId, scope: 'job', jobId, target: watcher, role: 'observer',
      events: ['process_request'], mode: 'queue' });
  }
  assert.equal((await f.request(`/workbench/tasks/${leaf.jobId}/process-requests`, post(question('prc-q-res', leaf.jobId, leaf.attemptId)))).status, 200);
  await until(() => f.sessions.received.some(item => item.sessionId === 'dsh-watcher'), 'the process_request subscriber copy');
  await new Promise(resolve => setTimeout(resolve, 120));
  f.sessions.received.length = 0;

  const text = '深层子单要部署到哪个环境？';
  assert.equal((await f.request(`/workbench/tasks/${leaf.jobId}/process-requests/prc-q-res/answers`,
    relayed({ clientRequestId: 'page-res', outcome: 'accepted', answers: { [text]: 'local' } }))).status, 200);
  await until(() => f.sessions.received.some(item => item.sessionId === 'dsh-watcher' && item.text.includes('过程请求已决')), 'the resolution broadcast');
  await new Promise(resolve => setTimeout(resolve, 150));
  const resolutions = f.sessions.received.filter(item => item.sessionId === 'dsh-watcher' && item.text.includes('过程请求已决'));
  assert.equal(resolutions.length, 1, 'one subscription target receives exactly one resolution copy, deduplicated across levels');
  assert.match(resolutions[0]!.text, /process_request_resolved|过程请求已决/);
  assert.match(resolutions[0]!.text, /prc-q-res/, 'the resolution names the requestId');
  assert.match(resolutions[0]!.text, new RegExp(`来源子单：${leaf.jobId}`), 'and the task that opened it');
  assert.match(resolutions[0]!.text, /accepted/, 'and the outcome');
  assert.match(resolutions[0]!.text, /decidedBy=person/, 'and who decided');

  // The ancestor wakeups were acknowledged: a stale "waiting" card cannot survive in mid/root.
  for (const origin of ['pm-origin', 'root-origin']) {
    const delivered = await gateway.invoke('session_delivery_get', { originSessionId: origin, messageId: `process-request:prc-q-res:ancestor:${origin}` }) as any;
    assert.ok(delivered.processedAt, `${origin} ancestor reminder is acknowledged after the human answer`);
  }

  // An idempotent replay records nothing and broadcasts nothing.
  const before = f.sessions.received.length;
  assert.equal((await f.request(`/workbench/tasks/${leaf.jobId}/process-requests/prc-q-res/answers`,
    relayed({ clientRequestId: 'page-res', outcome: 'accepted', answers: { [text]: 'local' } }))).status, 200);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(f.sessions.received.length, before, 'a replay does not re-broadcast the resolution');
});

test('gate evidence projects questions, answered counts and human wait time, redacted and bounded', () => {
  const questionAt = (index: number) => {
    const createdAt = new Date(Date.parse('2026-12-08T00:00:00.000Z') + index * 60_000).toISOString();
    return { requestId: `prc-q-${index}`, jobId: `job-${index % 3}`, attemptId: `att-${index}`, sessionId: 'dsh-leaf',
      kind: 'question' as const, questions: [{ id: '0', question: `第 ${index} 个问题：目标环境？`.padEnd(10, ' ') }],
      status: 'pending' as const, createdAt, updatedAt: createdAt, deadlineAt: new Date(Date.parse(createdAt) + 300_000).toISOString() };
  };
  const answered = (request: ProcessRequest, waitMs: number, note = ''): ProcessRequest => ({
    ...request, status: 'answered',
    answer: { clientRequestId: `page-${request.requestId}`, outcome: 'accepted', answers: { 'q': 'a' },
      ...(note ? { note } : {}), decidedBy: { kind: 'person' as const }, at: new Date(Date.parse(request.createdAt) + waitMs).toISOString() },
  });
  // 22 questions (past the 20-row cap): 2 answered (3 min and 1 min), the rest pending. One dirty record.
  const requests: ProcessRequest[] = Array.from({ length: 22 }, (_, index) => questionAt(index));
  requests[0] = answered(requests[0]!, 180_000);
  requests[1] = answered(requests[1]!, 60_000);
  requests[2] = { ...requests[2]!, createdAt: 'not-a-date',
    answer: { clientRequestId: 'page-dirty', outcome: 'accepted', decidedBy: { kind: 'person' }, at: 'also-not-a-date' }, status: 'answered' };
  // A permission request must never be counted as a question.
  requests.push({ ...questionAt(30), requestId: 'prc-p-1', kind: 'permission', questions: undefined,
    toolTitle: 'bash', toolDetail: '{"command":"ls"}' } as ProcessRequest);

  const packet = buildGateEvidencePacket({ scope: { kind: 'job', rootJobId: 'root-job' }, jobs: [], edges: [], tickets: {},
    processRequests: requests, collectedAt: '2026-12-08T03:00:00.000Z' });

  assert.equal(packet.summary.questionCount, 22);
  assert.equal(packet.summary.answeredQuestionCount, 3, 'a dirty timestamp still counts as answered, but contributes 0 ms');
  assert.equal(packet.summary.totalQuestionWaitMs, 240_000);
  assert.equal(packet.questions.length, GATE_EVIDENCE_MAX_QUESTIONS, 'the list is capped at 20 rows');
  assert.ok(packet.questions.length < packet.summary.questionCount, 'the cap is real: the counts stay over every question');
  const first = packet.questions[0]!;
  assert.ok(first.waitMs !== undefined && first.waitMs >= 0);
  assert.equal(first.decidedByKind, 'person');
  // Redacted + clipped: never a raw multi-line value, never past 200 chars.
  for (const row of packet.questions) {
    assert.ok([...row.questionSummary].length <= 200, 'question text is clipped to 200 characters');
    assert.doesNotMatch(row.questionSummary, /[\r\n]/);
  }
  const long = buildGateEvidencePacket({ scope: { kind: 'job', rootJobId: 'root-job' }, jobs: [], edges: [], tickets: {},
    processRequests: [{ ...questionAt(0), questions: [{ id: '0', question: '很长的提问🙂'.repeat(200) }] }] });
  assert.ok([...long.questions[0]!.questionSummary].length <= 200, 'a long question is clipped, not dropped');
  assert.ok(!long.questions[0]!.questionSummary.includes('\uFFFD'), 'clipping never splits a surrogate pair');

  const markdown = formatGateEvidenceMarkdown(packet);
  assert.match(markdown, /## 提问与人工等待/);
  assert.match(markdown, /提问：22（已回答 3；累计人工等待 240s）/);
  assert.match(markdown, /还有 2 条提问未列出/);
  assert.ok(Buffer.byteLength(markdown) <= 24 * 1024);
  // No questions → no empty section (single-level tasks keep their old report shape).
  const plain = buildGateEvidencePacket({ scope: { kind: 'job', rootJobId: 'root-job' }, jobs: [], edges: [], tickets: {},
    processRequests: [requests.at(-1)!] });
  assert.equal(plain.summary.questionCount, 0);
  assert.deepEqual(plain.questions, []);
  assert.doesNotMatch(formatGateEvidenceMarkdown(plain), /## 提问与人工等待/);
});

test('/manifest keeps the 251,808-byte red line', () => {
  const bytes = Buffer.byteLength(JSON.stringify(buildGatewayServiceManifest(36814)), 'utf8');
  assert.ok(bytes <= MANIFEST_RED_LINE_BYTES, `manifest is ${bytes} bytes, over the ${MANIFEST_RED_LINE_BYTES}-byte red line (>= 10 KiB headroom under 256 KiB)`);
  assert.ok(bytes > 200 * 1024, `manifest is ${bytes} bytes, which looks like an empty manifest rather than a real one`);
});
