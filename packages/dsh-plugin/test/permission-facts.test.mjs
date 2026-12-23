import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalPermissionToolTitle, normalizeAcpToolFacts, normalizeNativeToolFacts, splitReadOnlyArgv } from '../dist/permission-facts.js';

test('strict argv splitting rejects shell metacharacters and quotes', () => {
  assert.deepEqual(splitReadOnlyArgv('cat /tmp/demo.txt'), ['cat', '/tmp/demo.txt']);
  assert.equal(splitReadOnlyArgv('cat /tmp/a.txt; rm -rf /tmp/b'), undefined);
  assert.equal(splitReadOnlyArgv('cat /tmp/a.txt | grep x'), undefined);
  assert.equal(splitReadOnlyArgv('cat "$(whoami)"'), undefined);
  assert.equal(splitReadOnlyArgv('cat /tmp/a.txt && echo done'), undefined);
});

test('ACP rawInput/locations/kind/name normalize to argv/paths/toolKind and canonical toolTitle', () => {
  const read = { toolCallId: 'r1', title: 'Read /tmp/demo.txt', name: 'read', kind: 'read',
    rawInput: { path: '/tmp/demo.txt' }, locations: [{ path: '/tmp/demo.txt' }] };
  assert.deepEqual(normalizeAcpToolFacts(read), { toolKind: 'read', argv: ['/tmp/demo.txt'], paths: ['/tmp/demo.txt'], risk: 'low' });
  assert.equal(canonicalPermissionToolTitle(read.name, read.kind, normalizeAcpToolFacts(read).argv), 'read');

  const shell = { toolCallId: 's1', title: 'Bash(cat /tmp/demo.txt)', name: 'Bash', kind: 'execute',
    rawInput: { command: 'cat /tmp/demo.txt' }, locations: [{ path: '/tmp/demo.txt' }] };
  assert.deepEqual(normalizeAcpToolFacts(shell), { toolKind: 'read', argv: ['cat', '/tmp/demo.txt'], paths: ['/tmp/demo.txt'], risk: 'low' });
  assert.equal(canonicalPermissionToolTitle(shell.name, shell.kind, normalizeAcpToolFacts(shell).argv), 'cat');

  const legacy = { toolCallId: 'e1', title: 'Edit file', rawInput: { path: '/tmp/example' } };
  assert.equal(normalizeAcpToolFacts(legacy), undefined, 'relative path / no kind/name fails closed');
  assert.equal(canonicalPermissionToolTitle(undefined, undefined, undefined), undefined);

  const write = { toolCallId: 'w1', title: 'Edit /tmp/demo.txt', name: 'Edit', kind: 'edit',
    rawInput: { path: '/tmp/demo.txt' }, locations: [{ path: '/tmp/demo.txt' }] };
  assert.equal(normalizeAcpToolFacts(write).toolKind, 'write');
  assert.equal(canonicalPermissionToolTitle(write.name, write.kind, normalizeAcpToolFacts(write).argv), undefined);

  const traversal = { toolCallId: 't1', title: 'Read /tmp/../etc/passwd', name: 'read', kind: 'read',
    rawInput: { path: '/tmp/../etc/passwd' }, locations: [{ path: '/tmp/../etc/passwd' }] };
  assert.equal(normalizeAcpToolFacts(traversal), undefined, 'traversal paths fail closed');

  const chained = { toolCallId: 'c1', title: 'Bash(cat /tmp/a; rm -rf /tmp/b)', name: 'Bash', kind: 'execute',
    rawInput: { command: 'cat /tmp/a; rm -rf /tmp/b' }, locations: [{ path: '/tmp/a' }] };
  assert.equal(normalizeAcpToolFacts(chained), undefined, 'chained commands fail closed');

  const network = { toolCallId: 'n1', title: 'Fetch url', name: 'web_fetch', kind: 'fetch',
    rawInput: { url: 'https://example.com' }, locations: [{ path: '/tmp/demo.txt' }] };
  assert.equal(normalizeAcpToolFacts(network).toolKind, 'network');
  assert.equal(normalizeAcpToolFacts(network).risk, undefined);
});

test('native pre-execute arguments normalize only real read-only facts', () => {
  assert.deepEqual(normalizeNativeToolFacts('bash', { command: 'cat /tmp/demo.txt' }),
    { toolKind: 'read', argv: ['cat', '/tmp/demo.txt'], paths: ['/tmp/demo.txt'], risk: 'low' });
  assert.deepEqual(normalizeNativeToolFacts('read', { path: '/tmp/demo.txt' }),
    { toolKind: 'read', argv: ['/tmp/demo.txt'], paths: ['/tmp/demo.txt'], risk: 'low' });
  assert.equal(normalizeNativeToolFacts('bash', { command: 'cat /tmp/a; rm -rf /tmp/b' }), undefined);
  assert.equal(normalizeNativeToolFacts('bash', { command: 'npm install foo' }), undefined);
  assert.equal(normalizeNativeToolFacts('bash', { reason: 'cat /tmp/demo.txt' }), undefined);
  assert.equal(normalizeNativeToolFacts('read', { path: '/tmp/../etc/passwd' }), undefined);
});
