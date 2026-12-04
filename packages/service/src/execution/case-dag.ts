/**
 * Case runtime DAG: a deterministic, I/O-free state machine.
 *
 * Nodes are immutable facts once passed. A later round is always a NEW node; reusing a session slot is
 * how a case hands work out and later continues the original session without ever adding a graph cycle.
 * All functions return fresh values and leave their inputs untouched.
 */
import { z } from 'zod';
import type { LedgerActor } from './ledger.js';

const id = z.string().trim().min(1).max(512);
const slot = z.string().trim().min(1).max(128);
const safePath = z.string().trim().min(1).max(1024).refine(value => {
  if (value.includes('\\') || value.includes('\0') || pathIsAbsolute(value)) return false;
  return value.split('/').every(part => part !== '..' && part !== '.');
}, 'writeScope paths must be relative and may not traverse parent directories');
const pathIsAbsolute = (value: string): boolean => value.startsWith('/') || /^[A-Za-z]:\//.test(value);

export const caseAutonomyModeSchema = z.enum(['manual', 'propose', 'auto']);
export const caseRouteActionSchema = z.enum(['continue', 'handoff']);
export const caseNodeStatusSchema = z.enum(['pending', 'running', 'awaiting_route', 'passed', 'blocked', 'canceled']);
export const caseRiskLevelSchema = z.enum(['low', 'medium', 'high']);
export const caseExternalRefSchema = z.object({ ticketId: id.optional(), mandateId: id.optional(), delegatorId: id.optional() }).strict();
export const caseMandateEnvelopeSchema = z.object({
  allowedTargets: z.array(id).max(200).optional(),
  /** Declaration/audit scope only; runtime path enforcement is wired by the later dsh-path-fence integration. */
  writeScope: z.object({ ownedPaths: z.array(safePath).max(500).optional(), forbiddenPaths: z.array(safePath).max(500).optional() }).strict().optional(),
  maxCycles: z.number().int().min(0).max(10_000).optional(),
  allowAutoHandoff: z.boolean().optional(),
  maxRisk: caseRiskLevelSchema.optional(),
}).strict();

export type CaseExternalRef = z.infer<typeof caseExternalRefSchema>;
export type CaseMandateEnvelope = z.infer<typeof caseMandateEnvelopeSchema>;
export type CaseAutonomyMode = z.infer<typeof caseAutonomyModeSchema>;
export type CaseRouteAction = z.infer<typeof caseRouteActionSchema>;
export type CaseNodeStatus = z.infer<typeof caseNodeStatusSchema>;
export type CaseRiskLevel = z.infer<typeof caseRiskLevelSchema>;

export interface CaseDagNode {
  nodeId: string;
  title?: string;
  brief: string;
  dependsOn: string[];
  action: CaseRouteAction;
  sessionSlot: string;
  targetId?: string;
  roleId?: string;
  jobId?: string;
  replacesJobId?: string;
  autonomy: CaseAutonomyMode;
  hasAutoGate?: boolean;
  riskLevel?: CaseRiskLevel;
  returnToSlot?: string;
  cycleKey?: string;
  status: CaseNodeStatus;
  frozenArtifacts?: unknown[];
  gateSummary?: string;
  createdAt: string;
  updatedAt: string;
}
export interface CaseDagEdge {
  edgeId: string; fromNodeId: string; toNodeId: string; action: CaseRouteAction;
  autonomy: CaseAutonomyMode; returnToSlot?: string; createdAt: string;
}
export interface CaseRouteProposal {
  proposalId: string; fromNodeId: string; action: CaseRouteAction; targetId?: string; roleId?: string;
  sessionSlot: string; returnToSlot?: string; brief: string; title?: string;
  requestedAutonomy: CaseAutonomyMode; effectiveAutonomy: 'propose' | 'manual'; downgradeReason?: string;
  /** Persisted so a later decision cannot forget the mandate/risk evaluation made at proposal creation. */
  requiresPerson?: boolean;
  riskLevel?: CaseRiskLevel; status: 'pending' | 'approved' | 'rejected'; createdNodeId?: string;
  decidedBy?: LedgerActor; decisionNote?: string; createdAt: string; updatedAt: string;
}
export interface CaseGraphState {
  schemaVersion: 1;
  graphVersion: number;
  nodes: Record<string, CaseDagNode>;
  nodeOrder: string[];
  edges: CaseDagEdge[];
  sessionSlots: Record<string, { jobId?: string; sessionId?: string; targetId?: string; updatedAt: string }>;
  proposals: CaseRouteProposal[];
  cycleCounts: Record<string, number>;
  maxCycles: number;
  updatedAt: string;
}

export interface AppendCaseNodeInput {
  nodeId: string; fromNodeId?: string; title?: string; brief: string; dependsOn?: string[]; action: CaseRouteAction;
  sessionSlot: string; targetId?: string; roleId?: string; jobId?: string; replacesJobId?: string;
  autonomy?: CaseAutonomyMode; hasAutoGate?: boolean; riskLevel?: CaseRiskLevel; returnToSlot?: string; cycleKey?: string;
  status?: CaseNodeStatus;
}
export interface CreateCaseProposalInput {
  proposalId: string; fromNodeId: string; action: CaseRouteAction; sessionSlot: string;
  returnToSlot?: string; targetId?: string; roleId?: string; brief: string; title?: string;
  requestedAutonomy?: CaseAutonomyMode; riskLevel?: CaseRiskLevel;
}

export class CaseDagError extends Error {
  constructor(readonly code: 'invalid' | 'not_found' | 'conflict' | 'forbidden', message: string) {
    super(message); this.name = 'CaseDagError';
  }
}

export const DEFAULT_MAX_CYCLES = 5;
const riskRank: Record<CaseRiskLevel, number> = { low: 0, medium: 1, high: 2 };
const owns = (record: object, key: string): boolean => Object.hasOwn(record, key);

export function createCaseGraph(now = new Date().toISOString(), maxCycles = DEFAULT_MAX_CYCLES): CaseGraphState {
  if (!Number.isSafeInteger(maxCycles) || maxCycles < 0) throw new CaseDagError('invalid', 'maxCycles must be a non-negative integer');
  return { schemaVersion: 1, graphVersion: 0, nodes: {}, nodeOrder: [], edges: [], sessionSlots: {},
    proposals: [], cycleCounts: {}, maxCycles, updatedAt: now };
}

export function caseGraphFor(record: { graph?: CaseGraphState; mandateEnvelope?: CaseMandateEnvelope }): CaseGraphState {
  return record.graph ? structuredClone(record.graph) : createCaseGraph(new Date().toISOString(), record.mandateEnvelope?.maxCycles ?? DEFAULT_MAX_CYCLES);
}

/** Compatibility helper: caller-supplied cycleKey never controls the budget identity. */
export function routeCycleKey(from: Pick<CaseDagNode, 'sessionSlot'>, to: Pick<CaseDagNode, 'sessionSlot' | 'returnToSlot' | 'cycleKey'>): string | undefined {
  return to.returnToSlot ? `${from.sessionSlot}->${to.sessionSlot}` : undefined;
}
/** Read only own, validated counters; prototype names such as toString must never become numeric state. */
function cycleCount(counts: Record<string, number>, key: string): number {
  if (!Object.hasOwn(counts, key)) return 0;
  const value = counts[key];
  if (!Number.isSafeInteger(value) || value < 0) throw new CaseDagError('invalid', `Invalid cycle counter for ${key}`);
  return value;
}
/** True when the target slot already occurs on the source node's ancestor path. */
function slotReachesAncestor(graph: CaseGraphState, from: CaseDagNode, targetSlot: string): boolean {
  const seen = new Set<string>();
  const visit = (nodeId: string): boolean => {
    for (const edge of graph.edges) {
      if (edge.toNodeId !== nodeId || seen.has(edge.fromNodeId)) continue;
      seen.add(edge.fromNodeId);
      const ancestor = Object.hasOwn(graph.nodes, edge.fromNodeId) ? graph.nodes[edge.fromNodeId] : undefined;
      if (!ancestor) continue;
      if (ancestor.sessionSlot === targetSlot || visit(ancestor.nodeId)) return true;
    }
    return false;
  };
  return visit(from.nodeId);
}
/**
 * A repeated directed slot pair or a return to an ancestor slot is a circuit even when the caller omitted
 * returnToSlot. The deterministic pair is the only budget key; arbitrary cycleKey values are audit metadata.
 */
export function caseRouteCycleKey(graph: CaseGraphState, from: CaseDagNode, to: Pick<CaseDagNode, 'sessionSlot' | 'returnToSlot' | 'cycleKey'>): string | undefined {
  const key = `${from.sessionSlot}->${to.sessionSlot}`;
  const repeated = graph.edges.some(edge => {
    const priorFrom = Object.hasOwn(graph.nodes, edge.fromNodeId) ? graph.nodes[edge.fromNodeId] : undefined;
    const priorTo = Object.hasOwn(graph.nodes, edge.toNodeId) ? graph.nodes[edge.toNodeId] : undefined;
    return priorFrom?.sessionSlot === from.sessionSlot && priorTo?.sessionSlot === to.sessionSlot;
  });
  return Boolean(to.returnToSlot) || repeated || from.sessionSlot === to.sessionSlot || slotReachesAncestor(graph, from, to.sessionSlot)
    ? key : undefined;
}

export function assertNoCaseGraphCycle(graph: CaseGraphState): void {
  const dependencies = new Map(graph.nodeOrder.map(nodeId => [nodeId, graph.nodes[nodeId]!.dependsOn]));
  const outgoing = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (!owns(graph.nodes, edge.fromNodeId) || !owns(graph.nodes, edge.toNodeId)) throw new CaseDagError('invalid', 'Case DAG edge names an unknown node');
    const targets = outgoing.get(edge.fromNodeId) ?? []; targets.push(edge.toNodeId); outgoing.set(edge.fromNodeId, targets);
  }
  // dependsOn points child → parent while route edges point parent → child; validate the two
  // projections independently so a normal dependency plus its route edge is not mistaken for a cycle.
  for (const adjacency of [dependencies, outgoing]) {
    const visiting = new Set<string>(), visited = new Set<string>();
    const visit = (nodeId: string): void => {
      if (visiting.has(nodeId)) throw new CaseDagError('invalid', `Case DAG cycle detected at ${nodeId}`);
      if (visited.has(nodeId)) return;
      const node = graph.nodes[nodeId];
      if (!node) throw new CaseDagError('invalid', `Unknown dependency node: ${nodeId}`);
      visiting.add(nodeId);
      for (const dependency of adjacency.get(nodeId) ?? []) {
        if (dependency === nodeId) throw new CaseDagError('invalid', `Node ${nodeId} cannot depend on itself`);
        if (!owns(graph.nodes, dependency)) throw new CaseDagError('invalid', `Unknown dependency node: ${dependency}`);
        visit(dependency);
      }
      visiting.delete(nodeId); visited.add(nodeId);
    };
    for (const nodeId of graph.nodeOrder) visit(nodeId);
  }
}

/** Passed nodes are frozen facts; even a same-value rewrite is rejected so accidental mutation is visible. */
export function assertPassedCaseNodesUnchanged(before: CaseGraphState, after: CaseGraphState): void {
  for (const [nodeId, prior] of Object.entries(before.nodes)) {
    if (prior.status !== 'passed') continue;
    const next = after.nodes[nodeId];
    if (!next) throw new CaseDagError('conflict', `Passed node ${nodeId} cannot be removed`);
    if (JSON.stringify(prior) !== JSON.stringify(next)) throw new CaseDagError('conflict', `Passed node ${nodeId} is immutable`);
  }
}

export function appendCaseNode(graph: CaseGraphState, input: AppendCaseNodeInput, now = new Date().toISOString()): CaseGraphState {
  if (!input.nodeId.trim() || !input.brief.trim() || !input.sessionSlot.trim()) throw new CaseDagError('invalid', 'nodeId, brief and sessionSlot are required');
  for (const [name, value] of [['nodeId', input.nodeId], ['sessionSlot', input.sessionSlot]] as const) {
    if (value && ['__proto__', 'prototype', 'constructor'].includes(value)) throw new CaseDagError('invalid', `${name} uses a reserved object key`);
  }
  if (owns(graph.nodes, input.nodeId)) throw new CaseDagError('conflict', `Node ${input.nodeId} already exists`);
  const dependencies = [...new Set(input.dependsOn ?? [])];
  if (dependencies.includes(input.nodeId)) throw new CaseDagError('invalid', `Node ${input.nodeId} cannot depend on itself`);
  for (const dependency of dependencies) if (!owns(graph.nodes, dependency)) throw new CaseDagError('invalid', `Unknown dependency node: ${dependency}`);
  if (input.fromNodeId && !owns(graph.nodes, input.fromNodeId)) throw new CaseDagError('invalid', `Unknown source node: ${input.fromNodeId}`);

  const next = structuredClone(graph);
  const node: CaseDagNode = { nodeId: input.nodeId, ...(input.title ? { title: input.title } : {}), brief: input.brief,
    dependsOn: dependencies, action: input.action, sessionSlot: input.sessionSlot,
    ...(input.targetId ? { targetId: input.targetId } : {}), ...(input.roleId ? { roleId: input.roleId } : {}),
    ...(input.jobId ? { jobId: input.jobId } : {}), ...(input.replacesJobId ? { replacesJobId: input.replacesJobId } : {}),
    autonomy: input.autonomy ?? 'manual', ...(input.hasAutoGate !== undefined ? { hasAutoGate: input.hasAutoGate } : {}),
    ...(input.riskLevel ? { riskLevel: input.riskLevel } : {}), ...(input.returnToSlot ? { returnToSlot: input.returnToSlot } : {}),
    ...(input.cycleKey ? { cycleKey: input.cycleKey } : {}), status: input.status ?? 'pending', createdAt: now, updatedAt: now };
  next.nodes[node.nodeId] = node; next.nodeOrder.push(node.nodeId);
  if (input.fromNodeId) {
    const from = next.nodes[input.fromNodeId]!;
    const key = caseRouteCycleKey(graph, from, node);
    const count = key ? cycleCount(next.cycleCounts, key) + 1 : 0;
    if (key && count > next.maxCycles) {
      node.status = 'blocked'; node.gateSummary = 'cycle_limit_exceeded';
      next.updatedAt = now; next.graphVersion++;
      assertNoCaseGraphCycle(next);
      return next;
    }
    if (key) next.cycleCounts[key] = count;
    next.edges.push({ edgeId: `edge-${input.fromNodeId}-${node.nodeId}`, fromNodeId: input.fromNodeId, toNodeId: node.nodeId,
      action: node.action, autonomy: node.autonomy, ...(node.returnToSlot ? { returnToSlot: node.returnToSlot } : {}), createdAt: now });
  }
  next.sessionSlots[node.sessionSlot] = { ...next.sessionSlots[node.sessionSlot], ...(node.jobId ? { jobId: node.jobId } : {}), updatedAt: now };
  next.updatedAt = now; next.graphVersion++;
  assertNoCaseGraphCycle(next);
  assertPassedCaseNodesUnchanged(graph, next);
  return next;
}

export interface AutoRouteEligibility {
  eligible: boolean;
  effectiveAutonomy: 'auto' | 'propose' | 'manual';
  downgradeReason?: string;
}
/** Auto is an optimization, never an authority source. Every missing proof fails closed to propose. */
export function evaluateAutoRouteEligibility(input: {
  sourceNode?: CaseDagNode; action: CaseRouteAction; targetId?: string; riskLevel?: CaseRiskLevel;
  mandateEnvelope?: CaseMandateEnvelope; graph: CaseGraphState; sessionSlot?: string; returnToSlot?: string; cycleKey?: string;
}): AutoRouteEligibility {
  const { sourceNode, graph, mandateEnvelope: mandate } = input;
  const riskLevel = input.riskLevel ?? 'medium';
  let downgradeReason: string | undefined;
  if (!sourceNode || sourceNode.hasAutoGate !== true) downgradeReason = 'missing_auto_gate';
  else if (input.action === 'handoff' && mandate?.allowAutoHandoff !== true) downgradeReason = 'auto_handoff_not_allowed';
  else if (!mandate || !Array.isArray(mandate.allowedTargets)) downgradeReason = 'auto_targets_not_configured';
  else if (!input.targetId || !mandate.allowedTargets.includes(input.targetId)) downgradeReason = 'target_not_allowed';
  else if (riskLevel === 'high') downgradeReason = 'high_risk_requires_review';
  else if (mandate.maxRisk && riskRank[riskLevel] > riskRank[mandate.maxRisk]) downgradeReason = 'risk_exceeds_mandate';
  else if (sourceNode) {
    const candidate = { sessionSlot: input.sessionSlot ?? sourceNode.sessionSlot, returnToSlot: input.returnToSlot, cycleKey: input.cycleKey };
    const key = caseRouteCycleKey(graph, sourceNode, candidate);
    if (key && cycleCount(graph.cycleCounts, key) >= graph.maxCycles) downgradeReason = 'cycle_limit_exceeded';
  }
  return downgradeReason ? { eligible: false, effectiveAutonomy: 'propose', downgradeReason }
    : { eligible: true, effectiveAutonomy: 'auto' };
}

function routeSafetyDowngrade(input: { targetId?: string; riskLevel?: CaseRiskLevel }, mandateEnvelope?: CaseMandateEnvelope): string | undefined {
  const riskLevel = input.riskLevel ?? 'medium';
  if (riskLevel === 'high') return 'high_risk_requires_review';
  if (mandateEnvelope?.maxRisk && riskRank[riskLevel] > riskRank[mandateEnvelope.maxRisk]) return 'risk_exceeds_mandate';
  if (input.targetId !== undefined && mandateEnvelope?.allowedTargets && !mandateEnvelope.allowedTargets.includes(input.targetId)) return 'target_not_allowed';
  return undefined;
}

export function createCaseRouteProposal(graph: CaseGraphState, input: CreateCaseProposalInput,
  mandateEnvelope?: CaseMandateEnvelope, now = new Date().toISOString()): { graph: CaseGraphState; proposal: CaseRouteProposal; autoEligible: boolean } {
  const source = graph.nodes[input.fromNodeId];
  if (!source) throw new CaseDagError('not_found', `Unknown source node: ${input.fromNodeId}`);
  const requestedAutonomy = input.requestedAutonomy ?? 'manual';
  const safetyDowngrade = routeSafetyDowngrade(input, mandateEnvelope);
  const eligibility = requestedAutonomy === 'auto' ? evaluateAutoRouteEligibility({ sourceNode: source, graph,
    action: input.action, targetId: input.targetId, riskLevel: input.riskLevel, mandateEnvelope,
    sessionSlot: input.sessionSlot, returnToSlot: input.returnToSlot })
    : { eligible: false, effectiveAutonomy: requestedAutonomy, ...(safetyDowngrade ? { downgradeReason: safetyDowngrade } : {}) };
  const downgradeReason = eligibility.downgradeReason ?? safetyDowngrade;
  const effectiveAutonomy = requestedAutonomy === 'auto' ? eligibility.effectiveAutonomy
    : downgradeReason ? 'propose' : requestedAutonomy;
  const proposal: CaseRouteProposal = { proposalId: input.proposalId, fromNodeId: input.fromNodeId, action: input.action,
    sessionSlot: input.sessionSlot, ...(input.returnToSlot ? { returnToSlot: input.returnToSlot } : {}),
    ...(input.targetId ? { targetId: input.targetId } : {}), ...(input.roleId ? { roleId: input.roleId } : {}),
    brief: input.brief, ...(input.title ? { title: input.title } : {}), requestedAutonomy,
    effectiveAutonomy: effectiveAutonomy === 'auto' ? 'propose' : effectiveAutonomy,
    ...(downgradeReason ? { downgradeReason } : {}), ...(downgradeReason ? { requiresPerson: true } : {}),
    ...(input.riskLevel ? { riskLevel: input.riskLevel } : {}), status: 'pending', createdAt: now, updatedAt: now };
  const next = structuredClone(graph);
  next.proposals.push(proposal); next.updatedAt = now; next.graphVersion++;
  return { graph: next, proposal, autoEligible: eligibility.eligible };
}

export function proposalRequiresPerson(proposal: CaseRouteProposal, mandateEnvelope?: CaseMandateEnvelope): boolean {
  return proposal.requiresPerson === true || Boolean(proposal.downgradeReason)
    || routeSafetyDowngrade(proposal, mandateEnvelope) !== undefined;
}

export function decideCaseRouteProposal(graph: CaseGraphState, input: {
  proposalId: string; decision: 'approve' | 'reject'; decidedBy: LedgerActor; note?: string;
  briefOverride?: string; nodeId?: string; hasAutoGate?: boolean; mandateEnvelope?: CaseMandateEnvelope;
}, now = new Date().toISOString()): { graph: CaseGraphState; proposal: CaseRouteProposal; node?: CaseDagNode } {
  const next = structuredClone(graph);
  const proposal = next.proposals.find(item => item.proposalId === input.proposalId);
  if (!proposal) throw new CaseDagError('not_found', `Unknown route proposal: ${input.proposalId}`);
  if (proposal.status !== 'pending') throw new CaseDagError('conflict', `Route proposal is already ${proposal.status}`);
  if (input.decidedBy.kind !== 'person' && input.decidedBy.kind !== 'coach') throw new CaseDagError('forbidden', 'Only person or coach may decide a route');
  if (proposalRequiresPerson(proposal, input.mandateEnvelope) && input.decidedBy.kind !== 'person') throw new CaseDagError('forbidden', 'High-risk or mandate-downgraded proposals require a person');
  proposal.status = input.decision === 'approve' ? 'approved' : 'rejected';
  proposal.decidedBy = structuredClone(input.decidedBy);
  if (input.note) proposal.decisionNote = input.note;
  proposal.updatedAt = now;
  if (input.decision === 'reject') { next.updatedAt = now; next.graphVersion++; return { graph: next, proposal }; }
  const nodeId = input.nodeId ?? `node-${proposal.proposalId}`;
  const withNode = appendCaseNode(next, { nodeId, brief: input.briefOverride ?? proposal.brief,
    ...(proposal.title ? { title: proposal.title } : {}), action: proposal.action, sessionSlot: proposal.sessionSlot,
    fromNodeId: proposal.fromNodeId, dependsOn: [proposal.fromNodeId], targetId: proposal.targetId, roleId: proposal.roleId,
    returnToSlot: proposal.returnToSlot, riskLevel: proposal.riskLevel, hasAutoGate: input.hasAutoGate,
    autonomy: proposal.effectiveAutonomy }, now);
  const approved = withNode.proposals.find(item => item.proposalId === proposal.proposalId)!;
  approved.createdNodeId = nodeId;
  return { graph: withNode, proposal: approved, node: withNode.nodes[nodeId] };
}
