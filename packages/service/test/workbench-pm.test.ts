/**
 * Integration tests for the PM Issue & PR Workbench routes (`/workbench/pm/*` and `/workbench/ui/api/pm/*`)
 * plus workbench-ui hash routing for `#acp/pm`.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { hashForModule, moduleFromHash } from '../workbench-ui/src/routing.js';

const WORKBENCH_TOKEN = 'test-workbench-pm-token';
const SUPERAGENT_TOKEN = 'test-superagent-pm-ui-token';

async function setupGateway(t: TestContext) {
  const prevSuper = process.env.ONEAGENTS_SUPERAGENT_TOKEN;
  process.env.ONEAGENTS_SUPERAGENT_TOKEN = SUPERAGENT_TOKEN;
  t.after(() => {
    if (prevSuper === undefined) delete process.env.ONEAGENTS_SUPERAGENT_TOKEN;
    else process.env.ONEAGENTS_SUPERAGENT_TOKEN = prevSuper;
  });

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wb-pm-')));
  const projRoot = join(root, 'proj');
  const childDir = join(projRoot, 'web');
  mkdirSync(childDir, { recursive: true });

  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'gateway'),
    port: 0,
    storageBackend: 'json',
    remotes: {},
    workbench: { token: WORKBENCH_TOKEN },
    pollIntervalMs: 60_000,
  };
  const served = await serveA2AGateway(config, { report: false });
  t.after(async () => {
    try { await served.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${served.port}`;
  const origin = baseUrl;

  // Login as human on workbench page to obtain session cookie
  const loginRes = await fetch(`${baseUrl}/workbench/ui/api/session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ token: WORKBENCH_TOKEN }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get('set-cookie') ?? '';
  const cookie = setCookie.split(';')[0] ?? '';
  assert.ok(cookie.startsWith('acp_workbench='), 'expected acp_workbench session cookie');

  const pageFetch = (path: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}/workbench/ui/api${path}`, {
      ...init,
      headers: {
        Cookie: cookie,
        ...(init.method && init.method !== 'GET' ? { Origin: origin, 'Sec-Fetch-Site': 'same-origin' } : {}),
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });

  const bearerFetch = (path: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}/workbench${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${WORKBENCH_TOKEN}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });

  const invokeSuperagent = async (method: string, params: unknown) => {
    const res = await fetch(`${baseUrl}/invoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-1agents-superagent-token': SUPERAGENT_TOKEN,
      },
      body: JSON.stringify({ method, params }),
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  return { baseUrl, projRoot, childDir, served, pageFetch, bearerFetch, invokeSuperagent };
}

test('workbench-ui routing recognizes #acp/pm module', () => {
  assert.equal(moduleFromHash('#acp/pm'), 'pm');
  assert.equal(moduleFromHash('#acp/pm?tab=prs'), 'pm');
  assert.equal(hashForModule('pm'), '#acp/pm');
});

test('PM workbench routes fail open when DB uninitialized, enforce PAGE_ONLY_ROUTES, and support full Issue/PR MVP flow', async t => {
  const f = await setupGateway(t);

  // 1. Fail-open on empty gateway before pm-index.sqlite exists
  const emptyScopes = await f.bearerFetch('/pm/scopes');
  assert.equal(emptyScopes.status, 200);
  const emptyScopesBody = await emptyScopes.json() as { scopes: unknown[]; totals: { issuesOpen: number; prsTotal: number } };
  assert.deepEqual(emptyScopesBody.scopes, []);
  assert.equal(emptyScopesBody.totals.issuesOpen, 0);

  const emptyIssues = await f.bearerFetch('/pm/issues');
  assert.equal(emptyIssues.status, 200);
  assert.deepEqual((await emptyIssues.json() as { items: unknown[] }).items, []);

  // 2. Register two nested PM scopes
  const regParent = await f.invokeSuperagent('pm_scope_register', { scopeRoot: f.projRoot, label: 'Root Project' });
  assert.equal(regParent.status, 200);
  const regChild = await f.invokeSuperagent('pm_scope_register', { scopeRoot: f.childDir, label: 'Web UI' });
  assert.equal(regChild.status, 200);

  // 3. Bearer API cannot perform human PM writes (PAGE_ONLY_ROUTES)
  const bearerWrite = await f.bearerFetch('/pm/issues', {
    method: 'POST',
    body: JSON.stringify({ scopeRoot: f.projRoot, title: 'Blocked bearer write' }),
  });
  assert.equal(bearerWrite.status, 403);
  const bearerErr = await bearerWrite.json() as { error: string };
  assert.equal(bearerErr.error, 'page_action_required');

  // 4. Human creates an Issue via workbench page API
  const createRes = await f.pageFetch('/pm/issues', {
    method: 'POST',
    body: JSON.stringify({
      scopeRoot: f.childDir,
      title: 'Add PM Workbench MVP',
      kind: 'requirement',
      labels: ['ui', 'mvp'],
      acceptanceCriteria: ['List issues and PRs', 'Review and merge PR'],
      body: '## Context\nExpose PM issues and PRs on `/workbench/ui/`.',
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json() as { issueId: string; authorKind?: string; state?: string; number?: number; issue?: { issueId: string; authorKind: string; state: string } };
  const issueId = created.issueId ?? created.issue?.issueId;
  assert.ok(issueId && issueId.startsWith('iss_'), 'expected iss_* issueId');
  const createdDetailRes = await f.pageFetch(`/pm/issues/${encodeURIComponent(issueId)}`);
  assert.equal(createdDetailRes.status, 200);
  const createdDetail = await createdDetailRes.json() as { issue: { authorKind: string; state: string } };
  assert.equal(createdDetail.issue.authorKind, 'person');
  assert.equal(createdDetail.issue.state, 'open');

  // 5. Scopes endpoint reflects open issue count
  const scopesRes = await f.pageFetch('/pm/scopes');
  assert.equal(scopesRes.status, 200);
  const scopesBody = await scopesRes.json() as { scopes: Array<{ scopeRoot: string }>; countsByScope: Record<string, { issuesOpen: number }>; totals: { issuesOpen: number } };
  assert.equal(scopesBody.scopes.length, 2);
  assert.equal(scopesBody.countsByScope[f.childDir]?.issuesOpen, 1);
  assert.equal(scopesBody.totals.issuesOpen, 1);

  // 6. All-scopes and parent-subtree issue list both return the issue
  const allIssuesRes = await f.pageFetch('/pm/issues?state=open');
  assert.equal(allIssuesRes.status, 200);
  const allIssues = await allIssuesRes.json() as { total: number; items: Array<{ issueId: string; shortRef: string }> };
  assert.equal(allIssues.total, 1);
  assert.equal(allIssues.items[0]?.issueId, issueId);

  // 7. Comment, close, and reopen the issue from workbench page
  const cmtRes = await f.pageFetch(`/pm/issues/${encodeURIComponent(issueId)}/comments`, {
    method: 'POST',
    body: JSON.stringify({ summary: 'Looks good to ship MVP first.' }),
  });
  assert.equal(cmtRes.status, 200);

  const closeRes = await f.pageFetch(`/pm/issues/${encodeURIComponent(issueId)}/state`, {
    method: 'POST',
    body: JSON.stringify({ action: 'close', summary: 'Closing temporarily' }),
  });
  assert.equal(closeRes.status, 200);

  const reopenRes = await f.pageFetch(`/pm/issues/${encodeURIComponent(issueId)}/state`, {
    method: 'POST',
    body: JSON.stringify({ action: 'reopen', summary: 'Reopening for PR link' }),
  });
  assert.equal(reopenRes.status, 200);

  // 8. Open a PR linked to the issue via PmService directly (simulating PM agent delivery)
  const svc = await f.served.gateway.pm.getService();
  const openedPr = svc.executePr({
    action: 'open',
    cwd: f.childDir,
    title: 'feat(workbench): PM Issue & PR UI',
    kind: 'report',
    summary: 'Implemented /workbench/pm/* routes and #acp/pm UI tab.',
    closesIssues: [issueId],
    payload: { report: { reportPaths: ['docs/pm-ui.md'] } },
  }, { roleKind: 'interactive', actorKind: 'agent', actorId: 'pm-agent', cwd: f.childDir }) as { prId: string; revision: number };
  const prId = openedPr.prId;

  // 9. List PRs & fetch PR detail via workbench page
  const prsRes = await f.pageFetch('/pm/prs?state=all');
  assert.equal(prsRes.status, 200);
  const prsBody = await prsRes.json() as { total: number; items: Array<{ prId: string }> };
  assert.equal(prsBody.total, 1);
  assert.equal(prsBody.items[0]?.prId, prId);

  const prDetailRes = await f.pageFetch(`/pm/prs/${encodeURIComponent(prId)}`);
  assert.equal(prDetailRes.status, 200);
  const prDetail = await prDetailRes.json() as { pr: { prId: string; revision: number }; linkedIssues: Array<{ issueId: string }> };
  assert.equal(prDetail.linkedIssues.length, 1);
  assert.equal(prDetail.linkedIssues[0]?.issueId, issueId);

  // 10. Human approves and merges PR with autoCloseIssues=true
  const reviewRes = await f.pageFetch(`/pm/prs/${encodeURIComponent(prId)}/reviews`, {
    method: 'POST',
    body: JSON.stringify({
      verdict: 'approve',
      summary: 'Approved on workbench UI.',
      expectedRevision: prDetail.pr.revision,
    }),
  });
  assert.equal(reviewRes.status, 200);

  const mergeRes = await f.pageFetch(`/pm/prs/${encodeURIComponent(prId)}/merge`, {
    method: 'POST',
    body: JSON.stringify({
      summary: 'Merged via workbench UI.',
      expectedRevision: prDetail.pr.revision,
      autoCloseIssues: true,
    }),
  });
  assert.equal(mergeRes.status, 200);

  // 11. Verify issue is now closed and detail shows linked merged PR
  const finalIssueRes = await f.pageFetch(`/pm/issues/${encodeURIComponent(issueId)}`);
  assert.equal(finalIssueRes.status, 200);
  const finalIssue = await finalIssueRes.json() as { issue: { state: string }; linkedPrs: Array<{ prId: string; state: string }>; comments: unknown[] };
  assert.equal(finalIssue.issue.state, 'closed');
  assert.equal(finalIssue.linkedPrs[0]?.prId, prId);
  assert.equal(finalIssue.linkedPrs[0]?.state, 'merged');
  assert.ok(finalIssue.comments.length >= 2);
});
