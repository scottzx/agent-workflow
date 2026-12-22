import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { permissionFactsSchema, A2A_ALLOW_RULES_DISABLED, ALLOW_RULES_FILE, auditHash, auditPath, redactPermissionAudit } from '../src/execution/permission-facts.js';
import { answerProcessRequest, createProcessRequest, ProcessRequestError, processRequestCreateSchema, processRequestSchema, sameProcessRequest } from '../src/execution/process-request.js';

// Use a live timestamp: a fixed past instant makes the 5-minute TTL expire as wall-clock advances.
const at = new Date();
const base = { jobId: 'job-1', attemptId: 'attempt-1', sessionId: 'dsh-1' };

test('T1: structured permission facts are bounded and backward compatible', () => {
  const old = processRequestCreateSchema.parse({ ...base, kind: 'permission', toolTitle: 'Bash' });
  assert.equal(old.toolKind, undefined);
  const facts = permissionFactsSchema.parse({ toolKind: 'read', argv: ['cat', 'docs/a.md'], paths: ['/repo/docs/a.md'], risk: 'low' });
  assert.deepEqual(facts.argv, ['cat', 'docs/a.md']);
  const structured = processRequestCreateSchema.parse({ ...base, kind: 'permission', toolTitle: 'Bash', ...facts });
  assert.equal(structured.toolKind, 'read');
  assert.equal(processRequestSchema.parse(createProcessRequest(structured, at)).toolKind, 'read');
  assert.throws(() => processRequestCreateSchema.parse({ ...base, kind: 'permission', toolTitle: 'Bash', argv: ['a\u0000b'] }));
  assert.throws(() => processRequestCreateSchema.parse({ ...base, kind: 'permission', toolTitle: 'Bash', argv: Array.from({ length: 65 }, () => 'x') }));
  assert.throws(() => processRequestCreateSchema.parse({ ...base, kind: 'question', questions: [{ id: '0', question: 'q' }], toolKind: 'read' }));
  assert.throws(() => processRequestCreateSchema.parse({ ...base, kind: 'permission', toolTitle: 'Bash', argv: ['cat'], risk: 'low' }));
});

test('T1: structured facts are part of request identity', () => {
  const first = processRequestCreateSchema.parse({ ...base, kind: 'permission', toolTitle: 'Bash', toolKind: 'read', argv: ['cat', 'a.md'] });
  const record = createProcessRequest(first, at);
  assert.equal(sameProcessRequest(record, first), true);
  assert.equal(sameProcessRequest(record, { ...first, argv: ['cat', 'b.md'] }), false);
  assert.equal(sameProcessRequest(record, { ...first, toolKind: 'write' }), false);
});

test('T1: policy/system decision identities cannot forge person gates', () => {
  const permission = createProcessRequest({ ...base, kind: 'permission', toolTitle: 'Bash', toolKind: 'read', argv: ['cat', 'a.md'] }, at);
  const approved = answerProcessRequest(permission, { clientRequestId: 'p1', outcome: 'approved', decidedBy: { kind: 'policy' } });
  assert.equal(approved.request.answer?.decidedBy?.kind, 'policy');
  const question = createProcessRequest({ ...base, kind: 'question', questions: [{ id: '0', question: 'q' }] }, at);
  assert.throws(() => answerProcessRequest(question, { clientRequestId: 'p2', outcome: 'accepted', answers: { q: 'A' }, decidedBy: { kind: 'system' } }),
    (error: ProcessRequestError) => error.code === 'forbidden');
  const escalated = createProcessRequest({ ...base, kind: 'permission', toolTitle: 'Bash', escalation: true }, at);
  for (const kind of ['coach', 'policy', 'system'] as const) {
    assert.throws(() => answerProcessRequest(escalated, { clientRequestId: `e-${kind}`, outcome: 'approved', decidedBy: { kind } }),
      (error: ProcessRequestError) => error.code === 'forbidden');
  }
  assert.equal(answerProcessRequest(escalated, { clientRequestId: 'e-person', outcome: 'approved', decidedBy: { kind: 'person' } }).request.status, 'answered');
});

test('T1: audit records keep only metadata, relative paths and hashes', () => {
  const root = '/repo/work';
  const record = redactPermissionAudit({
    requestId: 'prc-1', jobId: 'job-1', attemptId: 'attempt-1', kind: 'permission',
    toolTitle: 'Bash', toolDetail: 'cat /repo/work/secrets/token.txt',
    toolKind: 'read', argv: ['cat', 'secrets/token.txt'], paths: ['/repo/work/secrets/token.txt', '/etc/passwd'],
    risk: 'low', outcome: 'approved', decidedBy: { kind: 'policy' }, note: 'a private reason',
  }, root);
  const serialized = JSON.stringify(record);
  assert.equal(record.relativePaths[0], 'secrets/token.txt');
  assert.match(record.relativePaths[1]!, /^outside:[0-9a-f]{16}$/);
  assert.equal(record.toolKind, 'read');
  assert.equal(record.decidedBy, 'policy');
  assert.equal(record.argvHash, auditHash(JSON.stringify(['cat', 'secrets/token.txt'])));
  for (const secret of ['a private reason', 'cat /repo/work', '/repo/work/secrets/token.txt', '/etc/passwd']) {
    assert.equal(serialized.includes(secret), false);
  }
  assert.equal(auditPath('/repo/work/a/../b', root), 'b');
  assert.equal(auditPath('/other/x', root).startsWith('outside:'), true);
});

test('T1: A2A policy never consults the project allow-rules file', () => {
  assert.equal(A2A_ALLOW_RULES_DISABLED, true);
  assert.equal(ALLOW_RULES_FILE, '.1agents/allow-rules.json');
  const gateway = readFileSync(new URL('../src/a2a/gateway.ts', import.meta.url), 'utf8');
  const policy = readFileSync(new URL('../src/execution/permission-facts.ts', import.meta.url), 'utf8');
  const bridge = readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
  assert.equal(/allowRulesFile|loadAllowRules|isAllowRuleMatched/.test(gateway), false);
  assert.equal(/readFileSync\([^)]*allow-rules/.test(policy), false);
  assert.match(bridge, /session\.origin !== "job"/);
});
