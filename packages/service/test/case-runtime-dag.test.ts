import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createA2AServer } from '../src/a2a/server.js';
import { RemoteAgentGateway, REMOTE_AGENT_METHODS } from '../src/a2a/gateway.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';
import { CASE_RETURNS } from '../src/a2a/method-returns.js';
import {
  appendCaseNode, assertNoCaseGraphCycle, assertPassedCaseNodesUnchanged, caseMandateEnvelopeSchema,
  createCaseGraph, createCaseRouteProposal, decideCaseRouteProposal, evaluateAutoRouteEligibility,
  type CaseGraphState,
} from '../src/execution/case-dag.js';
import { openCase } from '../src/execution/cases.js';
import { createProcessRequest } from '../src/execution/process-request.js';

const origin = 'case-runtime-origin';
const now = '2026-12-03T12:00:00.000Z';
const digest = 'a'.repeat(64);
const roots: string[] = [];
function root(): string { const value = mkdtempSync(join(tmpdir(), 'case-dag-')); roots.push(value); return value; }
process.on('exit', () => { for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true }); });

function gateway(dir: string, storageBackend: 'json' | 'sqlite' = 'sqlite'): RemoteAgentGateway {
  return new RemoteAgentGateway({ stateDirectory: dir, remotes: {}, storageBackend, pollIntervalMs: 60_000,
    capacityDirectory: join(dir, 'capacity') });
}
async function opened(gw: RemoteAgentGateway, extra: Record<string, unknown> = {}): Promise<string> {
  const record = await gw.invoke('case_open', { originSessionId: origin, goal: 'Ship the case runtime', ...extra }) as { caseId: string };
  return record.caseId;
}
async function append(gw: RemoteAgentGateway, caseId: string, extra: Record<string, unknown>): Promise<any> {
  return gw.invoke('case_node_append', { originSessionId: origin, caseId, action: 'continue', brief: 'next node', ...extra });
}
function job(gw: RemoteAgentGateway, caseId: string, status: 'working' | 'completed' = 'working') {
  const prepared = gw.ledger.prepare({ originSessionId: origin, caseId, targetSnapshot: { targetId: 'executor' }, input: { prompt: 'work' } });
  gw.ledger.markDispatching(prepared.attempt.attemptId);
  gw.ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', taskId: `task-${prepared.job.jobId}`, sessionId: `session-${prepared.job.jobId}` },
    status === 'completed' ? { executionStatus: 'completed', resultRevision: 'r1', resultDigest: digest, resultAvailable: true, artifactLinks: [] }
      : { executionStatus: 'working' });
  return prepared.job.jobId;
}

test('immutable acyclic nodes reuse a session slot for handoff and return without a graph cycle', () => {
  let graph = createCaseGraph(now);
  graph = appendCaseNode(graph, { nodeId: 'n1', brief: 'implement', action: 'continue', sessionSlot: 'S_A' }, now);
  graph.nodes.n1!.status = 'passed';
  const frozen = structuredClone(graph.nodes.n1);
  graph = appendCaseNode(graph, { nodeId: 'n2', brief: 'review', action: 'handoff', sessionSlot: 'S_B', fromNodeId: 'n1', dependsOn: ['n1'] }, now);
  graph = appendCaseNode(graph, { nodeId: 'n3', brief: 'revise', action: 'handoff', sessionSlot: 'S_A', fromNodeId: 'n2', dependsOn: ['n2'], returnToSlot: 'S_A' }, now);
  assertNoCaseGraphCycle(graph);
  assert.deepEqual(graph.nodes.n1, frozen, 'passed node stays byte-identical');
  assert.equal(graph.nodes.n3!.sessionSlot, 'S_A');
  assert.deepEqual(graph.edges.map(edge => [edge.fromNodeId, edge.toNodeId]), [['n1', 'n2'], ['n2', 'n3']]);
  assert.equal(graph.sessionSlots.S_A!.updatedAt, now);
  assert.throws(() => assertPassedCaseNodesUnchanged(graph, { ...graph, nodes: { ...graph.nodes, n1: { ...graph.nodes.n1!, brief: 'rewrite' } } }), /immutable/);
});

test('self/missing dependencies fail closed and maxCycles blocks the attempted return node', () => {
  const graph = createCaseGraph(now, 1);
  assert.throws(() => appendCaseNode(graph, { nodeId: 'self', brief: 'x', action: 'continue', sessionSlot: 'A', dependsOn: ['self'] }), /itself/);
  assert.throws(() => appendCaseNode(graph, { nodeId: 'x', brief: 'x', action: 'continue', sessionSlot: 'A', dependsOn: ['ghost'] }), /Unknown dependency/);
  assert.throws(() => appendCaseNode(graph, { nodeId: 'x', brief: 'x', action: 'continue', sessionSlot: 'A', fromNodeId: 'ghost' }), /Unknown source/);
  const edgeCycle: CaseGraphState = { ...graph, nodeOrder: ['a', 'b'],
    nodes: { a: { nodeId: 'a', brief: 'a', dependsOn: [], action: 'continue', sessionSlot: 'A', autonomy: 'manual', status: 'pending', createdAt: now, updatedAt: now },
      b: { nodeId: 'b', brief: 'b', dependsOn: [], action: 'continue', sessionSlot: 'B', autonomy: 'manual', status: 'pending', createdAt: now, updatedAt: now } },
    edges: [{ edgeId: 'ab', fromNodeId: 'a', toNodeId: 'b', action: 'continue', autonomy: 'manual', createdAt: now },
      { edgeId: 'ba', fromNodeId: 'b', toNodeId: 'a', action: 'continue', autonomy: 'manual', createdAt: now }] };
  assert.throws(() => assertNoCaseGraphCycle(edgeCycle), /cycle detected/);
  let next = appendCaseNode(graph, { nodeId: 'n1', brief: 'one', action: 'continue', sessionSlot: 'A' }, now);
  next = appendCaseNode(next, { nodeId: 'n2', brief: 'two', action: 'handoff', sessionSlot: 'B', fromNodeId: 'n1' }, now);
  next = appendCaseNode(next, { nodeId: 'n3', brief: 'return', action: 'handoff', sessionSlot: 'A', fromNodeId: 'n2', returnToSlot: 'A' }, now);
  assert.equal(next.cycleCounts['B->A'], 1);
  next = appendCaseNode(next, { nodeId: 'n4', brief: 'again', action: 'handoff', sessionSlot: 'B', fromNodeId: 'n3', returnToSlot: 'A' }, now);
  next = appendCaseNode(next, { nodeId: 'n5', brief: 'over budget', action: 'handoff', sessionSlot: 'A', fromNodeId: 'n4', returnToSlot: 'A' }, now);
  assert.equal(next.nodes.n5!.status, 'blocked');
  assert.equal(next.nodes.n5!.gateSummary, 'cycle_limit_exceeded');
  assert.equal(next.edges.length, 3, 'a blocked route adds no edge');
  assert.equal(next.cycleCounts['B->A'], 1, 'a blocked attempt consumes no budget');
  let repeated = createCaseGraph(now, 1);
  repeated = appendCaseNode(repeated, { nodeId: 'a1', brief: 'a', action: 'continue', sessionSlot: 'A' }, now);
  repeated = appendCaseNode(repeated, { nodeId: 'b1', brief: 'b', action: 'handoff', sessionSlot: 'B', fromNodeId: 'a1' }, now);
  repeated = appendCaseNode(repeated, { nodeId: 'a2', brief: 'a', action: 'handoff', sessionSlot: 'A', fromNodeId: 'b1' }, now);
  repeated = appendCaseNode(repeated, { nodeId: 'b2', brief: 'b', action: 'handoff', sessionSlot: 'B', fromNodeId: 'a2' }, now);
  assert.equal(repeated.cycleCounts['A->B'], 1, 'the repeated directed slot pair is a circuit even without returnToSlot');
  repeated = appendCaseNode(repeated, { nodeId: 'b3', brief: 'over', action: 'handoff', sessionSlot: 'B', fromNodeId: 'a2' }, now);
  assert.equal(repeated.nodes.b3!.status, 'blocked');
});

test('mandate paths and every auto-route safety downgrade are explicit; a fully proven route is eligible', () => {
  for (const bad of ['/etc/passwd', '../escape', 'safe/../../escape', 'C:/Windows', 'safe\\escape']) {
    assert.equal(caseMandateEnvelopeSchema.safeParse({ writeScope: { ownedPaths: [bad] } }).success, false, bad);
  }
  let graph = appendCaseNode(createCaseGraph(now), { nodeId: 'n1', brief: 'gated', action: 'continue', sessionSlot: 'A', hasAutoGate: true }, now);
  const mandate = { allowedTargets: ['reviewer'], allowAutoHandoff: true, maxRisk: 'medium' as const };
  const base = { sourceNode: graph.nodes.n1, graph, action: 'handoff' as const, targetId: 'reviewer', riskLevel: 'medium' as const,
    mandateEnvelope: mandate, sessionSlot: 'B', returnToSlot: 'A' };
  assert.deepEqual(evaluateAutoRouteEligibility(base), { eligible: true, effectiveAutonomy: 'auto' });
  assert.equal(evaluateAutoRouteEligibility({ ...base, sourceNode: { ...graph.nodes.n1!, hasAutoGate: false } }).downgradeReason, 'missing_auto_gate');
  assert.equal(evaluateAutoRouteEligibility({ ...base, mandateEnvelope: { ...mandate, allowAutoHandoff: false } }).downgradeReason, 'auto_handoff_not_allowed');
  assert.equal(evaluateAutoRouteEligibility({ ...base, targetId: 'other' }).downgradeReason, 'target_not_allowed');
  assert.equal(evaluateAutoRouteEligibility({ ...base, action: 'continue', mandateEnvelope: undefined }).downgradeReason, 'auto_targets_not_configured');
  assert.equal(evaluateAutoRouteEligibility({ ...base, riskLevel: 'high' }).downgradeReason, 'high_risk_requires_review');
  assert.equal(evaluateAutoRouteEligibility({ ...base, mandateEnvelope: { ...mandate, maxRisk: 'low' } }).downgradeReason, 'risk_exceeds_mandate');
  graph = appendCaseNode(graph, { nodeId: 'n2', brief: 'review', action: 'handoff', sessionSlot: 'B', fromNodeId: 'n1', returnToSlot: 'A' }, now);
  graph = appendCaseNode(graph, { nodeId: 'n3', brief: 'revise', action: 'continue', sessionSlot: 'A', fromNodeId: 'n2', returnToSlot: 'A' }, now);
  const limited = createCaseGraph(now, 1);
  const source = { ...graph.nodes.n1!, hasAutoGate: true };
  assert.equal(evaluateAutoRouteEligibility({ ...base, sourceNode: source, graph: { ...limited, cycleCounts: { 'A->B': 1 } } }).downgradeReason, 'cycle_limit_exceeded');
  const proposed = createCaseRouteProposal(graph, { proposalId: 'p1', fromNodeId: 'n1', action: 'handoff', sessionSlot: 'B', brief: 'review',
    requestedAutonomy: 'auto', targetId: 'reviewer', riskLevel: 'high' }, mandate, now);
  assert.equal(proposed.proposal.effectiveAutonomy, 'propose');
  assert.equal(proposed.proposal.downgradeReason, 'high_risk_requires_review');
});

test('RPC propose/decide approves with briefOverride, rejects without a node, and reserves risky proposals for person', async () => {
  const gw = gateway(root());
  try {
    const caseId = await opened(gw, { mandateEnvelope: { allowedTargets: ['reviewer'], allowAutoHandoff: true } });
    await append(gw, caseId, { nodeId: 'n1', sessionSlot: 'executor', hasAutoGate: true });
    const risky = await gw.invoke('case_route_propose', { originSessionId: origin, caseId, fromNodeId: 'n1', action: 'handoff',
      sessionSlot: 'reviewer', targetId: 'reviewer', brief: 'review', requestedAutonomy: 'auto', riskLevel: 'high' }) as any;
    assert.equal(risky.autoEligible, false);
    assert.equal(risky.proposal.downgradeReason, 'high_risk_requires_review');
    // The RPC result must be a detached snapshot, not a reference into the live ledger overlay.
    risky.proposal.riskLevel = 'low'; risky.proposal.status = 'approved'; risky.proposal.downgradeReason = undefined;
    await assert.rejects(gw.invoke('case_route_decide', { originSessionId: origin, caseId, proposalId: risky.proposal.proposalId,
      decision: 'approve', decidedBy: { kind: 'coach' } }), /require a person/);
    const approved = await gw.invoke('case_route_decide', { originSessionId: origin, caseId, proposalId: risky.proposal.proposalId,
      decision: 'approve', decidedBy: { kind: 'person', id: 'owner' }, briefOverride: 'review the frozen result' }) as any;
    assert.equal(approved.node.brief, 'review the frozen result');
    assert.equal(approved.node.executionStatus, 'not_started');
    assert.equal(approved.node.reviewStatus, 'pending');
    assert.equal(approved.node.pendingApprovalId, null);
    assert.equal(approved.node.dependsOn[0], 'n1');
    assert.equal(approved.graph.edges.at(-1).toNodeId, approved.node.nodeId);
    const ordinary = await gw.invoke('case_route_propose', { originSessionId: origin, caseId, fromNodeId: 'n1', action: 'continue',
      sessionSlot: 'executor', brief: 'continue' }) as any;
    const rejected = await gw.invoke('case_route_decide', { originSessionId: origin, caseId, proposalId: ordinary.proposal.proposalId,
      decision: 'reject', decidedBy: { kind: 'coach' }, note: 'not needed' }) as any;
    assert.equal(rejected.proposal.status, 'rejected');
    assert.equal(rejected.graph.nodes[rejected.proposal.createdNodeId ?? 'missing'], undefined);
    assert.equal((await gw.invoke('case_graph_get', { originSessionId: origin, caseId }) as any).nodes.length, 2);
  } finally { await gw.close(); }
});

test('auto append without a gate becomes a pending proposal and never a runnable node', async () => {
  const gw = gateway(root());
  try {
    const caseId = await opened(gw, { mandateEnvelope: { allowedTargets: ['reviewer'], allowAutoHandoff: true } });
    await append(gw, caseId, { nodeId: 'n1', sessionSlot: 'executor' });
    const result = await append(gw, caseId, { nodeId: 'n2', fromNodeId: 'n1', action: 'handoff', sessionSlot: 'reviewer',
      targetId: 'reviewer', autonomy: 'auto', dispatch: false });
    assert.equal(result.node, undefined);
    assert.equal(result.proposal.status, 'pending');
    assert.equal(result.proposal.downgradeReason, 'missing_auto_gate');
    assert.equal(result.graph.nodes.n2, undefined);
    assert.equal(result.graph.pendingRouteProposalCount, 1);
    const eligibleCase = await opened(gw, { mandateEnvelope: { allowedTargets: ['reviewer'], allowAutoHandoff: true } });
    await append(gw, eligibleCase, { nodeId: 'gated', sessionSlot: 'executor', hasAutoGate: true });
    const proposed = await gw.invoke('case_route_propose', { originSessionId: origin, caseId: eligibleCase, fromNodeId: 'gated',
      action: 'handoff', sessionSlot: 'reviewer', targetId: 'reviewer', brief: 'review', requestedAutonomy: 'auto' }) as any;
    assert.equal(proposed.autoEligible, true);
    assert.equal(proposed.proposal.downgradeReason, undefined);
    const automatic = await append(gw, eligibleCase, { nodeId: 'auto', fromNodeId: 'gated', action: 'handoff', sessionSlot: 'reviewer',
      targetId: 'reviewer', autonomy: 'auto' });
    assert.equal(automatic.node.autonomy, 'auto');
    assert.equal(automatic.proposal, undefined);
  } finally { await gw.close(); }
});

test('case graph projection includes live execution/review/approval facts and survives SQLite and JSON restart', async () => {
  for (const storageBackend of ['sqlite', 'json'] as const) {
    const dir = root();
    let gw = gateway(dir, storageBackend);
    const caseId = await opened(gw, { externalRef: { ticketId: 'T-1', mandateId: 'M-1' }, mandateEnvelope: { maxCycles: 3 } });
    const completedJob = job(gw, caseId, 'completed');
    const attempt = gw.ledger.get(origin, completedJob).currentAttemptId;
    gw.ledger.acceptance(origin, completedJob, { attemptId: attempt, resultRevision: 'r1', resultDigest: digest, reviewStatus: 'accepted' });
    const workingJob = job(gw, caseId, 'working');
    await append(gw, caseId, { nodeId: 'done', sessionSlot: 'executor', jobId: completedJob });
    await append(gw, caseId, { nodeId: 'active', fromNodeId: 'done', sessionSlot: 'reviewer', jobId: workingJob });
    const request = createProcessRequest({ jobId: workingJob, attemptId: gw.ledger.get(origin, workingJob).currentAttemptId,
      sessionId: 'session-active', kind: 'permission', toolTitle: 'bash' }, new Date(), 60_000);
    (gw as unknown as { state: { processRequests: unknown[] } }).state.processRequests = [request];
    const before = await gw.invoke('case_graph_get', { originSessionId: origin, caseId }) as any;
    assert.equal(before.externalRef.ticketId, 'T-1');
    assert.equal(before.graphVersion, 2);
    assert.ok(before.lastEventSeq > 0);
    assert.deepEqual(before.activeNodeIds, ['done', 'active']);
    assert.equal(before.pendingRouteProposalCount, 0);
    assert.equal(before.nodes.find((node: any) => node.nodeId === 'done').executionStatus, 'completed');
    assert.equal(before.nodes.find((node: any) => node.nodeId === 'done').reviewStatus, 'accepted');
    assert.equal(before.nodes.find((node: any) => node.nodeId === 'active').executionStatus, 'working');
    assert.equal(before.nodes.find((node: any) => node.nodeId === 'active').pendingApprovalId, request.requestId);
    assert.equal(before.sessionSlots.reviewer.jobId, workingJob);
    await gw.close();
    gw = gateway(dir, storageBackend);
    const after = await gw.invoke('case_graph_get', { originSessionId: origin, caseId }) as any;
    assert.equal(after.externalRef.mandateId, 'M-1');
    assert.equal(after.graphVersion, before.graphVersion);
    assert.equal(after.lastEventSeq, before.lastEventSeq);
    assert.equal(after.nodes.length, 2);
    assert.equal(after.nodes.find((node: any) => node.nodeId === 'active').jobId, workingJob);
    await gw.close();
  }
});

test('ledger updateCase freezes passed nodes and rolls back a rejected rewrite without an event', async () => {
  const gw = gateway(root());
  try {
    const caseId = await opened(gw);
    await append(gw, caseId, { nodeId: 'n1', sessionSlot: 'executor' });
    const passed = gw.ledger.updateCase(origin, caseId, record => { record.graph!.nodes.n1!.status = 'passed'; });
    assert.equal(passed.graph!.graphVersion, 2);
    const eventsBefore = gw.ledger.readonlyState().events.length;
    assert.throws(() => gw.ledger.updateCase(origin, caseId, record => { record.graph!.nodes.n1!.brief = 'rewrite history'; }), /immutable/);
    assert.equal(gw.ledger.findCase(origin, caseId)!.graph!.graphVersion, 2);
    assert.equal(gw.ledger.readonlyState().events.length, eventsBefore);
  } finally { await gw.close(); }
});

test('case open is idempotent, mandate conflicts and cross-origin access fail closed without orphan jobs', async () => {
  const gw = gateway(root());
  try {
    const caseId = await opened(gw, { caseId: 'fixed', mandateEnvelope: { maxCycles: 2 } });
    const again = await gw.invoke('case_open', { originSessionId: origin, caseId, goal: 'Ship the case runtime', mandateEnvelope: { maxCycles: 2 } }) as any;
    assert.equal(again.caseId, caseId);
    await assert.rejects(gw.invoke('case_open', { originSessionId: origin, caseId, goal: 'Ship the case runtime', mandateEnvelope: { maxCycles: 9 } }), /another mandateEnvelope/);
    await assert.rejects(gw.invoke('case_graph_get', { originSessionId: 'other', caseId }), /No such case/);
    const jobsBefore = Object.keys(gw.ledger.readonlyState().jobs).length;
    await assert.rejects(append(gw, caseId, { nodeId: 'bad', dependsOn: ['missing'] }), /Unknown dependency/);
    await assert.rejects(append(gw, caseId, { nodeId: '__proto__', sessionSlot: 'executor' }), /reserved object key|already exists/);
    await assert.rejects(append(gw, caseId, { nodeId: 'bad-slot', sessionSlot: '__proto__' }), /reserved object key/);
    await assert.rejects(append(gw, caseId, { nodeId: 'bad-cycle', sessionSlot: 'executor', cycleKey: '__proto__' }), /reserved object key/);
    await assert.rejects(append(gw, caseId, { nodeId: 'bad', action: 'handoff', targetId: 'executor', dispatch: true, input: {} }), /outside the case mandate/);
    assert.equal(Object.keys(gw.ledger.readonlyState().jobs).length, jobsBefore);
    assert.equal((await gw.invoke('case_graph_get', { originSessionId: origin, caseId }) as any).nodes.length, 0);
  } finally { await gw.close(); }
});

test('dispatch binds handoff and same-slot continue jobs back to immutable nodes', async () => {
  class Backend implements A2ABackend {
    runs = 0;
    async prepare(input: A2APrepareInput): Promise<A2ATarget> { return { sessionId: input.sessionId ?? 'dispatch-session', cwd: input.cwd! }; }
    async run(_target: A2ATarget, prompt: string): Promise<A2ARunResult> { this.runs++; return { outcome: 'completed', text: prompt }; }
  }
  const dir = root(), backend = new Backend();
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const server: Server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  host = await createA2AServer({ backend, capacity: testCapacity(dir), publicUrl: url, stateDirectory: join(dir, 'host'), token: 'host-token' });
  const gw = new RemoteAgentGateway({ stateDirectory: join(dir, 'client'), remotes: { local: { url, token: 'host-token' } },
    storageBackend: 'sqlite', pollIntervalMs: 60_000, capacityDirectory: join(dir, 'capacity') });
  try {
    const caseId = await opened(gw, { mandateEnvelope: { allowedTargets: ['legacy:local'] } });
    await append(gw, caseId, { nodeId: 'n1', sessionSlot: 'executor' });
    const handoff = await append(gw, caseId, { nodeId: 'n2', fromNodeId: 'n1', action: 'handoff', sessionSlot: 'reviewer',
      targetId: 'legacy:local', dispatch: true, input: { prompt: 'review', cwd: dir } });
    assert.ok(handoff.node.jobId);
    assert.equal(handoff.node.status, 'running');
    assert.equal(handoff.graph.sessionSlots.reviewer.jobId, handoff.node.jobId);
    const continued = await append(gw, caseId, { nodeId: 'n3', fromNodeId: 'n2', action: 'continue', sessionSlot: 'reviewer',
      targetId: 'legacy:local', dispatch: true, input: { prompt: 'revise', cwd: dir } });
    assert.ok(continued.node.jobId);
    assert.equal(continued.node.jobId, handoff.node.jobId, 'continue reuses the slot job');
    assert.equal(backend.runs, 2);
    assert.equal(gw.ledger.get(origin, continued.node.jobId).attempts.length, 2);
  } finally {
    await gw.close(); await host.close(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('four new RPCs and case_open publish open Draft 2020-12 returns without references', () => {
  const references = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.flatMap(references);
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => key === '$ref' || key === '$defs' || key === 'definitions' ? [key] : references(child));
  };
  for (const method of ['case_open', 'case_graph_get', 'case_node_append', 'case_route_propose', 'case_route_decide']) {
    const returns = (REMOTE_AGENT_METHODS as Record<string, { returns?: Record<string, any> }>)[method]?.returns;
    assert.equal(returns?.type, 'object', method);
    assert.equal(returns?.additionalProperties, true, method);
    assert.deepEqual(references(returns), [], method);
    assert.deepEqual(returns, CASE_RETURNS[method]);
  }
});
