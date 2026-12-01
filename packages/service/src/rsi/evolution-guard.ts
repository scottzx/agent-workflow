/**
 * RSI 连续无收益指数休眠 + 日/月预算熔断护栏。
 *
 * The guard decides whether an automatic evolution attempt may run right now:
 *
 * - A run of consecutive no-gain attempts trips an exponential sleep: the first trip backs off
 *   `backoffDays[0]` days, the next `backoffDays[1]`, and so on up to the last rung, which then
 *   repeats. A single gained attempt resets the streak and the ladder.
 * - Per-UTC-day and per-UTC-month token / run budgets cap how much automatic evolution may spend.
 *
 * State lives in one JSON file per role (`<stateDir>/<roleId>.json`). Every write validates the whole
 * document and replaces it atomically (a sibling `.tmp` then `rename`), refusing symlinks. A damaged
 * state file fails closed with a clear `EvolutionGuardError` instead of being silently reset, because a
 * silently cleared ledger would smuggle a sleeping role back to full budget.
 *
 * The status enum follows the shared glossary: `monitor / optimize / gray / sleeping`.
 */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export const EVOLUTION_GUARD_STATUSES = ['monitor', 'optimize', 'gray', 'sleeping'] as const;
export type EvolutionGuardStatus = (typeof EVOLUTION_GUARD_STATUSES)[number];

/** User-facing labels, aligned with `docs/glossary.md` (监测中 / 优化中 / 灰度中 / 休眠中). */
export const EVOLUTION_STATUS_LABELS: Record<EvolutionGuardStatus, string> = {
  monitor: '监测中',
  optimize: '优化中',
  gray: '灰度中',
  sleeping: '休眠中',
};

export const EVOLUTION_GUARD_REASONS = [
  'sleeping',
  'daily_token_budget_exceeded',
  'monthly_token_budget_exceeded',
  'daily_run_budget_exceeded',
  'monthly_run_budget_exceeded',
] as const;
export type EvolutionGuardReason = (typeof EVOLUTION_GUARD_REASONS)[number];

const EVOLUTION_GUARD_REASON_LABELS: Record<EvolutionGuardReason, string> = {
  sleeping: '休眠中，等待退避期结束',
  daily_token_budget_exceeded: '当日自动进化 token 预算已用尽',
  monthly_token_budget_exceeded: '当月自动进化 token 预算已用尽',
  daily_run_budget_exceeded: '当日自动进化运行次数已用尽',
  monthly_run_budget_exceeded: '当月自动进化运行次数已用尽',
};

/** Raised for every guard refusal: invalid input, damaged state, or a symlinked state file. */
export class EvolutionGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvolutionGuardError';
  }
}

const ISO_8601_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** A role id names one state file, so no separator, traversal or leading dot may appear in it. */
const SAFE_ROLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY = /^\d{4}-\d{2}$/;
const HISTORY_LIMIT = 50;
const MS_PER_DAY = 86_400_000;

const instantSchema = z.string().trim()
  .regex(ISO_8601_INSTANT, 'must be an ISO-8601 instant ending in Z or a numeric offset')
  .refine(value => !Number.isNaN(Date.parse(value)), 'must be a real calendar instant');

/**
 * The guard policy. Strict: an unknown knob is a mistake, not something to carry. Defaults make a
 * partial policy usable from the CLI; limits stay optional so an unset budget means "no cap".
 */
export const evolutionGuardPolicySchema = z.object({
  /** Consecutive no-gain attempts that trip a sleep. */
  maxNoGainStreak: z.number().int().min(1).default(3),
  /** Exponential backoff ladder in days; the last rung repeats once reached. */
  backoffDays: z.array(z.number().int().min(1)).min(1).default([1, 3, 7, 14]),
  dailyTokenLimit: z.number().int().positive().optional(),
  monthlyTokenLimit: z.number().int().positive().optional(),
  dailyRunLimit: z.number().int().positive().optional(),
  monthlyRunLimit: z.number().int().positive().optional(),
}).strict();
export type EvolutionGuardPolicy = z.output<typeof evolutionGuardPolicySchema>;
export type EvolutionGuardPolicyInput = z.input<typeof evolutionGuardPolicySchema>;

const usageBucketSchema = z.object({
  tokens: z.number().int().min(0).default(0),
  runs: z.number().int().min(0).default(0),
}).strict();
export type EvolutionGuardUsageBucket = z.output<typeof usageBucketSchema>;

const usageSchema = z.object({
  /** `YYYY-MM-DD` -> usage accumulated that UTC day. */
  daily: z.record(z.string().regex(DAY_KEY), usageBucketSchema).default({}),
  /** `YYYY-MM` -> usage accumulated that UTC month. */
  monthly: z.record(z.string().regex(MONTH_KEY), usageBucketSchema).default({}),
}).strict();

const historyEntrySchema = z.object({
  at: instantSchema,
  event: z.enum(['attempt', 'wake']),
  gained: z.boolean().optional(),
  tokensUsed: z.number().int().min(0).optional(),
  runCount: z.number().int().min(0).optional(),
  status: z.enum(EVOLUTION_GUARD_STATUSES),
  noGainStreak: z.number().int().min(0),
  sleepLevel: z.number().int().min(0),
  sleepUntil: instantSchema.optional(),
  note: z.string().trim().min(1).max(2000).optional(),
}).strict();
export type EvolutionGuardHistoryEntry = z.output<typeof historyEntrySchema>;

/** The on-disk document. Strict, like the backlog: an unknown field means the file is not ours. */
export const evolutionGuardStateSchema = z.object({
  roleId: z.string().trim().regex(SAFE_ROLE_ID, 'roleId must be a safe single path segment'),
  status: z.enum(EVOLUTION_GUARD_STATUSES),
  noGainStreak: z.number().int().min(0),
  sleepLevel: z.number().int().min(0),
  sleepUntil: instantSchema.optional(),
  history: z.array(historyEntrySchema).max(HISTORY_LIMIT),
  usage: usageSchema,
}).strict();
export type EvolutionGuardState = z.output<typeof evolutionGuardStateSchema>;

const describeIssues = (error: z.ZodError): string =>
  error.issues.map(issue => `${issue.path.length ? issue.path.join('.') : '(state)'}: ${issue.message}`).join('; ');

/** A role id is one file name: reject separators, traversal and a leading dot before touching disk. */
export function isSafeEvolutionGuardRoleId(value: string | undefined): value is string {
  return typeof value === 'string' && SAFE_ROLE_ID.test(value.trim());
}

function assertSafeRoleId(value: string | undefined): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || !SAFE_ROLE_ID.test(trimmed)) {
    throw new EvolutionGuardError(`invalid roleId: ${JSON.stringify(value)} (a safe single path segment is required)`);
  }
  return trimmed;
}

function parsePolicy(policy?: EvolutionGuardPolicyInput): EvolutionGuardPolicy {
  const parsed = evolutionGuardPolicySchema.safeParse(policy ?? {});
  if (!parsed.success) throw new EvolutionGuardError(`invalid evolution guard policy (${describeIssues(parsed.error)})`);
  return parsed.data;
}

function initialState(roleId: string): EvolutionGuardState {
  return { roleId, status: 'monitor', noGainStreak: 0, sleepLevel: 0, history: [], usage: { daily: {}, monthly: {} } };
}

function dayKeyOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function monthKeyOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}

function bucketOf(buckets: Record<string, EvolutionGuardUsageBucket>, key: string): EvolutionGuardUsageBucket {
  return buckets[key] ?? { tokens: 0, runs: 0 };
}

function remainingOf(limit: number | undefined, used: number): number | null {
  return limit === undefined ? null : Math.max(0, limit - used);
}

function assertNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new EvolutionGuardError(`${label} must be a non-negative integer: ${String(value)}`);
  }
  return value;
}

function pushHistory(state: EvolutionGuardState, entry: EvolutionGuardHistoryEntry): void {
  state.history.push(entry);
  if (state.history.length > HISTORY_LIMIT) state.history.splice(0, state.history.length - HISTORY_LIMIT);
}

export interface EvolutionGuardRemaining {
  dailyTokens: number | null;
  monthlyTokens: number | null;
  dailyRuns: number | null;
  monthlyRuns: number | null;
}

export interface EvolutionGuardEvaluation {
  allowed: boolean;
  status: EvolutionGuardStatus;
  statusLabel: string;
  reason?: EvolutionGuardReason;
  /** The instant a sleeping guard may next be evaluated, echoed only for `reason: 'sleeping'`. */
  retryAfterAt?: string;
  remaining: EvolutionGuardRemaining;
}

/**
 * Pure decision: may an automatic evolution run right now? Never mutates `state`, never touches disk.
 * A sleeping guard whose `sleepUntil` has passed is reported as naturally awake (`monitor`); a budget
 * that reaches its cap fails closed with the specific reason.
 */
export function evaluateEvolutionGuard(
  state: EvolutionGuardState,
  policy?: EvolutionGuardPolicyInput,
  now: Date = new Date(),
): EvolutionGuardEvaluation {
  const resolved = parsePolicy(policy);
  const day = bucketOf(state.usage.daily, dayKeyOf(now));
  const month = bucketOf(state.usage.monthly, monthKeyOf(now));
  const remaining: EvolutionGuardRemaining = {
    dailyTokens: remainingOf(resolved.dailyTokenLimit, day.tokens),
    monthlyTokens: remainingOf(resolved.monthlyTokenLimit, month.tokens),
    dailyRuns: remainingOf(resolved.dailyRunLimit, day.runs),
    monthlyRuns: remainingOf(resolved.monthlyRunLimit, month.runs),
  };

  let status: EvolutionGuardStatus = state.status;
  if (state.status === 'sleeping') {
    const sleepUntilMs = state.sleepUntil ? Date.parse(state.sleepUntil) : Number.NaN;
    if (!Number.isNaN(sleepUntilMs) && now.getTime() < sleepUntilMs) {
      return {
        allowed: false,
        status: 'sleeping',
        statusLabel: EVOLUTION_STATUS_LABELS.sleeping,
        reason: 'sleeping',
        retryAfterAt: state.sleepUntil,
        remaining,
      };
    }
    // The backoff window has elapsed: wake naturally to `monitor` and let the budget decide.
    status = 'monitor';
  }

  const exceeded: EvolutionGuardReason | undefined =
    resolved.dailyTokenLimit !== undefined && day.tokens >= resolved.dailyTokenLimit ? 'daily_token_budget_exceeded'
      : resolved.monthlyTokenLimit !== undefined && month.tokens >= resolved.monthlyTokenLimit ? 'monthly_token_budget_exceeded'
        : resolved.dailyRunLimit !== undefined && day.runs >= resolved.dailyRunLimit ? 'daily_run_budget_exceeded'
          : resolved.monthlyRunLimit !== undefined && month.runs >= resolved.monthlyRunLimit ? 'monthly_run_budget_exceeded'
            : undefined;

  if (exceeded) {
    return { allowed: false, status, statusLabel: EVOLUTION_STATUS_LABELS[status], reason: exceeded, remaining };
  }
  return { allowed: true, status, statusLabel: EVOLUTION_STATUS_LABELS[status], remaining };
}

export function evolutionGuardStatePath(stateDir: string, roleId: string): string {
  const safe = assertSafeRoleId(roleId);
  return path.join(path.resolve(stateDir), `${safe}.json`);
}

/**
 * Read one role's state, fail-closed. A missing file is a fresh `monitor` state (first use); anything
 * else — a symlink, a non-file, invalid JSON or a schema mismatch — is a damaged ledger and raises.
 */
export async function loadEvolutionGuardState(stateDir: string, roleId: string): Promise<EvolutionGuardState> {
  const safe = assertSafeRoleId(roleId);
  const file = evolutionGuardStatePath(stateDir, safe);

  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return initialState(safe);
    throw new EvolutionGuardError(`cannot stat evolution guard state ${file}: ${(error as Error).message}`);
  }
  if (info.isSymbolicLink()) throw new EvolutionGuardError(`refusing to read evolution guard state through a symlink: ${file}`);
  if (!info.isFile()) throw new EvolutionGuardError(`evolution guard state is not a regular file: ${file}`);

  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    throw new EvolutionGuardError(`cannot read evolution guard state ${file}: ${(error as Error).message}`);
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new EvolutionGuardError(`evolution guard state ${file} is not valid JSON: ${(error as Error).message}`);
  }

  const parsed = evolutionGuardStateSchema.safeParse(value);
  if (!parsed.success) {
    throw new EvolutionGuardError(
      `evolution guard state ${file} is corrupted (${describeIssues(parsed.error)}); refusing to reset it silently`,
    );
  }
  if (parsed.data.roleId !== safe) {
    throw new EvolutionGuardError(`evolution guard state ${file} belongs to role ${parsed.data.roleId}, not ${safe}`);
  }
  return parsed.data;
}

/** Replace the whole state file in one step: a sibling `.tmp` then `rename`; refuse a symlinked target. */
export async function saveEvolutionGuardState(stateDir: string, roleId: string, state: EvolutionGuardState): Promise<void> {
  const safe = assertSafeRoleId(roleId);
  const file = evolutionGuardStatePath(stateDir, safe);
  const directory = path.dirname(file);

  const parsed = evolutionGuardStateSchema.safeParse(state);
  if (!parsed.success) throw new EvolutionGuardError(`refusing to write invalid evolution guard state (${describeIssues(parsed.error)})`);
  if (parsed.data.roleId !== safe) throw new EvolutionGuardError(`cannot write state for role ${parsed.data.roleId} into ${safe}.json`);

  await mkdir(directory, { recursive: true });

  const existing = await lstat(file).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new EvolutionGuardError(`cannot stat evolution guard state ${file}: ${(error as Error).message}`);
  });
  if (existing?.isSymbolicLink()) throw new EvolutionGuardError(`refusing to write evolution guard state through a symlink: ${file}`);

  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await handle.writeFile(`${JSON.stringify(parsed.data)}\n`);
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

export interface RecordEvolutionAttemptOptions {
  stateDir: string;
  roleId: string;
  gained: boolean;
  tokensUsed: number;
  runCount?: number;
  note?: string;
  policy?: EvolutionGuardPolicyInput;
  now?: () => Date;
}

/**
 * Record one evolution attempt and roll the guard forward.
 *
 * Every argument and the loaded state are validated as a batch before the file is touched, so a bad
 * call cannot leave half an update on disk. Usage is always accumulated; a gained attempt resets the
 * no-gain streak and the sleep ladder, while a no-gain attempt that reaches `maxNoGainStreak` enters
 * `sleeping` at the current backoff rung and advances the ladder (capped at its last rung).
 */
export async function recordEvolutionAttempt(options: RecordEvolutionAttemptOptions): Promise<EvolutionGuardState> {
  const roleId = assertSafeRoleId(options.roleId);
  if (typeof options.gained !== 'boolean') throw new EvolutionGuardError(`gained must be a boolean: ${String(options.gained)}`);
  const tokensUsed = assertNonNegativeInt(options.tokensUsed, 'tokensUsed');
  const runCount = options.runCount === undefined ? 1 : assertNonNegativeInt(options.runCount, 'runCount');
  const note = options.note?.trim() || undefined;
  if (note && note.length > 2000) throw new EvolutionGuardError(`note must be at most 2000 characters: ${note.length}`);
  const policy = parsePolicy(options.policy);

  const now = (options.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw new EvolutionGuardError('now() returned an invalid Date');

  const state = await loadEvolutionGuardState(options.stateDir, roleId);

  const dayKey = dayKeyOf(now);
  const monthKey = monthKeyOf(now);
  const day = bucketOf(state.usage.daily, dayKey);
  const month = bucketOf(state.usage.monthly, monthKey);
  state.usage.daily[dayKey] = { tokens: day.tokens + tokensUsed, runs: day.runs + runCount };
  state.usage.monthly[monthKey] = { tokens: month.tokens + tokensUsed, runs: month.runs + runCount };

  // An expired sleep is awake in practice; normalize before applying this attempt but keep the streak
  // so a repeated failure moves straight to the next backoff rung.
  if (state.status === 'sleeping') {
    const sleepUntilMs = state.sleepUntil ? Date.parse(state.sleepUntil) : Number.NaN;
    if (Number.isNaN(sleepUntilMs) || now.getTime() >= sleepUntilMs) {
      state.status = 'monitor';
      state.sleepUntil = undefined;
    }
  }

  if (options.gained) {
    state.status = 'monitor';
    state.noGainStreak = 0;
    state.sleepLevel = 0;
    state.sleepUntil = undefined;
  } else {
    state.noGainStreak += 1;
    if (state.noGainStreak >= policy.maxNoGainStreak) {
      const lastIndex = policy.backoffDays.length - 1;
      const rung = Math.min(state.sleepLevel, lastIndex);
      const days = policy.backoffDays[rung]!;
      state.status = 'sleeping';
      state.sleepUntil = new Date(now.getTime() + days * MS_PER_DAY).toISOString();
      state.sleepLevel = Math.min(state.sleepLevel + 1, lastIndex);
    } else if (state.status === 'sleeping') {
      state.status = 'monitor';
    }
  }

  pushHistory(state, {
    at: now.toISOString(),
    event: 'attempt',
    gained: options.gained,
    tokensUsed,
    runCount,
    status: state.status,
    noGainStreak: state.noGainStreak,
    sleepLevel: state.sleepLevel,
    ...(state.sleepUntil ? { sleepUntil: state.sleepUntil } : {}),
    ...(note ? { note } : {}),
  });

  await saveEvolutionGuardState(options.stateDir, roleId, state);
  return state;
}

export interface WakeEvolutionGuardOptions {
  stateDir: string;
  roleId: string;
  reason?: string;
  now?: () => Date;
}

/**
 * Explicit human wake: leave `sleeping`, clear the no-gain streak and the sleep ladder, and return to
 * `monitor`. The usage counters are left exactly as they are — waking must not rewrite the budget ledger.
 */
export async function wakeEvolutionGuard(options: WakeEvolutionGuardOptions): Promise<EvolutionGuardState> {
  const roleId = assertSafeRoleId(options.roleId);
  const reason = options.reason?.trim() || undefined;
  if (reason && reason.length > 2000) throw new EvolutionGuardError(`reason must be at most 2000 characters: ${reason.length}`);

  const now = (options.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw new EvolutionGuardError('now() returned an invalid Date');

  const state = await loadEvolutionGuardState(options.stateDir, roleId);
  state.status = 'monitor';
  state.noGainStreak = 0;
  state.sleepLevel = 0;
  state.sleepUntil = undefined;

  pushHistory(state, {
    at: now.toISOString(),
    event: 'wake',
    status: state.status,
    noGainStreak: state.noGainStreak,
    sleepLevel: state.sleepLevel,
    ...(reason ? { note: reason } : {}),
  });

  await saveEvolutionGuardState(options.stateDir, roleId, state);
  return state;
}

/** A terminal rendering of one evaluation: status, decision, reason and remaining budget. */
export function formatEvolutionGuardText(evaluation: EvolutionGuardEvaluation): string {
  const { remaining } = evaluation;
  const remainingText = [
    remaining.dailyTokens === null ? '日 token 不限' : `日 token 余 ${remaining.dailyTokens}`,
    remaining.monthlyTokens === null ? '月 token 不限' : `月 token 余 ${remaining.monthlyTokens}`,
    remaining.dailyRuns === null ? '日运行不限' : `日运行余 ${remaining.dailyRuns}`,
    remaining.monthlyRuns === null ? '月运行不限' : `月运行余 ${remaining.monthlyRuns}`,
  ].join('，');
  const head = `${evaluation.statusLabel}（${evaluation.status}）${evaluation.allowed ? '可自动进化' : '禁止自动进化'}`;
  const reason = evaluation.reason ? `：${EVOLUTION_GUARD_REASON_LABELS[evaluation.reason]}` : '';
  const retry = evaluation.retryAfterAt ? `，退避至 ${evaluation.retryAfterAt}` : '';
  return `${head}${reason}${retry}\n  ${remainingText}`;
}
