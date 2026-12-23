import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { bindA2AExecution, unbindA2AExecution } from '@1agents/acp-service/a2a';
import { registerNativeApprovals } from '../dist/native-approvals.js';
import { createWorkbenchProcessClient } from '../dist/process-requests.js';

const execution = { jobId: 'job-native', attemptId: 'attempt-native' };

/** The request id `registerNativeApprovals` derives from a call id, matching its hashing exactly. */
function requestIdFor(callId, toolName = 'bash', reason = 'pip install jsonschema') {
  return `prc-${createHash('sha256').update(JSON.stringify([execution.jobId, execution.attemptId, 'permission', [callId, toolName, reason]])).digest('hex').slice(0, 32)}`;
}

/** A child agent with a steer spy, an empty inbox and an empty session event log. */
function steerableAgent(overrides = {}) {
  const steered = [];
  const agent = {
    id: 'dsh-native',
    session: { header: { agentPreset: 'standard' }, snapshotEvents: () => [] },
    inbox: {},
    steer(message) { steered.push(message); },
    ...overrides,
  };
  return { agent, steered };
}

/** The registered listeners, plus a process-request client whose answer each test sets. */
function harness(answer = async () => ({ status: 'answered', answer: { outcome: 'approved' } }), options = {}) {
  const calls = { open: [], wait: [], report: [] };
  const listeners = new Map();
  const disposers = [];
  let registered;
  const ctx = { on(name, listener, options) {
    registered = { name, listener, options };
    const list = listeners.get(name) ?? [];
    list.push(listener);
    listeners.set(name, list);
    return () => { const index = list.indexOf(listener); if (index >= 0) list.splice(index, 1); };
  } };
  const client = {
    async open(input) { calls.open.push(input); if (harness.failOpen) throw new Error('gateway unreachable'); return { requestId: input.requestId, deadlineAt: '2099-01-01T00:00:00.000Z', status: 'pending' }; },
    async wait(input) { calls.wait.push(input); return answer(input); },
    async report(input) { calls.report.push(input); },
  };
  disposers.push(registerNativeApprovals(ctx, client, options));
  const ask = (req, next = async () => 'unavailable') => registered.listener({ toolName: 'bash', reason: 'pip install jsonschema', signal: new AbortController().signal,
    ...req, agent: { id: 'dsh-native', ...req.agent, session: { header: { agentPreset: 'standard' }, ...req.agent?.session } } }, next);
  const preExecute = (exec, next = async () => ({ kind: 'allow' })) => {
    const listener = (listeners.get('tools/pre-execute') ?? [])[0];
    assert.equal(typeof listener, 'function', 'tools/pre-execute observer is registered');
    return listener(exec, next);
  };
  return { registered, listeners, calls, ask, preExecute, dispose: () => disposers.forEach(fn => fn()) };
}

test('the listener runs ahead of the host UI on approval/request', () => {
  const { registered } = harness();
  assert.equal(registered.name, 'approval/request');
  assert.deepEqual(registered.options, { prepend: true });
});

test('with real Cordis, the listener answers before a host UI answerer that registered first', async t => {
  const { Context } = await import('@deepseek-ai/cordis');
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  let uiAsked = 0;
  ctx.on('approval/request', async () => { uiAsked++; return 'rejected'; });
  registerNativeApprovals(ctx, { open: async input => ({ requestId: input.requestId, deadlineAt: '2099-01-01T00:00:00.000Z', status: 'pending' }),
    wait: async () => ({ status: 'answered', answer: { outcome: 'approved' } }), report: async () => {} });
  const req = { agent: { id: 'dsh-native', session: { header: { agentPreset: 'standard' } } }, toolName: 'bash', callId: 'real-1', reason: 'x', signal: new AbortController().signal };
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  assert.equal(await ctx.waterfall('approval/request', req, async () => 'unavailable'), 'allowed-once');
  assert.equal(uiAsked, 0);
  unbindA2AExecution('dsh-native');
  assert.equal(await ctx.waterfall('approval/request', { ...req, callId: 'real-2' }, async () => 'unavailable'), 'rejected', 'outside A2A the UI answers');
  assert.equal(uiAsked, 1);
});

test('outside an A2A task, and for ACP presets, the host UI answers alone', async t => {
  const { calls, ask } = harness();
  let delegated = 0;
  assert.equal(await ask({ callId: 'c1' }, async () => { delegated++; return 'rejected'; }), 'rejected');
  bindA2AExecution('dsh-acp', execution);
  t.after(() => unbindA2AExecution('dsh-acp'));
  // The ACP adapter already opened a workbench request; its host-UI answer must not open a second one.
  assert.equal(await ask({ callId: 'c2', agent: { id: 'dsh-acp', session: { header: { agentPreset: 'oneagents-acp-grok-build' } } } },
    async () => { delegated++; return 'allowed-once'; }), 'allowed-once');
  assert.equal(delegated, 2);
  assert.equal(calls.open.length, 0);
});

test('in an A2A task the workbench answers: approve, reject, expiry and a closed request', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const answers = [
    [{ status: 'answered', answer: { outcome: 'approved' } }, 'allowed-once'],
    [{ status: 'answered', answer: { outcome: 'rejected' } }, 'rejected'],
    [{ status: 'expired' }, 'cancelled'],
    [{ status: 'answered', answer: { outcome: 'cancelled' } }, 'cancelled'],
  ];
  for (const [view, expected] of answers) {
    const { calls, ask } = harness(async () => view);
    let delegated = false;
    assert.equal(await ask({ callId: 'call-1' }, async () => { delegated = true; return 'allowed-once'; }), expected);
    assert.equal(delegated, false, 'the host UI is not asked while the workbench owns the request');
    assert.deepEqual({ ...calls.open[0], requestId: undefined }, { requestId: undefined, jobId: 'job-native', attemptId: 'attempt-native', sessionId: 'dsh-native',
      kind: 'permission', toolTitle: 'bash', toolDetail: 'pip install jsonschema' });
  }
});

test('an unreachable workbench falls back to the host UI', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => { unbindA2AExecution('dsh-native'); harness.failOpen = false; });
  harness.failOpen = true;
  const { calls, ask } = harness();
  assert.equal(await ask({ callId: 'call-1' }, async () => 'rejected'), 'rejected');
  assert.equal(calls.open.length, 1); assert.equal(calls.wait.length, 0);
});

test('an aborted request is cancelled and the workbench is told', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const abort = new AbortController();
  const { calls, ask } = harness(input => new Promise((_, reject) => input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true })));
  const pending = ask({ callId: 'call-1', signal: abort.signal });
  await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  assert.equal(await pending, 'cancelled');
  assert.equal(calls.report.length, 1);
  assert.equal(calls.report[0].outcome, 'cancelled');
  assert.match(calls.report[0].clientRequestId, /^dsh-cancel:prc-/);
});

test('each call is its own request; identical commands without a call id never share an answer', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const { calls, ask } = harness();
  await ask({ callId: 'same' }); await ask({ callId: 'same' });
  await ask({}); await ask({});
  const ids = calls.open.map(input => input.requestId);
  assert.equal(ids[0], ids[1], 'the same tool call keeps one record');
  assert.notEqual(ids[2], ids[3]);
  assert.equal(new Set(ids).size, 3);
});

test('a rejection with a reason steers a 1agents-acp notice into the child, then returns rejected', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const { agent, steered } = steerableAgent();
  const { ask } = harness(async () => ({ status: 'answered', answer: { outcome: 'rejected', note: '不要删除构建目录，改用打包脚本' } }));
  assert.equal(await ask({ callId: 'reject-note', agent }), 'rejected');
  assert.equal(steered.length, 1, 'the rejection reason is delivered exactly once');
  const message = steered[0];
  assert.equal(message.role, 'user');
  assert.equal(message.id, `approval-reject:${requestIdFor('reject-note')}`);
  assert.equal(message.source.kind, '1agents-acp');
  assert.equal(message.source.form, 'notice');
  assert.equal(message.source.rpcId, message.id);
  const text = message.content.map(block => block.text).join('\n');
  assert.match(text, /bash/, 'names the rejected tool');
  assert.match(text, /不要删除构建目录，改用打包脚本/, 'includes the approval reason');
  assert.match(text, /不要.*重复|调整方案/, 'instructs the agent to adjust');
  assert.match(message.source.summary, /bash/, 'carries a bounded context summary');
});

test('steering is idempotent: an already queued or recorded notice is never steered twice', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const { ask } = harness(async () => ({ status: 'answered', answer: { outcome: 'rejected', note: '调整方案后继续' } }));
  const id = `approval-reject:${requestIdFor('dedupe')}`;
  const queued = { id, role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: '1agents-acp', form: 'notice', rpcId: id } };

  {
    const { agent, steered } = steerableAgent({ inbox: { nextStep: [queued] } });
    assert.equal(await ask({ callId: 'dedupe', agent }), 'rejected');
    assert.equal(steered.length, 0, 'deduped via inbox.nextStep');
  }
  {
    const { agent, steered } = steerableAgent({ inbox: { nextTurn: [queued] } });
    assert.equal(await ask({ callId: 'dedupe', agent }), 'rejected');
    assert.equal(steered.length, 0, 'deduped via inbox.nextTurn');
  }
  {
    const recorded = { id: 'merged-tail', role: 'user', content: [], source: { kind: '1agents-acp', form: 'notice', rpcIds: [id] } };
    const { agent, steered } = steerableAgent({ session: { header: { agentPreset: 'standard' }, snapshotEvents: () => [{ type: 'user/message', data: recorded }] } });
    assert.equal(await ask({ callId: 'dedupe', agent }), 'rejected');
    assert.equal(steered.length, 0, 'deduped via session snapshotEvents rpcIds');
  }
});

test('stopTask, an empty note, and non-rejected outcomes never steer', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const views = [
    { status: 'answered', answer: { outcome: 'rejected', note: '高危操作', stopTask: true } },
    { status: 'answered', answer: { outcome: 'rejected' } },
    { status: 'answered', answer: { outcome: 'rejected', note: '   ' } },
    { status: 'answered', answer: { outcome: 'approved' } },
    { status: 'answered', answer: { outcome: 'approved', note: 'ok' } },
    { status: 'answered', answer: { outcome: 'cancelled' } },
    { status: 'expired' },
    { status: 'cancelled' },
  ];
  for (const view of views) {
    const { agent, steered } = steerableAgent();
    const { ask } = harness(async () => view);
    await ask({ callId: 'no-steer', agent });
    assert.equal(steered.length, 0, `no steer for ${JSON.stringify(view)}`);
  }
});

test('a missing or throwing steer still returns rejected and never blocks the rejection', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const run = harness(async () => ({ status: 'answered', answer: { outcome: 'rejected', note: '理由' } }));
  const noSteer = { id: 'dsh-native', session: { header: { agentPreset: 'standard' }, snapshotEvents: () => [] }, inbox: {} };
  assert.equal(await run.ask({ callId: 'missing-steer', agent: noSteer }), 'rejected');
  const thrower = { id: 'dsh-native', session: { header: { agentPreset: 'standard' }, snapshotEvents: () => [] }, inbox: {}, steer() { throw new Error('boom'); } };
  assert.equal(await run.ask({ callId: 'throwing-steer', agent: thrower }), 'rejected');
});

test('mode A (default workbench): a bypass request still opens the gateway gate carrying escalation:true', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const { calls, ask } = harness();
  const outcome = await ask({ callId: 'bypass-default', toolName: 'danger-full-access', reason: 'sandbox bypass' });
  assert.equal(outcome, 'allowed-once');
  assert.equal(calls.open.length, 1);
  assert.equal(calls.open[0].escalation, true, 'the default workbench gate marks the request as an escalation');
  assert.equal(calls.open[0].kind, 'permission');
});

test('mode B (native): a bypass request goes straight to the host prompt; an ordinary tool still uses the gateway', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const { calls, ask } = harness(async () => ({ status: 'answered', answer: { outcome: 'approved' } }), { bypassApprovalMode: 'native' });
  let delegated = 0;
  const bypass = await ask({ callId: 'native-bypass', toolName: 'danger-full-access', reason: 'bypass sandbox' }, async () => { delegated++; return 'allowed-once'; });
  assert.equal(bypass, 'allowed-once');
  assert.equal(delegated, 1, 'the host prompt owns the bypass request');
  assert.equal(calls.open.length, 0, 'no gateway gate is opened for a native bypass');
  // A normal tool is unaffected: it still opens a gateway gate with no escalation flag.
  const normal = await ask({ callId: 'native-normal', toolName: 'bash', reason: 'ls -la' });
  assert.equal(normal, 'allowed-once');
  assert.equal(calls.open.length, 1);
  assert.equal(calls.open[0].escalation, undefined);
});

test('a failed open falls back to the host prompt and best-effort cancels the possibly persisted gate', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => { unbindA2AExecution('dsh-native'); harness.failOpen = false; });
  harness.failOpen = true;
  const { calls, ask } = harness();
  let delegated = 0;
  const outcome = await ask({ callId: 'open-fail' }, async () => { delegated++; return 'rejected'; });
  assert.equal(outcome, 'rejected');
  assert.equal(delegated, 1, 'the host prompt answers when the gateway is unreachable');
  assert.equal(calls.open.length, 1);
  assert.equal(calls.report.length, 1, 'a best-effort cancel is sent for the possibly persisted gate');
  assert.equal(calls.report[0].outcome, 'cancelled');
  assert.match(calls.report[0].clientRequestId, /^dsh-open-fallback:prc-/);
});

test('the workbench client open timeout defaults to 15_000 ms and can be overridden', async () => {
  const { createWorkbenchProcessClient } = await import('../dist/process-requests.js');
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ requestId: 'prc-x', deadlineAt: '2099-01-01T00:00:00.000Z', status: 'pending' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const captured = [];
  const original = AbortSignal.timeout;
  Object.defineProperty(AbortSignal, 'timeout', { value: (ms) => { captured.push(ms); return original(ms); }, configurable: true, writable: true });
  try {
    const base = { requestId: 'prc-x', jobId: 'j', attemptId: 'a', sessionId: 's', kind: 'permission', toolTitle: 'bash' };
    await createWorkbenchProcessClient({ url: `http://127.0.0.1:${port}` }).open(base);
    await createWorkbenchProcessClient({ url: `http://127.0.0.1:${port}`, openTimeoutMs: 250 }).open(base);
  } finally {
    Object.defineProperty(AbortSignal, 'timeout', { value: original, configurable: true, writable: true });
    await new Promise(resolve => server.close(() => resolve()));
  }
  assert.equal(captured[0], 15_000, 'the default open timeout is 15s, not the old hard-coded 5s');
  assert.equal(captured[1], 250, 'the timeout option overrides the default');
});

/** Request id derived from structured facts included in the idempotency hash. */
function requestIdForFacts(callId, toolName, reason, facts) {
  const body = [callId, toolName, reason, [facts.toolKind, facts.argv ?? null, facts.paths ?? null, facts.risk ?? null]];
  return `prc-${createHash('sha256').update(JSON.stringify([execution.jobId, execution.attemptId, 'permission', body])).digest('hex').slice(0, 32)}`;
}

test('pre-execute facts correlate by agentId+callId and pass structured fields to client.open', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const { calls, ask, preExecute, dispose } = harness();
  t.after(dispose);
  const next = async () => ({ kind: 'allow' });
  const exec = { name: 'bash', callId: 'call-fact', arguments: { command: 'cat /tmp/demo.txt' }, agent: { session: { id: 'dsh-native' } } };
  assert.deepEqual(await preExecute(exec, next), { kind: 'allow' }, 'the observer does not alter the fence decision');
  assert.equal(await ask({ callId: 'call-fact', toolName: 'bash', reason: 'run cat /tmp/demo.txt' }), 'allowed-once');
  const facts = { toolKind: 'read', argv: ['cat', '/tmp/demo.txt'], paths: ['/tmp/demo.txt'], risk: 'low' };
  assert.deepEqual({ ...calls.open[0], requestId: undefined }, {
    requestId: undefined, jobId: 'job-native', attemptId: 'attempt-native', sessionId: 'dsh-native',
    kind: 'permission', toolTitle: 'cat', toolDetail: 'run cat /tmp/demo.txt', ...facts,
  });
  assert.equal(calls.open[0].requestId, requestIdForFacts('call-fact', 'bash', 'run cat /tmp/demo.txt', facts));
});

test('without correlated pre-execute facts there is no regex inference and no structured field', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const { calls, ask, preExecute } = harness();
  await preExecute({ name: 'bash', callId: 'call-shell-meta', arguments: { command: 'cat /tmp/demo.txt; rm -rf /tmp/x' }, agent: { session: { id: 'dsh-native' } } });
  assert.equal(await ask({ callId: 'call-shell-meta', toolName: 'bash', reason: 'cat /tmp/demo.txt' }), 'allowed-once');
  assert.equal(await ask({ callId: 'call-missing', toolName: 'bash', reason: 'cat /tmp/demo.txt' }), 'allowed-once');
  for (const open of calls.open) {
    assert.equal(open.toolKind, undefined);
    assert.equal(open.argv, undefined);
    assert.equal(open.paths, undefined);
    assert.equal(open.risk, undefined);
    assert.equal(open.toolTitle, 'bash');
  }
  assert.equal(calls.open[0].requestId, requestIdFor('call-shell-meta', 'bash', 'cat /tmp/demo.txt'));
  assert.equal(calls.open[1].requestId, requestIdFor('call-missing', 'bash', 'cat /tmp/demo.txt'));
});

test('facts are consumed once, isolated by agentId+callId, and expire after the short TTL', async t => {
  bindA2AExecution('dsh-native', execution);
  bindA2AExecution('dsh-other', execution);
  t.after(() => { unbindA2AExecution('dsh-native'); unbindA2AExecution('dsh-other'); });
  const { calls, ask, preExecute, dispose } = harness(undefined, { approvalFactsTtlMs: 100 });
  t.after(dispose);
  await preExecute({ name: 'bash', callId: 'shared', arguments: { command: 'cat /tmp/a.txt' }, agent: { session: { id: 'dsh-native' } } });
  await preExecute({ name: 'bash', callId: 'shared', arguments: { command: 'cat /tmp/b.txt' }, agent: { session: { id: 'dsh-other' } } });
  assert.equal(await ask({ callId: 'shared', toolName: 'bash' }), 'allowed-once');
  assert.equal(await ask({ callId: 'shared', toolName: 'bash', agent: { id: 'dsh-other', session: { id: 'dsh-other' } } }), 'allowed-once');
  assert.equal(await ask({ callId: 'shared', toolName: 'bash' }), 'allowed-once', 'consumed facts are never reused');
  assert.equal(calls.open[0].argv.join(' '), 'cat /tmp/a.txt');
  assert.equal(calls.open[1].argv.join(' '), 'cat /tmp/b.txt');
  assert.equal(calls.open[2].argv, undefined);
  await preExecute({ name: 'bash', callId: 'expired', arguments: { command: 'cat /tmp/expired.txt' }, agent: { session: { id: 'dsh-native' } } });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(await ask({ callId: 'expired', toolName: 'bash' }), 'allowed-once');
  assert.equal(calls.open[3].argv, undefined, 'expired facts fail closed');
  await preExecute({ name: 'bash', callId: 'different', arguments: { command: 'cat /tmp/c.txt' }, agent: { session: { id: 'dsh-native' } } });
  assert.equal(await ask({ callId: 'different', toolName: 'bash' }), 'allowed-once');
  assert.equal(calls.open[4].argv.join(' '), 'cat /tmp/c.txt', 'other call ids keep their own facts');
});

test('same callId with different argv produces different idempotent request ids', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const { calls, ask, preExecute } = harness();
  await preExecute({ name: 'bash', callId: 'same-call', arguments: { command: 'cat /tmp/one.txt' }, agent: { session: { id: 'dsh-native' } } });
  await ask({ callId: 'same-call', toolName: 'bash' });
  await preExecute({ name: 'bash', callId: 'same-call', arguments: { command: 'cat /tmp/two.txt' }, agent: { session: { id: 'dsh-native' } } });
  await ask({ callId: 'same-call', toolName: 'bash' });
  assert.notEqual(calls.open[0].requestId, calls.open[1].requestId);
  assert.deepEqual(calls.open[0].argv, ['cat', '/tmp/one.txt']);
  assert.deepEqual(calls.open[1].argv, ['cat', '/tmp/two.txt']);
});

test('M1: a strict gateway rejecting structured facts still opens the native human approval card', async t => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const opened = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const input = body ? JSON.parse(body) : undefined;
      if (req.method === 'POST' && req.url.endsWith('/process-requests')) {
        opened.push(input);
        if (['toolKind', 'argv', 'paths', 'risk'].some(key => key in input)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid workbench parameters' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ requestId: input.requestId, deadlineAt: '2099-01-01T00:00:00.000Z', status: 'pending' }));
        return;
      }
      // The human answered "reject" on the workbench card.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ requestId: 'prc-1', jobId: execution.jobId, kind: 'permission', status: 'answered',
        deadlineAt: '2099-01-01T00:00:00.000Z', answer: { clientRequestId: 'wb-reject', outcome: 'rejected', note: 'not allowed' } }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const listeners = new Map();
  const ctx = { on(name, listener) {
    const list = listeners.get(name) ?? [];
    list.push(listener);
    listeners.set(name, list);
    return () => { const i = list.indexOf(listener); if (i >= 0) list.splice(i, 1); };
  } };
  const client = createWorkbenchProcessClient({ url: `http://127.0.0.1:${server.address().port}` });
  const dispose = registerNativeApprovals(ctx, client);
  t.after(dispose);
  const { agent, steered } = steerableAgent();
  const preExecute = (listeners.get('tools/pre-execute') ?? [])[0];
  const approval = (listeners.get('approval/request') ?? [])[0];
  await preExecute({ name: 'bash', callId: 'strict-call', arguments: { command: 'cat /tmp/demo.txt' }, agent: { session: { id: 'dsh-native' } } },
    async () => ({ kind: 'allow' }));
  const outcome = await approval({ toolName: 'bash', reason: 'run cat /tmp/demo.txt', callId: 'strict-call',
    signal: new AbortController().signal, agent }, async () => 'allowed-once');
  assert.equal(outcome, 'rejected', 'the human rejection reaches the native approval fence');
  assert.equal(opened.length, 2, 'the structured open is rejected 400 and the legacy open creates one card');
  assert.equal(opened[0].toolKind, 'read');
  assert.deepEqual(opened[0].argv, ['cat', '/tmp/demo.txt']);
  assert.equal(opened[0].requestId, requestIdForFacts('strict-call', 'bash', 'run cat /tmp/demo.txt',
    { toolKind: 'read', argv: ['cat', '/tmp/demo.txt'], paths: ['/tmp/demo.txt'], risk: 'low' }));
  assert.equal(opened[1].requestId, opened[0].requestId, 'the fallback keeps the original requestId');
  assert.equal(opened[1].toolKind, undefined);
  assert.equal(opened[1].argv, undefined);
  assert.equal(opened[1].paths, undefined);
  assert.equal(opened[1].risk, undefined);
  assert.equal(opened[1].toolTitle, 'cat');
  assert.equal(steered.length, 1, 'the rejection note is steered back to the child session');
});
