/**
 * One product-intro outline run on a role's case: the executor writes outline.json in a prepared
 * work directory, the role's program checks run on it, and a failed check goes back to the
 * same session with its evidence. No model judges the result here; people accept it on the workbench.
 * The checked bytes are recorded by sha256, and a delivered copy in the job's artifact folder must match them.
 * Each run appends a line to the role's ledger, which the gate reads to decide when development is done.
 * Everything sent back goes through the task ticket on the executor's job (execution/ticket.ts), kept by the gateway:
 * the executor handles it with its ticket tools, every step is a ledger event, and ticket.json is a read-only export.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { checkResultSchema, pendingItems, qualityReviewSchema, type QualityReview, type CheckResult, type Ticket, unsettledMust } from '../execution/ticket.js';
import { computeChecksDigest, computeRoleDigest, loadCalibration } from './calibrate.js';
import { effectiveEnforcement, loadChecklist, renderExecutorChecklistPrompt, renderQaChecklistPrompt, toTicketSelfChecks } from './checklist.js';
import { defaultOutlineWorkflow, firstRoundSubmitGate, runRoundDag } from './engine.js';

const caseSchema = z.object({
  schemaVersion: z.literal(1), id: z.string().min(1), kind: z.enum(['original', 'variant']), locked: z.boolean(),
  input: z.object({ repo: z.string().min(1), commit: z.string().regex(/^[0-9a-f]{40}$/),
    exclude: z.array(z.string().min(1)), audience: z.string().min(1) }).strict(),
  features: z.string().min(1).nullable(), accepted: z.unknown(),
}).strict();
const featuresSchema = z.object({ repo: z.string(), commit: z.string(), confirmation: z.unknown(),
  features: z.array(z.object({ id: z.string().min(1), name: z.string().min(1) }).passthrough()).min(1) }).passthrough();
const resultsSchema = z.array(checkResultSchema);
/**
 * What training may change in the executor besides the first user message, which carries the role and is always
 * trained; the agent's own system prompt and persona are never replaced. Tools and skills are only controlled on
 * DSH's own presets, so a role that trains them cannot run on an ACP agent; `presets` narrows the executors further.
 */
const LAYERS = { prompt: '第一条消息', skills: '技能', tools: '工具和权限', model: '模型和模式' } as const;
const profileSchema = z.object({ id: z.string().min(1), training: z.object({
  layers: z.array(z.enum(Object.keys(LAYERS) as [keyof typeof LAYERS, ...(keyof typeof LAYERS)[]])).refine(layers => layers.includes('prompt'), 'layers must include prompt'),
  presets: z.array(z.string().min(1)).min(1).optional() }).strict().optional() }).passthrough();
const acpPreset = (preset: string) => preset.startsWith('oneagents-acp-');

export type { CheckResult, QualityReview };
/** One QA pass over a frozen copy of the outline, in its own session. */
export interface ReviewRecord { jobId?: string; executionStatus: string; outlineCopy: string; review?: QualityReview; error?: string }
export interface OutlineRound {
  round: number; jobId: string; executionStatus: string; passed: boolean; results: CheckResult[]; outlineSha256?: string; review?: ReviewRecord;
  /** Why the round went back unchecked: the executor finished without submitting the ticket. */
  ticketErrors?: string[];
}
export type Phase = 'dev' | 'test';
/** `host_error`: the host itself failed mid-run (the gateway went away, a call threw); the run is recorded and the error rethrown. */
export type StopReason = 'passed' | 'max_bounces' | 'max_revisions' | 'stalled' | 'needs_human' | 'not_completed' | 'review_failed' | 'host_error';
/** The role version is the last commit that touched the role directory; uncommitted changes make a run unattributable. */
export interface RoleVersion { commit?: string; dirty: boolean }
export interface OutlineRunReport {
  roleId: string; caseId: string; phase: Phase; role: RoleVersion; repo: string; commit: string; workDirectory: string; outlinePath: string; ticketPath: string;
  /** The executor's job, which carries the ticket. */
  jobId?: string;
  featuresConfirmed: boolean; rounds: OutlineRound[]; passed: boolean; stopReason: StopReason; startedAt: string; finishedAt: string;
  /** Cumulative active duration (ms) across resume segments, excluding idle time between runs. */
  durationMs?: number;
  route?: RunRoute;
  usage?: RunUsage;
  /** Attempt IDs whose per-attempt usage has already been folded into `usage` (for idempotent resume). */
  usageAttempts?: string[];
  /** The host error that stopped the run. */
  error?: string;
}
/** Model route metadata recorded on a run (observe-only). */
export interface RunRoute { provider?: string; model?: string }
/** Token and cost metrics recorded on a run when reported by the gateway/executor (per-attempt delta). */
export interface RunUsage { promptTokens?: number; completionTokens?: number; costUsd?: number }
/** Runtime environment snapshot recorded on a run for cross-run comparability. */
export interface RunEnvironment { harnessVersion?: string; nodeVersion?: string; concurrency?: number; timeoutMs?: number }

/** One line of `<workspace>/<role>/ledger.jsonl`. */
export interface LedgerEntry {
  startedAt: string; finishedAt?: string; phase: Phase; caseId: string; caseKind: 'original' | 'variant'; role: RoleVersion; passed: boolean; stopReason: StopReason;
  /** The executor's first outline passed every program check without a bounce. */
  firstDraftPassed: boolean; bounces: number; revisions: number; scores: Record<string, number>[];
  mustIssues: number; proposals: NonNullable<QualityReview['proposals']>; workDirectory: string; ticketPath: string;
  /** The executor's job, which carries the ticket; the gate reads the proposals' current state from it. */
  jobId?: string; originSessionId?: string;
  /** SHA-256 of checklist.json and checks/ at this run, so a later version can see whether the rules changed. */
  checksDigest?: string;
  /** Optional observe-only run metrics (backward-compatible with legacy ledger rows). */
  route?: RunRoute;
  usage?: RunUsage;
  durationMs?: number;
  env?: RunEnvironment;
  reworkRounds?: number;
}
export interface OutlineRunOptions {
  roleDirectory: string; caseId: string; projectPath: string; workspace: string;
  /** A test run needs a committed role directory and QA; development runs take whatever is on disk. */
  phase?: Phase;
  targetId: string; agentPreset: string; originSessionId: string;
  /** Times a failed check goes back to the executor. The design default is one. */
  maxBounces?: number; pollMs?: number; timeoutMs?: number; python?: string;
  /** Optional model route metadata and concurrency hint recorded on the ledger (observe-only). */
  route?: RunRoute;
  concurrency?: number;
  /** How to run acp-service: the executor's ticket commands, and the coach's answer to a process request. */
  cli?: { command: string; url: string };
  /** A QA agent reviews each outline that passes the program checks and may send it back for revision, by default up to three times. */
  qa?: { agentPreset?: string; targetId?: string; maxRevisions?: number };
  invoke: (method: string, params: Record<string, unknown>) => Promise<any>;
  log?: (line: string) => void; now?: () => Date;
  /** A run directory: goes on with the run recorded there instead of starting one. */
  resume?: string;
  /** Trial records observe-only failures; formal (the default for a test run) can promote them to block. */
  mode?: 'trial' | 'formal';
}

/** Runs that stopped because something did not finish; the others stopped by the training's rules. */
const RESUMABLE: StopReason[] = ['not_completed', 'review_failed', 'host_error'];
const terminal = new Set(['completed', 'failed', 'canceled', 'rejected']);

function readHarnessVersion(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../../package.json', '../../../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(path.resolve(here, rel), 'utf8')) as { name?: string; version?: string };
      if (pkg.name === '@1agents/acp-service' && typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    } catch { /* try next candidate */ }
  }
  return undefined;
}
const HARNESS_VERSION = readHarnessVersion();

const nonEmptyString = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const nonNegativeNumber = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * Extract model route from a gateway `LedgerJobView` (`execution_get`) or explicit option object.
 * Authoritative source is `resultMetadata.{provider,model}` (written by the execution host); falls back to
 * explicit `route` or the current attempt's `input.{provider,model}`. Never reads transport `attempt.provider`
 * or `targetSnapshot.provider` (which are driver names like `'a2a'` / `'resident_role'`).
 */
function extractRoute(value: unknown): RunRoute | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const resultMeta = (record.resultMetadata && typeof record.resultMetadata === 'object'
    ? record.resultMetadata : undefined) as Record<string, unknown> | undefined;
  const routeObj = (record.route && typeof record.route === 'object' ? record.route : undefined) as Record<string, unknown> | undefined;
  const attempts = Array.isArray(record.attempts) ? record.attempts : [];
  const currentAttemptId = nonEmptyString(record.currentAttemptId) ?? nonEmptyString(record.attemptId);
  const currentAttempt = (currentAttemptId
    ? attempts.find(item => item && typeof item === 'object' && (item as Record<string, unknown>).attemptId === currentAttemptId)
    : attempts.at(-1)) as Record<string, unknown> | undefined;
  const attemptInput = (currentAttempt?.input && typeof currentAttempt.input === 'object'
    ? currentAttempt.input : undefined) as Record<string, unknown> | undefined;

  const provider = nonEmptyString(resultMeta?.provider) ?? nonEmptyString(routeObj?.provider) ?? nonEmptyString(attemptInput?.provider);
  const model = nonEmptyString(resultMeta?.model) ?? nonEmptyString(routeObj?.model) ?? nonEmptyString(attemptInput?.model);
  if (!provider && !model) return undefined;
  return { ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
}

/**
 * Extract per-attempt usage metrics if reported on `resultMetadata.usage`, `usage`, or `result.usage`.
 * Contract: values reported on terminal `execution_get` are treated as per-attempt deltas and deduplicated by `attemptId`.
 */
function extractUsage(value: unknown): RunUsage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const resultMeta = (record.resultMetadata && typeof record.resultMetadata === 'object'
    ? record.resultMetadata : undefined) as Record<string, unknown> | undefined;
  const resultObj = (record.result && typeof record.result === 'object' ? record.result : undefined) as Record<string, unknown> | undefined;
  const raw = (resultMeta?.usage && typeof resultMeta.usage === 'object'
    ? resultMeta.usage
    : record.usage && typeof record.usage === 'object'
      ? record.usage
      : resultObj?.usage && typeof resultObj.usage === 'object' ? resultObj.usage : undefined) as Record<string, unknown> | undefined;
  if (!raw) return undefined;
  const promptTokens = nonNegativeNumber(raw.promptTokens) ?? nonNegativeNumber(raw.inputTokens);
  const completionTokens = nonNegativeNumber(raw.completionTokens) ?? nonNegativeNumber(raw.outputTokens);
  const costUsd = nonNegativeNumber(raw.costUsd) ?? nonNegativeNumber(raw.cost);
  if (promptTokens === undefined && completionTokens === undefined && costUsd === undefined) return undefined;
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function mergeUsage(target: RunUsage, delta?: RunUsage): void {
  if (!delta) return;
  if (delta.promptTokens !== undefined) target.promptTokens = (target.promptTokens ?? 0) + delta.promptTokens;
  if (delta.completionTokens !== undefined) target.completionTokens = (target.completionTokens ?? 0) + delta.completionTokens;
  if (delta.costUsd !== undefined) target.costUsd = Number(((target.costUsd ?? 0) + delta.costUsd).toFixed(8));
}

function run(command: string, args: string[], options: { cwd?: string; input?: NodeJS.ReadableStream } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, stdio: [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    if (options.input) options.input.pipe(child.stdin!);
    child.once('error', reject);
    child.once('close', code => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** The pinned commit as plain files, with the case's excluded paths removed. */
async function exportProject(repository: string, commit: string, destination: string, exclude: string[]): Promise<void> {
  if ((await run('git', ['-C', repository, 'cat-file', '-e', `${commit}^{commit}`])).code !== 0) throw new Error(`Commit ${commit} is not in ${repository}`);
  await mkdir(destination, { recursive: true });
  const archive = spawn('git', ['-C', repository, 'archive', '--format=tar', commit], { stdio: ['ignore', 'pipe', 'pipe'] });
  const archived = new Promise<number>((resolve, reject) => { archive.once('error', reject); archive.once('close', code => resolve(code ?? 1)); });
  const extracted = await run('tar', ['-x', '-C', destination], { input: archive.stdout! });
  if (await archived !== 0 || extracted.code !== 0) throw new Error(`Could not export ${commit}: ${extracted.stderr.trim()}`);
  for (const entry of exclude) {
    const target = path.resolve(destination, entry);
    if (path.isAbsolute(entry) || !target.startsWith(destination + path.sep)) throw new Error(`Excluded path leaves the project: ${entry}`);
    await rm(target, { recursive: true, force: true });
  }
}

function taskPrompt(role: string, kase: z.infer<typeof caseSchema>, work: string, python: string): string {
  return `${role}\n\n## 本次任务\n\n- 工作目录：${work}\n- 仓库：${kase.input.repo}\n- 提交：${kase.input.commit}\n- 受众：${kase.input.audience}\n- 自查用的 Python：\`${python}\`（已装好 jsonschema）\n\n读 \`project/\`，按 \`features.json\` 和 \`checks/outline.schema.json\` 写出 \`${path.join(work, 'outline.json')}\`。自查：\`${python} -I checks/check_outline.py outline.json features.json project\`。通过后结束，最终答复给出文件路径。\n\n这次任务的任务单记在系统里，宿主维护。被打回时，意见都在任务单上，按打回消息里的步骤用 \`ticket_show\`、\`ticket_mark\`、\`ticket_submit\` 工具（或打回消息里给的命令）处理；工作目录里的 \`ticket.json\` 只是只读导出。`;
}

/** The checks need jsonschema, so the interpreter is resolved once and handed to the executor by absolute path. */
async function checkInterpreter(name: string): Promise<string> {
  const found = await run(name, ['-I', '-c', 'import sys; from jsonschema import Draft202012Validator; print(sys.executable)']);
  if (found.code !== 0) throw new Error(`${name} cannot run the role checks (needs jsonschema with Draft 2020-12); pass another interpreter`);
  return found.stdout.trim();
}

/** The three ticket operations as tools and, when the host gave a CLI, as commands for an executor without the tools. */
type TicketSteps = (ticket: Ticket) => string;
function ticketSteps(jobId: string, cli?: { command: string; url: string }): TicketSteps {
  const ticket = cli && `${cli.command} ticket`;
  const commands = cli ? `\n\nACP 智能体里这三个工具由 \`oneagents-conversation\` MCP 服务提供。找不到这些工具时，在终端里用命令做同样的事：\n\n- 查看：\`${ticket} pending --job ${jobId} --url ${cli.url}\`\n- 标记：\`${ticket} mark --job ${jobId} --url ${cli.url} --id 编号 --state done --note '怎么改的'\`\n- 提交：\`${ticket} submit --job ${jobId} --url ${cli.url}\`` : '';
  return ticket => {
    const pending = pendingItems(ticket);
    return `任务单上有 ${pending.length} 条待处理（${pending.filter(item => item.severity === 'must').length} 条必须改）：\n\n1. 调用 \`ticket_show\` 工具查看待处理的意见和证据。\n2. 在同一个 outline.json 上逐条修改。改完一条就调用 \`ticket_mark\`：\`id\` 填编号，\`state\` 填 \`done\`，\`note\` 写怎么改的；不同意的 \`state\` 填 \`disputed\`，\`note\` 写理由。\n3. 全部处理完，调用 \`ticket_submit\`。\n4. 用任务里给的 Python 再运行自查，全部检查通过后结束，最终答复给出文件路径。${commands}\n\n任务单只能用这三个工具${cli ? '或这三条命令' : ''}处理；工作目录里的 ticket.json 是只读导出，改它没有用。`;
  };
}

function bouncePrompt(steps: TicketSteps, ticket: Ticket, round: number): string {
  return `宿主程序检查没有通过（第 ${round} 轮），未通过的检查项和证据已写进任务单。${steps(ticket)}`;
}

function ticketBouncePrompt(steps: TicketSteps, ticket: Ticket, problems: string[]): string {
  return `任务单没有按规定处理：\n\n${problems.map(problem => `- ${problem}`).join('\n')}\n\n${steps(ticket)}`;
}

export async function roleVersion(roleDirectory: string): Promise<RoleVersion> {
  const last = await run('git', ['-C', roleDirectory, 'log', '-1', '--format=%H', '--', '.']);
  const status = await run('git', ['-C', roleDirectory, 'status', '--porcelain', '--untracked-files=all', '--', '.']);
  const commit = last.code === 0 && last.stdout.trim() ? last.stdout.trim() : undefined;
  return { ...(commit ? { commit } : {}), dirty: !commit || status.code !== 0 || status.stdout.trim() !== '' };
}

export const ledgerPath = (workspace: string, roleId: string) => path.join(path.resolve(workspace), roleId, 'ledger.jsonl');

/** More revisions stop helping when the same issue survives two re-reviews in a row, or the total score has not risen twice running. */
function stalled(reviews: QualityReview[]): boolean {
  const open = (review?: QualityReview) => new Set((review?.previous ?? []).filter(p => p.status === 'not_fixed' || p.status === 'partly').map(p => p.id));
  const before = open(reviews.at(-2));
  if ([...open(reviews.at(-1))].some(where => before.has(where))) return true;
  const totals = reviews.map(review => Object.values(review.scores).reduce((sum, score) => sum + score, 0));
  return totals.length >= 3 && totals.at(-1)! <= totals.at(-2)! && totals.at(-2)! <= totals.at(-3)!;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function reviewPrompt(qaRole: string, kase: z.infer<typeof caseSchema>, work: string, copy: string, output: string): string {
  return `${qaRole}\n\n## 本次质检\n\n- 工作目录：${work}\n- 要审的大纲：\`${copy}\`\n- 项目副本（只读）：\`${path.join(work, 'project')}\`\n- 功能清单：\`${path.join(work, 'features.json')}\`\n- 任务单（系统里的任务单的只读导出）：\`${path.join(work, 'ticket.json')}\`\n- 仓库：${kase.input.repo}\n- 受众：${kase.input.audience}\n\n把质检结果写到 \`${output}\`，写完立即结束。不要修改其他任何文件。`;
}

/** A re-review continues the same QA session, so it remembers its own issues and checks them first. */
function reReviewPrompt(copy: string, output: string, ticketPath: string, round: number): string {
  return `执行者按任务单改了大纲（第 ${round} 轮）。新版本：\`${copy}\`。任务单记在系统里，只读导出在 \`${ticketPath}\`；执行者在上面把你的每条意见标了 done（已改）或 disputed（不同意），并写了说明。\n\n按 QA.md 的复审要求：先在 previous 里用任务单编号逐条核对执行者处理过的质检意见，再用同样的标准打分，issues 只写新问题。把结果写到 \`${output}\`，写完立即结束。不要修改其他任何文件。`;
}

function revisePrompt(steps: TicketSteps, ticket: Ticket, review: QualityReview, round: number): string {
  return `质检审了你第 ${round} 轮的大纲，结论是需要修改：${review.summary}\n\n质检的意见已写进任务单，没改到位的旧意见已重新打开。${steps(ticket)}`;
}

async function check(work: string, python: string, jobId: string): Promise<{ results: CheckResult[]; outlineSha256?: string }> {
  const outline = path.join(work, 'outline.json');
  const bytes = await readFile(outline).catch(() => undefined);
  if (!bytes) return { results: [{ itemId: 'P0', pass: false, evidence: [{ message: 'outline.json 不存在或不是普通文件' }] }] };
  const outlineSha256 = sha256(bytes);
  const result = await run(python, ['-I', path.join(work, 'checks', 'check_outline.py'), outline, path.join(work, 'features.json'), path.join(work, 'project')], { cwd: work });
  let results: CheckResult[];
  try { results = resultsSchema.parse(JSON.parse(result.stdout)); }
  catch { results = [{ itemId: 'P0', pass: false, evidence: [{ message: 'outline.json 不是可读的 JSON，或检查程序出错', stderr: result.stderr.slice(-2000) }] }]; }
  // The host delivers the copy in the job's artifact folder, so it must be the very bytes that were checked.
  const delivered = path.join(work, '.1agents', 'jobs', jobId, 'outline.json');
  const copy = await readFile(delivered).catch(() => undefined);
  if (copy) {
    const copySha256 = sha256(copy);
    results.push({ itemId: 'D1', pass: copySha256 === outlineSha256, evidence: copySha256 === outlineSha256 ? [] : [{ path: path.relative(work, delivered),
      message: `产物目录里的 outline.json（sha256 ${copySha256}）和工作目录的 outline.json（sha256 ${outlineSha256}）字节不一致，请让两份完全相同` }] });
  }
  return { results, outlineSha256 };
}

/** Non-resume runs allocate an exclusive work directory so runs started within the same second never share run-state.json or clientRequestId. */
async function allocateWorkDirectory(roleRoot: string, caseId: string, stamp: string): Promise<{ work: string; runStamp: string }> {
  for (let suffix = 1; suffix <= 1000; suffix++) {
    const runStamp = suffix === 1 ? stamp : `${stamp}-${suffix}`;
    const work = path.join(roleRoot, `${caseId}-${runStamp}`);
    await mkdir(path.dirname(work), { recursive: true });
    try {
      await mkdir(work);
      return { work, runStamp };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new Error(`Could not allocate a unique work directory under ${roleRoot} for ${caseId}-${stamp}`);
}

export async function runOutlineCase(options: OutlineRunOptions): Promise<OutlineRunReport> {
  const log = options.log ?? (() => {}), now = options.now ?? (() => new Date());
  const pollMs = options.pollMs ?? 10_000, timeoutMs = options.timeoutMs ?? 60 * 60_000;
  const prior = options.resume ? JSON.parse(await readFile(path.join(options.resume, 'run.json'), 'utf8')) as OutlineRunReport : undefined;
  const python = await checkInterpreter(options.python ?? 'python3');
  const segmentStartDate = now();
  const startedAt = prior?.startedAt ?? segmentStartDate.toISOString();
  const segmentStartedMs = segmentStartDate.getTime();
  const priorDurationMs = prior
    ? (typeof prior.durationMs === 'number' && Number.isFinite(prior.durationMs) && prior.durationMs >= 0
      ? prior.durationMs
      : Math.max(0, (Date.parse(prior.finishedAt) || segmentStartedMs) - (Date.parse(prior.startedAt) || segmentStartedMs)))
    : 0;
  const roleDirectory = path.resolve(options.roleDirectory);
  const profile = profileSchema.parse(JSON.parse(await readFile(path.join(roleDirectory, 'profile.json'), 'utf8'))), roleId = profile.id;
  const layers = profile.training?.layers ?? ['prompt'];
  if (profile.training?.presets && !profile.training.presets.includes(options.agentPreset)) throw new Error(`This role runs only on ${profile.training.presets.join(', ')}, not ${options.agentPreset}`);
  if (acpPreset(options.agentPreset) && (layers.includes('tools') || layers.includes('skills'))) throw new Error(`This role trains ${layers.filter(layer => layer === 'tools' || layer === 'skills').join(' and ')}, which only DSH's own presets control; ${options.agentPreset} is an ACP agent`);
  const caseDirectory = path.join(roleDirectory, 'cases', options.caseId);
  const kase = caseSchema.parse(JSON.parse(await readFile(path.join(caseDirectory, 'case.json'), 'utf8')));
  if (!kase.features) throw new Error(`Case ${kase.id} has no confirmed feature list yet`);
  const features = featuresSchema.parse(JSON.parse(await readFile(path.join(caseDirectory, kase.features), 'utf8')));
  if (features.repo !== kase.input.repo || features.commit !== kase.input.commit) throw new Error('The feature list belongs to another repository or commit');
  const phase = options.phase ?? 'dev', role = await roleVersion(roleDirectory);
  if (phase === 'test' && role.dirty) throw new Error('A test run needs the role directory committed with no local changes');
  if (phase === 'test' && !options.qa) throw new Error('A test run needs the QA review');
  const checklist = await loadChecklist(roleDirectory);
  // The outline run always drives the built-in check graph. A role directory no longer carries a
  // workflow: first-class workflows live in `.1agents/workflows/<workflowId>.json` and are dispatched
  // through `execution_submit` with `input.workflowId`.
  const workflow = defaultOutlineWorkflow();
  const mode = options.mode ?? (phase === 'test' ? 'formal' : 'trial');
  const policy = workflow.policies[mode];
  const maxBounces = options.maxBounces ?? policy.maxProgramBounces;
  const produce = workflow.nodes.find(node => node.id === workflow.entry) ?? workflow.nodes.find(node => node.type === 'executor_turn');
  const requireTicketSubmit = produce?.requireTicketSubmit === true;

  const baseStamp = startedAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  if (prior) {
    if (prior.roleId !== roleId || prior.caseId !== kase.id || prior.phase !== phase) throw new Error(`That run is ${prior.roleId} / ${prior.caseId} in phase ${prior.phase}`);
    if (prior.passed) throw new Error('That run already passed');
    if (!RESUMABLE.includes(prior.stopReason)) throw new Error(`That run stopped by the training's rules (${prior.stopReason}); start a new one to try again`);
    if (prior.role.commit !== role.commit || prior.role.dirty !== role.dirty) throw new Error(`The role changed since that run (${prior.role.commit?.slice(0, 8)}); start a new one`);
  }
  const allocated = prior ? undefined : await allocateWorkDirectory(path.join(path.resolve(options.workspace), roleId), kase.id, baseStamp);
  const work = prior ? path.resolve(options.resume!) : allocated!.work;
  const stamp = allocated?.runStamp ?? (path.basename(work).startsWith(`${kase.id}-`) ? path.basename(work).slice(kase.id.length + 1) : baseStamp);
  if (!prior) {
    await exportProject(path.resolve(options.projectPath), kase.input.commit, path.join(work, 'project'), kase.input.exclude);
    await cp(path.join(roleDirectory, 'checklist.json'), path.join(work, 'checklist.json'));
    await cp(path.join(roleDirectory, 'rubric.json'), path.join(work, 'rubric.json')).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
    await cp(path.join(roleDirectory, 'checks'), path.join(work, 'checks'), { recursive: true });
    await cp(path.join(caseDirectory, kase.features), path.join(work, 'features.json'));
  }
  log(`${prior ? '接着跑，工作目录' : '工作目录'}：${work}`);
  log(`阶段：${phase === 'dev' ? '开发' : '测试'}，角色版本：${role.commit?.slice(0, 8) ?? '未提交'}${role.commit && role.dirty ? '（有未提交的改动）' : ''}`);
  log(`执行者：${options.agentPreset}，训练的层：${layers.map(layer => LAYERS[layer]).join('、')}`);
  if (!features.confirmation) log('注意：这份功能清单还没有经人确认。');

  /** Process requests already reported, so each is said once. */
  const reported = new Set<string>();
  let observedRoute: RunRoute | undefined = extractRoute(prior?.route ? { route: prior.route } : options.route ? { route: options.route } : undefined);
  const observedUsage: RunUsage = prior?.usage ? { ...prior.usage } : {};
  const seenUsageAttempts = new Set<string>(prior?.usageAttempts ?? []);
  const recordJobTelemetry = (view: unknown, isExecutor: boolean) => {
    if (isExecutor) {
      const detected = extractRoute(view);
      if (detected) {
        // Authoritative resultMetadata overrides partial/caller route when present.
        const fromMeta = Boolean((view as Record<string, unknown>)?.resultMetadata);
        observedRoute = fromMeta
          ? { provider: detected.provider ?? observedRoute?.provider, model: detected.model ?? observedRoute?.model }
          : { provider: observedRoute?.provider ?? detected.provider, model: observedRoute?.model ?? detected.model };
      }
    }
    const usage = extractUsage(view);
    if (usage) {
      const record = view as Record<string, unknown>;
      const attemptKey = nonEmptyString(record.attemptId) ?? nonEmptyString(record.currentAttemptId);
      if (attemptKey) {
        if (seenUsageAttempts.has(attemptKey)) return;
        seenUsageAttempts.add(attemptKey);
      }
      mergeUsage(observedUsage, usage);
    }
  };
  /** Tells the gateway this run no longer waits on a job that may still run, so the workbench lists it for a later re-query. */
  const unwatch = (jobId: string, reason: string) => options.invoke('execution_unwatch', { originSessionId: options.originSessionId, jobId, reason })
    .catch(error => log(`任务 ${jobId}：没能记下停止等待（${error instanceof Error ? error.message : String(error)}）`));
  const wait = async (jobId: string, isExecutor = false): Promise<string> => {
    const deadline = Date.now() + timeoutMs; let last = '';
    for (;;) {
      // The query only reads; a slow or failed one is retried until the round's time is up.
      const view = await options.invoke('execution_get', { originSessionId: options.originSessionId, jobId })
        .catch(error => { log(`任务 ${jobId}：查询状态失败（${error instanceof Error ? error.message : String(error)}），继续等待`); return undefined; });
      const status = view ? String(view.executionStatus ?? 'unknown') : last;
      if (status !== last) { log(`任务 ${jobId}：${status}${status === 'input_required' ? '（等待人在工作台处理）' : ''}`); last = status; }
      if (terminal.has(status)) {
        if (view) recordJobTelemetry(view, isExecutor);
        return status;
      }
      // A request beyond the executor's preset leaves the task working while it waits; the coach answers it by default.
      const requests = (await options.invoke('execution_process_requests', { originSessionId: options.originSessionId, jobId }).catch(() => undefined) as
        { requests?: { requestId: string; status: string; kind: string; toolTitle?: string }[] } | undefined)?.requests ?? [];
      for (const request of requests.filter(item => item.status === 'pending' && !reported.has(item.requestId))) {
        reported.add(request.requestId);
        const asked = request.kind === 'permission' ? `工具「${request.toolTitle}」待批准` : request.kind === 'plan' ? '计划待批准' : '有提问待回答';
        log(`任务 ${jobId} 的过程请求 ${request.requestId}：${asked}。${request.kind === 'question' ? '在工作台回答' : `教练处理：${options.cli ? `${options.cli.command} process` : 'acp-service process'} answer --job ${jobId} --id ${request.requestId} approve|reject --note 理由${options.cli ? ` --url ${options.cli.url}` : ''}`}`);
      }
      if (Date.now() > deadline) {
        log(`任务 ${jobId}：${Math.round(timeoutMs / 60_000)} 分钟内没有结束，停止等待`);
        await unwatch(jobId, `rsi run 等了 ${Math.round(timeoutMs / 60_000)} 分钟没有结束`);
        return 'timed_out';
      }
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  };

  const selfChecks = requireTicketSubmit ? toTicketSelfChecks(checklist, mode, policy.enforceObserveAsBlock) : [];
  // Self-checks are projected into the executor prompt only when this run actually mounts them.
  // Otherwise an item that is merely declared would tell the executor to punch a card the ticket does not have.
  const executorChecklist = selfChecks.length ? checklist : {
    ...checklist,
    items: checklist.items.map(item => item.kind === 'self' || item.kind === 'self_and_qa' || item.selfCheck
      ? { ...item, modePolicy: { ...item.modePolicy, [mode]: 'skip' as const } } : item),
  };
  const roleText = `${await readFile(path.join(roleDirectory, 'ROLE.md'), 'utf8')}\n\n${renderExecutorChecklistPrompt(executorChecklist, mode, policy.enforceObserveAsBlock)}`;
  const qaRole = options.qa ? `${await readFile(path.join(roleDirectory, 'QA.md'), 'utf8')}\n\n${renderQaChecklistPrompt(checklist, mode, policy.enforceObserveAsBlock)}` : '';
  const outlinePath = path.join(work, 'outline.json'), ticketPath = path.join(work, 'ticket.json');
  /**
   * One QA session per task: the first review opens it and each re-review continues it. The QA agent reads a
   * frozen copy; if it touches the live outline anyway, the executor's version is restored.
   */
  let qaJobId = prior?.rounds.flatMap(round => round.review?.jobId ?? []).at(-1);
  const review = async (round: number, resuming = false): Promise<ReviewRecord> => {
    await mkdir(path.join(work, 'reviews'), { recursive: true });
    const copy = path.join(work, 'reviews', `outline-r${round}.json`), output = path.join(work, 'reviews', `review-r${round}.json`);
    const bytes = await readFile(outlinePath);
    await writeFile(copy, bytes);
    const clientRequestId = `${roleId}:${kase.id}:${stamp}:review-${round}${resuming ? `-resume-${now().toISOString()}` : ''}`;
    // Going on with a review: if QA is still at it, or has written its result, only the waiting was lost.
    const qaStatus = resuming && qaJobId ? String((await options.invoke('execution_get', { originSessionId: options.originSessionId, jobId: qaJobId })).executionStatus) : undefined;
    const lostOnlyTheWait = qaStatus !== undefined && (!terminal.has(qaStatus) || (qaStatus === 'completed' && await readFile(output).then(() => true, () => false)));
    if (lostOnlyTheWait) log(`第 ${round} 轮质检：接着等任务 ${qaJobId}`);
    else if (qaJobId) {
      await options.invoke('execution_continue', { originSessionId: options.originSessionId, jobId: qaJobId, clientRequestId,
        input: { prompt: resuming && !reviews.length ? reviewPrompt(qaRole, kase, work, copy, output) : reReviewPrompt(copy, output, ticketPath, round) } });
    } else {
      // A child of the executor's job, so the ledger shows the two as one run and cancelling the run reaches QA.
      const executor = await options.invoke('execution_get', { originSessionId: options.originSessionId, jobId });
      const submitted = await options.invoke('execution_submit', { originSessionId: options.originSessionId, targetId: options.qa!.targetId ?? options.targetId,
        title: `质检：产品介绍大纲 ${kase.input.repo}`, clientRequestId, purpose: 'qa_review',
        parentJobRef: { sourceId: executor.sourceId, jobId }, parentAttemptId: executor.currentAttemptId,
        input: { cwd: work, agentPreset: options.qa!.agentPreset ?? options.agentPreset, prompt: reviewPrompt(qaRole, kase, work, copy, output) } });
      qaJobId = String(submitted.jobId);
    }
    const record: ReviewRecord = { jobId: qaJobId!, executionStatus: await wait(qaJobId!), outlineCopy: copy };
    const after = await readFile(outlinePath).catch(() => undefined);
    if (!after || sha256(after) !== sha256(bytes)) { await writeFile(outlinePath, bytes); record.error = '质检智能体改动了 outline.json，已恢复执行者的版本'; }
    if (record.executionStatus !== 'completed') return { ...record, error: record.error ?? `质检任务没有完成（${record.executionStatus}）` };
    try { record.review = qualityReviewSchema.parse(JSON.parse(await readFile(output, 'utf8'))); }
    catch (error) { record.error = [record.error, `质检结果读不出来：${error instanceof Error ? error.message : String(error)}`].filter(Boolean).join('；'); }
    return record;
  };
  const priorJob = prior?.jobId ?? prior?.rounds[0]?.jobId;
  if (prior && !priorJob) throw new Error('That run recorded no job to go on with');
  const jobId = priorJob ?? String((await options.invoke('execution_submit', { originSessionId: options.originSessionId, targetId: options.targetId,
    title: `产品介绍大纲：${kase.input.repo}`, clientRequestId: `${roleId}:${kase.id}:${stamp}:round-1`,
    input: { cwd: work, agentPreset: options.agentPreset,
      ...(options.route?.provider && options.route?.model ? { provider: options.route.provider, model: options.route.model } : {}),
      prompt: taskPrompt(roleText, kase, work, python) } })).jobId);
  /** Each change goes through the gateway, which records it on the job and rewrites the read-only copy in the work directory. */
  const ticketCall = async (method: string, params: Record<string, unknown> = {}): Promise<Ticket> => {
    const scope = { originSessionId: options.originSessionId, jobId };
    if (method !== 'ticket_get') await options.invoke(method, { ...scope, ...params });
    return await options.invoke('ticket_get', scope) as Ticket;
  };
  let ticket = prior ? await ticketCall('ticket_get') : await ticketCall('ticket_open', { roleId, caseId: kase.id, exportPath: ticketPath,
    ...(checklist.artifacts.length ? { artifacts: checklist.artifacts } : {}), ...(selfChecks.length ? { selfChecks } : {}) });
  const steps = ticketSteps(jobId, options.cli);
  const rounds: OutlineRound[] = prior ? [...prior.rounds] : [];
  // Load bound v2 calibration effectiveModes so newly added zero-negative-coverage checks downgraded to `observe`
  // take real effect during production `rsi run` execution — strictly as a downgrade (never overriding `trial: observe` into `block`).
  const currentChecksDigest = await computeChecksDigest(roleDirectory).catch(() => undefined);
  const currentRoleDigest = await computeRoleDigest(roleDirectory).catch(() => undefined);
  const savedCalibration = await loadCalibration(options.workspace, roleId);
  const calibratedDowngrades =
    savedCalibration?.schemaVersion === 2
    && !savedCalibration.only?.length
    && currentChecksDigest && savedCalibration.checksDigest === currentChecksDigest
    && currentRoleDigest && savedCalibration.roleDigest === currentRoleDigest
      ? Object.fromEntries(
          Object.entries(savedCalibration.effectiveModes).filter(([, eff]) => eff === 'observe'),
        )
      : undefined;

  // Where a resumed run picks up: the round its host never finished waiting on, or the review QA did not finish.
  const enforcementOf = (itemId: string) => {
    const item = checklist.items.find(entry => entry.id === itemId);
    const base = item ? effectiveEnforcement(item, mode, policy.enforceObserveAsBlock) : 'block';
    if (base === 'block' && calibratedDowngrades?.[itemId] === 'observe') {
      return 'observe';
    }
    return base;
  };
  const isBlockingFailure = (result: CheckResult) => !result.pass && enforcementOf(result.itemId) === 'block';
  let startRound = 1, resumingReview = false;
  if (prior) {
    const last = rounds.at(-1);
    if (!last || ticket.round > last.round) startRound = ticket.round;
    else if (last.executionStatus !== 'completed') { rounds.pop(); startRound = last.round; }
    else if (options.qa && !last.results.some(isBlockingFailure) && !last.review?.review) { rounds.pop(); startRound = last.round; resumingReview = true; }
    else throw new Error(`That run stopped between steps of round ${last.round}; start a new one`);
  }
  const reviews = rounds.flatMap(round => round.review?.review && round.review.review.verdict !== 'pass' ? [round.review.review] : []);
  let bounces = rounds.filter(round => round.ticketErrors || (round.executionStatus === 'completed' && round.results.some(isBlockingFailure))).length;
  let revisions = reviews.length, stopReason: StopReason = 'passed';
  // The stopped ticket refused whatever this round's executor tried to mark, so a missing submission is not its miss.
  const excusedRound = prior && !resumingReview ? startRound : undefined;
  const sendBack = async (round: number, feedback: (ticket: Ticket) => string, note: string) => {
    ticket = await ticketCall('ticket_revise', { note });
    await options.invoke('execution_continue', { originSessionId: options.originSessionId, jobId,
      clientRequestId: `${roleId}:${kase.id}:${stamp}:round-${round + 1}`, input: { prompt: feedback(ticket) } });
    log(`已打回执行者（第 ${round + 1} 轮）`);
  };
  // Whatever stops the run, the ticket is closed and the run is recorded; a host error is rethrown afterwards.
  let hostError: unknown;
  try {
  if (prior) {
    if (ticket.status === 'stopped') ticket = await ticketCall('ticket_reopen', { note: 'rsi run 接着跑' });
    for (const id of [jobId, qaJobId]) if (id) await options.invoke('execution_rewatch', { originSessionId: options.originSessionId, jobId: id });
    const view = resumingReview ? undefined : await options.invoke('execution_get', { originSessionId: options.originSessionId, jobId });
    if (view?.executionStatus === 'failed') {
      await options.invoke('execution_continue', { originSessionId: options.originSessionId, jobId,
        clientRequestId: `${roleId}:${kase.id}:${stamp}:round-${startRound}-resume-${now().toISOString()}`,
        input: { prompt: `上一轮执行中断了，工作目录里的文件都还在，接着把这一轮做完。${ticket.status === 'in_revision' ? `\n\n${steps(ticket)}` : ''}` } });
      log(`任务 ${jobId} 上一轮失败了，已让执行者接着做（第 ${startRound} 轮）`);
    }
  }
  for (let round = startRound; ; round++) {
    const reviewOnly = resumingReview && round === startRound;
    const executionStatus = reviewOnly ? 'completed' : await wait(jobId, true);
    if (!reviewOnly && round > 1 && executionStatus === 'completed') {
      ticket = await ticketCall('ticket_get');
      if (ticket.status !== 'ready_for_review') {
        const problems = [`还没有提交任务单（待处理 ${pendingItems(ticket).map(item => item.id).join('、') || '0 条'}）`];
        rounds.push({ round, jobId, executionStatus, passed: false, results: [], ticketErrors: problems });
        log(`第 ${round} 轮：任务单没有按规定处理（${problems.join('；')}）`);
        if (round !== excusedRound) {
          if (bounces >= maxBounces) { stopReason = 'max_bounces'; break; }
          bounces++;
        }
        await sendBack(round, current => ticketBouncePrompt(steps, current, problems), '执行者没有提交任务单');
        continue;
      }
    }
    if (!reviewOnly && round === 1 && executionStatus === 'completed') {
      ticket = await ticketCall('ticket_get');
      const gate = firstRoundSubmitGate({ requireTicketSubmit, round, ticket });
      if (gate.bounce) {
        rounds.push({ round, jobId, executionStatus, passed: false, results: [], ticketErrors: gate.problems });
        log(`第 ${round} 轮：任务单没有按规定处理（${gate.problems.join('；')}）`);
        if (round !== excusedRound) {
          if (bounces >= maxBounces) { stopReason = 'max_bounces'; break; }
          bounces++;
        }
        await sendBack(round, current => ticketBouncePrompt(steps, current, gate.problems), '执行者没有完成交付前自检');
        continue;
      }
    }
    const checked = executionStatus === 'completed' ? await check(work, python, jobId) : { results: [] };
    const results = checked.results;
    const blockingFailures = results.filter(isBlockingFailure);
    const observeItemIds = results.filter(result => enforcementOf(result.itemId) === 'observe').map(result => result.itemId);
    const programPassed = executionStatus === 'completed' && blockingFailures.length === 0;
    const ticketChecksPayload = { results, ...(observeItemIds.length ? { observeItemIds } : {}) };
    if (executionStatus === 'completed') {
      // produce already finished above. The check layer is the micro-DAG: schema, then rules ∥ digest, then L1.
      const dag = await runRoundDag({
        workflow, round, workDirectory: work, mode, checklist,
        ...(calibratedDowngrades && Object.keys(calibratedDowngrades).length ? { effectiveModes: calibratedDowngrades } : {}),
        nodes: workflow.nodes.filter(node => node.type === 'program_check' || node.type === 'artifact_digest_check' || node.type === 'ticket_apply_checks'),
        precompleted: [{ round, nodeId: produce?.id ?? 'produce', inputDigest: 'produce', status: 'completed',
          startedAt: now().toISOString(), finishedAt: now().toISOString(), output: { executionStatus: 'completed' } }],
        handlersByType: {
          program_check: async ctx => ({ results: results.filter(result => ctx.checkIds.includes(result.itemId) || (ctx.node.id === 'check_schema' && result.itemId === 'P0')) }),
          artifact_digest_check: async () => ({ results: results.filter(result => result.itemId === 'D1') }),
          ticket_apply_checks: async () => {
            if (!reviewOnly || ticket.status !== 'in_review') ticket = await ticketCall('ticket_checks', ticketChecksPayload);
            return { status: 'completed' as const, output: { programPassed } };
          },
        },
      });
      const applied = dag.records.find(record => record.nodeId === 'l1_crosscheck');
      const ticketAwaitingChecks = ticket.status === 'drafting' || ticket.status === 'ready_for_review';
      if (!applied || applied.status !== 'completed' || (applied.cached && ticketAwaitingChecks)) {
        if (!reviewOnly || ticket.status !== 'in_review') ticket = await ticketCall('ticket_checks', ticketChecksPayload);
      }
    }
    const record: OutlineRound = { round, jobId, executionStatus, passed: programPassed, results, ...(checked.outlineSha256 ? { outlineSha256: checked.outlineSha256 } : {}) };
    rounds.push(record);
    log(`第 ${round} 轮：${programPassed ? '程序检查通过' : executionStatus === 'completed' ? `未通过 ${blockingFailures.map(r => r.itemId).join('、')}` : `执行未完成（${executionStatus}）`}`);
    if (executionStatus !== 'completed') { stopReason = 'not_completed'; break; }
    let feedback: (ticket: Ticket) => string, note: string;
    if (!programPassed) {
      if (bounces >= maxBounces) { stopReason = 'max_bounces'; break; }
      bounces++; feedback = current => bouncePrompt(steps, current, round); note = '程序检查没有通过';
    } else if (options.qa) {
      record.review = await review(round, reviewOnly);
      const verdict = record.review.review?.verdict;
      record.passed = verdict === 'pass';
      log(`第 ${round} 轮质检：${verdict ? `${verdict === 'pass' ? '通过' : '需要修改'}，${JSON.stringify(record.review.review!.scores)}` : record.review.error}`);
      if (!verdict) { stopReason = 'review_failed'; break; }
      const accepted = record.review.review!;
      ticket = await ticketCall('ticket_review', { review: accepted, ...(record.review.jobId ? { qaJobId: record.review.jobId } : {}) });
      if (verdict === 'pass') break;
      reviews.push(accepted);
      if (stalled(reviews)) { stopReason = 'stalled'; log('质检意见连续两轮没有改到位，或分数连续两轮没有提高，停止修改'); break; }
      if (revisions >= (options.qa.maxRevisions ?? policy.maxQaRevisions)) { stopReason = 'max_revisions'; break; }
      revisions++; feedback = current => revisePrompt(steps, current, accepted, round); note = '质检要求修改';
    } else break;
    await sendBack(round, feedback, note);
  } } catch (error) {
    hostError = error; stopReason = 'host_error';
    log(`宿主出错，停止运行：${error instanceof Error ? error.message : String(error)}`);
    for (const id of [jobId, qaJobId]) if (id) await unwatch(id, `rsi run 出错：${error instanceof Error ? error.message : String(error)}`);
  }
  const last = rounds.at(-1), passed = !hostError && Boolean(last?.passed);
  // Revising further cannot help when QA says a locked item is in the way; only a person can change it.
  if ((stopReason === 'stalled' || stopReason === 'max_revisions') && ticket.proposals.some(p => p.kind === 'locked')) stopReason = 'needs_human';
  try { ticket = await ticketCall('ticket_close', { status: passed ? 'closed' : 'stopped', stopReason }); }
  catch (error) { if (!hostError) throw error; } // The gateway may be what failed; the ledger line below still records the run.
  const finishedDate = now(), finishedAt = finishedDate.toISOString();
  const durationMs = priorDurationMs + Math.max(0, finishedDate.getTime() - segmentStartedMs);
  const hasUsage = observedUsage.promptTokens !== undefined || observedUsage.completionTokens !== undefined || observedUsage.costUsd !== undefined;
  const usageAttempts = seenUsageAttempts.size ? [...seenUsageAttempts] : undefined;
  const report: OutlineRunReport = { roleId, caseId: kase.id, phase, role, repo: kase.input.repo, commit: kase.input.commit, workDirectory: work, jobId,
    outlinePath, ticketPath, featuresConfirmed: Boolean(features.confirmation), rounds,
    passed, stopReason, startedAt, finishedAt, durationMs,
    ...(observedRoute ? { route: observedRoute } : {}),
    ...(hasUsage ? { usage: observedUsage } : {}),
    ...(usageAttempts ? { usageAttempts } : {}),
    ...(hostError ? { error: hostError instanceof Error ? hostError.message : String(hostError) } : {}) };
  await writeFile(path.join(work, 'run.json'), JSON.stringify(report, null, 2) + '\n');
  const first = rounds[0];
  // A missing digest only means this line cannot be compared later; the run itself is still recorded.
  let checksDigest: string | undefined;
  try { checksDigest = await (await import('./calibrate.js')).computeChecksDigest(roleDirectory); }
  catch { checksDigest = undefined; }
  const env: RunEnvironment = {
    ...(HARNESS_VERSION ? { harnessVersion: HARNESS_VERSION } : {}),
    nodeVersion: process.version,
    timeoutMs,
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
  };
  const reworkRounds = Math.max(0, rounds.length - 1);
  const entry: LedgerEntry = { startedAt, finishedAt, phase, caseId: kase.id, caseKind: kase.kind, role, passed, stopReason,
    firstDraftPassed: first?.executionStatus === 'completed' && !first.results.some(isBlockingFailure), bounces, revisions,
    scores: rounds.flatMap(r => r.review?.review ? [r.review.review.scores] : []),
    mustIssues: unsettledMust(ticket).length, proposals: ticket.proposals.map(({ kind, text }) => ({ kind, text })), workDirectory: work, ticketPath,
    jobId, originSessionId: options.originSessionId, ...(checksDigest ? { checksDigest } : {}),
    ...(observedRoute ? { route: observedRoute } : {}),
    ...(hasUsage ? { usage: observedUsage } : {}),
    durationMs, env, reworkRounds };
  await appendFile(ledgerPath(options.workspace, roleId), JSON.stringify(entry) + '\n');
  log(`停止原因：${stopReason}`);
  if (hostError) throw hostError;
  return report;
}
