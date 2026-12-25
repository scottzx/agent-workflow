/**
 * Phase 1B (`pm-1b-gateway-cli`) CLI tests for `acp-service pm <subcommand>`.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const BIN_PATH = resolve(import.meta.dirname, '../dist/bin/acp-service.js');

function runAcpService(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [BIN_PATH, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
    };
  }
}

test('acp-service --help lists pm subcommand and pm --help prints usage', () => {
  const unified = runAcpService(['--help']);
  assert.equal(unified.status, 0);
  assert.match(unified.stdout, /\bpm scope\|reindex\|issue\|pr/);

  const pmHelp = runAcpService(['pm', '--help']);
  assert.equal(pmHelp.status, 0);
  assert.match(pmHelp.stdout, /Usage: acp-service pm <command>/);
  assert.match(pmHelp.stdout, /scope register/);
  assert.match(pmHelp.stdout, /reindex/);
});

test('acp-service pm executes scope, issue, pr, reindex end-to-end and fails closed on unregistered cwd', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pm-cli-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dbPath = join(root, 'pm-index.sqlite');
  const projRoot = join(root, 'proj');
  const unregDir = join(root, 'unreg');
  mkdirSync(projRoot, { recursive: true });
  mkdirSync(unregDir, { recursive: true });

  // Unregistered directory fails closed with non-zero exit code.
  const denied = runAcpService(['pm', 'issue', 'list', '--db', dbPath, '--cwd', unregDir, '--json']);
  assert.notEqual(denied.status, 0);
  const deniedJsonLine = denied.stderr.split('\n').find(line => line.trim().startsWith('{')) ?? '';
  const deniedJson = JSON.parse(deniedJsonLine) as { code: string };
  assert.equal(deniedJson.code, 'PM_SCOPE_UNREGISTERED');

  // Register scope.
  const reg = runAcpService(['pm', 'scope', 'register', projRoot, '--label', 'cli-proj', '--db', dbPath, '--json']);
  assert.equal(reg.status, 0, reg.stderr);
  assert.equal((JSON.parse(reg.stdout) as { scopeRoot: string }).scopeRoot, projRoot);

  // List scopes.
  const scopes = runAcpService(['pm', 'scope', 'list', '--db', dbPath, '--json']);
  assert.equal(scopes.status, 0, scopes.stderr);
  assert.equal((JSON.parse(scopes.stdout) as unknown[]).length, 1);

  // Create issue & list.
  const created = runAcpService([
    'pm', 'issue', 'create',
    '--db', dbPath, '--cwd', projRoot,
    '--title', 'CLI smoke issue',
    '--kind', 'task',
    '--json',
  ]);
  assert.equal(created.status, 0, created.stderr);
  const issueId = (JSON.parse(created.stdout) as { issueId: string }).issueId;
  assert.match(issueId, /^iss_/);

  const issueList = runAcpService(['pm', 'issue', 'list', '--db', dbPath, '--cwd', projRoot, '--json']);
  assert.equal(issueList.status, 0, issueList.stderr);
  assert.equal((JSON.parse(issueList.stdout) as { total: number }).total, 1);

  // Open PR & list.
  const prOpen = runAcpService([
    'pm', 'pr', 'open',
    '--db', dbPath, '--cwd', projRoot,
    '--kind', 'report',
    '--title', 'CLI smoke PR',
    '--summary', 'Smoke test verified via CLI.',
    '--closes', issueId,
    '--payload', JSON.stringify({ report: { reportPaths: ['README.md'] } }),
    '--json',
  ]);
  assert.equal(prOpen.status, 0, prOpen.stderr);
  assert.match((JSON.parse(prOpen.stdout) as { prId: string }).prId, /^pr_/);

  const prList = runAcpService(['pm', 'pr', 'list', '--db', dbPath, '--cwd', projRoot, '--json']);
  assert.equal(prList.status, 0, prList.stderr);
  assert.equal((JSON.parse(prList.stdout) as { total: number }).total, 1);

  // Reindex.
  const reindex = runAcpService(['pm', 'reindex', projRoot, '--db', dbPath, '--json']);
  assert.equal(reindex.status, 0, reindex.stderr);
  assert.equal((JSON.parse(reindex.stdout) as { scopesScanned: number }).scopesScanned, 1);

  // Archive scope.
  const archived = runAcpService(['pm', 'scope', 'archive', projRoot, '--reason', 'done', '--db', dbPath, '--json']);
  assert.equal(archived.status, 0, archived.stderr);
  assert.equal((JSON.parse(archived.stdout) as { status: string }).status, 'archived');
});

test('S1: acp-service pm maps ZodError to PM_INVALID_STATE instead of PM_INDEX_UNAVAILABLE', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pm-cli-s1-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, 'pm-index.sqlite');
  const projRoot = join(root, 'proj');
  mkdirSync(projRoot, { recursive: true });

  const reg = runAcpService(['pm', 'scope', 'register', projRoot, '--db', dbPath, '--json']);
  assert.equal(reg.status, 0, reg.stderr);

  const badLimit = runAcpService(['pm', 'issue', 'list', '--db', dbPath, '--cwd', projRoot, '--limit', '999', '--json']);
  assert.notEqual(badLimit.status, 0);
  const line = badLimit.stderr.split('\n').find(l => l.trim().startsWith('{')) ?? '';
  const err = JSON.parse(line) as { code: string; message: string; details?: { issues?: unknown[] } };
  assert.equal(err.code, 'PM_INVALID_STATE');
  assert.ok(Array.isArray(err.details?.issues) && err.details.issues.length > 0);
});
