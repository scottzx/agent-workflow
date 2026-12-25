/**
 * Gateway-internal step driver: the impure orchestration that advances one multi-step job through the
 * three-gate funnel (`script` → `checklist` → `rubric` → `humanGate`), driving three lazily-created
 * companion sessions (`executor` / `checker` / `evaluator`).
 *
 * Design contract (docs/design/step-by-step-gated-orchestration-20261201.md §2–§6):
 *
 *  - **The ledger is the single source of truth.** No step/session state is kept a second time in memory;
 *    every decision is persisted via {@link JobLedger} (`transitionJobStep` / `updateCompanionSession` /
 *    `recordStepRework`). A gateway restart resumes from `LedgerJob.steps[]` alone.
 *  - **The pure state machine lives elsewhere.** `step-orchestration.ts` owns the seven-state rules; this
 *    module only decides *which* action to feed it after an adapter performs real work (a model turn, a
 *    deterministic script gate).
 *  - **Everything that touches the outside world goes through {@link StepDriverAdapter}.** That keeps the
 *    driver unit-testable with a fake adapter while the gateway supplies a real A2A/filesystem adapter.
 *  - **Fail closed, never silently re-open.** A lost `executor`/`checker` session (or a lost `evaluator` in
 *    `block` mode) blocks the step; only an `observe`-mode evaluator loss degrades to a warning.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  type CompanionSessionRef,
  type CompanionSessionRole,
  type CompanionSessionUsage,
  type FrozenStepArtifact,
  type StepDefinition,
  type StepDecider,
  type StepGatesConfig,
  type StepRecord,
  initializeSteps as initializeStepsImpl,
} from './step-orchestration.js';
import type { JobLedger, LedgerJob, LedgerAttempt, LedgerEvent, LedgerJobView } from './ledger.js';
import type { Ticket } from './ticket.js';
import { TicketError, pendingItems, pendingSelfChecks, unsettledMust } from './ticket.js';
import { stepWorkflowSchema, type StepWorkflow } from '../rsi/engine.js';
import { formatScriptGateBounceFeedback } from '../rsi/cr-two-turn.js';
import { atomicTaskIdOfScriptCheck } from './async-todo.js';
import type { AtomicTaskFreeze, AtomicTaskReceipt } from './atomic-task.js';
import {
  classifyTurnCompletionAttribution,
  decideCompletionAction,
  resolveCompletionPolicy,
  type CompletionPolicyPatch,
} from './completion-policy.js';
import type { StepSubmitMode } from './step-orchestration.js';

// -------------------------------------------------------------------------------------------------
// Adapter contract
// -------------------------------------------------------------------------------------------------

export interface StepRoleTurnInput {
  jobId: string;
  originSessionId: string;
  role: CompanionSessionRole;
  stepId: string;
  prompt: string;
  sessionId?: string;
  cwd?: string;
  targetId: string;
  routingProfile?: string;
  blind?: boolean;
  resetSession?: boolean;
}

export interface StepRoleTurnResult {
  status: 'completed' | 'pending' | 'session_lost' | 'failed';
  sessionId?: string;
  backendRunRef?: CompanionSessionRef['backendRunRef'];
  targetSnapshot?: CompanionSessionRef['targetSnapshot'];
  summary?: string;
  outputText?: string;
  error?: string;
  usage?: CompanionSessionUsage;
  candidateRevision?: string;
  candidateDigest?: string;
  artifacts?: FrozenStepArtifact[];
  backgroundTasksPending?: boolean;
  emptyTurn?: boolean;
  truncated?: boolean;
}

export interface ScriptCheckRunnerResult {
  passed: boolean;
  failedCheck?: string;
  stdout?: string;
  stderr?: string;
  summary?: string;
}

export interface StepScriptGateInput {
  jobId: string;
  stepId: string;
  checks: string[];
  cwd?: string;
  requiredArtifacts?: string[];
  workDir?: string;
  /** Role package containing checklist.json; resolved inside cwd by the default runner. */
  roleDir?: string;
  /** Optional external deterministic check runner injected by the adapter. */
  runner?: (checks: string[], input: StepScriptGateInput) => Promise<ScriptCheckRunnerResult> | ScriptCheckRunnerResult;
}

export interface StepScriptGateResult {
  passed: boolean;
  artifacts: FrozenStepArtifact[];
  failedCheck?: string;
  /** System-level failure (e.g. no runner configured for declared checks); distinct from a product bounce. */
  error?: string;
  feedback?: string;
}

/**
 * One trusted atomic-task gate measurement. The gateway implements this by calling
 * `runAtomicTaskScriptGate()` against the FROZEN package — never `atomicTaskOutcomeOf()` and never a
 * worker-reported receipt channel.
 */
export interface StepAtomicTaskGateInput {
  jobId: string;
  stepId: string;
  atomicTaskId: string;
  frozenSpec: AtomicTaskFreeze;
  cwd?: string;
  requiredArtifacts?: string[];
}

/** The injectable boundary. The gateway implements this over A2A dispatch + the filesystem. */
export interface StepDriverAdapter {
  runRoleTurn(input: StepRoleTurnInput): Promise<StepRoleTurnResult>;
  runScriptGate(input: StepScriptGateInput): Promise<StepScriptGateResult>;
  /**
   * Run the FROZEN atomic-task script gate (gateway-owned measurement). Absent on a driver that never
   * dispatches atomic tasks; the step funnel then fails closed instead of trusting anything else.
   */
  runAtomicTaskGate?(input: StepAtomicTaskGateInput): Promise<AtomicTaskReceipt>;
  /** True when any non-terminal child job names `jobId` as its parent. */
  hasActiveChildJobs?(originSessionId: string, jobId: string): boolean;
  /** Optional Tier-1 defaults read from the role package's `profile.json`. */
  resolveRoleCompletionDefaults?(roleId: string, cwd?: string): { defaultSubmitMode?: StepSubmitMode; completionPolicy?: CompletionPolicyPatch } | undefined;
  /** Flush durable decisions (approve / recover / rollback) to disk before control returns. */
  flush?(): void | Promise<void>;
}

const BUILTIN_CHECKS = new Set(['required_artifacts']);
const HASH_CHUNK_BYTES = 64 * 1024;

/**
 * The single safe-URL normaliser shared by every artifact surface (the frozen-artifact schema, the gateway's
 * `stepTurnArtifacts` and this driver's `frozenArtifactsFromReceipts`). It only ever returns a canonical
 * `http:`/`https:` `href`:
 *
 *  - rejects a non-string or one longer than 2048 chars (no oversized payloads),
 *  - rejects any ASCII control character (NUL..US and DEL) — those can smuggle header/CRLF tricks,
 *  - rejects embedded credentials (userinfo `username`/`password`),
 *  - rejects every non-`http(s)` scheme (`javascript:`, `data:`, `file:`, ...),
 *  - returns `parsed.href` so the stored value is the normalised form, never the raw input.
 */
export function normalizeSafeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  if (/[\u0000-\u001F\u007F]/.test(value)) return undefined;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return undefined; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.username || parsed.password) return undefined;
  // Re-check the NORMALISED href: percent-encoding (e.g. spaces → %20) can expand a <=2048 input past the cap.
  if (parsed.href.length > 2048) return undefined;
  return parsed.href;
}

/**
 * The default deterministic script gate: verifies required artifacts exist, are regular, non-empty and
 * do not escape `cwd` (rejects `..` traversal and symlinked aliases via `O_NOFOLLOW`), then streams them
 * (64 KiB chunks, constant O(1) memory) through sha256.
 *
 * Fail-closed on undeclared execution: if the step declares named checks beyond the built-in artifact
 * validation and no `runner` is injected to execute them, this REFUSES to pass — silently passing checks
 * that never ran would defeat the gate. Only an empty `checks` (or the built-in `required_artifacts`) may
 * be satisfied by the artifact validation alone.
 */
export async function runDefaultScriptGate(input: StepScriptGateInput): Promise<StepScriptGateResult> {
  const baseDir = input.workDir ?? input.cwd;
  const artifacts: FrozenStepArtifact[] = [];
  const fail = (checkId: string, detail: string): StepScriptGateResult => ({
    passed: false, artifacts,
    failedCheck: checkId,
    feedback: formatScriptGateBounceFeedback({ checkId, exitCode: 1, stderr: detail }),
  });
  const declaredChecks = (input.checks ?? []).filter(check => !BUILTIN_CHECKS.has(check));
  if (declaredChecks.length && !input.runner) {
    const message = `未配置脚本关口执行器，无法运行声明的检查项: ${declaredChecks.join('、')}`;
    return { passed: false, artifacts, failedCheck: 'script_runner_missing', error: message, feedback: message };
  }
  if (input.runner) {
    const result = await input.runner(input.checks, input);
    if (!result.passed) {
      return { passed: false, artifacts, ...(result.failedCheck ? { failedCheck: result.failedCheck } : {}),
        feedback: formatScriptGateBounceFeedback({ checkId: result.failedCheck ?? 'script', exitCode: 1,
          ...(result.stdout ? { stdout: result.stdout } : {}), ...(result.stderr ? { stderr: result.stderr } : {}),
          ...(result.summary ? { summary: result.summary } : {}) }) };
    }
  }
  for (const relative of input.requiredArtifacts ?? []) {
    if (path.isAbsolute(relative)) return fail('required_artifacts', `artifact must be a relative path: ${relative}`);
    if (!baseDir) return fail('required_artifacts', `no working directory to resolve ${relative}`);
    const target = path.resolve(baseDir, relative);
    const rel = path.relative(baseDir, target);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return fail('required_artifacts', `artifact escapes the working directory: ${relative}`);
    }
    try {
      const linkStat = lstatSync(target);
      if (linkStat.isSymbolicLink()) return fail('required_artifacts', `artifact must not be a symlink: ${relative}`);
      const real = realpathSync(target);
      const realBase = realpathSync(baseDir);
      const realRel = path.relative(realBase, real);
      if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
        return fail('required_artifacts', `artifact realpath escapes the working directory: ${relative}`);
      }
      const stat = statSync(real);
      if (!stat.isFile()) return fail('required_artifacts', `artifact is not a regular file: ${relative}`);
      if (stat.size === 0) return fail('required_artifacts', `artifact is empty: ${relative}`);
      const fd = openSync(real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        const hasher = createHash('sha256');
        const chunk = Buffer.alloc(HASH_CHUNK_BYTES);
        let position = 0;
        for (;;) {
          const bytesRead = readSync(fd, chunk, 0, chunk.length, position);
          if (bytesRead <= 0) break;
          hasher.update(chunk.subarray(0, bytesRead));
          position += bytesRead;
        }
        if (position !== stat.size) return fail('required_artifacts', `artifact changed while reading: ${relative}`);
        artifacts.push({ path: relative, size: position, digest: hasher.digest('hex') });
      } finally { closeSync(fd); }
    } catch (error) {
      return fail('required_artifacts', `artifact missing or unreadable: ${relative} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return { passed: true, artifacts };
}

// -------------------------------------------------------------------------------------------------
// Progressive-disclosure prompt builders (pure)
// -------------------------------------------------------------------------------------------------

const renderArtifacts = (artifacts: readonly FrozenStepArtifact[]): string =>
  artifacts.length
    ? artifacts
        .map(a => {
          const size = typeof a.size === 'number' ? `，size=${a.size}B` : '';
          const url = a.url ? `，url=${a.url}` : '';
          return `- ${a.path}（digest=${a.digest}${size}${url}）`;
        })
        .join('\n')
    : '（无）';

export interface StepDispatchPromptInput {
  step: StepRecord;
  title: string;
  /** The current step's own instruction body (already loaded from a safe `promptTemplate` or the base prompt). */
  targetPrompt: string;
  requiredArtifacts?: string[];
  injectedArtifacts?: FrozenStepArtifact[];
  /** 1-based position of this step inside a vertical Async Todo queue (progressive disclosure). */
  stepIndex?: number;
  stepTotal?: number;
  /** The queue item this step belongs to; shown so the executor can name exactly what it is doing. */
  asyncTodoId?: string;
  /** The native gate contract of THIS step, so nobody has to guess how it will be judged. */
  gates?: StepGatesConfig;
}

/** Render the native gate contract of one step in one line (never the later steps' gates). */
function renderGates(gates: StepGatesConfig | undefined): string {
  if (!gates) return '（未配置）';
  const parts: string[] = [];
  if (gates.script) parts.push(`script: ${gates.script.checks?.join('、') || '已配置'}`);
  if (gates.checklist) parts.push(`checklist: ${gates.checklist.checklistRefs?.join('、') || '已配置'}`);
  if (gates.rubric) parts.push(`rubric: ${gates.rubric.enforcement ?? 'observe'}${gates.rubric.threshold !== undefined ? `（阈值 ${gates.rubric.threshold}）` : ''}`);
  parts.push(`humanGate: ${gates.humanGate === true}`);
  return parts.join('；');
}

/**
 * First entry into a step: disclose ONLY this step's title, objective, required artifacts and the frozen
 * outputs of its `injectArtifactsFrom` predecessors. Nothing about a locked later step may appear here —
 * the caller simply never passes it, so physical isolation is structural, not a filter.
 *
 * Async Todo v1 adds the queue position (`k/N`) and the `todoId`, plus this step's own gates. It still
 * NEVER accepts a list of later steps: there is no parameter that could carry one.
 */
export function buildStepDispatchPrompt(input: StepDispatchPromptInput): string {
  const queue = input.stepIndex !== undefined && input.stepTotal !== undefined
    ? `你现在正在执行队列中的第 ${input.stepIndex}/${input.stepTotal} 项（stepId=${input.step.stepId}${input.asyncTodoId ? `，todoId=${input.asyncTodoId}` : ''}）。`
    : `你现在正在执行当前步骤：${input.title}（stepId=${input.step.stepId}）。`;
  const lines = [
    queue,
    '',
    '【本步目标】',
    input.targetPrompt.trim() || `完成「${input.title}」。`,
    '',
    '【本步要求的产物】',
    input.requiredArtifacts?.length ? input.requiredArtifacts.map(a => `- ${a}`).join('\n') : '（无硬性产物要求）',
    '',
    '【本步门禁】',
    renderGates(input.gates ?? input.step.gates),
    '',
    '【交卷方式】',
    (input.step.submitMode ?? 'turn_end') === 'ticket_submit'
      ? 'ticket_submit：先 ticket_show 看清待处理自检与 open/reopened 意见；必填自检逐项 ticket_self_check（pass/na + 依据）；'
        + '对意见用 ticket_mark（done/disputed + 说明）清理 pendingItems / unsettledMust；全部完成后 ticket_submit。'
        + '可选：clientRequestId（幂等键，绑定当前 ticket.round）、guidanceMessageId（用户指导弱关联，不做强校验）、forceResubmit（同 digest 仍新建 revision）；'
        + 'questions 等自由陈述仅在 RPC 层可选携带，不校验 id 集合。'
      : (input.step.submitMode ?? 'turn_end') === 'explicit_submit'
        ? 'explicit_submit：结束本轮前必须调用 `task_submit`（无需任务单）。'
          + '已完成传 summary（简短交付摘要，将作为通知最高优先级摘要）与 status="completed"；'
          + '等待后台任务/子任务传 status="waiting"；受阻需介入传 status="blocked"。'
        : 'turn_end：完成本步后结束本轮，由网关启动门禁。',
    '',
    '【可用的前序冻结产物】',
    renderArtifacts(input.injectedArtifacts ?? []),
    '',
    '只完成当前这一步，然后结束本轮；后续步骤在你通过本步门禁后才会被披露。不要假设或编造任何后续步骤。',
  ];
  return lines.join('\n');
}

/**
 * The progressive-disclosure body of ONE step, in the documented priority order (§5.3):
 *
 *   `step.goal` (Todo compiler, includes this step's acceptance criteria)
 *     > `step.promptTemplate` (an existing trusted workflow)
 *     > `stepRuntime.basePrompt` (the legacy compatibility path)
 *
 * A template that cannot be resolved still fails closed (it is a trusted declaration, not a fallback).
 */
export function stepTargetPrompt(
  step: { goal?: string },
  promptTemplate: string | undefined,
  runtime: { roleDir?: string; cwd?: string; basePrompt?: string } = {},
): string {
  if (typeof step.goal === 'string' && step.goal.trim()) return step.goal;
  const loaded = loadStepPromptText(promptTemplate, runtime);
  return loaded || runtime.basePrompt || '';
}

export interface StepReworkPromptInput {
  step: StepRecord;
  title: string;
  feedback: string;
  requiredArtifacts?: string[];
  injectedArtifacts?: FrozenStepArtifact[];
}

/** Local rework of the current step only: the sanitized bounce feedback (script log / checklist / human note). */
export function buildReworkPrompt(input: StepReworkPromptInput): string {
  const lines = [
    `请在同一会话中针对当前步骤「${input.title}」（stepId=${input.step.stepId}）做局部返工。`,
    '只修改本步产物，不要提前进入后续步骤。',
    '',
    '【本次退修意见（已脱敏）】',
    input.feedback.trim() || '（无具体意见，请自查本步要求）',
    '',
    '【本步要求的产物】',
    input.requiredArtifacts?.length ? input.requiredArtifacts.map(a => `- ${a}`).join('\n') : '（无硬性产物要求）',
    '',
    '【可用的前序冻结产物】',
    renderArtifacts(input.injectedArtifacts ?? []),
  ];
  return lines.join('\n');
}

export interface StepCheckerPromptInput {
  step: StepRecord;
  title: string;
  checklistRefs: string[];
  artifacts: FrozenStepArtifact[];
  summary?: string;
  blind: boolean;
  incremental: boolean;
}

/**
 * Checklist cross-review (blind by default). Feeds only this step's artifacts / summary and its
 * checklist refs — never the executor's self-justification. On a re-review of the same session it asks
 * only to re-check the incremental change.
 */
export function buildCheckerPrompt(input: StepCheckerPromptInput): string {
  const lines = [
    `你是独立复核者，请对当前步骤「${input.title}」（stepId=${input.step.stepId}）做 Checklist 交叉复审。`,
    input.blind ? '这是盲审：你只看到本步产物与硬性 Checklist，绝不提供执行者的自辩/执行摘要，请独立判断。' : '这是非盲审：可参考下面的执行者执行摘要。',
    input.incremental ? '这是同一会话的复核：只需核对本轮增量改动是否解决了上次的问题，不要重跑全量检查。' : '',
    '',
    '【本步 Checklist 依据】',
    input.checklistRefs.length ? input.checklistRefs.map(ref => `- ${ref}`).join('\n') : '（无显式 checklistRefs，按本步硬性要求判断）',
    '',
    '【本步候选冻结产物】',
    renderArtifacts(input.artifacts),
    ...(input.blind ? [] : ['', '【本步执行摘要】', input.summary?.trim() || '（无摘要）']),
    '',
    '请只输出一行结论：`## VERDICT: PASS` 或 `## VERDICT: REVISE`，REVISE 时在下一行列出必须修改项。',
  ];
  return lines.filter((line, index) => !(line === '' && lines[index - 1] === '')).join('\n');
}

export interface StepEvaluatorPromptInput {
  step: StepRecord;
  title: string;
  rubricPath?: string;
  dimensions: string[];
  artifacts: FrozenStepArtifact[];
  threshold?: number;
}

/** Unified-ruler rubric evaluation: injects the rubric path / dimensions + this step's artifacts and asks
 *  for a structured score. The parser accepts a JSON block or a Markdown score line and fails closed. */
export function buildEvaluatorPrompt(input: StepEvaluatorPromptInput): string {
  const lines = [
    `你是独立评分者，请用统一 Rubric 对当前步骤「${input.title}」（stepId=${input.step.stepId}）打分。`,
    `评分标准：${input.rubricPath ?? '（默认 rubric）'}`,
    `评分维度：${input.dimensions.length ? input.dimensions.join('、') : '（默认维度）'}`,
    input.threshold !== undefined ? `通过阈值：${input.threshold}` : '',
    '',
    '【本步产物】',
    renderArtifacts(input.artifacts),
    '',
    '请输出一个 JSON 块：```json',
    '{ "pass": true, "score": 0, "dimensions": { "维度": 分数 }, "evidence": "path:line 或引文" }',
    '```',
  ];
  return lines.join('\n');
}

// -------------------------------------------------------------------------------------------------
// Prompt-template safe loading
// -------------------------------------------------------------------------------------------------

/** Resolve `template` under `baseDir`, rejecting absolute paths, `..` traversal and symlinked escapes. */
export function resolvePromptTemplatePath(baseDir: string, template: string): string {
  if (!template.trim()) throw new Error('promptTemplate must be a non-empty relative path');
  if (path.isAbsolute(template)) throw new Error(`promptTemplate must be relative, not absolute: ${template}`);
  const target = path.resolve(baseDir, template);
  const rel = path.relative(baseDir, target);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`promptTemplate escapes its base directory: ${template}`);
  }
  const realBase = realpathSync(baseDir);
  const realTarget = realpathSync(target);
  const realRel = path.relative(realBase, realTarget);
  if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
    throw new Error(`promptTemplate realpath escapes its base directory: ${template}`);
  }
  if (!statSync(realTarget).isFile()) throw new Error(`promptTemplate is not a regular file: ${template}`);
  return realTarget;
}

/** Load one step's prompt body from a safe `promptTemplate`, falling back to a base prompt. */
export function loadStepPromptText(template: string | undefined, options: { roleDir?: string; cwd?: string; basePrompt?: string }): string {
  if (!template) return options.basePrompt ?? '';
  const bases = [options.roleDir, options.cwd].filter((value): value is string => typeof value === 'string' && value.length > 0);
  let lastError: unknown;
  for (const base of bases) {
    try { return readFileSync(resolvePromptTemplatePath(base, template), 'utf8'); }
    catch (error) { lastError = error; }
  }
  throw lastError instanceof Error ? lastError : new Error(`Cannot resolve promptTemplate ${template}`);
}

// -------------------------------------------------------------------------------------------------
// Verdict / score parsers (fail-closed)
// -------------------------------------------------------------------------------------------------

/** The result of parsing a checker verdict. `ok:false` means the output was ambiguous and the caller must
 *  fail closed (`gate_error` → `blocked`) rather than silently treating it as PASS. */
export interface CheckerVerdictResult {
  ok: boolean;
  verdict?: 'pass' | 'revise';
  reason?: string;
}

/** Negation phrases that ALWAYS mean REVISE — never a bare `通过` substring. */
const NEGATIVE_CONCLUSION = /未通过|不通过|无法通过|没有通过|未达标|不合格|通过率不足|不能通过|不予通过|未予通过/g;
const REVISE_WORDS = /REVISE|CHANGES_REQUESTED|NEEDS_REVISION|退修|需要修改/gi;
const PASS_TOKEN = /\bPASS\b/; // uppercase token only; bare Chinese `通过` is NOT trusted outside an explicit conclusion

/** Signals present in one conclusion blob: at most one verdict, or both (dual) → ambiguity. */
function conclusionSignals(text: string): Set<'pass' | 'revise'> {
  const signals = new Set<'pass' | 'revise'>();
  let rest = text;
  if (NEGATIVE_CONCLUSION.test(rest)) { signals.add('revise'); rest = rest.replace(NEGATIVE_CONCLUSION, ' '); }
  NEGATIVE_CONCLUSION.lastIndex = 0;
  if (REVISE_WORDS.test(rest)) { signals.add('revise'); rest = rest.replace(REVISE_WORDS, ' '); }
  REVISE_WORDS.lastIndex = 0;
  if (PASS_TOKEN.test(rest) || /通过/.test(rest) || /(^|[^不未])合格/.test(rest)) signals.add('pass');
  return signals;
}

function classifyVerdictValue(value: unknown): 'pass' | 'revise' | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (normalized === 'PASS' || normalized === 'PASSED') return 'pass';
  if (normalized === 'REVISE' || normalized === 'CHANGES_REQUESTED' || normalized === 'NEEDS_REVISION') return 'revise';
  return undefined;
}

/** Collect explicit conclusion blobs: `## VERDICT` / `## 结论` sections, or `VERDICT:` / `结论：` lines. */
function extractConclusions(body: string): string[] {
  const lines = body.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const heading = /^\s*#{1,6}\s*(VERDICT|结论)\b\s*[:：]?\s*(.*)$/i.exec(line);
    if (heading) {
      const inline = heading[2]!.trim();
      if (inline) { out.push(inline); continue; }
      const content: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^\s*#{1,6}\s/.test(lines[j]!)) break;
        content.push(lines[j]!);
      }
      const text = content.join('\n').trim();
      if (text) out.push(text);
      continue;
    }
    const inlineLine = /^\s*(?:[-*+>\s]*)?(VERDICT|结论)\s*[:：]\s*(.*)$/i.exec(line);
    if (inlineLine && inlineLine[2]!.trim()) out.push(inlineLine[2]!.trim());
  }
  return out;
}

/**
 * Parse a checker verdict fail-closed (design doc: a malformed / ambiguous checklist conclusion must trip
 * `gate_error`, never silently pass).
 *
 *   1. A structured JSON `verdict` field (incl. a fenced ```json block) is authoritative — only the canonical
 *      `PASS` / `REVISE` / `CHANGES_REQUESTED` values are accepted; anything else fails closed.
 *   2. Otherwise an explicit conclusion line/section (`## VERDICT`, `VERDICT:`, `结论：`) must be present and
 *      unambiguous. Negations (`未通过` / `无法通过` / `没有通过` / `通过率不足` …) always mean REVISE; a dual
 *      (pass + revise) conclusion is ambiguous.
 *   3. Free text with no explicit conclusion: negative phrases are trusted (→ revise); a bare `通过`/`PASS`
 *      string on its own is not. Anything still unclear fails closed.
 */
export function parseCheckerVerdict(text: string): CheckerVerdictResult {
  const body = typeof text === 'string' ? text : '';
  // 1. structured JSON verdict
  const jsonCandidates = [...extractJsonBlocks(body)];
  const inline = /\{[\s\S]*\}/.exec(body);
  if (inline) jsonCandidates.push(inline[0]);
  for (const candidate of jsonCandidates) {
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(candidate) as Record<string, unknown>; } catch { continue; }
    if (parsed && typeof parsed === 'object' && 'verdict' in parsed) {
      const verdict = classifyVerdictValue(parsed.verdict);
      if (verdict) return { ok: true, verdict };
      return { ok: false, reason: `unknown verdict value: ${JSON.stringify(parsed.verdict)}` };
    }
  }
  // 2. explicit conclusion line/section(s) — must be unambiguous across all of them
  const conclusions = extractConclusions(body);
  if (conclusions.length) {
    const aggregate = new Set<'pass' | 'revise'>();
    for (const conclusion of conclusions) {
      const signals = conclusionSignals(conclusion);
      if (signals.size === 0) return { ok: false, reason: 'conclusion is not explicit' };
      if (signals.size > 1) return { ok: false, reason: 'ambiguous (pass + revise) conclusion' };
      for (const signal of signals) aggregate.add(signal);
    }
    if (aggregate.size === 1) return { ok: true, verdict: [...aggregate][0]! };
    return { ok: false, reason: 'dual conclusion' };
  }
  // 3. no explicit conclusion: only negative phrases are trusted; a lone bare positive is not
  const signals = conclusionSignals(body);
  if (signals.size === 1) return { ok: true, verdict: [...signals][0]! };
  return { ok: false, reason: signals.size > 1 ? 'ambiguous (pass + revise) text' : 'no explicit verdict' };
}

export interface EvaluatorScore {
  ok: boolean;
  reason?: string;
  pass?: boolean;
  score?: number;
  dimensions?: Record<string, number>;
  evidence?: string;
}

function extractJsonBlocks(text: string): string[] {
  const blocks: string[] = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of text.matchAll(fence)) blocks.push(match[1]!.trim());
  return blocks;
}

/** Parse a rubric score from a JSON block, a JSON object, or a `score: N` line. Never guesses a pass. */
export function parseEvaluatorScore(text: string): EvaluatorScore {
  const body = typeof text === 'string' ? text : '';
  const candidates = [...extractJsonBlocks(body)];
  const inline = /\{[\s\S]*\}/.exec(body);
  if (inline) candidates.push(inline[0]);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const score = typeof parsed.score === 'number' ? parsed.score : undefined;
      const pass = typeof parsed.pass === 'boolean' ? parsed.pass : undefined;
      const dimensions = parsed.dimensions && typeof parsed.dimensions === 'object' && !Array.isArray(parsed.dimensions)
        ? Object.fromEntries(Object.entries(parsed.dimensions as Record<string, unknown>).filter(([, v]) => typeof v === 'number')) as Record<string, number>
        : undefined;
      if (score !== undefined || pass !== undefined) {
        return { ok: true, ...(score !== undefined ? { score } : {}), ...(pass !== undefined ? { pass } : {}),
          ...(dimensions ? { dimensions } : {}), ...(typeof parsed.evidence === 'string' ? { evidence: parsed.evidence } : {}) };
      }
    } catch { /* try the next candidate */ }
  }
  const scoreLine = /(?:^|\n)\s*(?:score|分数|得分)\s*[:：]\s*([0-9]+(?:\.[0-9]+)?)/i.exec(body);
  if (scoreLine) return { ok: true, score: Number(scoreLine[1]) };
  if (/\bPASS\b/i.test(body) && !/REVISE|FAIL/i.test(body)) return { ok: true, pass: true };
  if (/\bFAIL\b|REVISE/i.test(body)) return { ok: true, pass: false };
  return { ok: false, reason: '无法解析评分结果（既非 JSON 块也非分数字段）' };
}

// -------------------------------------------------------------------------------------------------
// Step-workflow preparation (validation before ledger.prepare — fail closed, zero orphans)
// -------------------------------------------------------------------------------------------------

export interface PrepareStepWorkflowInput {
  stepWorkflow: unknown;
  roleDir?: string;
  cwd?: string;
  basePrompt?: string;
  stepRuntime?: { roleDir?: string; cwd?: string; basePrompt?: string };
}

export interface PreparedStepWorkflow {
  workflow: StepWorkflow;
  definitions: StepDefinition[];
  sessions: NonNullable<LedgerJob['sessions']>;
  runtime: { roleDir?: string; cwd?: string; basePrompt?: string };
  step1Prompt: string;
}

/** Convert a v2 workflow's steps into the pure `StepDefinition` shape consumed by `initializeSteps`. */
export function stepDefinitionsFromWorkflow(workflow: StepWorkflow): StepDefinition[] {
  return workflow.steps.map(step => ({
    stepId: step.id,
    title: step.title,
    ...(step.dependsOn ? { dependsOn: [...step.dependsOn] } : {}),
    ...(step.submitMode ? { submitMode: step.submitMode } : {}),
    // Async Todo v1: the per-step goal / queue item are copied onto the record; nothing else reads them.
    ...(step.goal !== undefined ? { goal: step.goal } : {}),
    ...(step.asyncTodoId !== undefined ? { asyncTodoId: step.asyncTodoId } : {}),
    gates: {
      ...(step.gates?.script ? { script: { ...step.gates.script } } : {}),
      ...(step.gates?.checklist ? { checklist: { ...step.gates.checklist } } : {}),
      ...(step.gates?.rubric ? { rubric: { ...step.gates.rubric } } : {}),
      humanGate: step.gates?.humanGate ?? true,
    },
  }));
}

/** The native gates of one workflow step, with the SAME omitted-value rule the compiler emits explicitly. */
function normalizeWorkflowGates(step: StepWorkflow['steps'][number]): StepGatesConfig {
  return {
    ...(step.gates?.script ? { script: { ...step.gates.script } } : {}),
    ...(step.gates?.checklist ? { checklist: { ...step.gates.checklist } } : {}),
    ...(step.gates?.rubric ? { rubric: { ...step.gates.rubric } } : {}),
    humanGate: step.gates?.humanGate ?? true,
  };
}

/**
 * Parse + validate a step workflow and build the Step-1 progressive-disclosure prompt.
 *
 * This runs BEFORE `ledger.prepare` so a bad workflow (cycle / fan-out / `..` promptTemplate escape /
 * missing template) fails closed without creating any orphan job or attempt.
 */
export function prepareStepWorkflow(input: PrepareStepWorkflowInput): PreparedStepWorkflow {
  const workflow = stepWorkflowSchema.parse(input.stepWorkflow);
  const roleDir = input.roleDir ?? input.stepRuntime?.roleDir;
  const cwd = input.cwd ?? input.stepRuntime?.cwd;
  const basePrompt = input.basePrompt ?? input.stepRuntime?.basePrompt;
  const runtime = { ...(roleDir ? { roleDir } : {}), ...(cwd ? { cwd } : {}), ...(basePrompt ? { basePrompt } : {}) };
  // Every promptTemplate must resolve safely (a structural chain check already ran inside stepWorkflowSchema).
  for (const step of workflow.steps) {
    // An atomic task binding is only meaningful WITH the gateway's pre-dispatch freeze. A step that names
    // an id but carries no freeze (or a freeze for another package) fails closed before any Job exists.
    if (step.atomicTaskId !== undefined && step.atomicTaskFreeze === undefined) {
      throw new Error(`Step '${step.id}' names atomicTaskId '${step.atomicTaskId}' without a gateway-generated atomicTaskFreeze`);
    }
    if (step.atomicTaskFreeze !== undefined && step.atomicTaskFreeze.spec.id !== step.atomicTaskId) {
      throw new Error(`Step '${step.id}' has an atomicTaskFreeze for '${step.atomicTaskFreeze.spec.id}' but names '${String(step.atomicTaskId)}'`);
    }
    if (step.promptTemplate) loadStepPromptText(step.promptTemplate, runtime);
  }
  const definitions = stepDefinitionsFromWorkflow(workflow);
  // Re-validate the linear chain through the pure state machine (single source of the step rules).
  initializeStepsImpl(definitions);
  const sessions: NonNullable<LedgerJob['sessions']> = {};
  for (const role of ['executor', 'checker', 'evaluator'] as const) {
    if (workflow.sessions?.[role]) sessions[role] = { status: 'idle', resetCount: 0 };
  }
  const first = workflow.steps[0]!;
  const firstGates = normalizeWorkflowGates(first);
  const firstRecord = { stepId: first.id, title: first.title, gates: firstGates,
    submitMode: first.submitMode ?? 'turn_end' } as unknown as StepRecord;
  const step1Prompt = buildStepDispatchPrompt({
    step: firstRecord, title: first.title,
    targetPrompt: stepTargetPrompt(first, first.promptTemplate, { ...runtime, basePrompt: basePrompt ?? runtime.basePrompt }),
    ...(first.requiredArtifacts ? { requiredArtifacts: first.requiredArtifacts } : {}),
    ...(first.goal !== undefined ? { stepIndex: 1, stepTotal: workflow.steps.length } : {}),
    ...(first.asyncTodoId !== undefined ? { asyncTodoId: first.asyncTodoId } : {}),
    gates: firstGates,
  });
  return { workflow, definitions, sessions, runtime, step1Prompt };
}

// -------------------------------------------------------------------------------------------------
// Resolved step context helpers
// -------------------------------------------------------------------------------------------------

interface StepContext {
  job: LedgerJobView;
  step: StepRecord;
  workflowStep: StepWorkflow['steps'][number] | undefined;
  runtime: { roleDir?: string; cwd?: string; basePrompt?: string };
}

function resolveStepContext(ledger: JobLedger, origin: string, jobId: string, stepId: string): StepContext {
  const job = ledger.get(origin, jobId);
  const step = job.steps?.find(item => item.stepId === stepId);
  if (!step) throw new Error(`Unknown step '${stepId}' on job '${jobId}'`);
  const workflowStep = job.stepWorkflow?.steps.find(item => item.id === stepId);
  return { job, step, workflowStep, runtime: job.stepRuntime ?? {} };
}

function injectedArtifactsFor(ctx: StepContext): FrozenStepArtifact[] {
  const refs = ctx.workflowStep?.injectArtifactsFrom ?? [];
  const out: FrozenStepArtifact[] = [];
  for (const ref of refs) {
    const prev = ctx.job.steps?.find(item => item.stepId === ref);
    if (prev?.status === 'passed' && prev.frozenArtifacts?.length) out.push(...prev.frozenArtifacts);
  }
  return out;
}

/** Every frozen artifact of ALL prior `passed` steps (design §6.3 reset-session injection). */
function allPassedPriorArtifacts(job: LedgerJobView, stepId: string): FrozenStepArtifact[] {
  const steps = job.steps ?? [];
  const index = steps.findIndex(item => item.stepId === stepId);
  if (index <= 0) return [];
  const out: FrozenStepArtifact[] = [];
  for (let i = 0; i < index; i += 1) {
    const prev = steps[i]!;
    if (prev.status === 'passed' && prev.frozenArtifacts?.length) out.push(...prev.frozenArtifacts);
  }
  return out;
}

/** True on the FIRST new turn after `reset_session`: the slot was cleared (no sessionId) and resetCount > 0. */
function isResetSession(job: LedgerJobView, role: CompanionSessionRole): boolean {
  const slot = job.sessions?.[role];
  return Boolean(slot) && !slot!.sessionId && (slot!.resetCount ?? 0) > 0;
}

/** Per-attempt `sequence` of that attempt's earliest audit event (its `attempt.prepared`, or any first one). */
function attemptEarliestSeq(events: readonly LedgerEvent[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const event of events) {
    if (!event.attemptId) continue;
    const current = map.get(event.attemptId);
    if (current === undefined || event.sequence < current) map.set(event.attemptId, event.sequence);
  }
  return map;
}

/**
 * The rollback guard for one step, keyed on the ledger's MONOTONIC `event.sequence` (never wall-clock time,
 * which ties on the same millisecond). `rollbackSeq` is the sequence of the most recent `step.rolled_back`
 * event that reset this step (target == this step or an earlier one); a rollback to a later step leaves this
 * step passed (never re-driven), so it is ignored. `attemptSeqOf` maps each attempt to its earliest event
 * sequence so the caller can drop attempts prepared strictly before `rollbackSeq`.
 */
function rollbackGuardFor(ledger: JobLedger, origin: string, job: LedgerJobView, step: StepRecord):
  { rollbackSeq: number; attemptSeqOf: Map<string, number> } {
  let events: LedgerEvent[];
  try { events = ledger.events(origin, job.jobId); } catch { return { rollbackSeq: 0, attemptSeqOf: new Map() }; }
  const steps = job.steps ?? [];
  const stepIndex = steps.findIndex(item => item.stepId === step.stepId);
  let rollbackSeq = 0;
  for (const event of events) {
    if (event.type !== 'step.rolled_back') continue;
    const data = event.data as { rolledBackTo?: unknown; stepId?: unknown } | undefined;
    const target = typeof data?.rolledBackTo === 'string' ? data.rolledBackTo : (typeof data?.stepId === 'string' ? data.stepId : undefined);
    if (!target) continue;
    const targetIndex = steps.findIndex(item => item.stepId === target);
    if (targetIndex < 0 || targetIndex > stepIndex) continue;
    if (event.sequence > rollbackSeq) rollbackSeq = event.sequence;
  }
  return { rollbackSeq, attemptSeqOf: attemptEarliestSeq(events) };
}

/**
 * The attempt a companion role should consume for this step attempt index. A step_turn reservation in
 * `prepared` / `dispatching` is in-flight and reserves the slot before it has a backend run reference.
 * A completed attempt outranks every later terminal ghost; a transient `prepared` submit attempt does
 * not own a companion-role slot until it is accepted. This serves executor, checker and evaluator alike.
 *
 * Rollback guard: a pre-rollback attempt can carry the same `stepAttemptIndex` as the fresh round, so an
 * attempt whose earliest event sequence is STRICTLY before the guard's `rollbackSeq` belongs to the previous
 * epoch and must never be consumed as this round's result. Using `sequence` (not time) makes even a same-ms
 * compact rollback deterministic.
 */
function latestStepRoleAttempt(job: LedgerJobView, step: StepRecord, role: CompanionSessionRole,
  guard?: { rollbackSeq: number; attemptSeqOf: Map<string, number> }): LedgerAttempt | undefined {
  const rollbackSeq = guard?.rollbackSeq ?? 0;
  const attemptSeqOf = guard?.attemptSeqOf;
  const isRunning = (attempt: LedgerAttempt): boolean =>
    (attempt.submissionStatus === 'accepted' && job.inFlightAttemptIds.includes(attempt.attemptId))
    || (attempt.operation === 'step_turn' && ['prepared', 'dispatching'].includes(attempt.submissionStatus)
      && !['completed', 'failed', 'canceled', 'rejected'].includes(attempt.executionStatus))
    || (attempt.submissionStatus === 'accepted' && ['submitted', 'working', 'input_required'].includes(attempt.executionStatus));
  const matches = (job.attempts ?? []).filter(attempt => {
    if (attempt.stepId !== step.stepId || attempt.sessionRole !== role) return false;
    if ((attempt.stepAttemptIndex ?? 1) !== step.attemptCount) return false;
    if (rollbackSeq === 0 || !attemptSeqOf) return true;
    const attemptSeq = attemptSeqOf.get(attempt.attemptId);
    // Keep attempts prepared at or after the rollback (strictly-before is the stale previous epoch).
    return attemptSeq === undefined || attemptSeq >= rollbackSeq;
  });
  // A later canceled/failed ghost must never displace a completed result for this slot.
  const current = matches.find(attempt => attempt.attemptId === job.currentAttemptId);
  if (current && isRunning(current)) return current;
  if (current?.submissionStatus === 'accepted' && current.executionStatus === 'completed') return current;
  const completed = matches.find(attempt => attempt.submissionStatus === 'accepted' && attempt.executionStatus === 'completed');
  if (completed) return completed;
  return matches.find(isRunning)
    ?? matches.filter(attempt => attempt.submissionStatus === 'accepted'
      && ['failed', 'canceled', 'rejected'].includes(attempt.executionStatus))
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))[0];
}

/** Convert a stored attempt into a uniform turn result: pending / completed / session_lost / failed. */
function turnResultFromAttempt(job: LedgerJobView, attempt: LedgerAttempt): StepRoleTurnResult {
  const sessionId = attempt.backendRunRef?.sessionId ? String(attempt.backendRunRef.sessionId) : undefined;
  const backendRunRef = attempt.backendRunRef;
  const running = (attempt.submissionStatus === 'accepted' && job.inFlightAttemptIds.includes(attempt.attemptId))
    || (attempt.operation === 'step_turn' && ['prepared', 'dispatching'].includes(attempt.submissionStatus)
      && !['completed', 'failed', 'canceled', 'rejected'].includes(attempt.executionStatus))
    || (attempt.submissionStatus === 'accepted' && ['submitted', 'working', 'input_required'].includes(attempt.executionStatus));
  if (running) {
    return { status: 'pending', ...(sessionId ? { sessionId } : {}), ...(backendRunRef ? { backendRunRef } : {}) };
  }
  if (attempt.executionStatus === 'completed') {
    const receipts = frozenArtifactsFromReceipts(attempt.result?.resultArtifacts, attempt.result?.artifactLinks);
    return {
      status: 'completed',
      ...(sessionId ? { sessionId } : {}),
      ...(backendRunRef ? { backendRunRef } : {}),
      ...(attempt.result?.resultSummary !== undefined ? { outputText: attempt.result.resultSummary } : {}),
      ...(attempt.result?.resultRevision ? { candidateRevision: attempt.result.resultRevision } : {}),
      ...(attempt.result?.resultDigest ? { candidateDigest: attempt.result.resultDigest } : {}),
      ...(attempt.result?.backgroundTasksPending ? { backgroundTasksPending: true } : {}),
      ...(receipts.length ? { artifacts: receipts } : {}),
    };
  }
  // failed | canceled | rejected: fail closed. A session-ish error is a lost session; anything else is a hard
  // failure. Either way the step blocks — an async failure is never retried in an endless dispatch loop.
  const failureReason = attempt.result?.failureReason;
  const emptyTurn = failureReason === 'empty-turn' || failureReason === 'missing-final-answer';
  const truncated = failureReason === 'max-tokens';
  const message = attempt.error?.message || attempt.result?.resultSummary || attempt.diagnostic
    || `remote ${attempt.sessionRole ?? 'companion'} turn ${attempt.executionStatus}`;
  if (/session|context|not found|lost|closed|expired/i.test(message)) {
    return { status: 'session_lost', error: message, ...(sessionId ? { sessionId } : {}), ...(backendRunRef ? { backendRunRef } : {}),
      ...(emptyTurn ? { emptyTurn: true } : {}), ...(truncated ? { truncated: true } : {}) };
  }
  return { status: 'failed', error: message, ...(sessionId ? { sessionId } : {}), ...(backendRunRef ? { backendRunRef } : {}),
    ...(emptyTurn ? { emptyTurn: true } : {}), ...(truncated ? { truncated: true } : {}) };
}

export function artifactsDigest(artifacts: readonly FrozenStepArtifact[] | undefined, fallback: string): string {
  if (artifacts && artifacts.length) {
    // Never splice the literal string `undefined` into the hash input: an omitted size uses the same
    // two-field key as a real one would minus its size, so the digest stays deterministic. A `url` is
    // folded in only when present, so artifacts without one keep their existing digest untouched.
    const parts = artifacts.map(a => {
      const base = typeof a.size === 'number' ? `${a.path}:${a.digest}:${a.size}` : `${a.path}:${a.digest}`;
      return a.url ? `${base}:${a.url}` : base;
    });
    return createHash('sha256').update(parts.sort().join('|')).digest('hex');
  }
  return createHash('sha256').update(fallback).digest('hex');
}

/**
 * Merge a script gate's own frozen artifacts (base) with the executor turn's receipts (extra): keep every
 * script-frozen entry, and add any extra artifact — most importantly a web `url` — that the script gate did
 * not produce, deduplicated by `digest`/`path`. A matching entry gains the extra `url`/`mediaType` rather than
 * being lost, so a script `required_artifacts` list never discards an executor's preview link.
 */
export function mergeFrozenArtifacts(base: readonly FrozenStepArtifact[], extra: readonly FrozenStepArtifact[]): FrozenStepArtifact[] {
  const merged = base.map(item => ({ ...item }));
  for (const candidate of extra) {
    const match = merged.find(item => item.digest === candidate.digest || item.path === candidate.path);
    if (match) {
      if (!match.url && candidate.url) match.url = candidate.url;
      if (match.size === undefined && candidate.size !== undefined && match.digest === candidate.digest) match.size = candidate.size;
      if (!match.mediaType && candidate.mediaType) match.mediaType = candidate.mediaType;
      continue;
    }
    merged.push({ ...candidate });
  }
  return merged;
}

/**
 * Defense-in-depth for executor rework turns: when an executor modifies an already-frozen local file in-place
 * without re-reporting it in `turn.artifacts`, re-hash the regular file on disk (strictly inside `cwd`, never
 * following symlinks) so downstream `checker`/`evaluator` gates never receive a stale digest from Round 1.
 * Missing or remote paths are left untouched so remote hosts and unit mocks stay unaffected.
 */
function refreshLocalFrozenArtifacts(
  artifacts: readonly FrozenStepArtifact[],
  freshPaths: ReadonlySet<string>,
  cwd?: string,
): FrozenStepArtifact[] {
  if (!cwd) return artifacts.map(item => ({ ...item }));
  let realBase: string;
  try { realBase = realpathSync(cwd); }
  catch { return artifacts.map(item => ({ ...item })); }
  return artifacts.map(item => {
    if (item.url || freshPaths.has(item.path)) return { ...item };
    const target = path.isAbsolute(item.path) ? path.resolve(item.path) : path.resolve(cwd, item.path);
    const rel = path.relative(cwd, target);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return { ...item };
    try {
      const linkStat = lstatSync(target);
      if (linkStat.isSymbolicLink()) return { ...item };
      const real = realpathSync(target);
      const realRel = path.relative(realBase, real);
      if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) return { ...item };
      const stat = statSync(real);
      if (!stat.isFile()) return { ...item };
      const fd = openSync(real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        const hasher = createHash('sha256');
        const chunk = Buffer.alloc(HASH_CHUNK_BYTES);
        let position = 0;
        for (;;) {
          const bytesRead = readSync(fd, chunk, 0, chunk.length, position);
          if (bytesRead <= 0) break;
          hasher.update(chunk.subarray(0, bytesRead));
          position += bytesRead;
        }
        if (position !== stat.size) return { ...item };
        return { ...item, digest: hasher.digest('hex'), size: position };
      } finally { closeSync(fd); }
    } catch {
      return { ...item };
    }
  });
}

/** Map a finished attempt's stored receipts back into frozen artifacts (restart-safe reconcile path). */
function frozenArtifactsFromReceipts(resultArtifacts?: readonly unknown[], links?: readonly unknown[]): FrozenStepArtifact[] {
  const out: FrozenStepArtifact[] = [];
  const seen = new Set<string>();
  for (const raw of resultArtifacts ?? []) {
    const item = raw as { path?: unknown; sha256?: unknown; size?: unknown; mediaType?: unknown; url?: unknown };
    if (typeof item.path !== 'string' || !item.path) continue;
    if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) continue;
    const key = `${item.path}:${item.sha256}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const url = normalizeSafeHttpUrl(item.url);
    out.push({ path: item.path, digest: item.sha256,
      ...(typeof item.size === 'number' ? { size: item.size } : {}),
      ...(typeof item.mediaType === 'string' && item.mediaType ? { mediaType: item.mediaType } : {}),
      ...(url ? { url } : {}) });
  }
  for (const raw of links ?? []) {
    const link = raw as { name?: unknown; url?: unknown; mediaType?: unknown; sha256?: unknown };
    const url = normalizeSafeHttpUrl(link.url);
    if (!url || out.some(item => item.url === url)) continue;
    const digest = typeof link.sha256 === 'string' && /^[a-f0-9]{64}$/.test(link.sha256)
      ? link.sha256 : createHash('sha256').update(url).digest('hex');
    out.push({ path: typeof link.name === 'string' && link.name ? link.name : url, digest,
      ...(typeof link.mediaType === 'string' && link.mediaType ? { mediaType: link.mediaType } : {}), url });
  }
  return out;
}

// -------------------------------------------------------------------------------------------------
// Driver: advanceStepJob
// -------------------------------------------------------------------------------------------------

export interface AdvanceStepOptions {
  /** Local retry budget for a `ticket_submit` step that has not submitted its ticket. Default 3. */
  maxLocalRetries?: number;
  now?: string;
}

export interface AdvanceStepResult {
  driven: boolean;
  reason: string;
  currentStepId?: string;
  executionStatus?: string;
}

const MAX_STEP_ITERATIONS = 200;
/** In-process re-entrancy guard: one advance per (sourceId, jobId) at a time; concurrent calls join. */
/**
 * In-process re-entrancy guard, isolated per `JobLedger` instance (a WeakMap keyed by the ledger): two
 * independent ledgers (a restart, or two tests) never share or block each other's advancement.
 */
const advancingByLedger = new WeakMap<JobLedger, Map<string, Promise<AdvanceStepResult>>>();

/**
 * Drive one multi-step job as far as it can go without human input: run the current step's executor turn
 * (or consume an already-completed gateway turn), then walk `script` → `checklist` → `rubric` → `humanGate`.
 * Idempotent and restart-safe: it reads only the ledger and is safe to call again from `reconcile()`.
 */
export async function advanceStepJob(
  ledger: JobLedger,
  adapter: StepDriverAdapter,
  originSessionId: string,
  jobId: string,
  options: AdvanceStepOptions = {},
): Promise<AdvanceStepResult> {
  let advancing = advancingByLedger.get(ledger);
  if (!advancing) { advancing = new Map(); advancingByLedger.set(ledger, advancing); }
  const running = advancing.get(jobId);
  if (running) return running;
  const task = doAdvance(ledger, adapter, originSessionId, jobId, options).finally(() => advancing!.delete(jobId));
  advancing.set(jobId, task);
  return task;
}

async function doAdvance(
  ledger: JobLedger,
  adapter: StepDriverAdapter,
  origin: string,
  jobId: string,
  options: AdvanceStepOptions,
): Promise<AdvanceStepResult> {
  const initial = ledger.get(origin, jobId);
  if (!initial.steps?.length) return { driven: false, reason: 'not-multi-step' };
  const feedback = new Map<string, string>();
  for (let i = 0; i < MAX_STEP_ITERATIONS; i += 1) {
    const job = ledger.get(origin, jobId);
    const step = job.steps!.find(item => item.status === 'running') ?? job.steps!.find(item => item.status === 'checking');
    if (!step) return { driven: true, reason: 'stopped', ...(job.currentStepId ? { currentStepId: job.currentStepId } : {}), executionStatus: job.executionStatus };
    const outcome = step.status === 'running'
      ? await driveExecutorTurn(ledger, adapter, origin, jobId, step.stepId, options, feedback)
      : await runGateFunnel(ledger, adapter, origin, jobId, step.stepId, options, feedback);
    // An async companion turn was dispatched and is still running: stop cleanly and let `reconcile()` observe
    // its terminal state. The step keeps its `running` / `checking` status — never `blocked`, never re-driven.
    if (outcome === 'waiting') {
      const waiting = ledger.get(origin, jobId);
      return { driven: true, reason: 'waiting-turn', ...(waiting.currentStepId ? { currentStepId: waiting.currentStepId } : {}), executionStatus: waiting.executionStatus };
    }
  }
  throw new Error('advanceStepJob exceeded the maximum number of step iterations (possible loop)');
}

/** 1-based position of one step in the job's ordered list (undefined for an unknown id). */
function queueIndex(job: LedgerJobView, stepId: string): number | undefined {
  const index = (job.steps ?? []).findIndex(item => item.stepId === stepId);
  return index >= 0 ? index + 1 : undefined;
}

async function driveExecutorTurn(
  ledger: JobLedger,
  adapter: StepDriverAdapter,
  origin: string,
  jobId: string,
  stepId: string,
  options: AdvanceStepOptions,
  feedback: Map<string, string>,
): Promise<'waiting' | undefined> {
  let ctx = resolveStepContext(ledger, origin, jobId, stepId);
  const { step, runtime, workflowStep } = ctx;
  // Consume an already-recorded executor attempt for THIS step attempt index first (initial `submit` turn or a
  // finished async turn resumed after a restart); only dispatch when there is no usable attempt yet.
  const rollbackGuard = rollbackGuardFor(ledger, origin, ctx.job, step);
  const existing = latestStepRoleAttempt(ctx.job, step, 'executor', rollbackGuard);
  const resetSession = isResetSession(ctx.job, 'executor');
  // After a reset the new session must receive ALL prior passed artifacts (not only the injectArtifactsFrom subset).
  const injected = resetSession ? allPassedPriorArtifacts(ctx.job, stepId) : injectedArtifactsFor(ctx);
  const required = workflowStep?.requiredArtifacts;
  let turn: StepRoleTurnResult;
  if (existing) {
    turn = turnResultFromAttempt(ctx.job, existing);
  } else {
    const isRework = step.attemptCount > 1 || (step.scriptBounceCount + step.qaRevisionCount + step.rubricBounceCount) > 0;
    const prompt = isRework
      ? buildReworkPrompt({ step, title: ctx.workflowStep?.title ?? step.title, feedback: feedback.get(stepId) ?? reworkFeedback(step),
        ...(required ? { requiredArtifacts: required } : {}), ...(injected.length ? { injectedArtifacts: injected } : {}) })
      : buildStepDispatchPrompt({ step, title: ctx.workflowStep?.title ?? step.title,
        targetPrompt: stepTargetPrompt(step, workflowStep?.promptTemplate, runtime),
        ...(required ? { requiredArtifacts: required } : {}), ...(injected.length ? { injectedArtifacts: injected } : {}),
        ...(queueIndex(ctx.job, stepId) !== undefined ? { stepIndex: queueIndex(ctx.job, stepId)!, stepTotal: ctx.job.steps?.length ?? 0 } : {}),
        ...(step.asyncTodoId ? { asyncTodoId: step.asyncTodoId } : {}), gates: step.gates });
    const sessionId = ctx.job.sessions?.executor?.sessionId;
    turn = await adapter.runRoleTurn({ jobId, originSessionId: origin, role: 'executor', stepId, prompt,
      ...(sessionId ? { sessionId } : {}), ...(runtime.cwd ? { cwd: runtime.cwd } : {}), targetId: ctx.job.targetId, ...(resetSession ? { resetSession: true } : {}) });
  }
  if (turn.status === 'pending') {
    // An async executor turn is still running: record its session and let `reconcile()` observe the terminal.
    ledger.updateCompanionSession(origin, jobId, 'executor', { status: 'active',
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}), ...(turn.backendRunRef ? { backendRunRef: turn.backendRunRef } : {}) });
    await adapter.flush?.();
    return 'waiting';
  }
  if (turn.status === 'session_lost') {
    ledger.updateCompanionSession(origin, jobId, 'executor', { status: 'lost' });
    ledger.transitionJobStep(origin, jobId, stepId, { type: 'session_lost', role: 'executor', ...(turn.error ? { detail: turn.error } : {}) });
    await adapter.flush?.();
    return;
  }
  const roleDefaults = ctx.job.roleId ? adapter.resolveRoleCompletionDefaults?.(ctx.job.roleId, runtime.cwd) : undefined;
  const hasExplicitPolicy = Boolean(
    roleDefaults?.completionPolicy
    || ctx.job.stepWorkflow?.completionPolicy
    || ctx.job.completionPolicy
    || step.completionPolicy,
  );
  const policy = resolveCompletionPolicy(
    roleDefaults?.completionPolicy,
    ctx.job.stepWorkflow?.completionPolicy,
    ctx.job.completionPolicy,
    step.completionPolicy,
  );
  const effectiveSubmitMode: StepSubmitMode = step.submitMode !== 'turn_end'
    ? step.submitMode
    : (ctx.job.submitMode ?? roleDefaults?.defaultSubmitMode ?? 'turn_end');
  const explicit = existing?.explicitSubmission;
  const hasActiveChildJobs = adapter.hasActiveChildJobs?.(origin, jobId) ?? ledger.hasActiveChildJobs(origin, jobId);
  const backgroundTasksPending = turn.backgroundTasksPending === true;
  const usePolicyEngine = Boolean(
    explicit !== undefined
    || backgroundTasksPending
    || hasActiveChildJobs
    || effectiveSubmitMode === 'explicit_submit'
    || (effectiveSubmitMode === 'ticket_submit' && hasExplicitPolicy)
    || (turn.status === 'failed' && hasExplicitPolicy)
    || ((turn.emptyTurn || turn.truncated) && hasExplicitPolicy),
  );
  if (usePolicyEngine) {
    const ticketReady = effectiveSubmitMode === 'ticket_submit'
      ? ticketReadiness(ledger, origin, jobId, stepId).ready
      : undefined;
    const attribution = classifyTurnCompletionAttribution({
      submitMode: effectiveSubmitMode,
      explicitStatus: explicit?.status,
      ticketReady,
      hasProviderError: turn.status === 'failed' && !turn.emptyTurn && !turn.truncated,
      backgroundTasksPending,
      hasActiveChildJobs,
      emptyTurn: turn.emptyTurn === true,
      truncated: turn.truncated === true,
    });
    const elapsedSinceBackgroundWaitMs = existing?.backgroundWaitSince
      ? Math.max(0, Date.parse(options.now ?? new Date().toISOString()) - Date.parse(existing.backgroundWaitSince))
      : 0;
    const stepAttempts = ctx.job.attempts.filter(a => a.stepId === stepId
      && (rollbackGuard.rollbackSeq === 0 || (rollbackGuard.attemptSeqOf.get(a.attemptId) ?? Infinity) >= rollbackGuard.rollbackSeq));
    const stepNudgesUsed = stepAttempts.reduce((max, a) => Math.max(max, a.completionPolicyNudges ?? 0), 0);
    const stepRetriesUsed = stepAttempts.reduce((max, a) => Math.max(max, a.completionPolicyRetries ?? 0), 0);
    const decision = decideCompletionAction({
      attribution,
      policy,
      nudgesUsed: stepNudgesUsed,
      retriesUsed: stepRetriesUsed,
      // Model fallback runs at the dispatch boundary (`routing.ts`); post-turn fallback_model degrades safely to fail.
      hasFallbackRoute: false,
      elapsedSinceBackgroundWaitMs,
      explicitSummary: explicit?.summary,
      errorDetail: turn.error,
      submitMode: effectiveSubmitMode,
    });
    if (decision.kind === 'keep_working') {
      if (existing) {
        ledger.recordCompletionPolicyState(existing.attemptId, {
          completionAttribution: attribution,
          ...(existing.backgroundWaitSince ? {} : { backgroundWaitSince: options.now ?? new Date().toISOString() }),
        });
      }
      await adapter.flush?.();
      return 'waiting';
    }
    if (decision.kind === 'nudge') {
      if (existing) {
        ledger.recordCompletionPolicyState(existing.attemptId, {
          completionAttribution: attribution,
          completionPolicyNudges: decision.nextNudgeCount,
        });
      }
      const limit = Math.max(policy.missingSubmitMaxNudges, policy.emptyTurnMaxNudges, options.maxLocalRetries ?? 1) + 2;
      ledger.recordStepRework(origin, jobId, stepId, { note: decision.prompt, role: 'executor', limit });
      feedback.set(stepId, decision.prompt);
      await adapter.flush?.();
      return;
    }
    if (decision.kind === 'retry') {
      if (existing) {
        ledger.recordCompletionPolicyState(existing.attemptId, {
          completionAttribution: attribution,
          completionPolicyRetries: decision.nextRetryCount,
        });
      }
      const note = '上一轮异常结束，请继续完成本步要求并提交结果。';
      const limit = Math.max(policy.providerErrorMaxRetries, policy.emptyTurnMaxNudges, options.maxLocalRetries ?? 1) + 3;
      ledger.recordStepRework(origin, jobId, stepId, { note, role: 'executor', limit });
      feedback.set(stepId, note);
      await adapter.flush?.();
      return;
    }
    if (decision.kind === 'block') {
      if (existing) ledger.recordCompletionPolicyState(existing.attemptId, { completionAttribution: attribution });
      if (decision.reason === 'provider_error') {
        ledger.transitionJobStep(origin, jobId, stepId, { type: 'session_lost', role: 'executor', detail: decision.detail });
      } else {
        ledger.transitionJobStep(origin, jobId, stepId, {
          type: 'block',
          reason: decision.reason === 'explicit_blocked' ? 'explicit_blocked' : 'missing_submit',
          role: 'executor',
          detail: decision.detail,
        });
      }
      await adapter.flush?.();
      return;
    }
    if (decision.kind === 'fail' || decision.kind === 'fallback_model') {
      if (existing) ledger.recordCompletionPolicyState(existing.attemptId, { completionAttribution: attribution });
      ledger.transitionJobStep(origin, jobId, stepId, {
        type: 'session_lost',
        role: 'executor',
        detail: decision.kind === 'fail' ? decision.detail : (turn.error ?? 'executor turn failed'),
      });
      await adapter.flush?.();
      return;
    }
    if (existing) {
      ledger.recordCompletionPolicyState(existing.attemptId, { completionAttribution: attribution });
    }
  } else {
    if (turn.status === 'failed') {
      // An unrecoverable executor failure is fail-closed: block the step, never silently re-open.
      ledger.transitionJobStep(origin, jobId, stepId, { type: 'session_lost', role: 'executor', detail: turn.error ?? 'executor turn failed' });
      await adapter.flush?.();
      return;
    }
    // ticket_submit: the executor must have submitted this step's ticket before the gate funnel opens.
    if (effectiveSubmitMode === 'ticket_submit') {
      const readiness = ticketReadiness(ledger, origin, jobId, stepId);
      if (!readiness.ready) {
        const note = `请先完成并提交本步任务单（${readiness.missing.join('；') || '尚未 ticket_submit'}），再用同一会话结束本轮。`;
        ledger.recordStepRework(origin, jobId, stepId, { note, role: 'executor', ...(options.maxLocalRetries !== undefined ? { limit: options.maxLocalRetries } : {}) });
        feedback.set(stepId, note);
        await adapter.flush?.();
        return;
      }
    }
  }
  ledger.updateCompanionSession(origin, jobId, 'executor', { status: 'active',
    ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
    ...(turn.backendRunRef ? { backendRunRef: turn.backendRunRef } : {}),
    ...(turn.usage ? { usage: turn.usage } : {}) });
  // turn_end (or a submitted ticket / explicit submit): capture the candidate and open the gate funnel.
  ctx = resolveStepContext(ledger, origin, jobId, stepId);
  const revision = turn.candidateRevision ?? existing?.result?.resultRevision ?? ctx.step.resultRevision ?? `step-${stepId}-r${ctx.step.attemptCount}`;
  const priorArtifacts = ctx.step.frozenArtifacts;
  const freshPaths = new Set((turn.artifacts ?? []).map(item => item.path));
  const mergedArtifacts = turn.artifacts?.length
    ? mergeFrozenArtifacts(turn.artifacts, priorArtifacts ?? [])
    : (priorArtifacts ? priorArtifacts.map(item => ({ ...item })) : undefined);
  const artifacts = mergedArtifacts && ctx.step.attemptCount > 1
    ? refreshLocalFrozenArtifacts(mergedArtifacts, freshPaths, ctx.runtime.cwd)
    : mergedArtifacts;
  const artifactsChanged = Boolean(
    artifacts && priorArtifacts && (
      artifacts.length !== priorArtifacts.length
      || artifacts.some((item, index) => item.path !== priorArtifacts[index]?.path
        || item.digest !== priorArtifacts[index]?.digest
        || item.size !== priorArtifacts[index]?.size)
    ),
  );
  const digestFallback = explicit?.summary ?? turn.outputText ?? turn.summary ?? revision;
  const digest = turn.candidateDigest ?? existing?.result?.resultDigest
    ?? (artifactsChanged ? artifactsDigest(artifacts, digestFallback) : ctx.step.resultDigest)
    ?? artifactsDigest(artifacts, digestFallback);
  ledger.transitionJobStep(origin, jobId, stepId, { type: 'submit', resultRevision: revision, resultDigest: digest, ...(artifacts ? { frozenArtifacts: artifacts } : {}) });
  await adapter.flush?.();
}

function reworkFeedback(step: StepRecord): string {
  const parts: string[] = [];
  if (step.gateReceipts.script?.note) parts.push(`脚本关口：${step.gateReceipts.script.note}`);
  if (step.gateReceipts.checklist?.note) parts.push(`Checklist 复审：${step.gateReceipts.checklist.note}`);
  if (step.gateReceipts.human?.note) parts.push(`人工意见：${step.gateReceipts.human.note}`);
  if (step.reworkNote) parts.push(step.reworkNote);
  return parts.join('\n');
}

function ticketReadiness(ledger: JobLedger, origin: string, jobId: string, stepId: string): { ready: boolean; missing: string[] } {
  let ticket: Ticket;
  try { ticket = ledger.ticket(origin, jobId); }
  catch { return { ready: false, missing: ['任务单尚未打开'] }; }
  const missing: string[] = [];
  if (ticket.status !== 'ready_for_review') missing.push(`任务单状态为 ${ticket.status}，尚未 ticket_submit`);
  const items = pendingItems(ticket, stepId);
  if (items.length) missing.push(`未处理退修项 ${items.map(item => item.id).join('、')}`);
  const checks = pendingSelfChecks(ticket, stepId);
  if (checks.length) missing.push(`未打卡必填自检 ${checks.map(check => check.id).join('、')}`);
  const musts = unsettledMust(ticket, stepId);
  if (musts.length) missing.push(`未确认 must 项 ${musts.map(item => item.id).join('、')}`);
  return { ready: missing.length === 0, missing };
}

async function runGateFunnel(
  ledger: JobLedger,
  adapter: StepDriverAdapter,
  origin: string,
  jobId: string,
  stepId: string,
  options: AdvanceStepOptions,
  feedback: Map<string, string>,
): Promise<'waiting' | undefined> {
  const ctx = resolveStepContext(ledger, origin, jobId, stepId);
  const { step, runtime, workflowStep } = ctx;
  const stage = step.gateStage;
  if (stage === 'script') {
    const declaredChecks = step.gates.script?.checks ?? [];
    // An atomic-task step's script gate is a RESERVED internal check (`$atomicTask:<id>`). It is the only
    // way a step reaches the frozen package runner, and it never reads a worker receipt channel.
    const atomicTaskId = declaredChecks.map(atomicTaskIdOfScriptCheck).find((value): value is string => value !== undefined);
    const checks = declaredChecks.filter(check => atomicTaskIdOfScriptCheck(check) === undefined);
    const requiredArtifacts = workflowStep?.requiredArtifacts ?? [];
    const bounce = (note: string) => {
      ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_bounce', stage: 'script', note });
      feedback.set(stepId, note);
    };
    // The deterministic artifact validation runs FIRST: a package runner is allowed to need its outputs.
    const result = await adapter.runScriptGate({ jobId, stepId, checks,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}), ...(runtime.roleDir ? { roleDir: runtime.roleDir } : {}),
      ...(requiredArtifacts.length ? { requiredArtifacts } : {}) });
    if (!result.passed) {
      bounce(result.feedback ?? `脚本关口未通过（${result.failedCheck ?? 'unknown'}）`);
      await adapter.flush?.();
      return;
    }
    if (atomicTaskId !== undefined) {
      const frozen = workflowStep?.atomicTaskFreeze;
      // A missing / mismatched freeze is a TRUST failure, never a business failure: without the gateway's
      // own pre-dispatch freeze there is nothing to measure, so the step must not unlock.
      if (!frozen || frozen.spec.id !== atomicTaskId) {
        bounce(`script-gate-integrity: step '${stepId}' has no gateway-frozen atomic task '${atomicTaskId}'`);
        await adapter.flush?.();
        return;
      }
      // A package frozen as not-runnable-at-submit is NEVER executed (its script may have been created
      // after dispatch). Like an integrity failure this is fail-closed, whatever `required` says.
      if (frozen.scriptGate?.runnableAtSubmit !== true) {
        bounce(`script-gate-not-runnable: atomic task '${atomicTaskId}' was not runnable at submit; refusing to execute a post-dispatch script`);
        await adapter.flush?.();
        return;
      }
      if (!adapter.runAtomicTaskGate) {
        ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_error', stage: 'script', detail: `no atomic task gate runner is configured for '${atomicTaskId}'` });
        await adapter.flush?.();
        return;
      }
      let receipt: AtomicTaskReceipt;
      try {
        receipt = await adapter.runAtomicTaskGate({ jobId, stepId, atomicTaskId, frozenSpec: frozen,
          ...(runtime.cwd ? { cwd: runtime.cwd } : {}), ...(requiredArtifacts.length ? { requiredArtifacts } : {}) });
      } catch (error) {
        ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_error', stage: 'script',
          detail: `atomic task '${atomicTaskId}' gate runner failed: ${error instanceof Error ? error.message : String(error)}` });
        await adapter.flush?.();
        return;
      }
      const integrity = receipt.checks.find(check => !check.ok && check.id === 'script-gate-integrity');
      if (integrity) {
        bounce(`script-gate-integrity: ${integrity.detail || `atomic task '${atomicTaskId}' gate files were modified or removed after the pre-dispatch freeze`}`);
        await adapter.flush?.();
        return;
      }
      const required = frozen.spec.gates?.script?.required !== false;
      const revision = step.resultRevision ?? `step-${stepId}-r${step.attemptCount}`;
      const frozenArtifacts = mergeFrozenArtifacts(result.artifacts, step.frozenArtifacts ?? []);
      const digest = step.resultDigest ?? artifactsDigest(frozenArtifacts.length ? frozenArtifacts : result.artifacts, revision);
      if (receipt.ok) {
        ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_pass', stage: 'script', resultRevision: revision, resultDigest: digest,
          ...(frozenArtifacts.length ? { frozenArtifacts } : {}) });
      } else if (required) {
        // The gateway itself ran the FROZEN gate and it failed: a required gate bounces exactly like a
        // local script check. A worker's claim that it passed is never consulted.
        bounce(`脚本关口未通过（${receipt.checks.filter(check => !check.ok).map(check => check.detail || check.id).join('；') || atomicTaskId}）`);
      } else {
        // required:false + a real, integrity-verified run that failed → observe warning only.
        ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_pass', stage: 'script', resultRevision: revision, resultDigest: digest,
          warning: `observe: atomic task '${atomicTaskId}' gate failed but is not required (${receipt.checks.filter(check => !check.ok).map(check => check.detail || check.id).join('；') || 'ok:false'})`,
          ...(frozenArtifacts.length ? { frozenArtifacts } : {}) });
      }
      await adapter.flush?.();
      return;
    }
    const revision = step.resultRevision ?? `step-${stepId}-r${step.attemptCount}`;
    // Keep the script's own requiredArtifacts frozen list, and fold in any extra executor receipt (a web
    // `url`, a richer mediaType) by digest/path so the script gate never discards a preview link.
    const frozen = mergeFrozenArtifacts(result.artifacts, step.frozenArtifacts ?? []);
    const digest = step.resultDigest ?? artifactsDigest(frozen.length ? frozen : result.artifacts, revision);
    ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_pass', stage: 'script', resultRevision: revision, resultDigest: digest,
      ...(frozen.length ? { frozenArtifacts: frozen } : {}) });
    await adapter.flush?.();
    return;
  }
  if (stage === 'checklist') {
    const resetSession = isResetSession(ctx.job, 'checker');
    const artifacts = resetSession ? [...allPassedPriorArtifacts(ctx.job, stepId), ...(step.frozenArtifacts ?? [])] : (step.frozenArtifacts ?? []);
    const sessionId = ctx.job.sessions?.checker?.sessionId;
    const checkerCfg = ctx.job.stepWorkflow?.sessions?.checker;
    const blind = checkerCfg?.blind ?? true;
    const rollbackGuard = rollbackGuardFor(ledger, origin, ctx.job, step);
    const existing = latestStepRoleAttempt(ctx.job, step, 'checker', rollbackGuard);
    let turn: StepRoleTurnResult;
    if (existing) {
      turn = turnResultFromAttempt(ctx.job, existing);
    } else {
      const prompt = buildCheckerPrompt({ step, title: workflowStep?.title ?? step.title,
        checklistRefs: step.gates.checklist?.checklistRefs ?? [], artifacts,
        ...(step.resultRevision ? { summary: step.resultRevision } : {}),
        blind, incremental: Boolean(sessionId) });
      turn = await adapter.runRoleTurn({ jobId, originSessionId: origin, role: 'checker', stepId, prompt,
        ...(sessionId ? { sessionId } : {}), ...(runtime.cwd ? { cwd: runtime.cwd } : {}), targetId: ctx.job.targetId,
        blind, ...(checkerCfg?.routingProfile ? { routingProfile: checkerCfg.routingProfile } : {}), ...(resetSession ? { resetSession: true } : {}) });
    }
    if (turn.status === 'pending') {
      ledger.updateCompanionSession(origin, jobId, 'checker', { status: 'active',
        ...(turn.sessionId ? { sessionId: turn.sessionId } : {}), ...(turn.backendRunRef ? { backendRunRef: turn.backendRunRef } : {}) });
      await adapter.flush?.();
      return 'waiting';
    }
    if (turn.status === 'session_lost') {
      ledger.updateCompanionSession(origin, jobId, 'checker', { status: 'lost' });
      ledger.transitionJobStep(origin, jobId, stepId, { type: 'session_lost', role: 'checker', ...(turn.error ? { detail: turn.error } : {}) });
      await adapter.flush?.();
      return;
    }
    if (turn.status === 'failed') {
      ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_error', stage: 'checklist', detail: turn.error ?? 'checker turn failed' });
      await adapter.flush?.();
      return;
    }
    ledger.updateCompanionSession(origin, jobId, 'checker', { status: 'active',
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}), ...(turn.backendRunRef ? { backendRunRef: turn.backendRunRef } : {}),
      ...(turn.usage ? { usage: turn.usage } : {}) });
    const verdict = parseCheckerVerdict(turn.outputText ?? '');
    if (!verdict.ok) {
      ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_error', stage: 'checklist', detail: verdict.reason ?? 'checklist 结论无法明确解析' });
    } else if (verdict.verdict === 'pass') {
      ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_pass', stage: 'checklist' });
    } else {
      const summary = (turn.outputText ?? 'Checklist 复审要求修改').slice(0, 4000);
      writeChecklistItems(ledger, origin, jobId, stepId, summary);
      ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_bounce', stage: 'checklist', note: summary });
      feedback.set(stepId, summary);
    }
    await adapter.flush?.();
    return;
  }
  if (stage === 'rubric') {
    const resetSession = isResetSession(ctx.job, 'evaluator');
    const artifacts = resetSession ? [...allPassedPriorArtifacts(ctx.job, stepId), ...(step.frozenArtifacts ?? [])] : (step.frozenArtifacts ?? []);
    const sessionId = ctx.job.sessions?.evaluator?.sessionId;
    const evaluatorCfg = ctx.job.stepWorkflow?.sessions?.evaluator;
    const dimensions = step.gates.rubric?.dimensions ?? [];
    const rollbackGuard = rollbackGuardFor(ledger, origin, ctx.job, step);
    const existing = latestStepRoleAttempt(ctx.job, step, 'evaluator', rollbackGuard);
    let turn: StepRoleTurnResult;
    if (existing) {
      turn = turnResultFromAttempt(ctx.job, existing);
    } else {
      const prompt = buildEvaluatorPrompt({ step, title: workflowStep?.title ?? step.title,
        ...(evaluatorCfg?.rubricPath ? { rubricPath: evaluatorCfg.rubricPath } : {}), dimensions, artifacts,
        ...(step.gates.rubric?.threshold !== undefined ? { threshold: step.gates.rubric.threshold } : {}) });
      turn = await adapter.runRoleTurn({ jobId, originSessionId: origin, role: 'evaluator', stepId, prompt,
        ...(sessionId ? { sessionId } : {}), ...(runtime.cwd ? { cwd: runtime.cwd } : {}), targetId: ctx.job.targetId,
        ...(evaluatorCfg?.routingProfile ? { routingProfile: evaluatorCfg.routingProfile } : {}), ...(resetSession ? { resetSession: true } : {}) });
    }
    if (turn.status === 'pending') {
      ledger.updateCompanionSession(origin, jobId, 'evaluator', { status: 'active',
        ...(turn.sessionId ? { sessionId: turn.sessionId } : {}), ...(turn.backendRunRef ? { backendRunRef: turn.backendRunRef } : {}) });
      await adapter.flush?.();
      return 'waiting';
    }
    if (turn.status === 'session_lost') {
      ledger.updateCompanionSession(origin, jobId, 'evaluator', { status: 'lost' });
      // In observe mode the pure machine downgrades this to a non-blocking warning; in block mode it blocks.
      ledger.transitionJobStep(origin, jobId, stepId, { type: 'session_lost', role: 'evaluator', ...(turn.error ? { detail: turn.error } : {}) });
      await adapter.flush?.();
      return;
    }
    if (turn.status === 'failed') {
      ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_error', stage: 'rubric', detail: turn.error ?? 'evaluator turn failed' });
      await adapter.flush?.();
      return;
    }
    ledger.updateCompanionSession(origin, jobId, 'evaluator', { status: 'active',
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}), ...(turn.backendRunRef ? { backendRunRef: turn.backendRunRef } : {}),
      ...(turn.usage ? { usage: turn.usage } : {}) });
    const parsed = parseEvaluatorScore(turn.outputText ?? '');
    if (!parsed.ok) {
      ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_error', stage: 'rubric', detail: parsed.reason ?? '无法解析评分结果' });
      await adapter.flush?.();
      return;
    }
    const enforcement = step.gates.rubric?.enforcement ?? 'observe';
    const threshold = step.gates.rubric?.threshold;
    let pass: boolean;
    if (enforcement === 'block') {
      // A block-mode rubric must be provable. A model's self-reported `pass:true` cannot override a threshold.
      if (threshold !== undefined) {
        if (typeof parsed.score !== 'number' || !Number.isFinite(parsed.score)) {
          ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_error', stage: 'rubric', detail: `block rubric threshold=${threshold} 要求有限数字 score，收到 ${JSON.stringify(parsed.score)}` });
          await adapter.flush?.();
          return;
        }
        pass = parsed.score >= threshold && parsed.pass !== false;
      } else {
        if (typeof parsed.pass !== 'boolean') {
          ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_error', stage: 'rubric', detail: 'block rubric 未配置 threshold 时要求布尔 pass，score-only 结果不足以判定通过' });
          await adapter.flush?.();
          return;
        }
        pass = parsed.pass;
      }
    } else {
      // observe: never blocks. Prefer a numeric threshold when configured, else the model's own pass.
      pass = parsed.pass ?? (threshold !== undefined ? (typeof parsed.score === 'number' && parsed.score >= threshold) : true);
    }
    if (pass) ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_pass', stage: 'rubric' });
    else ledger.transitionJobStep(origin, jobId, stepId, { type: 'gate_bounce', stage: 'rubric', note: `rubric score ${parsed.score ?? '(未给出)'} 未达标` });
    await adapter.flush?.();
    return;
  }
  throw new Error(`Step '${stepId}' is checking with no gate stage`);
}

function writeChecklistItems(ledger: JobLedger, origin: string, jobId: string, stepId: string, summary: string): void {
  try { ledger.ticket(origin, jobId); } catch { return; }
  ledger.changeTicket(origin, jobId, ticket => {
    const target = ticket!;
    const id = `Q-${stepId}-${target.items.length + 1}`;
    target.items.push({ id, source: 'qa', raisedInRound: target.round, severity: 'must', where: stepId,
      problem: summary, suggestion: '按 Checklist 复审意见修改本步', state: 'open',
      log: [{ round: target.round, by: 'qa', action: 'raised', note: summary.slice(0, 200) }], stepId });
    return { ticket: target, changes: [{ type: 'ticket.item_raised', data: { actor: 'qa', round: target.round, itemId: id, source: 'qa',
      severity: 'must', where: stepId, problem: summary.slice(0, 2000), stepId } }] };
  });
}

// -------------------------------------------------------------------------------------------------
// Human-gate / recovery / rollback drivers
// -------------------------------------------------------------------------------------------------

export interface StepDecision {
  action: 'approve' | 'request_changes' | 'cancel';
  decidedBy: StepDecider;
  resultRevision?: string;
  resultDigest?: string;
  note?: string;
}

/** Apply a human-gate decision and resume driving (`approve`/`request_changes` continue the funnel). */
export async function decideStepApproval(
  ledger: JobLedger, adapter: StepDriverAdapter, origin: string, jobId: string, stepId: string, decision: StepDecision,
): Promise<void> {
  if (decision.action === 'approve') {
    if (!decision.resultRevision || !decision.resultDigest) throw new Error('approve requires resultRevision and resultDigest');
    ledger.transitionJobStep(origin, jobId, stepId, { type: 'approve', decidedBy: decision.decidedBy,
      resultRevision: decision.resultRevision, resultDigest: decision.resultDigest, ...(decision.note ? { note: decision.note } : {}) });
  } else if (decision.action === 'request_changes') {
    if (!decision.note?.trim()) throw new Error('request_changes requires a non-empty note');
    ledger.transitionJobStep(origin, jobId, stepId, { type: 'request_changes', decidedBy: decision.decidedBy, note: decision.note });
  } else {
    ledger.transitionJobStep(origin, jobId, stepId, { type: 'cancel', ...(decision.note ? { note: decision.note } : {}) });
  }
  await adapter.flush?.();
  if (decision.action !== 'cancel') await advanceStepJob(ledger, adapter, origin, jobId);
}

export interface StepRecovery {
  action: 'retry' | 'reset_session' | 'takeover_pass';
  decidedBy: StepDecider;
  role?: CompanionSessionRole;
  resultRevision?: string;
  resultDigest?: string;
  frozenArtifacts?: FrozenStepArtifact[];
  note?: string;
}

/** Apply one of the three blocked-step recovery actions (§6.3) and resume driving. */
export async function recoverBlockedStep(
  ledger: JobLedger, adapter: StepDriverAdapter, origin: string, jobId: string, stepId: string, recovery: StepRecovery,
): Promise<void> {
  if (recovery.action === 'retry') {
    ledger.transitionJobStep(origin, jobId, stepId, { type: 'recover_retry', ...(recovery.note ? { note: recovery.note } : {}) });
  } else if (recovery.action === 'reset_session') {
    const transition = ledger.transitionJobStep(origin, jobId, stepId, { type: 'recover_reset_session', ...(recovery.role ? { role: recovery.role } : {}), ...(recovery.note ? { note: recovery.note } : {}) });
    const role = transition.resetSessionRole ?? recovery.role;
    if (role) {
      const job = ledger.get(origin, jobId);
      const current = job.sessions?.[role];
      // Reset ONLY the disconnected companion session; every healthy slot keeps its sessionId/backendRunRef.
      // Clear the stale sessionId AND backendRunRef (and target snapshot) so the next turn opens a genuinely
      // new session instead of resuming the dead context.
      ledger.updateCompanionSession(origin, jobId, role, { status: 'idle', sessionId: undefined, backendRunRef: undefined, targetSnapshot: undefined, resetCount: (current?.resetCount ?? 0) + 1 });
    }
  } else {
    if (!recovery.resultRevision || !recovery.resultDigest) throw new Error('takeover_pass requires resultRevision and resultDigest');
    if (!recovery.frozenArtifacts?.length) throw new Error('takeover_pass requires frozenArtifacts');
    ledger.transitionJobStep(origin, jobId, stepId, { type: 'recover_takeover_pass', decidedBy: recovery.decidedBy,
      resultRevision: recovery.resultRevision, resultDigest: recovery.resultDigest, frozenArtifacts: recovery.frozenArtifacts,
      ...(recovery.note ? { note: recovery.note } : {}) });
  }
  await adapter.flush?.();
  await advanceStepJob(ledger, adapter, origin, jobId);
}

/** Roll back to an earlier step (person only) and resume driving the target step. */
export async function rollbackStepTo(
  ledger: JobLedger, adapter: StepDriverAdapter, origin: string, jobId: string, stepId: string, decidedBy: StepDecider, note?: string,
): Promise<void> {
  if (!decidedBy || decidedBy.kind !== 'person') {
    throw new TicketError('rollback_to_step 仅允许人（person）在工作台页面发起', 'forbidden');
  }
  ledger.transitionJobStep(origin, jobId, stepId, { type: 'rollback_to_step', decidedBy, ...(note ? { note } : {}) });
  await adapter.flush?.();
  await advanceStepJob(ledger, adapter, origin, jobId);
}
