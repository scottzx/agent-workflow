/** Host-authored task identity and verified artifact receipts; model text is not an authority. */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { deliveryModeSchema, isDefaultJobDirectory, isManagedJobDirectory } from './job-directory.js';
import type { A2AAcpOptions, A2AOptionCatalog, A2APreflightReport, A2ARunResult, A2ATarget } from './types.js';
const executeGit = promisify(execFile);

const identifier = z.string().trim().min(1).max(512);
const absolutePath = z.string().min(1).max(8192).refine(value => isAbsolute(value) && !value.includes('\0'), 'Expected an absolute path');

export const a2aResultContractSchema = z.object({
  jobId: identifier,
  parentTaskId: identifier.optional(),
  parentSessionId: identifier.optional(),
  originSessionId: identifier.optional(),
  artifactManifestPath: absolutePath.optional(),
  deliveryMode: deliveryModeSchema.optional(),
  /** Relative directories inside cwd whose verified artifacts are admissible even outside a job directory. */
  allowedOutputRoots: z.array(z.string().trim().min(1).max(1024).refine(value => !isAbsolute(value) && !value.includes('\0'), 'Expected a relative output root inside cwd')).max(32).optional(),
}).strict();
export type A2AResultContract = z.infer<typeof a2aResultContractSchema>;

const artifactSchema = z.object({
  path: absolutePath,
  url: z.string().url().refine(value => {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  }, 'Artifact URL must use HTTP(S) without credentials').optional(),
  mediaType: z.string().min(1).max(256).optional(),
}).strict();
const manifestSchema = z.object({ artifacts: z.array(artifactSchema).max(128) }).strict();

export interface A2AVerifiedArtifact {
  path: string;
  size: number;
  sha256: string;
  url?: string;
  mediaType?: string;
}

/** Read-only sample of the checkout a workspace_git task finished in. Absent when git cannot be read. */
export interface A2AGitDelivery {
  branch?: string;
  headCommit?: string;
  clean: boolean;
  dirtyCount: number;
  diffStat?: string;
}

/**
 * The execution host's authoritative usage for one turn (PR-T2). The host samples it from its own
 * session record — never from the caller, never estimated by the gateway. Every field is optional
 * because a host may not know a fact; an absent field means "unknown", never zero.
 */
export interface A2AHostUsage {
  /** Provider-reported prompt tokens billed for this turn, cache reads and writes included. */
  tokens?: number;
  /** Subset of `tokens` the provider served from its prompt cache. */
  cachedTokens?: number;
  /** Provider-reported output tokens for this turn. */
  outputTokens?: number;
  /** Authoritative spend in USD, when the host knows the price of the route it billed. */
  costUsd?: number;
  /**
   * RESERVED, not sampled by this PR: peak model calls this turn had in flight at once. DSH runs a
   * turn's steps strictly one after another, so it never reports an overlapping call and this stays
   * absent. It exists for a host that genuinely runs concurrent calls; the trace-level concurrency the
   * workbench shows is projected from attempt intervals, independently of this field.
   */
  maxConcurrency?: number;
  /** When the host sampled the numbers: the turn's own end, not a later gateway poll. */
  sampledAt?: string;
}

export interface A2AResultMetadata {
  version: 1;
  producer: '1agents/a2a-host';
  taskId: string;
  contextId: string;
  requestId: string;
  sessionId?: string;
  cwd?: string;
  agentPreset?: string;
  /** Model actually selected for a standard preset; absent means the host default. */
  provider?: string;
  model?: string;
  /** Reasoning effort id selected for that model, when the model declares efforts. */
  reasoning?: string;
  /** Task-scoped ACP options applied for an `oneagents-acp-*` preset. */
  acpOptions?: A2AAcpOptions;
  /** Live option catalog returned when `awaitOptions: true` pauses a task in `input-required`. */
  optionCatalog?: A2AOptionCatalog;
  roleId?: string;
  /** Resolved by the execution host, independently from caller-declared lineage. */
  roleSkills?: A2ATarget['roleSkills'];
  startedAt: string;
  finishedAt: string;
  outcome: 'completed' | 'failed' | 'input-required' | 'canceled';
  /** These associations are declared by the authenticated caller, not independently proven by this host. */
  lineage?: A2AResultContract & { source: 'caller-declared' };
  preflight?: A2APreflightReport;
  artifacts: A2AVerifiedArtifact[];
  /** Set for a completed workspace_git task when the cwd is a readable git checkout. */
  gitDelivery?: A2AGitDelivery;
  /** Authoritative usage the execution host measured for this turn (PR-T2). */
  usage?: A2AHostUsage;
  /** True when the turn ended while host/ACP tool tasks were still running in the background. */
  backgroundTasksPending?: boolean;
  /** Structured host failure reason (e.g. `empty-turn`, `max-tokens`, `provider-error-banner`). */
  failureReason?: A2ARunResult['failureReason'];
  validation: { status: 'not-requested' | 'passed' | 'failed'; code?: string };
  recordPath?: string;
}

export class A2AResultValidationError extends Error {
  constructor(readonly code: string) { super(`A2A result validation failed: ${code}`); }
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

/** Resolve aliases such as /tmp once, then reject symlinks below an admitted root. The manifest itself stays in the job root. */
async function scopedFile(roots: string[], path: string): Promise<string> {
  const canonical = await realpath(path);
  const root = roots.find(item => within(item, canonical));
  if (!root) throw new A2AResultValidationError('artifact-outside-job-directory');
  // A symlink pointing back into the scope is rejected too: the receipt describes a real file.
  let current = path;
  for (;;) {
    if ((await lstat(current)).isSymbolicLink()) throw new A2AResultValidationError('artifact-symlink');
    if (await realpath(dirname(current)) === root) break;
    const parent = dirname(current);
    if (parent === current) throw new A2AResultValidationError('artifact-outside-job-directory');
    current = parent;
  }
  return canonical;
}

const DIFF_STAT_LIMIT = 4096;

function truncateUtf8(text: string, max = DIFF_STAT_LIMIT): string {
  const buffer = Buffer.from(text);
  if (buffer.length <= max) return text;
  let end = max;
  while (end > 0 && (buffer[end]! & 0b1100_0000) === 0b1000_0000) end -= 1;
  return buffer.subarray(0, end).toString('utf8');
}

/** Git identity comes from cwd. A caller-injected GIT_DIR must not redirect the sample. */
function gitSampleEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  return env;
}

/** Read-only git sample. Never writes the repo; any failure omits the sample instead of failing the task. */
async function sampleGitDelivery(cwd: string): Promise<A2AGitDelivery | undefined> {
  const git = async (args: string[], maxBuffer = 1024 * 1024): Promise<string> => {
    const { stdout } = await executeGit('git', ['--no-optional-locks', ...args], {
      cwd, timeout: 5000, maxBuffer, encoding: 'utf8', windowsHide: true, env: gitSampleEnv(),
    });
    return String(stdout);
  };
  try {
    const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    const headCommit = (await git(['rev-parse', 'HEAD'])).trim();
    if (!/^[0-9a-f]{40,64}$/i.test(headCommit)) return undefined;
    const dirtyCount = (await git(['status', '--porcelain'])).split('\n').filter(line => line.length > 0).length;
    let diffStat: string | undefined;
    try {
      const diff = truncateUtf8((await git(['show', '--stat', '--stat-count=50', '--format=', 'HEAD'], 64 * 1024)).trim());
      if (diff) diffStat = diff;
    } catch { /* A huge or unreadable stat must not drop the commit sample. */ }
    return {
      ...(branch && branch !== 'HEAD' ? { branch } : {}), headCommit, clean: dirtyCount === 0, dirtyCount,
      ...(diffStat ? { diffStat } : {}),
    };
  } catch {
    return undefined;
  }
}

const ENV_FILE_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);

/** Judge secrets relative to cwd. An absolute path would treat a worktree under `.1agents/worktrees` as internal. */
function isSensitiveWorkspaceFile(cwdRoot: string, file: string): boolean {
  const name = basename(file);
  if (name === '.env' || (name.startsWith('.env.') && !ENV_FILE_TEMPLATES.has(name))) return true;
  const tail = relative(cwdRoot, file);
  if (tail === '' || tail === '..' || tail.startsWith(`..${sep}`) || isAbsolute(tail)) return false;
  const parts = tail.split(sep);
  return parts.includes('.git') || parts.includes('.1agents');
}

function isImplicitJobDirectory(cwd: string, directory: string): boolean {
  return isDefaultJobDirectory(cwd, directory) || isManagedJobDirectory(cwd, directory);
}

/**
 * Canonical directories a caller whitelisted as legitimate cwd outputs. Each entry must stay lexically
 * inside cwd, must not name or traverse `.git`, `.1agents` or a `.env`-style secret, and must resolve to a
 * real directory inside cwd. A path that escapes through a symlink or is otherwise illegal is fail-closed;
 * a valid relative path whose directory does not exist yet is simply not admitted.
 */
async function resolveAllowedOutputRoots(cwdReal: string, roots: string[]): Promise<string[]> {
  const output: string[] = [];
  for (const relRoot of roots) {
    const resolved = resolve(cwdReal, relRoot);
    const rel = relative(cwdReal, resolved);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new A2AResultValidationError('invalid-allowed-output-root');
    }
    if (isSensitiveWorkspaceFile(cwdReal, resolved)) throw new A2AResultValidationError('invalid-allowed-output-root');
    const resolvedReal = await realpath(resolved).catch(() => undefined);
    // A directory the task has not created yet cannot admit anything; scopedFile will reject its files.
    if (resolvedReal === undefined) continue;
    if (resolvedReal !== cwdReal && !within(cwdReal, resolvedReal)) throw new A2AResultValidationError('invalid-allowed-output-root');
    let info;
    try { info = await lstat(resolvedReal); }
    catch { throw new A2AResultValidationError('invalid-allowed-output-root'); }
    if (!info.isDirectory()) throw new A2AResultValidationError('invalid-allowed-output-root');
    output.push(resolvedReal);
  }
  return output;
}

async function verifiedArtifacts(root: string, extraRoots: string[], manifestPath: string,
  options: { cwdRoot?: string; outputRoots?: string[]; sensitiveRoot?: string } = {}): Promise<A2AVerifiedArtifact[]> {
  const { cwdRoot, outputRoots = [], sensitiveRoot = cwdRoot } = options;
  const manifestFile = await scopedFile([root], manifestPath);
  const manifest = await open(manifestFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  let source: unknown;
  try {
    const info = await manifest.stat();
    if (!info.isFile() || info.size > 1024 * 1024) throw new A2AResultValidationError('invalid-artifact-manifest');
    source = JSON.parse(await manifest.readFile('utf8'));
  } finally { await manifest.close(); }
  const parsed = manifestSchema.safeParse(source);
  if (!parsed.success) throw new A2AResultValidationError('invalid-artifact-manifest');
  const output: A2AVerifiedArtifact[] = [];
  const seen = new Set<string>();
  const fileRoots = [root, ...extraRoots, ...(cwdRoot ? [cwdRoot] : []), ...outputRoots];
  for (const item of parsed.data.artifacts) {
    const path = await scopedFile(fileRoots, item.path);
    // Only a job directory or admitted shared space is "authorized". cwd-wide and allow-listed output
    // roots are still subject to the sensitive-path check before their artifacts are admitted.
    const authorized = [root, ...extraRoots].some(candidate => within(candidate, path));
    if (sensitiveRoot && !authorized && isSensitiveWorkspaceFile(sensitiveRoot, path)) throw new A2AResultValidationError('artifact-sensitive-path');
    if (seen.has(path)) throw new A2AResultValidationError('duplicate-artifact');
    seen.add(path);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await file.stat();
      if (!before.isFile()) throw new A2AResultValidationError('artifact-is-not-a-file');
      const hash = createHash('sha256');
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
      const after = await file.stat();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
        throw new A2AResultValidationError('artifact-changed-during-verification');
      }
      output.push({ path, size: after.size, sha256: hash.digest('hex'),
        ...(item.url ? { url: item.url } : {}), ...(item.mediaType ? { mediaType: item.mediaType } : {}) });
    } finally { await file.close(); }
  }
  return output;
}

/**
 * Upper bound for one turn's authoritative spend. A single agent turn cannot legitimately cost more
 * than this, so a larger number is a corrupt or hostile sample rather than a real bill. The bound
 * exists because rounding is not injective at the top of the double range: `1e300 * 1e9` overflows to
 * `Infinity`, which JSON-serialises to `null` and then fails the ledger's JSON-value guard — a
 * telemetry sample must never be able to fail a business transition.
 */
export const MAX_HOST_COST_USD = 1_000_000;

/**
 * Normalise one authoritative spend figure to nanodollar precision, or reject it.
 *
 * Returns `undefined` for anything that is not a real, in-range, non-negative number. The rounded
 * result is re-checked with `Number.isFinite`: the multiplication by `1e9` can overflow to `Infinity`
 * even when the input is finite, so checking the input alone is not enough.
 */
export function hostCostUsd(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_HOST_COST_USD) return undefined;
  // Nanodollar precision: exact for provider prices without float noise in the stored record.
  const rounded = Math.round(value * 1e9) / 1e9;
  if (!Number.isFinite(rounded) || rounded < 0 || rounded > MAX_HOST_COST_USD) return undefined;
  return rounded;
}

/**
 * Rebuild host usage from an explicit whitelist (PR-T2 privacy contract). The host hands this object
 * over at the transport boundary, so an unexpected key — a prompt excerpt, a tool argument, a
 * credential — must be dropped rather than persisted into the job's result metadata. Counts must be
 * finite non-negative safe integers and money a finite non-negative number within
 * {@link MAX_HOST_COST_USD}; anything else is "unknown" and omitted. Returns `undefined` when nothing
 * survives, so a host that reported nothing adds no field.
 */
export function sanitizeHostUsage(input: unknown): A2AHostUsage | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const source = input as Record<string, unknown>;
  const output: A2AHostUsage = {};
  const count = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const tokens = count(source.tokens);
  if (tokens !== undefined) output.tokens = tokens;
  const cachedTokens = count(source.cachedTokens);
  // A cache bucket larger than the prompt total contradicts the host's own sample; drop it.
  if (cachedTokens !== undefined && (tokens === undefined || cachedTokens <= tokens)) output.cachedTokens = cachedTokens;
  const outputTokens = count(source.outputTokens);
  if (outputTokens !== undefined) output.outputTokens = outputTokens;
  const costUsd = hostCostUsd(source.costUsd);
  if (costUsd !== undefined) output.costUsd = costUsd;
  const maxConcurrency = count(source.maxConcurrency);
  if (maxConcurrency !== undefined && maxConcurrency > 0) output.maxConcurrency = maxConcurrency;
  if (typeof source.sampledAt === 'string' && Number.isFinite(Date.parse(source.sampledAt))) output.sampledAt = source.sampledAt;
  return Object.keys(output).length > 0 ? output : undefined;
}

/**
 * Hand-off slot for the one usage sample an execution host measured for its own turn (PR-T2).
 *
 * The DSH backend owns the session events, so it is the only place that can see the authoritative
 * provider usage of the turn it just ran. The A2A executor then builds the result metadata from the
 * request it started, without a channel back into the host. This slot closes that gap: the host records
 * under the exact `requestId` it was given, and `createA2AResultMetadata` reads and consumes the same key.
 *
 * PR-T4 makes it a SECOND line of defence and moves the map onto `globalThis`:
 *
 *   - The primary channel is now `A2ARunResult.usage`, which the backend returns directly. A direct
 *     field cannot be split by module identity.
 *   - The slot itself used to be a module-level `Map`. A DSH process that hot-reloads its plugin can
 *     hold TWO module instances at once: `a2a-executor.js` writes into instance A's map while
 *     `executor.js` reads instance B's, so a turn with a complete `assistant/message.usage` event still
 *     produced `resultMetadata.usage === undefined` (tokens displayed as 0). Keying the map off
 *     `Symbol.for(...)` on `globalThis` makes every instance in the process share one map, so the
 *     side channel survives ESM duplication and hot reload.
 *
 * It is deliberately small and bounded: one entry per in-flight request, removed on read, so a
 * long-lived host cannot accumulate samples. A sample for a request nobody reads is evicted by the
 * bounded insertion order below. It carries usage facts only — never text, arguments or credentials.
 */
const HOST_USAGE_SLOTS = 256;
/** Process-wide key. `Symbol.for` is registry-interned, so two module instances resolve the same symbol. */
const HOST_USAGE_SLOT_KEY = Symbol.for('1agents.acp.a2a.hostUsageSlots');

/**
 * The shared slot map.
 *
 * Resolved lazily and defensively: a frozen or exotic global, a non-Map value parked on the symbol by
 * some other actor, or a throwing property access all degrade to a private per-instance map rather than
 * breaking telemetry. Fail-open is the contract — a usage sample must never fail a business transition.
 */
function hostUsageSlots(): Map<string, A2AHostUsage> {
  try {
    const global = globalThis as unknown as Record<symbol, unknown>;
    const existing = global[HOST_USAGE_SLOT_KEY];
    if (existing instanceof Map) return existing as Map<string, A2AHostUsage>;
    const created = new Map<string, A2AHostUsage>();
    global[HOST_USAGE_SLOT_KEY] = created;
    return created;
  } catch {
    // A hostile/frozen global still gets correct, if instance-local, behaviour.
    return fallbackHostUsageSlots;
  }
}

/** Only used when `globalThis` refuses the symbol: the pre-PR-T4 behaviour, never worse than it was. */
const fallbackHostUsageSlots = new Map<string, A2AHostUsage>();

/**
 * Record the authoritative usage the host measured for one turn. An unknown or empty sample is a
 * no-op, so a host that cannot measure never writes a placeholder zero. Never throws: telemetry must
 * not fail a business transition.
 */
export function recordHostUsage(requestId: string, usage: unknown): void {
  try {
    if (typeof requestId !== 'string' || !requestId) return;
    const sanitized = sanitizeHostUsage(usage);
    if (!sanitized) return;
    const slots = hostUsageSlots();
    // Re-insert so the newest sample is last: the oldest key is the one evicted under pressure.
    slots.delete(requestId);
    slots.set(requestId, sanitized);
    while (slots.size > HOST_USAGE_SLOTS) {
      const oldest = slots.keys().next();
      if (oldest.done) break;
      slots.delete(oldest.value);
    }
  } catch { /* host usage is best-effort telemetry; it must never fail a task. */ }
}

/** Take (and consume) the usage sample recorded for one request, if the host measured one. */
export function takeHostUsage(requestId: string): A2AHostUsage | undefined {
  try {
    const slots = hostUsageSlots();
    const value = slots.get(requestId);
    if (value === undefined) return undefined;
    slots.delete(requestId);
    return value;
  } catch { return undefined; }
}

/** Drop any unconsumed sample for one request (a canceled turn must not leak into a later one). */
export function clearHostUsage(requestId: string): void {
  try { hostUsageSlots().delete(requestId); } catch { /* nothing to release */ }
}

const ALLOWED_FAILURE_REASONS = new Set<NonNullable<A2ARunResult['failureReason']>>([
  'missing-final-answer',
  'empty-turn',
  'provider-error-banner',
  'max-tokens',
  'forked',
  'unsupported-ending',
  'discarded',
  'disposed',
  'aborted',
  'interrupted',
]);

export function sanitizeFailureReason(value: unknown): A2ARunResult['failureReason'] | undefined {
  return typeof value === 'string' && ALLOWED_FAILURE_REASONS.has(value as NonNullable<A2ARunResult['failureReason']>)
    ? value as NonNullable<A2ARunResult['failureReason']>
    : undefined;
}

/** Produce identities even for an admission failure; artifact checks only run after completed execution. */
export async function createA2AResultMetadata(input: {
  taskId: string; contextId: string; requestId: string; startedAt: string;
  outcome: A2AResultMetadata['outcome']; target?: A2ATarget; contract?: A2AResultContract;
  validationCode?: string; preflight?: A2APreflightReport; usage?: A2AHostUsage; backgroundTasksPending?: boolean;
  failureReason?: A2ARunResult['failureReason'];
}): Promise<A2AResultMetadata> {
  const { target, contract } = input;
  // An explicit sample wins; otherwise use the one the execution host recorded for this request.
  // The slot is consumed either way (S3): leaving it behind would let a later task with the same
  // request identity inherit this turn's usage. A host that measured nothing leaves the field absent —
  // the metadata never invents a zero.
  const recorded = takeHostUsage(input.requestId);
  const usage = sanitizeHostUsage(input.usage) ?? recorded;
  const failureReason = sanitizeFailureReason(input.failureReason);
  const metadata: A2AResultMetadata = {
    version: 1, producer: '1agents/a2a-host', taskId: input.taskId, contextId: input.contextId,
    requestId: input.requestId, ...(target ? { sessionId: target.sessionId, cwd: target.cwd,
      ...(target.agentPreset ? { agentPreset: target.agentPreset } : {}),
      ...(target.provider ? { provider: target.provider, model: target.model } : {}),
      ...(target.reasoning ? { reasoning: target.reasoning } : {}),
      ...(target.acpOptions ? { acpOptions: structuredClone(target.acpOptions) } : {}),
      ...(target.optionCatalog ? { optionCatalog: structuredClone(target.optionCatalog) } : {}),
      ...(target.roleSkills ? { roleId: target.roleId, roleSkills: structuredClone(target.roleSkills) } : {}) } : {}),
    startedAt: input.startedAt, finishedAt: new Date().toISOString(), outcome: input.outcome,
    ...(contract ? { lineage: { ...contract, source: 'caller-declared' } } : {}),
    ...(target?.preflight || input.preflight ? { preflight: target?.preflight ?? input.preflight } : {}), artifacts: [],
    ...(usage ? { usage } : {}),
    ...(input.backgroundTasksPending ? { backgroundTasksPending: true } : {}),
    ...(failureReason ? { failureReason } : {}),
    validation: input.validationCode ? { status: 'failed', code: input.validationCode } : { status: 'not-requested' },
  };
  if (contract?.deliveryMode === 'workspace_git' && input.outcome === 'completed' && target?.cwd) {
    const gitDelivery = await sampleGitDelivery(target.cwd);
    if (gitDelivery) metadata.gitDelivery = gitDelivery;
  }
  if (contract?.artifactManifestPath && input.outcome === 'completed' && !input.validationCode) {
    const root = target?.preflight?.ok && target.preflight.jobDirectory;
    // A manifest the gateway announced by default is optional: no admitted directory or manifest means no artifacts,
    // and a bad one is reported in `validation` without failing a task that otherwise completed.
    // The gateway may name cwd through a symlink while the host stores the resolved path, so compare both spellings.
    const real = async (path: string) => realpath(path).catch(() => path);
    const manifestDirectory = dirname(contract.artifactManifestPath);
    const implicit = Boolean(target?.cwd) && (isImplicitJobDirectory(target!.cwd, manifestDirectory)
      || isImplicitJobDirectory(await real(target!.cwd), await real(manifestDirectory)));
    if (!root) {
      if (implicit) return metadata;
      throw new A2AResultValidationError('artifact-job-directory-not-admitted');
    }
    if (await realpath(root) !== root) {
      if (implicit) { metadata.validation = { status: 'failed', code: 'job-directory-changed' }; return metadata; }
      throw new A2AResultValidationError('job-directory-changed');
    }
    if (implicit && !(await lstat(contract.artifactManifestPath).catch(() => undefined))) return metadata;
    const admittedSpace = target?.preflight?.artifactSpace;
    const extraRoots = admittedSpace && await realpath(admittedSpace) === admittedSpace ? [admittedSpace] : [];
    if (admittedSpace && !extraRoots.length) {
      const code = 'artifact-space-changed';
      if (implicit) { metadata.validation = { status: 'failed', code }; return metadata; }
      throw new A2AResultValidationError(code);
    }
    let cwdRoot: string | undefined;
    if (contract.deliveryMode === 'workspace_files' && target?.cwd) cwdRoot = await realpath(target.cwd).catch(() => undefined);
    // A caller whitelist narrows admissible cwd output to named subdirectories. It never widens the
    // sensitive-path check: allow-listed files still go through isSensitiveWorkspaceFile below.
    let outputRoots: string[] | undefined;
    let allowedSensitiveRoot: string | undefined;
    if (contract.allowedOutputRoots?.length && target?.cwd) {
      const cwdReal = await realpath(target.cwd);
      outputRoots = await resolveAllowedOutputRoots(cwdReal, contract.allowedOutputRoots);
      allowedSensitiveRoot = cwdReal;
    }
    try { metadata.artifacts = await verifiedArtifacts(root, extraRoots, contract.artifactManifestPath, {
      ...(outputRoots === undefined && cwdRoot ? { cwdRoot } : {}),
      ...(outputRoots !== undefined ? { outputRoots } : {}),
      ...(allowedSensitiveRoot ?? cwdRoot ? { sensitiveRoot: allowedSensitiveRoot ?? cwdRoot } : {}),
    }); }
    catch (error) {
      const code = error instanceof A2AResultValidationError ? error.code : 'artifact-manifest-or-file-unavailable';
      if (implicit) { metadata.validation = { status: 'failed', code }; return metadata; }
      throw error instanceof A2AResultValidationError ? error : new A2AResultValidationError(code);
    }
    metadata.validation = { status: 'passed' };
  }
  return metadata;
}

/** A system sidecar is optional for legacy callers, but mandatory when an admitted job is specified. */
export async function saveA2AResultMetadata(metadata: A2AResultMetadata, target?: A2ATarget): Promise<void> {
  const root = target?.preflight?.ok && target.preflight.jobDirectory;
  if (!root) return;
  if (await realpath(root) !== root || !(await lstat(root)).isDirectory()) throw new A2AResultValidationError('job-directory-changed');
  const filename = `result-metadata.${encodeURIComponent(metadata.taskId)}.json`;
  if (basename(filename) !== filename) throw new A2AResultValidationError('invalid-task-id');
  const destination = join(root, filename);
  const temporary = join(root, `.result-${randomUUID()}.tmp`);
  metadata.recordPath = destination;
  let file;
  try {
    file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await file.writeFile(JSON.stringify(metadata, null, 2) + '\n');
    await file.sync();
    await file.close(); file = undefined;
    // rename replaces a pre-existing symlink itself rather than following it.
    await rename(temporary, destination);
  } finally {
    await file?.close();
    await unlink(temporary).catch(() => {});
  }
}
