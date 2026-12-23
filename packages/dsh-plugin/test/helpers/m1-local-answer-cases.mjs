/** Shared M1 adapter regression cases: the local DSH answer channel must not bypass the gateway gate. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindA2AExecution, unbindA2AExecution } from '@1agents/acp-service/a2a';
import { AcpAdapter } from '../../dist/adapter.js';

export function registerM1LocalAnswerTests() {
// M1: the local DSH answer channel must not bypass the gateway's "other option needs text" gate.
async function questionAdapterFixture(t, options) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-acp-m1-'));
  const reports = [];
  const agent = { id: 'dsh-session' };
  const ctx = { userQuestions: { ask: async request => options.ask(request) } };
  const processRequests = {
    async open(input) { return { requestId: input.requestId, deadlineAt: new Date(Date.now() + 60_000).toISOString(), status: 'pending' }; },
    async wait(input) { await new Promise((_, reject) => input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true })); },
    async report(input) { reports.push(input); if (options.report) await options.report(input); },
  };
  const adapter = new AcpAdapter(ctx, { stateDirectory: directory, agents: ['native-a'] }, undefined, processRequests);
  const execution = { jobId: 'job-m1', attemptId: 'attempt-m1' };
  bindA2AExecution(agent.id, execution);
  t.after(async () => { await adapter.dispose(); unbindA2AExecution(agent.id, execution); rmSync(directory, { recursive: true, force: true }); });
  return { adapter, agent, reports };
}
const m1Questions = [{ id: '0', question: 'Pick one', options: [{ label: 'A' }, { label: 'C（其他/请说明）' }] }];
const otherLabel = 'C（其他/请说明）';

test('M1-1: selecting other without text fails closed locally and closes the gateway card', { timeout: 10_000 }, async t => {
  const f = await questionAdapterFixture(t, { ask: async () => ({ answers: [{ id: '0', selected: [otherLabel], custom: '' }] }) });
  const collected = await f.adapter.collectInteractiveQuestionAnswers(f.agent, m1Questions, new AbortController().signal);
  assert.deepEqual(collected, { outcome: 'cancelled', errorCode: 'OTHER_REQUIRES_TEXT' }, 'no accepted answer reaches the ACP agent');
  assert.equal(f.reports.some(report => report.outcome === 'accepted'), false, 'the gateway never records an accepted answer');
  assert.equal(f.reports.some(report => report.outcome === 'cancelled'), true, 'a cancel closes the card instead of leaving it pending');
  await assert.rejects(f.adapter.question(f.agent, { questions: m1Questions }, new AbortController().signal),
    error => error.code === 'OTHER_REQUIRES_TEXT');
});

test('M1-2: other with text keeps the label and reports answerDetails with otherText only', { timeout: 10_000 }, async t => {
  const f = await questionAdapterFixture(t, { ask: async () => ({ answers: [{ id: '0', selected: [otherLabel], custom: '  想看测试报告  ' }] }) });
  const collected = await f.adapter.collectInteractiveQuestionAnswers(f.agent, m1Questions, new AbortController().signal);
  assert.deepEqual(collected, { outcome: 'accepted', answerItems: [{ id: '0', selected: [otherLabel], custom: '  想看测试报告  ' }] });
  const accepted = f.reports.find(report => report.outcome === 'accepted');
  assert.ok(accepted, 'the gateway accepted the answer');
  assert.deepEqual(accepted.answers, { 'Pick one': [otherLabel, '想看测试报告'] });
  assert.deepEqual(accepted.answerDetails, { 'Pick one': { value: [otherLabel], otherText: '想看测试报告' } },
    'the option label is preserved and the text lives only in otherText');
  assert.equal(accepted.asPerson, true);
  const local = await f.adapter.askQuestions(f.agent, m1Questions, new AbortController().signal);
  assert.deepEqual(local, { outcome: 'accepted', answers: { 'Pick one': [otherLabel, '想看测试报告'] },
    answerDetails: { 'Pick one': { value: [otherLabel], otherText: '想看测试报告' } } });
});

test('M1-3: an ordinary option keeps its previous answer shape', { timeout: 10_000 }, async t => {
  const f = await questionAdapterFixture(t, { ask: async () => ({ answers: [{ id: '0', selected: ['A'] }] }) });
  const collected = await f.adapter.collectInteractiveQuestionAnswers(f.agent, m1Questions, new AbortController().signal);
  assert.deepEqual(collected, { outcome: 'accepted', answerItems: [{ id: '0', selected: ['A'] }] });
  const accepted = f.reports.find(report => report.outcome === 'accepted');
  assert.deepEqual(accepted.answers, { 'Pick one': 'A' });
  assert.deepEqual(accepted.answerDetails, { 'Pick one': { value: 'A' } });
  const local = await f.adapter.askQuestions(f.agent, m1Questions, new AbortController().signal);
  assert.deepEqual(local, { outcome: 'accepted', answers: { 'Pick one': 'A' } }, 'no extra field on the ordinary ACP path');
});

test('M1-4: a gateway 400 is not swallowed and no accepted answer is delivered', { timeout: 10_000 }, async t => {
  const f = await questionAdapterFixture(t, {
    ask: async () => ({ answers: [{ id: '0', selected: ['A'] }] }),
    report: async input => { if (input.outcome === 'accepted') throw new Error('Process request answer was not recorded (400)'); },
  });
  const collected = await f.adapter.collectInteractiveQuestionAnswers(f.agent, m1Questions, new AbortController().signal);
  assert.deepEqual(collected, { outcome: 'cancelled', errorCode: 'ANSWER_REJECTED' });
  assert.deepEqual(f.reports.map(report => report.outcome), ['accepted', 'cancelled'], 'a cancel closes the refused card');
  await assert.rejects(f.adapter.question(f.agent, { questions: m1Questions }, new AbortController().signal),
    error => error.code === 'ANSWER_REJECTED');
});

}
