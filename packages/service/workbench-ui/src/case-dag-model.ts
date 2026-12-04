/** Pure runtime-DAG layout and bilingual route copy. No DOM, fetch or gateway imports. */
import type { AcpCaseDagNode, AcpCaseDetail, AcpCaseGraph, AcpCaseRouteProposal } from './types.js';

export interface CaseDagLayer {
    layer: number;
    nodes: AcpCaseDagNode[];
}

export interface CaseDagCycleUsage {
    used: number;
    maxCycles: number;
    remaining: number;
}

export interface CaseDagLayout {
    layers: CaseDagLayer[];
    slotUsage: Record<string, number>;
    cycleUsage: Record<string, CaseDagCycleUsage>;
    pendingProposals: AcpCaseRouteProposal[];
    canExportWorkflow: boolean;
}

/** Select detail and graph independently so a late response can never paint another case. */
export function selectActiveCaseData(
    selectedCaseId: string | undefined,
    detail: AcpCaseDetail | null | undefined,
    graph: AcpCaseGraph | null | undefined,
): { detail: AcpCaseDetail | null; graph: AcpCaseGraph | null } {
    return {
        detail: selectedCaseId && detail?.caseId === selectedCaseId ? detail : null,
        graph: selectedCaseId && graph?.caseId === selectedCaseId ? graph : null,
    };
}

function proposalPriority(proposal: AcpCaseRouteProposal, graph: AcpCaseGraph): number {
    const allowed = graph.mandateEnvelope?.allowedTargets;
    if (proposal.targetId && allowed && !allowed.includes(proposal.targetId)) return 120;
    if (proposal.requiresPerson || proposal.downgradeReason) return 100;
    if (proposal.riskLevel === 'high') return 80;
    if (proposal.requestedAutonomy === 'propose') return 60;
    return 0;
}

/** Topologically layer nodes by dependsOn. Ties keep the gateway's node order. */
export function layoutCaseDag(graph: AcpCaseGraph): CaseDagLayout {
    const order = new Map(graph.nodes.map((node, index) => [node.nodeId, index]));
    const byId = new Map(graph.nodes.map(node => [node.nodeId, node]));
    const indegree = new Map(graph.nodes.map(node => [node.nodeId, node.dependsOn.length]));
    const children = new Map(graph.nodes.map(node => [node.nodeId, [] as string[]]));
    for (const node of graph.nodes) {
        for (const dependency of node.dependsOn) {
            if (!byId.has(dependency)) throw new Error(`Case DAG node "${node.nodeId}" depends on unknown node "${dependency}"`);
            children.get(dependency)!.push(node.nodeId);
        }
    }
    for (const list of children.values()) {
        list.sort((a, b) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER));
    }
    const ready = graph.nodes.filter(node => indegree.get(node.nodeId) === 0)
        .sort((a, b) => (order.get(a.nodeId) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.nodeId) ?? Number.MAX_SAFE_INTEGER));
    const depth = new Map<string, number>();
    for (const node of ready) depth.set(node.nodeId, 0);
    while (ready.length) {
        const node = ready.shift()!;
        for (const childId of children.get(node.nodeId)!) {
            depth.set(childId, Math.max(depth.get(childId) ?? 0, (depth.get(node.nodeId) ?? 0) + 1));
            const next = indegree.get(childId)! - 1;
            indegree.set(childId, next);
            if (next === 0) {
                ready.push(byId.get(childId)!);
                ready.sort((a, b) => (order.get(a.nodeId) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.nodeId) ?? Number.MAX_SAFE_INTEGER));
            }
        }
    }
    if (depth.size !== graph.nodes.length) throw new Error('Case DAG contains a dependency cycle');

    const layered = new Map<number, AcpCaseDagNode[]>();
    for (const node of graph.nodes) {
        const layer = depth.get(node.nodeId) ?? 0;
        layered.set(layer, [...(layered.get(layer) ?? []), node]);
    }
    const layers = [...layered.entries()]
        .sort(([a], [b]) => a - b)
        .map(([layer, nodes]) => ({ layer, nodes: nodes.sort((a, b) => (order.get(a.nodeId) ?? 0) - (order.get(b.nodeId) ?? 0)) }));

    const slotUsage: Record<string, number> = {};
    for (const node of graph.nodes) slotUsage[node.sessionSlot] = (slotUsage[node.sessionSlot] ?? 0) + 1;

    const usedBySlot: Record<string, number> = {};
    for (const node of graph.nodes) usedBySlot[node.sessionSlot] ??= 0;
    for (const [key, value] of Object.entries(graph.cycleCounts)) {
        const slot = key.startsWith('return:') ? key.slice('return:'.length) : key;
        usedBySlot[slot] = (usedBySlot[slot] ?? 0) + value;
    }
    const cycleUsage: Record<string, CaseDagCycleUsage> = {};
    for (const [slot, used] of Object.entries(usedBySlot)) {
        cycleUsage[slot] = { used, maxCycles: graph.maxCycles, remaining: Math.max(0, graph.maxCycles - used) };
    }

    const pendingProposals = graph.proposals
        .filter(proposal => proposal.status === 'pending')
        .slice()
        .sort((a, b) => proposalPriority(b, graph) - proposalPriority(a, graph)
            || a.createdAt.localeCompare(b.createdAt) || a.proposalId.localeCompare(b.proposalId));

    return {
        layers,
        slotUsage,
        cycleUsage,
        pendingProposals,
        canExportWorkflow: graph.nodes.some(node => node.status === 'passed'),
    };
}

const REASON_LABELS: Record<string, [string, string]> = {
    missing_auto_gate: ['缺少自动门禁', 'Missing automatic gate'],
    auto_handoff_not_allowed: ['未允许自动交接', 'Automatic handoff is not allowed'],
    auto_targets_not_configured: ['未配置自动目标范围', 'Automatic target scope is not configured'],
    target_not_allowed: ['目标不在授权范围', 'Target is outside the authorized scope'],
    high_risk_requires_review: ['高风险需人工确认', 'High risk requires human review'],
    risk_exceeds_mandate: ['风险超过授权上限', 'Risk exceeds the authorized limit'],
    cycle_limit_exceeded: ['回路预算已用尽', 'Cycle budget is exhausted'],
};

/** Plain-language reason shown on a route card; unknown future reasons remain visible and readable. */
export function routeProposalReasonLabel(proposal: AcpCaseRouteProposal, lang: 'zh-CN' | 'en' = 'zh-CN'): string {
    const text = (zh: string, en: string) => lang === 'zh-CN' ? zh : en;
    if (proposal.downgradeReason) {
        const known = REASON_LABELS[proposal.downgradeReason];
        return known ? text(...known) : text('需要人工确认的安全限制', 'A safety limit requires human review');
    }
    if (proposal.requiresPerson) return text('需要人工确认', 'Human review is required');
    if (proposal.requestedAutonomy === 'propose') return text('请求人工审定路线', 'Human route review requested');
    return text('按人工路线执行', 'Follow the human-approved route');
}
