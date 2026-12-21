import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { SendMessageRequest } from '@a2a-js/sdk';
import { bindA2AExecution, currentA2AExecution, unbindA2AExecution } from '../src/a2a/execution-binding.js';
import { parseA2AInput } from '../src/a2a/executor.js';
import { answerProcessRequest, createProcessRequest, expireProcessRequest, isBypassOrEscalationRequest, PROCESS_REQUEST_TTL_MS, ProcessRequestError, processRequestSchema, projectProcessRequest, QUESTION_REQUIRES_PERSON, sameProcessRequest } from '../src/execution/process-request.js';

const at = new Date('2026-10-27T02:00:00.000Z');
const question = { requestId: 'prc-1', jobId: 'job-1', attemptId: 'attempt-1', sessionId: 'dsh-1', kind: 'question' as const,
  questions: [{ id: '0', question: 'Choose targets', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true }] };

test('process request answers are idempotent and a mismatched replay conflicts', () => {
  const request = createProcessRequest(question, at);
  assert.equal(Date.parse(request.deadlineAt) - at.getTime(), PROCESS_REQUEST_TTL_MS);
  const answer = { clientRequestId: 'wb-1', outcome: 'accepted' as const, answers: { 'Choose targets': ['A', 'B'] },
    decidedBy: { kind: 'person' as const } };
  const first = answerProcessRequest(request, answer, new Date(at.getTime() + 1000));
  assert.equal(first.idempotent, false); assert.equal(first.request.status, 'answered');
  const replay = answerProcessRequest(first.request, answer, new Date(at.getTime() + 2000));
  assert.equal(replay.idempotent, true); assert.equal(replay.request.answer?.at, first.request.answer?.at);
  assert.throws(() => answerProcessRequest(first.request, { ...answer, answers: { 'Choose targets': 'A' } }), (error: ProcessRequestError) => error.code === 'idempotency_conflict');
  assert.throws(() => answerProcessRequest(first.request, { ...answer, clientRequestId: 'wb-2' }), (error: ProcessRequestError) => error.code === 'already_decided');
  assert.throws(() => answerProcessRequest(request, { clientRequestId: 'wb-3', outcome: 'approved' }), (error: ProcessRequestError) => error.code === 'invalid');
});

test('an accepted question requires a positive person claim; cancel/abandon cleanup stays open', () => {
  const request = createProcessRequest(question, at);
  const answers = { 'Choose targets': 'A' };
  // A missing decidedBy (anonymous bearer / RPC) and a coach can no longer accept a question.
  assert.throws(() => answerProcessRequest(request, { clientRequestId: 'anon-accept', outcome: 'accepted', answers }, at),
    (error: ProcessRequestError) => error.code === 'forbidden' && error.message === QUESTION_REQUIRES_PERSON);
  const coach = { kind: 'coach' as const, agent: 'claude-code', sessionId: 'coach-session' };
  assert.throws(() => answerProcessRequest(request, { clientRequestId: 'coach-accept', outcome: 'accepted', answers, decidedBy: coach }, at),
    (error: ProcessRequestError) => error.code === 'forbidden' && error.message === QUESTION_REQUIRES_PERSON);
  // The coach may not cancel it either: a question is never an agent decision.
  assert.throws(() => answerProcessRequest(request, { clientRequestId: 'coach-cancel', outcome: 'cancelled', decidedBy: coach }, at),
    (error: ProcessRequestError) => error.code === 'forbidden' && error.message === QUESTION_REQUIRES_PERSON);
  // A person accepts normally, and the DSH `dsh-cancel:` cleanup may still close it without a decision.
  assert.equal(answerProcessRequest(request, { clientRequestId: 'person-accept', outcome: 'accepted', answers,
    decidedBy: { kind: 'person' } }, at).request.status, 'answered');
  assert.equal(answerProcessRequest(request, { clientRequestId: 'dsh-cancel:prc-1', outcome: 'cancelled' }, at).request.status, 'cancelled');
});

test('a late answer expires the request and reading does not rewrite a pending record', () => {
  const request = createProcessRequest(question, at);
  const late = new Date(at.getTime() + PROCESS_REQUEST_TTL_MS + 1);
  assert.throws(() => answerProcessRequest(request, { clientRequestId: 'wb-late', outcome: 'accepted', answers: { 'Choose targets': ['A'] },
    decidedBy: { kind: 'person' } }, late), (error: ProcessRequestError) => error.code === 'expired');
  assert.equal(request.status, 'pending');
  const expired = expireProcessRequest(request, late);
  assert.equal(expired.status, 'expired'); assert.equal(request.status, 'pending');
  assert.throws(() => answerProcessRequest(expired, { clientRequestId: 'wb-late', outcome: 'cancelled' }, late), (error: ProcessRequestError) => error.code === 'expired');
  const viewed = projectProcessRequest(request, late.getTime());
  assert.equal(viewed.status, 'expired'); assert.equal(request.status, 'pending');
  assert.equal(sameProcessRequest(request, { ...question, questions: [{ id: '0', question: 'Other' }] }), false);
});

test('plan approval has no question answers and cancellation closes the request', () => {
  const request = createProcessRequest({ ...question, requestId: 'prc-plan', kind: 'plan', questions: undefined, planContent: 'Read the project' }, at);
  assert.equal(request.questions, undefined);
  const approved = answerProcessRequest(request, { clientRequestId: 'wb-plan', outcome: 'approved' }, at);
  assert.equal(approved.request.status, 'answered');
  const cancelled = answerProcessRequest(createProcessRequest({ ...question, requestId: 'prc-cancel' }, at), { clientRequestId: 'dsh-cancel:prc-cancel', outcome: 'cancelled' }, at);
  assert.equal(cancelled.request.status, 'cancelled');
  assert.throws(() => answerProcessRequest(request, { clientRequestId: 'wb-bad', outcome: 'approved', answers: { note: 'extra' } }), (error: ProcessRequestError) => error.code === 'invalid');
});

test('tool permission requests carry the tool and allow approve, reject or cancel only', () => {
  const permission = { requestId: 'prc-perm', jobId: 'job-1', attemptId: 'attempt-1', sessionId: 'dsh-1', kind: 'permission' as const,
    toolTitle: 'run_terminal_command', toolDetail: '{"command":"python3 sum.py"}' };
  const request = createProcessRequest(permission, at);
  assert.equal(request.toolTitle, 'run_terminal_command');
  assert.equal(sameProcessRequest(request, permission), true);
  assert.equal(sameProcessRequest(request, { ...permission, toolDetail: '{"command":"rm -rf /"}' }), false);
  assert.equal(answerProcessRequest(request, { clientRequestId: 'wb-allow', outcome: 'approved' }, at).request.status, 'answered');
  assert.equal(answerProcessRequest(request, { clientRequestId: 'wb-deny', outcome: 'rejected' }, at).request.status, 'answered');
  assert.equal(answerProcessRequest(request, { clientRequestId: 'wb-cancel', outcome: 'cancelled' }, at).request.status, 'cancelled');
  for (const outcome of ['accepted', 'abandoned'] as const) {
    assert.throws(() => answerProcessRequest(request, { clientRequestId: `wb-${outcome}`, outcome }, at), (error: ProcessRequestError) => error.code === 'invalid');
  }
  const stopped = answerProcessRequest(request, { clientRequestId: 'wb-stop', outcome: 'rejected', note: 'Do not run scripts here', stopTask: true }, at).request;
  assert.equal(stopped.answer?.note, 'Do not run scripts here'); assert.equal(stopped.answer?.stopTask, true);
  assert.throws(() => answerProcessRequest(stopped, { clientRequestId: 'wb-stop', outcome: 'rejected', note: 'Other reason', stopTask: true }, at), (error: ProcessRequestError) => error.code === 'idempotency_conflict');
  assert.throws(() => answerProcessRequest(request, { clientRequestId: 'wb-note', outcome: 'approved', note: 'Fine' }, at), (error: ProcessRequestError) => error.code === 'invalid',
    'a person approves without a reason');
  const coach = { kind: 'coach' as const, agent: 'claude-code', sessionId: 'coach-session' };
  const byCoach = answerProcessRequest(request, { clientRequestId: 'cli-allow', outcome: 'approved', note: '角色要求的自查命令，只读工作目录', decidedBy: coach }, at).request;
  assert.deepEqual([byCoach.answer?.outcome, byCoach.answer?.note, byCoach.answer?.decidedBy], ['approved', '角色要求的自查命令，只读工作目录', coach], 'the coach approves with its reason and is named');
  assert.throws(() => answerProcessRequest(request, { clientRequestId: 'cli-bad', outcome: 'approved', decidedBy: { kind: 'person', sessionId: 'x' } }, at), /Only a coach names an agent session/);
  assert.throws(() => answerProcessRequest(request, { clientRequestId: 'wb-stop-cancel', outcome: 'cancelled', stopTask: true }, at), (error: ProcessRequestError) => error.code === 'invalid');
  assert.equal(Date.parse(createProcessRequest(permission, at, 30 * 60_000).deadlineAt) - at.getTime(), 30 * 60_000);
  assert.throws(() => createProcessRequest({ ...permission, toolTitle: undefined }, at));
  assert.throws(() => createProcessRequest({ ...question, toolTitle: 'run_terminal_command' }, at));
});

test('execution metadata reaches the run options and cannot carry extra fields', () => {
  const request = SendMessageRequest.fromJSON({ message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text: 'work' }] },
    metadata: { '1agents': { cwd: '/tmp/project', execution: { jobId: ' job-1 ', attemptId: 'attempt-1', token: 'secret' } } } });
  assert.throws(() => parseA2AInput(request, {}), /Unknown metadata\.1agents\.execution field/);
  request.metadata = { '1agents': { cwd: '/tmp/project', execution: { jobId: ' job-1 ', attemptId: 'attempt-1' } } };
  const parsed = parseA2AInput(request, {});
  assert.deepEqual(parsed.execution, { jobId: 'job-1', attemptId: 'attempt-1' });
  assert.equal(parsed.input.cwd, '/tmp/project');
  assert.equal('execution' in parsed.input, false);
  request.metadata = { '1agents': { sessionId: 'injected-session' } };
  assert.throws(() => parseA2AInput(request, {}), /Unknown metadata/);
});

test('an execution binding is replaced only by its own attempt', () => {
  const sessionId = `binding-${randomUUID()}`;
  bindA2AExecution(sessionId, { jobId: 'job-1', attemptId: 'attempt-1' });
  assert.deepEqual(currentA2AExecution(sessionId), { jobId: 'job-1', attemptId: 'attempt-1' });
  unbindA2AExecution(sessionId, { jobId: 'job-2', attemptId: 'attempt-2' });
  assert.deepEqual(currentA2AExecution(sessionId), { jobId: 'job-1', attemptId: 'attempt-1' });
  unbindA2AExecution(sessionId, { jobId: 'job-1', attemptId: 'attempt-1' });
  assert.equal(currentA2AExecution(sessionId), undefined);

  // Phase B-1: extended execution metadata (originSessionId, traceId, roleId, sandboxMode, projectRoot) survives bind/current.
  bindA2AExecution(sessionId, {
    jobId: 'job-b1',
    attemptId: 'att-b1',
    originSessionId: 'origin-pm',
    traceId: 'trace-b1',
    roleId: 'pr-delivery',
    sandboxMode: 'read-only',
    projectRoot: '/work/repo',
  });
  assert.deepEqual(currentA2AExecution(sessionId), {
    jobId: 'job-b1',
    attemptId: 'att-b1',
    originSessionId: 'origin-pm',
    traceId: 'trace-b1',
    roleId: 'pr-delivery',
    sandboxMode: 'read-only',
    projectRoot: '/work/repo',
  });
  unbindA2AExecution(sessionId, { jobId: 'job-b1', attemptId: 'att-b1' });
  assert.equal(currentA2AExecution(sessionId), undefined);
});

test('isBypassOrEscalationRequest flags only permission escalation / bypass requests', () => {
  // escalation flag and text patterns across title and detail are all positive
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', escalation: true }), true);
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolTitle: 'danger-full-access' }), true);
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolTitle: 'Bash', toolDetail: 'bypassPermissions' }), true);
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolDetail: '--bypass-permissions' }), true);
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolDetail: 'bypass_permissions: true' }), true);
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolDetail: 'please escalate sandbox now' }), true);
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolDetail: 'requested sandbox escalation' }), true);
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolDetail: 'sandbox_permissions: danger-full-access' }), true);
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolDetail: '申请沙箱提权' }), true);
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolDetail: '绕过沙箱去执行' }), true);
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolDetail: '跳过审批直接跑' }), true);
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolDetail: '提权到完全访问' }), true);
  // ordinary tool calls are never bypass
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolTitle: 'bash', toolDetail: '{"command":"ls -la"}' }), false);
  assert.equal(isBypassOrEscalationRequest({ kind: 'permission', toolTitle: 'read_file', toolDetail: '{"path":"a.ts"}' }), false);
  // a non-permission request can never be a bypass, even with the flag or matching text
  assert.equal(isBypassOrEscalationRequest({ kind: 'plan', toolDetail: 'danger-full-access' }), false);
  assert.equal(isBypassOrEscalationRequest({ kind: 'question', escalation: true }), false);
});

test('escalation is a permission-only optional field and part of the request identity', () => {
  const permission = { requestId: 'prc-esc', jobId: 'job-1', attemptId: 'attempt-1', sessionId: 'dsh-1', kind: 'permission' as const,
    toolTitle: 'run_task', escalation: true };
  const request = createProcessRequest(permission, at);
  assert.equal(request.escalation, true);
  assert.equal(processRequestSchema.parse(request).escalation, true, 'the stored record keeps escalation');
  assert.equal(sameProcessRequest(request, permission), true);
  assert.equal(sameProcessRequest(request, { ...permission, escalation: false }), false);
  assert.equal(sameProcessRequest(request, { ...permission, escalation: undefined }), false);
  // a non-permission request may not carry escalation
  assert.throws(() => createProcessRequest({ ...question, escalation: true }, at));
  // escalation:false on a non-permission request is still rejected — presence, not truthiness, is checked
  assert.throws(() => createProcessRequest({ ...question, escalation: false }, at),
    (error: unknown) => error instanceof Error && /Only a permission request has escalation/.test(error.message));
  // an ordinary permission with no escalation stores none
  const normal = createProcessRequest({ ...permission, requestId: 'prc-norm', escalation: undefined }, at);
  assert.equal(normal.escalation, undefined);
});

test('a coach cannot approve a bypass/escalation request, but may reject it, and a person may approve', () => {
  const bypass = { requestId: 'prc-bypass', jobId: 'job-1', attemptId: 'attempt-1', sessionId: 'dsh-1', kind: 'permission' as const,
    toolTitle: 'bash', toolDetail: 'danger-full-access' };
  const request = createProcessRequest(bypass, at);
  const coach = { kind: 'coach' as const, agent: 'claude-code', sessionId: 'coach-session' };
  // coach approval fails closed with a forbidden error
  assert.throws(() => answerProcessRequest(request, { clientRequestId: 'c1', outcome: 'approved', decidedBy: coach }, at),
    (error: unknown) => error instanceof ProcessRequestError && error.code === 'forbidden' && /coach_cannot_approve_bypass/.test(error.message));
  // an anonymous approval (no decidedBy) also fails closed
  assert.throws(() => answerProcessRequest(request, { clientRequestId: 'c2', outcome: 'approved' }, at),
    (error: unknown) => error instanceof ProcessRequestError && error.code === 'forbidden');
  // a coach may reject with guidance
  const rejected = answerProcessRequest(request, { clientRequestId: 'c3', outcome: 'rejected', note: '改用非提权方案继续', decidedBy: coach }, at).request;
  assert.deepEqual([rejected.answer?.outcome, rejected.answer?.note], ['rejected', '改用非提权方案继续']);
  // a person may approve
  const approved = answerProcessRequest(request, { clientRequestId: 'c4', outcome: 'approved', decidedBy: { kind: 'person' } }, at).request;
  assert.equal(approved.answer?.outcome, 'approved');
  // escalation:true is also a bypass and fails closed for a coach
  const escalated = createProcessRequest({ ...bypass, requestId: 'prc-esc2', toolDetail: '{}', escalation: true }, at);
  assert.throws(() => answerProcessRequest(escalated, { clientRequestId: 'c5', outcome: 'approved', decidedBy: coach }, at),
    (error: unknown) => error instanceof ProcessRequestError && error.code === 'forbidden');
  // a coach still approves an ordinary tool call
  const normal = createProcessRequest({ ...bypass, requestId: 'prc-normal', toolDetail: '{"command":"ls"}', escalation: undefined }, at);
  assert.equal(answerProcessRequest(normal, { clientRequestId: 'c6', outcome: 'approved', decidedBy: coach }, at).request.answer?.outcome, 'approved');
});

test('an "other" option requires explanatory text and keeps a legacy-compatible answer value', () => {
    const otherLabel = 'C（其他，请说明）';
    const request = createProcessRequest({ ...question, requestId: 'prc-other',
        questions: [{ id: '0', question: 'Pick one', options: [{ label: 'A' }, { label: otherLabel }] }] }, at);
    assert.equal(request.questions?.[0]?.otherOptionLabel, otherLabel, 'the gateway marks the other option once at open time');
    const person = { kind: 'person' as const };
    // A plain option pick without text, and a blank text, both fail closed.
    assert.throws(() => answerProcessRequest(request, { clientRequestId: 'wb-none', outcome: 'accepted',
        answers: { 'Pick one': otherLabel }, decidedBy: person }, at),
        (error: ProcessRequestError) => error.code === 'invalid' && /other option requires/i.test(error.message));
    assert.throws(() => answerProcessRequest(request, { clientRequestId: 'wb-blank', outcome: 'accepted',
        answers: { 'Pick one': otherLabel }, answerDetails: { 'Pick one': { value: otherLabel, otherText: '   ' } }, decidedBy: person }, at),
        /Too small|at least 1 character/i);
    assert.throws(() => answerProcessRequest(request, { clientRequestId: 'wb-inject', outcome: 'accepted',
        answers: { 'Pick one': otherLabel }, answerDetails: { 'Pick one': { value: otherLabel, otherText: 'ok\u0007' } }, decidedBy: person }, at),
        /Control characters/i);
    const answered = answerProcessRequest(request, { clientRequestId: 'wb-other', outcome: 'accepted',
        answers: { 'Pick one': otherLabel },
        answerDetails: { 'Pick one': { value: otherLabel, otherText: '  想看测试报告  ' } }, decidedBy: person }, at);
    assert.deepEqual(answered.request.answer?.answerDetails, { 'Pick one': { value: otherLabel, otherText: '想看测试报告' } });
    // DSH's existing mapper reads this array as selected=[otherLabel], custom=text: no plugin change needed.
    assert.deepEqual(answered.request.answer?.answers, { 'Pick one': [otherLabel, '想看测试报告'] });
    assert.throws(() => answerProcessRequest(answered.request, { clientRequestId: 'wb-other', outcome: 'accepted',
        answers: { 'Pick one': otherLabel },
        answerDetails: { 'Pick one': { value: otherLabel, otherText: '另一个说明' } }, decidedBy: person }, at),
        (error: ProcessRequestError) => error.code === 'idempotency_conflict');
    // Old records without the structured field still parse and read exactly as before.
    const legacy = { ...answered.request, answer: { clientRequestId: 'old-1', outcome: 'accepted' as const,
        answers: { 'Pick one': [otherLabel, '历史说明'] }, at: at.toISOString() } };
    assert.deepEqual(processRequestSchema.parse(legacy).answer?.answers, legacy.answer.answers);
    assert.equal(processRequestSchema.parse(legacy).answer?.answerDetails, undefined);
    // A normal option does not demand text and keeps its scalar legacy value.
    const normal = answerProcessRequest(request, { clientRequestId: 'wb-a', outcome: 'accepted',
        answers: { 'Pick one': 'A' }, answerDetails: { 'Pick one': { value: 'A' } }, decidedBy: person }, at);
    assert.deepEqual(normal.request.answer?.answers, { 'Pick one': 'A' });
    assert.equal(sameProcessRequest(request, { ...question, requestId: 'prc-other',
        questions: [{ id: '0', question: 'Pick one', options: [{ label: 'A' }, { label: otherLabel }], otherOptionLabel: otherLabel }] }), true);
});

test('a legacy answer replays idempotently even after the question gained an other option', () => {
    const otherLabel = 'C（其他/请说明）';
    const request = createProcessRequest({ ...question, requestId: 'prc-legacy',
        questions: [{ id: '0', question: 'Pick one', options: [{ label: 'A' }, { label: otherLabel }] }] }, at);
    // A record written before the structured "other" text existed: a plain label, no explanation, no details.
    const legacy = processRequestSchema.parse({ ...request, status: 'answered',
        answer: { clientRequestId: 'old-1', outcome: 'accepted', answers: { 'Pick one': otherLabel },
          decidedBy: { kind: 'person' }, at: at.toISOString() } });
    assert.equal(legacy.questions?.[0]?.otherOptionLabel, otherLabel, 'the stored question now knows the other option');
    const replay = answerProcessRequest(legacy, { clientRequestId: 'old-1', outcome: 'accepted',
        answers: { 'Pick one': otherLabel }, decidedBy: { kind: 'person' } }, new Date(at.getTime() + 1000));
    assert.equal(replay.idempotent, true, 'the old answer replays instead of failing the new text rule');
    assert.equal(replay.request.answer?.at, legacy.answer?.at);
    // A different payload under the same clientRequestId is still a conflict.
    assert.throws(() => answerProcessRequest(legacy, { clientRequestId: 'old-1', outcome: 'accepted',
        answers: { 'Pick one': 'A' }, decidedBy: { kind: 'person' } }, new Date(at.getTime() + 2000)),
        (error: ProcessRequestError) => error.code === 'idempotency_conflict');
});

test('a blank answer is refused instead of recorded as an answer', () => {
    const request = createProcessRequest(question, at);
    assert.throws(() => answerProcessRequest(request, { clientRequestId: 'blank-1', outcome: 'accepted',
        answers: { 'Choose targets': '   ' }, decidedBy: { kind: 'person' } }, at),
        (error: ProcessRequestError) => error.code === 'invalid' && /must not be blank/i.test(error.message));
    // A real answer is still accepted.
    assert.equal(answerProcessRequest(request, { clientRequestId: 'real-1', outcome: 'accepted',
        answers: { 'Choose targets': 'A' }, decidedBy: { kind: 'person' } }, at).request.status, 'answered');
});

test('permission and plan answers carry no question answers and no answer details', () => {
    const permission = createProcessRequest({ ...question, requestId: 'prc-perm', kind: 'permission',
        questions: undefined, toolTitle: 'bash', toolDetail: 'ls' }, at);
    assert.throws(() => answerProcessRequest(permission, { clientRequestId: 'perm-1', outcome: 'approved',
        answerDetails: { 'Choose targets': { value: 'A' } } }, at),
        (error: ProcessRequestError) => error.code === 'invalid' && /no answer details/i.test(error.message));
    const plan = createProcessRequest({ ...question, requestId: 'prc-plan-detail', kind: 'plan',
        questions: undefined, planContent: 'Read the project' }, at);
    assert.throws(() => answerProcessRequest(plan, { clientRequestId: 'plan-1', outcome: 'approved',
        answerDetails: { 'Choose targets': { value: 'A' } } }, at),
        (error: ProcessRequestError) => error.code === 'invalid' && /no answer details/i.test(error.message));
});

test('a legacy-only other answer with trailing text is still rejected; structured details win', () => {
    const otherLabel = 'C（其他/请说明）';
    const request = createProcessRequest({ ...question, requestId: 'prc-legacy-text',
        questions: [{ id: '0', question: 'Pick one', options: [{ label: 'A' }, { label: otherLabel }] }] }, at);
    const person = { kind: 'person' as const };
    // The old wire shape put the explanation after the label in `answers`; it has no structured text.
    assert.throws(() => answerProcessRequest(request, { clientRequestId: 'legacy-1', outcome: 'accepted',
        answers: { 'Pick one': [otherLabel, '说明'] }, decidedBy: person }, at),
        (error: ProcessRequestError) => error.code === 'invalid' && /other option requires/i.test(error.message));
    // A structured answer is authoritative: the legacy value is derived from the detail, not from what
    // the caller also sent in `answers`.
    const accepted = answerProcessRequest(request, { clientRequestId: 'structured-1', outcome: 'accepted',
        answers: { 'Pick one': 'A' }, answerDetails: { 'Pick one': { value: otherLabel, otherText: '说明' } },
        decidedBy: person }, at);
    assert.deepEqual(accepted.request.answer?.answers, { 'Pick one': [otherLabel, '说明'] });
    assert.deepEqual(accepted.request.answer?.answerDetails, { 'Pick one': { value: otherLabel, otherText: '说明' } });
});
