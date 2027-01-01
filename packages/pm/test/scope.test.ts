import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  PmError,
  PmService,
  assertNoScopeCycle,
  formatAuthorTag,
  formatCommentFilename,
  formatNumberedDir,
  formatRelativeShortRef,
  isPathWithinOrEqual,
  normalizeScopePath,
  parseShortRef,
  resolvePmScopeRoot,
  slugifyTitle,
} from '../src/index.js';

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'acp-pm-scope-')));
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('scope resolution & whitelist', () => {
  it('supports Topology A: non-Git root + independent Git sub-repo + unregistered sibling', async () => {
    const ws = path.join(tmpRoot, 'workspace');
    const acp = path.join(ws, 'network', '1acp');
    const dshConfig = path.join(ws, 'harness', 'dsh-config');
    mkdirSync(path.join(acp, '.git'), { recursive: true });
    mkdirSync(path.join(dshConfig, 'src'), { recursive: true });

    const service = await PmService.open({ dbPath: ':memory:' });
    try {
      const rootScope = service.scopeRegister({ scopeRoot: ws, label: 'workspace' });
      const acpScope = service.scopeRegister({ scopeRoot: acp, label: '1acp' });

      assert.equal(rootScope.parentScopeRoot, null);
      assert.equal(acpScope.parentScopeRoot, rootScope.scopeRoot);
      assert.ok(existsSync(path.join(ws, '.1agents', 'pm', 'issues')));
      assert.ok(existsSync(path.join(ws, '.1agents', 'pm', 'prs')));
      assert.ok(existsSync(path.join(acp, '.1agents', 'pm', 'issues')));

      // Unregistered sibling falls back to nearest active ancestor (/workspace).
      assert.equal(service.resolveScope(path.join(dshConfig, 'src')), rootScope.scopeRoot);
      // Registered Git sub-repo resolves independently to itself.
      assert.equal(service.resolveScope(acp), acpScope.scopeRoot);
      // Unregistered sibling must NOT get a .1agents/pm directory created.
      assert.equal(existsSync(path.join(dshConfig, '.1agents', 'pm')), false);
    } finally {
      service.close();
    }
  });

  it('supports Topology B: Monorepo (.git at root) without collapsing registered sub-PMs', async () => {
    const repo = path.join(tmpRoot, 'monorepo');
    const frontend = path.join(repo, 'frontend');
    const backend = path.join(repo, 'backend');
    const authCore = path.join(backend, 'auth-core');
    const docs = path.join(repo, 'docs');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    mkdirSync(path.join(frontend, 'src'), { recursive: true });
    mkdirSync(path.join(authCore, 'lib'), { recursive: true });
    mkdirSync(docs, { recursive: true });

    const service = await PmService.open({ dbPath: ':memory:' });
    try {
      service.scopeRegister({ scopeRoot: repo, label: 'monorepo' });
      service.scopeRegister({ scopeRoot: frontend, label: 'frontend' });
      service.scopeRegister({ scopeRoot: backend, label: 'backend' });
      service.scopeRegister({ scopeRoot: authCore, label: 'auth-core' });

      assert.equal(service.resolveScope(path.join(frontend, 'src')), frontend);
      assert.equal(service.resolveScope(path.join(authCore, 'lib')), authCore);
      assert.equal(service.resolveScope(docs), repo);
    } finally {
      service.close();
    }
  });

  it('prevents prefix confusion (/proj-v2 must not match /proj)', () => {
    const proj = path.join(tmpRoot, 'proj');
    const projV2 = path.join(tmpRoot, 'proj-v2');
    mkdirSync(proj, { recursive: true });
    mkdirSync(projV2, { recursive: true });

    assert.equal(isPathWithinOrEqual(projV2, proj), false);
    assert.throws(
      () => resolvePmScopeRoot(projV2, [{ scopeRoot: proj, status: 'active' }]),
      (err: unknown) => err instanceof PmError && err.code === 'PM_SCOPE_UNREGISTERED',
    );
  });

  it('rejects relative paths and unregistered directories fail-closed', async () => {
    const unregistered = path.join(tmpRoot, 'unregistered');
    mkdirSync(unregistered, { recursive: true });

    assert.throws(
      () => normalizeScopePath('relative/path'),
      (err: unknown) => err instanceof PmError && err.code === 'PM_SCOPE_UNREGISTERED',
    );

    const service = await PmService.open({ dbPath: ':memory:' });
    try {
      assert.throws(
        () => service.resolveScope(unregistered),
        (err: unknown) => err instanceof PmError && err.code === 'PM_SCOPE_UNREGISTERED',
      );
      assert.throws(
        () => service.executeIssue(
          { action: 'create', cwd: unregistered, title: 'Should fail' },
          { roleKind: 'interactive', actorKind: 'person', actorId: 'scott', cwd: unregistered },
        ),
        (err: unknown) => err instanceof PmError && err.code === 'PM_SCOPE_UNREGISTERED',
      );
      assert.equal(existsSync(path.join(unregistered, '.1agents', 'pm')), false);
    } finally {
      service.close();
    }
  });

  it('restores managed 1ACP isolation worktrees to originalCwd without inspecting .git', async () => {
    const repo = path.join(tmpRoot, 'repo');
    const frontend = path.join(repo, 'frontend');
    const worktree = path.join(tmpRoot, 'managed-worktrees', 'abc123', 'tok-1');
    mkdirSync(path.join(frontend, 'src'), { recursive: true });
    mkdirSync(path.join(worktree, 'frontend', 'src'), { recursive: true });

    const service = await PmService.open({
      dbPath: ':memory:',
      getWorktreeMappings: () => [
        {
          worktreePath: worktree,
          originalCwd: frontend,
          executionCwd: path.join(worktree, 'frontend'),
          status: 'active',
        },
        {
          worktreePath: path.join(tmpRoot, 'removed-wt'),
          originalCwd: repo,
          status: 'removed',
        },
        {
          worktreePath: path.join(tmpRoot, 'awaiting-merge-wt'),
          originalCwd: frontend,
          executionCwd: path.join(tmpRoot, 'awaiting-merge-wt', 'frontend'),
          status: 'awaiting_manual_merge',
        },
      ],
    });
    try {
      service.scopeRegister({ scopeRoot: repo, label: 'repo' });
      service.scopeRegister({ scopeRoot: frontend, label: 'frontend' });

      // Mapping executionCwd -> originalCwd restores subdir paths cleanly.
      assert.equal(service.resolveScope(path.join(worktree, 'frontend', 'src')), frontend);

      // N1: awaiting_manual_merge worktree mappings remain active for scope resolution.
      const awaitingSrc = path.join(tmpRoot, 'awaiting-merge-wt', 'frontend', 'src');
      mkdirSync(awaitingSrc, { recursive: true });
      assert.equal(service.resolveScope(awaitingSrc), frontend);

      // A second worktree created at repo root maps directly back to repo.
      const rootWorktree = path.join(tmpRoot, 'managed-worktrees', 'abc123', 'tok-root');
      mkdirSync(path.join(rootWorktree, 'docs'), { recursive: true });
      const rootWtService = await PmService.open({
        dbPath: ':memory:',
        getWorktreeMappings: () => [
          {
            worktreePath: rootWorktree,
            originalCwd: repo,
            executionCwd: rootWorktree,
            status: 'active',
          },
        ],
      });
      try {
        rootWtService.scopeRegister({ scopeRoot: repo, label: 'repo' });
        rootWtService.scopeRegister({ scopeRoot: frontend, label: 'frontend' });
        assert.equal(rootWtService.resolveScope(rootWorktree), repo);
        assert.equal(rootWtService.resolveScope(path.join(rootWorktree, 'docs')), repo);
        assert.equal(rootWtService.resolveScope(path.join(rootWorktree, 'frontend')), frontend);
      } finally {
        rootWtService.close();
      }

      // Removed worktree mapping must NOT restore.
      const removedWt = path.join(tmpRoot, 'removed-wt');
      mkdirSync(removedWt, { recursive: true });
      assert.throws(
        () => service.resolveScope(removedWt),
        (err: unknown) => err instanceof PmError && err.code === 'PM_SCOPE_UNREGISTERED',
      );
    } finally {
      service.close();
    }
  });

  it('resolves symlinks via realpathSync and falls back on archive then reactivates cleanly', async () => {
    const repo = path.join(tmpRoot, 'repo');
    const frontend = path.join(repo, 'frontend');
    const linkToFrontend = path.join(tmpRoot, 'fe-link');
    mkdirSync(frontend, { recursive: true });
    symlinkSync(frontend, linkToFrontend);

    const service = await PmService.open({ dbPath: ':memory:' });
    try {
      service.scopeRegister({ scopeRoot: repo, label: 'repo' });
      service.scopeRegister({ scopeRoot: frontend, label: 'frontend' });
      assert.equal(service.resolveScope(linkToFrontend), frontend);

      const iss = service.executeIssue(
        { action: 'create', cwd: frontend, title: 'Frontend task' },
        { roleKind: 'interactive', actorKind: 'person', actorId: 'scott', cwd: frontend },
      ) as { issueId: string; filePath: string };
      assert.ok(existsSync(iss.filePath));

      // Archive frontend: cold files stay on disk, new cwd resolves back to repo.
      service.scopeArchive({ scopeRoot: frontend, reason: 'inactive 30d' });
      assert.ok(existsSync(iss.filePath));
      assert.equal(service.resolveScope(frontend), repo);

      // Explicit re-register reactivates frontend and clears archivedAt.
      const reactivated = service.scopeRegister({ scopeRoot: frontend, label: 'frontend' });
      assert.equal(reactivated.status, 'active');
      assert.equal(reactivated.archivedAt, null);
      assert.equal(service.resolveScope(frontend), frontend);

      // Archiving root with no active ancestor fails closed.
      service.scopeArchive({ scopeRoot: frontend });
      service.scopeArchive({ scopeRoot: repo });
      assert.throws(
        () => service.resolveScope(frontend),
        (err: unknown) => err instanceof PmError && err.code === 'PM_SCOPE_UNREGISTERED',
      );
    } finally {
      service.close();
    }
  });

  it('detects cycles in parentScopeRoot and linkedChildScopes', async () => {
    const a = path.join(tmpRoot, 'a');
    const b = path.join(tmpRoot, 'b');
    const c = path.join(tmpRoot, 'c');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    mkdirSync(c, { recursive: true });

    assert.throws(
      () => assertNoScopeCycle([], a, a, []),
      (err: unknown) => err instanceof PmError && err.code === 'PM_LINK_CYCLE',
    );

    const service = await PmService.open({ dbPath: ':memory:' });
    try {
      service.scopeRegister({ scopeRoot: a, label: 'a' });
      service.scopeRegister({ scopeRoot: b, label: 'b', parentScopeRoot: a });
      service.scopeRegister({ scopeRoot: c, label: 'c', parentScopeRoot: b });

      // c -> a via linkedChildScopes closes a cycle a -> b -> c -> a.
      assert.throws(
        () => service.scopeUpdate({ scopeRoot: c, linkedChildScopes: [a] }),
        (err: unknown) => err instanceof PmError && err.code === 'PM_LINK_CYCLE',
      );

      // Reparenting a under c closes a cycle.
      assert.throws(
        () => service.scopeUpdate({ scopeRoot: a, parentScopeRoot: c }),
        (err: unknown) => err instanceof PmError && err.code === 'PM_LINK_CYCLE',
      );

      // Referencing unregistered parent fails.
      const unreg = path.join(tmpRoot, 'unreg');
      writeFileSync(path.join(tmpRoot, 'marker'), 'ok');
      assert.throws(
        () => service.scopeRegister({ scopeRoot: unreg, parentScopeRoot: path.join(tmpRoot, 'missing') }),
        (err: unknown) => err instanceof PmError && err.code === 'PM_SCOPE_UNREGISTERED',
      );
    } finally {
      service.close();
    }
  });

  it('formats relative short refs, parses them, and builds deterministic slugs/filenames', () => {
    const root = '/workspace/monorepo';
    assert.equal(formatRelativeShortRef({ viewerScope: root, targetScope: root, number: 1, symbol: '#' }), '#1');
    assert.equal(formatRelativeShortRef({ viewerScope: root, targetScope: `${root}/frontend`, number: 1, symbol: '#' }), 'frontend#1');
    assert.equal(formatRelativeShortRef({ viewerScope: root, targetScope: `${root}/backend/auth-core`, number: 2, symbol: '!' }), 'backend/auth-core!2');
    assert.equal(
      formatRelativeShortRef({ viewerScope: root, targetScope: '/other/pkg', targetLabel: 'ext-pkg', number: 3, symbol: '#', isLinkedChild: true }),
      'ext-pkg#3',
    );
    const unrelated = formatRelativeShortRef({ viewerScope: root, targetScope: '/other/pkg', targetLabel: 'ext-pkg', number: 3, symbol: '#' });
    assert.match(unrelated, /^ext-pkg@[0-9a-f]{6}#3$/);

    assert.deepEqual(parseShortRef('#1', '#'), { qualifier: null, number: 1 });
    assert.deepEqual(parseShortRef('backend/auth-core!2', '!'), { qualifier: 'backend/auth-core', number: 2 });
    assert.equal(parseShortRef('iss_01j9pm00000000000000000001', '#'), null);

    assert.equal(slugifyTitle('完成 OAuth2 登录闭环'), 'oauth2');
    assert.equal(slugifyTitle('纯中文标题无字母'), 'item');
    assert.equal(formatNumberedDir(7, 'Login UI'), '0007-login-ui');
    assert.equal(formatNumberedDir(12345, 'Overflow'), '12345-overflow');
    assert.equal(formatCommentFilename(2, '2026-12-25T14:12:00.000Z', formatAuthorTag('system', 'system')), '0002-20261225T141200Z-system-pr.md');
  });
});
