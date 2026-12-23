import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Task } from '@a2a-js/sdk';
import { REMOTE_AGENT_METHODS, RemoteAgentGateway, buildGatewayServiceManifest, serveA2AGateway } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { CASE_RETURNS } from '../src/a2a/method-returns.js';
import type { CaseDagNode, CaseGraphState } from '../src/execution/case-dag.js';
import { createCaseGraph } from '../src/execution/case-dag.js';
import type { CaseRecord } from '../src/execution/cases.js';
import { exportCaseGraphToTrialWorkflow } from '../src/execution/case-workflow-export.js';
import { readWorkflowSource, WorkflowError, WorkflowVersionStore } from '../src/execution/workflows.js';
import { prepareStepWorkflow } from '../src/execution/step-driver.js';
import { createProcessRequest } from '../src/execution/process-request.js';
import { stepWorkflowSchema, WORKFLOW_ID } from '../src/rsi/engine.js';
import { layoutCaseDag, routeProposalReasonLabel, selectActiveCaseData } from '../workbench-ui/src/case-dag-model.js';
import type { AcpCaseDetail, AcpCaseGraph, AcpCaseRouteProposal } from '../workbench-ui/src/types.js';
import { testCapacity } from './capacity-fixture.js';

const NOW = '2026-12-04T12:00:00.000Z';

/** Runtime validator for the published Draft 2020-12 subset (no $ref expansion or coercion). */
function validateReturns(schema: Record<string, unknown>, value: unknown, path = '$'): string[] {
    const errors: string[] = [];
    if (schema.type !== undefined) {
        const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
        const allowed = (Array.isArray(schema.type) ? schema.type : [schema.type]).map(String);
        if (!allowed.some(type => type === actual || (type === 'integer' && actual === 'number' && Number.isInteger(value)))) {
            return [`${path}: expected ${allowed.join(' | ')}, got ${actual}`];
        }
    }
    if (Array.isArray(schema.enum) && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) errors.push(`${path}: enum mismatch`);
    if (typeof value === 'number' && typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path}: below minimum`);
    if (Array.isArray(schema.anyOf) && !schema.anyOf.some(branch => validateReturns(branch as Record<string, unknown>, value, path).length === 0)) errors.push(`${path}: anyOf mismatch`);
    if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
        value.forEach((item, index) => errors.push(...validateReturns(schema.items as Record<string, unknown>, item, `${path}[${index}]`)));
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
        for (const name of (schema.required ?? []) as string[]) if (!Object.hasOwn(record, name) || record[name] === undefined) errors.push(`${path}.${name}: required`);
        for (const [name, child] of Object.entries(properties)) {
            if (Object.hasOwn(record, name) && record[name] !== undefined) errors.push(...validateReturns(child, record[name], `${path}.${name}`));
        }
        if (schema.additionalProperties === false) {
            for (const name of Object.keys(record)) if (!Object.hasOwn(properties, name)) errors.push(`${path}.${name}: not allowed`);
        }
    }
    return errors;
}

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
    assert.ok(parsed.steps.every(step => step.promptTemplate === undefined));
    assert.deepEqual(parsed.steps[1]!.dependsOn, ['draft']);
    assert.deepEqual(parsed.steps[1]!.injectArtifactsFrom, ['draft']);
    assert.equal(parsed.steps[1]!.title, 'Brief for review');
    assert.match(parsed.description ?? '', /reviewer-role/);
    assert.match(parsed.description ?? '', /reviewer-target/);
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
    assert.deepEqual(first.workflow.steps.map(step => step.injectArtifactsFrom), [undefined, undefined, ['root-b']]);
    assert.deepEqual(first.summary.droppedInjections, [{ stepId: 'join', nodeIds: ['root-a'] }]);
    assert.doesNotThrow(() => stepWorkflowSchema.parse(first.workflow));
});

test('case export omits promptTemplate and is accepted by the real step workflow preparer', async t => {
    const cwd = await mkdtemp(join(tmpdir(), 'living-dag-prepare-'));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const exported = exportCaseGraphToTrialWorkflow({ caseRecord: caseRecord([
        dagNode('draft', 'passed'), dagNode('review', 'passed', ['draft']),
    ]), workflowId: 'prepare-trial' });
    const prepared = prepareStepWorkflow({ stepWorkflow: exported.workflow, cwd, basePrompt: 'run' });
    assert.ok(prepared.workflow.steps.every(step => step.promptTemplate === undefined));
    assert.match(prepared.step1Prompt, /run/);
});

test('case export normalizes unsafe node ids deterministically without collisions and reports skipped passed nodes', () => {
    const record = caseRecord([
        dagNode('Bad/Node', 'passed'),
        dagNode('bad\nnode', 'passed', ['Bad/Node']),
        dagNode('../escape', 'passed', ['bad\nnode']),
        dagNode('not-in-order', 'passed'),
    ]);
    record.graph!.nodeOrder = ['Bad/Node', 'bad\nnode', '../escape'];
    const first = exportCaseGraphToTrialWorkflow({ caseRecord: record, workflowId: 'safe-node-ids' });
    const second = exportCaseGraphToTrialWorkflow({ caseRecord: record, workflowId: 'safe-node-ids' });
    assert.deepEqual(first, second);
    const ids = first.workflow.steps.map(step => step.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.every(id => /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id)));
    assert.ok(first.workflow.steps.every(step => !step.id.includes('Bad/Node')));
    assert.deepEqual(first.summary.skippedNodeIds, ['not-in-order']);
    assert.deepEqual(first.workflow.steps[2]!.injectArtifactsFrom, [first.workflow.steps[1]!.id]);
    const titleRecord = caseRecord([dagNode('titled', 'passed', [], { title: 'hello\nworld\u0000' + 'x'.repeat(300) })]);
    const title = exportCaseGraphToTrialWorkflow({ caseRecord: titleRecord, workflowId: 'safe-title' }).workflow.steps[0]!.title;
    assert.ok(!/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(title));
    assert.ok(Array.from(title).length <= 160);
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

test('formal promotion refuses mixed human/automatic workflows without evidence despite a workflow checker slot (M2)', async t => {
    const fixture = await workflowFixture(t, {
        schemaVersion: 2, id: 'demo', name: 'Mixed', description: 'Mixed human and automatic work',
        sessions: { checker: { roleId: 'checker-role' } },
        steps: [
            { id: 'auto', title: 'Automatic', gates: { humanGate: false, script: { checks: ['verify'] } } },
            { id: 'human', title: 'Human', dependsOn: ['auto'], gates: { humanGate: true } },
        ],
    });
    await assert.rejects(fixture.store.promoteFormal(fixture.source, { decidedBy: { kind: 'person', id: 'owner' } }),
        (error: unknown) => error instanceof WorkflowError && error.status === 400 && /洁净上下文复现证据/.test(error.message));
});

test('formal promotion never inherits reproduction evidence across different content digests (M3)', async t => {
    const fixture = await workflowFixture(t, { schemaVersion: 2, id: 'demo', steps: [{ id: 'human', title: 'Human', gates: { humanGate: true } }] });
    await fixture.store.promoteFormal(fixture.source, { decidedBy: { kind: 'person', id: 'owner' }, evidence: 'reproduced in clean context' });
    const changed = { schemaVersion: 2, id: 'demo', steps: [
        { id: 'human', title: 'Human', gates: { humanGate: true } },
        { id: 'auto', title: 'Automatic', dependsOn: ['human'], gates: { humanGate: false, rubric: { enforcement: 'block' } } },
    ] };
    await writeFile(join(fixture.root, '.1agents', 'workflows', 'demo.json'), `${JSON.stringify(changed, null, 2)}\n`);
    const next = await readWorkflowSource([fixture.root], 'demo', fixture.store);
    assert.notEqual(next.record.digest, fixture.source.record.digest);
    await assert.rejects(fixture.store.promoteFormal(next, { decidedBy: { kind: 'person', id: 'owner' } }),
        (error: unknown) => error instanceof WorkflowError && error.status === 400 && /洁净上下文复现证据/.test(error.message));
});

test('formal promotion requires every automatic step to declare its own blocking gate (M4)', async t => {
    for (const gates of [{}, { rubric: { enforcement: 'observe' } }, { script: { checks: ['  '] } }]) {
        const fixture = await workflowFixture(t, {
            schemaVersion: 2, id: 'demo', sessions: { checker: { roleId: 'checker-role' } },
            steps: [{ id: 'auto', title: 'Automatic', gates: { humanGate: false, ...gates } }],
        });
        await assert.rejects(fixture.store.promoteFormal(fixture.source, { decidedBy: { kind: 'person', id: 'owner' }, reproduceEvidence: 'clean context reproduced' }),
            (error: unknown) => error instanceof WorkflowError && error.status === 400 && /auto/.test(error.message) && /gate/.test(error.message));
    }
});

test('deleting persisted reproduction evidence and its digest is detected as snapshot tampering (S1)', async t => {
    const fixture = await workflowFixture(t, automaticWorkflow({ rubric: { enforcement: 'block' } }));
    await fixture.store.promoteFormal(fixture.source, { decidedBy: { kind: 'person', id: 'owner' }, reproduceEvidence: 'clean context reproduced' });
    const storeFile = join(fixture.state, 'workflow-versions.json');
    const stored = JSON.parse(await readFile(storeFile, 'utf8')) as { workflows: { demo: { versions: Record<string, unknown>[] } } };
    const formal = stored.workflows.demo.versions.find(version => version.lifecycle === 'formal')!;
    delete formal.reproduceEvidence;
    delete formal.reproduceEvidenceDigest;
    await writeFile(storeFile, JSON.stringify(stored));
    await assert.rejects(fixture.store.read('demo'), (error: unknown) => error instanceof WorkflowError && error.status === 409 && /reproduction evidence/.test(error.message));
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
        assert.deepEqual(validateReturns(CASE_RETURNS.case_graph_export_workflow!, a), []);
        assert.deepEqual(validateReturns(CASE_RETURNS.case_graph_export_workflow!, b), []);
        assert.match(validateReturns(CASE_RETURNS.case_graph_export_workflow!, { ...a, digest: 42 })[0] ?? '', /digest/);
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

test('active case selector never exposes the previous case detail or graph while another case loads or fails (M5)', () => {
    const detail = { caseId: 'case-a', goal: 'A', edges: [], inbox: [] } as unknown as AcpCaseDetail;
    const graph = { caseId: 'case-a', goal: 'A', nodes: [], proposals: [{ proposalId: 'old-proposal' }] } as unknown as AcpCaseGraph;
    assert.deepEqual(selectActiveCaseData('case-a', detail, graph), { detail, graph });
    assert.deepEqual(selectActiveCaseData('case-b', detail, graph), { detail: null, graph: null });
    assert.deepEqual(selectActiveCaseData('case-b', detail, null), { detail: null, graph: null });
    assert.deepEqual(selectActiveCaseData(undefined, detail, graph), { detail: null, graph: null });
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
    assert.ok(bytes <= 257_960, `manifest must keep the ticket_proposal_decide baseline, got ${bytes}`);
    assert.ok(bytes <= 256 * 1024 - 4 * 1024, `manifest must retain 4 KiB headroom, got ${bytes}`);
});

test('exportCaseGraphToTrialWorkflow terminates on adversarial colliding node ids (CR R2 M1)', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'living-dag-r3-m1-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const graph = createCaseGraph(NOW, 3);
    const ids = ['x', 'x/4', 'x-4 ', 'X'];
    for (const id of ids) {
        graph.nodeOrder.push(id);
        graph.nodes[id] = {
            nodeId: id, sessionSlot: 'executor', action: 'continue', brief: `Node ${id}`,
            dependsOn: [], autonomy: 'manual', status: 'passed', createdAt: NOW, updatedAt: NOW,
        };
    }
    const exported = exportCaseGraphToTrialWorkflow({
        caseRecord: { caseId: 'case-collide', originSessionId: 'origin', goal: 'collision test', createdAt: NOW, updatedAt: NOW, graph },
        workflowId: 'collision-safe',
    });
    const stepIds = exported.workflow.steps.map(step => step.id);
    assert.equal(stepIds.length, 4);
    assert.equal(new Set(stepIds).size, 4);
    for (const id of stepIds) assert.match(id, WORKFLOW_ID);
    const prepared = prepareStepWorkflow({ stepWorkflow: exported.workflow, cwd: dir, basePrompt: 'run' });
    assert.equal(prepared.workflow.steps.length, 4);
});

test('dispatched case nodes transition to passed/blocked on terminal job reconciliation without test backdoors (CR R2 M2)', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'living-dag-r3-m2-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    let nextOutcome: 'completed' | 'failed' = 'completed';
    const backend: A2ABackend = {
        async prepare(input: A2APrepareInput): Promise<A2ATarget> {
            return { sessionId: input.sessionId ?? 'prod-session', cwd: input.cwd! };
        },
        async run(_target: A2ATarget, prompt: string): Promise<A2ARunResult> {
            if (nextOutcome === 'failed') return { outcome: 'failed', text: `failed: ${prompt}` };
            return { outcome: 'completed', text: `ok: ${prompt}` };
        },
    };
    let host: Awaited<ReturnType<typeof createA2AServer>>;
    const server: Server = createServer((req, res) => {
        if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
        else void host.handler(req, res);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}`;
    host = await createA2AServer({ backend, capacity: testCapacity(dir), publicUrl: url, stateDirectory: join(dir, 'host'), token: 'host-token' });
    const gw = new RemoteAgentGateway({
        stateDirectory: join(dir, 'client'),
        remotes: { local: { url, token: 'host-token' } },
        storageBackend: 'sqlite',
        pollIntervalMs: 60_000,
        capacityDirectory: join(dir, 'capacity'),
    });
    try {
        const origin = 'prod-origin';
        const opened = await gw.invoke('case_open', {
            originSessionId: origin, caseId: 'case-prod-export', goal: 'real production lifecycle',
            mandateEnvelope: { allowedTargets: ['host:local'] },
        }) as { caseId: string };
        const dispatched = await gw.invoke('case_node_append', {
            originSessionId: origin, caseId: opened.caseId, nodeId: 'draft', sessionSlot: 'executor',
            action: 'handoff', targetId: 'host:local', brief: 'Implement feature', dispatch: true,
            input: { prompt: 'implement feature', cwd: dir },
        }) as { node: { status: string; jobId?: string } };
        assert.equal(dispatched.node.status, 'running');
        assert.ok(dispatched.node.jobId);

        // Production reconciliation promotes completed job's running node to passed without any ledger backdoor.
        await gw.reconcile();
        const afterPass = await gw.invoke('case_graph_get', { originSessionId: origin, caseId: opened.caseId }) as AcpCaseGraph;
        assert.equal(afterPass.nodes.find(n => n.nodeId === 'draft')?.status, 'passed');
        assert.equal(layoutCaseDag(afterPass).canExportWorkflow, true);

        const exported = await gw.invoke('case_graph_export_workflow', {
            originSessionId: origin, caseId: opened.caseId, workflowId: 'prod-exported',
        }) as { lifecycle: string; workflow: { steps: { id: string; gates?: { humanGate?: boolean } }[] }; summary: { exportedNodeIds: string[] } };
        assert.equal(exported.lifecycle, 'trial');
        assert.deepEqual(exported.summary.exportedNodeIds, ['draft']);
        assert.equal(exported.workflow.steps[0]?.gates?.humanGate, true);

        // A failing downstream node transitions to blocked while the already-passed node remains frozen.
        nextOutcome = 'failed';
        await gw.invoke('case_node_append', {
            originSessionId: origin, caseId: opened.caseId, nodeId: 'verify', fromNodeId: 'draft', sessionSlot: 'checker',
            action: 'handoff', targetId: 'host:local', brief: 'Verify build', dispatch: true,
            input: { prompt: 'verify build', cwd: dir },
        });
        await gw.reconcile();
        const afterFail = await gw.invoke('case_graph_get', { originSessionId: origin, caseId: opened.caseId }) as AcpCaseGraph;
        assert.equal(afterFail.nodes.find(n => n.nodeId === 'draft')?.status, 'passed');
        assert.equal(afterFail.nodes.find(n => n.nodeId === 'verify')?.status, 'blocked');
    } finally {
        await gw.close();
        await host.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

test('re-promoting the same digest with new reproduceEvidence refreshes the formal snapshot (CR R2 SHOULD #2)', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'living-dag-r3-s2-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const wfDir = join(dir, '.1agents', 'workflows');
    await mkdir(wfDir, { recursive: true });
    await writeFile(join(wfDir, 'refresh-ev.json'), JSON.stringify({
        schemaVersion: 2, id: 'refresh-ev', version: '1.0.0', name: 'Refresh',
        steps: [{ id: 's1', title: 'S1', gates: { script: { checks: ['l1'] }, humanGate: false } }],
    }, null, 2));
    const store = new WorkflowVersionStore(join(dir, 'state'));
    const source = await readWorkflowSource([dir], 'refresh-ev');
    await store.promoteFormal(source, { decidedBy: { kind: 'person', id: 'owner', via: 'page' }, reproduceEvidence: 'first run ok' });
    await store.promoteFormal(source, { decidedBy: { kind: 'person', id: 'owner', via: 'page' }, reproduceEvidence: 'second run verified' });
    const lifecycle = await store.read('refresh-ev', source.record.digest);
    const formal = lifecycle.versions.find(v => v.digest === source.record.digest && v.lifecycle === 'formal');
    assert.equal(formal?.reproduceEvidence, 'second run verified');
});

// =================================================================================================
// Case DAG reconciliation regression tests: real gateway + real SQLite, with only narrowly scoped spies.
// =================================================================================================

async function sqliteReconcileGateway(t: { after: (fn: () => unknown) => void }) {
    const dir = await mkdtemp(join(tmpdir(), 'living-dag-reconcile-'));
    let clock = Date.now();
    const gateway = new RemoteAgentGateway({
        stateDirectory: dir, remotes: {}, workbench: {}, storageBackend: 'sqlite', pollIntervalMs: 60_000,
        // Keep these tests focused on ledger/case reconciliation, not the host's physical session archive.
        sessionArchiveScan: { enabled: false },
    }, { now: () => clock });
    // The constructor starts an immediate reconcile. Drain it before seeding fixtures so an explicit
    // reconcile() below cannot accidentally join that older, pre-fixture sweep.
    await gateway.reconcile();
    t.after(async () => { await gateway.close(); await rm(dir, { recursive: true, force: true }); });
    return { gateway, dir, advanceClock: (ms: number) => { clock += ms; } };
}

/** Create a real Case node bound to a real ledger job in the requested execution state. */
async function boundCaseJob(gateway: RemoteAgentGateway, caseId: string, executionStatus: 'working' | 'completed' | 'failed') {
    const originSessionId = `origin-${caseId}`;
    await gateway.invoke('case_open', { originSessionId, caseId, goal: `Exercise ${caseId}` });
    await gateway.invoke('case_node_append', { originSessionId, caseId, nodeId: 'work', sessionSlot: 'executor', action: 'continue', brief: caseId });
    const prepared = gateway.ledger.prepare({
        originSessionId, caseId, targetSnapshot: { targetId: 'target-reconcile', provider: 'a2a' }, input: { prompt: caseId },
    });
    gateway.ledger.markDispatching(prepared.attempt.attemptId);
    gateway.ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', taskId: `task-${caseId}` }, { executionStatus: 'working' });
    if (executionStatus !== 'working') {
        gateway.ledger.observe(prepared.attempt.attemptId, { executionStatus, resultSummary: `${caseId} finished` });
    }
    gateway.ledger.updateCase(originSessionId, caseId, record => {
        const node = record.graph!.nodes.work!;
        node.jobId = prepared.job.jobId;
        node.status = 'running';
        record.graph!.sessionSlots.executor = { jobId: prepared.job.jobId, updatedAt: NOW };
    }, { eventType: 'case.node_dispatched', data: { nodeId: 'work', jobId: prepared.job.jobId } });
    return { originSessionId, caseId, nodeId: 'work', jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId };
}

function boundNodeStatus(gateway: RemoteAgentGateway, fixture: Awaited<ReturnType<typeof boundCaseJob>>) {
    return gateway.ledger.findCase(fixture.originSessionId, fixture.caseId)?.graph?.nodes[fixture.nodeId]?.status;
}

test('case reconcile hot sweep uses O(1) state for running, clean completed, pending-request, changes-requested and incomplete-step jobs', async t => {
    const { gateway } = await sqliteReconcileGateway(t);
    const running = await boundCaseJob(gateway, 'hot-running', 'working');
    const clean = await boundCaseJob(gateway, 'hot-clean', 'completed');
    const pending = await boundCaseJob(gateway, 'hot-pending-request', 'completed');
    const request = createProcessRequest({ jobId: pending.jobId, attemptId: pending.attemptId, sessionId: 'session-pending', kind: 'permission', toolTitle: 'bash' },
        new Date(), 3_600_000);
    (gateway as any).state.processRequests = [...((gateway as any).state.processRequests ?? []), request];

    const changes = await boundCaseJob(gateway, 'hot-changes-requested', 'completed');
    const changesView = gateway.ledger.get(changes.originSessionId, changes.jobId);
    gateway.ledger.acceptance(changes.originSessionId, changes.jobId, {
        attemptId: changes.attemptId,
        resultRevision: changesView.result!.resultRevision!,
        resultDigest: changesView.result!.resultDigest!,
        reviewStatus: 'changes_requested',
    });

    const unfinished = await boundCaseJob(gateway, 'hot-unfinished-step', 'completed');
    gateway.ledger.initializeJobSteps(unfinished.originSessionId, unfinished.jobId, [
        { stepId: 's1', title: 'S1', gates: { humanGate: false } },
        { stepId: 's2', title: 'S2', dependsOn: ['s1'], gates: { humanGate: false } },
    ]);
    // Defensive fault injection: a corrupt/stale hot projection can say completed while its steps are not
    // all passed. Wrap the read method rather than mutating readonlyState()'s object in place.
    const realReadonlyState = gateway.ledger.readonlyState.bind(gateway.ledger);
    (gateway.ledger as any).readonlyState = () => {
        const state = realReadonlyState();
        const job = state.jobs[unfinished.jobId];
        return job ? { ...state, jobs: { ...state.jobs, [unfinished.jobId]: { ...job, executionStatus: 'completed' as const } } } : state;
    };

    // Keep the real reconcile() loop, but do not let its unrelated step driver try to execute this
    // deliberately inconsistent fixture. The production Case sweep below still sees the projected job.
    const realListActiveStepJobs = gateway.ledger.listActiveStepJobs.bind(gateway.ledger);
    (gateway.ledger as any).listActiveStepJobs = () => realListActiveStepJobs().filter(row => row.jobId !== unfinished.jobId);

    let hotCaseGetCalls = 0;
    const realGet = gateway.ledger.get.bind(gateway.ledger);
    (gateway.ledger as any).get = (...args: Parameters<typeof realGet>) => {
        // reconcile() also legitimately calls get() for step notices/driving. Count only views materialized
        // by the Case coordination method, which is the hot path this regression protects.
        if (new Error().stack?.includes('reconcileCaseNodeForJob')) hotCaseGetCalls += 1;
        return realGet(...args);
    };

    await gateway.reconcile();

    assert.equal(hotCaseGetCalls, 0, 'hot Case coordination must never materialize a LedgerJobView through ledger.get()');
    assert.equal(boundNodeStatus(gateway, running), 'running');
    assert.equal(boundNodeStatus(gateway, clean), 'passed');
    assert.equal(boundNodeStatus(gateway, pending), 'running');
    assert.equal(boundNodeStatus(gateway, changes), 'running');
    assert.equal(boundNodeStatus(gateway, unfinished), 'running');
});

test('case reconcile cold SQLite fallback still advances archived terminal jobs to passed or blocked', async t => {
    const { gateway, advanceClock } = await sqliteReconcileGateway(t);
    const completed = await boundCaseJob(gateway, 'cold-completed', 'completed');
    const failed = await boundCaseJob(gateway, 'cold-failed', 'failed');
    advanceClock(1_000);
    gateway.archiveColdState(0);
    assert.equal(gateway.ledger.readonlyState().jobs[completed.jobId], undefined);
    assert.equal(gateway.ledger.readonlyState().jobs[failed.jobId], undefined);

    const gets: string[] = [];
    const realGet = gateway.ledger.get.bind(gateway.ledger);
    (gateway.ledger as any).get = (originSessionId: string, jobId: string) => {
        gets.push(jobId);
        return realGet(originSessionId, jobId);
    };
    await gateway.reconcile();

    assert.ok(gets.includes(completed.jobId), 'the cold completed job must use the ledger.get fallback');
    assert.ok(gets.includes(failed.jobId), 'the cold failed job must use the ledger.get fallback');
    assert.equal(boundNodeStatus(gateway, completed), 'passed');
    assert.equal(boundNodeStatus(gateway, failed), 'blocked');
});

test('case reconcile isolates a one-shot updateCase failure and continues to the next Case', async t => {
    const { gateway } = await sqliteReconcileGateway(t);
    const first = await boundCaseJob(gateway, 'isolated-first', 'completed');
    const second = await boundCaseJob(gateway, 'isolated-second', 'completed');
    const realUpdateCase = gateway.ledger.updateCase.bind(gateway.ledger);
    let updateCalls = 0;
    (gateway.ledger as any).updateCase = (...args: Parameters<typeof realUpdateCase>) => {
        updateCalls += 1;
        if (updateCalls === 1) throw new Error('one-shot case update failure');
        return realUpdateCase(...args);
    };
    const errors: string[] = [];
    const realConsoleError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
    try {
        await assert.doesNotReject(gateway.reconcile());
    } finally {
        console.error = realConsoleError;
    }

    assert.equal(updateCalls, 2, 'both Case reconciliations were attempted');
    assert.equal(boundNodeStatus(gateway, first), 'running', 'the failed Case remains retryable');
    assert.equal(boundNodeStatus(gateway, second), 'passed', 'the next Case still converges');
    assert.ok(errors.some(line => line.includes('one-shot case update failure')), 'the isolated failure is logged');
});

test('multi-step terminal notice reconciliation contains updateCase failure and still flushes', async t => {
    const { gateway } = await sqliteReconcileGateway(t);
    const fixture = await boundCaseJob(gateway, 'step-terminal-isolation', 'working');
    gateway.ledger.initializeJobSteps(fixture.originSessionId, fixture.jobId, [
        { stepId: 's1', title: 'S1', gates: { humanGate: false } },
        { stepId: 's2', title: 'S2', dependsOn: ['s1'], gates: { humanGate: false } },
    ]);
    for (const stepId of ['s1', 's2']) {
        gateway.ledger.transitionJobStep(fixture.originSessionId, fixture.jobId, stepId, { type: 'submit' });
        const step = gateway.ledger.get(fixture.originSessionId, fixture.jobId).steps!.find(item => item.stepId === stepId)!;
        if (step.status !== 'passed') gateway.ledger.transitionJobStep(fixture.originSessionId, fixture.jobId, stepId, { type: 'gate_pass' });
    }
    assert.equal(gateway.ledger.get(fixture.originSessionId, fixture.jobId).executionStatus, 'completed');

    const realUpdateCase = gateway.ledger.updateCase.bind(gateway.ledger);
    let updateCalls = 0;
    (gateway.ledger as any).updateCase = (...args: Parameters<typeof realUpdateCase>) => {
        updateCalls += 1;
        throw new Error('step terminal case update failure');
    };
    let flushCalls = 0;
    const realFlush = (gateway as any).flush.bind(gateway);
    (gateway as any).flush = (...args: unknown[]) => { flushCalls += 1; return realFlush(...args); };
    const errors: string[] = [];
    const realConsoleError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
    try {
        assert.doesNotThrow(() => (gateway as any).emitStepJobTerminalNoticeIfReady(fixture.originSessionId, fixture.jobId));
    } finally {
        console.error = realConsoleError;
    }

    assert.equal(updateCalls, 1);
    assert.ok(flushCalls >= 1, 'terminal notice persistence flush is not skipped by a Case reconciliation error');
    assert.equal(boundNodeStatus(gateway, fixture), 'running');
    assert.ok((gateway as any).state.notices.some((record: any) => record.notice.state === 'TASK_STATE_COMPLETED'));
    assert.ok(errors.some(line => line.includes('step terminal case update failure')));
});

test('wrapper update persists task state and notifies subscribers despite a one-shot Case reconcile failure', async t => {
    const { gateway } = await sqliteReconcileGateway(t);
    const fixture = await boundCaseJob(gateway, 'wrapper-update-isolation', 'working');
    const wrapper: Record<string, any> = {
        remote: 'host', originSessionId: fixture.originSessionId, taskId: 'wrapper-task', contextId: 'wrapper-ctx', cwd: '/tmp',
        ledgerJobId: fixture.jobId, attemptId: fixture.attemptId, checkedAt: NOW,
        task: { id: 'wrapper-task', contextId: 'wrapper-ctx', status: { state: 'TASK_STATE_WORKING', timestamp: NOW } },
    };
    (gateway as any).state.jobs.push(wrapper);

    const realUpdateCase = gateway.ledger.updateCase.bind(gateway.ledger);
    let updateCalls = 0;
    (gateway.ledger as any).updateCase = (...args: Parameters<typeof realUpdateCase>) => {
        updateCalls += 1;
        if (updateCalls === 1) throw new Error('wrapper case update failure');
        return realUpdateCase(...args);
    };
    let saveCalls = 0, notifyCalls = 0;
    const realSave = (gateway as any).save.bind(gateway);
    const realNotify = (gateway as any).notifyTaskSubscribers.bind(gateway);
    (gateway as any).save = (...args: unknown[]) => { saveCalls += 1; return realSave(...args); };
    (gateway as any).notifyTaskSubscribers = (...args: unknown[]) => { notifyCalls += 1; return realNotify(...args); };
    const errors: string[] = [];
    const realConsoleError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
    const completedTask = Task.fromJSON({
        id: 'wrapper-task', contextId: 'wrapper-ctx', status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-04T12:10:00.000Z' },
    });
    try {
        assert.doesNotThrow(() => (gateway as any).update(wrapper, completedTask));
        await assert.doesNotReject(gateway.reconcile());
    } finally {
        console.error = realConsoleError;
    }

    assert.equal((wrapper.task as any).status.state, 'TASK_STATE_COMPLETED', 'the wrapper task snapshot is not lost');
    assert.ok(saveCalls >= 1, 'update() still persists the wrapper task');
    assert.equal(notifyCalls, 1, 'subscriber fan-out still runs');
    assert.equal(updateCalls, 2, 'the later reconcile retries the previously failed Case update');
    assert.equal(boundNodeStatus(gateway, fixture), 'passed');
    assert.ok(errors.some(line => line.includes('wrapper case update failure')));
});
