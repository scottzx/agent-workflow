import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createProcessRequest } from '../src/execution/process-request.js';
import { canonicalRoots, declaredReadOnlyPaths, evaluateReadOnlyPermission, type ReadOnlyPolicyConfig } from '../src/execution/readonly-policy.js';

const at = new Date('2026-12-22T00:00:00.000Z');
const base = { jobId: 'job-1', attemptId: 'attempt-1', sessionId: 'dsh-1' };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'acp-readonly-'));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  await mkdir(workspace);
  await mkdir(outside);
  await writeFile(join(workspace, 'a.md'), 'hello');
  await writeFile(join(outside, 'secret.md'), 'secret');
  await symlink(outside, join(workspace, 'escape'));
  return { root, workspace, outside, file: join(workspace, 'a.md'), secret: join(outside, 'secret.md') };
}

function request(paths: string[], more: Record<string, unknown> = {}) {
  return createProcessRequest({ ...base, kind: 'permission', toolTitle: 'cat', toolKind: 'read', argv: ['cat', ...paths], paths, risk: 'low', ...more }, at);
}

test('T2: policy is off by default and dry-run never changes the decision', async () => {
  const f = await fixture();
  const r = request([f.file]);
  assert.equal((await evaluateReadOnlyPermission(r, { enabled: false, dryRun: false, roots: [f.workspace] })).action, 'escalate');
  const dry = await evaluateReadOnlyPermission(r, { enabled: true, dryRun: true, roots: [f.workspace] });
  assert.equal(dry.action, 'dry_run');
  const allowed = await evaluateReadOnlyPermission(r, { enabled: true, dryRun: false, roots: [f.workspace] });
  assert.equal(allowed.action, 'allow');
  assert.deepEqual(allowed.decidedBy, { kind: 'policy' });
});

test('T2: paths must be inside a declared root, with symlink escapes refused', async () => {
  const f = await fixture();
  const config: ReadOnlyPolicyConfig = { enabled: true, dryRun: false, roots: [f.workspace] };
  assert.equal((await evaluateReadOnlyPermission(request([f.secret]), config)).action, 'escalate');
  assert.equal((await evaluateReadOnlyPermission(request([join(f.workspace, 'escape', 'secret.md')]), config)).action, 'escalate');
  assert.equal((await evaluateReadOnlyPermission(request([f.file]), { ...config, roots: [join(f.root, 'missing')] })).action, 'escalate');
  assert.equal((await evaluateReadOnlyPermission(request([f.file]), { ...config, roots: [] })).action, 'escalate');
  const extra = await canonicalRoots([f.outside]);
  assert.equal((await evaluateReadOnlyPermission(request([f.secret]), { ...config, roots: [f.workspace, ...extra] })).action, 'allow');
});

test('T2: only structured read-only tools with clean argv qualify; fail closed otherwise', async () => {
  const f = await fixture();
  const config: ReadOnlyPolicyConfig = { enabled: true, dryRun: false, roots: [f.workspace] };
  assert.equal((await evaluateReadOnlyPermission(request([f.file], { toolKind: 'write' }), config)).action, 'escalate');
  assert.equal((await evaluateReadOnlyPermission(request([f.file], { risk: 'high' }), config)).action, 'escalate');
  assert.equal((await evaluateReadOnlyPermission(request([f.file], { toolTitle: 'curl' }), config)).action, 'escalate');
  assert.equal((await evaluateReadOnlyPermission(request([f.file], { escalation: true }), config)).action, 'escalate');
  assert.equal((await evaluateReadOnlyPermission(request([f.file], { toolTitle: 'Bash', toolDetail: 'danger-full-access sandbox bypass' }), config)).action, 'escalate');
  assert.equal((await evaluateReadOnlyPermission(request([f.file], { argv: ['cat', '$(whoami)'] }), config)).action, 'escalate');
  assert.equal((await evaluateReadOnlyPermission(request([f.file], { argv: ['cat', f.file, ';', 'rm'] }), config)).action, 'escalate');
  assert.equal((await evaluateReadOnlyPermission(request([f.file], { argv: [] }), config)).action, 'escalate');
  assert.equal((await evaluateReadOnlyPermission(request([], { argv: ['cat'] }), config)).action, 'escalate');
  assert.equal((await evaluateReadOnlyPermission(request([f.file], { argv: ['cat', '../outside/secret.md'] }), config)).action, 'escalate');
  const question = createProcessRequest({ ...base, kind: 'question', questions: [{ id: '0', question: 'q' }] }, at);
  assert.equal((await evaluateReadOnlyPermission(question, config)).action, 'escalate');
});

test('T2: declared readOnlyPaths are extracted only from a valid shape', () => {
  assert.deepEqual(declaredReadOnlyPaths({ readOnlyPaths: ['/a', '/b', 7], preflight: { readOnlyPaths: ['/c'] } }), ['/a', '/b', '/c']);
  assert.deepEqual(declaredReadOnlyPaths({ readOnlyPaths: '/a' }), []);
  assert.deepEqual(declaredReadOnlyPaths({ readOnlyPaths: Array.from({ length: 65 }, () => '/a') }), []);
  assert.deepEqual(declaredReadOnlyPaths(undefined), []);
});

test('T2: canonicalisation resolves real paths and refuses traversal', async () => {
  const f = await fixture();
  const roots = await canonicalRoots([f.workspace, join(f.workspace, '..', 'workspace'), f.file, '/definitely/missing', 'relative']);
  assert.equal(roots.length, 2);
  assert.equal(roots.includes(await realpath(f.workspace)), true);
  assert.equal(roots.includes(await realpath(f.file)), true);
  assert.equal(roots.some(item => item !== resolve(item)), false);
});

test('MUST-2: write-like commands and flags cannot masquerade as a read', async () => {
  const f = await fixture();
  const config: ReadOnlyPolicyConfig = { enabled: true, dryRun: false, roots: [f.workspace] };
  const cases: Array<[string, string[]]> = [
    ['cat', ['rm', f.file]],                              // different command under a read tool title
    ['cat', ['cat', f.file, '&&', 'rm', '-rf', f.workspace]],
    ['sed', ['sed', '-i', 's/a/b/', f.file]],             // in-place edit
    ['find', ['find', f.workspace, '-delete']],           // destructive action
    ['find', ['find', f.workspace, '-exec', 'rm', '{}', ';']],
    ['rg', ['rg', '--pre', 'rm', 'x', f.workspace]],      // external preprocessor
    ['rg', ['rg', '--replace', 'x', 'y', f.workspace]],
    ['cat', ['cat', '--output', f.file]],                 // unknown flag
  ];
  for (const [tool, argv] of cases) {
    const req = createProcessRequest({ ...base, kind: 'permission', toolTitle: tool, toolKind: 'read', argv, paths: [f.file], risk: 'low' }, at);
    const decision = await evaluateReadOnlyPermission(req, config);
    assert.equal(decision.action, 'escalate', `${tool} ${argv.join(' ')} must not auto-allow`);
  }
  // A legitimate read of the same file is still allowed.
  assert.equal((await evaluateReadOnlyPermission(request([f.file]), config)).action, 'allow');
});

test('MUST-2: native read tools carry paths only, not a command with flags', async () => {
  const f = await fixture();
  const config: ReadOnlyPolicyConfig = { enabled: true, dryRun: false, roots: [f.workspace] };
  const native = createProcessRequest({ ...base, kind: 'permission', toolTitle: 'read', toolKind: 'read', argv: [f.file], paths: [f.file], risk: 'low' }, at);
  assert.equal((await evaluateReadOnlyPermission(native, config)).action, 'allow');
  const withFlag = createProcessRequest({ ...base, kind: 'permission', toolTitle: 'read', toolKind: 'read', argv: ['-i', f.file], paths: [f.file], risk: 'low' }, at);
  assert.equal((await evaluateReadOnlyPermission(withFlag, config)).action, 'escalate');
});

test('MUST-2: allowlisted command heads remain auto-allowable', async () => {
  const f = await fixture();
  const config: ReadOnlyPolicyConfig = { enabled: true, dryRun: false, roots: [f.workspace] };
  const allowed: Array<[string, string[]]> = [
    ['cat', ['cat', f.file]],
    ['sed', ['sed', '-n', '1,10p', f.file]],
    ['git', ['git', 'show', 'HEAD', '--', f.file]],
    ['read', [f.file]],
  ];
  for (const [toolTitle, argv] of allowed) {
    const req = createProcessRequest({ ...base, kind: 'permission', toolTitle, toolKind: 'read', argv, paths: [f.file], risk: 'low' }, at);
    assert.equal((await evaluateReadOnlyPermission(req, config)).action, 'allow', `${toolTitle} should be allowed`);
  }
});
