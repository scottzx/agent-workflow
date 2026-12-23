import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createWorkbenchProcessClient } from '../dist/process-requests.js';

async function recorder(t) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ authorization: req.headers.authorization, relay: req.headers['x-workbench-page-relay'], method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ requestId: 'prc-1', deadlineAt: '2026-10-28T03:00:00.000Z', status: 'pending' }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}
const request = { jobId: 'job-1', attemptId: 'attempt-1', sessionId: 'dsh-1', kind: 'permission', toolTitle: 'python3 --version' };
const answer = { jobId: 'job-1', requestId: 'prc-1', clientRequestId: 'dsh-ui:prc-1', outcome: 'accepted', answers: { q: 'a' } };

test('a workbench without a token gets no bearer header; a configured token is sent', async t => {
  const open = await recorder(t);
  await createWorkbenchProcessClient({ url: open.url }).open(request);
  await createWorkbenchProcessClient({ url: open.url, token: 'workbench-secret' }).open(request);
  assert.deepEqual(open.seen.map(item => item.authorization), [undefined, 'Bearer workbench-secret']);
});

test('a person answer from the DSH desktop UI carries the page relay secret; a cancel fallback never does', async t => {
  const open = await recorder(t);
  const client = createWorkbenchProcessClient({ url: open.url, token: 'workbench-secret', pageRelaySecret: '  relay-secret  ' });
  await client.report({ ...answer, asPerson: true });
  await client.report({ ...answer, clientRequestId: 'dsh-cancel:prc-1', outcome: 'cancelled' });
  // A client without a configured secret must never invent one, even when asked to answer as a person.
  await createWorkbenchProcessClient({ url: open.url, token: 'workbench-secret' }).report({ ...answer, asPerson: true });
  assert.deepEqual(open.seen.map(item => item.relay), ['relay-secret', undefined, undefined]);
  assert.deepEqual(open.seen.map(item => item.authorization), ['Bearer workbench-secret', 'Bearer workbench-secret', 'Bearer workbench-secret']);
});

test('open() posts structured permission facts verbatim, and omits them for legacy callers', async t => {
  const open = await recorder(t);
  const client = createWorkbenchProcessClient({ url: open.url });
  const facts = { toolKind: 'read', argv: ['cat', '/tmp/demo.txt'], paths: ['/tmp/demo.txt'], risk: 'low' };
  await client.open({ ...request, ...facts });
  await client.open(request);
  assert.equal(open.seen[0].method, 'POST');
  assert.equal(open.seen[0].url, '/workbench/tasks/job-1/process-requests');
  assert.deepEqual(open.seen[0].body, { ...request, ...facts });
  assert.deepEqual(open.seen[1].body, request);
  assert.equal('toolKind' in open.seen[1].body, false);
  assert.equal('argv' in open.seen[1].body, false);
  assert.equal('paths' in open.seen[1].body, false);
  assert.equal('risk' in open.seen[1].body, false);
});

async function strictOpenRecorder(t, handler) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const input = body ? JSON.parse(body) : undefined;
      seen.push({ method: req.method, url: req.url, body: input });
      const result = handler(input, seen.length);
      res.writeHead(result.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body ?? {}));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}
const OPEN_OK = { requestId: 'prc-1', deadlineAt: '2026-10-28T03:00:00.000Z', status: 'pending' };
const STRICT_400 = { status: 400, body: { error: 'Invalid workbench parameters' } };
const FACT_KEYS = ['toolKind', 'argv', 'paths', 'risk'];
const facts = { toolKind: 'read', argv: ['cat', '/tmp/demo.txt'], paths: ['/tmp/demo.txt'], risk: 'low' };
const strictLegacyGateway = input => FACT_KEYS.some(key => key in input) ? STRICT_400 : { status: 200, body: OPEN_OK };

test('M1: strict schema 400 with structured facts retries once without facts, keeping requestId and the human card', async t => {
  const gateway = await strictOpenRecorder(t, strictLegacyGateway);
  const client = createWorkbenchProcessClient({ url: gateway.url });
  const input = { ...request, requestId: 'prc-strict', escalation: true, ...facts };
  const opened = await client.open(input);
  assert.deepEqual(opened, { requestId: 'prc-1', deadlineAt: OPEN_OK.deadlineAt, status: 'pending' });
  assert.equal(gateway.seen.length, 2, 'the structured open fails 400 and the legacy open succeeds once');
  assert.deepEqual(gateway.seen[0].body, input);
  const legacy = { ...input };
  for (const key of FACT_KEYS) delete legacy[key];
  assert.deepEqual(gateway.seen[1].body, legacy, 'requestId, idempotency fields, escalation and tool details are preserved');
  assert.equal(gateway.seen[1].body.requestId, 'prc-strict');

  // Backwards compatibility: no facts means a single direct open on the same strict gateway.
  const before = gateway.seen.length;
  await client.open({ ...legacy, requestId: 'prc-legacy' });
  assert.equal(gateway.seen.length, before + 1);
  assert.deepEqual(gateway.seen[before].body, { ...legacy, requestId: 'prc-legacy' });
});

test('M1: only an explicit strict/unknown-key 400 triggers the legacy retry; other failures keep their semantics', async t => {
  const failures = [
    { status: 500, body: { error: 'internal' } },
    { status: 503, body: { error: 'unavailable' } },
    { status: 409, body: { error: 'idempotency_conflict' } },
    { status: 403, body: { error: 'forbidden' } },
    { status: 400, body: { error: 'invalid', message: 'Process request attempt was not found' } },
  ];
  for (const failure of failures) {
    const gateway = await strictOpenRecorder(t, () => failure);
    await assert.rejects(createWorkbenchProcessClient({ url: gateway.url }).open({ ...request, ...facts }),
      new RegExp(`Process request POST failed \\(${failure.status}\\)`));
    assert.equal(gateway.seen.length, 1, `status ${failure.status} must not trigger a retry`);
  }
  const unknownKey = await strictOpenRecorder(t, input => FACT_KEYS.some(key => key in input)
    ? { status: 400, body: { error: 'Unrecognized key(s) in object', issues: [{ code: 'unrecognized_keys', keys: ['toolKind'] }] } }
    : { status: 200, body: OPEN_OK });
  await createWorkbenchProcessClient({ url: unknownKey.url }).open({ ...request, ...facts });
  assert.equal(unknownKey.seen.length, 2, 'explicit unrecognized_keys 400 also falls back once');
  // A strict rejection that persists on the legacy body must not loop: exactly one fallback attempt.
  const alwaysStrict = await strictOpenRecorder(t, () => STRICT_400);
  await assert.rejects(createWorkbenchProcessClient({ url: alwaysStrict.url }).open({ ...request, ...facts }), /400/);
  assert.equal(alwaysStrict.seen.length, 2);
  // A network failure is never retried either.
  await assert.rejects(createWorkbenchProcessClient({ url: 'http://127.0.0.1:1', openTimeoutMs: 1000 }).open({ ...request, ...facts }));
});

// M1: the local answer channel and the gateway must agree on which option is "other, please specify".
import { readFileSync } from 'node:fs';
import { buildLocalAnswerPayload, inferOtherOptionLabel, isOtherOptionText } from '../dist/process-requests.js';
const otherCases = JSON.parse(readFileSync(new URL('./helpers/other-option-cases.json', import.meta.url), 'utf8'));

test('M1: the plugin other-option rule matches the canonical table shared with the service', () => {
  for (const item of otherCases) {
    assert.equal(isOtherOptionText(item.label), item.other, `label ${item.label}`);
    assert.equal(inferOtherOptionLabel({ id: '0', question: 'Q', options: [{ label: item.label }] }),
      item.other ? item.label : undefined, `option ${item.label}`);
  }
});

test('M1: buildLocalAnswerPayload fails closed on other without text and preserves labels with text', () => {
  const questions = [{ id: '0', question: 'Pick one', options: [{ label: 'A' }, { label: 'C（其他/请说明）' }] }];
  assert.throws(() => buildLocalAnswerPayload(questions, [{ id: '0', selected: ['C（其他/请说明）'] }]),
    error => error.code === 'OTHER_REQUIRES_TEXT');
  assert.throws(() => buildLocalAnswerPayload(questions, [{ id: '0', selected: ['C（其他/请说明）'], custom: '   ' }]),
    error => error.code === 'OTHER_REQUIRES_TEXT');
  assert.deepEqual(buildLocalAnswerPayload(questions, [{ id: '0', selected: ['C（其他/请说明）'], custom: ' 说明 ' }]), {
    answers: { 'Pick one': ['C（其他/请说明）', '说明'] },
    answerDetails: { 'Pick one': { value: ['C（其他/请说明）'], otherText: '说明' } },
  });
  assert.deepEqual(buildLocalAnswerPayload(questions, [{ id: '0', selected: ['A'] }]), {
    answers: { 'Pick one': 'A' },
    answerDetails: { 'Pick one': { value: ['A'] } },
  });
  // A free-text question keeps its text as the value, never as a bogus otherText.
  assert.deepEqual(buildLocalAnswerPayload([{ id: '0', question: 'Details' }], [{ id: '0', selected: [], custom: ' 回答 ' }]), {
    answers: { Details: '回答' },
    answerDetails: { Details: { value: '回答' } },
  });
});

async function answerRecorder(t, status) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      seen.push({ body: JSON.parse(body || '{}'), relay: req.headers['x-workbench-page-relay'] });
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

test('M1: report sends answerDetails and a 400 invalid answer is thrown, not silently ignored', async t => {
  const ok = await answerRecorder(t, 200);
  await createWorkbenchProcessClient({ url: ok.url, pageRelaySecret: 'relay' }).report({ ...answer, asPerson: true,
    answerDetails: { q: { value: 'C（其他/请说明）', otherText: '说明' } } });
  assert.deepEqual(ok.seen[0].body, { clientRequestId: 'dsh-ui:prc-1', outcome: 'accepted', answers: { q: 'a' },
    answerDetails: { q: { value: 'C（其他/请说明）', otherText: '说明' } } });
  assert.equal(ok.seen[0].relay, 'relay');

  const bad = await answerRecorder(t, 400);
  await assert.rejects(createWorkbenchProcessClient({ url: bad.url }).report({ ...answer,
    answerDetails: { q: { value: 'C（其他/请说明）' } } }), /400/);
  assert.equal(bad.seen.length, 1);

  const replay = await answerRecorder(t, 409);
  await createWorkbenchProcessClient({ url: replay.url }).report(answer);
  assert.equal(replay.seen.length, 1, 'a recorded 409 replay stays a no-op');
});
