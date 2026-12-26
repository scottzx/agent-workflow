/**
 * CR Round 1 regression tests for @1agents/acp-service/pm:
 * - M1: cross-scope closesIssues / relatesIssues / issue parent+links / autoClose preflight
 * - M4: Worker PR todoId auto-injection, foreign todoId rejection, todoOwnerSessionId attribution
 * - S2: BEGIN IMMEDIATE idempotency + PM_IDEMPOTENCY_CONFLICT on UNIQUE collision
 * - S7: pr(review|merge) return updated fileMtimeMs / contentSha256 matching disk bytes
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  isPmError,
  PmService,
  sha256Hex,
  type IssueRecord,
  type PmActor,
  type PrRecord,
} from '../src/index.js';

async function setupScopes(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pm-cr1-')));
  const projRoot = join(root, 'proj');
  const childA = join(projRoot, 'child-a');
  const childB = join(projRoot, 'child-b');
  mkdirSync(childA, { recursive: true });
  mkdirSync(childB, { recursive: true });

  const service = await PmService.open({ dbPath: join(root, 'pm-index.sqlite') });
  t.after(() => {
    service.close();
    rmSync(root, { recursive: true, force: true });
  });

  service.scopeRegister({ scopeRoot: projRoot, label: 'proj', roleId: 'pm-root' });
  service.scopeRegister({ scopeRoot: childA, label: 'child-a', roleId: 'pm-a' });
  service.scopeRegister({ scopeRoot: childB, label: 'child-b', roleId: 'pm-b' });

  const rootPm: PmActor = { roleKind: 'pm', actorKind: 'agent', actorId: 'pm-root', roleId: 'pm-root', sessionId: 'sess-root', cwd: projRoot };
  const pmA: PmActor = { roleKind: 'pm', actorKind: 'agent', actorId: 'pm-a', roleId: 'pm-a', sessionId: 'sess-a', cwd: childA };
  const pmB: PmActor = { roleKind: 'pm', actorKind: 'agent', actorId: 'pm-b', roleId: 'pm-b', sessionId: 'sess-b', cwd: childB };
  const workerA: PmActor = {
    roleKind: 'worker',
    actorKind: 'agent',
    actorId: 'sess-worker-a',
    sessionId: 'sess-worker-a',
    cwd: childA,
    authorizedScopeRoots: [childA],
    jobId: 'job-a-1',
    attemptId: 'att-a-1',
    todoOwnerSessionId: 'sess-a',
    boundTodoIds: ['todo-a-1'],
  };

  return { root, projRoot, childA, childB, service, rootPm, pmA, pmB, workerA };
}

test('M1: rejects cross-scope closesIssues, unauthorized relatesIssues, outside issue parent/links, and cross-scope autoClose without mutation', async t => {
  const { service, projRoot, childA, childB, rootPm, pmA, pmB, workerA } = await setupScopes(t);

  const rootIss = service.executeIssue({ action: 'create', cwd: projRoot, title: 'Root issue' }, rootPm) as IssueRecord;
  const childAIss = service.executeIssue({ action: 'create', cwd: childA, title: 'Child A issue' }, pmA) as IssueRecord;
  const childBIss = service.executeIssue({ action: 'create', cwd: childB, title: 'Child B issue' }, pmB) as IssueRecord;

  // Child PR cannot closes parent issue.
  assert.throws(
    () => service.executePr({
      action: 'open', cwd: childA, kind: 'report', title: 'Child PR', summary: 'Tries to close root',
      closesIssues: [rootIss.issueId], payload: { report: {} },
    }, pmA),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );

  // Parent PR cannot closes child issue.
  assert.throws(
    () => service.executePr({
      action: 'open', cwd: projRoot, kind: 'report', title: 'Root PR', summary: 'Tries to close child',
      closesIssues: [childAIss.issueId], payload: { report: {} },
    }, rootPm),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );

  // Child PR cannot relates parent issue (comment denied on parent).
  assert.throws(
    () => service.executePr({
      action: 'open', cwd: childA, kind: 'report', title: 'Child PR', summary: 'Tries to relate root',
      relatesIssues: [rootIss.issueId], payload: { report: {} },
    }, pmA),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );

  // Worker PR cannot relates outside issue.
  assert.throws(
    () => service.executePr({
      action: 'open', cwd: childA, kind: 'report', title: 'Worker PR', summary: 'Tries to relate B',
      relatesIssues: [childBIss.issueId], payload: { report: {} },
    }, workerA),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );

  // Same-scope PR can be opened, then update rejects cross-scope closesIssues / relatesIssues.
  const validPr = service.executePr({
    action: 'open', cwd: childA, kind: 'report', title: 'Valid child PR', summary: 'In scope',
    closesIssues: [childAIss.issueId], payload: { report: {} },
  }, pmA) as PrRecord;

  assert.throws(
    () => service.executePr({
      action: 'update', cwd: childA, prId: validPr.prId, summary: 'Cross close on update',
      closesIssues: [rootIss.issueId],
    }, pmA),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );
  assert.throws(
    () => service.executePr({
      action: 'update', cwd: childA, prId: validPr.prId, summary: 'Cross relate on update',
      relatesIssues: [childBIss.issueId],
    }, pmA),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );

  // Issue create/update rejects outside parentIssueId and links.
  assert.throws(
    () => service.executeIssue({ action: 'create', cwd: childA, title: 'Bad parent', parentIssueId: rootIss.issueId }, pmA),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );
  assert.throws(
    () => service.executeIssue({
      action: 'create', cwd: childA, title: 'Bad link',
      links: [{ toId: childBIss.issueId, relation: 'depends_on' }],
    }, pmA),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );
  assert.throws(
    () => service.executeIssue({ action: 'update', cwd: childA, issueId: childAIss.issueId, parentIssueId: rootIss.issueId }, pmA),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );
  assert.throws(
    () => service.executeIssue({
      action: 'update', cwd: childA, issueId: childAIss.issueId,
      links: [{ toId: childBIss.issueId, relation: 'relates' }],
    }, pmA),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );

  // Parent PM can legitimately link child issue via relatesIssues (parent has comment permission on descendant).
  const rootPrRelate = service.executePr({
    action: 'open', cwd: projRoot, kind: 'report', title: 'Root relates child', summary: 'Allowed comment on descendant',
    relatesIssues: [childAIss.issueId], payload: { report: {} },
  }, rootPm) as PrRecord;
  assert.equal(rootPrRelate.state, 'open');

  // Legacy/injected cross-scope closes link: autoCloseIssues must fail BEFORE mutating PR or issue.
  const rootPrLegacy = service.executePr({
    action: 'open', cwd: projRoot, kind: 'report', title: 'Root legacy close', summary: 'Injected cross-scope closes',
    payload: { report: {} },
  }, rootPm) as PrRecord;
  service.db.run(
    `INSERT INTO pm_links (from_type, from_id, to_type, to_id, relation, created_at)
     VALUES ('pr', ?1, 'issue', ?2, 'closes', ?3)`,
    rootPrLegacy.prId,
    childAIss.issueId,
    new Date().toISOString(),
  );
  assert.throws(
    () => service.executePr({
      action: 'merge', cwd: projRoot, prId: rootPrLegacy.prId,
      expectedRevision: 1, autoCloseIssues: true, summary: 'Should fail preflight',
    }, rootPm),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );
  const prRow = service.db.get(`SELECT state FROM pm_prs WHERE pr_id = ?1`, rootPrLegacy.prId);
  const issRow = service.db.get(`SELECT state FROM pm_issues WHERE issue_id = ?1`, childAIss.issueId);
  assert.equal(prRow?.state, 'open', 'PR must remain unmerged when autoClose preflight rejects');
  assert.equal(issRow?.state, 'open', 'Target issue must remain open when autoClose preflight rejects');
});

test('M4: worker PR auto-injects unique todoId and todoOwnerSessionId, rejects foreign todoId', async t => {
  const { service, childA, workerA } = await setupScopes(t);

  // Omitting todoId auto-injects bound todo-a-1 and attributes origin_session_id to upstream PM sess-a.
  const opened = service.executePr({
    action: 'open',
    cwd: childA,
    kind: 'report',
    title: 'Worker delivery',
    summary: 'Delivered bound todo.',
    payload: { report: { reportPaths: ['docs/out.md'] } },
  }, workerA) as PrRecord;
  assert.equal(opened.todoId, 'todo-a-1');
  assert.equal(opened.originSessionId, 'sess-a');

  // Foreign todoId on open -> PM_SCOPE_FORBIDDEN.
  assert.throws(
    () => service.executePr({
      action: 'open',
      cwd: childA,
      kind: 'report',
      todoId: 'other-pm-todo',
      title: 'Spoof todo',
      summary: 'Should be rejected.',
      payload: { report: {} },
    }, workerA),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );

  // Foreign todoId on update -> PM_SCOPE_FORBIDDEN.
  assert.throws(
    () => service.executePr({
      action: 'update',
      cwd: childA,
      prId: opened.prId,
      todoId: 'other-pm-todo',
      summary: 'Should be rejected.',
    }, workerA),
    err => isPmError(err) && err.code === 'PM_SCOPE_FORBIDDEN',
  );

  // Omitting todoId on update preserves todoId and upstream originSessionId.
  const updated = service.executePr({
    action: 'update',
    cwd: childA,
    prId: opened.prId,
    summary: 'Revision 2',
  }, workerA) as PrRecord;
  assert.equal(updated.todoId, 'todo-a-1');
  assert.equal(updated.originSessionId, 'sess-a');
});

test('S2 & S7: idempotency UNIQUE conflict maps to PM_IDEMPOTENCY_CONFLICT and pr(review|merge) return disk mtimeMs/sha256', async t => {
  const { service, childA, pmA } = await setupScopes(t);

  const pr = service.executePr({
    action: 'open',
    cwd: childA,
    kind: 'report',
    title: 'Review & merge metadata',
    summary: 'Initial draft',
    idempotencyKey: 'idem-pr-1',
    payload: { report: {} },
  }, pmA) as PrRecord;

  // Replay returns exact cached record.
  const replay = service.executePr({
    action: 'open',
    cwd: childA,
    kind: 'report',
    title: 'Review & merge metadata',
    summary: 'Initial draft',
    idempotencyKey: 'idem-pr-1',
    payload: { report: {} },
  }, pmA) as PrRecord;
  assert.equal(replay.prId, pr.prId);

  // S2: simulate concurrent UNIQUE collision inside saveIdempotency.
  const saveIdem = (service as unknown as {
    saveIdempotency: (actorId: string, actionKey: string, key: string, digest: string, response: unknown, createdAt: string) => void;
  }).saveIdempotency.bind(service);
  assert.throws(
    () => saveIdem(pmA.actorId, 'pr:open', 'idem-pr-1', 'different-digest', {}, new Date().toISOString()),
    err => isPmError(err) && err.code === 'PM_IDEMPOTENCY_CONFLICT',
  );

  // S7: pr(review) approve rewrites PR.md and returns matching mtimeMs & contentSha256.
  const reviewed = service.executePr({
    action: 'review',
    cwd: childA,
    prId: pr.prId,
    verdict: 'approve',
    expectedRevision: 1,
    summary: 'Approved!',
  }, pmA) as PrRecord;
  const diskAfterReview = readFileSync(reviewed.filePath, 'utf8');
  const statAfterReview = statSync(reviewed.filePath);
  assert.equal(reviewed.contentSha256, sha256Hex(diskAfterReview));
  assert.equal(reviewed.fileMtimeMs, statAfterReview.mtimeMs);

  // S7: pr(merge) returns matching mtimeMs & contentSha256.
  const merged = service.executePr({
    action: 'merge',
    cwd: childA,
    prId: pr.prId,
    expectedRevision: 1,
    summary: 'Merged!',
  }, pmA) as PrRecord;
  const diskAfterMerge = readFileSync(merged.filePath, 'utf8');
  const statAfterMerge = statSync(merged.filePath);
  assert.equal(merged.contentSha256, sha256Hex(diskAfterMerge));
  assert.equal(merged.fileMtimeMs, statAfterMerge.mtimeMs);
});
