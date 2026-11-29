/**
 * The persistent evolution backlog under `docs/solutions/backlog.jsonl`.
 *
 * One backlog entry is one line of JSON: a scheduled system change that is not a constraint yet, kept away
 * from the experience cards so `compileKnowledgeIndex` / `learnings_lookup` never recall it as a rule.
 * Every write validates the whole file and replaces it atomically, so a bad line can never be appended
 * silently: a later read either sees the previous complete file or the next one, never a torn mixture.
 *
 * Two rows about the same thing must not multiply: `sourceRef` is the idempotency key. Settling one
 * accepted ticket proposal twice (`ticket:<jobId>:<proposalId>`) returns the row it already wrote.
 */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { ProposalKind, TicketProposal } from '../execution/ticket.js';

export const BACKLOG_KINDS = ['feature', 'harden_check', 'fix', 'governance', 'proposal', 'refactor', 'docs'] as const;
export const BACKLOG_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const;
export const BACKLOG_STATUSES = ['open', 'in_progress', 'done', 'dropped'] as const;
export type BacklogKind = (typeof BACKLOG_KINDS)[number];
export type BacklogPriority = (typeof BACKLOG_PRIORITIES)[number];
export type BacklogStatus = (typeof BACKLOG_STATUSES)[number];

/** An instant an outside reader can compare: a date, a time, seconds and an explicit `Z` or offset. */
const ISO_8601_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** A role id names one directory under `.1agents/roles`, so no separator or leading dot may appear in it. */
const SAFE_ROLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isSafeBacklogRoleId(value: string | undefined): value is string {
  return typeof value === 'string' && SAFE_ROLE_ID.test(value.trim());
}

const BACKLOG_ID = /^BL-\d{3,}$/;
const MERGE_COMMIT = /^[0-9a-f]{7,64}$/i;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 5_000;
const inProcessLocks = new Map<string, Promise<void>>();

const instantSchema = z.string().trim()
  .regex(ISO_8601_INSTANT, 'must be an ISO-8601 instant ending in Z or a numeric offset')
  .refine(value => !Number.isNaN(Date.parse(value)), 'must be a real calendar instant');

/**
 * One backlog line. Strict: a field nobody knows about is a mistake, not something to preserve,
 * because the next rewrite would drop it anyway. The key order is the order of the existing file,
 * so rewriting an untouched backlog leaves its bytes as they were.
 */
export const backlogEntrySchema = z.object({
  id: z.string().trim().regex(BACKLOG_ID, 'id must look like BL-007'),
  title: z.string().trim().min(1).max(500),
  kind: z.enum(BACKLOG_KINDS),
  layer: z.string().trim().min(1).max(64),
  priority: z.enum(BACKLOG_PRIORITIES),
  status: z.enum(BACKLOG_STATUSES),
  source: z.string().trim().min(1).max(500),
  createdAt: instantSchema,
  acceptance: z.string().trim().min(1).max(2000),
  /** The role a companion evolver reads the backlog for, when the row belongs to one role. */
  roleId: z.string().trim().regex(SAFE_ROLE_ID, 'roleId must be one directory name under .1agents/roles').optional(),
  /** Idempotency key: writing the same source again returns the row instead of adding a second one. */
  sourceRef: z.string().trim().min(1).max(500).optional(),
  updatedAt: instantSchema.optional(),
  linkedPr: z.number().int().positive().optional(),
  mergeCommit: z.string().trim().regex(MERGE_COMMIT, 'mergeCommit must be 7..64 hexadecimal characters').optional(),
  note: z.string().trim().min(1).max(4000).optional(),
}).strict();
export type BacklogEntry = z.infer<typeof backlogEntrySchema>;

export function backlogPath(repoRoot: string): string {
  return path.join(path.resolve(repoRoot), 'docs', 'solutions', 'backlog.jsonl');
}

const describeIssues = (error: z.ZodError): string =>
  error.issues.map(issue => `${issue.path.length ? issue.path.join('.') : '(entry)'}: ${issue.message}`).join('; ');

/** Validate one entry and report every problem in one sentence, so a caller fixes the row in one pass. */
function parseEntry(value: unknown): BacklogEntry {
  const parsed = backlogEntrySchema.safeParse(value);
  if (!parsed.success) throw new Error(`invalid backlog entry (${describeIssues(parsed.error)})`);
  return parsed.data;
}

function optionalEnum<T extends string>(allowed: readonly T[], value: string | undefined, label: string): T | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!(allowed as readonly string[]).includes(trimmed)) throw new Error(`${label} must be one of ${allowed.join('|')}: ${value}`);
  return trimmed as T;
}

function requiredEnum<T extends string>(allowed: readonly T[], value: string | undefined, label: string): T {
  const resolved = optionalEnum(allowed, value, label);
  if (resolved === undefined) throw new Error(`${label} is required`);
  return resolved;
}

/**
 * Read every line of the backlog, fail-closed: one bad line names its own line number instead of
 * disappearing, because a silently dropped row is a scheduled change nobody will ever do.
 */
export async function loadBacklog(repoRoot: string): Promise<BacklogEntry[]> {
  const file = backlogPath(repoRoot);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const label = 'docs/solutions/backlog.jsonl';
  const entries: BacklogEntry[] = [];
  const lines = raw.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new Error(`${label}:${index + 1}: not valid JSON (${(error as Error).message})`);
    }
    const parsed = backlogEntrySchema.safeParse(value);
    if (!parsed.success) throw new Error(`${label}:${index + 1}: ${describeIssues(parsed.error)}`);
    entries.push(parsed.data);
  }
  return entries;
}

export interface BacklogLockOptions {
  /** How long to keep retrying before reporting `timed out waiting for backlog lock`. Defaults to 5s. */
  timeoutMs?: number;
  /** A lock file whose mtime is older than this is left behind by a dead process. Defaults to 30s. */
  staleMs?: number;
}

/**
 * Serialize read-modify-write mutations both within this process (Promise queue) and across
 * processes (`O_CREAT | O_EXCL | O_NOFOLLOW` lock file with bounded retries and stale-lock cleanup).
 *
 * The retry loop is bounded in wall-clock time, not in iterations: the deadline is checked before every
 * retry decision, and only a *successful* `unlink` of a stale lock earns an immediate retry. A lock that
 * cannot be removed (a read-only directory, a directory wearing the lock name) backs off like any other
 * busy lock and then times out, so a stuck lock can never become a 100% CPU spin.
 */
async function withBacklogLock<T>(repoRoot: string, fn: () => Promise<T>, lock: BacklogLockOptions = {}): Promise<T> {
  const timeoutMs = Math.max(0, lock.timeoutMs ?? LOCK_TIMEOUT_MS);
  const staleMs = Math.max(0, lock.staleMs ?? LOCK_STALE_MS);
  const file = backlogPath(repoRoot);
  const directory = path.dirname(file);
  const lockFile = path.join(directory, '.backlog.jsonl.lock');
  const previous = inProcessLocks.get(file) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const current = new Promise<void>(resolve => { releaseQueue = resolve; });
  const tail = previous.then(() => current, () => current);
  inProcessLocks.set(file, tail);
  await previous.catch(() => {});
  let acquired = false;
  try {
    await mkdir(directory, { recursive: true });
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const handle = await open(lockFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { await handle.writeFile(`${process.pid} ${new Date().toISOString()}\n`); } finally { await handle.close(); }
        acquired = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (Date.now() >= deadline) {
          throw new Error(`timed out waiting for backlog lock ${lockFile}`);
        }
        const info = await stat(lockFile).catch(() => undefined);
        if (info && Date.now() - info.mtimeMs > staleMs) {
          // `unlink` is the only way to break a stale lock, and it can legitimately fail: `ENOENT` when
          // the owner released it first is harmless, but `EPERM`/`EISDIR`/`EACCES` mean this process will
          // never remove it. Retrying immediately would spin; back off and let the deadline decide.
          const removed = await unlink(lockFile).then(() => true, () => false);
          if (removed) continue;
        }
        await delay(Math.min(10 + attempt * 5, 50));
      }
    }
    return await fn();
  } finally {
    if (acquired) await unlink(lockFile).catch(() => {});
    releaseQueue();
    if (inProcessLocks.get(file) === tail) inProcessLocks.delete(file);
  }
}

/**
 * Replace the whole file in one step: a temporary file in the same directory, then `rename`.
 * Every line is validated first, so a caller cannot write a row a later `loadBacklog` would reject.
 */
export async function saveBacklogAtomic(repoRoot: string, entries: readonly BacklogEntry[]): Promise<void> {
  const file = backlogPath(repoRoot);
  const directory = path.dirname(file);
  await mkdir(directory, { recursive: true });
  const lines = entries.map(entry => JSON.stringify(parseEntry(entry)));
  const temporary = path.join(directory, `.backlog.jsonl.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    await handle.writeFile(lines.length ? `${lines.join('\n')}\n` : '');
    await handle.sync();
    await handle.close();
    handle = undefined;
    // rename replaces a pre-existing symlink itself rather than following it.
    await rename(temporary, file);
    try {
      const dirHandle = await open(directory, constants.O_RDONLY);
      try { await dirHandle.sync(); } finally { await dirHandle.close(); }
    } catch { /* Best-effort: some filesystems do not allow fsync on a directory handle. */ }
  } finally {
    await handle?.close();
    await unlink(temporary).catch(() => {});
  }
}

/** The next free `BL-NNN`: one past the largest number already used, using BigInt to avoid scientific notation. */
export function nextBacklogId(entries: readonly BacklogEntry[]): string {
  let largest = 0n;
  for (const entry of entries) {
    const match = BACKLOG_ID.exec(entry.id);
    if (match) {
      const value = BigInt(entry.id.slice(3));
      if (value > largest) largest = value;
    }
  }
  return `BL-${(largest + 1n).toString().padStart(3, '0')}`;
}

export interface AddBacklogEntryOptions {
  repoRoot: string;
  title: string;
  source: string;
  acceptance: string;
  kind?: BacklogKind;
  /** Which architecture layer the change belongs to (`A5`, `A1/A3`, `A5/role`, ...). */
  layer?: string;
  priority?: BacklogPriority;
  roleId?: string;
  sourceRef?: string;
  note?: string;
  now?: () => Date;
  /** Test seam: shorter lock patience without waiting the production 5s. */
  lock?: BacklogLockOptions;
}

export interface BacklogWriteResult { entry: BacklogEntry; created: boolean; path: string }

/**
 * Append one open row. A repeated `sourceRef` is not a second row: the stored row comes back with
 * `created: false`, which is what makes a replayed approval safe.
 */
export async function addBacklogEntry(options: AddBacklogEntryOptions): Promise<BacklogWriteResult> {
  return withBacklogLock(options.repoRoot, async () => {
    const file = backlogPath(options.repoRoot);
    const entries = await loadBacklog(options.repoRoot);
    const sourceRef = options.sourceRef?.trim() || undefined;
    if (sourceRef) {
      const existing = entries.find(entry => entry.sourceRef === sourceRef);
      if (existing) return { entry: existing, created: false, path: file };
    }
    const clock = options.now ?? (() => new Date());
    const entry = parseEntry({
      id: nextBacklogId(entries),
      title: options.title,
      kind: optionalEnum(BACKLOG_KINDS, options.kind, 'kind') ?? 'feature',
      layer: options.layer ?? 'A5',
      priority: optionalEnum(BACKLOG_PRIORITIES, options.priority, 'priority') ?? 'P2',
      status: 'open',
      source: options.source,
      createdAt: clock().toISOString(),
      acceptance: options.acceptance,
      ...(options.roleId ? { roleId: options.roleId } : {}),
      ...(sourceRef ? { sourceRef } : {}),
      ...(options.note ? { note: options.note } : {}),
    });
    await saveBacklogAtomic(options.repoRoot, [...entries, entry]);
    return { entry, created: true, path: file };
  }, options.lock);
}

export interface ListBacklogOptions {
  repoRoot: string;
  status?: string;
  roleId?: string;
  priority?: string;
  kind?: string;
}

export async function listBacklogEntries(options: ListBacklogOptions): Promise<BacklogEntry[]> {
  const status = optionalEnum(BACKLOG_STATUSES, options.status, 'status');
  const priority = optionalEnum(BACKLOG_PRIORITIES, options.priority, 'priority');
  const kind = optionalEnum(BACKLOG_KINDS, options.kind, 'kind');
  const roleId = options.roleId?.trim() || undefined;
  return (await loadBacklog(options.repoRoot)).filter(entry =>
    (status === undefined || entry.status === status)
    && (priority === undefined || entry.priority === priority)
    && (kind === undefined || entry.kind === kind)
    && (roleId === undefined || entry.roleId === roleId));
}

export interface UpdateBacklogStatusOptions {
  repoRoot: string;
  id: string;
  status: string;
  linkedPr?: number;
  mergeCommit?: string;
  note?: string;
  now?: () => Date;
  /** Test seam: shorter lock patience without waiting the production 5s. */
  lock?: BacklogLockOptions;
}

/** Move one row to another state. An id nobody stored is an error: a typo must not look like success. */
export async function updateBacklogStatus(options: UpdateBacklogStatusOptions): Promise<BacklogWriteResult> {
  const id = options.id?.trim() ?? '';
  if (!BACKLOG_ID.test(id)) throw new Error(`backlog id must look like BL-007: ${options.id}`);
  const status = requiredEnum(BACKLOG_STATUSES, options.status, 'status');
  if (options.linkedPr !== undefined && (!Number.isInteger(options.linkedPr) || options.linkedPr <= 0)) {
    throw new Error(`linkedPr must be a positive integer: ${options.linkedPr}`);
  }
  return withBacklogLock(options.repoRoot, async () => {
    const entries = await loadBacklog(options.repoRoot);
    const index = entries.findIndex(entry => entry.id === id);
    if (index < 0) throw new Error(`no backlog entry ${id} in ${backlogPath(options.repoRoot)}`);
    const clock = options.now ?? (() => new Date());
    const updated = parseEntry({
      ...entries[index]!,
      status,
      updatedAt: clock().toISOString(),
      ...(options.linkedPr !== undefined ? { linkedPr: options.linkedPr } : {}),
      ...(options.mergeCommit ? { mergeCommit: options.mergeCommit } : {}),
      ...(options.note ? { note: options.note } : {}),
    });
    const next = entries.slice();
    next[index] = updated;
    await saveBacklogAtomic(options.repoRoot, next);
    return { entry: updated, created: false, path: backlogPath(options.repoRoot) };
  }, options.lock);
}

/** How an accepted proposal kind lands on the backlog: governance first, then hard locks, then role work. */
const PROPOSAL_MAPPING: Record<ProposalKind, { kind: BacklogKind; priority: BacklogPriority }> = {
  eval_change: { kind: 'governance', priority: 'P0' },
  permission_escalation: { kind: 'governance', priority: 'P0' },
  promote_formal: { kind: 'governance', priority: 'P0' },
  check: { kind: 'harden_check', priority: 'P1' },
  locked: { kind: 'harden_check', priority: 'P1' },
  role: { kind: 'proposal', priority: 'P1' },
  qa: { kind: 'proposal', priority: 'P1' },
};

export interface EnqueueAcceptedProposalOptions {
  repoRoot: string;
  jobId: string;
  roleId?: string;
  proposal: Pick<TicketProposal, 'id' | 'kind' | 'text'> & Partial<Pick<TicketProposal, 'evidence' | 'note'>>;
  now?: () => Date;
}

const singleLine = (value: string, limit: number): string => {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length <= limit ? collapsed : `${collapsed.slice(0, limit - 1)}…`;
};

const clip = (value: string, limit: number): string =>
  value.length <= limit ? value : `${value.slice(0, Math.max(1, limit - 1))}…`;

/** The proposal body, its evidence and the decision note, budgeted per section so long text never drops evidence/note. */
function composeAcceptance(proposal: EnqueueAcceptedProposalOptions['proposal']): string {
  const evidence = proposal.evidence?.trim();
  const note = proposal.note?.trim();
  const extraParts: string[] = [];
  if (evidence) extraParts.push(`证据：${clip(evidence, note ? 500 : 700)}`);
  if (note) extraParts.push(`裁决说明：${clip(note, 400)}`);
  const reserved = extraParts.length ? extraParts.join('\n').length + 1 : 0;
  const bodyBudget = Math.max(200, 2000 - reserved - '提案正文：'.length);
  const parts = [`提案正文：${clip(proposal.text.trim(), bodyBudget)}`, ...extraParts];
  const text = parts.join('\n');
  return text.length <= 2000 ? text : `${text.slice(0, 1999)}…`;
}

/**
 * An accepted ticket proposal becomes one open backlog row for the companion evolver.
 * `sourceRef` is `ticket:<jobId>:<proposalId>`, so accepting the same proposal again is a no-op.
 */
export async function enqueueAcceptedProposal(options: EnqueueAcceptedProposalOptions): Promise<BacklogWriteResult> {
  const jobId = options.jobId?.trim() ?? '';
  if (!jobId) throw new Error('enqueueAcceptedProposal needs the ticket jobId');
  const proposal = options.proposal;
  if (!proposal?.id) throw new Error('enqueueAcceptedProposal needs the proposal id');
  if (!Object.hasOwn(PROPOSAL_MAPPING, proposal.kind)) throw new Error(`unknown proposal kind: ${proposal.kind}`);
  const mapping = PROPOSAL_MAPPING[proposal.kind];
  return addBacklogEntry({
    repoRoot: options.repoRoot,
    title: singleLine(proposal.text, 200) || `${proposal.kind} 提案 ${proposal.id}`,
    kind: mapping.kind,
    layer: 'A5/role',
    priority: mapping.priority,
    source: `ticket_proposal(${proposal.kind}) job=${jobId} proposal=${proposal.id}`,
    acceptance: composeAcceptance(proposal),
    ...(options.roleId ? { roleId: options.roleId } : {}),
    sourceRef: `ticket:${jobId}:${proposal.id}`,
    ...(options.now ? { now: options.now } : {}),
  });
}

/** A terminal listing: one line per row, the filters already applied by the caller. */
export function formatBacklogText(entries: readonly BacklogEntry[]): string {
  const counts = BACKLOG_STATUSES.map(status => `${status} ${entries.filter(entry => entry.status === status).length}`);
  const lines = [`演进清单（${entries.length} 条：${counts.join(' / ')}）`];
  if (!entries.length) {
    lines.push('  没有符合条件的条目。');
    return lines.join('\n');
  }
  for (const entry of entries) {
    const details = [
      entry.roleId ? `role ${entry.roleId}` : undefined,
      entry.linkedPr ? `PR #${entry.linkedPr}` : undefined,
      entry.updatedAt ? `更新 ${entry.updatedAt}` : undefined,
    ].filter(Boolean);
    lines.push(`  - [${entry.id}] ${entry.status} ${entry.priority} ${entry.kind} ${entry.layer} ${entry.title}`
      + `${details.length ? `（${details.join('，')}）` : ''}`);
    lines.push(`      ${entry.source}`);
  }
  return lines.join('\n');
}
