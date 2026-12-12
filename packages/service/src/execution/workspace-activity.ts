/** Read-only workspace activity and the persistent three-way residency decision. */
import { resolveCanonicalWorkspace } from './session-timeline.js';

export const WORKSPACE_DECISION_CHOICES = ['promote', 'stage1-template', 'ignore'] as const;
export type WorkspaceDecisionChoice = typeof WORKSPACE_DECISION_CHOICES[number];
export const DEFAULT_DEVICE_ID = 'local';
export const DEFAULT_ARCHIVE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_SENTINEL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SENTINEL_HITS = 3;
const KEY_SEPARATOR = '\u001f';

export interface WorkspaceHit { at: string; jobId: string }
export interface WorkspaceDecision {
  decisionId: string;
  deviceId: string;
  cwd: string;
  key: string;
  status: 'pending' | 'decided';
  choice?: WorkspaceDecisionChoice;
  silenceUntil?: string;
  note?: string;
  createdAt: string;
  decidedAt?: string;
  decidedBy?: { kind: 'person'; id: string; via: 'page' | 'relay' };
  triggerJobIds: string[];
}
export interface WorkspaceActivityState {
  hits: Record<string, WorkspaceHit[]>;
  decisions: WorkspaceDecision[];
}
export interface WorkspaceActivitySettings {
  deviceId: string;
  archiveAfterMs: number;
  sentinelWindowMs: number;
  sentinelHits: number;
  residentCwds: string[];
}

export function activityKey(deviceId: string, cwd: string): string {
  return `${deviceId}${KEY_SEPARATOR}${cwd}`;
}

export function canonicalWorkspacePath(cwd: string): string {
  return resolveCanonicalWorkspace(cwd).workspacePath;
}

export function emptyWorkspaceActivity(): WorkspaceActivityState {
  return { hits: {}, decisions: [] };
}

function residentSet(settings: WorkspaceActivitySettings): Set<string> {
  return new Set(settings.residentCwds.map(cwd => canonicalWorkspacePath(cwd)));
}

function silenced(decisions: readonly WorkspaceDecision[], key: string, now: number): boolean {
  return decisions.some(decision => decision.key === key && decision.status === 'decided'
    && decision.choice === 'ignore' && decision.silenceUntil !== undefined && Date.parse(decision.silenceUntil) > now);
}

/** Record one new dispatch. Resident workspaces and an active ignore window never open a decision. */
export function observeWorkspaceDispatch(state: WorkspaceActivityState, settings: WorkspaceActivitySettings, input: {
  cwd: string; jobId: string; at: string; decisionId: string;
}): { state: WorkspaceActivityState; opened?: WorkspaceDecision } {
  const cwd = canonicalWorkspacePath(input.cwd);
  const key = activityKey(settings.deviceId, cwd);
  const atMs = Date.parse(input.at);
  if (!Number.isFinite(atMs)) return { state };
  if (residentSet(settings).has(cwd) || silenced(state.decisions, key, atMs)) return { state };
  const windowStart = atMs - settings.sentinelWindowMs;
  const prior = (state.hits[key] ?? []).filter(hit => Date.parse(hit.at) >= windowStart && hit.jobId !== input.jobId);
  const hits = [...prior, { at: input.at, jobId: input.jobId }];
  const next: WorkspaceActivityState = { hits: { ...state.hits, [key]: hits }, decisions: state.decisions };
  const pending = next.decisions.some(decision => decision.key === key && decision.status === 'pending');
  if (pending || hits.length < settings.sentinelHits) return { state: next };
  const opened: WorkspaceDecision = {
    decisionId: input.decisionId, deviceId: settings.deviceId, cwd, key, status: 'pending',
    createdAt: input.at, triggerJobIds: hits.slice(-settings.sentinelHits).map(hit => hit.jobId),
  };
  next.decisions = [...next.decisions, opened];
  return { state: next, opened };
}

export function projectWorkspaceActivity(input: {
  settings: WorkspaceActivitySettings;
  jobs: ReadonlyArray<{ cwd?: string; updatedAt?: string }>;
  residentCwds: readonly string[];
  cwd?: string;
  now: number;
  archiveAfterMs?: number;
}): { deviceId: string; archiveAfterMs: number; items: Array<{
  key: string; deviceId: string; cwd: string; lastActivatedAt: string | null; archived: boolean;
}> } {
  const deviceId = input.settings.deviceId;
  const archiveAfterMs = input.archiveAfterMs ?? input.settings.archiveAfterMs;
  const filter = input.cwd ? canonicalWorkspacePath(input.cwd) : undefined;
  const last = new Map<string, number>();
  for (const job of input.jobs) {
    if (!job.cwd || !job.updatedAt) continue;
    const cwd = canonicalWorkspacePath(job.cwd);
    if (filter && cwd !== filter) continue;
    const at = Date.parse(job.updatedAt);
    if (!Number.isFinite(at)) continue;
    last.set(cwd, Math.max(last.get(cwd) ?? 0, at));
  }
  const residents = new Set(input.residentCwds.map(cwd => canonicalWorkspacePath(cwd)));
  for (const cwd of residents) if (!filter || cwd === filter) last.set(cwd, last.get(cwd) ?? Number.NaN);
  const items = [...last.entries()].filter(([cwd]) => !filter || cwd === filter).map(([cwd, at]) => {
    const stale = !Number.isFinite(at) || input.now - at >= archiveAfterMs;
    return {
      key: activityKey(deviceId, cwd), deviceId, cwd,
      lastActivatedAt: Number.isFinite(at) ? new Date(at).toISOString() : null,
      archived: residents.has(cwd) && stale,
    };
  }).sort((a, b) => a.cwd < b.cwd ? -1 : a.cwd > b.cwd ? 1 : 0);
  return { deviceId, archiveAfterMs, items };
}

export function decideWorkspace(state: WorkspaceActivityState, input: {
  decisionId: string;
  choice: WorkspaceDecisionChoice;
  silenceMs?: number;
  note?: string;
  now: string;
  decidedBy: { kind: 'person'; id: string; via: 'page' | 'relay' };
}): WorkspaceDecision {
  const decision = state.decisions.find(item => item.decisionId === input.decisionId);
  if (!decision) throw Object.assign(new Error('No workspace decision'), { status: 404 });
  if (input.choice === 'ignore') {
    if (!Number.isSafeInteger(input.silenceMs) || input.silenceMs! <= 0 || input.silenceMs! > 366 * 24 * 60 * 60 * 1000) {
      throw Object.assign(new Error('ignore requires silenceMs within 366 days'), { status: 400 });
    }
  } else if (input.silenceMs !== undefined) {
    throw Object.assign(new Error('silenceMs is only valid for ignore'), { status: 400 });
  }
  const silenceUntil = input.choice === 'ignore' ? new Date(Date.parse(input.now) + input.silenceMs!).toISOString() : undefined;
  if (decision.status === 'decided') {
    if (decision.choice === input.choice) return decision;
    throw Object.assign(new Error('Workspace decision already has a different choice'), { status: 409 });
  }
  decision.status = 'decided';
  decision.choice = input.choice;
  if (silenceUntil) decision.silenceUntil = silenceUntil;
  if (input.note) decision.note = input.note;
  decision.decidedAt = input.now;
  decision.decidedBy = input.decidedBy;
  return decision;
}
