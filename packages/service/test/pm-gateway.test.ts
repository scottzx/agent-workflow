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
import { buildGatewayServiceManifest, REMOTE_AGENT_METHODS, serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AApprovalMcpHandler } from '../src/a2a/approval-mcp.js';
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

  // N1: awaiting_manual_merge worktree mapping is still restored.
  const awaiting = resolveWorktreeOriginalCwdFromMappings(join(wt, 'src'), [
    { worktreePath: wt, originalCwd: orig, status: 'awaiting_manual_merge' },
  ]);
  assert.equal(awaiting, path.join(orig, 'src'));
});

test('M2, M3, M4: worker scope anchored to dispatchedCwd, identity resolved from ledger (cold/CR/alias), and PM Todo->Worker PR->todo(list) closed loop', async t => {
  const f = await setupFixture(t);
  await f.invoke('pm_scope_register', { scopeRoot: f.projRoot, label: 'proj', roleId: 'pm-root' }, f.saHeaders);
  await f.invoke('pm_scope_register', { scopeRoot: f.childDir, label: 'fe', roleId: 'pm-fe' }, f.saHeaders);
  await f.declareCap('sess-root-pm', { pm: true, resident: true, homeCwd: f.projRoot, roleKind: 'pm', roleId: 'pm-root' });
  await f.declareCap('sess-fe-pm', { pm: true, resident: true, homeCwd: f.childDir, roleKind: 'pm', roleId: 'pm-fe' });

  // Create root issue and child issue.
  const rootIss = await f.invoke('pm_issue', { originSessionId: 'sess-root-pm', action: 'create', title: 'Root secret' });
  assert.equal(rootIss.status, 200);
  const feIss = await f.invoke('pm_issue', { originSessionId: 'sess-fe-pm', action: 'create', title: 'FE task' });
  assert.equal(feIss.status, 200);

  // PM creates an AsyncTodo in its own session.
  const todoRes = await f.invoke('async_todo_upsert', {
    originSessionId: 'sess-fe-pm',
    items: [{ todoId: 'todo-fe-1', title: 'Implement login', goal: 'Implement login screen and submit PR' }],
  });
  assert.equal(todoRes.status, 200);

  // Seed persisted ledger job/attempt for a Worker bound to todo-fe-1 and dispatched to childDir.
  // Deliberately omit any entry in gateway.state.jobs to simulate a cold/archived/restarted state!
  const gw = f.served.gateway as any;
  const workerPrepared = gw.ledger.prepare({
    originSessionId: 'sess-fe-pm',
    targetId: 'host:stub',
    clientRequestId: 'cr1-worker-1',
    input: { prompt: 'Work on login', cwd: f.childDir },
    requestDigestInput: { prompt: 'Work on login', cwd: f.childDir },
    targetSnapshot: { targetId: 'host:stub', cwd: f.childDir, binding: { cwd: f.childDir } },
    operation: 'submit',
  });
  gw.ledger.markDispatching(workerPrepared.attempt.attemptId);
  gw.ledger.accept(workerPrepared.attempt.attemptId, {
    remote: 'stub',
    taskId: 'task-w-1',
    sessionId: 'sess-cold-worker',
  });
  // Attach asyncTodoId directly on persisted job/attempt for closed-loop test.
  gw.ledger.state.jobs[workerPrepared.job.jobId].asyncTodoId = 'todo-fe-1';
  gw.ledger.state.attempts[workerPrepared.attempt.attemptId].asyncTodoId = 'todo-fe-1';

  // Register an alias pointing to the worker session and verify alias lookup works.
  const aliasRes = await f.invoke('session_alias_register', {
    originSessionId: 'sess-cold-worker',
    aliases: ['sess-cold-worker-alias'],
  });
  assert.equal(aliasRes.status, 200);

  // M2: Child worker passing root cwd `/proj` to escape its dispatched scope -> 403 PM_SCOPE_FORBIDDEN.
  const escapeList = await f.invoke('pm_issue', {
    originSessionId: 'sess-cold-worker',
    action: 'list',
    cwd: f.projRoot,
  });
  assert.equal(escapeList.status, 403);
  assert.equal(escapeList.body.error, 'PM_SCOPE_FORBIDDEN');

  // M2: Child worker referencing root issue -> 403 PM_SCOPE_FORBIDDEN.
  const escapeGet = await f.invoke('pm_issue', {
    originSessionId: 'sess-cold-worker',
    action: 'get',
    issueId: rootIss.body.issueId,
  });
  assert.equal(escapeGet.status, 403);
  assert.equal(escapeGet.body.error, 'PM_SCOPE_FORBIDDEN');

  // M3: Archived/hidden worker (absent from state.jobs) is NOT downgraded to interactive: cannot create issue.
  const workerCreate = await f.invoke('pm_issue', {
    originSessionId: 'sess-cold-worker',
    action: 'create',
    title: 'Must be denied',
  });
  assert.equal(workerCreate.status, 403);
  assert.equal(workerCreate.body.error, 'PM_ROLE_FORBIDDEN');

  // M4: Worker opens PR via alias omitting todoId -> auto-injects todo-fe-1 and originSessionId = sess-fe-pm!
  const workerPr = await f.invoke('pm_pr', {
    originSessionId: 'sess-cold-worker-alias',
    action: 'open',
    kind: 'report',
    title: 'Login PR from worker',
    summary: 'Completed login screen.',
    closesIssues: [feIss.body.issueId],
    payload: { report: { reportPaths: ['docs/login.md'] } },
  });
  assert.equal(workerPr.status, 200);
  assert.equal(workerPr.body.todoId, 'todo-fe-1');
  assert.equal(workerPr.body.originSessionId, 'sess-fe-pm');

  // M4: Worker trying to spoof a foreign todoId -> 403 PM_SCOPE_FORBIDDEN.
  const spoofTodo = await f.invoke('pm_pr', {
    originSessionId: 'sess-cold-worker',
    action: 'open',
    kind: 'report',
    todoId: 'foreign-todo-999',
    title: 'Spoofed todo PR',
    summary: 'Should fail.',
    payload: { report: {} },
  });
  assert.equal(spoofTodo.status, 403);
  assert.equal(spoofTodo.body.error, 'PM_SCOPE_FORBIDDEN');

  // M4 closed loop: PM calls async_todo_list and sees worker's PR projected in prs[]!
  const todoList = await f.invoke('async_todo_list', { originSessionId: 'sess-fe-pm' });
  assert.equal(todoList.status, 200);
  const row = todoList.body.items.find((item: any) => item.todoId === 'todo-fe-1');
  assert.ok(row, 'PM todo must exist');
  assert.equal(Array.isArray(row.prs), true, 'PM todo(list) must project worker PR in prs[]');
  assert.equal(row.prs.length, 1);
  assert.equal(row.prs[0].prId, workerPr.body.prId);

  // M3: Read-only CR worker from persisted attempt.input.sandboxMode='read-only' WITHOUT task.metadata.
  const crPrepared = gw.ledger.prepare({
    originSessionId: 'sess-fe-pm',
    targetId: 'host:stub',
    clientRequestId: 'cr1-cr-1',
    input: { prompt: 'Review PR', cwd: f.childDir, sandboxMode: 'read-only' },
    requestDigestInput: { prompt: 'Review PR', cwd: f.childDir, sandboxMode: 'read-only' },
    targetSnapshot: { targetId: 'host:stub', cwd: f.childDir, binding: { cwd: f.childDir } },
    operation: 'submit',
  });
  gw.ledger.markDispatching(crPrepared.attempt.attemptId);
  gw.ledger.accept(crPrepared.attempt.attemptId, {
    remote: 'stub',
    taskId: 'task-cr-1',
    sessionId: 'sess-cr-readonly',
  });
  // Deliberately inject misleading writable task.metadata on state.jobs — ledger must still win!
  gw.state.jobs.push({
    sessionId: 'sess-cr-readonly',
    ledgerJobId: crPrepared.job.jobId,
    attemptId: crPrepared.attempt.attemptId,
    task: { metadata: { '1agents': { sandboxMode: 'read-write' } } },
  });
  const crOpen = await f.invoke('pm_pr', {
    originSessionId: 'sess-cr-readonly',
    action: 'open',
    kind: 'report',
    title: 'CR cannot open PR',
    summary: 'Denied.',
    payload: { report: {} },
  });
  assert.equal(crOpen.status, 403);
  assert.equal(crOpen.body.error, 'PM_ROLE_FORBIDDEN');
  const crReview = await f.invoke('pm_pr', {
    originSessionId: 'sess-cr-readonly',
    action: 'review',
    prId: workerPr.body.prId,
    verdict: 'approve',
    expectedRevision: 1,
    summary: 'LGTM from read-only CR.',
  });
  assert.equal(crReview.status, 200);
  assert.equal(crReview.body.state, 'approved');

  // M2: Worker with missing dispatchedCwd fails closed with 400 PM_SCOPE_UNREGISTERED even if homeCwd is registered.
  await f.declareCap('sess-no-cwd-worker', { pm: false, resident: false, homeCwd: f.childDir });
  gw.state.jobs.push({
    sessionId: 'sess-no-cwd-worker',
    ledgerJobId: 'missing-ledger-job',
    task: { metadata: {} },
  });
  const noCwdRes = await f.invoke('pm_issue', { originSessionId: 'sess-no-cwd-worker', action: 'list' });
  assert.equal(noCwdRes.status, 400);
  assert.equal(noCwdRes.body.error, 'PM_SCOPE_UNREGISTERED');

  // S4: approval-mcp invokeTool preserves structured PM_* error code on 4xx response.
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: f.baseUrl,
    defaultOriginSessionId: 'sess-cold-worker',
  });
  const mcpRes = await mcp.invokeTool('issue', { action: 'create', title: 'Denied via MCP' });
  assert.equal(mcpRes.isError, true);
  assert.equal(mcpRes.structuredContent?.code, 'PM_ROLE_FORBIDDEN');
});

test('S3: dispatchAsyncTodo inline todo/todos and execution_submit input.todos normalize #N issueIds fail-closed', async t => {
  const f = await setupFixture(t);
  await f.invoke('pm_scope_register', { scopeRoot: f.projRoot, label: 'proj', roleId: 'pm-proj' }, f.saHeaders);
  await f.declareCap('sess-pm-s3', { pm: true, resident: true, homeCwd: f.projRoot, roleKind: 'pm', roleId: 'pm-proj' });

  const issue = await f.invoke('pm_issue', { originSessionId: 'sess-pm-s3', action: 'create', title: 'S3 target issue' });
  assert.equal(issue.status, 200);
  const issueId = issue.body.issueId as string;

  // Direct check on inline todo normalization failure (fail-closed before target lookup/prepare).
  const badInlineTodo = await f.invoke('async_todo_dispatch', {
    originSessionId: 'sess-pm-s3',
    targetId: 'host:missing',
    cwd: f.projRoot,
    optionMode: 'select',
    todo: { todoId: 'inline-1', title: 'Bad issue ref', goal: 'Should fail on missing short ref', issueId: '#999' },
  });
  assert.equal(badInlineTodo.status, 400);
  assert.match(String(badInlineTodo.body.message ?? badInlineTodo.body.error), /#999/);

  const badInlineTodos = await f.invoke('async_todo_dispatch', {
    originSessionId: 'sess-pm-s3',
    targetId: 'host:missing',
    cwd: f.projRoot,
    optionMode: 'select',
    todos: [
      { todoId: 'q-1', title: 'Valid ref', goal: 'First step referencing valid issue #1', issueId: '#1' },
      { todoId: 'q-2', title: 'Bad ref', goal: 'Second step referencing missing issue #999', issueId: '#999' },
    ],
  });
  assert.equal(badInlineTodos.status, 400);
  assert.match(String(badInlineTodos.body.message ?? badInlineTodos.body.error), /#999/);

  const badSubmitTodos = await f.invoke('execution_submit', {
    originSessionId: 'sess-pm-s3',
    targetId: 'host:missing',
    input: {
      cwd: f.projRoot,
      todos: [
        { todoId: 's-1', title: 'Valid ref', goal: 'Submit step referencing valid issue #1', issueId: '#1' },
        { todoId: 's-2', title: 'Bad ref', goal: 'Submit step referencing missing issue #999', issueId: '#999' },
      ],
    },
  });
  assert.equal(badSubmitTodos.status, 400);
  assert.match(String(badSubmitTodos.body.message ?? badSubmitTodos.body.error), /#999/);

  // Verify valid #1 normalizes to global iss_* (checked directly via normalizeAsyncTodoIssueIds).
  const gw = f.served.gateway as any;
  const normalized = await gw.normalizeAsyncTodoIssueIds(
    'sess-pm-s3',
    [{ todoId: 't1', title: 'Valid', goal: 'Valid inline todo goal', issueId: '#1' }],
    f.projRoot,
  );
  assert.equal(normalized[0].issueId, issueId);
});

test('M3-R1: routing.selected.readOnly=true without input.sandboxMode or state.jobs classifies session as cr', async t => {
  const f = await setupFixture(t);
  await f.invoke('pm_scope_register', { scopeRoot: f.projRoot, label: 'proj', roleId: 'pm-proj' }, f.saHeaders);
  await f.invoke('pm_scope_register', { scopeRoot: f.childDir, parentScopeRoot: f.projRoot, label: 'fe', roleId: 'pm-fe' }, f.saHeaders);
  await f.declareCap('sess-fe-pm-r1', { pm: true, resident: true, homeCwd: f.childDir, roleKind: 'pm', roleId: 'pm-fe' });

  const opened = await f.invoke('pm_pr', {
    originSessionId: 'sess-fe-pm-r1',
    action: 'open',
    kind: 'report',
    title: 'PR for routing readOnly CR',
    summary: 'Verify M3-R1 reviewer classification.',
    payload: { report: {} },
  });
  assert.equal(opened.status, 200);
  const prId = opened.body.prId as string;

  const gw = f.served.gateway as any;
  const crPrepared = gw.ledger.prepare({
    originSessionId: 'sess-fe-pm-r1',
    targetId: 'host:stub',
    clientRequestId: 'm3-r1-routing-cr',
    input: { prompt: 'Review PR via routingSlot reviewer', cwd: f.childDir },
    requestDigestInput: { prompt: 'Review PR via routingSlot reviewer', cwd: f.childDir },
    targetSnapshot: { targetId: 'host:stub', cwd: f.childDir, binding: { cwd: f.childDir } },
    operation: 'submit',
  });
  gw.ledger.markDispatching(crPrepared.attempt.attemptId);
  gw.ledger.accept(crPrepared.attempt.attemptId, {
    remote: 'stub',
    taskId: 'task-m3-r1-cr',
    sessionId: 'sess-m3-r1-routing-cr',
  });
  gw.ledger.observe(crPrepared.attempt.attemptId, {
    executionStatus: 'working',
    routing: {
      selected: { provider: 'magpie', model: 'group/deepseek-v4.1', readOnly: true },
      fallbacks: [],
      elapsedMs: 1,
    },
  });
  // Confirm no state.jobs entry exists and attempt.input has no sandboxMode.
  assert.equal(gw.state.jobs.some((j: any) => j.sessionId === 'sess-m3-r1-routing-cr'), false);

  const crOpen = await f.invoke('pm_pr', {
    originSessionId: 'sess-m3-r1-routing-cr',
    action: 'open',
    kind: 'report',
    title: 'Denied open',
    summary: 'CR cannot open PR.',
    payload: { report: {} },
  });
  assert.equal(crOpen.status, 403);
  assert.equal(crOpen.body.error, 'PM_ROLE_FORBIDDEN');

  const crMerge = await f.invoke('pm_pr', {
    originSessionId: 'sess-m3-r1-routing-cr',
    action: 'merge',
    prId,
    expectedRevision: 1,
    summary: 'Denied merge.',
  });
  assert.equal(crMerge.status, 403);
  assert.equal(crMerge.body.error, 'PM_ROLE_FORBIDDEN');

  const crReview = await f.invoke('pm_pr', {
    originSessionId: 'sess-m3-r1-routing-cr',
    action: 'review',
    prId,
    verdict: 'approve',
    expectedRevision: 1,
    summary: 'Approved via routing.selected.readOnly CR.',
  });
  assert.equal(crReview.status, 200);
  assert.equal(crReview.body.state, 'approved');
});

test('session_rotate preserves todo(list) prs[] projection across predecessor origins and survives pm reindex --force', async t => {
  const f = await setupFixture(t);
  await f.invoke('pm_scope_register', { scopeRoot: f.projRoot, label: 'proj', roleId: 'sa-pm-rot' }, f.saHeaders);
  await f.invoke('pm_scope_register', { scopeRoot: f.childDir, parentScopeRoot: f.projRoot, label: 'fe', roleId: 'sa-pm-other' }, f.saHeaders);

  await f.declareCap('sess-pm-gen1', { pm: true, resident: true, homeCwd: f.projRoot, roleKind: 'pm', roleId: 'sa-pm-rot' });
  await f.declareCap('sess-other-pm', { pm: true, resident: true, homeCwd: f.childDir, roleKind: 'pm', roleId: 'sa-pm-other' });
  await f.declareCap('sess-pm-gen2', { pm: true, resident: true, homeCwd: f.projRoot, roleKind: 'pm', roleId: 'sa-pm-rot' });

  const todoRes = await f.invoke('async_todo_upsert', {
    originSessionId: 'sess-pm-gen1',
    items: [{ todoId: 'todo-rot-1', title: 'Rotation PR projection', goal: 'Preserve PR summaries across session rotation' }],
  });
  assert.equal(todoRes.status, 200);

  const pr1 = await f.invoke('pm_pr', {
    originSessionId: 'sess-pm-gen1',
    action: 'open',
    kind: 'report',
    todoId: 'todo-rot-1',
    title: 'Pre-rotation PR 1',
    summary: 'Opened by gen1 before session_rotate.',
    payload: { report: {} },
  });
  assert.equal(pr1.status, 200);
  const pr1Id = pr1.body.prId as string;

  const otherPr = await f.invoke('pm_pr', {
    originSessionId: 'sess-other-pm',
    action: 'open',
    kind: 'report',
    todoId: 'todo-rot-1',
    title: 'Unrelated PM PR',
    summary: 'Must never leak into rotated lineage.',
    payload: { report: {} },
  });
  assert.equal(otherPr.status, 200);
  const otherPrId = otherPr.body.prId as string;

  const rotated = await f.invoke('session_rotate', {
    fromOriginSessionId: 'sess-pm-gen1',
    toOriginSessionId: 'sess-pm-gen2',
    host: 'dsh',
    clientRequestId: 'rot-pm-pr-1',
  }, f.saHeaders);
  assert.equal(rotated.status, 200);

  // Default includePredecessors: false still sees pre-rotation PR on migrated unsettled todo.
  const afterRot = await f.invoke('async_todo_list', { originSessionId: 'sess-pm-gen2', includePrs: true });
  assert.equal(afterRot.status, 200);
  const rowAfterRot = afterRot.body.items.find((item: any) => item.todoId === 'todo-rot-1');
  assert.ok(rowAfterRot);
  assert.deepEqual(rowAfterRot.prs.map((p: any) => p.prId), [pr1Id]);
  assert.equal(rowAfterRot.prs.some((p: any) => p.prId === otherPrId), false);

  // New shell retains roleId ownership and opens post-rotation PR on the same todo.
  const pr2 = await f.invoke('pm_pr', {
    originSessionId: 'sess-pm-gen2',
    action: 'open',
    kind: 'report',
    todoId: 'todo-rot-1',
    title: 'Post-rotation PR 2',
    summary: 'Opened by gen2 after session_rotate.',
    payload: { report: {} },
  });
  assert.equal(pr2.status, 200);
  const pr2Id = pr2.body.prId as string;

  // Forced reindex rebuilds pm_prs from immutable PR.md SSOT files — projection must survive.
  const pmService = await (f.served.gateway as any).pm.getService();
  pmService.reindex({ force: true });

  for (const includePredecessors of [false, true]) {
    const listed = await f.invoke('async_todo_list', {
      originSessionId: 'sess-pm-gen2',
      includePredecessors,
      includePrs: true,
    });
    assert.equal(listed.status, 200);
    const todoRow = listed.body.items.find((item: any) => item.todoId === 'todo-rot-1');
    assert.ok(todoRow, `todo-rot-1 must exist (includePredecessors=${includePredecessors})`);
    const ids = todoRow.prs.map((p: any) => p.prId);
    assert.equal(ids.length, 2);
    assert.equal(ids.includes(pr1Id), true);
    assert.equal(ids.includes(pr2Id), true);
    assert.equal(ids.includes(otherPrId), false);
    assert.equal(todoRow.prs[0].updatedAt >= todoRow.prs[1].updatedAt, true);
  }

  // Opening 2 more PRs on gen2 respects the cap of 3 across the rotation lineage.
  for (const n of [3, 4]) {
    const extra = await f.invoke('pm_pr', {
      originSessionId: 'sess-pm-gen2',
      action: 'open',
      kind: 'report',
      todoId: 'todo-rot-1',
      title: `Post-rotation PR ${n}`,
      summary: `Extra PR ${n} checking cap of 3.`,
      payload: { report: {} },
    });
    assert.equal(extra.status, 200);
  }
  const capped = await f.invoke('async_todo_list', { originSessionId: 'sess-pm-gen2', includePrs: true });
  assert.equal(capped.status, 200);
  const cappedRow = capped.body.items.find((item: any) => item.todoId === 'todo-rot-1');
  assert.ok(cappedRow);
  assert.equal(cappedRow.prs.length, 3);
  assert.equal(cappedRow.prs.some((p: any) => p.prId === otherPrId), false);
});
