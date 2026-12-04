/** Read-only flywheel export: turn a case's passed runtime DAG into a safe trial workflow. */
import { createHash } from 'node:crypto';
import type { CaseRecord } from './cases.js';
import type { CaseDagNode } from './case-dag.js';
import { stepWorkflowSchema, type StepWorkflow, type StepWorkflowStep } from '../rsi/engine.js';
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

function safeNodeTitle(node: CaseDagNode): string {
    return node.title?.trim() || node.brief.trim() || node.nodeId;
}

function nodePrompt(node: CaseDagNode, linearizedFromBranching: boolean): string {
    const lines = [
        node.brief,
        `Source case node: ${node.nodeId}`,
        `Session slot: ${node.sessionSlot}`,
        `Action: ${node.action}`,
    ];
    if (node.roleId) lines.push(`Role: ${node.roleId}`);
    if (node.targetId) lines.push(`Target: ${node.targetId}`);
    if (node.returnToSlot) lines.push(`Return to slot: ${node.returnToSlot}`);
    if (node.dependsOn.length) lines.push(`Source dependencies: ${node.dependsOn.join(', ')}`);
    if (linearizedFromBranching) lines.push('The source DAG was branching; this trial uses a deterministic linear chain and keeps every step behind a human gate.');
    return lines.join('\n');
}

/**
 * Export only passed nodes. The induced passed subgraph must be acyclic and closed under dependencies:
 * a passed node that depends on something not passed cannot be replayed honestly, so export fails closed.
 */
export function exportCaseGraphToTrialWorkflow(input: CaseWorkflowExportInput): CaseWorkflowExport {
    const workflowId = assertSafeWorkflowId(input.workflowId);
    const graph = input.caseRecord.graph;
    if (!graph) throw new WorkflowError('Cannot export a workflow from a case without a runtime DAG');
    const passedIds = graph.nodeOrder.filter(nodeId => graph.nodes[nodeId]?.status === 'passed');
    if (!passedIds.length) throw new WorkflowError('Cannot export a workflow from a case without passed nodes');

    const passed = new Set(passedIds);
    const position = new Map(graph.nodeOrder.map((nodeId, index) => [nodeId, index]));
    const dependencies = new Map<string, string[]>();
    for (const nodeId of passedIds) {
        const node = graph.nodes[nodeId]!;
        const deps = [...new Set(node.dependsOn)];
        if (deps.some(dependency => !passed.has(dependency))) {
            throw new WorkflowError(`Passed node "${nodeId}" depends on a node that has not passed`);
        }
        dependencies.set(nodeId, deps);
    }

    // Kahn topological sort. graph.nodeOrder is the stable tie-breaker, with nodeId as a final guard for
    // hand-built records whose nodeOrder contains duplicates or omits an otherwise readable node.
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
    const steps: StepWorkflowStep[] = ordered.map((nodeId, index) => {
        const node = graph.nodes[nodeId]!;
        const sourceDependencies = dependencies.get(nodeId)!;
        const linearDependencies = index === 0 ? [] : [ordered[index - 1]!];
        downgradedEdgeCount += sourceDependencies.filter(dependency => !linearDependencies.includes(dependency)).length;
        const injectArtifactsFrom = sourceDependencies.filter(dependency => ordered.indexOf(dependency) < index);
        return {
            id: nodeId,
            title: safeNodeTitle(node),
            ...(index === 0 ? {} : { dependsOn: linearDependencies }),
            submitMode: 'turn_end',
            promptTemplate: nodePrompt(node, false),
            ...(injectArtifactsFrom.length ? { injectArtifactsFrom } : {}),
            gates: { humanGate: true },
        };
    });
    const linearizedFromBranching = ordered.some((nodeId, index) => {
        const expected = index === 0 ? [] : [ordered[index - 1]!];
        const actual = dependencies.get(nodeId)!;
        return actual.length !== expected.length || actual.some((dependency, depIndex) => dependency !== expected[depIndex]);
    });
    if (linearizedFromBranching) {
        for (let index = 0; index < steps.length; index += 1) {
            steps[index]!.promptTemplate = nodePrompt(graph.nodes[ordered[index]!]!, true);
        }
    }

    const sessions: WorkflowSessions = {};
    for (const nodeId of ordered) {
        const node = graph.nodes[nodeId]!;
        if (!isSessionSlot(node.sessionSlot)) continue;
        const declared = (node as CaseDagNode & { sessions?: Partial<Record<SessionSlot, Record<string, unknown>>> }).sessions?.[node.sessionSlot];
        const roleId = node.roleId ?? (typeof declared?.roleId === 'string' ? declared.roleId : undefined);
        sessions[node.sessionSlot] = {
            ...(declared ?? {}),
            ...(roleId ? { roleId } : {}),
        };
    }

    const defaultName = `Trial workflow from ${input.caseRecord.caseId}`.slice(0, 200);
    const workflow = stepWorkflowSchema.parse({
        schemaVersion: 2,
        id: workflowId,
        version: '0.1.0',
        name: input.name?.trim() || defaultName,
        description: input.description?.trim() || `Read-only trial export from case ${input.caseRecord.caseId}. Every step is human-gated; branching trajectories are deterministically linearized.`,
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
        },
    };
}
