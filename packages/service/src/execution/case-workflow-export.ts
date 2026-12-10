/** Read-only flywheel export: turn a case's passed runtime DAG into a safe trial workflow. */
import { createHash } from 'node:crypto';
import type { CaseRecord } from './cases.js';
import type { CaseDagNode } from './case-dag.js';
import { stepWorkflowSchema, WORKFLOW_ID, type StepWorkflow, type StepWorkflowStep } from '../rsi/engine.js';
import { assertSafeWorkflowId, WorkflowError } from './workflows.js';

export interface CaseWorkflowExportInput {
    caseRecord: CaseRecord;
    workflowId: string;
    name?: string;
    description?: string;
}

export interface CaseWorkflowExportSummary {
    exportedFromCaseId: string;
    sourceGraphVersion: number;
    exportedNodeIds: string[];
    downgradedEdgeCount: number;
    allHumanGated: true;
    /** True when the passed subgraph was not already one linear chain. */
    linearizedFromBranching: boolean;
    /** Source injections discarded by the deterministic linearization, by exported step id. */
    droppedInjections: { stepId: string; nodeIds: string[] }[];
    /** Passed nodes absent from nodeOrder were not exportable and are reported rather than swallowed. */
    skippedNodeIds: string[];
}

export interface CaseWorkflowExport {
    workflow: StepWorkflow;
    json: string;
    digest: string;
    lifecycle: 'trial';
    suggestedPath: string;
    summary: CaseWorkflowExportSummary;
}

const SESSION_SLOTS = ['executor', 'checker', 'evaluator'] as const;
type SessionSlot = typeof SESSION_SLOTS[number];
type WorkflowSessions = NonNullable<StepWorkflow['sessions']>;

function isSessionSlot(value: string): value is SessionSlot {
    return (SESSION_SLOTS as readonly string[]).includes(value);
}

function singleLine(value: string, maxLength: number): string {
    const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
    const chars = Array.from(cleaned);
    return chars.length > maxLength ? `${chars.slice(0, maxLength - 1).join('')}…` : cleaned;
}

function safeNodeTitle(node: CaseDagNode): string {
    return singleLine(node.title?.trim() || node.brief.trim() || node.nodeId, 160) || 'Untitled step';
}

/** Normalize untrusted node ids without ever allowing them to become paths, duplicates, or non-terminating loops. */
function safeStepIds(nodeIds: readonly string[]): Map<string, string> {
    const used = new Set<string>();
    const ids = new Map<string, string>();
    for (const [index, nodeId] of nodeIds.entries()) {
        const base = nodeId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 128).replace(/[._-]+$/, '') || 'step';
        let candidate = WORKFLOW_ID.test(base) ? base : `step-${index + 1}`;
        if (used.has(candidate)) {
            const prefix = base.slice(0, 108);
            candidate = `${prefix}-${index + 1}`;
            let collision = 2;
            while (used.has(candidate)) {
                candidate = `${prefix}-${index + 1}-${collision}`;
                collision += 1;
            }
        }
        if (!WORKFLOW_ID.test(candidate)) {
            let fallback = 1;
            candidate = `step-${index + 1}`;
            while (used.has(candidate)) {
                candidate = `step-${index + 1}-${fallback}`;
                fallback += 1;
            }
        }
        used.add(candidate);
        ids.set(nodeId, candidate);
    }
    return ids;
}

/**
 * Export only passed nodes. The induced passed subgraph must be acyclic and closed under dependencies:
 * a passed node that depends on something not passed cannot be replayed honestly, so export fails closed.
 */
export function exportCaseGraphToTrialWorkflow(input: CaseWorkflowExportInput): CaseWorkflowExport {
    const workflowId = assertSafeWorkflowId(input.workflowId);
    const graph = input.caseRecord.graph;
    if (!graph) throw new WorkflowError('Cannot export a workflow from a case without a runtime DAG');
    const orderedNodeIds = [...new Set(graph.nodeOrder)];
    const passedIds = orderedNodeIds.filter(nodeId => graph.nodes[nodeId]?.status === 'passed');
    const skippedNodeIds = Object.keys(graph.nodes).filter(nodeId => graph.nodes[nodeId]?.status === 'passed' && !passedIds.includes(nodeId)).sort();
    if (!passedIds.length) throw new WorkflowError('Cannot export a workflow from a case without passed nodes');

    const passed = new Set(passedIds);
    const position = new Map(graph.nodeOrder.map((nodeId, index) => [nodeId, index]));
    const dependencies = new Map<string, string[]>();
    for (const nodeId of passedIds) {
        const node = graph.nodes[nodeId]!;
        const deps = [...new Set(node.dependsOn)];
        const missingDependency = deps.find(dependency => !passed.has(dependency));
        if (missingDependency !== undefined) {
            const detail = skippedNodeIds.includes(missingDependency)
                ? `Passed node "${nodeId}" depends on "${missingDependency}", which passed but is missing from nodeOrder`
                : `Passed node "${nodeId}" depends on a node that has not passed`;
            throw new WorkflowError(detail);
        }
        dependencies.set(nodeId, deps);
    }

    // Kahn topological sort. graph.nodeOrder is the stable tie-breaker, with nodeId as a final guard for
    // hand-built records whose nodeOrder contains duplicates. Passed nodes absent from nodeOrder are
    // reported in summary.skippedNodeIds instead of being silently admitted into the export.
    const indegree = new Map(passedIds.map(nodeId => [nodeId, dependencies.get(nodeId)!.length]));
    const children = new Map(passedIds.map(nodeId => [nodeId, [] as string[]]));
    for (const nodeId of passedIds) {
        for (const dependency of dependencies.get(nodeId)!) children.get(dependency)!.push(nodeId);
    }
    for (const list of children.values()) {
        list.sort((a, b) => (position.get(a) ?? Number.MAX_SAFE_INTEGER) - (position.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b));
    }
    const ready = passedIds.filter(nodeId => indegree.get(nodeId) === 0)
        .sort((a, b) => (position.get(a) ?? Number.MAX_SAFE_INTEGER) - (position.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b));
    const ordered: string[] = [];
    while (ready.length) {
        const nodeId = ready.shift()!;
        ordered.push(nodeId);
        for (const child of children.get(nodeId)!) {
            const next = indegree.get(child)! - 1;
            indegree.set(child, next);
            if (next === 0) {
                ready.push(child);
                ready.sort((a, b) => (position.get(a) ?? Number.MAX_SAFE_INTEGER) - (position.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b));
            }
        }
    }
    if (ordered.length !== passedIds.length) throw new WorkflowError('Cannot export a cyclic passed-case trajectory');

    let downgradedEdgeCount = 0;
    const stepIds = safeStepIds(ordered);
    const droppedInjections: { stepId: string; nodeIds: string[] }[] = [];
    const steps: StepWorkflowStep[] = ordered.map((nodeId, index) => {
        const node = graph.nodes[nodeId]!;
        const sourceDependencies = dependencies.get(nodeId)!;
        const previousNodeId = index === 0 ? undefined : ordered[index - 1]!;
        const linearDependencies = previousNodeId ? [stepIds.get(previousNodeId)!] : [];
        // Only inject a source artifact when the linear predecessor is its actual source dependency.
        // Synthetic linearization edges must not invent an artifact relationship.
        const injectNodeIds = previousNodeId && sourceDependencies.includes(previousNodeId) ? [previousNodeId] : [];
        const droppedNodeIds = sourceDependencies.filter(dependency => !injectNodeIds.includes(dependency));
        if (droppedNodeIds.length) droppedInjections.push({ stepId: stepIds.get(nodeId)!, nodeIds: droppedNodeIds });
        downgradedEdgeCount += droppedNodeIds.length;
        return {
            id: stepIds.get(nodeId)!,
            title: safeNodeTitle(node),
            ...(index === 0 ? {} : { dependsOn: linearDependencies }),
            submitMode: 'turn_end',
            // v2 promptTemplate is a relative file path, never inline prose. Omitting it lets the
            // runtime safely fall back to basePrompt without resolving untrusted text on disk.
            ...(injectNodeIds.length ? { injectArtifactsFrom: injectNodeIds.map(id => stepIds.get(id)!) } : {}),
            gates: { humanGate: true },
        };
    });
    const linearizedFromBranching = ordered.some((nodeId, index) => {
        const expected = index === 0 ? [] : [ordered[index - 1]!];
        const actual = dependencies.get(nodeId)!;
        return actual.length !== expected.length || actual.some((dependency, depIndex) => dependency !== expected[depIndex]);
    });

    const sessions: WorkflowSessions = {};
    for (const nodeId of ordered) {
        const node = graph.nodes[nodeId]!;
        if (!isSessionSlot(node.sessionSlot)) continue;
        sessions[node.sessionSlot] = {
            ...sessions[node.sessionSlot],
            ...(node.roleId ? { roleId: node.roleId } : {}),
        };
    }

    const defaultName = `Trial workflow from ${input.caseRecord.caseId}`.slice(0, 200);
    const facts = ordered.map(nodeId => {
        const node = graph.nodes[nodeId]!;
        return [`${nodeId} (step ${stepIds.get(nodeId)!})`, `slot=${node.sessionSlot}`, `action=${node.action}`,
            ...(node.roleId ? [`role=${node.roleId}`] : []), ...(node.targetId ? [`target=${node.targetId}`] : []),
            ...(node.returnToSlot ? [`returnToSlot=${node.returnToSlot}`] : [])].join('; ');
    });
    const defaultDescription = [
        `Read-only trial export from case ${input.caseRecord.caseId}. Every step is human-gated; branching trajectories are deterministically linearized.`,
        ...(linearizedFromBranching ? ['The source DAG was branching; this trial uses a deterministic linear chain and keeps every step behind a human gate.'] : []),
        ...facts,
    ].join('\n').slice(0, 2000);
    const workflow = stepWorkflowSchema.parse({
        schemaVersion: 2,
        id: workflowId,
        version: '0.1.0',
        name: input.name?.trim().slice(0, 200) || defaultName,
        description: input.description?.trim().slice(0, 2000) || defaultDescription,
        ...(Object.keys(sessions).length ? { sessions } : {}),
        steps,
    }) as StepWorkflow;
    const json = `${JSON.stringify(workflow, null, 2)}\n`;
    const digest = createHash('sha256').update(json, 'utf8').digest('hex');
    return {
        workflow,
        json,
        digest,
        lifecycle: 'trial',
        suggestedPath: `.1agents/workflows/${workflowId}.json`,
        summary: {
            exportedFromCaseId: input.caseRecord.caseId,
            sourceGraphVersion: graph.graphVersion,
            exportedNodeIds: ordered,
            downgradedEdgeCount,
            allHumanGated: true,
            linearizedFromBranching,
            droppedInjections,
            skippedNodeIds,
        },
    };
}
