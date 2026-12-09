import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createWorkbenchProcessClient } from '../dist/process-requests.js';

async function recorder(t) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ authorization: req.headers.authorization, relay: req.headers['x-workbench-page-relay'] });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ requestId: 'prc-1', deadlineAt: '2026-10-28T03:00:00.000Z', status: 'pending' }));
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
