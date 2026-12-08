/**
 * PR-D1: deterministic, model-free "trajectory + gate" evidence projection.
 *
 * Distillation used to start from a transcript alone: the process outline said WHAT the coordinator
 * did, but not WHICH work actually passed a gate, which review bounced, which escalation a person
 * refused, or which failure was quietly abandoned. This module projects the AUTHORITATIVE facts the
 * gateway already owns — the A2A ledger, the causal telemetry edges, the task tickets and the
 * approvals queue — into ONE bounded `schemaVersion: 1` packet that a distiller can read next to a
 * redacted trajectory.
 *
 * HARD CONTRACT (this is a projection, never an actor):
 *
 *   - It is PURE. No clock read unless the caller supplies one, no filesystem, no network, no model,
 *     no ledger mutation, no telemetry append, no `flush()`. The same facts always produce the same
 *     bytes (modulo `collectedAt`), so a frozen exemplar can be replayed idempotently.
 *   - It is BOUNDED. Every list has a documented cap and every text field has a documented clip, so
 *     a pathological ledger cannot turn one packet into a megabyte payload.
 *   - It is REDACTED. Every free-text value (titles, result summaries, ticket prose, decision notes)
 *     passes through `@1agents/session-reader`'s deterministic credential scrubber BEFORE it is
 *     clipped. If the scrubber throws, the text is DROPPED rather than emitted raw — privacy beats
 *     completeness. Tool stdout/stderr, prompts, tool arguments and absolute local paths never enter
 *     this module at all, because its inputs are ledger identities/counters and ticket prose only.
 *
 * The pure shape is deliberately independent of the gateway so it can be unit-tested from plain
 * fixtures: `buildGateEvidencePacket(facts)` takes the already-read facts, and the gateway only owns
 * the read.
 */
import { redactTrajectoryText, type DelegationRecord } from '@1agents/session-reader';
import type { LedgerAttempt, LedgerJobView } from './ledger.js';
import type { ProcessRequest } from './process-request.js';
import type { Ticket } from './ticket.js';
import type { TopologyEdge } from './topology-telemetry.js';

/** A causal telemetry edge as this module consumes it (`TopologyEdge` in `topology-telemetry.ts`). */
export type TelemetryEdge = TopologyEdge;

// -------------------------------------------------------------------------------------------------
// Bounds (all documented, all enforced)
// -------------------------------------------------------------------------------------------------

/** The packet shape this module emits. Bumped only when a field changes meaning. */
export const GATE_EVIDENCE_SCHEMA_VERSION = 1;
/** How many jobs a packet carries. The newest are kept; the rest are counted in `truncatedJobs`. */
export const GATE_EVIDENCE_MAX_JOBS = 40;
/** How many review chains (target job → its review rounds) a packet carries. */
export const GATE_EVIDENCE_MAX_REVIEW_CHAINS = 20;
/** How many ticket issues a packet carries. */
export const GATE_EVIDENCE_MAX_TICKET_ISSUES = 30;
/** How many self-checks that did NOT converge cleanly a packet carries. */
export const GATE_EVIDENCE_MAX_SELF_CHECKS = 20;
/** How many ticket proposals a packet carries. */
export const GATE_EVIDENCE_MAX_PROPOSALS = 20;
/** How many approval/escalation requests a packet carries. */
export const GATE_EVIDENCE_MAX_ESCALATIONS = 20;
/** P0.5 §5.4: how many `question` requests (with their human-wait timing) a packet carries. */
export const GATE_EVIDENCE_MAX_QUESTIONS = 20;
/** How many failed/canceled/rejected jobs a packet carries. */
export const GATE_EVIDENCE_MAX_ORPHANS = 20;
/** How many distill signals a packet carries. */
export const GATE_EVIDENCE_MAX_DISTILL_SIGNALS = 30;
/** How many unmatched/missing ids one side of the trajectory join reports. */
export const GATE_EVIDENCE_MAX_JOIN_IDS = 20;
/**
 * How long one delegation `jobId` may be before it is reported. It is free text copied out of a tool
 * result, so it is scrubbed, collapsed to one line and clipped to this length first.
 */
const DELEGATION_JOB_ID_MAX_CHARS = 128;
/** Hard ceiling for {@link formatGateEvidenceMarkdown}; beyond it the text says it was truncated. */
export const GATE_EVIDENCE_MARKDOWN_MAX_BYTES = 24 * 1024;

const TITLE_MAX_CHARS = 120;
const RESULT_SUMMARY_MAX_CHARS = 300;
const TICKET_WHERE_MAX_CHARS = 160;
const TICKET_TEXT_MAX_CHARS = 300;
const SELF_CHECK_RULE_MAX_CHARS = 200;
const ESCALATION_REASON_MAX_CHARS = 200;
const SIGNAL_SUMMARY_MAX_CHARS = 240;
/** P0.5: a question's text is caller-supplied free text, so it is scrubbed and clipped before it ships. */
const QUESTION_SUMMARY_MAX_CHARS = 200;

// -------------------------------------------------------------------------------------------------
// Facts in
// -------------------------------------------------------------------------------------------------

/** What the packet is about: one root job, or one session's whole delegation tree. */
export interface GateEvidenceScope {
  kind: 'job' | 'session';
  rootJobId?: string;
  rootSessionId?: string;
}

/**
 * Everything {@link buildGateEvidencePacket} needs, already read by the caller.
 *
 * `jobs` are full `LedgerJobView`s (they carry attempts, acceptance history and the latest result),
 * `edges` are the causal telemetry hops, `tickets` are keyed by executor jobId, and `processRequests`
 * are the approval/escalation cards recorded for those jobs.
 */
export interface GateEvidenceFacts {
  scope: GateEvidenceScope;
  jobs: LedgerJobView[];
  edges: TelemetryEdge[];
  tickets: Record<string, Ticket>;
  processRequests: ProcessRequest[];
  /** `trajectory.delegations` from `@1agents/session-reader` — the OTHER source of this join. */
  trajectoryDelegations?: DelegationRecord[];
  /**
   * CR-S1: how many scoped jobs the CALLER could not materialize before it reached this function:
   * rows dropped by its own scan cap PLUS rows whose `ledger.get` threw (CR-R2 S1 — such a row is not
   * evidence, but it is still in scope).
   *
   * The gateway materializes at most `GATE_EVIDENCE_MAX_SCANNED_JOBS` (120) jobs per read, so without
   * this the packet would quietly understate the scope. It is added to `truncatedJobs`, which is what
   * makes `jobs.length + truncatedJobs` the true scoped count instead of the scanned one.
   */
  scanTruncatedJobs?: number;
  /** ISO timestamp of the read; defaults to "now" so a pure caller can pin it for replay. */
  collectedAt?: string;
}

// -------------------------------------------------------------------------------------------------
// Packet out
// -------------------------------------------------------------------------------------------------

export type GateBranchKind = 'dispatch' | 'review' | 'rework';
export type GateStatus = 'passed' | 'rejected' | 'pending' | 'none';
export type ReviewVerdict = 'pass' | 'changes_requested' | 'unknown';

/**
 * The distillation categories, IN EMISSION PRIORITY: `distillSignals` is ordered by this tuple, so a
 * consumer that reads only the first N entries always gets the strongest evidence first.
 *
 * The tuple is the SINGLE SOURCE: `DistillCategory` is derived from it, so the closed vocabulary, the
 * runtime order and the type can never disagree. Downstream roles (`role-distiller`, the PR-D2
 * regression suite) import this instead of restating the strings.
 */
export const GATE_EVIDENCE_DISTILL_CATEGORIES = [
  'cr_bounce',
  'ticket_must',
  'escalation_rejected',
  'orphan_failure',
  'accepted_proposal',
  'ungated_work',
] as const;
export type DistillCategory = typeof GATE_EVIDENCE_DISTILL_CATEGORIES[number];

/** Where a distilled signal is expected to land. Derived the same way, for the same reason. */
export const GATE_EVIDENCE_DISTILL_TARGETS = ['qa_rule', 'l1_check', 'solution_card', 'backlog'] as const;
export type DistillTarget = typeof GATE_EVIDENCE_DISTILL_TARGETS[number];

/**
 * The default destination per category, and the SAME table `buildGateEvidencePacket` reads when it
 * writes `suggestedTarget`. Keeping one table means a category cannot be added with a target in the
 * vocabulary but a different (or missing) default in the projection: the `Record` type makes the
 * mapping exhaustive, and every signal site below looks its target up here instead of hard-coding it.
 */
export const GATE_EVIDENCE_CATEGORY_DEFAULT_TARGET: Record<DistillCategory, DistillTarget> = {
  cr_bounce: 'qa_rule',
  ticket_must: 'l1_check',
  escalation_rejected: 'solution_card',
  orphan_failure: 'solution_card',
  accepted_proposal: 'backlog',
  ungated_work: 'l1_check',
};

export interface GateEvidenceGate {
  status: GateStatus;
  kinds: string[];
  reviewRounds: number;
}

export interface GateEvidenceJob {
  jobId: string;
  traceId?: string;
  title: string;
  roleId?: string;
  targetId: string;
  purpose?: string;
  status: string;
  branchKind: GateBranchKind;
  attemptsCount: number;
  failureReason?: string;
  gate: GateEvidenceGate;
  reviewJobIds: string[];
  childSessionIds: string[];
  resultSummary?: string;
}

export interface GateEvidenceReviewJob {
  jobId: string;
  status: string;
  verdict: ReviewVerdict;
  round: number;
  summary?: string;
  childSessionId?: string;
}

export interface GateEvidenceReviewChain {
  targetJobId: string;
  targetTitle: string;
  reviewJobs: GateEvidenceReviewJob[];
  bounceCount: number;
  finalVerdict: ReviewVerdict;
}

export interface GateEvidenceTicketIssue {
  jobId: string;
  id: string;
  severity: string;
  where: string;
  problem: string;
  suggestion?: string;
  state: string;
  round: number;
}

export interface GateEvidenceSelfCheck {
  jobId: string;
  id: string;
  severity: string;
  rule: string;
  state: string;
  qaVerdict?: string;
}

export interface GateEvidenceProposal {
  jobId: string;
  id: string;
  kind: string;
  text: string;
  decision: string;
  sourceRef?: string;
}

export interface GateEvidenceEscalation {
  requestId: string;
  jobId: string;
  kind: string;
  status: string;
  outcome?: string;
  reason?: string;
  resolvedBy?: string;
}

export interface GateEvidenceOrphan {
  jobId: string;
  title: string;
  status: string;
  failureReason?: string;
  roleId?: string;
  attemptsCount: number;
}

export interface GateEvidenceTrajectoryJoin {
  trajectoryDelegationCount: number;
  matchedLedgerJobs: number;
  unmatchedDelegationJobIds: string[];
  missingFromTrajectoryJobIds: string[];
}

export interface GateEvidenceSignal {
  category: DistillCategory;
  jobId: string;
  summary: string;
  suggestedTarget: DistillTarget;
  evidenceRef: string;
}

/**
 * P0.5 §5.4: one `question` request, reduced to the facts a distiller needs — who was asked, whether a
 * human answered, and how long that human took. The question text is scrubbed and clipped, never raw.
 */
export interface GateEvidenceQuestion {
  requestId: string;
  jobId: string;
  status: string;
  /** Scrubbed, one line, at most {@link QUESTION_SUMMARY_MAX_CHARS} characters. */
  questionSummary: string;
  outcome?: string;
  decidedByKind?: string;
  /** Human wait in ms: `answer.at - createdAt`, floored at 0. Absent until answered. */
  waitMs?: number;
}

export interface GateEvidenceSummary {
  totalJobs: number;
  gatedJobs: number;
  ungatedJobs: number;
  passedJobs: number;
  rejectedJobs: number;
  pendingJobs: number;
  orphanJobs: number;
  totalAttempts: number;
  reworkJobs: number;
  reviewCount: number;
  bounceCount: number;
  escalationCount: number;
  rejectedEscalations: number;
  openTicketIssues: number;
  acceptedProposals: number;
  /** P0.5: `kind === 'question'` requests in scope. */
  questionCount: number;
  /** P0.5: question requests that carry a recorded decision. */
  answeredQuestionCount: number;
  /** P0.5: summed `max(0, answer.at - createdAt)` over the answered questions; unusable timestamps count 0. */
  totalQuestionWaitMs: number;
}

export interface GateEvidencePacket {
  schemaVersion: 1;
  collectedAt: string;
  scope: {
    kind: 'job' | 'session';
    rootJobId?: string;
    rootSessionId?: string;
    traceIds: string[];
  };
  summary: GateEvidenceSummary;
  jobs: GateEvidenceJob[];
  /**
   * How many scoped jobs are NOT listed in `jobs`: the ones past {@link GATE_EVIDENCE_MAX_JOBS} PLUS the
   * rows the caller's scan cap dropped (`facts.scanTruncatedJobs`). `jobs.length + truncatedJobs` is
   * therefore the real scope, never the already-truncated scan.
   */
  truncatedJobs: number;
  reviewChains: GateEvidenceReviewChain[];
  ticketEvidence: {
    issues: GateEvidenceTicketIssue[];
    selfChecks: GateEvidenceSelfCheck[];
    proposals: GateEvidenceProposal[];
  };
  escalations: GateEvidenceEscalation[];
  orphans: GateEvidenceOrphan[];
  /** P0.5: the `question` requests in scope, newest first, capped at {@link GATE_EVIDENCE_MAX_QUESTIONS}. */
  questions: GateEvidenceQuestion[];
  /** Present only when the caller supplied `trajectoryDelegations`. */
  trajectoryJoin?: GateEvidenceTrajectoryJoin;
  distillSignals: GateEvidenceSignal[];
}

// -------------------------------------------------------------------------------------------------
// Redaction + clipping (the privacy boundary of this module)
// -------------------------------------------------------------------------------------------------

/** Collapse control characters and runs of whitespace so one value cannot rewrite the layout. */
function oneLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Clip to `max` CODE POINTS so a clipped emoji never leaves a lone surrogate. */
function clip(text: string, max: number): string {
  if (max <= 0) return '';
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join('');
}

/**
 * Scrub then clip. FAIL CLOSED: if the credential scrubber throws, the text is dropped instead of
 * emitted raw — a distillation packet is not worth leaking a token into.
 */
function scrubClip(raw: unknown, max: number): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let redacted: string;
  try {
    redacted = redactTrajectoryText(raw).text;
  } catch {
    return '';
  }
  return clip(oneLine(redacted), max);
}

/** `scrubClip`, or `undefined` when nothing survives (so optional fields stay absent, not empty). */
function scrubOptional(raw: unknown, max: number): string | undefined {
  const text = scrubClip(raw, max);
  return text ? text : undefined;
}

// -------------------------------------------------------------------------------------------------
// Small deterministic helpers
// -------------------------------------------------------------------------------------------------

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'canceled', 'rejected']);
const ORPHAN_STATUSES: ReadonlySet<string> = new Set(['failed', 'canceled', 'rejected']);

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function byRecency(a: { updatedAt?: string; jobId: string }, b: { updatedAt?: string; jobId: string }): number {
  const left = a.updatedAt ?? '';
  const right = b.updatedAt ?? '';
  if (left !== right) return left < right ? 1 : -1;
  return a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0;
}

function byChronology(a: { createdAt?: string | null; jobId: string }, b: { createdAt?: string | null; jobId: string }): number {
  const left = a.createdAt ?? '';
  const right = b.createdAt ?? '';
  if (left !== right) return left < right ? -1 : 1;
  return a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0;
}

/** The attempt that best represents a job: its current round, else the newest one. */
function latestAttemptOf(job: LedgerJobView): LedgerAttempt | undefined {
  const current = job.attempts.find(attempt => attempt.attemptId === job.currentAttemptId);
  return current ?? [...job.attempts].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))).at(-1);
}

/** A machine-code failure reason (never a free-text provider message). */
function failureReasonOf(job: LedgerJobView): string | undefined {
  if (!ORPHAN_STATUSES.has(job.executionStatus)) return undefined;
  const latest = latestAttemptOf(job);
  const category = job.error?.category ?? latest?.error?.category;
  if (category) return category;
  const unwatched = latest?.unwatched?.reason?.toLowerCase() ?? '';
  if (unwatched.includes('timeout')) return 'timeout';
  if (unwatched.includes('cancel')) return 'cancelled';
  if (job.executionStatus === 'canceled') return 'cancelled';
  if (job.executionStatus === 'rejected') return 'rejected';
  return 'unknown';
}

function childSessionIdsOf(job: LedgerJobView): string[] {
  const ids = new Set<string>();
  for (const attempt of job.attempts) {
    const id = attempt.backendRunRef?.sessionId;
    if (typeof id === 'string' && id.trim()) ids.add(id);
  }
  return [...ids];
}

/** Word-boundary review detection: `preview` / `reviewer` substrings must not count. */
function looksLikeReviewJob(job: LedgerJobView, reviewerJobIds: ReadonlySet<string>): boolean {
  if (reviewerJobIds.has(job.jobId)) return true;
  for (const attempt of job.attempts) {
    const input = attempt.input && typeof attempt.input === 'object' ? attempt.input as Record<string, unknown> : undefined;
    if (input?.routingSlot === 'reviewer' || input?.sandboxMode === 'read-only') return true;
  }
  return job.purpose !== undefined && /\breview\b/i.test(job.purpose);
}

function branchKindOf(job: LedgerJobView, reviewerJobIds: ReadonlySet<string>): GateBranchKind {
  if (looksLikeReviewJob(job, reviewerJobIds)) return 'review';
  if (job.attempts.length > 1 || job.replacesJobRef) return 'rework';
  return 'dispatch';
}

/** The verdict a review round states, read from its own conclusion text. Deterministic by design. */
export function extractReviewVerdict(summary: string | undefined): ReviewVerdict {
  if (!summary) return 'unknown';
  const explicit = [...summary.matchAll(/VERDICT\s*:\s*(PASS|CHANGES_REQUESTED)/gi)];
  const last = explicit.at(-1)?.[1]?.toUpperCase();
  if (last === 'PASS') return 'pass';
  if (last === 'CHANGES_REQUESTED') return 'changes_requested';
  // No explicit marker: fall back to the vocabulary a CR comment really uses.
  if (/\bchanges?[_\s-]?requested\b|\brevise\b/i.test(summary)) return 'changes_requested';
  if (/\bpass(ed)?\b/i.test(summary)) return 'pass';
  return 'unknown';
}

// -------------------------------------------------------------------------------------------------
// Projection
// -------------------------------------------------------------------------------------------------

interface ReviewLinkage {
  /** target jobId → review job ids (from `review_of` edges and a runtime `peerJobId` when present). */
  reviewsByTarget: Map<string, string[]>;
  /** review job id → target jobId. */
  targetByReview: Map<string, string>;
  /**
   * Every job id that IS a review (the `toJobId` of a `review_of` hop).
   *
   * Deliberately NOT "the job being reviewed": a delivered task is not a review branch just because
   * someone reviewed it, and conflating the two would mislabel every reviewed job in the packet.
   */
  reviewerJobIds: Set<string>;
}

/**
 * Resolve who reviewed whom.
 *
 * `review_of` is the authoritative hop (the gateway records it when `peerJobId` is declared), so it is
 * the primary source. A `peerJobId` still carried on a runtime job/attempt is honoured as a second,
 * equally explicit signal — a caller that built facts by hand may not have recorded edges.
 */
function linkReviews(jobs: readonly LedgerJobView[], edges: readonly TelemetryEdge[]): ReviewLinkage {
  const reviewsByTarget = new Map<string, string[]>();
  const targetByReview = new Map<string, string>();
  const reviewerJobIds = new Set<string>();
  const scoped = new Set(jobs.map(job => job.jobId));
  const add = (targetJobId: string, reviewJobId: string): void => {
    if (!targetJobId || !reviewJobId || targetJobId === reviewJobId) return;
    const existing = reviewsByTarget.get(targetJobId) ?? [];
    if (!existing.includes(reviewJobId)) existing.push(reviewJobId);
    reviewsByTarget.set(targetJobId, existing);
    if (!targetByReview.has(reviewJobId)) targetByReview.set(reviewJobId, targetJobId);
    reviewerJobIds.add(reviewJobId);
  };
  for (const edge of edges) {
    if (edge.kind !== 'review_of') continue;
    if (!edge.fromJobId || !edge.toJobId) continue;
    // Scope the hop to the packet's own jobs: an edge-only trace still has to be about this work.
    if (!scoped.has(edge.fromJobId) && !scoped.has(edge.toJobId)) continue;
    add(edge.fromJobId, edge.toJobId);
  }
  for (const job of jobs) {
    const runtimePeer = (job as unknown as { peerJobId?: unknown }).peerJobId;
    if (typeof runtimePeer === 'string' && runtimePeer.trim()) add(runtimePeer, job.jobId);
    for (const attempt of job.attempts) {
      const input = attempt.input && typeof attempt.input === 'object' ? attempt.input as Record<string, unknown> : undefined;
      if (typeof input?.peerJobId === 'string' && input.peerJobId.trim()) add(input.peerJobId, job.jobId);
    }
  }
  return { reviewsByTarget, targetByReview, reviewerJobIds };
}

function ticketForJob(tickets: Record<string, Ticket>, jobId: string): Ticket | undefined {
  const ticket = tickets[jobId];
  return ticket && typeof ticket === 'object' ? ticket : undefined;
}

/**
 * Classify one job's gate from the evidence the ledger and the approvals queue actually hold.
 *
 * Mirrors the session-timeline classifier's semantics (pending outranks rejected outranks passed) but
 * reads only what a `LedgerJobView` + approvals carry, so it stays pure.
 */
function projectGate(input: {
  job: LedgerJobView;
  reviewJobIds: readonly string[];
  reviewJobsById: ReadonlyMap<string, LedgerJobView>;
  approvals: readonly ProcessRequest[];
  ticket: Ticket | undefined;
}): GateEvidenceGate {
  const { job, reviewJobIds, reviewJobsById, approvals, ticket } = input;
  const kinds: string[] = [];
  const acceptances = job.acceptanceHistory;
  if (reviewJobIds.length > 0) kinds.push('review');
  if (job.businessAcceptance || acceptances.length > 0) kinds.push('acceptance');
  if (approvals.length > 0) kinds.push('approval');
  if (ticket) kinds.push('ticket');
  if (job.stepWorkflow || (job.steps && job.steps.length > 0)) kinds.push('workflow');
  const reviewRounds = reviewJobIds.length;
  if (kinds.length === 0) return { status: 'none', kinds, reviewRounds };

  let hasPending = false;
  let hasRejected = false;
  let hasPassed = false;

  const latestAcceptance = acceptances.at(-1);
  if (latestAcceptance) {
    if (latestAcceptance.reviewStatus === 'pending') hasPending = true;
    else if (latestAcceptance.reviewStatus === 'changes_requested') hasRejected = true;
    else if (latestAcceptance.reviewStatus === 'accepted') hasPassed = true;
  }
  for (const request of approvals) {
    if (request.status === 'pending') hasPending = true;
    else if (request.answer?.outcome === 'rejected') hasRejected = true;
    else if (request.answer?.outcome === 'approved' || request.answer?.outcome === 'accepted') hasPassed = true;
  }
  // A ticket is a gate in its own right: an open `must` issue means the work has NOT converged, a
  // stopped ticket means it was rejected, and only a closed ticket counts as passed.
  if (ticket) {
    const openItems = ticket.items.filter(item => item.state === 'open' || item.state === 'reopened');
    if (openItems.length > 0 || ticket.status === 'in_revision' || ticket.status === 'drafting') hasPending = true;
    else if (ticket.status === 'stopped') hasRejected = true;
    else if (ticket.status === 'closed') hasPassed = true;
    else hasPending = true;
  }
  const reviewJobs = reviewJobIds
    .map(id => reviewJobsById.get(id))
    .filter((item): item is LedgerJobView => Boolean(item));
  if (reviewJobs.length > 0) {
    if (reviewJobs.some(review => !TERMINAL_STATUSES.has(review.executionStatus))) {
      hasPending = true;
    } else {
      const newest = [...reviewJobs].sort(byChronology).at(-1)!;
      if (newest.executionStatus === 'completed') hasPassed = true;
      else hasRejected = true;
    }
  }
  if (kinds.includes('workflow') && !hasPending && !hasRejected && !hasPassed) {
    if (job.executionStatus === 'completed') hasPassed = true;
    else if (ORPHAN_STATUSES.has(job.executionStatus)) hasRejected = true;
    else hasPending = true;
  }

  const status: GateStatus = hasPending ? 'pending'
    : hasRejected && !hasPassed ? 'rejected'
      : hasPassed ? 'passed'
        : 'pending';
  return { status, kinds, reviewRounds };
}

function projectJob(input: {
  job: LedgerJobView;
  linkage: ReviewLinkage;
  jobsById: ReadonlyMap<string, LedgerJobView>;
  approvalsByJob: ReadonlyMap<string, ProcessRequest[]>;
  tickets: Record<string, Ticket>;
}): GateEvidenceJob {
  const { job, linkage, jobsById, approvalsByJob, tickets } = input;
  const reviewJobIds = linkage.reviewsByTarget.get(job.jobId) ?? [];
  const gate = projectGate({
    job,
    reviewJobIds,
    reviewJobsById: jobsById,
    approvals: approvalsByJob.get(job.jobId) ?? [],
    ticket: ticketForJob(tickets, job.jobId),
  });
  const latest = latestAttemptOf(job);
  const summarySource = latest?.result?.resultSummary ?? job.result?.resultSummary;
  // One scrub, one clip: the value is computed ONCE instead of being scrubbed twice for the spread.
  const purpose = scrubOptional(job.purpose, TITLE_MAX_CHARS);
  const resultSummary = scrubOptional(summarySource, RESULT_SUMMARY_MAX_CHARS);
  return {
    jobId: job.jobId,
    ...(job.traceId ? { traceId: job.traceId } : {}),
    title: scrubClip(job.title, TITLE_MAX_CHARS) || '(untitled)',
    ...(job.roleId ? { roleId: job.roleId } : {}),
    targetId: job.targetId,
    ...(purpose ? { purpose } : {}),
    status: job.executionStatus,
    branchKind: branchKindOf(job, linkage.reviewerJobIds),
    attemptsCount: job.attempts.length,
    ...(failureReasonOf(job) ? { failureReason: failureReasonOf(job)! } : {}),
    gate,
    reviewJobIds: [...reviewJobIds],
    childSessionIds: childSessionIdsOf(job),
    ...(resultSummary ? { resultSummary } : {}),
  };
}

function projectReviewChains(input: {
  jobs: readonly LedgerJobView[];
  jobsById: ReadonlyMap<string, LedgerJobView>;
  linkage: ReviewLinkage;
  tickets: Record<string, Ticket>;
}): GateEvidenceReviewChain[] {
  const { jobs, jobsById, linkage, tickets } = input;
  const chains: GateEvidenceReviewChain[] = [];
  for (const target of jobs) {
    const reviewJobIds = linkage.reviewsByTarget.get(target.jobId) ?? [];
    if (reviewJobIds.length === 0) continue;
    const reviewJobs = reviewJobIds
      .map(id => jobsById.get(id))
      .filter((item): item is LedgerJobView => Boolean(item))
      .sort(byChronology);
    const rounds: GateEvidenceReviewJob[] = reviewJobs.map((review, index) => {
      const latest = latestAttemptOf(review);
      const summaryText = latest?.result?.resultSummary ?? review.result?.resultSummary;
      const ticket = ticketForJob(tickets, review.jobId);
      let verdict = extractReviewVerdict(summaryText);
      if (verdict === 'unknown' && ticket) {
        // A review round with QA issues raised is a request-changes even without a VERDICT marker;
        // a closed ticket with no raised issues is its pass.
        if (ticket.items.some(item => item.source === 'qa')) verdict = 'changes_requested';
        else if (ticket.status === 'closed') verdict = 'pass';
      }
      const childSessionId = latest?.backendRunRef?.sessionId;
      // CR-R2 S2: scrub once, then reuse — the old ternary called `scrubOptional` twice per row.
      const summary = scrubOptional(summaryText, RESULT_SUMMARY_MAX_CHARS);
      return {
        jobId: review.jobId,
        status: review.executionStatus,
        verdict,
        round: index + 1,
        ...(summary ? { summary } : {}),
        ...(typeof childSessionId === 'string' && childSessionId ? { childSessionId } : {}),
      };
    });
    const bounceCount = rounds.filter(round => round.verdict === 'changes_requested').length;
    const finalVerdict = [...rounds].reverse().find(round => round.verdict !== 'unknown')?.verdict ?? 'unknown';
    chains.push({
      targetJobId: target.jobId,
      targetTitle: scrubClip(target.title, TITLE_MAX_CHARS) || '(untitled)',
      reviewJobs: rounds,
      bounceCount,
      finalVerdict,
    });
  }
  // Newest target first, deterministically.
  chains.sort((a, b) => {
    const left = jobsById.get(a.targetJobId)?.updatedAt ?? '';
    const right = jobsById.get(b.targetJobId)?.updatedAt ?? '';
    if (left !== right) return left < right ? 1 : -1;
    return a.targetJobId < b.targetJobId ? -1 : a.targetJobId > b.targetJobId ? 1 : 0;
  });
  return chains;
}

/** The last `qa` verdict recorded on a self-check's own log. */
function qaVerdictOf(check: { log?: Array<{ by?: string; action?: string }> }): string | undefined {
  const entries = (check.log ?? []).filter(entry => entry.by === 'qa' && typeof entry.action === 'string');
  return entries.at(-1)?.action;
}

function projectTicketEvidence(input: {
  jobs: readonly LedgerJobView[];
  tickets: Record<string, Ticket>;
}): GateEvidencePacket['ticketEvidence'] {
  const { jobs, tickets } = input;
  const issueRows: Array<GateEvidenceTicketIssue & { _pending: boolean; _must: boolean }> = [];
  const checkRows: GateEvidenceSelfCheck[] = [];
  const proposalRows: GateEvidenceProposal[] = [];

  for (const job of jobs) {
    const ticket = ticketForJob(tickets, job.jobId);
    if (!ticket) continue;
    for (const item of ticket.items) {
      // CR-R2 S2: one scrub per row, not one for the guard and one for the value.
      const suggestion = scrubOptional(item.suggestion, TICKET_TEXT_MAX_CHARS);
      issueRows.push({
        jobId: job.jobId,
        id: item.id,
        severity: item.severity,
        where: scrubClip(item.where, TICKET_WHERE_MAX_CHARS) || '(unspecified)',
        problem: scrubClip(item.problem, TICKET_TEXT_MAX_CHARS) || '(redacted)',
        ...(suggestion ? { suggestion } : {}),
        state: item.state,
        round: item.raisedInRound,
        _pending: item.state === 'open' || item.state === 'reopened',
        _must: item.severity === 'must',
      });
    }
    for (const check of ticket.selfChecks ?? []) {
      const qaVerdict = qaVerdictOf(check);
      // Only checks that did NOT converge cleanly: unresolved, or a QA disagreement is more valuable
      // as distillation evidence than a wall of passing assertions.
      const interesting = check.state !== 'pass' || qaVerdict === 'disagree';
      if (!interesting) continue;
      checkRows.push({
        jobId: job.jobId,
        id: check.id,
        severity: check.severity,
        rule: scrubClip(check.rule, SELF_CHECK_RULE_MAX_CHARS) || '(redacted)',
        state: check.state,
        ...(qaVerdict ? { qaVerdict } : {}),
      });
    }
    for (const proposal of ticket.proposals) {
      proposalRows.push({
        jobId: job.jobId,
        id: proposal.id,
        kind: proposal.kind,
        text: scrubClip(proposal.text, TICKET_TEXT_MAX_CHARS) || '(redacted)',
        decision: proposal.state,
        sourceRef: `ticket:${job.jobId}#${proposal.id}`,
      });
    }
  }

  // Pending must-issues first: they are what a distiller should turn into a rule.
  issueRows.sort((a, b) =>
    Number(b._pending) - Number(a._pending)
    || Number(b._must) - Number(a._must)
    || b.round - a.round
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    issues: issueRows.slice(0, GATE_EVIDENCE_MAX_TICKET_ISSUES)
      .map(({ _pending, _must, ...rest }) => rest),
    selfChecks: checkRows.slice(0, GATE_EVIDENCE_MAX_SELF_CHECKS),
    proposals: proposalRows.slice(0, GATE_EVIDENCE_MAX_PROPOSALS),
  };
}

function projectEscalations(requests: readonly ProcessRequest[]): GateEvidenceEscalation[] {
  const rows = requests.map(request => {
    // CR-R2 S2: scrub once, then reuse — the old ternary called `scrubOptional` twice per row.
    const reason = scrubOptional(request.answer?.note, ESCALATION_REASON_MAX_CHARS);
    return {
      requestId: request.requestId,
      jobId: request.jobId,
      kind: request.kind,
      status: request.status,
      ...(request.answer?.outcome ? { outcome: request.answer.outcome } : {}),
      ...(reason ? { reason } : {}),
      ...(request.answer?.decidedBy?.kind ? { resolvedBy: request.answer.decidedBy.kind } : {}),
      _escalation: request.escalation === true,
      _createdAt: request.createdAt,
    };
  });
  rows.sort((a, b) =>
    Number(b._escalation) - Number(a._escalation)
    || Number(b.status === 'pending') - Number(a.status === 'pending')
    || Number(b.outcome === 'rejected') - Number(a.outcome === 'rejected')
    || (a._createdAt < b._createdAt ? 1 : a._createdAt > b._createdAt ? -1 : 0)
    || (a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0));
  return rows.slice(0, GATE_EVIDENCE_MAX_ESCALATIONS)
    .map(({ _escalation, _createdAt, ...rest }) => rest);
}

/**
 * P0.5 §5.4: how long a human question waited, in ms. A missing or unparseable timestamp counts as 0 so
 * one dirty record can never poison the total.
 */
function questionWaitMs(request: ProcessRequest): number | undefined {
  if (!request.answer) return undefined;
  const asked = Date.parse(request.createdAt), answered = Date.parse(request.answer.at);
  if (!Number.isFinite(asked) || !Number.isFinite(answered)) return 0;
  return Math.max(0, answered - asked);
}

/** The `question` requests, newest first, scrubbed and capped — the projection behind `summary.question*`. */
function projectQuestions(requests: readonly ProcessRequest[]): GateEvidenceQuestion[] {
  return requests
    .filter(request => request.kind === 'question')
    .map(request => {
      const waitMs = questionWaitMs(request);
      const decidedByKind = request.answer?.decidedBy?.kind;
      return {
        requestId: request.requestId,
        jobId: request.jobId,
        status: request.status,
        questionSummary: scrubClip((request.questions ?? []).map(item => item.question).join('；'), QUESTION_SUMMARY_MAX_CHARS),
        ...(request.answer?.outcome ? { outcome: request.answer.outcome } : {}),
        ...(decidedByKind ? { decidedByKind } : {}),
        ...(waitMs === undefined ? {} : { waitMs }),
        _createdAt: request.createdAt,
      };
    })
    .sort((a, b) => (a._createdAt < b._createdAt ? 1 : a._createdAt > b._createdAt ? -1 : 0)
      || (a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0))
    .slice(0, GATE_EVIDENCE_MAX_QUESTIONS)
    .map(({ _createdAt, ...rest }) => rest);
}

function projectOrphans(jobs: readonly LedgerJobView[]): GateEvidenceOrphan[] {
  return jobs
    .filter(job => ORPHAN_STATUSES.has(job.executionStatus))
    .sort(byRecency)
    .slice(0, GATE_EVIDENCE_MAX_ORPHANS)
    .map(job => ({
      jobId: job.jobId,
      title: scrubClip(job.title, TITLE_MAX_CHARS) || '(untitled)',
      status: job.executionStatus,
      ...(failureReasonOf(job) ? { failureReason: failureReasonOf(job)! } : {}),
      ...(job.roleId ? { roleId: job.roleId } : {}),
      attemptsCount: job.attempts.length,
    }));
}

/**
 * The 1:1 reconciliation between the trajectory's own delegation ledger and the authoritative A2A
 * ledger: which delegations really became jobs, and which jobs the trajectory never mentioned.
 */
function projectTrajectoryJoin(input: {
  delegations: readonly DelegationRecord[];
  jobs: readonly LedgerJobView[];
}): GateEvidenceTrajectoryJoin {
  const ledgerJobIds = new Set(input.jobs.map(job => job.jobId));
  const delegationJobIds = new Set<string>();
  for (const record of input.delegations) {
    // CR-M2: a delegation `jobId` is FREE TEXT the reader copied out of a tool result — it is neither
    // validated nor redacted upstream, so `"jobId": "ghp_…"` used to land verbatim in
    // `gate-evidence.json`, `gate-evidence.md` and this join. Scrub, one-line and clip BEFORE the id is
    // sorted/deduplicated, so no credential can appear in the frozen packet.
    const id = scrubClip(record.jobId, DELEGATION_JOB_ID_MAX_CHARS);
    if (id) delegationJobIds.add(id);
  }
  const unmatched = [...delegationJobIds].filter(id => !ledgerJobIds.has(id)).sort();
  const missing = [...ledgerJobIds].filter(id => !delegationJobIds.has(id)).sort();
  return {
    trajectoryDelegationCount: input.delegations.length,
    matchedLedgerJobs: [...delegationJobIds].filter(id => ledgerJobIds.has(id)).length,
    unmatchedDelegationJobIds: unmatched.slice(0, GATE_EVIDENCE_MAX_JOIN_IDS),
    missingFromTrajectoryJobIds: missing.slice(0, GATE_EVIDENCE_MAX_JOIN_IDS),
  };
}

/**
 * Ordered, high-value-first distillation signals.
 *
 * The ORDER is the contract: a distiller that only reads the first N entries must still get the
 * strongest evidence (a bounce that changed the work) before the weakest (work that simply had no
 * gate). Categories are emitted in that fixed priority — the same order published as
 * {@link GATE_EVIDENCE_DISTILL_CATEGORIES} — and the whole list is capped.
 */
function projectDistillSignals(input: {
  jobs: readonly LedgerJobView[];
  jobViews: readonly GateEvidenceJob[];
  chains: readonly GateEvidenceReviewChain[];
  ticketEvidence: GateEvidencePacket['ticketEvidence'];
  escalations: readonly GateEvidenceEscalation[];
  orphans: readonly GateEvidenceOrphan[];
}): GateEvidenceSignal[] {
  const { jobs, jobViews, chains, ticketEvidence, escalations, orphans } = input;
  const titleOf = new Map(jobViews.map(job => [job.jobId, job.title]));
  const statusOf = new Map(jobs.map(job => [job.jobId, job.executionStatus]));
  const signals: GateEvidenceSignal[] = [];
  // Every signal states its CATEGORY only; the destination is looked up in the exported
  // `GATE_EVIDENCE_CATEGORY_DEFAULT_TARGET` table, so a category can never be emitted with a target
  // that contradicts the published default mapping.
  const signal = (
    category: DistillCategory,
    signalBody: { jobId: string; summary: string; evidenceRef: string },
  ): GateEvidenceSignal => ({
    category,
    ...signalBody,
    suggestedTarget: GATE_EVIDENCE_CATEGORY_DEFAULT_TARGET[category],
  });

  // 1. A review that bounced the work and then passed is the strongest process evidence there is.
  for (const chain of chains) {
    if (chain.bounceCount === 0) continue;
    const rounds = chain.reviewJobs
      .map(round => `R${round.round} ${round.verdict === 'changes_requested' ? '打回' : round.verdict === 'pass' ? '通过' : '未知'}`)
      .join(' → ');
    signals.push(signal('cr_bounce', {
      jobId: chain.targetJobId,
      summary: scrubClip(`${chain.targetTitle}：审查 ${rounds}`, SIGNAL_SUMMARY_MAX_CHARS),
      evidenceRef: `review:${chain.targetJobId}`,
    }));
  }

  // 2. An open `must` issue is exactly what a QA rule / L1 check should prevent next time.
  for (const issue of ticketEvidence.issues) {
    if (issue.severity !== 'must') continue;
    if (issue.state !== 'open' && issue.state !== 'reopened') continue;
    signals.push(signal('ticket_must', {
      jobId: issue.jobId,
      summary: scrubClip(`${titleOf.get(issue.jobId) ?? issue.jobId}：${issue.where} — ${issue.problem}`, SIGNAL_SUMMARY_MAX_CHARS),
      evidenceRef: `ticket:${issue.jobId}#${issue.id}`,
    }));
  }

  // 3. A refused escalation is a redline a human already drew.
  for (const escalation of escalations) {
    if (escalation.outcome !== 'rejected') continue;
    signals.push(signal('escalation_rejected', {
      jobId: escalation.jobId,
      summary: scrubClip(`${titleOf.get(escalation.jobId) ?? escalation.jobId}：${escalation.kind} 被拒绝${escalation.reason ? ` — ${escalation.reason}` : ''}`,
        SIGNAL_SUMMARY_MAX_CHARS),
      evidenceRef: `process:${escalation.requestId}`,
    }));
  }

  // 4. A failure nobody followed up on is a blind spot worth a solution card.
  const followedUp = new Set<string>();
  for (const job of jobs) {
    const replaced = job.replacesJobRef?.jobId;
    if (replaced) followedUp.add(replaced);
    const parent = job.parentJobRef?.jobId;
    if (parent) followedUp.add(parent);
  }
  for (const orphan of orphans) {
    if (followedUp.has(orphan.jobId)) continue;
    signals.push(signal('orphan_failure', {
      jobId: orphan.jobId,
      summary: scrubClip(`${orphan.title}：${orphan.status}${orphan.failureReason ? ` (${orphan.failureReason})` : ''}`,
        SIGNAL_SUMMARY_MAX_CHARS),
      evidenceRef: `job:${orphan.jobId}`,
    }));
  }

  // 5. An accepted governance proposal is already a decided rule; distillation should carry it over.
  for (const proposal of ticketEvidence.proposals) {
    if (proposal.decision !== 'accepted') continue;
    signals.push(signal('accepted_proposal', {
      jobId: proposal.jobId,
      summary: scrubClip(`${titleOf.get(proposal.jobId) ?? proposal.jobId}：${proposal.kind} — ${proposal.text}`,
        SIGNAL_SUMMARY_MAX_CHARS),
      evidenceRef: `proposal:${proposal.jobId}#${proposal.id}`,
    }));
  }

  // 6. Completed work that passed NO gate at all — the gap a new check should close.
  for (const job of jobViews) {
    if (job.status !== 'completed') continue;
    if (job.gate.status !== 'none') continue;
    if (job.branchKind === 'review') continue;
    if (statusOf.get(job.jobId) !== 'completed') continue;
    signals.push(signal('ungated_work', {
      jobId: job.jobId,
      summary: scrubClip(`${job.title}：完成但无任何门禁证据（attempts=${job.attemptsCount}）`, SIGNAL_SUMMARY_MAX_CHARS),
      evidenceRef: `job:${job.jobId}`,
    }));
  }

  return signals.slice(0, GATE_EVIDENCE_MAX_DISTILL_SIGNALS);
}

/**
 * Project the facts into one bounded, redacted gate-evidence packet.
 *
 * Deterministic: the input arrays' order does not matter (every list is sorted by a documented key),
 * and `collectedAt` is the only value read from the clock — pass `facts.collectedAt` to pin it.
 */
export function buildGateEvidencePacket(facts: GateEvidenceFacts): GateEvidencePacket {
  const jobs = [...facts.jobs].sort(byRecency);
  const jobsById = new Map(jobs.map(job => [job.jobId, job]));
  const linkage = linkReviews(jobs, facts.edges);
  const approvalsByJob = new Map<string, ProcessRequest[]>();
  for (const request of facts.processRequests) {
    const bucket = approvalsByJob.get(request.jobId) ?? [];
    bucket.push(request);
    approvalsByJob.set(request.jobId, bucket);
  }

  const jobViews = jobs.map(job => projectJob({
    job,
    linkage,
    jobsById,
    approvalsByJob,
    tickets: facts.tickets,
  }));
  const emittedJobs = jobViews.slice(0, GATE_EVIDENCE_MAX_JOBS);
  const reviewChains = projectReviewChains({
    jobs, jobsById, linkage, tickets: facts.tickets,
  }).slice(0, GATE_EVIDENCE_MAX_REVIEW_CHAINS);
  const ticketEvidence = projectTicketEvidence({ jobs, tickets: facts.tickets });
  const escalations = projectEscalations(facts.processRequests);
  const orphans = projectOrphans(jobs);
  const questions = projectQuestions(facts.processRequests);
  // The counts are over EVERY question in scope; only the emitted `questions` list is capped.
  const questionRequests = facts.processRequests.filter(request => request.kind === 'question');
  const questionWaits = questionRequests.map(questionWaitMs).filter((value): value is number => value !== undefined);

  const summary: GateEvidenceSummary = {
    totalJobs: jobViews.length,
    gatedJobs: jobViews.filter(job => job.gate.status !== 'none').length,
    ungatedJobs: jobViews.filter(job => job.gate.status === 'none').length,
    passedJobs: jobViews.filter(job => job.gate.status === 'passed').length,
    rejectedJobs: jobViews.filter(job => job.gate.status === 'rejected').length,
    pendingJobs: jobViews.filter(job => job.gate.status === 'pending').length,
    orphanJobs: jobs.filter(job => ORPHAN_STATUSES.has(job.executionStatus)).length,
    totalAttempts: jobViews.reduce((total, job) => total + job.attemptsCount, 0),
    reworkJobs: jobViews.filter(job => job.branchKind === 'rework').length,
    reviewCount: jobViews.filter(job => job.branchKind === 'review').length,
    bounceCount: reviewChains.reduce((total, chain) => total + chain.bounceCount, 0),
    escalationCount: facts.processRequests.length,
    rejectedEscalations: facts.processRequests.filter(request => request.answer?.outcome === 'rejected').length,
    openTicketIssues: ticketEvidence.issues.filter(issue => issue.state === 'open' || issue.state === 'reopened').length,
    acceptedProposals: ticketEvidence.proposals.filter(proposal => proposal.decision === 'accepted').length,
    questionCount: questionRequests.length,
    answeredQuestionCount: questionWaits.length,
    totalQuestionWaitMs: questionWaits.reduce((total, waitMs) => total + waitMs, 0),
  };

  const traceIds = [...new Set(jobs.map(job => job.traceId ?? job.jobId))].sort();

  return {
    schemaVersion: GATE_EVIDENCE_SCHEMA_VERSION,
    collectedAt: facts.collectedAt ?? new Date().toISOString(),
    scope: {
      kind: facts.scope.kind,
      ...(facts.scope.rootJobId ? { rootJobId: facts.scope.rootJobId } : {}),
      ...(facts.scope.rootSessionId ? { rootSessionId: facts.scope.rootSessionId } : {}),
      traceIds,
    },
    summary,
    jobs: emittedJobs,
    // CR-S1: unlisted = (scanned − listed) + rows the caller's own scan cap never materialized.
    truncatedJobs: Math.max(0, jobViews.length - emittedJobs.length) + Math.max(0, Math.trunc(facts.scanTruncatedJobs ?? 0)),
    reviewChains,
    ticketEvidence,
    escalations,
    orphans,
    questions,
    ...(facts.trajectoryDelegations
      ? { trajectoryJoin: projectTrajectoryJoin({ delegations: facts.trajectoryDelegations, jobs }) }
      : {}),
    distillSignals: projectDistillSignals({
      jobs, jobViews, chains: reviewChains, ticketEvidence, escalations, orphans,
    }),
  };
}

// -------------------------------------------------------------------------------------------------
// Human-readable form
// -------------------------------------------------------------------------------------------------

/** Cut `text` to at most `maxBytes` UTF-8 bytes WITHOUT splitting a code point. */
function truncateToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  // Binary-search the longest code-point prefix that fits; deterministic and O(log n) slices.
  const points = Array.from(text);
  let low = 0;
  let high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(points.slice(0, mid).join(''), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return { text: points.slice(0, low).join(''), truncated: true };
}

const VERDICT_LABEL: Record<ReviewVerdict, string> = {
  pass: 'PASS',
  changes_requested: 'CHANGES_REQUESTED',
  unknown: 'unknown',
};

/**
 * Render one packet as compact Markdown a person or a distiller can read directly.
 *
 * Hard-capped at {@link GATE_EVIDENCE_MARKDOWN_MAX_BYTES}; when the cap is hit the output SAYS SO
 * instead of silently losing the tail.
 */
export function formatGateEvidenceMarkdown(packet: GateEvidencePacket): string {
  const lines: string[] = [];
  const scopeLabel = packet.scope.kind === 'job'
    ? `job \`${packet.scope.rootJobId ?? '(unknown)'}\``
    : `session \`${packet.scope.rootSessionId ?? '(unknown)'}\``;
  lines.push('# 门禁证据包 (gate evidence)', '');
  lines.push(`- 采集范围：${scopeLabel}`);
  lines.push(`- 采集时间：${packet.collectedAt}`);
  lines.push(`- schemaVersion：${packet.schemaVersion}`);
  if (packet.scope.traceIds.length > 0) {
    lines.push(`- trace：${packet.scope.traceIds.map(id => `\`${id}\``).join('、')}`);
  }
  lines.push('');

  const s = packet.summary;
  lines.push('## 汇总', '');
  lines.push(`- 任务：${s.totalJobs}（有门禁 ${s.gatedJobs} / 无门禁 ${s.ungatedJobs}）`);
  lines.push(`- 门禁结论：通过 ${s.passedJobs} / 打回 ${s.rejectedJobs} / 待定 ${s.pendingJobs}`);
  lines.push(`- 执行轮次合计：${s.totalAttempts}；返工任务：${s.reworkJobs}；审查任务：${s.reviewCount}`);
  lines.push(`- 审查打回次数：${s.bounceCount}；孤儿失败：${s.orphanJobs}`);
  lines.push(`- 提权/审批：${s.escalationCount}（被拒 ${s.rejectedEscalations}）`);
  lines.push(`- 未收敛任务单意见：${s.openTicketIssues}；已接受提案：${s.acceptedProposals}`);
  lines.push('');

  lines.push('## 任务', '');
  if (packet.jobs.length === 0) lines.push('_（无相关任务）_', '');
  for (const job of packet.jobs) {
    const bits = [
      `- \`${job.jobId}\` **${job.title}**`,
      `状态=${job.status}`,
      `分支=${job.branchKind}`,
      `attempts=${job.attemptsCount}`,
      `门禁=${job.gate.status}${job.gate.kinds.length ? `(${job.gate.kinds.join('/')})` : ''}`,
    ];
    if (job.gate.reviewRounds > 0) bits.push(`审查轮=${job.gate.reviewRounds}`);
    if (job.failureReason) bits.push(`失败=${job.failureReason}`);
    lines.push(bits.join(' · '));
    if (job.resultSummary) lines.push(`  - 结果：${job.resultSummary}`);
  }
  if (packet.truncatedJobs > 0) {
    lines.push(`- …还有 ${packet.truncatedJobs} 个任务未列出（已按更新时间保留最新 ${GATE_EVIDENCE_MAX_JOBS} 个；超出采集扫描上限的也计入此处）`);
  }
  lines.push('');

  lines.push('## 审查链', '');
  if (packet.reviewChains.length === 0) lines.push('_（无 review_of 关联）_', '');
  for (const chain of packet.reviewChains) {
    lines.push(`### \`${chain.targetJobId}\` ${chain.targetTitle}`);
    lines.push(`- 最终结论：${VERDICT_LABEL[chain.finalVerdict]}；打回 ${chain.bounceCount} 次`);
    for (const round of chain.reviewJobs) {
      lines.push(`  - R${round.round} \`${round.jobId}\` ${VERDICT_LABEL[round.verdict]}（${round.status}）${round.summary ? `：${round.summary}` : ''}`);
    }
  }
  lines.push('');

  lines.push('## 任务单证据', '');
  lines.push('### 意见', '');
  if (packet.ticketEvidence.issues.length === 0) lines.push('_（无）_');
  for (const issue of packet.ticketEvidence.issues) {
    lines.push(`- [${issue.severity}/${issue.state}] \`${issue.jobId}\` ${issue.id} @${issue.where}：${issue.problem}${issue.suggestion ? ` → ${issue.suggestion}` : ''}`);
  }
  lines.push('', '### 自检（未收敛/有争议）', '');
  if (packet.ticketEvidence.selfChecks.length === 0) lines.push('_（无）_');
  for (const check of packet.ticketEvidence.selfChecks) {
    lines.push(`- [${check.severity}/${check.state}${check.qaVerdict ? `/qa:${check.qaVerdict}` : ''}] \`${check.jobId}\` ${check.id}：${check.rule}`);
  }
  lines.push('', '### 提案', '');
  if (packet.ticketEvidence.proposals.length === 0) lines.push('_（无）_');
  for (const proposal of packet.ticketEvidence.proposals) {
    lines.push(`- [${proposal.kind}/${proposal.decision}] \`${proposal.jobId}\` ${proposal.id}：${proposal.text}`);
  }
  lines.push('');

  lines.push('## 提权与审批', '');
  if (packet.escalations.length === 0) lines.push('_（无）_');
  for (const escalation of packet.escalations) {
    lines.push(`- \`${escalation.requestId}\` \`${escalation.jobId}\` ${escalation.kind}/${escalation.status}${escalation.outcome ? ` → ${escalation.outcome}` : ''}${escalation.reason ? `：${escalation.reason}` : ''}`);
  }
  lines.push('');

  // P0.5 §5.4: questions and the human time they cost. Rendered only when there is at least one.
  if (s.questionCount > 0) {
    lines.push('## 提问与人工等待', '');
    lines.push(`- 提问：${s.questionCount}（已回答 ${s.answeredQuestionCount}；累计人工等待 ${Math.round(s.totalQuestionWaitMs / 1000)}s）`);
    for (const question of packet.questions) {
      const waited = question.waitMs === undefined ? '' : ` · 等待 ${Math.round(question.waitMs / 1000)}s`;
      const decided = [question.outcome, question.decidedByKind ? `by ${question.decidedByKind}` : ''].filter(Boolean).join(' ');
      lines.push(`- \`${question.requestId}\` \`${question.jobId}\` ${question.status}${decided ? ` → ${decided}` : ''}${waited}：${question.questionSummary}`);
    }
    if (s.questionCount > packet.questions.length) {
      lines.push(`- …还有 ${s.questionCount - packet.questions.length} 条提问未列出（按创建时间保留最新 ${GATE_EVIDENCE_MAX_QUESTIONS} 条）`);
    }
    lines.push('');
  }

  lines.push('## 孤儿失败', '');
  if (packet.orphans.length === 0) lines.push('_（无）_');
  for (const orphan of packet.orphans) {
    lines.push(`- \`${orphan.jobId}\` **${orphan.title}** ${orphan.status}${orphan.failureReason ? ` (${orphan.failureReason})` : ''} · attempts=${orphan.attemptsCount}`);
  }
  lines.push('');

  if (packet.trajectoryJoin) {
    const join = packet.trajectoryJoin;
    lines.push('## 轨迹对账', '');
    lines.push(`- 轨迹中的委派记录：${join.trajectoryDelegationCount}；与账本匹配：${join.matchedLedgerJobs}`);
    if (join.unmatchedDelegationJobIds.length) lines.push(`- 账本缺失的委派：${join.unmatchedDelegationJobIds.join('、')}`);
    if (join.missingFromTrajectoryJobIds.length) lines.push(`- 轨迹未提及的任务：${join.missingFromTrajectoryJobIds.join('、')}`);
    lines.push('');
  }

  lines.push('## 蒸馏信号（按价值排序）', '');
  if (packet.distillSignals.length === 0) lines.push('_（无）_');
  for (const signal of packet.distillSignals) {
    lines.push(`- [${signal.category} → ${signal.suggestedTarget}] ${signal.summary}（${signal.evidenceRef}）`);
  }
  lines.push('');

  const rendered = lines.join('\n');
  // The truncation notice is PART of the hard cap: reserve its bytes up front so the returned string
  // can never exceed the documented ceiling, note included.
  const note = `\n\n> ⚠️ 已截断：门禁证据 Markdown 超过 ${GATE_EVIDENCE_MARKDOWN_MAX_BYTES} 字节上限，完整内容请读取 gate-evidence.json。\n`;
  const full = truncateToBytes(rendered, GATE_EVIDENCE_MARKDOWN_MAX_BYTES);
  if (!full.truncated) return full.text;
  const budget = Math.max(0, GATE_EVIDENCE_MARKDOWN_MAX_BYTES - Buffer.byteLength(note, 'utf8'));
  return `${truncateToBytes(rendered, budget).text}${note}`;
}
