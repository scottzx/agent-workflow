import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { REMOTE_AGENT_METHODS, buildGatewayServiceManifest, serveA2AGateway } from '../src/a2a/gateway.js';
import { CASE_RETURNS } from '../src/a2a/method-returns.js';
import type { CaseDagNode, CaseGraphState } from '../src/execution/case-dag.js';
import { createCaseGraph } from '../src/execution/case-dag.js';
import type { CaseRecord } from '../src/execution/cases.js';
import { exportCaseGraphToTrialWorkflow } from '../src/execution/case-workflow-export.js';
import { readWorkflowSource, WorkflowError, WorkflowVersionStore } from '../src/execution/workflows.js';
import { stepWorkflowSchema } from '../src/rsi/engine.js';
import { layoutCaseDag, routeProposalReasonLabel } from '../workbench-ui/src/case-dag-model.js';
import type { AcpCaseGraph, AcpCaseRouteProposal } from '../workbench-ui/src/types.js';

const NOW = '2026-12-04T12:00:00.000Z';

function dagNode(nodeId: string, status: CaseDagNode['status'], dependsOn: string[] = [], extra: Partial<CaseDagNode> = {}): CaseDagNode {
    return {
        nodeId,
        brief: `Brief for ${nodeId}`,
        dependsOn,
        action: dependsOn.length ? 'handoff' : 'continue',
        sessionSlot: dependsOn.length ? 'checker' : 'executor',
        roleId: dependsOn.length ? 'reviewer-role' : 'executor-role',
        targetId: dependsOn.length ? 'reviewer-target' : 'executor-target',
        autonomy: 'manual',
        status,
        createdAt: NOW,
        updatedAt: NOW,
        ...extra,
    };
}

function caseRecord(nodes: CaseDagNode[], graphVersion = nodes.length): CaseRecord {
    const graph: CaseGraphState = {
        ...createCaseGraph(NOW, 4),
        graphVersion,
        nodes: Object.fromEntries(nodes.map(node => [node.nodeId, node])),
        nodeOrder: nodes.map(node => node.nodeId),
        edges: nodes.flatMap(node => node.dependsOn.map(dependency => ({
            edgeId: `edge-${dependency}-${node.nodeId}`,
            fromNodeId: dependency,
            toNodeId: node.nodeId,
            action: node.action,
            autonomy: node.autonomy,
            createdAt: NOW,
        }))),
        sessionSlots: {},
        proposals: [],
        cycleCounts: { 'return:checker': 1 },
    };
    return { caseId: 'case-export', originSessionId: 'origin-a', goal: 'Export a safe trial', createdAt: NOW, updatedAt: NOW, graph };
}

test('case export produces a valid schemaVersion:2 trial workflow with human gates and preserved facts', () => {
    const record = caseRecord([
        dagNode('draft', 'passed'),
        dagNode('review', 'passed', ['draft']),
    ], 7);
    const exported = exportCaseGraphToTrialWorkflow({ caseRecord: record, workflowId: 'case-export-trial', name: 'Export trial' });
    const parsed = stepWorkflowSchema.parse(exported.workflow);
    assert.equal(parsed.schemaVersion, 2);
    assert.equal(exported.lifecycle, 'trial');
    assert.equal(exported.suggestedPath, '.1agents/workflows/case-export-trial.json');
    assert.match(exported.digest, /^[a-f0-9]{64}$/);
    assert.deepEqual(exported.summary.exportedNodeIds, ['draft', 'review']);
    assert.equal(exported.summary.sourceGraphVersion, 7);
    assert.equal(exported.summary.allHumanGated, true);
    assert.equal(exported.summary.linearizedFromBranching, false);
    assert.ok(parsed.steps.every(step => step.gates?.humanGate === true));
    assert.deepEqual(parsed.steps[1]!.dependsOn, ['draft']);
    assert.deepEqual(parsed.steps[1]!.injectArtifactsFrom, ['draft']);
    assert.match(parsed.steps[1]!.promptTemplate ?? '', /reviewer-role/);
    assert.match(parsed.steps[1]!.promptTemplate ?? '', /reviewer-target/);
    assert.equal(parsed.sessions?.executor?.roleId, 'executor-role');
    assert.equal(parsed.sessions?.checker?.roleId, 'reviewer-role');
    assert.deepEqual(JSON.parse(exported.json), exported.workflow);
});

test('case export fails closed on missing graphs, no passed nodes and unsafe workflow ids', () => {
    const noGraph = { ...caseRecord([]), graph: undefined };
    assert.throws(() => exportCaseGraphToTrialWorkflow({ caseRecord: noGraph, workflowId: 'safe' }), /without a runtime DAG/);
    assert.throws(() => exportCaseGraphToTrialWorkflow({ caseRecord: caseRecord([dagNode('pending', 'pending')]), workflowId: 'safe' }), /without passed nodes/);
    for (const workflowId of ['../escape', 'a/b', 'a\\b', ' white space ', 'a'.repeat(129), '']) {
        assert.throws(() => exportCaseGraphToTrialWorkflow({ caseRecord: caseRecord([dagNode('passed', 'passed')]), workflowId }), /Unsafe workflowId/);
    }
    assert.throws(() => exportCaseGraphToTrialWorkflow({ caseRecord: caseRecord([
        dagNode('passed', 'passed', ['not-passed']),
        dagNode('not-passed', 'pending'),
    ]), workflowId: 'safe' }), /depends on a node that has not passed/);
});

test('case export deterministically linearizes a branching passed trajectory and still parses', () => {
    const record = caseRecord([
        dagNode('root-a', 'passed'),
        dagNode('root-b', 'passed'),
        dagNode('join', 'passed', ['root-a', 'root-b']),
    ]);
    const first = exportCaseGraphToTrialWorkflow({ caseRecord: record, workflowId: 'branch-trial' });
    const second = exportCaseGraphToTrialWorkflow({ caseRecord: record, workflowId: 'branch-trial' });
    assert.deepEqual(first, second);
    assert.equal(first.summary.linearizedFromBranching, true);
    assert.equal(first.summary.downgradedEdgeCount, 1);
    assert.deepEqual(first.workflow.steps.map(step => step.id), ['root-a', 'root-b', 'join']);
    assert.deepEqual(first.workflow.steps.map(step => step.dependsOn), [undefined, ['root-a'], ['root-b']]);
    assert.deepEqual(first.workflow.steps[2]!.injectArtifactsFrom, ['root-a', 'root-b']);
    assert.doesNotThrow(() => stepWorkflowSchema.parse(first.workflow));
});

async function workflowFixture(t: { after: (fn: () => unknown) => void }, workflow: unknown) {
    const root = await mkdtemp(join(tmpdir(), 'living-dag-workflow-'));
    const state = await mkdtemp(join(tmpdir(), 'living-dag-store-'));
    t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(state, { recursive: true, force: true }); });
    await mkdir(join(root, '.1agents', 'workflows'), { recursive: true });
    await writeFile(join(root, '.1agents', 'workflows', 'demo.json'), `${JSON.stringify(workflow, null, 2)}\n`);
    const store = WorkflowVersionStore.forStateDirectory(state);
    const source = await readWorkflowSource([root], 'demo', store);
    return { root, state, store, source };
}

const automaticWorkflow = (gates: Record<string, unknown> = {}) => ({
    schemaVersion: 2,
    id: 'demo',
    steps: [{ id: 'auto', title: 'Automatic step', gates: { humanGate: false, ...gates } }],
});

test('formal promotion refuses automatic steps without an explicit gate or clean-context evidence', async t => {
    const noGate = await workflowFixture(t, automaticWorkflow());
    await assert.rejects(noGate.store.promoteFormal(noGate.source, { decidedBy: { kind: 'person', id: 'owner' }, reproduceEvidence: 'clean context reproduced' }),
        (error: unknown) => error instanceof WorkflowError && error.status === 400 && /explicit auto gate/.test(error.message));

    const noEvidence = await workflowFixture(t, automaticWorkflow({ script: { checks: ['verify-output'] } }));
    await assert.rejects(noEvidence.store.promoteFormal(noEvidence.source, { decidedBy: { kind: 'person', id: 'owner' } }),
        (error: unknown) => error instanceof WorkflowError && error.status === 400 && /洁净上下文复现证据/.test(error.message));
});

test('formal promotion persists reproduction evidence, integrity-checks it, and keeps human-only workflows compatible', async t => {
    const fixture = await workflowFixture(t, automaticWorkflow({ script: { checks: ['verify-output'] } }));
    const promoted = await fixture.store.promoteFormal(fixture.source, { decidedBy: { kind: 'person', id: 'owner', via: 'page' },
        reproduceEvidence: 'clean context: isolated worktree, empty cache, same inputs' });
    const formal = promoted.versions.find(version => version.lifecycle === 'formal')!;
    assert.equal(formal.reproduceEvidence, 'clean context: isolated worktree, empty cache, same inputs');
    assert.match(formal.reproduceEvidenceDigest ?? '', /^[a-f0-9]{64}$/);
    const storeFile = join(fixture.state, 'workflow-versions.json');
    const stored = JSON.parse(await readFile(storeFile, 'utf8')) as { workflows: { demo: { versions: { reproduceEvidence?: string }[] } } };
    stored.workflows.demo.versions[0]!.reproduceEvidence = 'tampered evidence';
    await writeFile(storeFile, JSON.stringify(stored));
    await assert.rejects(fixture.store.read('demo'), (error: unknown) => error instanceof WorkflowError && error.status === 409 && /reproduction evidence/.test(error.message));

    const humanOnly = await workflowFixture(t, { schemaVersion: 2, id: 'demo', steps: [{ id: 'human', title: 'Human step', gates: { humanGate: true } }] });
    const humanPromoted = await humanOnly.store.promoteFormal(humanOnly.source, { decidedBy: { kind: 'person', id: 'owner' } });
    assert.equal(humanPromoted.currentLifecycle, 'formal');
});

test('case_graph_export_workflow is read-only and isolates identical case ids by origin', async () => {
    const { RemoteAgentGateway } = await import('../src/a2a/gateway.js');
    const state = await mkdtemp(join(tmpdir(), 'living-dag-rpc-'));
    const gateway = new RemoteAgentGateway({ stateDirectory: state, remotes: {}, pollIntervalMs: 60_000 });
    try {
        for (const [originSessionId, nodeId] of [['origin-a', 'a-passed'], ['origin-b', 'b-passed']] as const) {
            await gateway.invoke('case_open', { originSessionId, caseId: 'shared', goal: originSessionId });
            await gateway.invoke('case_node_append', { originSessionId, caseId: 'shared', nodeId, sessionSlot: 'executor', action: 'continue', brief: nodeId });
            gateway.ledger.updateCase(originSessionId, 'shared', record => { record.graph!.nodes[nodeId]!.status = 'passed'; });
        }
        const a = await gateway.invoke('case_graph_export_workflow', { originSessionId: 'origin-a', caseId: 'shared', workflowId: 'a-trial' }) as any;
        const b = await gateway.invoke('case_graph_export_workflow', { originSessionId: 'origin-b', caseId: 'shared', workflowId: 'b-trial' }) as any;
        assert.deepEqual(a.summary.exportedNodeIds, ['a-passed']);
        assert.deepEqual(b.summary.exportedNodeIds, ['b-passed']);
        assert.equal(a.lifecycle, 'trial');
        assert.equal(a.workflow.steps[0].gates.humanGate, true);
        await assert.rejects(gateway.invoke('case_graph_export_workflow', { originSessionId: 'missing', caseId: 'shared', workflowId: 'x' }), /No such case/);
    } finally {
        await gateway.close();
        await rm(state, { recursive: true, force: true });
    }
});

test('workbench graph, export and route-decision routes share auth and page-only conventions', async t => {
    const state = await mkdtemp(join(tmpdir(), 'living-dag-http-'));
    const projectRoot = await mkdtemp(join(tmpdir(), 'living-dag-project-'));
    const token = 'living-dag-page-token';
    const host = await serveA2AGateway({ stateDirectory: state, port: 0, remotes: {}, pollIntervalMs: 60_000,
        workbench: { token, reviewerId: 'page-owner', projectRoot } }, { report: false });
    t.after(async () => { await host.close(); await rm(state, { recursive: true, force: true }); await rm(projectRoot, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${host.port}`;
    const caseId = (await host.gateway.invoke('case_open', { originSessionId: 'origin-a', caseId: 'http-case', goal: 'HTTP flywheel' }) as any).caseId;
    await host.gateway.invoke('case_node_append', { originSessionId: 'origin-a', caseId, nodeId: 'passed-root', sessionSlot: 'executor', action: 'continue', brief: 'passed root', hasAutoGate: true });
    host.gateway.ledger.updateCase('origin-a', caseId, record => { record.graph!.nodes['passed-root']!.status = 'passed'; });
    const proposed = await host.gateway.invoke('case_route_propose', { originSessionId: 'origin-a', caseId, fromNodeId: 'passed-root',
        action: 'continue', sessionSlot: 'executor', brief: 'review route', requestedAutonomy: 'propose' }) as any;

    assert.equal((await fetch(`${base}/workbench/cases/${caseId}/graph`)).status, 401);
    const bearerGraph = await fetch(`${base}/workbench/cases/${caseId}/graph`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(bearerGraph.status, 200);
    const graph = await bearerGraph.json() as any;
    assert.equal(graph.nodes[0].nodeId, 'passed-root');
    assert.equal(graph.pendingRouteProposalCount, 1);

    const bearerExport = await fetch(`${base}/workbench/cases/${caseId}/export-workflow`, { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ workflowId: 'http-trial' }) });
    assert.equal(bearerExport.status, 200);
    const exported = await bearerExport.json() as any;
    assert.equal(exported.lifecycle, 'trial');
    await assert.rejects(readFile(join(projectRoot, '.1agents', 'workflows', 'http-trial.json'), 'utf8'), /ENOENT/);

    const deniedDecision = await fetch(`${base}/workbench/cases/${caseId}/routes/${proposed.proposal.proposalId}/decisions`, { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }) });
    assert.equal(deniedDecision.status, 403);

    const login = await fetch(`${base}/workbench/ui/api/session`, { method: 'POST', headers: { Origin: base, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }) });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const pageHeaders = { Origin: base, 'Sec-Fetch-Site': 'same-origin', Cookie: cookie, 'Content-Type': 'application/json' };
    const pageGraph = await fetch(`${base}/workbench/ui/api/cases/${caseId}/graph`, { headers: { Cookie: cookie } });
    assert.equal(pageGraph.status, 200);
    const pageExport = await fetch(`${base}/workbench/ui/api/cases/${caseId}/export-workflow`, { method: 'POST', headers: pageHeaders,
        body: JSON.stringify({ workflowId: 'page-trial', description: 'page preview' }) });
    assert.equal(pageExport.status, 200);
    assert.equal((await pageExport.json() as any).summary.exportedFromCaseId, caseId);
    const approved = await fetch(`${base}/workbench/ui/api/cases/${caseId}/routes/${proposed.proposal.proposalId}/decisions`, { method: 'POST', headers: pageHeaders,
        body: JSON.stringify({ decision: 'approve', note: 'looks safe', briefOverride: 'review the passed root' }) });
    const approvedText = await approved.text();
    assert.equal(approved.status, 200, approvedText);
    const decision = JSON.parse(approvedText) as any;
    assert.equal(decision.proposal.status, 'approved');
    assert.deepEqual(decision.proposal.decidedBy, { kind: 'person', id: 'page-owner', via: 'page' });
    assert.equal(decision.node.brief, 'review the passed root');
});

test('case DAG layout layers dependencies, counts slots/cycles and sorts pending proposals by risk', () => {
    const node = (nodeId: string, sessionSlot: string, dependsOn: string[] = [], status: AcpCaseGraph['nodes'][number]['status'] = 'passed') => ({
        nodeId, sessionSlot, dependsOn, status, brief: nodeId, action: 'continue' as const, autonomy: 'manual' as const, createdAt: NOW, updatedAt: NOW,
    });
    const proposal = (proposalId: string, extra: Partial<AcpCaseRouteProposal> = {}): AcpCaseRouteProposal => ({
        proposalId, fromNodeId: 'a', action: 'continue', sessionSlot: 'executor', brief: proposalId,
        requestedAutonomy: 'manual', effectiveAutonomy: 'manual', status: 'pending', createdAt: NOW, updatedAt: NOW, ...extra,
    });
    const graph: AcpCaseGraph = {
        caseId: 'case-layout', goal: 'layout', graphVersion: 3, lastEventSeq: 0, activeNodeIds: [], pendingRouteProposalCount: 4,
        maxCycles: 4, cycleCounts: { 'return:checker': 2 }, sessionSlots: {}, edges: [],
        nodes: [node('a', 'executor'), node('b', 'executor'), node('c', 'checker', ['a', 'b'])],
        proposals: [proposal('ordinary'), proposal('high', { riskLevel: 'high' }), proposal('person', { requiresPerson: true }),
            proposal('outside', { targetId: 'outsider', downgradeReason: 'target_not_allowed' }), proposal('done', { status: 'approved' })],
        mandateEnvelope: { allowedTargets: ['executor'] },
    };
    const layout = layoutCaseDag(graph);
    assert.deepEqual(layout.layers.map(layer => [layer.layer, layer.nodes.map(item => item.nodeId)]), [[0, ['a', 'b']], [1, ['c']]]);
    assert.deepEqual(layout.slotUsage, { executor: 2, checker: 1 });
    assert.deepEqual(layout.cycleUsage.checker, { used: 2, maxCycles: 4, remaining: 2 });
    assert.deepEqual(layout.pendingProposals.map(item => item.proposalId), ['outside', 'person', 'high', 'ordinary']);
    assert.equal(layout.canExportWorkflow, true);
    assert.equal(routeProposalReasonLabel(graph.proposals[3]!, 'zh-CN'), '目标不在授权范围');
    assert.equal(routeProposalReasonLabel(graph.proposals[3]!, 'en'), 'Target is outside the authorized scope');
});

test('new case RPC publishes an open Draft 2020-12 return and keeps the Round 3 manifest budget', () => {
    const references = (value: unknown): string[] => {
        if (Array.isArray(value)) return value.flatMap(references);
        if (!value || typeof value !== 'object') return [];
        return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
            key === '$ref' || key === '$defs' || key === 'definitions' ? [key] : references(child));
    };
    const method = (REMOTE_AGENT_METHODS as Record<string, { returns?: Record<string, unknown> }>).case_graph_export_workflow!;
    assert.equal(method.returns?.type, 'object');
    assert.equal(method.returns?.additionalProperties, true);
    assert.deepEqual(references(method.returns), []);
    assert.deepEqual(method.returns, CASE_RETURNS.case_graph_export_workflow);
    const bytes = Buffer.byteLength(JSON.stringify(buildGatewayServiceManifest(36814)), 'utf8');
    assert.ok(bytes <= 249_500, `manifest must keep the Round 3 budget, got ${bytes}`);
    assert.ok(bytes <= 251_904, `manifest must retain 10 KiB headroom, got ${bytes}`);
});
