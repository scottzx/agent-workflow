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
    ['git', ['git', 'show', 'HEAD']],
    ['git', ['git', 'show', '--', f.file]],
    ['git', ['git', 'status', '--short']],
    ['read', [f.file]],
  ];
  for (const [toolTitle, argv] of allowed) {
    const req = createProcessRequest({ ...base, kind: 'permission', toolTitle, toolKind: 'read', argv, paths: [f.file], risk: 'low' }, at);
    assert.equal((await evaluateReadOnlyPermission(req, config)).action, 'allow', `${toolTitle} should be allowed`);
  }
});

test('MUST-2 (CR2): a bare file name after a pattern flag is never an opaque pattern', async () => {
  const f = await fixture();
  const config: ReadOnlyPolicyConfig = { enabled: true, dryRun: false, roots: [f.workspace] };
  // The CR reproducer: `grep -e TZif localtime` — the pattern is consumed by `-e`, so the
  // following bare file name is a FILE operand and must be declared. A symlink inside the
  // root that points outside it must never be auto-allowed.
  const link = join(f.workspace, 'localtime');
  const outside = join(f.root, 'outside-target.md');
  await writeFile(outside, 'outside');
  await symlink(outside, link);
  const repro = createProcessRequest({ ...base, kind: 'permission', toolTitle: 'grep', toolKind: 'read',
    argv: ['grep', '-e', 'TZif', 'localtime'], paths: [join(f.workspace, 'hosts')], risk: 'low' }, at);
  assert.equal((await evaluateReadOnlyPermission(repro, config)).action, 'escalate',
    'grep -e <pattern> <undeclared file> must not auto-allow');
  // The same shape with the file DECLARED still needs the real path inside a root.
  const declaredLink = createProcessRequest({ ...base, kind: 'permission', toolTitle: 'grep', toolKind: 'read',
    argv: ['grep', '-e', 'TZif', link], paths: [link], risk: 'low' }, at);
  assert.equal((await evaluateReadOnlyPermission(declaredLink, config)).action, 'escalate',
    'a declared symlink pointing outside the root must not auto-allow');
  // A declared, in-root file with the same command shape is allowed.
  const ok = createProcessRequest({ ...base, kind: 'permission', toolTitle: 'grep', toolKind: 'read',
    argv: ['grep', '-e', 'TZif', f.file], paths: [f.file], risk: 'low' }, at);
  assert.equal((await evaluateReadOnlyPermission(ok, config)).action, 'allow');
});

test('MUST-2 (CR2): a bare file name is a file operand for every file-taking command', async () => {
  const f = await fixture();
  const config: ReadOnlyPolicyConfig = { enabled: true, dryRun: false, roots: [f.workspace] };
  const cases: Array<[string, string[]]> = [
    ['cat', ['cat', 'a.md']],
    ['ls', ['ls', 'sub']],
    ['head', ['head', 'a.md']],
    ['tail', ['tail', 'a.md']],
    ['wc', ['wc', 'a.md']],
    ['find', ['find', 'sub']],
    ['grep', ['grep', 'pattern', 'a.md']],
    ['rg', ['rg', 'pattern', 'a.md']],
  ];
  for (const [toolTitle, argv] of cases) {
    const req = createProcessRequest({ ...base, kind: 'permission', toolTitle, toolKind: 'read', argv, paths: [f.file], risk: 'low' }, at);
    assert.equal((await evaluateReadOnlyPermission(req, config)).action, 'escalate',
      `${toolTitle} ${argv.join(' ')} reads an undeclared bare file name`);
  }
});

test('MUST-2-A (CR3): a path-like token in the pattern/script slot never shifts roles', async () => {
  const f = await fixture();
  const config: ReadOnlyPolicyConfig = { enabled: true, dryRun: false, roots: [f.workspace] };
  // The first positional of grep/rg is the PATTERN, not a file. A path-like token there
  // must be refused outright; it must not be treated as a file operand so the following
  // bare file name becomes the pattern.
  const cases: Array<[string, string[]]> = [
    ['grep', ['grep', f.file, 'localtime']],
    ['rg', ['rg', f.file, 'localtime']],
    ['sed', ['sed', '-n', f.file, '1p']],
  ];
  for (const [toolTitle, argv] of cases) {
    const req = createProcessRequest({ ...base, kind: 'permission', toolTitle, toolKind: 'read',
      argv, paths: [f.file], risk: 'low' }, at);
    const decision = await evaluateReadOnlyPermission(req, config);
    assert.equal(decision.action, 'escalate', `${toolTitle} ${argv.join(' ')} must not auto-allow`);
    assert.equal(decision.action === 'escalate' ? decision.reason : undefined, 'opaque_slot_looks_like_path',
      `${toolTitle} ${argv.join(' ')} reason`);
  }
});

test('MUST-2-B (CR3): tokens after `--` are file operands, never flags or pattern flags', async () => {
  const f = await fixture();
  const config: ReadOnlyPolicyConfig = { enabled: true, dryRun: false, roots: [f.workspace] };
  const cases: Array<[string, string[]]> = [
    ['grep', ['grep', '--', '-e', 'localtime', f.file]],
    ['grep', ['grep', '--', '--regexp', 'x', f.file]],
    ['cat', ['cat', '--', '-n', f.file]],
  ];
  for (const [toolTitle, argv] of cases) {
    const req = createProcessRequest({ ...base, kind: 'permission', toolTitle, toolKind: 'read',
      argv, paths: [f.file], risk: 'low' }, at);
    const decision = await evaluateReadOnlyPermission(req, config);
    assert.equal(decision.action, 'escalate', `${toolTitle} ${argv.join(' ')} must not auto-allow`);
    assert.equal(decision.action === 'escalate' ? decision.reason : undefined, 'argv_path_not_declared',
      `${toolTitle} ${argv.join(' ')} reason`);
  }
});

test('MUST-1 (CR4): a `-` token after the first positional operand is refused', async () => {
  const f = await fixture();
  const config: ReadOnlyPolicyConfig = { enabled: true, dryRun: false, roots: [f.workspace] };
  const cases: Array<[string, string[]]> = [
    ['cat', ['cat', f.file, '-n']],
    ['ls', ['ls', f.file, '-l']],
    ['wc', ['wc', f.file, '-l']],
    ['head', ['head', f.file, '-n', '1']],
    ['tail', ['tail', f.file, '-n', '1']],
    ['sed', ['sed', '-n', '1p', f.file, '-n']],
  ];
  for (const [toolTitle, argv] of cases) {
    const req = createProcessRequest({ ...base, kind: 'permission', toolTitle, toolKind: 'read',
      argv, paths: [f.file], risk: 'low' }, at);
    const decision = await evaluateReadOnlyPermission(req, config);
    assert.equal(decision.action, 'escalate', `${toolTitle} ${argv.join(' ')} must not auto-allow`);
    assert.equal(decision.action === 'escalate' ? decision.reason : undefined, 'flag_after_positional_not_allowed');
  }
});

test('MUST-2 (CR4): a second `--` or a `--` after an operand is a file operand, not a separator', async () => {
  const f = await fixture();
  const config: ReadOnlyPolicyConfig = { enabled: true, dryRun: false, roots: [f.workspace] };
  const afterOperand = createProcessRequest({ ...base, kind: 'permission', toolTitle: 'cat', toolKind: 'read',
    argv: ['cat', f.file, '--'], paths: [f.file], risk: 'low' }, at);
  const afterSeparator = createProcessRequest({ ...base, kind: 'permission', toolTitle: 'cat', toolKind: 'read',
    argv: ['cat', '--', f.file, '--'], paths: [f.file], risk: 'low' }, at);
  const first = await evaluateReadOnlyPermission(afterOperand, config);
  const second = await evaluateReadOnlyPermission(afterSeparator, config);
  assert.equal(first.action, 'escalate');
  assert.equal(first.action === 'escalate' ? first.reason : undefined, 'flag_after_positional_not_allowed');
  assert.equal(second.action, 'escalate');
  assert.equal(second.action === 'escalate' ? second.reason : undefined, 'argv_path_not_declared');
});

test('S1 (CR4): sed without a file operand fails closed instead of reading stdin', async () => {
  const f = await fixture();
  const config: ReadOnlyPolicyConfig = { enabled: true, dryRun: false, roots: [f.workspace] };
  const req = createProcessRequest({ ...base, kind: 'permission', toolTitle: 'sed', toolKind: 'read',
    argv: ['sed', '-n', '1p'], paths: [f.file], risk: 'low' }, at);
  const decision = await evaluateReadOnlyPermission(req, config);
  assert.equal(decision.action, 'escalate');
  assert.equal(decision.action === 'escalate' ? decision.reason : undefined, 'file_operand_missing');
});
