import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  PmError,
  PmService,
  openPmDatabase,
  resolveSubtreeScopes,
  type IssueListResult,
  type IssueRecord,
  type PmActor,
} from '../src/index.js';

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'acp-pm-subtree-')));
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('SQLite STRICT DDL, recursive CTE subtree, and incremental reindex', () => {
  it('creates all 8 STRICT tables including pm_prs.labels_json and rejects non-WAL journal mode', async () => {
    const dbPath = path.join(tmpRoot, 'state', 'pm-index.sqlite');
    const db = await openPmDatabase(dbPath);
    try {
      const tables = db.all(`SELECT name, strict FROM pragma_table_list WHERE name LIKE 'pm_%' ORDER BY name`);
      const names = tables.map(t => String(t.name));
      assert.deepEqual(names, [
        'pm_comments',
        'pm_events',
        'pm_idempotency',
        'pm_issues',
        'pm_links',
        'pm_prs',
        'pm_schema_meta',
        'pm_scopes',
      ]);
      for (const table of tables) {
        assert.equal(Number(table.strict), 1, `${String(table.name)} must be STRICT`);
      }
      const prCols = db.all(`PRAGMA table_info('pm_prs')`).map(r => String(r.name));
      assert.ok(prCols.includes('labels_json'));
    } finally {
      db.close();
    }

    // Fail-closed WAL verification
    class FakeNonWalDatabase {
      prepare(sql: string) {
        if (sql.includes('journal_mode')) {
          return { get: () => ({ journal_mode: 'delete' }) };
        }
        return { get: () => undefined, all: () => [], run: () => ({ changes: 0, lastInsertRowid: 0 }) };
      }
      exec() {}
      close() {}
    }

    await assert.rejects(
      () => openPmDatabase(path.join(tmpRoot, 'bad.sqlite'), {
        sqliteModule: { DatabaseSync: FakeNonWalDatabase as never },
      }),
      (err: unknown) => err instanceof PmError && err.code === 'PM_INDEX_UNAVAILABLE',
    );
  });

  it('queries multi-level physical + linkedChildScopes subtrees with maxDepth, groupBy, and archived path compression', async () => {
    const root = path.join(tmpRoot, 'monorepo');
    const fe = path.join(root, 'frontend');
    const be = path.join(root, 'backend');
    const auth = path.join(be, 'auth-core');
    const ext = path.join(tmpRoot, 'external-shared');
    for (const d of [root, fe, be, auth, ext]) mkdirSync(d, { recursive: true });

    const service = await PmService.open({ dbPath: ':memory:' });
    try {
      service.scopeRegister({ scopeRoot: root, label: 'monorepo' });
      service.scopeRegister({ scopeRoot: fe, label: 'frontend' });
      service.scopeRegister({ scopeRoot: be, label: 'backend' });
      service.scopeRegister({ scopeRoot: auth, label: 'auth-core' });
      service.scopeRegister({ scopeRoot: ext, label: 'shared-sdk' });
      service.scopeUpdate({ scopeRoot: root, linkedChildScopes: [ext] });

      const actorFor = (cwd: string): PmActor => ({ roleKind: 'interactive', actorKind: 'person', actorId: 'scott', cwd });
      service.executeIssue({ action: 'create', cwd: root, title: 'Root req', kind: 'requirement' }, actorFor(root));
      service.executeIssue({ action: 'create', cwd: fe, title: 'FE task' }, actorFor(fe));
      service.executeIssue({ action: 'create', cwd: be, title: 'BE task' }, actorFor(be));
      service.executeIssue({ action: 'create', cwd: auth, title: 'Auth core task' }, actorFor(auth));
      service.executeIssue({ action: 'create', cwd: ext, title: 'Linked SDK task' }, actorFor(ext));

      // self
      const selfRes = service.executeIssue({ action: 'list', cwd: root, scopeMode: 'self' }, actorFor(root)) as IssueListResult;
      assert.equal(selfRes.total, 1);
      assert.equal(selfRes.items![0]!.shortRef, '#1');

      // children (depth 1: frontend, backend, linked shared-sdk)
      const childRes = service.executeIssue({ action: 'list', cwd: root, scopeMode: 'children' }, actorFor(root)) as IssueListResult;
      assert.equal(childRes.total, 3);
      assert.deepEqual(
        childRes.items!.map(i => i.shortRef).sort(),
        ['backend#1', 'frontend#1', 'shared-sdk#1'],
      );

      // subtree with maxDepth=1 excludes depth 2 (auth-core)
      const d1 = service.executeIssue({ action: 'list', cwd: root, scopeMode: 'subtree', maxDepth: 1 }, actorFor(root)) as IssueListResult;
      assert.equal(d1.total, 4);

      // full subtree grouped by scope includes auth-core#1 with relative shortRef
      const grouped = service.executeIssue(
        { action: 'list', cwd: root, scopeMode: 'subtree', maxDepth: 3, groupBy: 'scope' },
        actorFor(root),
      ) as IssueListResult;
      assert.equal(grouped.total, 5);
      assert.equal(grouped.groups!.length, 5);
      const authGroup = grouped.groups!.find(g => g.scopeRoot === auth)!;
      assert.equal(authGroup.depth, 2);
      assert.equal(authGroup.items[0]!.shortRef, 'backend/auth-core#1');

      // groupBy state
      const byState = service.executeIssue(
        { action: 'list', cwd: root, scopeMode: 'subtree', groupBy: 'state' },
        actorFor(root),
      ) as IssueListResult;
      assert.equal(byState.groups!.length, 1);
      assert.equal(byState.groups![0]!.state, 'open');

      // Path compression when intermediate `backend` is archived:
      // `auth-core` jumps to visible depth 1 under `children`!
      service.scopeArchive({ scopeRoot: be, reason: 'merged into core' });
      const activeChildren = resolveSubtreeScopes(service.db, root, { scopeMode: 'children', includeArchived: false });
      assert.ok(activeChildren.some(s => s.scopeRoot === auth && s.depth === 1));
      assert.ok(!activeChildren.some(s => s.scopeRoot === be));

      const withArchived = resolveSubtreeScopes(service.db, root, { scopeMode: 'subtree', includeArchived: true });
      assert.ok(withArchived.some(s => s.scopeRoot === be && s.depth === 1));
      assert.ok(withArchived.some(s => s.scopeRoot === auth && s.depth === 2));
    } finally {
      service.close();
    }
  });

  it('guards against cycles inside the recursive CTE even if DB rows contain a synthetic cycle', async () => {
    const a = path.join(tmpRoot, 'cyc-a');
    const b = path.join(tmpRoot, 'cyc-b');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });

    const service = await PmService.open({ dbPath: ':memory:' });
    try {
      service.scopeRegister({ scopeRoot: a, label: 'a' });
      service.scopeRegister({ scopeRoot: b, label: 'b', parentScopeRoot: a });
      // Force synthetic cycle directly in SQLite to verify CTE visited guard.
      service.db.run(`UPDATE pm_scopes SET linked_child_scopes_json = ?1 WHERE scope_root = ?2`, JSON.stringify([a]), b);
      const rows = resolveSubtreeScopes(service.db, a, { scopeMode: 'subtree', maxDepth: 8 });
      assert.deepEqual(rows.map(r => r.scopeRoot).sort(), [a, b].sort());
    } finally {
      service.close();
    }
  });

  it('reindexes incrementally by mtime+sha256, ignores unregistered siblings, and preserves rows when unreadable', async () => {
    const repo = path.join(tmpRoot, 'repo');
    const unregisteredSibling = path.join(tmpRoot, 'unregistered-sibling');
    mkdirSync(repo, { recursive: true });
    // Put a fake ISSUE.md in an unregistered directory; reindex MUST ignore it.
    const fakeIssueDir = path.join(unregisteredSibling, '.1agents', 'pm', 'issues', '0001-fake');
    mkdirSync(fakeIssueDir, { recursive: true });
    writeFileSync(path.join(fakeIssueDir, 'ISSUE.md'), '---\nschemaVersion: 1\ntype: issue\nid: iss_fake\n---\n');

    const service = await PmService.open({ dbPath: ':memory:' });
    try {
      service.scopeRegister({ scopeRoot: repo, label: 'repo' });
      const actor: PmActor = { roleKind: 'interactive', actorKind: 'person', actorId: 'scott', cwd: repo };
      const issue = service.executeIssue({ action: 'create', cwd: repo, title: 'Original title' }, actor) as IssueRecord;

      // First reindex sees unchanged file.
      const r1 = service.reindex();
      assert.equal(r1.scopesScanned, 1);
      assert.equal(r1.unchangedFiles, 1);
      assert.equal(r1.issuesUpserted, 0);

      // Manually edit ISSUE.md on disk -> reindex updates index.
      const raw = readFileSync(issue.filePath, 'utf8');
      writeFileSync(issue.filePath, raw.replace('Original title', 'Edited on disk'));
      // Ensure mtime differs even on coarse filesystems.
      const r2 = service.reindex({ force: false });
      assert.equal(r2.issuesUpserted, 1);
      const list = service.executeIssue({ action: 'list', cwd: repo }, actor) as IssueListResult;
      assert.equal(list.items![0]!.title, 'Edited on disk');
      assert.equal(r2.errors.length, 0);

      // Temporarily unreadable pm dir does NOT prune existing index rows (skip if running as root).
      if (process.getuid && process.getuid() !== 0) {
        const pmDir = path.join(repo, '.1agents', 'pm');
        chmodSync(pmDir, 0o000);
        try {
          const rUnreadable = service.reindex();
          assert.equal(rUnreadable.scopesScanned, 0);
          assert.equal(rUnreadable.issuesRemoved, 0);
        } finally {
          chmodSync(pmDir, 0o755);
        }
      }

      // Deleting the file when directory IS readable prunes it cleanly.
      unlinkSync(issue.filePath);
      const r3 = service.reindex();
      assert.equal(r3.issuesRemoved, 1);
      const afterDelete = service.executeIssue({ action: 'list', cwd: repo }, actor) as IssueListResult;
      assert.equal(afterDelete.total, 0);
    } finally {
      service.close();
    }
  });

  it('projects Todo PR summaries across multiple originSessionIds capped at 3 and excludes unrelated sessions', async () => {
    const repo = path.join(tmpRoot, 'rot-repo');
    mkdirSync(repo, { recursive: true });
    let tick = Date.parse('2026-12-26T00:00:00.000Z');
    const now = () => {
      tick += 1000;
      return new Date(tick);
    };

    const service = await PmService.open({ dbPath: ':memory:', now });
    try {
      service.scopeRegister({ scopeRoot: repo, label: 'rot-repo', roleId: 'sa-pm-rot' });
      const gen1: PmActor = { roleKind: 'pm', roleId: 'sa-pm-rot', actorKind: 'agent', actorId: 'sa-pm-rot', sessionId: 'sess-gen1', cwd: repo };
      const gen2: PmActor = { roleKind: 'pm', roleId: 'sa-pm-rot', actorKind: 'agent', actorId: 'sa-pm-rot', sessionId: 'sess-gen2', cwd: repo };
      const other: PmActor = { roleKind: 'interactive', actorKind: 'agent', actorId: 'sess-other', sessionId: 'sess-other', cwd: repo };

      const pr1 = service.executePr({
        action: 'open', cwd: repo, kind: 'report', todoId: 'todo-shared', title: 'Gen1 PR1', summary: 'First gen1 PR', payload: { report: {} },
      }, gen1) as { prId: string };
      const pr2 = service.executePr({
        action: 'open', cwd: repo, kind: 'report', todoId: 'todo-shared', title: 'Gen1 PR2', summary: 'Second gen1 PR', payload: { report: {} },
      }, gen1) as { prId: string };
      const otherPr = service.executePr({
        action: 'open', cwd: repo, kind: 'report', todoId: 'todo-shared', title: 'Other PR', summary: 'Unrelated session PR', payload: { report: {} },
      }, other) as { prId: string };
      const pr3 = service.executePr({
        action: 'open', cwd: repo, kind: 'report', todoId: 'todo-shared', title: 'Gen2 PR3', summary: 'First gen2 PR', payload: { report: {} },
      }, gen2) as { prId: string };
      const pr4 = service.executePr({
        action: 'open', cwd: repo, kind: 'report', todoId: 'todo-shared', title: 'Gen2 PR4', summary: 'Second gen2 PR', payload: { report: {} },
      }, gen2) as { prId: string };

      const summaries = service.getTodoPrSummaries(['todo-shared'], {
        originSessionIds: ['sess-gen2', 'sess-gen1'],
        viewerScope: repo,
        limitPerTodo: 3,
      });
      const rows = summaries['todo-shared'] ?? [];
      assert.deepEqual(rows.map(r => r.prId), [pr4.prId, pr3.prId, pr2.prId]);
      assert.equal(rows.some(r => r.prId === pr1.prId), false);
      assert.equal(rows.some(r => r.prId === otherPr.prId), false);
    } finally {
      service.close();
    }
  });
});
