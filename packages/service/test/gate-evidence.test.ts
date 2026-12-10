/**
 * PR-D1: the deterministic "trajectory + gate" dual-source distillation foundation.
 *
 * Three layers are guarded here, in order of importance:
 *
 *   1. PURE PROJECTION (`buildGateEvidencePacket`). A CR round that bounced and then passed, a ticket
 *      `must` issue, a rejected escalation, an abandoned failure and work that passed NO gate must each
 *      land in the right place, with the documented caps, in a deterministic order.
 *   2. READ-ONLY FROZEN PACK (`ExemplarStore` + `exemplar_capture` collector). The in-process
 *      `@1agents/session-reader` trajectory and the ledger gate evidence are frozen together as
 *      `0o444` files, `exemplar.json` keeps ONLY the compact summary, and replay stays idempotent.
 *   3. READ-ONLY ROUTE (`GET /workbench/telemetry/sessions/:id/distill-evidence`). 200/400/405 with a
 *      strict query, and — the load-bearing assertion — the ledger file is byte-identical and the
 *      telemetry sink does not grow across the request.
 *
 * PRIVACY: canaries are planted in every free-text field a packet can carry (title, ticket prose,
 * escalation note, review summary) and every serialized packet is scanned for them. A leak is a
 * failure, not a warning.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway, buildGatewayServiceManifest, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import {
  buildGateEvidencePacket, extractReviewVerdict, formatGateEvidenceMarkdown,
  GATE_EVIDENCE_MARKDOWN_MAX_BYTES, GATE_EVIDENCE_MAX_DISTILL_SIGNALS, GATE_EVIDENCE_MAX_JOBS,
  GATE_EVIDENCE_SCHEMA_VERSION,
  type GateEvidenceFacts,
} from '../src/execution/gate-evidence.js';
import {
  ExemplarStore, exemplarCaptureSchema, exemplarConfigSchema, freezeTrajectoryPayload,
  sanitizeDelegations, trajectoryBriefPayloadSchema,
} from '../src/execution/exemplar.js';
import type { BusinessAcceptance, LedgerAttempt, LedgerJobView } from '../src/execution/ledger.js';
import type { ProcessRequest } from '../src/execution/process-request.js';
import type { Ticket } from '../src/execution/ticket.js';
import { sanitizeTopologyEdge, type TopologyEdge } from '../src/execution/topology-telemetry.js';

const token = '{{SECRET_d1wbtok}}';
const BASE = 1_796_000_000_000;
const UUID = 'd1aaaaaa-1111-2222-3333-444455556666';
const SESSION_ID = `session-${UUID}`;
const WORKSPACE = '--Users-scott-d1-pr--';

/**
 * Credential canaries. Each is planted in a field this packet is allowed to carry, so a missing
 * scrubber fails loudly. They use the scrubber's REAL shapes (a `ghp_` provider prefix and an `sk-`
 * key) rather than random text: a canary the credential regexes cannot match would test the regex
 * instead of this module's redaction boundary.
 */
// Concatenated so the literal never looks like a live credential to a secret scanner, while the
// runtime value still matches the scrubber's own `ghp_` / `sk-` rules exactly.
const TOKEN_CANARY = `ghp_${'D1CanaryTokenDoNotLeak001'}`;
const SECRET_CANARY = `sk-${'D1CanaryKeyDoNotLeak0123456789'}`;
const CANARIES = [TOKEN_CANARY, SECRET_CANARY];

// -------------------------------------------------------------------------------------------------
// Fixtures
// -------------------------------------------------------------------------------------------------

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function attemptView(input: {
  attemptId: string;
  jobId: string;
  status?: string;
  sessionId?: string;
  resultSummary?: string;
  routingSlot?: string;
  errorCategory?: string;
  createdAt?: string;
}): LedgerAttempt {
  return {
    attemptId: input.attemptId,
    jobId: input.jobId,
    operation: 'submit',
    requestDigest: sha256(`${input.jobId}:${input.attemptId}`),
    targetId: 'role:delivery',
    provider: 'resident_role',
    targetSnapshot: { targetId: 'role:delivery', provider: 'resident_role', roleId: 'delivery' },
    input: {
      prompt: 'PRIVATE-D1-PROMPT-do-not-leak',
      ...(input.routingSlot ? { routingSlot: input.routingSlot } : {}),
    },
    backendRunRef: { provider: 'resident_role', remote: 'local', taskId: `task-${input.attemptId}`, sessionId: input.sessionId ?? `session-child-${input.attemptId}` },
    submissionStatus: 'accepted',
    executionStatus: (input.status ?? 'completed') as LedgerAttempt['executionStatus'],
    stale: false,
    createdAt: input.createdAt ?? new Date(BASE).toISOString(),
    updatedAt: new Date(BASE + 5_000).toISOString(),
    ...(input.resultSummary
      ? { result: { attemptId: input.attemptId, resultSummary: input.resultSummary, resultAvailable: true, artifactLinks: [], resultArtifacts: [], observedAt: new Date(BASE + 5_000).toISOString() } }
      : {}),
    ...(input.errorCategory ? { error: { category: input.errorCategory as never, message: 'redacted', retryable: false } } : {}),
  };
}

function jobView(input: {
  jobId: string;
  title?: string;
  status?: string;
  purpose?: string;
  roleId?: string;
  traceId?: string;
  originSessionId?: string;
  attempts?: LedgerAttempt[];
  acceptance?: BusinessAcceptance[];
  replacesJobRef?: { sourceId: string; jobId: string };
  updatedAt?: string;
  createdAt?: string;
}): LedgerJobView {
  const attempts = input.attempts ?? [attemptView({ attemptId: `${input.jobId}-att-1`, jobId: input.jobId, status: input.status })];
  const current = attempts.at(-1)!;
  return {
    sourceId: 'src-d1',
    jobId: input.jobId,
    ...(input.title ? { title: input.title } : {}),
    originSessionId: input.originSessionId ?? SESSION_ID,
    accessScopeRef: input.originSessionId ?? SESSION_ID,
    originKind: 'session',
    originRef: input.originSessionId ?? SESSION_ID,
    targetId: 'role:delivery',
    ...(input.roleId ? { roleId: input.roleId } : {}),
    ...(input.purpose ? { purpose: input.purpose } : {}),
    ...(input.replacesJobRef ? { replacesJobRef: input.replacesJobRef } : {}),
    ...(input.traceId ? { traceId: input.traceId } : {}),
    currentAttemptId: current.attemptId,
    executionStatus: (input.status ?? 'completed') as LedgerJobView['executionStatus'],
    inFlightAttemptIds: [],
    unresolvedAttemptIds: [],
    jobVersion: 2,
    createdAt: input.createdAt ?? new Date(BASE).toISOString(),
    updatedAt: input.updatedAt ?? new Date(BASE + 10_000).toISOString(),
    provenance: 'native',
    attempts,
    children: [],
    ...(current.result ? { result: current.result } : {}),
    resultHistory: [],
    acceptanceHistory: input.acceptance ?? [],
  };
}

function edgeView(input: { kind: TopologyEdge['kind']; fromJobId?: string; toJobId?: string; traceId: string }): TopologyEdge {
  return sanitizeTopologyEdge({
    edgeId: `${input.kind}:${input.fromJobId ?? ''}:${input.toJobId ?? ''}`,
    traceId: input.traceId,
    kind: input.kind,
    confidence: 'explicit',
    ...(input.fromJobId ? { fromJobId: input.fromJobId } : {}),
    ...(input.toJobId ? { toJobId: input.toJobId } : {}),
    recordedAt: new Date(BASE + 1_000).toISOString(),
  });
}

function ticketView(input: {
  jobId: string;
  items?: Ticket['items'];
  selfChecks?: Ticket['selfChecks'];
  proposals?: Ticket['proposals'];
  status?: Ticket['status'];
}): Ticket {
  return {
    schemaVersion: 1,
    roleId: 'delivery',
    caseId: `case-${input.jobId}`,
    status: input.status ?? 'in_review',
    round: 2,
    items: input.items ?? [],
    proposals: input.proposals ?? [],
    ...(input.selfChecks ? { selfChecks: input.selfChecks } : {}),
    history: [],
  };
}

function processRequestView(input: {
  requestId: string;
  jobId: string;
  kind?: ProcessRequest['kind'];
  status?: ProcessRequest['status'];
  escalation?: boolean;
  outcome?: 'approved' | 'rejected' | 'accepted' | 'cancelled' | 'abandoned';
  note?: string;
}): ProcessRequest {
  const at = new Date(BASE).toISOString();
  return {
    requestId: input.requestId,
    jobId: input.jobId,
    attemptId: `${input.jobId}-att-1`,
    sessionId: `session-child-${input.jobId}-att-1`,
    kind: input.kind ?? 'permission',
    ...(input.escalation === true ? { escalation: true } : {}),
    toolTitle: 'Bash',
    status: input.status ?? 'answered',
    createdAt: at,
    deadlineAt: new Date(BASE + 300_000).toISOString(),
    updatedAt: at,
    ...(input.outcome
      ? { answer: { clientRequestId: `req-${input.requestId}`, outcome: input.outcome, at, ...(input.note ? { note: input.note } : {}), decidedBy: { kind: 'person' as const } } }
      : {}),
  };
}

/** Scan every serialized form of a packet for the credential canaries. */
function assertNoCanaries(value: unknown, label: string): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const canary of CANARIES) {
    assert.equal(text.includes(canary), false, `${label}: credential canary leaked`);
  }
}

// -------------------------------------------------------------------------------------------------
// 1. Pure projection
// -------------------------------------------------------------------------------------------------

test('the pure packet classifies a CR bounce → pass chain, the ticket evidence and the signals', () => {
  const target = jobView({ jobId: 'job-work', title: `交付 ${TOKEN_CANARY} 改动`, status: 'completed', traceId: 'job-work' });
  const review1 = jobView({
    jobId: 'job-review-r1', title: 'R1 审查', status: 'completed', purpose: 'review the delivery', traceId: 'job-work',
    attempts: [attemptView({ attemptId: 'job-review-r1-att-1', jobId: 'job-review-r1', routingSlot: 'reviewer', resultSummary: `VERDICT: CHANGES_REQUESTED ${SECRET_CANARY}` })],
    createdAt: new Date(BASE + 20_000).toISOString(),
  });
  const review2 = jobView({
    jobId: 'job-review-r2', title: 'R2 复审', status: 'completed', purpose: 'review the delivery', traceId: 'job-work',
    attempts: [attemptView({ attemptId: 'job-review-r2-att-1', jobId: 'job-review-r2', routingSlot: 'reviewer', resultSummary: 'VERDICT: PASS 已收敛' })],
    createdAt: new Date(BASE + 30_000).toISOString(),
  });
  const rework = jobView({
    jobId: 'job-work-2', title: '按 CR 返工', status: 'completed', traceId: 'job-work',
    replacesJobRef: { sourceId: 'src-d1', jobId: 'job-work' },
    createdAt: new Date(BASE + 25_000).toISOString(),
  });
  const edges = [
    edgeView({ kind: 'review_of', fromJobId: 'job-work', toJobId: 'job-review-r1', traceId: 'job-work' }),
    edgeView({ kind: 'review_of', fromJobId: 'job-work', toJobId: 'job-review-r2', traceId: 'job-work' }),
  ];
  const facts: GateEvidenceFacts = {
    scope: { kind: 'job', rootJobId: 'job-work' },
    jobs: [target, review1, review2, rework],
    edges,
    tickets: {},
    processRequests: [],
    collectedAt: '2026-12-07T00:00:00.000Z',
  };
  const packet = buildGateEvidencePacket(facts);

  assert.equal(packet.schemaVersion, GATE_EVIDENCE_SCHEMA_VERSION);
  assert.equal(packet.collectedAt, '2026-12-07T00:00:00.000Z', 'a pinned collectedAt makes replay byte-stable');
  assert.deepEqual(packet.scope.traceIds, ['job-work']);
  assert.equal(packet.summary.totalJobs, 4);
  assert.equal(packet.summary.reviewCount, 2, 'two reviewer branches');
  assert.equal(packet.summary.reworkJobs, 1, 'replacesJobRef marks the rework branch');
  assert.equal(packet.summary.bounceCount, 1, 'exactly one CHANGES_REQUESTED round');

  const chain = packet.reviewChains[0]!;
  assert.equal(chain.targetJobId, 'job-work');
  assert.equal(chain.reviewJobs.length, 2);
  assert.deepEqual(chain.reviewJobs.map(round => round.verdict), ['changes_requested', 'pass']);
  assert.deepEqual(chain.reviewJobs.map(round => round.round), [1, 2]);
  assert.equal(chain.bounceCount, 1);
  assert.equal(chain.finalVerdict, 'pass', 'the last round decides');

  // The reviewed job is gated by its review rounds; the reviewers themselves are review branches.
  const targetView = packet.jobs.find(job => job.jobId === 'job-work')!;
  assert.deepEqual(targetView.reviewJobIds.sort(), ['job-review-r1', 'job-review-r2']);
  assert.equal(targetView.gate.reviewRounds, 2);
  assert.ok(targetView.gate.kinds.includes('review'));
  assert.equal(targetView.gate.status, 'passed');
  assert.equal(packet.jobs.find(job => job.jobId === 'job-review-r1')!.branchKind, 'review');
  assert.equal(packet.jobs.find(job => job.jobId === 'job-work-2')!.branchKind, 'rework');
  assert.equal(packet.jobs.find(job => job.jobId === 'job-work')!.branchKind, 'dispatch',
    'a job that WAS reviewed is not itself a review branch');

  // Signal order is the contract: a bounce outranks everything else.
  assert.equal(packet.distillSignals[0]!.category, 'cr_bounce');
  assert.equal(packet.distillSignals[0]!.jobId, 'job-work');
  assert.equal(packet.distillSignals[0]!.suggestedTarget, 'qa_rule');

  // Every free-text field is scrubbed BEFORE clipping, so no canary survives.
  assertNoCanaries(packet, 'packet');
  assert.ok(packet.jobs.find(job => job.jobId === 'job-work')!.title.includes('[REDACTED]'),
    'a provider-prefixed token in a title is replaced');
});

test('ticket must/self-check/proposal evidence and a refused escalation reach the packet', () => {
  const job = jobView({ jobId: 'job-ticket' });
  const tickets = {
    'job-ticket': ticketView({
      jobId: 'job-ticket',
      status: 'stopped',
      items: [
        { id: 'Q1-1', source: 'qa', raisedInRound: 1, severity: 'must', where: 'README', problem: `缺失回滚说明 ${TOKEN_CANARY}`, suggestion: '补 3 行回滚步骤', state: 'open', log: [] },
        { id: 'Q2-1', source: 'qa', raisedInRound: 2, severity: 'should', where: 'CHANGELOG', problem: '条目过粗', state: 'verified', log: [] },
      ],
      selfChecks: [
        { id: 'S1', kind: 'self', severity: 'must', rule: '跑过 L1 机检', recheckOnRevision: true, state: 'pending', log: [] },
        { id: 'S2', kind: 'self_and_qa', severity: 'should', rule: '截图留证', recheckOnRevision: true, state: 'pass', log: [{ round: 2, by: 'qa', action: 'disagree', note: '截图是旧的' }] },
        { id: 'S3', kind: 'self', severity: 'should', rule: '无关自检', recheckOnRevision: false, state: 'pass', log: [] },
      ],
      proposals: [
        { id: 'R1-1', kind: 'qa', text: `把回滚步骤加入模板 ${SECRET_CANARY}`, raisedInRound: 1, state: 'accepted' },
        { id: 'R1-2', kind: 'check', text: '追加一个检查', raisedInRound: 1, state: 'rejected' },
      ],
    }),
  };
  const packet = buildGateEvidencePacket({
    scope: { kind: 'session', rootSessionId: SESSION_ID },
    jobs: [job],
    edges: [],
    tickets,
    processRequests: [
      processRequestView({ requestId: 'req-1', jobId: 'job-ticket', escalation: true, outcome: 'rejected', note: `不允许改沙箱 ${SECRET_CANARY}` }),
      processRequestView({ requestId: 'req-2', jobId: 'job-ticket', kind: 'permission', outcome: 'approved' }),
    ],
    collectedAt: '2026-12-07T00:00:00.000Z',
  });

  // Issues: pending must first, and the settled `should` is still reported with its state.
  assert.equal(packet.ticketEvidence.issues.length, 2);
  assert.equal(packet.ticketEvidence.issues[0]!.id, 'Q1-1');
  assert.equal(packet.ticketEvidence.issues[0]!.severity, 'must');
  assert.equal(packet.ticketEvidence.issues[0]!.state, 'open');
  assert.equal(packet.summary.openTicketIssues, 1);

  // Self-checks: only the non-converging ones (pending, or QA disagreed). A clean pass is not evidence.
  assert.deepEqual(packet.ticketEvidence.selfChecks.map(check => check.id), ['S1', 'S2']);
  assert.equal(packet.ticketEvidence.selfChecks.find(check => check.id === 'S2')!.qaVerdict, 'disagree');

  assert.deepEqual(packet.ticketEvidence.proposals.map(proposal => proposal.decision), ['accepted', 'rejected']);
  assert.equal(packet.summary.acceptedProposals, 1);
  assert.equal(packet.ticketEvidence.proposals[0]!.sourceRef, 'ticket:job-ticket#R1-1');

  // A ticket on the job is itself a gate kind.
  const jobRow = packet.jobs[0]!;
  assert.ok(jobRow.gate.kinds.includes('ticket'));
  assert.equal(jobRow.gate.status, 'pending', 'an open must issue keeps the gate pending');

  // A refused escalation outranks a ticket `must`? No: ticket_must comes first, then the refusal.
  const categories = packet.distillSignals.map(signal => signal.category);
  assert.deepEqual(categories.slice(0, 3), ['ticket_must', 'escalation_rejected', 'accepted_proposal']);
  const escalationSignal = packet.distillSignals.find(signal => signal.category === 'escalation_rejected')!;
  assert.equal(escalationSignal.evidenceRef, 'process:req-1');
  assert.equal(packet.summary.escalationCount, 2);
  assert.equal(packet.summary.rejectedEscalations, 1);

  assertNoCanaries(packet, 'ticket packet');
});

test('the pure packet separates abandoned failures from reworked ones and flags ungated completions', () => {
  const completed = jobView({ jobId: 'job-shipped', title: '直接交付', status: 'completed' });
  const abandoned = jobView({ jobId: 'job-orphan', title: '无人接手的失败', status: 'failed' });
  const reworkedFailure = jobView({ jobId: 'job-failed-then-redone', title: '失败后已返工', status: 'failed' });
  const redo = jobView({
    jobId: 'job-redo', title: '返工任务', status: 'completed',
    replacesJobRef: { sourceId: 'src-d1', jobId: 'job-failed-then-redone' },
  });
  const packet = buildGateEvidencePacket({
    scope: { kind: 'session', rootSessionId: SESSION_ID },
    jobs: [completed, abandoned, reworkedFailure, redo],
    edges: [],
    tickets: {},
    processRequests: [],
    collectedAt: '2026-12-07T00:00:00.000Z',
  });

  assert.equal(packet.summary.orphanJobs, 2);
  assert.deepEqual(packet.orphans.map(orphan => orphan.jobId).sort(), ['job-failed-then-redone', 'job-orphan']);
  // The reworked failure was followed up, so only the abandoned one becomes a distillation signal.
  assert.deepEqual(packet.distillSignals.filter(signal => signal.category === 'orphan_failure').map(signal => signal.jobId), ['job-orphan']);
  // Two completed jobs with no gate at all are the "missing gate" gap.
  assert.equal(packet.summary.ungatedJobs, 4);
  assert.deepEqual(packet.distillSignals.filter(signal => signal.category === 'ungated_work').map(signal => signal.jobId).sort(),
    ['job-redo', 'job-shipped']);
  assert.equal(packet.summary.gatedJobs, 0);
});

test('the trajectory join reconciles the reader delegations against the ledger 1:1', () => {
  const jobA = jobView({ jobId: 'job-a' });
  const jobB = jobView({ jobId: 'job-b' });
  const packet = buildGateEvidencePacket({
    scope: { kind: 'session', rootSessionId: SESSION_ID },
    jobs: [jobA, jobB],
    edges: [],
    tickets: {},
    processRequests: [],
    trajectoryDelegations: [
      { tool: 'a2a_task_dispatch', jobId: 'job-a', turn: 1, eventIndex: 4 },
      { tool: 'a2a_task_dispatch', jobId: 'job-a', turn: 2, eventIndex: 9 },
      { tool: 'a2a_task_dispatch', jobId: 'job-not-in-ledger', turn: 3, eventIndex: 12 },
      { tool: 'a2a_task_dispatch', turn: 4, eventIndex: 15 },
    ],
    collectedAt: '2026-12-07T00:00:00.000Z',
  });
  const join = packet.trajectoryJoin!;
  assert.equal(join.trajectoryDelegationCount, 4);
  assert.equal(join.matchedLedgerJobs, 1, 'one DISTINCT ledger job matched, not two records');
  assert.deepEqual(join.unmatchedDelegationJobIds, ['job-not-in-ledger']);
  assert.deepEqual(join.missingFromTrajectoryJobIds, ['job-b']);
  // Without delegations the join is absent, not empty.
  const withoutJoin = buildGateEvidencePacket({
    scope: { kind: 'session', rootSessionId: SESSION_ID }, jobs: [jobA], edges: [], tickets: {}, processRequests: [],
    collectedAt: '2026-12-07T00:00:00.000Z',
  });
  assert.equal('trajectoryJoin' in withoutJoin, false);
});

test('list caps hold and the Markdown rendering stays under its hard ceiling', () => {
  const jobs = Array.from({ length: 45 }, (_, index) => jobView({
    jobId: `job-${String(index).padStart(3, '0')}`,
    title: `任务 ${index} ${SECRET_CANARY}`,
    updatedAt: new Date(BASE + index * 1_000).toISOString(),
  }));
  const packet = buildGateEvidencePacket({
    scope: { kind: 'session', rootSessionId: SESSION_ID },
    jobs,
    edges: [],
    tickets: {},
    processRequests: Array.from({ length: 30 }, (_, index) => processRequestView({
      requestId: `req-${index}`, jobId: 'job-044', outcome: 'rejected', note: `拒绝 ${index}`,
    })),
    collectedAt: '2026-12-07T00:00:00.000Z',
  });
  assert.equal(packet.summary.totalJobs, 45, 'the summary counts every scoped job');
  assert.equal(packet.jobs.length, GATE_EVIDENCE_MAX_JOBS, 'the list is capped');
  assert.equal(packet.truncatedJobs, 5, 'the truncation is stated, never silent');
  assert.equal(packet.jobs[0]!.jobId, 'job-044', 'the newest jobs survive');
  assert.ok(packet.distillSignals.length <= GATE_EVIDENCE_MAX_DISTILL_SIGNALS);

  const markdown = formatGateEvidenceMarkdown(packet);
  assert.ok(Buffer.byteLength(markdown, 'utf8') <= GATE_EVIDENCE_MARKDOWN_MAX_BYTES,
    'the Markdown rendering never exceeds its documented ceiling');
  assert.ok(markdown.includes('# 门禁证据包'));
  assertNoCanaries(markdown, 'markdown');

  // CR-S1: rows the CALLER's own scan cap dropped are part of the truncation, so
  // `jobs.length + truncatedJobs` stays the true scope instead of the already-truncated scan.
  const scanTruncated = buildGateEvidencePacket({
    scope: { kind: 'session', rootSessionId: SESSION_ID },
    jobs,
    edges: [],
    tickets: {},
    processRequests: [],
    scanTruncatedJobs: 30,
    collectedAt: '2026-12-07T00:00:00.000Z',
  });
  assert.equal(scanTruncated.truncatedJobs, 35, '5 past the list cap + 30 dropped by the scan cap');
  assert.equal(scanTruncated.jobs.length + scanTruncated.truncatedJobs, 75);
  assert.match(formatGateEvidenceMarkdown(scanTruncated), /还有 35 个任务未列出/);
});

test('the frozen payload schema bounds every ledger row and strips unknown keys', () => {
  /** The smallest document the schema accepts; every case below perturbs ONE ledger. */
  const basePayload = (): Record<string, unknown> => ({
    schemaVersion: '1.0.0',
    view: 'brief',
    redacted: true,
    redactionCount: 0,
    session: { id: SESSION_ID, provider: 'dsh' },
    stats: {
      totalTurns: 1, includedTurns: 1, totalEvents: 3, droppedNoiseEvents: 0,
      filesChanged: 0, commands: 0, errors: 0, models: [],
    },
    goal: '把门禁证据整理出来',
    turns: [], deliverables: [], pitfalls: [],
    truncated: false, charBudget: 24_000, charCount: 12, markdown: '# 会话轨迹',
  });
  assert.equal(trajectoryBriefPayloadSchema.safeParse(basePayload()).success, true, 'the baseline is valid');

  // CR-M1: 5 MiB is what the old `z.record(z.string(), z.unknown())` happily froze verbatim.
  // CR-R2 M1/M2: the same ceiling now applies to `session` (a bounded whitelist) and `commits`
  // (aligned with the reader's `GitCommit`), the last two fields that could still carry a loose row.
  const fiveMiB = 'A'.repeat(5 * 1024 * 1024);
  const oversized: Array<[string, Record<string, unknown>]> = [
    ['steps.items[0].title', { ...basePayload(), steps: { source: 'todo/write', items: [{ title: fiveMiB, status: 'done' }] } }],
    ['messages[0].summary', { ...basePayload(), messages: [{ tool: 'conversation_send', summary: fiveMiB }] }],
    ['todos.items[0].title', {
      ...basePayload(),
      todos: { total: 1, counts: { done: 1 }, events: { snapshots: 1 }, items: [{ title: fiveMiB, status: 'done' }] },
    }],
    ['delegations[0].title', { ...basePayload(), delegations: [{ tool: 'a2a_task_dispatch', title: fiveMiB }] }],
    ['commits[0].message', { ...basePayload(), commits: [{ message: fiveMiB }] }],
    ['session.title', { ...basePayload(), session: { id: SESSION_ID, title: fiveMiB } }],
  ];
  for (const [label, payload] of oversized) {
    assert.equal(trajectoryBriefPayloadSchema.safeParse(payload).success, false,
      `${label} must be refused instead of frozen as an unbounded string`);
  }

  // An unknown key is STRIPPED, never copied: this is the `{ stdout: "<5 MiB>" }` hole.
  const parsed = trajectoryBriefPayloadSchema.parse({
    ...basePayload(),
    session: { id: SESSION_ID, provider: 'dsh', stdout: 'secret-dump' },
    delegations: [{
      tool: 'a2a_task_dispatch', turn: 1, eventIndex: 4, title: '审查样板', purpose: 'review',
      stdout: 'secret-dump', stderr: 'secret-dump', raw: { argv: ['secret-dump'] },
    }],
    messages: [{ tool: 'conversation_send', direction: 'sent', summary: '已发', toSessionId: 'session-downstream' }],
    steps: { source: 'todo/write', items: [{ title: '整理门禁证据', status: 'done', stdout: 'secret-dump' }] },
    commits: [{ message: 'fix(distill): strip unknown keys', sha: 'abc1234', stdout: 'secret-dump', raw: { argv: ['secret-dump'] } }],
  });
  assert.equal('stdout' in parsed.delegations![0]!, false, 'an undisinfected key is dropped from a delegation');
  assert.equal('raw' in parsed.delegations![0]!, false);
  assert.equal('stdout' in parsed.session, false, 'an undisinfected key is dropped from the session whitelist');
  assert.equal('stdout' in parsed.commits![0]!, false, 'an undisinfected key is dropped from a commit');
  assert.equal('raw' in parsed.commits![0]!, false);
  assert.equal(JSON.stringify(parsed).includes('secret-dump'), false, 'nothing from the unknown keys is frozen');
  // …while every LEGAL field the reader really emits survives the boundary.
  assert.deepEqual(parsed.delegations![0], {
    tool: 'a2a_task_dispatch', title: '审查样板', purpose: 'review', turn: 1, eventIndex: 4,
  });
  assert.deepEqual(parsed.commits![0], { message: 'fix(distill): strip unknown keys', sha: 'abc1234' });
  assert.equal(parsed.session.id, SESSION_ID);
  assert.equal(parsed.session.provider, 'dsh');
  assert.equal(parsed.messages![0]!.direction, 'sent');
  assert.equal(parsed.steps!.items[0]!.title, '整理门禁证据');
});

test('a payload over the 4 MiB reader ceiling degrades to trajectory_too_large', () => {
  // `session` is a bounded whitelist now, so the byte budget is blown through a field the schema
  // deliberately keeps opaque: `turns` (reader-owned `unknown[]`). `stats.models` and a legal 4 MiB
  // `markdown` can do the same. The freeze step is the LAST line of defence and must refuse, not write.
  const payload = trajectoryBriefPayloadSchema.parse({
    schemaVersion: '1.0.0', view: 'brief', redacted: true, redactionCount: 0,
    session: { id: SESSION_ID },
    stats: { totalTurns: 0, includedTurns: 0, totalEvents: 0, droppedNoiseEvents: 0, filesChanged: 0, commands: 0, errors: 0, models: [] },
    goal: null, turns: [{ index: 1, assistant: 'A'.repeat(5 * 1024 * 1024) }], deliverables: [], pitfalls: [],
    truncated: false, charBudget: 24_000, charCount: 12, markdown: '# 会话轨迹',
  });
  const frozen = freezeTrajectoryPayload(payload);
  assert.equal(frozen.status, 'refused');
  if (frozen.status === 'refused') assert.equal(frozen.reason, 'trajectory_too_large');

  // A normal payload still freezes, so the ceiling is not accidentally refusing everything.
  const small = trajectoryBriefPayloadSchema.parse({
    schemaVersion: '1.0.0', view: 'brief', redacted: true, redactionCount: 0,
    session: { id: SESSION_ID }, stats: { totalTurns: 0, includedTurns: 0, totalEvents: 0, droppedNoiseEvents: 0, filesChanged: 0, commands: 0, errors: 0, models: [] },
    goal: null, turns: [], deliverables: [], pitfalls: [],
    truncated: false, charBudget: 24_000, charCount: 12, markdown: '# 会话轨迹',
  });
  const ok = freezeTrajectoryPayload(small);
  assert.equal(ok.status, 'frozen');
  if (ok.status === 'frozen') {
    assert.equal(ok.jsonBytes.byteLength <= 4 * 1024 * 1024, true);
    assert.equal(ok.markdownBytes.toString('utf8'), '# 会话轨迹');
  }
});

test('a credential in a delegation jobId never reaches the trajectory join', () => {
  const packet = buildGateEvidencePacket({
    scope: { kind: 'session', rootSessionId: SESSION_ID },
    jobs: [jobView({ jobId: 'job-a' })],
    edges: [],
    tickets: {},
    processRequests: [],
    trajectoryDelegations: [
      // The reader copies `jobId` out of a tool result verbatim: no validation, no redaction.
      { tool: 'a2a_task_dispatch', jobId: TOKEN_CANARY, turn: 1, eventIndex: 1 },
      { tool: 'a2a_task_dispatch', jobId: `job-${SECRET_CANARY}`, turn: 2, eventIndex: 2 },
      { tool: 'a2a_task_dispatch', jobId: 'job-a', turn: 3, eventIndex: 3 },
      { tool: 'a2a_task_dispatch', jobId: 'job-a', turn: 4, eventIndex: 4 },
    ],
    collectedAt: '2026-12-07T00:00:00.000Z',
  });
  const join = packet.trajectoryJoin!;
  assert.equal(join.trajectoryDelegationCount, 4);
  assert.equal(join.matchedLedgerJobs, 1, 'the real id still matches after scrubbing');
  assert.equal(join.unmatchedDelegationJobIds.length, 2, 'two DISTINCT scrubbed ids, deduplicated');
  for (const id of join.unmatchedDelegationJobIds) {
    assert.ok(id.includes('[REDACTED]'), `an unmatched id is scrubbed, got ${id}`);
  }
  assertNoCanaries(packet, 'trajectory join packet');
  assertNoCanaries(formatGateEvidenceMarkdown(packet), 'trajectory join markdown');
});

test('sanitizeDelegations scrubs every string field of a reader record', () => {
  const [record] = sanitizeDelegations([{
    tool: 'a2a_task_dispatch',
    method: 'a2a_task_dispatch',
    title: `审查 ${TOKEN_CANARY}`,
    purpose: `purpose ${SECRET_CANARY}`,
    roleId: `role-${TOKEN_CANARY}`,
    targetId: `role:${SECRET_CANARY}`,
    jobId: TOKEN_CANARY,
    ok: true,
    turn: 2,
    eventIndex: 7,
    callId: 'call-1',
    timestamp: new Date(BASE).toISOString(),
    stdout: 'secret-dump',
  }]);
  assert.ok(record, 'the record survives');
  assertNoCanaries(record, 'sanitized delegation');
  assert.equal('stdout' in record!, false, 'an unknown key is never copied');
  assert.ok(record!.title!.includes('[REDACTED]'), 'the free-text title is scrubbed');
  assert.ok(record!.jobId!.includes('[REDACTED]'), 'the structured jobId is scrubbed too');
  assert.equal(record!.turn, 2);
  assert.equal(record!.eventIndex, 7);
  // A scrubber fault FAILS CLOSED: the field is dropped rather than emitted raw, and a record whose
  // only required field (`tool`) cannot be cleaned is dropped entirely.
  assert.deepEqual(sanitizeDelegations([null, 'nope', { tool: '' }, { title: 'no tool' }]), []);
});

test('review verdicts are read deterministically, including the untagged vocabulary', () => {
  assert.equal(extractReviewVerdict('VERDICT: PASS'), 'pass');
  assert.equal(extractReviewVerdict('verdict: changes_requested'), 'changes_requested');
  assert.equal(extractReviewVerdict('R1 结论：CHANGES_REQUESTED（2 项 must）'), 'changes_requested');
  assert.equal(extractReviewVerdict('请 revise 后再交'), 'changes_requested');
  assert.equal(extractReviewVerdict('全部通过，pass'), 'pass');
  assert.equal(extractReviewVerdict('R1 VERDICT: CHANGES_REQUESTED / R2 VERDICT: PASS'), 'pass',
    'the LAST explicit marker wins, so a converged chain is not misread as a bounce');
  assert.equal(extractReviewVerdict(undefined), 'unknown');
  assert.equal(extractReviewVerdict('没有结论词'), 'unknown');
});

// -------------------------------------------------------------------------------------------------
// 2. The frozen pack (in-process reader + dual-source freeze)
// -------------------------------------------------------------------------------------------------

/** One DSH journal line: the real `{ type, seq, time, data }` shape. */
function line(type: string, data: Record<string, unknown>, time: number, seq: number): string {
  return `${JSON.stringify({ type, seq, time, data })}\n`;
}

/**
 * A three-turn DSH journal that DISPATCHES one job (so the reader's own delegation ledger is non-empty)
 * and leaves a marker the trajectory rendering must carry.
 */
function journalText(sessionId: string, jobId: string): string {
  const acpTool = (input: { sequence: number; name: string; status: string; rawInput?: Record<string, unknown>; toolCallId: string }) => ({
    turn: 1, step: 1, requestId: 'd1-request', sequence: input.sequence,
    tool: { toolCallId: input.toolCallId, title: input.name, status: input.status, kind: 'execute', name: input.name, ...(input.rawInput ? { rawInput: input.rawInput } : {}) },
  });
  return [
    `${JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: BASE, cwd: '/Users/scott/d1-project', agentPreset: 'standard' })}\n`,
    line('session/title', { title: 'PR-D1 双源证据夹具' }, BASE + 1, 1),
    line('user/message', { content: [{ type: 'text', text: '把这次改动的门禁证据整理出来' }], source: { kind: 'user' } }, BASE + 10, 2),
    line('turn/start', { turn: 1 }, BASE + 11, 3),
    line('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [
        { type: 'text', text: '先派发一个审查任务。' },
        { type: 'text', text: '', acpTool: acpTool({ sequence: 1, name: 'a2a_task_dispatch', status: 'in_progress',
          rawInput: { title: '审查样板', roleId: 'pr-reviewer', targetId: 'role:pr-reviewer', purpose: 'review' }, toolCallId: 'call-d1' }) },
      ] },
    }, BASE + 20, 4),
    line('tool/result', {
      turn: 1, step: 1,
      message: { role: 'tool', toolCallId: 'call-d1', content: [
        { type: 'tool-result', toolCallId: 'call-d1', content: [{ type: 'text', text: JSON.stringify({ jobId }) }] },
      ] },
    }, BASE + 21, 5),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, BASE + 30_000, 6),
  ].join('');
}

async function writeDshSession(
  root: string,
  sessionId: string,
  jobId: string,
  journal?: string,
): Promise<{ dshHome: string; sessionsDirectory: string; file: string }> {
  const dshHome = join(root, 'dsh-home');
  const sessionsDirectory = join(dshHome, 'sessions');
  const sessionDirectory = join(sessionsDirectory, WORKSPACE, `session-${sessionId.replace(/^session-/, '')}`);
  await mkdir(sessionDirectory, { recursive: true });
  const file = join(sessionDirectory, 'session.v4.jsonl');
  await writeFile(file, journal ?? journalText(sessionId, jobId));
  return { dshHome, sessionsDirectory, file };
}

/** Recursively relax frozen modes before deleting (0o444 files block unlink on some paths). */
async function cleanupDir(dir: string): Promise<void> {
  const walk = async (current: string) => {
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) { await chmod(full, 0o700).catch(() => {}); await walk(full); }
      else if (entry.isFile()) await chmod(full, 0o600).catch(() => {});
    }
  };
  await walk(dir);
  await rm(dir, { recursive: true, force: true });
}

test('in-process capture freezes the redacted trajectory AND the gate evidence as 0o444 files', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-d1-exemplar-'));
  t.after(() => cleanupDir(root));
  const { dshHome } = await writeDshSession(root, UUID, 'job-delegated');
  // The reader resolves its own search roots from the environment; pin them to this fixture so the
  // test never reads (or is slowed by) the developer's real session stores.
  const previous = { home: process.env.DSH_HOME, dir: process.env.DSH_SESSIONS_DIR, readerHome: process.env.SESSION_READER_HOME };
  process.env.DSH_HOME = dshHome;
  delete process.env.DSH_SESSIONS_DIR;
  process.env.SESSION_READER_HOME = root;
  t.after(() => {
    if (previous.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous.home;
    if (previous.dir === undefined) delete process.env.DSH_SESSIONS_DIR; else process.env.DSH_SESSIONS_DIR = previous.dir;
    if (previous.readerHome === undefined) delete process.env.SESSION_READER_HOME; else process.env.SESSION_READER_HOME = previous.readerHome;
  });

  const store = new ExemplarStore({
    stateDirectory: join(root, 'state'),
    // No `readerExecutable`: the in-process reader is the opt-in path under test.
    config: { dshHome, inProcessTrajectory: true },
    now: () => new Date('2026-12-07T01:00:00.000Z'),
  });

  let collectorCalls = 0;
  let seenDelegations = 0;
  const captured = await store.capture({
    source: { kind: 'dsh_session', sessionId: SESSION_ID },
    annotation: { whyWorthDistilling: '需要同时看轨迹与门禁证据', humanRedlines: ['只读优先'] },
  }, () => { throw new Error('unused'); }, context => {
    collectorCalls += 1;
    seenDelegations = context.trajectoryDelegations?.length ?? 0;
    return buildGateEvidencePacket({
      scope: { kind: 'session', rootSessionId: context.sessionId! },
      jobs: [jobView({ jobId: 'job-delegated', title: '被派发的审查任务' })],
      edges: [],
      tickets: {},
      processRequests: [],
      ...(context.trajectoryDelegations ? { trajectoryDelegations: context.trajectoryDelegations } : {}),
      collectedAt: '2026-12-07T01:00:00.000Z',
    });
  });

  // 1. The trajectory came from the in-process reader, redacted, in the requested view.
  assert.equal(captured.trajectoryBrief?.status, 'captured');
  assert.equal(captured.trajectoryBrief?.redacted, true);
  assert.equal(captured.trajectoryBrief?.view, 'brief');
  assert.ok((captured.trajectoryBrief?.totalTurns ?? 0) >= 1);
  assert.equal(collectorCalls, 1);
  assert.equal(seenDelegations, 1, 'the reader delegation ledger reaches the collector for the 1:1 join');

  // 2. Both sources are frozen read-only, and the summary points at them.
  const packDir = captured.exemplarDir;
  assert.equal(captured.gateEvidence?.status, 'captured');
  assert.equal(captured.gateEvidence?.scopeKind, 'session');
  assert.equal(captured.gateEvidence?.jsonFile, 'gate-evidence.json');
  assert.equal(captured.gateEvidence?.markdownFile, 'artifacts/gate-evidence.md');
  const gateJsonPath = join(packDir, 'gate-evidence.json');
  const gateMarkdownPath = join(packDir, 'artifacts', 'gate-evidence.md');
  const trajectoryPath = join(packDir, 'artifacts', 'trajectory-brief.md');
  for (const file of [gateJsonPath, gateMarkdownPath, trajectoryPath]) {
    assert.equal((await stat(file)).mode & 0o777, 0o444, `${file} must be frozen read-only`);
  }
  const gateBytes = await readFile(gateJsonPath);
  assert.equal(captured.gateEvidence?.sha256, sha256(gateBytes.toString('utf8')));
  const gatePacket = JSON.parse(gateBytes.toString('utf8')) as {
    trajectoryJoin?: { trajectoryDelegationCount: number; matchedLedgerJobs: number };
  };
  assert.equal(gatePacket.trajectoryJoin?.trajectoryDelegationCount, 1);
  assert.equal(gatePacket.trajectoryJoin?.matchedLedgerJobs, 1);

  // 3. `exemplar.json` carries ONLY the compact summary — never the full packet or the Markdown body.
  const manifestText = await readFile(join(packDir, 'exemplar.json'), 'utf8');
  assert.equal(manifestText.includes('distillSignals'), false, 'the full packet stays out of exemplar.json');
  assert.ok(manifestText.length < 8 * 1024, 'the manifest stays small');
  const manifest = JSON.parse(manifestText) as { gateEvidence?: { status?: string } };
  assert.equal(manifest.gateEvidence?.status, 'captured');

  // 4. `exemplar_get` replays the same compact summary, and `exemplar_list` stays trajectory-free.
  const got = await store.get({ exemplarId: captured.exemplarId });
  assert.deepEqual(got.gateEvidence, captured.gateEvidence);
  assert.equal(JSON.stringify(got).includes('distillSignals'), false);
  const listed = await store.list({ sourceKind: 'dsh_session' });
  assert.equal('gateEvidence' in listed.exemplars[0]!, false, 'exemplar_list never grows a big object');

  // 5. Replaying the same capture is idempotent; different content on the same id is a conflict.
  const replay = await store.capture({
    source: { kind: 'dsh_session', sessionId: SESSION_ID },
    annotation: { whyWorthDistilling: '需要同时看轨迹与门禁证据', humanRedlines: ['只读优先'] },
  }, () => { throw new Error('unused'); });
  assert.equal(replay.idempotentReplay, true);
  assert.deepEqual(replay.gateEvidence, captured.gateEvidence);
  await assert.rejects(
    store.capture({
      exemplarId: captured.exemplarId,
      source: { kind: 'dsh_session', sessionId: SESSION_ID },
      annotation: { whyWorthDistilling: '不同的理由' },
    }, () => { throw new Error('unused'); }),
    /already exists with different content/,
  );
});

/**
 * A journal that makes the reader emit ALL THREE of its own high-signal ledgers: a `todo/write`
 * snapshot (`steps` + `todos`) and an outbound cross-session message (`messages`).
 */
function ledgerJournalText(sessionId: string): string {
  const acpTool = (input: { sequence: number; name: string; rawInput: Record<string, unknown>; toolCallId: string }) => ({
    turn: 1, step: 1, requestId: 'd1-ledger-request', sequence: input.sequence,
    tool: { toolCallId: input.toolCallId, title: input.name, status: 'completed', kind: 'execute', name: input.name, rawInput: input.rawInput },
  });
  return [
    `${JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: BASE, cwd: '/Users/scott/d1-project', agentPreset: 'standard' })}\n`,
    line('session/title', { title: 'PR-D1 读器台账夹具' }, BASE + 1, 1),
    line('user/message', { content: [{ type: 'text', text: '把读器的台账一起冻结' }], source: { kind: 'user' } }, BASE + 10, 2),
    line('turn/start', { turn: 1 }, BASE + 11, 3),
    line('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [
        { type: 'text', text: '记待办，再把证据发给下游。' },
        { type: 'text', text: '', acpTool: acpTool({
          sequence: 1, name: 'update_steps', toolCallId: 'call-steps',
          rawInput: { steps: [{ title: '整理门禁证据', status: 'done' }, { title: '冻结轨迹', status: 'pending' }] },
        }) },
        { type: 'text', text: '', acpTool: acpTool({
          sequence: 2, name: 'conversation_send', toolCallId: 'call-msg',
          rawInput: { toSessionId: 'session-downstream', summary: '门禁证据已冻结', expectsReply: true },
        }) },
      ] },
    }, BASE + 20, 4),
    line('tool/result', {
      turn: 1, step: 1,
      message: { role: 'tool', toolCallId: 'call-msg', content: [
        { type: 'tool-result', toolCallId: 'call-msg', content: [{ type: 'text', text: JSON.stringify({ messageId: 'msg-d1' }) }] },
      ] },
    }, BASE + 21, 5),
    line('todo/write', { todos: [{ content: '整理门禁证据', status: 'completed' }, { content: '冻结轨迹', status: 'in_progress' }] }, BASE + 25, 6),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, BASE + 30_000, 7),
  ].join('');
}

test('the reader steps/todos/messages ledgers survive the freeze instead of being stripped', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-d1-ledgers-'));
  t.after(() => cleanupDir(root));
  const dshHome = join(root, 'dsh-home');
  const sessionDirectory = join(dshHome, 'sessions', WORKSPACE, `session-${UUID}`);
  await mkdir(sessionDirectory, { recursive: true });
  await writeFile(join(sessionDirectory, 'session.v4.jsonl'), ledgerJournalText(SESSION_ID));
  const previous = { home: process.env.DSH_HOME, dir: process.env.DSH_SESSIONS_DIR, readerHome: process.env.SESSION_READER_HOME };
  process.env.DSH_HOME = dshHome;
  delete process.env.DSH_SESSIONS_DIR;
  process.env.SESSION_READER_HOME = root;
  t.after(() => {
    if (previous.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous.home;
    if (previous.dir === undefined) delete process.env.DSH_SESSIONS_DIR; else process.env.DSH_SESSIONS_DIR = previous.dir;
    if (previous.readerHome === undefined) delete process.env.SESSION_READER_HOME; else process.env.SESSION_READER_HOME = previous.readerHome;
  });

  const store = new ExemplarStore({
    stateDirectory: join(root, 'state'),
    config: { dshHome, inProcessTrajectory: true },
    now: () => new Date('2026-12-07T01:00:00.000Z'),
  });
  const captured = await store.capture({
    source: { kind: 'dsh_session', sessionId: SESSION_ID },
    annotation: { whyWorthDistilling: '核对读器台账是否被冻结' },
  }, () => { throw new Error('unused'); });
  assert.equal(captured.trajectoryBrief?.status, 'captured', 'the in-process trajectory freezes');

  // The load-bearing assertion: `steps` / `todos` / `messages` are IN the frozen bytes. A plain
  // `z.object` payload schema strips undeclared keys silently, so "the file froze" is not enough —
  // the rows themselves must still be there, and the exported schema must accept what we froze.
  const frozen = JSON.parse(await readFile(join(captured.exemplarDir, 'trajectory-brief.json'), 'utf8')) as {
    steps?: { source?: string; items?: unknown[] };
    todos?: { total?: number; items?: unknown[] };
    messages?: unknown;
  };
  assert.deepEqual({
    stepsSource: frozen.steps?.source,
    stepItems: frozen.steps?.items?.length,
    todoTotal: frozen.todos?.total,
    todoItems: frozen.todos?.items?.length,
    messages: Array.isArray(frozen.messages) ? frozen.messages.length : 'stripped',
    schemaAcceptsFrozenBytes: trajectoryBriefPayloadSchema.safeParse(frozen).success,
  }, {
    stepsSource: 'todo/write',
    stepItems: 2,
    todoTotal: 2,
    todoItems: 2,
    messages: 1,
    schemaAcceptsFrozenBytes: true,
  }, 'steps/todos/messages must survive into trajectory-brief.json instead of being stripped by Zod');
});

/**
 * A journal whose ONLY delegation carries credentials in all three places a reader record can hold
 * text: the rendered `title`, the `purpose` and — the hole this round closes — the structured `jobId`,
 * which the reader copies out of the tool result WITHOUT redacting.
 */
function credentialJournalText(sessionId: string): string {
  const acpTool = (input: { sequence: number; name: string; status: string; rawInput: Record<string, unknown>; toolCallId: string }) => ({
    turn: 1, step: 1, requestId: 'd1-canary-request', sequence: input.sequence,
    tool: { toolCallId: input.toolCallId, title: input.name, status: input.status, kind: 'execute', name: input.name, rawInput: input.rawInput },
  });
  return [
    `${JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: BASE, cwd: '/Users/scott/d1-project', agentPreset: 'standard' })}\n`,
    line('session/title', { title: 'PR-D1 凭据金丝雀夹具' }, BASE + 1, 1),
    line('user/message', { content: [{ type: 'text', text: '派发一个审查任务' }], source: { kind: 'user' } }, BASE + 10, 2),
    line('turn/start', { turn: 1 }, BASE + 11, 3),
    line('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [
        { type: 'text', text: '先派发一个审查任务。' },
        { type: 'text', text: '', acpTool: acpTool({
          sequence: 1, name: 'a2a_task_dispatch', status: 'in_progress', toolCallId: 'call-canary',
          rawInput: {
            title: `审查 ${TOKEN_CANARY}`, purpose: `复核 ${SECRET_CANARY}`,
            roleId: 'pr-reviewer', targetId: 'role:pr-reviewer',
          },
        }) },
      ] },
    }, BASE + 20, 4),
    line('tool/result', {
      turn: 1, step: 1,
      message: { role: 'tool', toolCallId: 'call-canary', content: [
        { type: 'tool-result', toolCallId: 'call-canary', content: [
          { type: 'text', text: JSON.stringify({ jobId: TOKEN_CANARY }) },
        ] },
      ] },
    }, BASE + 21, 5),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, BASE + 30_000, 6),
  ].join('');
}

/**
 * A journal whose declared model name alone is 5 MiB.
 *
 * `stats.models` is the one reader field this module neither clips nor scrubs (it is a provider
 * identity, not prose), so it is exactly the path by which an otherwise-validated payload can still
 * overflow the byte ceiling. It is also cheap to produce, unlike a 5 MiB title that the scrubber has to
 * walk.
 */
function oversizedModelJournalText(sessionId: string): string {
  return [
    `${JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: BASE, cwd: '/Users/scott/d1-project', agentPreset: 'standard' })}\n`,
    line('model/selection', { model: 'A'.repeat(5 * 1024 * 1024) }, BASE + 1, 1),
    line('user/message', { content: [{ type: 'text', text: '整理门禁证据' }], source: { kind: 'user' } }, BASE + 10, 2),
    line('turn/start', { turn: 1 }, BASE + 11, 3),
    line('assistant/message', {
      turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '好的。' }] },
    }, BASE + 20, 4),
    line('turn/end', { turn: 1, reason: { kind: 'completed' } }, BASE + 30_000, 5),
  ].join('');
}

test('an in-process trajectory over the byte ceiling degrades to trajectory_too_large and writes nothing', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-d1-oversized-'));
  t.after(() => cleanupDir(root));
  const { dshHome } = await writeDshSession(root, SESSION_ID, 'job-delegated', oversizedModelJournalText(SESSION_ID));
  const previous = { home: process.env.DSH_HOME, dir: process.env.DSH_SESSIONS_DIR, readerHome: process.env.SESSION_READER_HOME };
  process.env.DSH_HOME = dshHome;
  delete process.env.DSH_SESSIONS_DIR;
  process.env.SESSION_READER_HOME = root;
  t.after(() => {
    if (previous.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous.home;
    if (previous.dir === undefined) delete process.env.DSH_SESSIONS_DIR; else process.env.DSH_SESSIONS_DIR = previous.dir;
    if (previous.readerHome === undefined) delete process.env.SESSION_READER_HOME; else process.env.SESSION_READER_HOME = previous.readerHome;
  });

  const store = new ExemplarStore({
    stateDirectory: join(root, 'state'),
    config: { dshHome, inProcessTrajectory: true },
    now: () => new Date('2026-12-07T01:00:00.000Z'),
  });
  const captured = await store.capture({
    source: { kind: 'dsh_session', sessionId: SESSION_ID },
    annotation: { whyWorthDistilling: '核对超限轨迹不落盘' },
  }, () => { throw new Error('unused'); });

  assert.equal(captured.trajectoryBrief?.status, 'unavailable');
  assert.equal(captured.trajectoryBrief?.reason, 'trajectory_too_large');
  const entries = await readdir(captured.exemplarDir);
  assert.equal(entries.includes('trajectory-brief.json'), false, 'no unbounded JSON is ever frozen');
  const artifacts = await readdir(join(captured.exemplarDir, 'artifacts')).catch(() => [] as string[]);
  assert.equal(artifacts.includes('trajectory-brief.md'), false);
});

test('a credential in the reader delegation ledger never reaches gate-evidence.json / .md', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-d1-canary-'));
  t.after(() => cleanupDir(root));
  const { dshHome } = await writeDshSession(root, SESSION_ID, 'job-delegated', credentialJournalText(SESSION_ID));
  const previous = { home: process.env.DSH_HOME, dir: process.env.DSH_SESSIONS_DIR, readerHome: process.env.SESSION_READER_HOME };
  process.env.DSH_HOME = dshHome;
  delete process.env.DSH_SESSIONS_DIR;
  process.env.SESSION_READER_HOME = root;
  t.after(() => {
    if (previous.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous.home;
    if (previous.dir === undefined) delete process.env.DSH_SESSIONS_DIR; else process.env.DSH_SESSIONS_DIR = previous.dir;
    if (previous.readerHome === undefined) delete process.env.SESSION_READER_HOME; else process.env.SESSION_READER_HOME = previous.readerHome;
  });

  const store = new ExemplarStore({
    stateDirectory: join(root, 'state'),
    config: { dshHome, inProcessTrajectory: true },
    now: () => new Date('2026-12-07T01:00:00.000Z'),
  });
  let seenDelegations: Array<{ jobId?: string }> = [];
  const captured = await store.capture({
    source: { kind: 'dsh_session', sessionId: SESSION_ID },
    annotation: { whyWorthDistilling: '核对委派凭据是否被冻结' },
  }, () => { throw new Error('unused'); }, context => {
    seenDelegations = context.trajectoryDelegations ?? [];
    return buildGateEvidencePacket({
      scope: { kind: 'session', rootSessionId: context.sessionId! },
      jobs: [jobView({ jobId: 'job-delegated', title: '被派发的审查任务' })],
      edges: [], tickets: {}, processRequests: [],
      ...(context.trajectoryDelegations ? { trajectoryDelegations: context.trajectoryDelegations } : {}),
      collectedAt: '2026-12-07T01:00:00.000Z',
    });
  });

  assert.equal(captured.trajectoryBrief?.status, 'captured');
  assert.equal(seenDelegations.length, 1);
  // The collector already receives a SCRUBBED ledger: sanitizeDelegations runs before the join.
  assertNoCanaries(seenDelegations, 'collector delegations');

  const gateJson = await readFile(join(captured.exemplarDir, 'gate-evidence.json'), 'utf8');
  const gateMarkdown = await readFile(join(captured.exemplarDir, 'artifacts', 'gate-evidence.md'), 'utf8');
  assertNoCanaries(gateJson, 'gate-evidence.json');
  assertNoCanaries(gateMarkdown, 'gate-evidence.md');
  const packet = JSON.parse(gateJson) as { trajectoryJoin: { unmatchedDelegationJobIds: string[] } };
  assert.equal(packet.trajectoryJoin.unmatchedDelegationJobIds.length, 1);
  assert.ok(packet.trajectoryJoin.unmatchedDelegationJobIds[0]!.includes('[REDACTED]'),
    'the scrubbed jobId is what the join reports');
});

test('a failing gate collector degrades the pack instead of blocking the freeze', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-d1-exemplar-degrade-'));
  t.after(() => cleanupDir(root));
  const { dshHome } = await writeDshSession(root, UUID, 'job-delegated');
  const previous = { home: process.env.DSH_HOME, dir: process.env.DSH_SESSIONS_DIR, readerHome: process.env.SESSION_READER_HOME };
  process.env.DSH_HOME = dshHome;
  delete process.env.DSH_SESSIONS_DIR;
  process.env.SESSION_READER_HOME = root;
  t.after(() => {
    if (previous.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous.home;
    if (previous.dir === undefined) delete process.env.DSH_SESSIONS_DIR; else process.env.DSH_SESSIONS_DIR = previous.dir;
    if (previous.readerHome === undefined) delete process.env.SESSION_READER_HOME; else process.env.SESSION_READER_HOME = previous.readerHome;
  });

  const store = new ExemplarStore({ stateDirectory: join(root, 'state'), config: { dshHome, inProcessTrajectory: true } });
  const captured = await store.capture({
    source: { kind: 'dsh_session', sessionId: SESSION_ID },
    annotation: { whyWorthDistilling: '门禁采集失败也不能阻塞冻结' },
  }, () => { throw new Error('unused'); }, () => { throw new Error('ledger exploded'); });
  assert.equal(captured.trajectoryBrief?.status, 'captured', 'the trajectory still freezes');
  assert.deepEqual(captured.gateEvidence, { status: 'unavailable', reason: 'gate_evidence_failed' });
  const entries = await readdir(captured.exemplarDir);
  assert.equal(entries.includes('gate-evidence.json'), false, 'a failed gate read writes nothing');

  // Legacy callers pass no collector at all: the pack keeps its pre-PR-D1 shape.
  const legacy = await new ExemplarStore({ stateDirectory: join(root, 'state-legacy'), config: { dshHome, inProcessTrajectory: true } })
    .capture({ source: { kind: 'dsh_session', sessionId: SESSION_ID }, annotation: { whyWorthDistilling: '旧调用方' } }, () => { throw new Error('unused'); });
  assert.equal('gateEvidence' in legacy, false, 'no collector => no gateEvidence key at all');
});

test('the config and capture schemas stay strict and backward compatible', () => {
  const defaults = exemplarConfigSchema.parse({});
  assert.equal(defaults.inProcessTrajectory, undefined, 'in-process reading stays opt-in');
  assert.equal(defaults.readerExecutable, undefined);
  assert.equal(exemplarConfigSchema.safeParse({ inProcessTrajectory: true }).success, true);
  assert.equal(exemplarConfigSchema.safeParse({ inProcessTrajectory: 'yes' }).success, false);

  assert.equal(exemplarCaptureSchema.safeParse({
    source: { kind: 'dsh_session', sessionId: SESSION_ID }, annotation: { whyWorthDistilling: 'legacy' },
  }).success, true);
  assert.equal(exemplarCaptureSchema.parse({
    source: { kind: 'dsh_session', sessionId: SESSION_ID }, annotation: { whyWorthDistilling: 'full' }, trajectoryView: 'full',
  }).trajectoryView, 'full');
  assert.equal(exemplarCaptureSchema.safeParse({
    source: { kind: 'dsh_session', sessionId: SESSION_ID }, annotation: { whyWorthDistilling: 'bad view' }, trajectoryView: 'handoff',
  }).success, false);
});

// -------------------------------------------------------------------------------------------------
// 3. The read-only route
// -------------------------------------------------------------------------------------------------

interface RouteFixture {
  request: (path: string, init?: RequestInit, credential?: string | null) => Promise<Response>;
  gateway: () => any;
  stateFile: string;
  sessionsDirectory: string;
}

async function routeFixture(t: TestContext, journal?: string): Promise<RouteFixture> {
  const root = await mkdtemp(join(tmpdir(), '1acp-d1-route-'));
  const { dshHome } = await writeDshSession(root, UUID, 'job-delegated', journal);
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000, storageBackend: 'json',
    workbench: { token, reviewerId: 'local-owner', reviewerName: '本机用户' },
    // The route must HONOUR the configured root exclusively (and never fall back to a default one).
    sessionTimeline: { sessionsDir: join(dshHome, 'sessions') },
  };
  const host = await serveA2AGateway(config, { report: false });
  t.after(async () => { await host.close(); await cleanupDir(root); });
  return {
    request: (path, init = {}, credential = token) => fetch(`http://127.0.0.1:${host.port}${path}`, {
      ...init, headers: { ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...(init.headers ?? {}) },
    }),
    gateway: () => host.gateway,
    stateFile: join(root, 'state', 'gateway.json'),
    sessionsDirectory: join(dshHome, 'sessions'),
  };
}

/**
 * Seed one real ledger job (with a real attempt) so the gate projection has authoritative facts.
 *
 * `ledger.prepare({ jobId })` means "continue that job", so a NEW job always gets a generated id —
 * the caller reads the returned one instead of inventing a key the ledger would reject.
 */
function seedJob(gateway: any, input: {
  originSessionId: string; title: string; status?: 'working' | 'completed' | 'failed'; resultSummary?: string;
}): { jobId: string; attemptId: string } {
  const ledger = gateway.ledger;
  const prepared = ledger.prepare({
    originSessionId: input.originSessionId,
    title: input.title,
    targetSnapshot: { targetId: 'delivery', provider: 'resident_role', roleId: 'delivery' },
    input: { prompt: 'PRIVATE-D1-PROMPT-do-not-leak' },
  });
  const attemptId = prepared.attempt.attemptId;
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'resident_role', sessionId: 'session-child-d1', runId: attemptId },
    { executionStatus: 'working', checkedAt: new Date(BASE).toISOString() });
  const status = input.status ?? 'completed';
  if (status !== 'working') {
    ledger.observe(attemptId, {
      executionStatus: status, checkedAt: new Date(BASE + 5_000).toISOString(),
      ...(input.resultSummary ? { resultSummary: input.resultSummary } : {}),
    });
  }
  return { jobId: prepared.job.jobId, attemptId };
}

test('the distill-evidence route answers 200/400/405 and never writes', async t => {
  const fixture = await routeFixture(t);
  const gateway = fixture.gateway();
  const target = seedJob(gateway, { originSessionId: SESSION_ID, title: '交付改动' });
  const shipped = seedJob(gateway, { originSessionId: SESSION_ID, title: '直接交付（无门禁）' });
  const review = seedJob(gateway, {
    originSessionId: SESSION_ID, title: '审查改动', resultSummary: 'VERDICT: CHANGES_REQUESTED 需要补回滚说明',
  });
  // One authoritative review hop: the gateway records it when a review declares its peer.
  gateway.telemetry.append(sanitizeTopologyEdge({
    edgeId: `review_of:${target.jobId}:${review.jobId}`, traceId: target.jobId, kind: 'review_of', confidence: 'explicit',
    fromJobId: target.jobId, toJobId: review.jobId, recordedAt: new Date(BASE + 1_000).toISOString(),
  }));
  gateway.flush();

  const before = await readFile(fixture.stateFile);
  const edgesBefore = gateway.telemetry.query({}).length;

  const response = await fixture.request(`/workbench/telemetry/sessions/${SESSION_ID}/distill-evidence`);
  assert.equal(response.status, 200);
  const body = await response.json() as {
    schemaVersion: number; sessionId: string;
    trajectory?: { view: string; redacted: boolean; markdown: string; delegations: unknown[] };
    gateEvidence: { schemaVersion: number; scope: { kind: string }; summary: { totalJobs: number }; jobs: Array<{ jobId: string }> };
  };
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.sessionId, SESSION_ID);
  assert.equal(body.gateEvidence.schemaVersion, GATE_EVIDENCE_SCHEMA_VERSION);
  assert.equal(body.gateEvidence.scope.kind, 'session');
  assert.equal(body.gateEvidence.summary.totalJobs, 3, 'every job of this origin session is in scope');
  assert.deepEqual(body.gateEvidence.jobs.map(job => job.jobId).sort(),
    [target.jobId, shipped.jobId, review.jobId].sort());
  const chains = body.gateEvidence as unknown as { reviewChains: Array<{ targetJobId: string; bounceCount: number; finalVerdict: string }> };
  const chain = chains.reviewChains.find(item => item.targetJobId === target.jobId);
  assert.ok(chain, 'the review_of hop materializes as a review chain');
  assert.equal(chain!.bounceCount, 1);
  assert.equal(chain!.finalVerdict, 'changes_requested');

  // Source one really came from the reader.
  assert.ok(body.trajectory, 'the trajectory is present by default');
  assert.equal(body.trajectory!.redacted, true);
  assert.equal(body.trajectory!.view, 'brief');
  assert.ok(body.trajectory!.delegations.length >= 1, 'the reader delegation ledger is carried');
  assert.equal(JSON.stringify(body).includes('PRIVATE-D1-PROMPT-do-not-leak'), false);

  // `format=markdown` renders BOTH sources as one text document.
  const markdownResponse = await fixture.request(`/workbench/telemetry/sessions/${SESSION_ID}/distill-evidence?format=markdown`);
  assert.equal(markdownResponse.status, 200);
  assert.match(markdownResponse.headers.get('content-type') ?? '', /text\/markdown/);
  const markdown = await markdownResponse.text();
  assert.ok(markdown.includes('源一：脱敏轨迹'));
  assert.ok(markdown.includes('源二：门禁证据'));

  // `includeTrajectory=0` drops source one but still answers from the ledger.
  const ledgerOnly = await fixture.request(`/workbench/telemetry/sessions/${SESSION_ID}/distill-evidence?includeTrajectory=0`);
  assert.equal(ledgerOnly.status, 200);
  const ledgerOnlyBody = await ledgerOnly.json() as { trajectory?: unknown; gateEvidence: { summary: { totalJobs: number } } };
  assert.equal('trajectory' in ledgerOnlyBody, false);
  assert.equal(ledgerOnlyBody.gateEvidence.summary.totalJobs, 3);

  // Strict query: unknown keys and unsupported values are 400, never a silent fallback.
  assert.equal((await fixture.request(`/workbench/telemetry/sessions/${SESSION_ID}/distill-evidence?nope=1`)).status, 400);
  assert.equal((await fixture.request(`/workbench/telemetry/sessions/${SESSION_ID}/distill-evidence?trajectoryView=handoff`)).status, 400);
  assert.equal((await fixture.request(`/workbench/telemetry/sessions/${SESSION_ID}/distill-evidence?includeTrajectory=yes`)).status, 400);

  // Non-GET is 405; a non-identifier session id is 400 BEFORE any filesystem access.
  assert.equal((await fixture.request(`/workbench/telemetry/sessions/${SESSION_ID}/distill-evidence`, { method: 'POST' })).status, 405);
  assert.equal((await fixture.request(`/workbench/telemetry/sessions/${encodeURIComponent('../..')}/distill-evidence`)).status, 400);

  // The load-bearing read-only assertion: no ledger byte changed and no telemetry edge was appended.
  const after = await readFile(fixture.stateFile);
  assert.equal(Buffer.compare(before, after), 0, 'a pure GET must leave the ledger byte-identical');
  assert.equal(gateway.telemetry.query({}).length, edgesBefore, 'a pure GET must not append telemetry');
});

test('the distill-evidence route never echoes a credential from the trajectory delegations', async t => {
  const fixture = await routeFixture(t, credentialJournalText(SESSION_ID));
  const response = await fixture.request(`/workbench/telemetry/sessions/${SESSION_ID}/distill-evidence`);
  assert.equal(response.status, 200);
  const raw = await response.text();
  const body = JSON.parse(raw) as {
    trajectory?: { redacted: boolean; delegations: Array<{ jobId?: string; title?: string }> };
    gateEvidence: { trajectoryJoin?: { unmatchedDelegationJobIds: string[] } };
  };

  assert.ok(body.trajectory, 'the trajectory is present');
  assert.equal(body.trajectory!.redacted, true);
  assert.equal(body.trajectory!.delegations.length, 1, 'the delegation ledger is still carried');
  // CR-M2: the response is rebuilt from the whitelist, so the structured jobId is scrubbed too.
  assertNoCanaries(body.trajectory!.delegations, 'route trajectory delegations');
  assert.ok((body.trajectory!.delegations[0]!.jobId ?? '').includes('[REDACTED]'),
    'the echoed jobId is scrubbed rather than copied verbatim');

  const unmatched = body.gateEvidence.trajectoryJoin?.unmatchedDelegationJobIds ?? [];
  assert.equal(unmatched.length, 1, 'the token-bearing id is unmatched, and reported');
  assertNoCanaries(unmatched, 'route unmatched ids');

  // Nothing anywhere in the response (JSON body, markdown rendering, join) carries the plaintext.
  assertNoCanaries(raw, 'distill-evidence response');
});

test('an unknown journal is a documented, fail-open trajectory reason (never a 500)', async t => {
  const fixture = await routeFixture(t);
  const response = await fixture.request('/workbench/telemetry/sessions/session-00000000-0000-0000-0000-000000000000/distill-evidence');
  assert.equal(response.status, 200);
  const body = await response.json() as { trajectory?: unknown; trajectoryUnavailableReason?: string; gateEvidence: { summary: { totalJobs: number } } };
  assert.equal('trajectory' in body, false);
  assert.equal(typeof body.trajectoryUnavailableReason, 'string');
  assert.equal(body.gateEvidence.summary.totalJobs, 0, 'the ledger side still answers');
});

test('the published manifest stays under the 256 KiB red line', () => {
  const bytes = Buffer.byteLength(JSON.stringify(buildGatewayServiceManifest(36814)), 'utf8');
  assert.ok(bytes < 256 * 1024, `manifest is ${bytes} bytes, over the 256 KiB red line`);
});
