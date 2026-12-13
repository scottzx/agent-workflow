/** Compact birth memory and atomic-task health signals. Neither path writes roles, prompts, or model config. */
import { canonicalWorkspacePath } from './workspace-activity.js';

export const BIRTH_ITEM_MAX_BYTES = 1024;
export const DEFAULT_DOWNGRADE_AFTER_FIRST_PASS = 5;
const SECRET = /(api[_-]?key|secret|password|bearer\s+[a-z0-9._~+/-]+=*|sk-[a-z0-9]{8,}|token\s*[:=])/i;

export interface BirthArtifact { name: string; sha256?: string }
export interface BirthItem {
  jobId: string;
  title: string;
  traceId: string;
  resultDigest: string | null;
  artifacts: BirthArtifact[];
  completedAt: string;
}
export interface TaskHealthRecord {
  atomicTaskId: string;
  cwd: string;
  key: string;
  firstPass: number;
  consecutiveFailures: number;
  updatedAt: string;
}
export interface TaskHealthState {
  records: Record<string, TaskHealthRecord>;
  observedAttempts: Record<string, { passed: boolean }>;
}
export type TaskHealthSuggestion = 'revert-to-stage0' | 'downgrade-candidate';

export function emptyTaskHealth(): TaskHealthState {
  return { records: {}, observedAttempts: {} };
}

export function taskHealthKey(atomicTaskId: string, cwd: string): string {
  return `${atomicTaskId}\u001f${canonicalWorkspacePath(cwd)}`;
}

function cleanText(value: string, max: number): string {
  const text = SECRET.test(value) ? '[redacted]' : value;
  return text.length > max ? text.slice(0, max) : text;
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function compactBirthItem(input: {
  jobId: string;
  title?: string;
  traceId?: string;
  resultDigest?: string;
  completedAt: string;
  artifacts?: unknown[];
}): BirthItem {
  const artifacts: BirthArtifact[] = [];
  for (const raw of input.artifacts ?? []) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as { name?: unknown; sha256?: unknown };
    if (typeof record.name !== 'string' || !record.name.trim()) continue;
    const artifact: BirthArtifact = { name: cleanText(record.name, 80) };
    if (typeof record.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(record.sha256)) artifact.sha256 = record.sha256.toLowerCase();
    artifacts.push(artifact);
    if (artifacts.length === 8) break;
  }
  const item: BirthItem = {
    jobId: input.jobId,
    title: cleanText(input.title?.trim() || input.jobId, 180),
    traceId: cleanText(input.traceId?.trim() || input.jobId, 180),
    resultDigest: typeof input.resultDigest === 'string' && /^[a-f0-9]{64}$/i.test(input.resultDigest) ? input.resultDigest.toLowerCase() : null,
    artifacts,
    completedAt: input.completedAt,
  };
  while (byteLength(item) > BIRTH_ITEM_MAX_BYTES && item.artifacts.length) item.artifacts.pop();
  while (byteLength(item) > BIRTH_ITEM_MAX_BYTES && item.title.length > 16) item.title = item.title.slice(0, item.title.length - 16);
  return item;
}

export function projectBirth(input: {
  cwd: string;
  limit: number;
  jobs: ReadonlyArray<{ jobId: string; cwd?: string; executionStatus: string; updatedAt?: string; title?: string; traceId?: string; resultDigest?: string; artifacts?: unknown[] }>;
}): { cwd: string; items: BirthItem[] } {
  const canonical = canonicalWorkspacePath(input.cwd);
  const items = input.jobs
    .filter(job => job.executionStatus === 'completed' && job.cwd && canonicalWorkspacePath(job.cwd) === canonical)
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
    .slice(0, Math.min(4, Math.max(1, input.limit)))
    .map(job => compactBirthItem({
      jobId: job.jobId, ...(job.title ? { title: job.title } : {}), ...(job.traceId ? { traceId: job.traceId } : {}),
      ...(job.resultDigest ? { resultDigest: job.resultDigest } : {}), completedAt: job.updatedAt ?? new Date(0).toISOString(),
      ...(job.artifacts ? { artifacts: job.artifacts } : {}),
    }));
  return { cwd: canonical, items };
}

export function observeTaskHealth(state: TaskHealthState, input: {
  attemptId: string;
  atomicTaskId: string;
  cwd: string;
  passed: boolean;
  at: string;
  downgradeAfterFirstPass: number;
}): { state: TaskHealthState; suggestion?: TaskHealthSuggestion; record: TaskHealthRecord } {
  if (state.observedAttempts[input.attemptId]) {
    const key = taskHealthKey(input.atomicTaskId, input.cwd);
    return { state, record: state.records[key] ?? { atomicTaskId: input.atomicTaskId, cwd: canonicalWorkspacePath(input.cwd), key, firstPass: 0, consecutiveFailures: 0, updatedAt: input.at } };
  }
  const cwd = canonicalWorkspacePath(input.cwd);
  const key = taskHealthKey(input.atomicTaskId, cwd);
  const prior = state.records[key] ?? { atomicTaskId: input.atomicTaskId, cwd, key, firstPass: 0, consecutiveFailures: 0, updatedAt: input.at };
  const record: TaskHealthRecord = input.passed
    ? { ...prior, cwd, firstPass: prior.firstPass + 1, consecutiveFailures: 0, updatedAt: input.at }
    : { ...prior, cwd, firstPass: 0, consecutiveFailures: prior.consecutiveFailures + 1, updatedAt: input.at };
  const suggestion: TaskHealthSuggestion | undefined = !input.passed && record.consecutiveFailures >= 2
    ? 'revert-to-stage0'
    : input.passed && record.firstPass === input.downgradeAfterFirstPass ? 'downgrade-candidate' : undefined;
  return {
    state: { records: { ...state.records, [key]: record }, observedAttempts: { ...state.observedAttempts, [input.attemptId]: { passed: input.passed } } },
    ...(suggestion ? { suggestion } : {}),
    record,
  };
}
