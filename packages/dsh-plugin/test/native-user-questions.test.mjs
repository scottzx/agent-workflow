/**
 * Host-independent regression coverage for routing DSH's native `ask_user_question` (the
 * `user-questions/request` waterfall) into the gateway workbench for A2A subtasks.
 *
 * It imports only pure modules plus the A2A binding helpers, so it runs without a linked DeepSeek Harness
 * install (the real `@deepseek-ai/*` host is stubbed by the loose listener contract).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { bindA2AExecution, unbindA2AExecution } from '@1agents/acp-service/a2a';
import {
  mapNativeQuestionsToProcessInput,
  mapProcessViewToNativeAnswers,
  registerNativeUserQuestions,
} from '../dist/native-user-questions.js';
import { answerProcessRequest, createProcessRequest, processQuestionSchema } from '../../service/dist/src/execution/process-request.js';

const execution = { jobId: 'job-question', attemptId: 'attempt-question' };
const requestIdFor = (callId, kind, body) =>
  `prc-${createHash('sha256').update(JSON.stringify([execution.jobId, execution.attemptId, kind, [callId, body]])).digest('hex').slice(0, 32)}`;

/** A standard-preset agent bound to the A2A execution by default. */
const agent = (header = { agentPreset: 'standard' }) => ({ id: 'dsh-native', session: { header } });

/**
 * The registered listener plus a process-request client whose answer each test controls. `state.failOpen`
 * simulates an unreachable gateway; `state.waitError` simulates a wait failure.
 */
function harness(answer) {
  const calls = { open: [], wait: [], report: [] };
  const state = { failOpen: false, waitError: null };
  let registered;
  const ctx = { on(name, listener, options) { registered = { name, listener, options }; return () => {}; } };
  const client = {
    async open(input) {
      calls.open.push(input);
      if (state.failOpen) throw new Error('gateway unreachable');
      return { requestId: input.requestId, deadlineAt: '2099-01-01T00:00:00.000Z', status: 'pending' };
    },
    async wait(input) {
      calls.wait.push(input);
      if (state.waitError) throw state.waitError;
      return answer ? answer(input) : { status: 'answered', answer: { outcome: 'accepted', answers: {} } };
    },
    async report(input) { calls.report.push(input); },
  };
  const dispose = registerNativeUserQuestions(ctx, client);
  const ask = (req, next = async () => ({ answers: [{ id: 'host', selected: ['host'] }] })) =>
    registered.listener({ questions: [], signal: new AbortController().signal, agent: agent(), ...req }, next);
  return { registered, calls, state, ask, dispose };
}

test('the listener runs ahead of the host UI on user-questions/request', () => {
  const { registered } = harness();
  assert.equal(registered.name, 'user-questions/request');
  assert.deepEqual(registered.options, { prepend: true });
});

test('non-A2A, ACP presets, approval intents, empty and oversized, and duplicate text all delegate to the host', async (t) => {
  const { calls, ask } = harness();
  let delegated = 0;
  const next = async () => { delegated++; return { answers: [] }; };

  // 1. Not bound to any A2A execution.
  await ask({ questions: [{ id: '1', question: 'Q?' }] }, next);
  assert.equal(calls.open.length, 0, 'outside A2A the host UI answers');

  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));

  // 2. ACP preset: the adapter already opened its own workbench request.
  await ask({ questions: [{ id: '1', question: 'Q?' }], agent: agent({ agentPreset: 'oneagents-acp-grok-build' }) }, next);
  // 3. Approval intent: native-approvals.ts owns the permission/escalation gate.
  await ask({ questions: [{ id: '1', question: 'Approve?', detail: 'scope', intent: { kind: 'approval', approve: 'Yes', reject: 'No' } }] }, next);
  // 4. Empty questions.
  await ask({ questions: [] }, next);
  // 5. Above the gateway's 20-question cap.
  await ask({ questions: Array.from({ length: 21 }, (_, i) => ({ id: String(i), question: `Q${i}?` })) }, next);
  // 6. Duplicate normalized question text (answers dictionary key collision).
  await ask({ questions: [{ id: '1', question: 'Same?' }, { id: '2', question: 'Same?' }] }, next);

  assert.equal(calls.open.length, 0, 'no gateway request is opened for any delegated case');
  assert.equal(calls.wait.length, 0);
  assert.equal(delegated, 6, 'every blocked case is delegated to the host UI');
});

test('a single-select label maps back to selected; free text and multi-select mixtures map to custom', async (t) => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));

  {
    const { ask, calls } = harness(async () => ({ status: 'answered', answer: { outcome: 'accepted', answers: { 'Which color?': 'Red' } } }));
    const result = await ask({ questions: [{ id: 'c', question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue' }] }] });
    assert.deepEqual(result, { answers: [{ id: 'c', selected: ['Red'] }] });
    assert.equal(calls.open[0].kind, 'question');
    assert.deepEqual(calls.open[0].questions, [{ id: 'c', question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue' }] }]);
  }
  {
    const { ask } = harness(async () => ({ status: 'answered', answer: { outcome: 'accepted', answers: { 'Which color?': 'Purple' } } }));
    const result = await ask({ questions: [{ id: 'c', question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue' }] }] });
    assert.deepEqual(result, { answers: [{ id: 'c', selected: [], custom: 'Purple' }] }, 'free text is custom');
  }
  {
    const { ask } = harness(async () => ({ status: 'answered', answer: { outcome: 'accepted', answers: { 'Pick many': ['Red', 'Green', 'other note'] } } }));
    const result = await ask({ questions: [{ id: 'm', question: 'Pick many', multiSelect: true, options: [{ label: 'Red' }, { label: 'Green' }, { label: 'Blue' }] }] });
    assert.deepEqual(result, { answers: [{ id: 'm', selected: ['Red', 'Green'], custom: 'other note' }] }, 'selected labels plus merged custom text');
  }
});

test('S1: a normalized (trimmed/control-stripped) option label maps back to the original option as selected', async (t) => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const options = [{ label: '  Red \u0007 ' }, { label: 'Blue' }];
  // The gateway stores/echoes the normalized label (`Red`), but DSH's own option still carries the original label.
  const { ask, calls } = harness(async () => ({ status: 'answered', answer: { outcome: 'accepted', answers: { Pick: 'Red' } } }));
  const result = await ask({ questions: [{ id: 'norm', question: 'Pick', options }] });
  assert.deepEqual(result, { answers: [{ id: 'norm', selected: ['  Red \u0007 '] }] }, 'the normalized echo resolves to the original option label, not custom');
  assert.deepEqual(calls.open[0].questions[0].options, [{ label: 'Red' }, { label: 'Blue' }], 'the gateway only ever sees the normalized label');
});

test('a plan-review intent opens a plan request; approve selects the approve label, reject selects the reject option with the note', async (t) => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const planQuestion = {
    id: 'plan', question: 'Approve this plan?', detail: '# Plan\n\u0000Do the thing',
    options: [{ label: 'Approve' }, { label: 'Reject' }],
    intent: { kind: 'plan-review', approve: 'Approve' },
  };

  {
    const { ask, calls } = harness(async () => ({ status: 'answered', answer: { outcome: 'approved' } }));
    const result = await ask({ questions: [planQuestion] });
    assert.deepEqual(result, { answers: [{ id: 'plan', selected: ['Approve'] }] });
    assert.equal(calls.open[0].kind, 'plan');
    assert.match(calls.open[0].planContent, /# Plan/);
    assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(calls.open[0].planContent), false, 'control characters are stripped from plan text');
    assert.equal(calls.open[0].questions, undefined, 'a plan request carries no questions');
  }
  {
    const { ask } = harness(async () => ({ status: 'answered', answer: { outcome: 'rejected', note: '请先补充测试' } }));
    const result = await ask({ questions: [planQuestion] });
    assert.deepEqual(result, { answers: [{ id: 'plan', selected: ['Reject'], custom: '请先补充测试' }] });
  }
});

test('M1: a plan-review cancellation reports outcome "abandoned" (never "cancelled"), which the real server accepts as cancelled', async (t) => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const planQuestion = {
    id: 'plan', question: 'Approve this plan?', detail: '# Plan\nDo the thing',
    options: [{ label: 'Approve' }, { label: 'Reject' }],
    intent: { kind: 'plan-review', approve: 'Approve' },
  };
  const planContent = '# Plan\nDo the thing';
  const planRequest = requestId => createProcessRequest({
    requestId, jobId: execution.jobId, attemptId: execution.attemptId, sessionId: 'dsh-native', kind: 'plan', planContent,
  });

  // 1. client.open fails: the fallback cancel must be `abandoned`, and the real server records it as cancelled.
  {
    const { ask, calls, state } = harness();
    state.failOpen = true;
    let delegated = 0;
    await ask({ questions: [planQuestion], wait: { callId: 'plan-open-fallback' } }, async () => { delegated++; return { answers: [{ id: 'plan', selected: [] }] }; });
    assert.equal(delegated, 1, 'an open failure still delegates to the host UI');
    assert.equal(calls.report.length, 1);
    assert.equal(calls.report[0].outcome, 'abandoned', 'a plan open-fallback cancellation reports abandoned, not cancelled');
    assert.match(calls.report[0].clientRequestId, /^dsh-open-fallback:prc-/);
    const accepted = answerProcessRequest(planRequest(calls.open[0].requestId), { clientRequestId: calls.report[0].clientRequestId, outcome: calls.report[0].outcome });
    assert.equal(accepted.request.status, 'cancelled', 'the real answerProcessRequest accepts abandoned as a cancelled plan');
    // The exact bug this guards: `cancelled` is rejected (HTTP 400) for a plan, so the best-effort .catch would swallow
    // it and leave the workbench card as an orphan pending request.
    assert.throws(() => answerProcessRequest(planRequest(calls.open[0].requestId), { clientRequestId: 'bad', outcome: 'cancelled' }), /abandoned/, 'a plan rejects cancelled');
  }

  // 2. client.wait aborts: the cancel report must also be `abandoned`, accepted as cancelled by the real server.
  {
    const abort = new AbortController();
    const { ask, calls } = harness(input => new Promise((_, reject) => input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true })));
    const pending = ask({ questions: [planQuestion], signal: abort.signal, wait: { callId: 'plan-wait-abort' } });
    await new Promise(resolve => setImmediate(resolve));
    abort.abort();
    await assert.rejects(pending);
    assert.equal(calls.report.length, 1);
    assert.equal(calls.report[0].outcome, 'abandoned', 'a plan wait-abort cancellation reports abandoned, not cancelled');
    assert.match(calls.report[0].clientRequestId, /^dsh-cancel:prc-/);
    const accepted = answerProcessRequest(planRequest(calls.open[0].requestId), { clientRequestId: calls.report[0].clientRequestId, outcome: calls.report[0].outcome });
    assert.equal(accepted.request.status, 'cancelled', 'no orphan pending plan card is left behind');
  }
});

test('a cancelled or expired gateway request throws; an aborted wait reports a cancel then rethrows', async (t) => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const question = { id: 'q', question: 'Proceed?' };

  for (const view of [{ status: 'cancelled' }, { status: 'expired' }, { status: 'answered', answer: { outcome: 'cancelled' } }, { status: 'answered', answer: { outcome: 'abandoned' } }]) {
    const { ask } = harness(async () => view);
    await assert.rejects(() => ask({ questions: [question] }), /cancelled or expired/, `throws for ${JSON.stringify(view)}`);
  }

  const abort = new AbortController();
  const { ask, calls } = harness(input => new Promise((_, reject) => input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true })));
  const pending = ask({ questions: [question], signal: abort.signal });
  await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  await assert.rejects(pending);
  assert.equal(calls.report.length, 1);
  assert.equal(calls.report[0].outcome, 'cancelled');
  assert.match(calls.report[0].clientRequestId, /^dsh-cancel:prc-/);
});

test('an unreachable gateway falls back to the host UI and best-effort cancels the possibly persisted gate', async (t) => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const { ask, calls, state } = harness();
  state.failOpen = true;
  let delegated = 0;
  const result = await ask({ questions: [{ id: 'q', question: 'Proceed?' }] }, async () => { delegated++; return { answers: [{ id: 'q', selected: [] }] }; });
  assert.deepEqual(result, { answers: [{ id: 'q', selected: [] }] });
  assert.equal(delegated, 1, 'the host UI answers when the gateway is unreachable');
  assert.equal(calls.open.length, 1);
  assert.equal(calls.wait.length, 0);
  assert.equal(calls.report.length, 1);
  assert.equal(calls.report[0].outcome, 'cancelled');
  assert.match(calls.report[0].clientRequestId, /^dsh-open-fallback:prc-/);
});

test('S3: a signal aborted before open throws without opening or cancelling any gateway request', async (t) => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const controller = new AbortController();
  controller.abort(new Error('pre-aborted'));
  const { ask, calls } = harness();
  await assert.rejects(() => ask({ questions: [{ id: 'q', question: 'Proceed?' }], signal: controller.signal }), /pre-aborted/);
  assert.equal(calls.open.length, 0, 'a pre-aborted signal never opens a gateway request');
  assert.equal(calls.wait.length, 0);
  assert.equal(calls.report.length, 0, 'nothing was opened, so nothing is cancelled');
});

test('different or absent call ids never share an answer; the same call id keeps one record', async (t) => {
  bindA2AExecution('dsh-native', execution);
  t.after(() => unbindA2AExecution('dsh-native'));
  const question = { id: '1', question: 'Proceed?' };
  const { ask, calls } = harness(async () => ({ status: 'answered', answer: { outcome: 'accepted', answers: { 'Proceed?': 'Yes' } } }));
  await ask({ questions: [question], wait: { callId: 'a' } });
  await ask({ questions: [question], wait: { callId: 'b' } });
  await ask({ questions: [question], wait: { callId: 'same' } });
  await ask({ questions: [question], wait: { callId: 'same' } });
  await ask({ questions: [question] });
  await ask({ questions: [question] });
  const ids = calls.open.map(input => input.requestId);
  assert.equal(ids.length, 6);
  assert.notEqual(ids[0], ids[1], 'different calls are distinct requests');
  assert.equal(ids[2], ids[3], 'the same call reuses one record');
  assert.notEqual(ids[4], ids[5], 'no call id yields a fresh request each time');
  assert.equal(ids[0], requestIdFor('a', 'question', mapNativeQuestionsToProcessInput([question])), 'request id matches the dedup formula');
});

test('mapped questions satisfy processQuestionSchema: control chars cleaned, empty header/description dropped, lengths bounded', () => {
  const dirty = [
    {
      id: '  id\u0001  ',
      question: `Hello\u0000 World\u0007 ${'x'.repeat(5000)}`,
      header: '   ',
      multiSelect: true,
      options: [
        { label: '   ', description: 'dropped for empty label' },
        { label: '  A  ', description: '   ' },
        { label: 'B'.repeat(600), description: 'c'.repeat(3000) },
      ],
    },
    { id: '', question: '', detail: 'Only detail here\u000b' },
    { id: 'many', question: 'Pick one', options: Array.from({ length: 25 }, (_, i) => ({ label: `L${i}` })) },
  ];
  const mapped = mapNativeQuestionsToProcessInput(dirty);
  for (const question of mapped) processQuestionSchema.parse(question); // throws if any constraint is violated

  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(JSON.stringify(mapped)), false, 'no disallowed control characters survive');
  assert.equal(mapped[0].id, 'id');
  assert.equal(mapped[0].header, undefined, 'a whitespace header is dropped');
  assert.equal(mapped[0].question.length <= 4000, true, 'question is bounded to 4000');
  assert.equal(mapped[0].options.length, 2, 'the empty-label option is dropped');
  assert.deepEqual(mapped[0].options[0], { label: 'A' }, 'trimmed label with a whitespace description keeps no description');
  assert.equal(mapped[0].options[1].label.length, 500, 'label bounded to 500');
  assert.equal(mapped[0].options[1].description.length, 2000, 'description bounded to 2000');
  assert.equal(mapped[1].id, '1', 'empty id falls back to the index');
  assert.equal(mapped[1].question, 'Only detail here', 'question falls back to detail and strips control characters');
  assert.equal(mapped[2].options.length, 20, 'options capped at 20');
});
