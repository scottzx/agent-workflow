import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { bindA2AExecution, unbindA2AExecution } from '@1agents/acp-service/a2a';
import { registerNativeApprovals } from '../dist/native-approvals.js';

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

/** The registered listener, plus a process-request client whose answer each test sets. */
function harness(answer = async () => ({ status: 'answered', answer: { outcome: 'approved' } })) {
  const calls = { open: [], wait: [], report: [] };
  let registered;
  const ctx = { on(name, listener, options) { registered = { name, listener, options }; return () => {}; } };
  const client = {
    async open(input) { calls.open.push(input); if (harness.failOpen) throw new Error('gateway unreachable'); return { requestId: input.requestId, deadlineAt: '2099-01-01T00:00:00.000Z', status: 'pending' }; },
    async wait(input) { calls.wait.push(input); return answer(input); },
    async report(input) { calls.report.push(input); },
  };
  registerNativeApprovals(ctx, client);
  const ask = (req, next = async () => 'unavailable') => registered.listener({ toolName: 'bash', reason: 'pip install jsonschema', signal: new AbortController().signal,
    ...req, agent: { id: 'dsh-native', session: { header: { agentPreset: 'standard' } }, ...req.agent } }, next);
  return { registered, calls, ask };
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
