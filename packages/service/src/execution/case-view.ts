/**
 * What one thing looks like on the workbench page.
 *
 * The page projects the ledger: it draws the edges that happened, the proposals that are open, and the conventions
 * that are still waiting for their condition. It never invents an endpoint, and it never decides anything.
 */
import type { LedgerActor, LedgerJob, LedgerState } from './ledger.js';
import type { Handoff, HandoffConvention, HandoffStatus, HandoffWhen, HandoffSnapshot } from './handoff.js';
import type { CaseFact, CaseReceipt } from './externals.js';
import type { AcpTaskDetail, AcpTaskSummary, WorkbenchSnapshot, WorkbenchSource } from './workbench.js';
import { legalNextForJob, projectWorkbenchSummaries, projectSummariesFromIndex, indexWorkbenchSource, projectTaskArtifacts } from './workbench.js';
import { projectApprovals, type ApprovalItem, type ApprovalStepGate } from './approvals-view.js';
import type { ProposalKind } from './ticket.js';

export interface WorkbenchCaseSummary {
  caseId: string;
  originSessionId: string;
  goal: string;
  title?: string;
  createdAt: string;
  createdBy?: LedgerActor;
  updatedAt: string;
  /** True when the case is projected from older jobs that only carried a case id. */
  legacy?: boolean;
  taskCount: number;
  /** How many things on this case wait for a person. */
  pendingCount: number;
  artifactSpace?: string;
  lastActivityAt: string;
}

export interface WorkbenchCaseEdge {
  handoffId: string;
  fromJobId: string;
  fromAttemptId: string;
  toTargetId: string;
  purpose: string;
  status: HandoffStatus;
  /** True once the edge really happened; a proposal is drawn dashed and names no destination job. */
  happened: boolean;
  artifactRevision: string;
  artifactDigest: string;
  reason: string;
  note?: string;
  decidedBy?: LedgerActor;
  childJobId?: string;
  snapshots?: HandoffSnapshot[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkbenchCaseConvention {
  conventionId: string;
  fromPurpose?: string;
  fromTargetId?: string;
  toTargetId: string;
  toPurpose: string;
  when: HandoffWhen;
  requireHuman: boolean;
  /** True when the condition already holds for the case's current job. */
  achieved: boolean;
  condition?: { metric: string; operator: string; value: number };
  recordedAt: string;
}

export interface WorkbenchCaseArtifact {
  revision: string;
  digest?: string;
  jobId: string;
  artifacts: unknown[];
}

export interface WorkbenchInboxItem {
  kind: 'review' | 'process_request' | 'handoff' | 'proposal' | 'step_gate';
  id: string;
  caseId?: string;
  jobId: string;
  title: string;
  summary: string;
  revision?: string;
  digest?: string;
  createdAt: string;
  /** True when the person on this page may answer it. */
  canDecide: boolean;
  channel?: 'trial' | 'formal' | 'standalone';
  proposalId?: string;
  proposalKind?: ProposalKind;
  text?: string;
  evidence?: string;
  roleId?: string;
  /** Present only on a `step_gate` item: the step-level facts needed to release or recover one step. */
  stepGate?: ApprovalStepGate;
}

export interface WorkbenchCaseDetail extends WorkbenchCaseSummary {
  tasks: AcpTaskSummary[];
  edges: WorkbenchCaseEdge[];
  conventions: WorkbenchCaseConvention[];
  artifacts: WorkbenchCaseArtifact[];
  receipts: CaseReceipt[];
  facts: CaseFact[];
  inbox: WorkbenchInboxItem[];
}

export interface WorkbenchCaseList {
  items: WorkbenchCaseSummary[];
  total: number;
  counts: { all: number; pending: number };
}

const terminal = new Set(['completed', 'failed', 'canceled', 'rejected']);

function caseKey(originSessionId: string, caseId: string): string { return `${originSessionId}\u0000${caseId}`; }

function edgeOf(handoff: Handoff): WorkbenchCaseEdge {
  return { handoffId: handoff.handoffId, fromJobId: handoff.fromJobId, fromAttemptId: handoff.fromAttemptId,
    toTargetId: handoff.toTargetId, purpose: handoff.purpose, status: handoff.status,
    happened: handoff.status === 'taken', artifactRevision: handoff.artifactRevision, artifactDigest: handoff.artifactDigest,
    reason: handoff.reason, ...(handoff.note ? { note: handoff.note } : {}), ...(handoff.decidedBy ? { decidedBy: handoff.decidedBy } : {}),
    ...(handoff.childJobId ? { childJobId: handoff.childJobId } : {}), ...(handoff.snapshots ? { snapshots: handoff.snapshots } : {}),
    createdAt: handoff.createdAt, updatedAt: handoff.updatedAt };
}

type CaseSeed = { caseId: string; originSessionId: string; goal: string; title?: string; createdAt: string; createdBy?: LedgerActor; updatedAt: string; legacy?: boolean };

interface CaseContext {
  source: WorkbenchSource;
  ledger: LedgerState;
  actorId: string;
  /** The already projected, order-preserved task summaries this scope can see (e.g. a snapshot's `tasks`). */
  tasks: AcpTaskSummary[];
  records: Map<string, CaseSeed>;
  jobsByCase: Map<string, LedgerJob[]>;
}

/** Group the visible jobs by (origin, case) and materialise each case's record, opened cases first. */
function buildCaseContext(source: WorkbenchSource, visibleTasks: AcpTaskSummary[]): CaseContext {
  const { ledger, actorId } = source;
  const allowed = source.allowedOrigins ? new Set(source.allowedOrigins) : undefined;
  const jobsByCase = new Map<string, LedgerJob[]>();
  for (const job of Object.values(ledger.jobs)) {
    if (!job.caseId) continue;
    if (allowed && !allowed.has(job.originSessionId)) continue;
    const key = caseKey(job.originSessionId, job.caseId);
    const list = jobsByCase.get(key);
    if (list) list.push(job); else jobsByCase.set(key, [job]);
  }
  const opened = Object.values(ledger.cases ?? {});
  const records = new Map<string, CaseSeed>();
  for (const record of opened) {
    if (allowed && !allowed.has(record.originSessionId)) continue;
    records.set(caseKey(record.originSessionId, record.caseId), { ...record });
  }
  for (const [key, jobs] of jobsByCase) {
    if (records.has(key)) continue;
    const oldest = jobs.reduce((first, job) => ((first.createdAt ?? '') <= (job.createdAt ?? '') ? first : job));
    records.set(key, { caseId: oldest.caseId!, originSessionId: oldest.originSessionId, goal: oldest.title ?? '',
      createdAt: oldest.createdAt ?? new Date(0).toISOString(), updatedAt: oldest.updatedAt, legacy: true });
  }
  return { source, ledger, actorId, tasks: visibleTasks, records, jobsByCase };
}

interface CaseBase {
  summary: WorkbenchCaseSummary;
  record: CaseSeed;
  jobs: LedgerJob[];
  jobIds: Set<string>;
  tasks: AcpTaskSummary[];
  edges: WorkbenchCaseEdge[];
  inbox: WorkbenchInboxItem[];
}

/** The case row (list item) plus the pieces a detail needs — computed once, linearly. */
function buildCaseBase(ctx: CaseContext, record: CaseSeed, key: string): CaseBase {
  const { source, ledger, actorId } = ctx;
  const jobs = ctx.jobsByCase.get(key) ?? [];
  const jobIds = new Set(jobs.map(job => job.jobId));
  const tasks = ctx.tasks.filter(task => jobIds.has(task.jobId));
  const edges = (ledger.handoffs ?? []).filter(handoff => handoff.caseId === record.caseId
    && handoff.fromJobId && jobIds.has(handoff.fromJobId)).map(edgeOf);
  const space = (ledger.artifactSpaces ?? []).find(item => item.originSessionId === record.originSessionId && item.caseId === record.caseId);
  const inbox = inboxFor(source, record.caseId, jobIds, actorId);
  const lastActivityAt = [...edges.map(edge => edge.updatedAt), ...tasks.map(task => task.updatedAt), record.updatedAt]
    .filter(Boolean).sort().at(-1) ?? record.updatedAt;
  const summary: WorkbenchCaseSummary = { caseId: record.caseId, originSessionId: record.originSessionId, goal: record.goal,
    ...(record.title ? { title: record.title } : {}), createdAt: record.createdAt, updatedAt: record.updatedAt,
    ...(record.createdBy ? { createdBy: record.createdBy } : {}), ...(record.legacy ? { legacy: true } : {}),
    taskCount: tasks.length, pendingCount: inbox.filter(item => item.canDecide).length,
    ...(space ? { artifactSpace: space.root } : {}), lastActivityAt };
  return { summary, record, jobs, jobIds, tasks, edges, inbox };
}

/** Turn a case base into the full detail, computing conventions and artifacts on demand. */
function buildCaseDetail(base: CaseBase, ctx: CaseContext, artifactsFor: (jobId: string) => AcpTaskDetail['artifacts']): WorkbenchCaseDetail {
  const { ledger } = ctx;
  const { record, jobs } = base;
  const conventions: WorkbenchCaseConvention[] = (ledger.conventions ?? [])
    .filter(rule => rule.originSessionId === record.originSessionId && rule.caseId === record.caseId)
    .map(rule => {
      const target = jobs.map(job => legalNextForJob(ledger, job).find(item => item.conventionId === rule.conventionId)).find(Boolean);
      return { conventionId: rule.conventionId, ...(rule.fromPurpose ? { fromPurpose: rule.fromPurpose } : {}),
        ...(rule.fromTargetId ? { fromTargetId: rule.fromTargetId } : {}), toTargetId: rule.toTargetId, toPurpose: rule.toPurpose,
        when: rule.when, requireHuman: rule.requireHuman, achieved: Boolean(target?.achieved),
        ...(rule.condition ? { condition: rule.condition } : {}), recordedAt: rule.recordedAt };
    });
  const artifacts: WorkbenchCaseArtifact[] = [];
  for (const task of base.tasks) {
    for (const entry of artifactsFor(task.jobId)) {
      artifacts.push({ revision: entry.revision, ...(entry.digest ? { digest: entry.digest } : {}), jobId: task.jobId, artifacts: entry.artifacts });
    }
  }
  const receipts = (ledger.receipts ?? []).filter(item => item.originSessionId === record.originSessionId && item.caseId === record.caseId);
  const facts = (ledger.facts ?? []).filter(item => item.originSessionId === record.originSessionId && item.caseId === record.caseId);
  return { ...base.summary, tasks: base.tasks, edges: base.edges, conventions, artifacts, receipts, facts, inbox: base.inbox };
}

function inboxItem(item: ApprovalItem): WorkbenchInboxItem {
  return { kind: item.kind, id: item.kind === 'proposal' ? item.proposalId ?? item.id : item.id, caseId: item.caseId, jobId: item.jobId,
    title: item.title, summary: item.summary, createdAt: item.createdAt, canDecide: item.canDecide, channel: item.channel,
    ...(item.revision ? { revision: item.revision } : {}), ...(item.digest ? { digest: item.digest } : {}),
    ...(item.proposalId ? { proposalId: item.proposalId } : {}), ...(item.proposalKind ? { proposalKind: item.proposalKind } : {}),
    ...(item.text ? { text: item.text } : {}), ...(item.evidence ? { evidence: item.evidence } : {}), ...(item.roleId ? { roleId: item.roleId } : {}),
    ...(item.kind === 'step_gate' && item.stepGate ? { stepGate: item.stepGate } : {}) };
}

/** The same four gates as the approvals tab, limited to this case, newest first. */
function inboxFor(source: WorkbenchSource, caseId: string, jobIds: Set<string>, _actorId: string): WorkbenchInboxItem[] {
  return projectApprovals(source, { jobIds, caseId }).items.map(inboxItem).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Every case this scope can see, opened ones and the compatibility projections of older jobs. */
export function workbenchCases(source: WorkbenchSource, snapshot: WorkbenchSnapshot): { list: WorkbenchCaseList; details: Record<string, WorkbenchCaseDetail> } {
  const ctx = buildCaseContext(source, snapshot.tasks);
  const details: Record<string, WorkbenchCaseDetail> = {};
  const items: WorkbenchCaseSummary[] = [];
  for (const [key, record] of ctx.records) {
    const base = buildCaseBase(ctx, record, key);
    items.push(base.summary);
    details[key] = buildCaseDetail(base, ctx, jobId => snapshot.details[jobId]?.artifacts ?? []);
  }
  items.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  const list: WorkbenchCaseList = { items, total: items.length, counts: { all: items.length, pending: items.filter(item => item.pendingCount > 0).length } };
  return { list, details };
}

/** The case list, projected from the ledger directly — no full workbench snapshot, no per-task details. */
export function projectWorkbenchCaseList(source: WorkbenchSource): WorkbenchCaseList {
  const index = indexWorkbenchSource(source);
  const ctx = buildCaseContext(source, projectSummariesFromIndex(source, index));
  const items: WorkbenchCaseSummary[] = [];
  for (const [key, record] of ctx.records) items.push(buildCaseBase(ctx, record, key).summary);
  items.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  return { items, total: items.length, counts: { all: items.length, pending: items.filter(item => item.pendingCount > 0).length } };
}

/** One case's full detail, projected from the ledger directly — artifacts only for this case's own tasks. */
export function projectWorkbenchCase(source: WorkbenchSource, caseId: string, originSessionId?: string): WorkbenchCaseDetail {
  const index = indexWorkbenchSource(source);
  const ctx = buildCaseContext(source, projectSummariesFromIndex(source, index));
  let foundKey: string | undefined, record: CaseSeed | undefined;
  const exact = originSessionId ? caseKey(originSessionId, caseId) : undefined;
  if (exact && ctx.records.has(exact)) { foundKey = exact; record = ctx.records.get(exact); }
  else {
    for (const [key, value] of ctx.records) {
      if (value.caseId === caseId && (!originSessionId || value.originSessionId === originSessionId)) { foundKey = key; record = value; break; }
    }
  }
  if (!foundKey || !record) throw new Error('Case not found in authorized scope');
  return buildCaseDetail(buildCaseBase(ctx, record, foundKey), ctx, jobId => projectTaskArtifacts(source, jobId, index));
}

/** One case, or nothing when this scope cannot see it. */
export function getWorkbenchCase(details: Record<string, WorkbenchCaseDetail>, originSessionId: string, caseId: string): WorkbenchCaseDetail {
  const detail = details[caseKey(originSessionId, caseId)];
  if (!detail) throw new Error('Case not found in authorized scope');
  return structuredClone(detail);
}

/** The case a job belongs to, in the same scope. */
export function caseOfJob(details: Record<string, WorkbenchCaseDetail>, originSessionId: string, jobId: string): WorkbenchCaseDetail | undefined {
  return Object.values(details).find(detail => detail.originSessionId === originSessionId && detail.tasks.some(task => task.jobId === jobId));
}

export { terminal as terminalStatuses };
