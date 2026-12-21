/**
 * P0-2 regression: the real gateway must publish and dispatch `ticket_proposal_decide`, the method both
 * the unified coordinator MCP (`approval(action="decide_proposal")`) and the DSH coordinator call.
 *
 * No fake gateway: every RPC below goes through `serveA2AGateway`'s real HTTP `/invoke` and `/manifest`.
 * On the pre-fix implementation this file fails at the manifest capability check (`Unknown method`
 * follows as soon as the alias is invoked).
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createA2AApprovalMcpHandler } from '../src/a2a/approval-mcp.js';
import { serveA2AGateway } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import type { A2ABackend, A2APrepareInput, A2APreflightInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

class Backend implements A2ABackend {
  async preflight(input: A2APreflightInput) {
    return { ok: true, cwd: input.cwd, checkedAt: new Date().toISOString(), checks: [{ id: 'fixture-host', ok: true }] };
  }
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: input.sessionId ?? 'fixture-session', cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(_target: A2ATarget, _prompt: string, options: { signal: AbortSignal }): Promise<A2ARunResult> {
    return new Promise((_resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      if (options.signal.aborted) abort();
    });
  }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ticket-proposal-decide-'));
  const projectRoot = join(root, 'project');
  await mkdir(projectRoot, { recursive: true });
  await mkdir(join(root, 'docs', 'solutions'), { recursive: true });
  const backend = new Backend();
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const bridge = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const remoteUrl = await listen(bridge);
  host = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: remoteUrl,
    stateDirectory: join(root, 'host'), token: 'host-token' });
  const served = await serveA2AGateway({
    stateDirectory: join(root, 'state'), port: 0, remotes: { local: { url: remoteUrl, token: 'host-token' } },
    sessionHosts: { 'dsh-local': { kind: 'dsh', url: 'http://127.0.0.1:9', timeoutMs: 100 } },
    workbench: { projectRoot: root },
    pollIntervalMs: 60_000,
  }, { report: false });
  t.after(async () => {
    await served.close();
    await host.close();
    bridge.closeAllConnections();
    await new Promise<void>(resolve => bridge.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  return { root, projectRoot, served, base: `http://127.0.0.1:${served.port}` };
}

/** One real HTTP POST; the returned `Response` is kept so error status codes stay observable. */
function rawRpc(base: string, method: string, params: unknown): Promise<Response> {
  return fetch(`${base}/invoke`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }) });
}

async function rpc(base: string, method: string, params: unknown): Promise<Record<string, any>> {
  const response = await rawRpc(base, method, params);
  const body = await response.json().catch(() => undefined) as { error?: string } | undefined;
  assert.equal(response.status, 200, `${method} failed: ${body?.error ?? 'no body'}`);
  return body as unknown as Record<string, any>;
}

function proposalOf(ticket: Record<string, any>, proposalId: string): Record<string, any> | undefined {
  return (ticket.proposals as Array<Record<string, any>>).find(item => item.id === proposalId);
}

test('ticket_proposal and ticket_proposal_decide are real gateway methods; approval(decide_proposal) settles through the real dispatch', async t => {
  const { root, projectRoot, served, base } = await fixture(t);
  const origin = 'session-pm';
  const coach = { kind: 'coach', agent: 'coordinator', sessionId: 'coach-session' };

  // PM stamp and session binding are setup; the RPCs under test below all cross the real HTTP socket.
  await served.gateway.invoke('session_bind', { originSessionId: origin, host: 'dsh-local', sessionId: origin });
  await served.gateway.invoke('session_capability_declare', { originSessionId: origin, host: 'dsh-local', sessionId: origin,
    capabilities: { pm: true, resident: false, homeCwd: projectRoot } });

  const manifest = await (await fetch(`${base}/manifest`)).json() as {
    capabilities: string[]; methods: Record<string, { description?: string; parameters?: unknown; returns?: unknown }>;
  };
  // This is the P0-2 breakpoint: the pre-fix manifest has `ticket_proposal` but no decide alias.
  assert.equal(Object.hasOwn(manifest.methods, 'ticket_proposal'), true);
  assert.equal(Object.hasOwn(manifest.methods, 'ticket_proposal_decide'), true,
    'the gateway must publish ticket_proposal_decide, not only ticket_proposal');
  assert.equal(manifest.capabilities.includes('ticket_proposal_decide'), true);
  assert.ok(manifest.methods.ticket_proposal_decide!.parameters);
  assert.ok(manifest.methods.ticket_proposal_decide!.returns, 'the alias must inherit the ticket return contract');

  const submitted = await rpc(base, 'execution_submit', { originSessionId: origin, targetId: 'host:local',
    input: { cwd: projectRoot, prompt: 'proposal dispatch fixture', agentPreset: 'standard' } });
  const jobId = submitted.jobId as string, attemptId = submitted.attemptId as string, sessionId = submitted.sessionId as string;
  assert.ok(jobId && attemptId && sessionId);

  await rpc(base, 'ticket_open', { originSessionId: origin, jobId, roleId: 'pr-delivery', caseId: 'case-1' });
  await rpc(base, 'ticket_submit', { jobId, attemptId, sessionId });
  await rpc(base, 'ticket_checks', { originSessionId: origin, jobId, results: [] });
  await rpc(base, 'ticket_review', { originSessionId: origin, jobId, review: {
    verdict: 'revise', summary: 'four dispatch proposals', scores: { quality: 3 },
    issues: [{ where: 'gateway.ts', problem: 'missing alias', suggestion: 'add alias', severity: 'must' }],
    proposals: [
      { kind: 'check', text: 'canonical ticket_proposal success' },
      { kind: 'check', text: 'canonical ticket_proposal error' },
      { kind: 'check', text: 'decide alias error guard' },
      { kind: 'check', text: 'approval MCP success' },
    ],
  } });
  const raisedGovernance = await rpc(base, 'ticket_proposal_raise', { originSessionId: origin, jobId,
    kind: 'eval_change', text: 'add dispatch regression', evidence: 'ticket-proposal-decide-gateway.test.ts' });
  const governanceId = (raisedGovernance.proposals as Array<Record<string, any>>)
    .find(item => item.kind === 'eval_change')?.id as string;
  assert.ok(governanceId);
  const before = await rpc(base, 'ticket_get', { originSessionId: origin, jobId });
  const proposals = (before.proposals as Array<Record<string, any>>).filter(item => item.kind === 'check');
  assert.equal(proposals.length, 4);
  const [canonicalOk, canonicalError, aliasError, mcpOk] = proposals.map(item => item.id as string);
  for (const proposalId of [canonicalOk, canonicalError, aliasError, mcpOk]) {
    assert.equal(proposalOf(before, proposalId)?.state, 'open');
  }

  // 1. Canonical method still succeeds with an explicit coach actor (backwards compatible).
  const settled = await rpc(base, 'ticket_proposal', { originSessionId: origin, jobId, proposalId: canonicalOk,
    state: 'accepted', note: 'canonical coach', by: coach });
  assert.equal(proposalOf(settled, canonicalOk)?.state, 'accepted');

  // 2. Canonical method error: an RPC caller may not omit the actor and silently become a person.
  const omittedActor = await rawRpc(base, 'ticket_proposal', { originSessionId: origin, jobId,
    proposalId: canonicalError, state: 'accepted' });
  assert.equal(omittedActor.status, 403);
  assert.equal((await omittedActor.json() as { error: string }).error, 'forbidden');
  const afterOmitted = await rpc(base, 'ticket_get', { originSessionId: origin, jobId });
  assert.equal(proposalOf(afterOmitted, canonicalError)?.state, 'open');

  // 3. The new alias accepts the MCP/DSH `decidedBy` shape and settles the same ledger record.
  const aliasSettled = await rpc(base, 'ticket_proposal_decide', { originSessionId: origin, jobId,
    proposalId: canonicalError, state: 'accepted', note: 'alias coach', decidedBy: coach });
  assert.equal(proposalOf(aliasSettled, canonicalError)?.state, 'accepted');
  // An accepted alias proposal must enqueue exactly the same backlog row as the canonical method.
  const backlog = await readFile(join(root, 'docs', 'solutions', 'backlog.jsonl'), 'utf8');
  assert.match(backlog, new RegExp(`ticket:${jobId}:${canonicalError}`));

  // 4. Alias error guard: no agent can claim a person through `decidedBy`, and stale rounds fail closed.
  const personClaim = await rawRpc(base, 'ticket_proposal_decide', { originSessionId: origin, jobId,
    proposalId: aliasError, state: 'accepted', decidedBy: { kind: 'person' } });
  assert.equal(personClaim.status, 403, 'a coach channel must refuse a person actor');
  assert.equal((await personClaim.json() as { error: string }).error, 'forbidden');

  // Governance proposals are two-key, human-only even when the caller sends a coach `decidedBy`.
  const governanceClaim = await rawRpc(base, 'ticket_proposal_decide', { originSessionId: origin, jobId,
    proposalId: governanceId, state: 'accepted', decidedBy: coach });
  assert.equal(governanceClaim.status, 403, 'a coach cannot self-approve a governance proposal');
  const governanceBody = await governanceClaim.json() as { error: string; message: string };
  assert.equal(governanceBody.error, 'forbidden');
  assert.match(governanceBody.message, /治理提议|person/);
  const afterGovernance = await rpc(base, 'ticket_get', { originSessionId: origin, jobId });
  assert.equal(proposalOf(afterGovernance, governanceId)?.state, 'open');

  const staleRound = await rawRpc(base, 'ticket_proposal_decide', { originSessionId: origin, jobId,
    proposalId: aliasError, state: 'accepted', decidedBy: coach, expectedRound: 99 });
  // `/invoke` maps TicketError('conflict') to 400 with the raw message (the workbench route maps it to 409).
  assert.equal(staleRound.status, 400);
  assert.deepEqual(Object.keys(await staleRound.clone().json() as Record<string, unknown>), ['error']);
  assert.match((await staleRound.json() as { error: string }).error, /新轮次/);

  const staleAttempt = await rawRpc(base, 'ticket_proposal_decide', { originSessionId: origin, jobId,
    proposalId: aliasError, state: 'accepted', decidedBy: coach, expectedAttemptId: 'stale-attempt' });
  assert.equal(staleAttempt.status, 400);
  assert.match((await staleAttempt.json() as { error: string }).error, /新执行轮次/);

  // The gateway accepts expectedRound: 0 like the MCP/coordinator schemas, then rejects it as stale.
  const zeroRound = await rawRpc(base, 'ticket_proposal_decide', { originSessionId: origin, jobId,
    proposalId: aliasError, state: 'accepted', decidedBy: coach, expectedRound: 0 });
  assert.equal(zeroRound.status, 400);
  assert.match((await zeroRound.json() as { error: string }).error, /新轮次/);
  const afterErrors = await rpc(base, 'ticket_get', { originSessionId: origin, jobId });
  assert.equal(proposalOf(afterErrors, aliasError)?.state, 'open');

  // 5. The unified MCP tool reaches the same real gateway dispatch, not a fake fetch handler.
  const mcp = createA2AApprovalMcpHandler({ gatewayUrl: base, fetch: globalThis.fetch,
    defaultOriginSessionId: origin, defaultSessionHost: 'dsh-local', defaultHostSessionId: origin,
    autoBindDefaultSession: false, coachAgent: 'coordinator', coachSessionId: 'coach-session' });
  const approved = await mcp.invokeTool('approval', { action: 'decide_proposal', jobId, proposalId: mcpOk,
    state: 'accepted', note: 'mcp coach', expectedAttemptId: attemptId, expectedRound: 1 });
  assert.equal(approved.isError, undefined, approved.content[0]?.text);
  const approvedBody = JSON.parse(approved.content[0]!.text) as Record<string, any>;
  assert.equal(proposalOf(approvedBody, mcpOk)?.state, 'accepted');

  const missing = await mcp.invokeTool('approval', { action: 'decide_proposal', jobId,
    proposalId: 'no-such-proposal', state: 'accepted' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0]!.text, /没有提议|proposal/i);

  // Fixture used only to keep the gateway state directory explicit in failure reports.
  assert.equal(typeof root, 'string');
});
