import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  PmError,
  PmService,
  computeArtifactDeliveryDigest,
  type IssueDetailResult,
  type IssueRecord,
  type PmActor,
  type PmEvent,
  type PrDetailResult,
  type PrRecord,
} from '../src/index.js';

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'acp-pm-workflow-')));
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('generalized PR workflow, deliveryDigest, Issue<->PR linkage, and PmEvent hooks', () => {
  it('computes canonical artifact deliveryDigest deterministically regardless of input order', () => {
    const f1 = { path: 'outputs/z.pdf', sha256: '1'.repeat(64), sizeBytes: 100 };
    const f2 = { path: 'outputs/a.pptx', sha256: '2'.repeat(64), sizeBytes: 200 };
    const d1 = computeArtifactDeliveryDigest(1, [f1, f2]);
    const d2 = computeArtifactDeliveryDigest(1, [f2, f1]);
    const dRev2 = computeArtifactDeliveryDigest(2, [f1, f2]);

    assert.match(d1, /^[a-f0-9]{64}$/);
    assert.equal(d1, d2);
    assert.notEqual(d1, dRev2);
  });

  it('runs full artifacts PR lifecycle with CAS guards, stale approval reset, Issue linkage, and PmEvent emissions', async () => {
    const repo = path.join(tmpRoot, 'repo');
    mkdirSync(repo, { recursive: true });
    const events: PmEvent[] = [];

    const service = await PmService.open({ dbPath: ':memory:' });
    service.onEvent(ev => events.push(ev));

    try {
      service.scopeRegister({ scopeRoot: repo, label: 'repo', roleId: 'pm-root' });
      const pm: PmActor = { roleKind: 'pm', actorKind: 'agent', actorId: 'session-pm', roleId: 'pm-root', cwd: repo, sessionId: 'sess-pm-1' };
      const worker: PmActor = {
        roleKind: 'worker',
        actorKind: 'agent',
        actorId: 'worker-07',
        cwd: repo,
        sessionId: 'sess-worker-7',
        todoOwnerSessionId: 'sess-pm-1',
        boundTodoIds: ['todo-5'],
        jobId: 'job_1',
        attemptId: 'att_1',
      };

      const closesIssue = service.executeIssue({ action: 'create', cwd: repo, title: 'Deliver deck', kind: 'requirement' }, pm) as IssueRecord;
      const relatesIssue = service.executeIssue({ action: 'create', cwd: repo, title: 'Parent epic', kind: 'discussion' }, pm) as IssueRecord;

      const filesV1 = [{ path: 'outputs/deck-v1.pptx', sha256: 'a'.repeat(64), sizeBytes: 1024 }];
      const expectedDigestV1 = computeArtifactDeliveryDigest(1, filesV1);

      // Worker opens generalized artifacts PR tied to todo-5
      const pr = service.executePr({
        action: 'open',
        cwd: repo,
        kind: 'artifacts',
        todoId: 'todo-5',
        title: 'Architecture deck v1',
        summary: 'Completed 18 slides v1.',
        labels: ['needsHumanDecision'],
        closesIssues: ['#1'],
        relatesIssues: [relatesIssue.issueId],
        payload: { artifacts: { files: filesV1 } },
      }, worker) as PrRecord;

      assert.equal(pr.revision, 1);
      assert.equal(pr.state, 'open');
      assert.equal(pr.deliveryDigest, expectedDigestV1);
      assert.equal(pr.todoId, 'todo-5');
      assert.equal(pr.originSessionId, 'sess-pm-1');
      assert.equal(pr.jobId, 'job_1');
      assert.deepEqual(pr.labels, ['needsHumanDecision']);

      // Approve requires expectedRevision + expectedDeliveryDigest for artifacts PR
      assert.throws(
        () => service.executePr({ action: 'review', cwd: repo, prId: pr.prId, verdict: 'approve', summary: 'ok', expectedRevision: 1 }, pm),
        (err: unknown) => err instanceof PmError && err.code === 'PM_REVISION_CONFLICT',
      );
      assert.throws(
        () => service.executePr({ action: 'review', cwd: repo, prId: pr.prId, verdict: 'approve', summary: 'ok', expectedRevision: 1, expectedDeliveryDigest: 'b'.repeat(64) }, pm),
        (err: unknown) => err instanceof PmError && err.code === 'PM_REVISION_CONFLICT',
      );

      // Approve succeeds with matching revision & digest
      const approved = service.executePr({
        action: 'review',
        cwd: repo,
        prId: pr.prId,
        verdict: 'approve',
        summary: 'Looks crisp.',
        expectedRevision: 1,
        expectedDeliveryDigest: expectedDigestV1,
      }, pm) as PrRecord;
      assert.equal(approved.state, 'approved');

      // Rework update increments revision, recalculates digest, and resets approved -> open
      const filesV2 = [{ path: 'outputs/deck-v2.pptx', sha256: 'c'.repeat(64), sizeBytes: 2048 }];
      const expectedDigestV2 = computeArtifactDeliveryDigest(2, filesV2);
      const updated = service.executePr({
        action: 'update',
        cwd: repo,
        prId: pr.prId,
        summary: 'Updated typography in v2.',
        payload: { artifacts: { files: filesV2 } },
      }, worker) as PrRecord;
      assert.equal(updated.revision, 2);
      assert.equal(updated.state, 'open');
      assert.equal(updated.deliveryDigest, expectedDigestV2);

      // Merging with stale revision fails
      assert.throws(
        () => service.executePr({ action: 'merge', cwd: repo, prId: pr.prId, expectedRevision: 1 }, pm),
        (err: unknown) => err instanceof PmError && err.code === 'PM_REVISION_CONFLICT',
      );

      // Merge with current revision and autoCloseIssues=true closes ONLY `closes` issue
      const merged = service.executePr({
        action: 'merge',
        cwd: repo,
        prId: pr.prId,
        expectedRevision: 2,
        expectedDeliveryDigest: expectedDigestV2,
        autoCloseIssues: true,
        summary: 'Final v2 accepted.',
      }, pm) as PrRecord;
      assert.equal(merged.state, 'merged');

      // Updating a merged PR fails with PM_INVALID_STATE
      assert.throws(
        () => service.executePr({ action: 'update', cwd: repo, prId: pr.prId, summary: 'Too late' }, worker),
        (err: unknown) => err instanceof PmError && err.code === 'PM_INVALID_STATE',
      );

      const closesDetail = service.executeIssue({ action: 'get', cwd: repo, issueId: closesIssue.issueId }, pm) as IssueDetailResult;
      const relatesDetail = service.executeIssue({ action: 'get', cwd: repo, issueId: relatesIssue.issueId }, pm) as IssueDetailResult;
      assert.equal(closesDetail.issue.state, 'closed');
      assert.equal(closesDetail.issue.closedByPrId, pr.prId);
      assert.equal(relatesDetail.issue.state, 'open');

      // Verify system linkage comments were appended on open, review(approve), update, merge
      assert.ok(closesDetail.comments.length >= 4);
      for (const c of closesDetail.comments) {
        assert.equal(c.authorKind, 'system');
        assert.equal(c.sourcePrId, pr.prId);
      }

      // Verify PR detail includes auto-appended revision comment
      const prDetail = service.executePr({ action: 'get', cwd: repo, prId: pr.prId }, pm) as PrDetailResult;
      assert.ok(prDetail.comments.some(c => c.summary.includes('Updated to r2')));
      assert.equal(prDetail.linkedIssues.length, 2);

      // Verify PmEvents persisted & emitted
      const dbEvents = service.db.all(`SELECT event_type FROM pm_events ORDER BY event_id ASC`);
      assert.equal(dbEvents.length, events.length);
      assert.ok(events.some(e => e.eventType === 'pm.pr.opened'));
      assert.ok(events.some(e => e.eventType === 'pm.pr.reviewed'));
      assert.ok(events.some(e => e.eventType === 'pm.pr.updated'));
      assert.ok(events.some(e => e.eventType === 'pm.pr.merged'));
      assert.ok(events.some(e => e.eventType === 'pm.issue.closed'));
    } finally {
      service.close();
    }
  });

  it('supports code and report PR kinds, issue hierarchy cycles, and capped read-only Todo PR projections', async () => {
    const repo = path.join(tmpRoot, 'repo');
    mkdirSync(repo, { recursive: true });

    const service = await PmService.open({ dbPath: ':memory:' });
    try {
      service.scopeRegister({ scopeRoot: repo, label: 'repo' });
      const actor: PmActor = { roleKind: 'interactive', actorKind: 'person', actorId: 'scott', cwd: repo, sessionId: 'sess-todo' };

      const i1 = service.executeIssue({ action: 'create', cwd: repo, title: 'Issue 1' }, actor) as IssueRecord;
      const i2 = service.executeIssue({ action: 'create', cwd: repo, title: 'Issue 2', parentIssueId: i1.issueId }, actor) as IssueRecord;
      // Setting i1's parent to i2 forms cycle i1 -> i2 -> i1
      assert.throws(
        () => service.executeIssue({ action: 'update', cwd: repo, issueId: i1.issueId, parentIssueId: i2.issueId }, actor),
        (err: unknown) => err instanceof PmError && err.code === 'PM_LINK_CYCLE',
      );

      // Code PR
      const codePr = service.executePr({
        action: 'open',
        cwd: repo,
        kind: 'code',
        todoId: 'todo-1',
        title: 'Code change',
        summary: 'Implemented oauth token endpoint.',
        payload: { code: { branch: 'feat/oauth', baseBranch: 'main', commitSha: 'abcdef1', diffStat: '2 files changed' } },
      }, actor) as PrRecord;
      assert.equal(codePr.deliveryDigest, null);

      // Reject mismatched payload kind
      assert.throws(
        () => service.executePr({
          action: 'open',
          cwd: repo,
          kind: 'code',
          title: 'Bad payload',
          summary: 'Missing code block.',
          payload: { report: { reportPaths: ['a.md'] } },
        }, actor),
        (err: unknown) => err instanceof PmError && err.code === 'PM_INVALID_STATE',
      );

      // 3 more report PRs for same todoId -> projection caps at 3 most recent
      for (let i = 0; i < 3; i += 1) {
        service.executePr({
          action: 'open',
          cwd: repo,
          kind: 'report',
          todoId: 'todo-1',
          title: `Report ${i}`,
          summary: `Report summary ${i}.`,
          payload: { report: { reportPaths: [`docs/r${i}.md`] } },
        }, actor);
      }

      const proj = service.getTodoPrSummaries(['todo-1', 'todo-missing'], { originSessionId: 'sess-todo', viewerScope: repo });
      assert.equal(proj['todo-1']!.length, 3);
      assert.equal(proj['todo-missing'], undefined);

      // Close without merging keeps state = closed
      const closed = service.executePr({ action: 'close', cwd: repo, prId: codePr.prId, summary: 'Superseded.' }, actor) as PrRecord;
      assert.equal(closed.state, 'closed');
    } finally {
      service.close();
    }
  });
});
