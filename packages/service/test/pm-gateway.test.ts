/**
 * Phase 1B (`pm-1b-gateway-cli`) gateway integration tests:
 * - /manifest stays byte-exact (252,716 bytes) and omits all private pm_* RPCs
 * - 4 private pm_scope_* RPCs enforce x-1agents-superagent-token (403 without/wrong token)
 * - Worktree isolation restoration (`resolveWorktreeOriginalCwd`) without discoverGitRoot()
 * - Private pm_issue / pm_pr enforce §7.4 action-level permissions from SessionCapabilities
 * - Deterministic HTTP 4xx mapping for PmError codes
 * - AsyncTodo loose coupling: #N -> iss_* normalization (fail-closed), contractDigest stability,
 *   todo(list) default <= 3 PR summary projection (omitted when empty or includePrs: false),
 *   and PR approve/merge never mutating AsyncTodo state
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  buildGatewayServiceManifest,
  REMOTE_AGENT_METHODS,
  serveA2AGateway,
  type A2AGatewayConfig,
} from '../src/a2a/gateway.js';
import { resolveWorktreeOriginalCwdFromMappings } from '../src/a2a/pm-gateway.js';

const SUPERAGENT_TOKEN = 'test-superagent-pm-token';
const MANIFEST_EXPECTED_BYTES = 252_716;
const PRIVATE_PM_METHODS = [
  'pm_scope_register',
  'pm_scope_update',
  'pm_scope_archive',
  'pm_scope_list',
  'pm_issue',
  'pm_pr',
] as const;

function sessionHostStub() {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/api/session/prompt') {
        res.writeHead(404);
        res.end();
        return;
      }
      const body = JSON.parse(raw) as { rpcId?: string };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'server-response',
        rpcId: body.rpcId ?? 'stub',
        result: { ok: true, value: { accepted: true } },
      }));
    });
  });
  return server;
}

async function setupFixture(t: TestContext) {
  const prevToken = process.env.ONEAGENTS_SUPERAGENT_TOKEN;
  process.env.ONEAGENTS_SUPERAGENT_TOKEN = SUPERAGENT_TOKEN;
  t.after(() => {
    if (prevToken === undefined) delete process.env.ONEAGENTS_SUPERAGENT_TOKEN;
    else process.env.ONEAGENTS_SUPERAGENT_TOKEN = prevToken;
  });

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pm-gw-')));
  const projRoot = join(root, 'proj');
  const childDir = join(projRoot, 'frontend');
  const otherDir = join(root, 'other');
  mkdirSync(childDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });

  const host = sessionHostStub();
  await new Promise<void>(resolve => host.listen(0, '127.0.0.1', resolve));
  const hostAddr = host.address();
  assert.ok(hostAddr && typeof hostAddr !== 'string');
  const hostUrl = `http://127.0.0.1:${hostAddr.port}`;

  const stateDir = join(root, 'gateway');
  const config: A2AGatewayConfig = {
    stateDirectory: stateDir,
    port: 0,
    storageBackend: 'json',
    remotes: {},
    sessionHosts: {
      dsh: { kind: 'dsh', url: hostUrl, timeoutMs: 2000 },
    },
    pollIntervalMs: 60_000,
  };
  const served = await serveA2AGateway(config, { report: false });
  t.after(async () => {
    try { await served.close(); } catch { /* already closed */ }
    await new Promise<void>(resolve => { host.close(() => resolve()); host.closeAllConnections(); });
    rmSync(root, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${served.port}`;
  async function invoke(method: string, params: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${baseUrl}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ method, params }),
    });
    return { status: res.status, body: await res.json() as Record<string, any> };
  }

  async function declareCap(
    originSessionId: string,
    capabilities: { pm: boolean; resident: boolean; homeCwd: string; roleKind?: string; roleId?: string },
  ) {
    const res = await invoke(
      'session_capability_declare',
      { originSessionId, host: 'dsh', sessionId: `host-${originSessionId}`, capabilities },
      { 'x-1agents-superagent-token': SUPERAGENT_TOKEN },
    );
    assert.equal(res.status, 200, `declareCap failed: ${JSON.stringify(res.body)}`);
  }

  const saHeaders = { 'x-1agents-superagent-token': SUPERAGENT_TOKEN };
  return { root, projRoot, childDir, otherDir, stateDir, served, baseUrl, invoke, declareCap, saHeaders };
}

test('manifest stays byte-exact (252,716 bytes) and excludes all private pm_* RPCs', () => {
  const manifest = buildGatewayServiceManifest(36814);
  const bytes = Buffer.byteLength(JSON.stringify(manifest), 'utf8');
  assert.equal(bytes, MANIFEST_EXPECTED_BYTES);

  const remoteKeys = new Set(Object.keys(REMOTE_AGENT_METHODS));
  const localOnlyKeys = new Set(manifest.metadata.local_only_methods);
  for (const name of PRIVATE_PM_METHODS) {
    assert.equal(remoteKeys.has(name), false, `${name} must not be in REMOTE_AGENT_METHODS`);
    assert.equal(localOnlyKeys.has(name), false, `${name} must not be in metadata.local_only_methods`);
    assert.equal(manifest.capabilities.includes(name), false, `${name} must not be in capabilities`);
    assert.equal(Object.hasOwn(manifest.methods ?? {}, name), false, `${name} must not be in methods`);
  }
});

test('pm_scope_* RPCs require x-1agents-superagent-token (403 on missing/wrong) and audit originSessionId', async t => {
  const f = await setupFixture(t);

  // Missing and wrong token -> 403 superagent_capability_auth_required for all 4 methods.
  const calls: Array<[string, Record<string, unknown>]> = [
    ['pm_scope_register', { scopeRoot: f.projRoot }],
    ['pm_scope_update', { scopeRoot: f.projRoot, label: 'renamed' }],
    ['pm_scope_archive', { scopeRoot: f.projRoot, reason: 'done' }],
    ['pm_scope_list', {}],
  ];
  for (const [method, params] of calls) {
    const missing = await f.invoke(method, params);
    assert.equal(missing.status, 403, `${method} without token must return 403`);
    assert.equal(missing.body.error, 'superagent_capability_auth_required');

    const wrong = await f.invoke(method, params, { 'x-1agents-superagent-token': 'wrong-token' });
    assert.equal(wrong.status, 403, `${method} with wrong token must return 403`);
    assert.equal(wrong.body.error, 'superagent_capability_auth_required');
  }

  // With valid token -> register, update, list, archive succeed and audit originSessionId.
  const reg = await f.invoke('pm_scope_register', {
    scopeRoot: f.projRoot,
    label: 'root-proj',
    roleId: 'role-pm-root',
    originSessionId: 'sa-origin-1',
  }, f.saHeaders);
  assert.equal(reg.status, 200);
  assert.equal(reg.body.scopeRoot, f.projRoot);
  assert.equal(reg.body.roleId, 'role-pm-root');
  assert.equal(reg.body.status, 'active');

  const regChild = await f.invoke('pm_scope_register', {
    scopeRoot: f.childDir,
    label: 'frontend',
    roleId: 'role-pm-frontend',
    originSessionId: 'sa-origin-1',
  }, f.saHeaders);
  assert.equal(regChild.status, 200);
  assert.equal(regChild.body.parentScopeRoot, f.projRoot);

  const upd = await f.invoke('pm_scope_update', {
    scopeRoot: f.childDir,
    label: 'frontend-web',
    originSessionId: 'sa-origin-2',
  }, f.saHeaders);
  assert.equal(upd.status, 200);
  assert.equal(upd.body.label, 'frontend-web');

  const list = await f.invoke('pm_scope_list', {
    rootScope: f.projRoot,
    originSessionId: 'sa-origin-2',
  }, f.saHeaders);
  assert.equal(list.status, 200);
  assert.equal(Array.isArray(list.body), true);
  assert.equal(list.body.length, 2);

  // Verify audit actorId recorded in pm_events.
  const svc = await f.served.gateway.pm.getService();
  const eventRows = svc.db.all(`SELECT event_type, actor_id FROM pm_events ORDER BY event_id ASC`);
  assert.ok(eventRows.some(r => r.event_type === 'pm.scope.registered' && r.actor_id === 'sa-origin-1'));
  assert.ok(eventRows.some(r => r.event_type === 'pm.scope.updated' && r.actor_id === 'sa-origin-2'));

  // Cycle in scope update -> deterministic 409 PM_LINK_CYCLE.
  const cycle = await f.invoke('pm_scope_update', {
    scopeRoot: f.projRoot,
    parentScopeRoot: f.childDir,
  }, f.saHeaders);
  assert.equal(cycle.status, 409);
  assert.equal(cycle.body.error, 'PM_LINK_CYCLE');
  assert.equal(cycle.body.retryable, false);

  const arch = await f.invoke('pm_scope_archive', {
    scopeRoot: f.childDir,
    reason: 'retired',
    originSessionId: 'sa-origin-3',
  }, f.saHeaders);
  assert.equal(arch.status, 200);
  assert.equal(arch.body.status, 'archived');
});

test('pm_issue and pm_pr enforce §7.4 role permissions and map PmError deterministically to 4xx', async t => {
  const f = await setupFixture(t);

  await f.invoke('pm_scope_register', { scopeRoot: f.projRoot, label: 'proj', roleId: 'pm-root' }, f.saHeaders);
  await f.invoke('pm_scope_register', { scopeRoot: f.childDir, label: 'fe', roleId: 'pm-fe' }, f.saHeaders);

  await f.declareCap('sess-root-pm', { pm: true, resident: true, homeCwd: f.projRoot, roleKind: 'pm', roleId: 'pm-root' });
  await f.declareCap('sess-fe-pm', { pm: true, resident: true, homeCwd: f.childDir, roleKind: 'pm', roleId: 'pm-fe' });
  await f.declareCap('sess-wrong-pm', { pm: true, resident: true, homeCwd: f.projRoot, roleKind: 'pm', roleId: 'pm-impostor' });
  await f.declareCap('sess-alice', { pm: true, resident: true, homeCwd: f.projRoot, roleKind: 'alice', roleId: 'alice-0' });
  await f.declareCap('sess-bob', { pm: false, resident: true, homeCwd: f.projRoot, roleKind: 'bob', roleId: 'bob-0' });
  await f.declareCap('sess-spec', { pm: false, resident: true, homeCwd: f.childDir, roleKind: 'specialist', roleId: 'spec-fe' });

  // Unregistered cwd -> 400 PM_SCOPE_UNREGISTERED.
  const unreg = await f.invoke('pm_issue', { originSessionId: 'sess-interactive', action: 'list', cwd: f.otherDir });
  assert.equal(unreg.status, 400);
  assert.equal(unreg.body.error, 'PM_SCOPE_UNREGISTERED');

  // Caller-supplied identity field -> 403 PM_ROLE_FORBIDDEN.
  const forged = await f.invoke('pm_issue', {
    originSessionId: 'sess-root-pm',
    action: 'create',
    title: 'Spoof attempt',
    authorKind: 'person',
  });
  assert.equal(forged.status, 403);
  assert.equal(forged.body.error, 'PM_ROLE_FORBIDDEN');

  // Over-limit summary -> 413 PM_SUMMARY_TOO_LARGE.
  const tooLong = await f.invoke('pm_pr', {
    originSessionId: 'sess-fe-pm',
    action: 'open',
    kind: 'report',
    title: 'Too long summary',
    summary: 'a'.repeat(401),
    payload: { report: { reportPaths: ['docs/a.md'] } },
  });
  assert.equal(tooLong.status, 413);
  assert.equal(tooLong.body.error, 'PM_SUMMARY_TOO_LARGE');

  // Bob is read-only.
  const bobWrite = await f.invoke('pm_issue', { originSessionId: 'sess-bob', action: 'create', title: 'Bob write' });
  assert.equal(bobWrite.status, 403);
  assert.equal(bobWrite.body.error, 'PM_ROLE_FORBIDDEN');

  // Mismatched PM roleId cannot write own scope.
  const wrongPm = await f.invoke('pm_issue', { originSessionId: 'sess-wrong-pm', action: 'create', title: 'Wrong role' });
  assert.equal(wrongPm.status, 403);
  assert.equal(wrongPm.body.error, 'PM_SCOPE_FORBIDDEN');

  // Child PM creates an issue and opens a PR.
  const feIssue = await f.invoke('pm_issue', {
    originSessionId: 'sess-fe-pm',
    action: 'create',
    title: 'Build login form',
    kind: 'task',
  });
  assert.equal(feIssue.status, 200);
  const feIssueId = feIssue.body.issueId as string;

  const fePr = await f.invoke('pm_pr', {
    originSessionId: 'sess-fe-pm',
    action: 'open',
    kind: 'report',
    title: 'Login UX proposal',
    summary: 'Completed UX spec and validated flow.',
    closesIssues: [feIssueId],
    payload: { report: { reportPaths: ['docs/login.md'] } },
  });
  assert.equal(fePr.status, 200);
  const fePrId = fePr.body.prId as string;

  // Alice can review, cannot merge.
  const aliceReview = await f.invoke('pm_pr', {
    originSessionId: 'sess-alice',
    action: 'review',
    prId: fePrId,
    verdict: 'comment',
    summary: 'Looks crisp.',
  });
  assert.equal(aliceReview.status, 200);
  const aliceMerge = await f.invoke('pm_pr', {
    originSessionId: 'sess-alice',
    action: 'merge',
    prId: fePrId,
    expectedRevision: 1,
    summary: 'Nope',
  });
  assert.equal(aliceMerge.status, 403);
  assert.equal(aliceMerge.body.error, 'PM_ROLE_FORBIDDEN');

  // Specialist cannot approve/merge/close.
  const specMerge = await f.invoke('pm_pr', {
    originSessionId: 'sess-spec',
    action: 'merge',
    prId: fePrId,
    expectedRevision: 1,
    summary: 'Nope',
  });
  assert.equal(specMerge.status, 403);
  assert.equal(specMerge.body.error, 'PM_ROLE_FORBIDDEN');

  // Parent PM can review descendant PR, cannot merge descendant PR.
  const rootReview = await f.invoke('pm_pr', {
    originSessionId: 'sess-root-pm',
    action: 'review',
    prId: fePrId,
    verdict: 'approve',
    expectedRevision: 1,
    summary: 'Approved at parent level.',
  });
  assert.equal(rootReview.status, 200);
  const rootMerge = await f.invoke('pm_pr', {
    originSessionId: 'sess-root-pm',
    action: 'merge',
    prId: fePrId,
    expectedRevision: 1,
    summary: 'Cannot merge child scope',
  });
  assert.equal(rootMerge.status, 403);
  assert.equal(rootMerge.body.error, 'PM_SCOPE_FORBIDDEN');

  // Revision mismatch -> 409 PM_REVISION_CONFLICT.
  const staleMerge = await f.invoke('pm_pr', {
    originSessionId: 'sess-fe-pm',
    action: 'merge',
    prId: fePrId,
    expectedRevision: 99,
    summary: 'Wrong rev',
  });
  assert.equal(staleMerge.status, 409);
  assert.equal(staleMerge.body.error, 'PM_REVISION_CONFLICT');

  // Missing issue -> 404 PM_NOT_FOUND.
  const missing = await f.invoke('pm_issue', {
    originSessionId: 'sess-fe-pm',
    action: 'get',
    issueId: 'iss_00000000000000000000000000',
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, 'PM_NOT_FOUND');

  // Child PM merges its own PR -> 200.
  const okMerge = await f.invoke('pm_pr', {
    originSessionId: 'sess-fe-pm',
    action: 'merge',
    prId: fePrId,
    expectedRevision: 1,
    summary: 'Merged by owning PM.',
  });
  assert.equal(okMerge.status, 200);
  assert.equal(okMerge.body.state, 'merged');
});

test('AsyncTodo normalizes #N issueId fail-closed, projects <=3 PR summaries read-only, and PR approve/merge never alters Todo state', async t => {
  const f = await setupFixture(t);

  // Before PM index exists: iss_* passes through and async_todo_list creates NO pm-index.sqlite file.
  const preUpsert = await f.invoke('async_todo_upsert', {
    originSessionId: 'sess-no-pm',
    items: [{ todoId: 't-global', title: 'Global ref', goal: 'Keep existing iss_* compatible', issueId: 'iss_legacy123' }],
  });
  assert.equal(preUpsert.status, 200);
  assert.equal(preUpsert.body.items[0].issueId, 'iss_legacy123');
  const preList = await f.invoke('async_todo_list', { originSessionId: 'sess-no-pm' });
  assert.equal(preList.status, 200);
  assert.equal(Object.hasOwn(preList.body.items[0], 'prs'), false, 'prs must be omitted when no PRs match');
  assert.equal(existsSync(join(f.stateDir, 'pm-index.sqlite')), false, 'async_todo_list must not lazily create pm-index.sqlite');

  // Fail-closed when resolving #1 before PM index / scope exists.
  const failNoIndex = await f.invoke('async_todo_upsert', {
    originSessionId: 'sess-no-pm',
    cwd: f.projRoot,
    items: [{ todoId: 't-bad', title: 'Bad ref', goal: 'Should fail closed cleanly', issueId: '#1' }],
  });
  assert.equal(failNoIndex.status, 400);

  // Register scope and create an issue.
  await f.invoke('pm_scope_register', { scopeRoot: f.projRoot, label: 'proj', roleId: 'pm-proj' }, f.saHeaders);
  await f.declareCap('sess-pm', { pm: true, resident: true, homeCwd: f.projRoot, roleKind: 'pm', roleId: 'pm-proj' });

  const issue = await f.invoke('pm_issue', {
    originSessionId: 'sess-pm',
    action: 'create',
    title: 'Wire AsyncTodo projection',
    kind: 'requirement',
  });
  assert.equal(issue.status, 200);
  const issueId = issue.body.issueId as string;

  // Missing issue short ref -> fail-closed 400.
  const failMissing = await f.invoke('async_todo_upsert', {
    originSessionId: 'sess-pm',
    items: [{ todoId: 't-miss', title: 'Missing issue', goal: 'Should fail closed on missing ref', issueId: '#999' }],
  });
  assert.equal(failMissing.status, 400);

  // Baseline todo without issueId to compare contractDigest.
  const baseTodo = await f.invoke('async_todo_upsert', {
    originSessionId: 'sess-pm',
    items: [{ todoId: 't-proj', title: 'Deliver feature', goal: 'Deliver PM projection feature end to end' }],
  });
  assert.equal(baseTodo.status, 200);
  const baseDigest = baseTodo.body.items[0].contractDigest as string;

  // Upsert with local `#1` -> normalized to global `iss_*` without altering `contractDigest`.
  const normalizedTodo = await f.invoke('async_todo_upsert', {
    originSessionId: 'sess-pm',
    items: [{ todoId: 't-proj', title: 'Deliver feature', goal: 'Deliver PM projection feature end to end', issueId: '#1' }],
  });
  assert.equal(normalizedTodo.status, 200);
  assert.equal(normalizedTodo.body.items[0].issueId, issueId);
  assert.equal(normalizedTodo.body.items[0].contractDigest, baseDigest);

  // Open 4 PRs linked to `t-proj`.
  const prIds: string[] = [];
  for (let i = 1; i <= 4; i += 1) {
    const opened = await f.invoke('pm_pr', {
      originSessionId: 'sess-pm',
      action: 'open',
      kind: 'report',
      todoId: 't-proj',
      title: `Proposal ${i}`,
      summary: `Summary ${i}`,
      payload: { report: { reportPaths: [`docs/p${i}.md`] } },
    });
    assert.equal(opened.status, 200);
    prIds.push(opened.body.prId as string);
  }

  // Approve and merge the latest PR — must NOT alter Todo lifecycle/terminalReason.
  const latestPrId = prIds[3]!;
  const approved = await f.invoke('pm_pr', {
    originSessionId: 'sess-pm',
    action: 'review',
    prId: latestPrId,
    verdict: 'approve',
    expectedRevision: 1,
    summary: 'Approved latest proposal.',
  });
  assert.equal(approved.status, 200);
  const merged = await f.invoke('pm_pr', {
    originSessionId: 'sess-pm',
    action: 'merge',
    prId: latestPrId,
    expectedRevision: 1,
    summary: 'Merged latest proposal.',
  });
  assert.equal(merged.status, 200);
  assert.equal(merged.body.state, 'merged');

  // Default todo(list) projects at most 3 latest PR summaries (most recent first).
  const listed = await f.invoke('async_todo_list', { originSessionId: 'sess-pm' });
  assert.equal(listed.status, 200);
  const todoRow = listed.body.items.find((item: any) => item.todoId === 't-proj');
  assert.ok(todoRow);
  assert.equal(todoRow.lifecycle, 'active', 'PR approve/merge must never mutate AsyncTodo lifecycle');
  assert.equal(todoRow.terminalReason, undefined, 'PR approve/merge must never set AsyncTodo terminalReason');
  assert.equal(Array.isArray(todoRow.prs), true);
  assert.equal(todoRow.prs.length, 3, 'default projection caps prs[] at 3');
  assert.equal(todoRow.prs[0].prId, latestPrId);
  assert.equal(todoRow.prs[0].state, 'merged');
  assert.equal(todoRow.prs[0].latestVerdict, 'approve');
  assert.equal(typeof todoRow.prs[0].filePath, 'string');
  assert.equal(todoRow.prs[0].shortRef, '!4');

  // includePrs: false omits prs[] completely.
  const omitted = await f.invoke('async_todo_list', { originSessionId: 'sess-pm', includePrs: false });
  assert.equal(omitted.status, 200);
  const omittedRow = omitted.body.items.find((item: any) => item.todoId === 't-proj');
  assert.equal(Object.hasOwn(omittedRow, 'prs'), false);
});

test('worktree isolation mapping restores originalCwd cleanly without inspecting .git', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pm-wt-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const orig = join(root, 'repo/frontend');
  const wt = join(root, 'worktrees/tok-1');
  mkdirSync(join(orig, 'src'), { recursive: true });
  mkdirSync(join(wt, 'src'), { recursive: true });

  const resolved = resolveWorktreeOriginalCwdFromMappings(join(wt, 'src'), [
    { worktreePath: wt, originalCwd: orig, status: 'active' },
  ]);
  assert.equal(resolved, path.join(orig, 'src'));

  // Removed worktree record is ignored.
  const ignored = resolveWorktreeOriginalCwdFromMappings(join(wt, 'src'), [
    { worktreePath: wt, originalCwd: orig, status: 'removed' },
  ]);
  assert.equal(ignored, undefined);
});
