import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  PmError,
  PmService,
  type IssueRecord,
  type PmActor,
  type PrRecord,
} from '../src/index.js';

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'acp-pm-perm-')));
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('action-level role permissions, limits, forbidden identity keys, and idempotency', () => {
  it('enforces the full §7.4 role matrix across root and child scopes', async () => {
    const root = path.join(tmpRoot, 'root');
    const child = path.join(root, 'child');
    const other = path.join(tmpRoot, 'other');
    for (const d of [root, child, other]) mkdirSync(d, { recursive: true });

    const service = await PmService.open({ dbPath: ':memory:' });
    try {
      service.scopeRegister({ scopeRoot: root, label: 'root', roleId: 'pm-root' });
      service.scopeRegister({ scopeRoot: child, label: 'child', parentScopeRoot: root, roleId: 'pm-child' });
      service.scopeRegister({ scopeRoot: other, label: 'other', roleId: 'pm-other' });

      const rootPm: PmActor = { roleKind: 'pm', actorKind: 'agent', actorId: 'root-pm', roleId: 'pm-root', cwd: root };
      const childPm: PmActor = { roleKind: 'pm', actorKind: 'agent', actorId: 'child-pm', roleId: 'pm-child', cwd: child };
      const wrongRolePm: PmActor = { roleKind: 'pm', actorKind: 'agent', actorId: 'impostor', roleId: 'pm-other', cwd: root };
      const alice: PmActor = { roleKind: 'alice', actorKind: 'agent', actorId: 'alice' };
      const bob: PmActor = { roleKind: 'bob', actorKind: 'agent', actorId: 'bob' };
      const specialist: PmActor = { roleKind: 'specialist', actorKind: 'agent', actorId: 'spec-1', cwd: child };
      const worker: PmActor = { roleKind: 'worker', actorKind: 'agent', actorId: 'worker-1', cwd: child };
      const cr: PmActor = { roleKind: 'cr', actorKind: 'agent', actorId: 'cr-1', cwd: child };

      // Alice can create issue & comment/review globally, but CANNOT merge/close PR or close issue
      const rootIssue = service.executeIssue({ action: 'create', cwd: root, title: 'Alice assigned issue' }, alice) as IssueRecord;
      const childIssue = service.executeIssue({ action: 'create', cwd: child, title: 'Child task' }, childPm) as IssueRecord;
      const childPr = service.executePr({
        action: 'open',
        cwd: child,
        kind: 'report',
        title: 'Child report',
        summary: 'Initial child report.',
      }, worker) as PrRecord;

      // Alice can comment/review child PR, cannot merge/close
      service.executePr({ action: 'comment', cwd: child, prId: childPr.prId, summary: 'Alice comment' }, alice);
      assert.throws(
        () => service.executePr({ action: 'merge', cwd: child, prId: childPr.prId, expectedRevision: 1 }, alice),
        (err: unknown) => err instanceof PmError && err.code === 'PM_ROLE_FORBIDDEN',
      );
      assert.throws(
        () => service.executeIssue({ action: 'close', cwd: root, issueId: rootIssue.issueId }, alice),
        (err: unknown) => err instanceof PmError && err.code === 'PM_ROLE_FORBIDDEN',
      );

      // Bob is strictly read-only
      service.executeIssue({ action: 'list', cwd: root }, bob);
      service.executePr({ action: 'get', cwd: child, prId: childPr.prId }, bob);
      assert.throws(
        () => service.executeIssue({ action: 'comment', cwd: root, issueId: rootIssue.issueId, summary: 'no' }, bob),
        (err: unknown) => err instanceof PmError && err.code === 'PM_ROLE_FORBIDDEN',
      );
      assert.throws(
        () => service.executePr({ action: 'open', cwd: root, kind: 'report', title: 'no', summary: 'no' }, bob),
        (err: unknown) => err instanceof PmError && err.code === 'PM_ROLE_FORBIDDEN',
      );

      // Parent PM can read & comment/review child, but CANNOT merge/close child PR or close child Issue
      service.executeIssue({ action: 'comment', cwd: root, issueId: childIssue.issueId, summary: 'Root PM note' }, rootPm);
      service.executePr({ action: 'review', cwd: root, prId: childPr.prId, verdict: 'request_changes', summary: 'Tighten summary' }, rootPm);
      assert.throws(
        () => service.executePr({ action: 'merge', cwd: root, prId: childPr.prId, expectedRevision: 1 }, rootPm),
        (err: unknown) => err instanceof PmError && err.code === 'PM_SCOPE_FORBIDDEN',
      );
      assert.throws(
        () => service.executeIssue({ action: 'close', cwd: root, issueId: childIssue.issueId }, rootPm),
        (err: unknown) => err instanceof PmError && err.code === 'PM_SCOPE_FORBIDDEN',
      );

      // PM with mismatched roleId on own scope is denied
      assert.throws(
        () => service.executeIssue({ action: 'close', cwd: root, issueId: rootIssue.issueId }, wrongRolePm),
        (err: unknown) => err instanceof PmError && err.code === 'PM_SCOPE_FORBIDDEN',
      );

      // Worker & specialist locked to child scope; cannot approve/merge/close or close issue
      assert.throws(
        () => service.executePr({ action: 'review', cwd: child, prId: childPr.prId, verdict: 'approve', expectedRevision: 1, summary: 'self-approve' }, worker),
        (err: unknown) => err instanceof PmError && err.code === 'PM_ROLE_FORBIDDEN',
      );
      assert.throws(
        () => service.executePr({ action: 'merge', cwd: child, prId: childPr.prId, expectedRevision: 1 }, worker),
        (err: unknown) => err instanceof PmError && err.code === 'PM_ROLE_FORBIDDEN',
      );
      assert.throws(
        () => service.executeIssue({ action: 'close', cwd: child, issueId: childIssue.issueId }, worker),
        (err: unknown) => err instanceof PmError && err.code === 'PM_ROLE_FORBIDDEN',
      );
      assert.throws(
        () => service.executeIssue({ action: 'comment', cwd: child, issueId: rootIssue.issueId, summary: 'cross-scope' }, worker),
        (err: unknown) => err instanceof PmError && err.code === 'PM_SCOPE_FORBIDDEN',
      );
      assert.throws(
        () => service.executePr({ action: 'review', cwd: child, prId: childPr.prId, verdict: 'approve', expectedRevision: 1, summary: 'no' }, specialist),
        (err: unknown) => err instanceof PmError && err.code === 'PM_ROLE_FORBIDDEN',
      );

      // CR worker can review/approve target PR, but cannot open/update/merge/close
      const approvedByCr = service.executePr({
        action: 'review',
        cwd: child,
        prId: childPr.prId,
        verdict: 'approve',
        expectedRevision: 1,
        summary: 'CR passed.',
      }, cr) as PrRecord;
      assert.equal(approvedByCr.state, 'approved');
      assert.throws(
        () => service.executePr({ action: 'merge', cwd: child, prId: childPr.prId, expectedRevision: 1 }, cr),
        (err: unknown) => err instanceof PmError && err.code === 'PM_ROLE_FORBIDDEN',
      );
      assert.throws(
        () => service.executePr({ action: 'open', cwd: child, kind: 'report', title: 'no', summary: 'no' }, cr),
        (err: unknown) => err instanceof PmError && err.code === 'PM_ROLE_FORBIDDEN',
      );

      // Owning child PM can merge its own PR
      const merged = service.executePr({ action: 'merge', cwd: child, prId: childPr.prId, expectedRevision: 1 }, childPm) as PrRecord;
      assert.equal(merged.state, 'merged');
    } finally {
      service.close();
    }
  });

  it('rejects forbidden caller identity keys, oversized summary/body, and idempotency conflicts', async () => {
    const repo = path.join(tmpRoot, 'repo');
    mkdirSync(repo, { recursive: true });

    const service = await PmService.open({ dbPath: ':memory:' });
    try {
      service.scopeRegister({ scopeRoot: repo, label: 'repo' });
      const actor: PmActor = { roleKind: 'interactive', actorKind: 'person', actorId: 'scott', cwd: repo };

      // Forbidden identity keys
      for (const badKey of ['authorKind', 'authorId', 'authorSessionId', 'originSessionId', 'jobId', 'attemptId']) {
        assert.throws(
          () => service.executeIssue({ action: 'create', cwd: repo, title: 'Spoof', [badKey]: 'evil' }, actor),
          (err: unknown) => err instanceof PmError && err.code === 'PM_ROLE_FORBIDDEN',
        );
      }

      // Summary limit: 400 emoji code points pass, 401 fail with PM_SUMMARY_TOO_LARGE
      const issue = service.executeIssue({ action: 'create', cwd: repo, title: 'Limits test' }, actor) as IssueRecord;
      service.executeIssue({ action: 'comment', cwd: repo, issueId: issue.issueId, summary: '😀'.repeat(400) }, actor);
      assert.throws(
        () => service.executeIssue({ action: 'comment', cwd: repo, issueId: issue.issueId, summary: '😀'.repeat(401) }, actor),
        (err: unknown) => err instanceof PmError && err.code === 'PM_SUMMARY_TOO_LARGE',
      );

      // Body limit: 8192 UTF-8 bytes pass, 8193 fail with PM_BODY_TOO_LARGE
      service.executeIssue({ action: 'comment', cwd: repo, issueId: issue.issueId, summary: 'ok', body: 'a'.repeat(8192) }, actor);
      assert.throws(
        () => service.executeIssue({ action: 'comment', cwd: repo, issueId: issue.issueId, summary: 'ok', body: 'a'.repeat(8193) }, actor),
        (err: unknown) => err instanceof PmError && err.code === 'PM_BODY_TOO_LARGE',
      );
      // Multibyte UTF-8: 2731 CJK chars = 8193 bytes > 8192
      assert.throws(
        () => service.executeIssue({ action: 'comment', cwd: repo, issueId: issue.issueId, summary: 'ok', body: '中'.repeat(2731) }, actor),
        (err: unknown) => err instanceof PmError && err.code === 'PM_BODY_TOO_LARGE',
      );

      // Idempotency replay returns identical record without duplicating
      const first = service.executeIssue(
        { action: 'create', cwd: repo, title: 'Idempotent issue', idempotencyKey: 'idem-1' },
        actor,
      ) as IssueRecord;
      const replay = service.executeIssue(
        { action: 'create', cwd: repo, title: 'Idempotent issue', idempotencyKey: 'idem-1' },
        actor,
      ) as IssueRecord;
      assert.equal(replay.issueId, first.issueId);
      assert.equal(replay.number, first.number);

      // Reusing same key with different payload throws PM_IDEMPOTENCY_CONFLICT
      assert.throws(
        () => service.executeIssue(
          { action: 'create', cwd: repo, title: 'Different title', idempotencyKey: 'idem-1' },
          actor,
        ),
        (err: unknown) => err instanceof PmError && err.code === 'PM_IDEMPOTENCY_CONFLICT',
      );
    } finally {
      service.close();
    }
  });
});
