/**
 * Stage 1 atomic tasks: one task package per directory, validated before anything is dispatched.
 *
 * A package is `<cwd>/.1agents/tasks/<atomicTaskId>/task.json` (plus its `SKILL.md` and, optionally,
 * a rubric file). The gateway reads it at `execution_submit`, FREEZES the parsed spec into the ledger
 * BEFORE dispatch, and afterwards only ever reads that frozen copy: a task that edited its own package
 * mid-round cannot change the gate or the next steps the caller is told about.
 *
 * Three invariants hold here, and they are the reason this module never runs a command:
 *
 * 1. **Pure parsing only.** A receipt is accepted from `resultMetadata.atomicTaskReceipt`, then
 *    `<jobDirectory>/atomic-task-receipt.json` (realpath-checked, <= 64 KiB), then the LAST fenced
 *    JSON block of the final text whose `atomicTaskId`/`taskId` names this task. Nothing is executed.
 * 2. **`suggestedNextSteps` comes from the frozen spec, never from the worker.** A worker receipt
 *    that carries its own `suggestedNextSteps`/`nextSteps` has those keys DROPPED while the known
 *    receipt fields are still validated (see `projectReceipt`), so a forged disclosure is ignored
 *    instead of becoming a disclosure.
 * 3. **No disclosure without a gate pass.** `suggestedNextSteps` is non-empty only when the round is
 *    `completed` AND the parsed receipt says `ok: true`; every other outcome yields `[]`.
 *
 * Path safety mirrors the skill-projection rules: the task directory, its `task.json`, its `skillPath`
 * and its rubric file are all `realpath`-resolved and must stay inside `<cwd>/.1agents/tasks`, so a
 * symlink in (or next to) a package can never widen the read boundary.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/** A task package id: lowercase, no separators, no `..`, no NUL. */
export const ATOMIC_TASK_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
/** Every file this module reads from a task package is bounded to 64 KiB. */
export const ATOMIC_TASK_SPEC_LIMIT = 64 * 1024;
/** Progressive disclosure is capped at three next steps, whatever the package declares. */
export const ATOMIC_TASK_MAX_NEXT_STEPS = 3;
/** The receipt file a worker writes inside its own job directory. */
export const ATOMIC_TASK_RECEIPT_FILE = 'atomic-task-receipt.json';

const text = (max: number) => z.string().trim().min(1).max(max);

/**
 * A path inside the task package: relative, POSIX, no `..`/NUL/backslash. `skillPath` and
 * `gates.rubric.path` both use it, so a package can never name a file outside itself.
 */
const taskRelativePath = z.string().trim().min(1).max(1024)
  .refine(value => !value.includes('\0') && !value.includes('\\'), 'task path cannot contain NUL or a backslash')
  .refine(value => !path.isAbsolute(value) && !/^[a-zA-Z]:/.test(value), 'task path must be relative')
  .refine(value => !value.split('/').includes('..'), 'task path must not escape the task directory');

/** One progressive-disclosure next step, as it is published to the caller. */
export const suggestedNextStepSchema = z.object({
  taskId: text(128),
  when: text(500),
  afterGate: z.literal('pass').default('pass'),
  inputsHint: z.array(text(128)).max(12).optional(),
}).strict();
export type SuggestedNextStep = z.output<typeof suggestedNextStepSchema>;

/**
 * What is actually PUBLISHED. `afterGate` is an authoring-only annotation (the gate is always `pass`,
 * otherwise nothing is published at all), so the disclosure stays exactly `{ taskId, when, inputsHint? }`.
 */
export const publishedNextStepSchema = z.object({
  taskId: text(128),
  when: text(500),
  inputsHint: z.array(text(128)).max(12).optional(),
}).strict();
export type PublishedNextStep = z.output<typeof publishedNextStepSchema>;

/** One declared task port (`inputs`/`outputs`), bounded and closed. */
const atomicTaskPortSchema = z.object({
  name: text(128),
  path: taskRelativePath.optional(),
  required: z.boolean().optional(),
  description: z.string().trim().max(500).optional(),
}).strict();

/**
 * The `task.json` contract. `suggestedNextSteps` and its legacy alias `nextSteps` are both read,
 * but never both at once, and the parsed spec is normalized to `suggestedNextSteps` only.
 */
const atomicTaskSpecObjectSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal('atomic_task'),
  id: text(128),
  version: text(64),
  scope: z.enum(['project', 'shared', 'global']).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  summary: z.string().trim().min(1).max(1000).optional(),
  skillPath: taskRelativePath.default('SKILL.md'),
  designSpecRef: z.string().trim().min(1).max(1024).optional(),
  designTokensRef: z.string().trim().min(1).max(1024).optional(),
  inputs: z.array(atomicTaskPortSchema).max(32).optional(),
  outputs: z.array(atomicTaskPortSchema).max(32).optional(),
  gates: z.object({
    script: z.object({ runner: text(1024), required: z.boolean().optional() }).strict().optional(),
    rubric: z.object({
      path: taskRelativePath,
      enforcement: z.enum(['observe', 'block']).optional(),
      threshold: z.number().min(0).max(1).optional(),
    }).strict().optional(),
  }).strict().optional(),
  evals: z.object({ runner: text(1024) }).strict().optional(),
  suggestedNextSteps: z.array(suggestedNextStepSchema).max(ATOMIC_TASK_MAX_NEXT_STEPS).optional(),
  nextSteps: z.array(suggestedNextStepSchema).max(ATOMIC_TASK_MAX_NEXT_STEPS).optional(),
}).strict();

/**
 * The raw, pre-transform `task.json` document schema. It is exported for `z.toJSONSchema` (the
 * `atomicTaskSpecSchema` below carries a `.transform`, which JSON Schema cannot represent), and it is
 * the exact field contract authoring tooling reads. `.strict()` means unknown keys are rejected.
 */
export const atomicTaskSpecDocumentSchema = atomicTaskSpecObjectSchema;

export const atomicTaskSpecSchema = atomicTaskSpecObjectSchema
  .superRefine((spec, ctx) => {
    if (spec.suggestedNextSteps !== undefined && spec.nextSteps !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['nextSteps'], message: 'declare suggestedNextSteps or nextSteps, not both' });
    }
  })
  .transform(({ nextSteps, ...spec }) => ({
    ...spec,
    ...(nextSteps !== undefined && spec.suggestedNextSteps === undefined ? { suggestedNextSteps: nextSteps } : {}),
  }));
export type AtomicTaskSpec = z.output<typeof atomicTaskSpecSchema>;

/** The rubric summary parsed once, at load time, so a later edit to the file cannot change the gate. */
export const atomicTaskRubricSchema = z.object({
  enforcement: z.enum(['observe', 'block']),
  threshold: z.number().min(0).max(1),
  dimensions: z.array(z.object({ id: text(128), weight: z.number().min(0).max(1) }).strict()).max(64),
}).strict();
export type AtomicTaskRubric = z.output<typeof atomicTaskRubricSchema>;

/**
 * What a `execution_submit` freezes for an atomic task: the parsed spec, the resolved package
 * directory, a provenance digest and the rubric summary. It lives in the attempt input, so both the
 * JSON and the SQLite backends restore it verbatim after a gateway restart.
 */
export const atomicTaskFreezeSchema = z.object({
  spec: atomicTaskSpecSchema,
  taskDir: text(4096),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  rubric: atomicTaskRubricSchema.optional(),
}).strict();
export type AtomicTaskFreeze = z.output<typeof atomicTaskFreezeSchema>;

const receiptCheckSchema = z.object({
  id: text(128),
  ok: z.boolean(),
  detail: z.string().trim().max(1000).default(''),
}).strict();
const receiptRubricSchema = z.object({
  enforcement: z.enum(['observe', 'block']).optional(),
  threshold: z.number().min(0).max(1).optional(),
  score: z.number().min(0).max(1).optional(),
  dimensions: z.array(z.object({
    id: text(128),
    weight: z.number().min(0).max(1),
    score: z.number().min(0).max(1).optional(),
  }).strict()).max(32).optional(),
}).strict();

/**
 * The structured receipt a worker reports. The id may be declared as `atomicTaskId` or (legacy
 * alias) `taskId`; the normalized output always carries `atomicTaskId` only.
 *
 * `atomicTaskReceiptDocumentSchema` is the raw, pre-transform contract exported for `z.toJSONSchema`
 * (JSON Schema cannot represent the `.transform` below).
 */
export const atomicTaskReceiptDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  atomicTaskId: text(128).optional(),
  taskId: text(128).optional(),
  ok: z.boolean(),
  checks: z.array(receiptCheckSchema).max(50),
  rubric: receiptRubricSchema.optional(),
}).strict();

export const atomicTaskReceiptSchema = atomicTaskReceiptDocumentSchema
  .superRefine((receipt, ctx) => {
    if (receipt.atomicTaskId === undefined && receipt.taskId === undefined) {
      ctx.addIssue({ code: 'custom', message: 'atomicTaskReceipt requires atomicTaskId' });
    }
    if (receipt.atomicTaskId !== undefined && receipt.taskId !== undefined && receipt.atomicTaskId !== receipt.taskId) {
      ctx.addIssue({ code: 'custom', path: ['taskId'], message: 'atomicTaskId and taskId disagree' });
    }
  })
  .transform(receipt => ({
    schemaVersion: 1 as const,
    atomicTaskId: receipt.atomicTaskId ?? receipt.taskId!,
    ok: receipt.ok,
    checks: receipt.checks,
    ...(receipt.rubric ? { rubric: receipt.rubric } : {}),
  }));
export type AtomicTaskReceipt = z.output<typeof atomicTaskReceiptSchema>;

/** The gate verdict, as the gateway publishes it next to the receipt. */
export interface AtomicTaskGate { required: boolean; passed: boolean; reason?: string }
export interface AtomicTaskOutcome {
  atomicTaskReceipt?: AtomicTaskReceipt;
  suggestedNextSteps: PublishedNextStep[];
  gate: AtomicTaskGate;
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function assertInside(root: string, candidate: string, label: string): void {
  if (!isPathInside(root, candidate)) throw new Error(`${label} escapes ${root} (symlink escape refused)`);
}

async function requireRealFile(candidate: string, label: string): Promise<{ real: string; size: number }> {
  let real: string;
  try { real = await realpath(candidate); }
  catch { throw new Error(`${label} does not exist: ${candidate}`); }
  const info = await stat(real);
  if (!info.isFile()) throw new Error(`${label} is not a regular file: ${candidate}`);
  if (info.size > ATOMIC_TASK_SPEC_LIMIT) throw new Error(`${label} exceeds ${ATOMIC_TASK_SPEC_LIMIT} bytes`);
  return { real, size: info.size };
}

/** Read one bounded JSON file that must stay inside `root`, after realpath resolution. */
async function readBoundedJson(file: string, root: string, label: string): Promise<{ value: unknown; real: string }> {
  let real: string;
  try { real = await realpath(file); }
  catch { throw new Error(`${label} does not exist: ${file}`); }
  assertInside(root, real, label);
  const info = await stat(real);
  if (!info.isFile()) throw new Error(`${label} is not a regular file: ${file}`);
  if (info.size > ATOMIC_TASK_SPEC_LIMIT) throw new Error(`${label} exceeds ${ATOMIC_TASK_SPEC_LIMIT} bytes`);
  let raw: string;
  try { raw = await readFile(real, 'utf8'); }
  catch { throw new Error(`${label} cannot be read: ${file}`); }
  try { return { value: JSON.parse(raw), real }; }
  catch { throw new Error(`${label} is not valid JSON: ${file}`); }
}

/**
 * Parse the rubric file's summary. Unknown keys are ignored on purpose: a rubric authored by a role
 * may carry presentation metadata, but only weights can influence the published gate summary.
 */
function rubricSummary(value: unknown, rubric: { enforcement?: 'observe' | 'block'; threshold?: number }): AtomicTaskRubric {
  const dimensions: { id: string; weight: number }[] = [];
  const declared = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as { dimensions?: unknown }).dimensions : undefined;
  if (Array.isArray(declared)) {
    for (const entry of declared.slice(0, 64)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const record = entry as { id?: unknown; weight?: unknown };
      if (typeof record.id !== 'string' || !record.id.trim() || record.id.length > 128) continue;
      const weight = typeof record.weight === 'number' && Number.isFinite(record.weight) ? record.weight : 0;
      dimensions.push({ id: record.id.trim(), weight: Math.min(1, Math.max(0, weight)) });
    }
  }
  return {
    enforcement: rubric.enforcement ?? 'observe',
    threshold: rubric.threshold ?? 0.8,
    dimensions,
  };
}

export interface LoadedAtomicTask { spec: AtomicTaskSpec; taskDir: string; rubric?: AtomicTaskRubric; digest: string }

/**
 * Load and fully validate one task package under `<cwdReal>/.1agents/tasks/<atomicTaskId>`.
 *
 * Every failure here happens while the caller is still BEFORE `ledger.prepare`, which is what keeps a
 * bad `input.atomicTaskId` (path escape, symlinked package, missing/oversized/mismatched `task.json`)
 * from ever persisting an attempt, let alone dispatching one.
 */
export async function loadAtomicTaskSpec(cwdReal: string, atomicTaskId: string): Promise<LoadedAtomicTask> {
  if (typeof atomicTaskId !== 'string' || !ATOMIC_TASK_ID_PATTERN.test(atomicTaskId)) {
    throw new Error(`input.atomicTaskId must match ${ATOMIC_TASK_ID_PATTERN} (got ${JSON.stringify(atomicTaskId)})`);
  }
  let cwd: string;
  try { cwd = await realpath(cwdReal); }
  catch { throw new Error(`Atomic task cwd does not exist: ${cwdReal}`); }
  if (!(await stat(cwd)).isDirectory()) throw new Error('Atomic task cwd must point to a directory');
  const tasksRootLexical = path.join(cwd, '.1agents', 'tasks');
  let tasksRoot: string;
  try { tasksRoot = await realpath(tasksRootLexical); }
  catch { throw new Error(`Atomic task root does not exist: ${tasksRootLexical}`); }
  assertInside(cwd, tasksRoot, 'Atomic task root');
  // The task directory itself must resolve inside the tasks root AND keep its declared name: a
  // symlink pointing at another package is not this package.
  const taskDirLexical = path.join(tasksRoot, atomicTaskId);
  let taskDir: string;
  try { taskDir = await realpath(taskDirLexical); }
  catch { throw new Error(`Atomic task package does not exist: ${taskDirLexical}`); }
  assertInside(tasksRoot, taskDir, `Atomic task package ${atomicTaskId}`);
  if (path.basename(taskDir) !== atomicTaskId) {
    throw new Error(`Atomic task package ${atomicTaskId} resolves to a different directory (${path.basename(taskDir)})`);
  }
  if (!(await stat(taskDir)).isDirectory()) throw new Error(`Atomic task package is not a directory: ${taskDirLexical}`);
  const specPath = path.join(taskDir, 'task.json');
  const { value, real: specReal } = await readBoundedJson(specPath, tasksRoot, `Atomic task spec ${atomicTaskId}/task.json`);
  const parsed = atomicTaskSpecSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Atomic task spec ${atomicTaskId}/task.json is invalid: ${parsed.error.issues
      .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ')}`);
  }
  const spec = parsed.data;
  if (spec.id !== atomicTaskId) {
    throw new Error(`Atomic task spec id "${spec.id}" does not match input.atomicTaskId "${atomicTaskId}"`);
  }
  // `skillPath` (default SKILL.md) must exist and stay inside the tasks root.
  const skillReal = await requireRealFile(path.join(taskDir, spec.skillPath), `Atomic task skill file ${atomicTaskId}/${spec.skillPath}`);
  assertInside(tasksRoot, skillReal.real, `Atomic task skill file ${atomicTaskId}/${spec.skillPath}`);
  let rubric: AtomicTaskRubric | undefined;
  if (spec.gates?.rubric) {
    const declared = spec.gates.rubric;
    const { value: rubricValue } = await readBoundedJson(path.join(taskDir, declared.path), tasksRoot,
      `Atomic task rubric ${atomicTaskId}/${declared.path}`);
    rubric = rubricSummary(rubricValue, { ...(declared.enforcement ? { enforcement: declared.enforcement } : {}),
      ...(declared.threshold !== undefined ? { threshold: declared.threshold } : {}) });
  }
  const digest = createHash('sha256')
    .update(JSON.stringify({ spec, rubric: rubric ?? null, specPath: path.posix.join(atomicTaskId, 'task.json') }))
    .digest('hex');
  return { spec, taskDir, ...(rubric ? { rubric } : {}), digest };
}

/** Keep only the known receipt keys, so a forged field (e.g. `suggestedNextSteps`) is neither trusted nor fatal. */
function projectReceipt(value: unknown, atomicTaskId: string): AtomicTaskReceipt | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const known = <T>(keys: readonly string[]): Record<string, T> => Object.fromEntries(keys
    .filter(key => record[key] !== undefined).map(key => [key, record[key] as T]));
  const checks = Array.isArray(record.checks)
    ? record.checks.slice(0, 50).map(check => (check && typeof check === 'object' && !Array.isArray(check))
      ? Object.fromEntries(Object.entries(check as Record<string, unknown>).filter(([key]) => ['id', 'ok', 'detail'].includes(key)))
      : check)
    : record.checks;
  const rawRubric = record.rubric;
  const rubric = rawRubric && typeof rawRubric === 'object' && !Array.isArray(rawRubric)
    ? Object.fromEntries(Object.entries(rawRubric as Record<string, unknown>).filter(([key]) => ['enforcement', 'threshold', 'score', 'dimensions'].includes(key)))
    : rawRubric;
  const parsed = atomicTaskReceiptSchema.safeParse({
    ...known(['schemaVersion', 'atomicTaskId', 'taskId', 'ok']), checks,
    ...(rubric !== undefined ? { rubric } : {}),
  });
  if (!parsed.success) return undefined;
  return parsed.data.atomicTaskId === atomicTaskId ? parsed.data : undefined;
}

/** `<jobDirectory>/atomic-task-receipt.json`, realpath-checked and bounded. Synchronous: read-only, bounded. */
function receiptFromFile(jobDirectory: string | undefined, atomicTaskId: string): AtomicTaskReceipt | undefined {
  if (!jobDirectory) return undefined;
  const candidate = path.join(jobDirectory, ATOMIC_TASK_RECEIPT_FILE);
  try {
    const directory = realpathSync(jobDirectory);
    const file = realpathSync(candidate);
    if (!isPathInside(directory, file)) return undefined;
    if (statSync(file).size > ATOMIC_TASK_SPEC_LIMIT) return undefined;
    return projectReceipt(JSON.parse(readFileSync(file, 'utf8')), atomicTaskId);
  } catch { return undefined; }
}

/** The LAST valid fenced JSON block that names this task; earlier or forged blocks are skipped. */
function receiptFromText(text: string | undefined, atomicTaskId: string): AtomicTaskReceipt | undefined {
  if (typeof text !== 'string' || !text) return undefined;
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(match => match[1] ?? '');
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    if (Buffer.byteLength(block, 'utf8') > ATOMIC_TASK_SPEC_LIMIT) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(block); } catch { continue; }
    const receipt = projectReceipt(parsed, atomicTaskId);
    if (receipt) return receipt;
  }
  return undefined;
}

/**
 * Collect the candidate receipt, in the documented order: result metadata, then the job directory
 * file, then the final text. Pure parsing: no command, no prompt, no worker-supplied step list.
 */
export function collectAtomicTaskReceipt(input: {
  metadata?: unknown; jobDirectory?: string; resultText?: string; atomicTaskId: string;
}): AtomicTaskReceipt | undefined {
  const metadata = input.metadata;
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const fromMetadata = projectReceipt((metadata as { atomicTaskReceipt?: unknown }).atomicTaskReceipt, input.atomicTaskId);
    if (fromMetadata) return fromMetadata;
  }
  return receiptFromFile(input.jobDirectory, input.atomicTaskId)
    ?? receiptFromText(input.resultText, input.atomicTaskId);
}

/**
 * Decide what a finished round may disclose.
 *
 * `suggestedNextSteps` is derived ONLY from the pre-dispatch frozen spec, and only when the round is
 * `completed` AND a valid receipt says `ok: true`. A failure, a missing receipt, or a receipt saying
 * `ok: false` all publish `[]` — progressive disclosure is a gate result, never a worker claim.
 */
export function resolveAtomicTaskOutcome(frozenSpec: AtomicTaskFreeze, executionStatus: string, candidateReceipt: unknown): AtomicTaskOutcome {
  const receipt = projectReceipt(candidateReceipt, frozenSpec.spec.id);
  // Only a declared `gates.script` can demand a receipt: a package that never declared one must not
  // report `required: true`, or every such round would look like a gate that failed for a missing file.
  const required = Boolean(frozenSpec.spec.gates?.script && frozenSpec.spec.gates.script.required !== false);
  const completed = executionStatus === 'completed';
  const passed = completed && receipt?.ok === true;
  const reason = !completed ? `executionStatus=${executionStatus}`
    : !receipt ? 'atomicTaskReceipt missing'
      : receipt.ok !== true ? 'atomicTaskReceipt.ok=false' : undefined;
  const steps = passed
    ? (frozenSpec.spec.suggestedNextSteps ?? []).slice(0, ATOMIC_TASK_MAX_NEXT_STEPS).map(step => ({
      taskId: step.taskId, when: step.when, ...(step.inputsHint ? { inputsHint: step.inputsHint } : {}),
    }))
    : [];
  return {
    ...(receipt ? { atomicTaskReceipt: receipt } : {}),
    suggestedNextSteps: steps,
    gate: { required, passed, ...(reason ? { reason } : {}) },
  };
}

/**
 * The compact prompt section injected into the dispatched message. It names the package, the skill,
 * the receipt contract and the fact that next steps are published by the gateway — never by the
 * worker. Under a read-only sandbox the worker cannot write the file, so the two in-task channels are
 * spelled out as well.
 */
export interface AtomicTaskOutputRootOptions {
  /** Raw caller inputs, used to resolve `{{placeholder}}` roots like `{{output_dir}}` where a value is supplied. */
  rawInputs?: Record<string, unknown>;
}

/** A placeholder-prefixed output root must not produce a path segment that yields absolute/`..`/`.git`/`.1agents`. */
function unsafeOutputRootSegment(segment: string): boolean {
  return segment === '' || segment === '.' || segment === '..' || segment === '.git' || segment === '.1agents';
}

function rootFromPlaceholder(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const resolved = value.trim();
  if (resolved.startsWith('~') || resolved.startsWith('${')) return undefined;
  // Keep it lexical: only a single leading-segment root is admitted, so a `..`/absolute placeholder
  // can never smuggle an escape past `deriveAtomicTaskAllowedOutputRoots`.
  if (resolved.startsWith('\\')) return undefined;
  const segments = resolved.split('/');
  if (segments.includes('..') || segments.includes('')) return undefined;
  if (unsafeOutputRootSegment(segments[0]!)) return undefined;
  return segments[0]!;
}

/**
 * Derive the relative (inside `cwd`) output roots that a task's declared `outputs[].path` admits.
 *
 * A safety net for `artifact-outside-job-directory`: the gateway merges these roots into
 * `resultContract.allowedOutputRoots` so a finished piece of work that legitimately lands next to the
 * job directory (not orphaning an arbitrary artifact) is not refused.
 *
 * Rules:
 * - `articles/{{slug}}.md` derives the single leading segment `articles`.
 * - `{{output_dir}}/{{slug}}.md` tries `rawInputs.output_dir` (and a few common capitalisations) and
 *   keeps only a single safe leading segment; a missing/resolved-unsafe placeholder yields nothing for
 *   that root (fail-closed — never a broad `cwd` grant).
 * - A path whose very first segment is `.`, `..`, `.git` or `.1agents` is dropped.
 * - Absolute paths are never admitted. Results are deduplicated and capped at 32 entries.
 */
export function deriveAtomicTaskAllowedOutputRoots(
  spec: Pick<AtomicTaskSpec, 'outputs'>,
  _cwd: string,
  rawInputs?: AtomicTaskOutputRootOptions['rawInputs'],
): string[] {
  const roots: string[] = [];
  const inputs = rawInputs ?? {};
  const resolveInput = (key: string): unknown => {
    if (typeof inputs === 'object' && inputs !== null && !Array.isArray(inputs) && key in (inputs as Record<string, unknown>)) {
      return (inputs as Record<string, unknown>)[key];
    }
    return undefined;
  };
  for (const output of spec.outputs ?? []) {
    const declared = output.path;
    if (!declared) continue;
    const normalized = declared.split('\\').join('/');
    if (normalized.startsWith('/')) continue;
    const segments = normalized.split('/').filter(segment => segment);
    if (segments.length === 0) continue;
    let first = segments[0]!;
    // A leading placeholder like `{{output_dir}}`: try to resolve it from the raw caller inputs and
    // keep only a single safe result segment relative to `cwd`.
    if (first.startsWith('{{') && first.endsWith('}}')) {
      const key = first.slice(2, -2).trim();
      const value = resolveInput(key);
      const root = rootFromPlaceholder(value);
      if (root === undefined) continue; // fail-closed: no broad grant for an unresolvable placeholder
      first = root;
    }
    if (unsafeOutputRootSegment(first)) continue;
    if (!roots.includes(first)) roots.push(first);
    if (roots.length >= 32) break;
  }
  return roots;
}

const TASK_GATE_PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)\s*\}\}/g;
/** Non-global form used for a plain "still contains a placeholder" test. */
const TASK_GATE_PLACEHOLDER_SINGLE = /\{\{\s*[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*\s*\}\}/;
/** A substituted value that could smuggle a second command/option through tokenisation is refused. */
function taskGateValueSafe(value: string): boolean {
  return !/[;&|$<>()\n\r]/.test(value);
}

/** Parse a runner string into argv, honouring simple double-quoted tokens; never invokes a shell. */
function tokenizeRunner(runner: string): string[] {
  const tokens: string[] = [];
  let buffer = '';
  let quote: string | null = null;
  const flush = () => { if (buffer.length > 0) { tokens.push(buffer); buffer = ''; } };
  for (const char of runner) {
    if (quote) {
      if (char === quote) quote = null;
      else buffer += char;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (/\s/.test(char)) {
      flush();
    } else {
      buffer += char;
    }
  }
  flush();
  return tokens;
}

function lookupTaskGateValue(inputs: unknown, artifacts: unknown, key: string): string | undefined {
  const source = (value: unknown): unknown => {
    if (value && typeof value === 'object' && !Array.isArray(value) && key in (value as Record<string, unknown>)) {
      return (value as Record<string, unknown>)[key];
    }
    return undefined;
  };
  const candidate = source(inputs) ?? source(artifacts);
  return typeof candidate === 'string' && candidate.trim() ? candidate : undefined;
}

/** Context the atomic-task runner needs to build the authoritative `AtomicTaskReceipt`. */
export interface AtomicTaskScriptGateOptions {
  frozenSpec: AtomicTaskFreeze;
  /** The execution working directory the task ran in. */
  cwd: string;
  /** The wrapper job's directory (default receipt location for output/marker placeholder). */
  jobDirectory?: string;
  /** Caller/worker artifacts from the completed round, used to resolve `{{<name>}}` placeholders. */
  artifacts?: unknown;
  /** The `input` of the round, used to resolve `{{<name>}}` placeholders. */
  inputs?: unknown;
  /** The execution status of the round. Only `completed` runs the gate. */
  executionStatus?: string;
  timeoutMs?: number;
}

const TASK_GATE_MAX_BUFFER = 64 * 1024;
const TASK_GATE_TIMEOUT_DEFAULT = 30_000;

/** A runner token that names a script file (rather than a bare command or a CLI flag). */
function looksLikeScriptPath(token: string): boolean {
  return token.startsWith('./') || token.startsWith('../') || token.startsWith('/') || token.includes('/')
    || /\.(?:mjs|cjs|js|ts|tsx|py|sh|bash|zsh|rb|pl|go|rs)$/.test(token);
}

/**
 * Whether a declared `gates.script.runner` is worth executing.
 *
 * A runner that names a package/cwd-relative script which does not exist is a DECLARATIVE gate (the
 * p0 authoring contract allowed one), not a measured one: invoking it would make `node missing.mjs`
 * fail and wrongly override a valid worker receipt. A command-based runner (no script path, e.g.
 * `make check`) is always attempted. A runner that DOES name a real script is executed and its result
 * is authoritative.
 */
export function isAtomicTaskGateRunnable(runner: string | undefined, cwd: string, taskDir?: string): boolean {
  if (runner === undefined || runner.length === 0) return false;
  const tokens = tokenizeRunner(runner);
  let sawScriptPath = false;
  for (const token of tokens) {
    if (!looksLikeScriptPath(token)) continue;
    sawScriptPath = true;
    if (token.includes('{{')) continue; // a placeholder is resolved at run time, not here
    const candidates = [path.resolve(cwd, token), ...(taskDir ? [path.resolve(taskDir, token)] : [])];
    for (const candidate of candidates) {
      try { if (statSync(candidate)) return true; } catch { /* keep trying */ }
    }
  }
  // No script-path token at all → a command gate; attempt it. A path token that resolves nowhere → skip.
  return !sawScriptPath;
}

function taskGateReceipt(atomicTaskId: string, ok: boolean, checks: { id: string; ok: boolean; detail?: string }[]): AtomicTaskReceipt {
  return {
    schemaVersion: 1, atomicTaskId, ok,
    checks: checks.map(check => ({ id: check.id, ok: check.ok, detail: check.detail ?? '' })),
  };
}

/** Every balanced top-level `{…}` block in `text`, string/escape aware so nested objects stay intact. */
function balancedJsonBlocks(text: string): string[] {
  const blocks: string[] = [];
  let depth = 0, start = -1, inString = false, escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') { if (depth === 0) start = index; depth += 1; }
    else if (char === '}') { depth -= 1; if (depth === 0 && start >= 0) { blocks.push(text.slice(start, index + 1)); start = -1; } }
  }
  return blocks;
}

function parseTaskGateReceipt(stdout: string, atomicTaskId: string): AtomicTaskReceipt | undefined {
  if (!stdout) return undefined;
  const blocks = balancedJsonBlocks(stdout);
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    if (Buffer.byteLength(block, 'utf8') > TASK_GATE_MAX_BUFFER) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(block); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    // Standard `atomicTaskReceipt` shape.
    if (record.atomicTaskId !== undefined || record.taskId !== undefined) {
      const parsedReceipt = atomicTaskReceiptSchema.safeParse(record);
      if (parsedReceipt.success) return parsedReceipt.data.atomicTaskId === atomicTaskId ? parsedReceipt.data : undefined;
      continue;
    }
    // `{ gate: 'pass' | 'fail', checks }` shape.
    if (record.gate !== undefined) {
      const passed = record.gate === 'pass' || record.gate === true;
      const checks = Array.isArray(record.checks)
        ? record.checks.slice(0, 50).map(check => {
          const c = check as Record<string, unknown> | null;
          return c && typeof c === 'object'
            ? { id: String(c.id ?? 'gate'), ok: c.ok === true, detail: typeof c.detail === 'string' ? c.detail : '' }
            : { id: 'gate', ok: passed, detail: '' };
        })
        : [{ id: 'gate', ok: passed, detail: '' } as { id: string; ok: boolean; detail: string }];
      return { schemaVersion: 1, atomicTaskId, ok: passed, checks };
    }
  }
  return undefined;
}

/**
 * Post-dispatched trusted execution of a task's `gates.script.runner`. Called by the gateway ONLY when
 * the round reached `completed` AND the frozen spec declares a script gate. The result is the
 * authoritative `AtomicTaskReceipt` and must always win over a worker-authored one.
 *
 * Invariants (fail-closed):
 * - Runs only for `executionStatus === 'completed'`.
 * - Missing a critical placeholder, a non-zero exit code or a timeout all yield `ok: false`.
 * - The runner is never passed through a shell: it is tokenised and invoked with `execFile`.
 */
export function runAtomicTaskScriptGate(options: AtomicTaskScriptGateOptions): AtomicTaskReceipt {
  const taskId = options.frozenSpec.spec.id;
  const gate = options.frozenSpec.spec.gates?.script;
  if (gate?.runner === undefined) return taskGateReceipt(taskId, false, [{ id: 'gate', ok: false, detail: 'gate.script.runner is not declared' }]);
  if (options.executionStatus !== 'completed') {
    return taskGateReceipt(taskId, false, [{ id: 'gate', ok: false, detail: `gate only runs on completed (got ${String(options.executionStatus)})` }]);
  }
  const argv = tokenizeRunner(gate.runner);
  if (argv.length === 0) return taskGateReceipt(taskId, false, [{ id: 'gate', ok: false, detail: 'gate.script.runner is empty' }]);
  const cwd = options.cwd;
  if (!taskGateValueSafe(cwd)) return taskGateReceipt(taskId, false, [{ id: 'gate', ok: false, detail: 'cwd contains unsafe characters' }]);
  const frozenTaskDir = options.frozenSpec.taskDir;
  const taskDir = taskGateValueSafe(frozenTaskDir) ? frozenTaskDir : undefined;
  // Build the placeholder table. Reserved ones come from the verified gateway context; any other
  // `{{<name>}}` is resolved first from the round inputs then from its artifacts. A value that is not
  // a safe simple string is left un-substituted so the fail-closed pass below can reject it.
  const placeholders = new Map<string, string>();
  const setPlaceholder = (name: string, value: string | undefined): void => {
    if (value !== undefined && taskGateValueSafe(value)) placeholders.set(name, value);
  };
  setPlaceholder('cwd', cwd);
  setPlaceholder('job_dir', options.jobDirectory);
  setPlaceholder('task_dir', taskDir);
  const namedPlaceholders = new Set<string>();
  for (const token of argv) {
    TASK_GATE_PLACEHOLDER.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TASK_GATE_PLACEHOLDER.exec(token)) !== null) {
      const name = match[1]!.trim();
      if (!['cwd', 'job_dir', 'task_dir'].includes(name)) namedPlaceholders.add(name);
    }
  }
  for (const name of namedPlaceholders) {
    const value = lookupTaskGateValue(options.inputs, options.artifacts, name);
    if (value !== undefined) setPlaceholder(name, value);
  }
  const resolveToken = (token: string): string => {
    return token.replace(TASK_GATE_PLACEHOLDER, (whole, name: string) => {
      const value = placeholders.get(name.trim());
      return value === undefined ? whole : value;
    });
  };
  const safeArgs: string[] = [];
  let failClosed: string | undefined;
  for (const token of argv) {
    // A raw runner token (no placeholder) is passed through untouched: `execFile` never invokes a shell,
    // so its metacharacters are literal argv. Only a SUBSTITUTED value has to be re-checked, because it
    // came from caller input.
    if (!TASK_GATE_PLACEHOLDER_SINGLE.test(token)) { safeArgs.push(token); continue; }
    const resolved = resolveToken(token);
    if (TASK_GATE_PLACEHOLDER_SINGLE.test(resolved)) {
      failClosed ??= `gate placeholder in "${token}" has no resolvable value`;
      safeArgs.push(token);
      continue;
    }
    if (!taskGateValueSafe(resolved)) {
      failClosed ??= `gate argument is unsafe after substitution`;
      safeArgs.push(token);
      continue;
    }
    safeArgs.push(resolved);
  }
  if (failClosed) return taskGateReceipt(taskId, false, [{ id: 'gate', ok: false, detail: failClosed }]);
  const command = safeArgs[0]!;
  const args = safeArgs.slice(1);
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
  // When the runner references a `./` file that really lives in the frozen task package, run FROM the
  // package so its relative siblings resolve; otherwise run from the task cwd.
  let executionDir = cwd;
  if (taskDir !== undefined && argv.some(token => token.startsWith('./') || token.startsWith('.\\'))) {
    for (const token of argv) {
      const relative = token.startsWith('./') ? token.slice(2) : token.startsWith('.\\') ? token.slice(2) : undefined;
      if (relative === undefined || relative.length === 0) continue;
      try {
        if (statSync(path.resolve(taskDir, relative))) { executionDir = taskDir; break; }
      } catch { /* not under the package; keep cwd */ }
    }
  }
  try {
    // Synchronous on purpose: `update()` runs this exactly once for a completed round BEFORE it renders
    // the terminal notice, and `update()` must stay synchronous for its callers. `execFileSync` never
    // invokes a shell, so argv metacharacters stay literal.
    const stdout = execFileSync(command, args, {
      cwd: executionDir,
      env,
      timeout: options.timeoutMs ?? TASK_GATE_TIMEOUT_DEFAULT,
      maxBuffer: TASK_GATE_MAX_BUFFER,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = parseTaskGateReceipt(typeof stdout === 'string' ? stdout : String(stdout ?? ''), taskId);
    if (parsed) return parsed;
    // No structured receipt: fall back to the exit code (a non-zero exit threw above, so this is exit 0).
    return taskGateReceipt(taskId, true, [{ id: 'gate', ok: true, detail: 'exit 0; runner completed' }]);
  } catch (error) {
    const message = error && typeof error === 'object' && 'message' in error
      ? String((error as { message: unknown }).message) : String(error);
    return taskGateReceipt(taskId, false, [{ id: 'gate', ok: false, detail: message.slice(0, 500) }]);
  }
}

/**
 * The compact prompt section injected into the dispatched message. It names the package, the skill,
 * the receipt contract and the fact that next steps are published by the gateway — never by the
 * worker. Under a read-only sandbox the worker cannot write the file, so the two in-task channels are
 * spelled out as well.
 */
export function atomicTaskInstructions(spec: AtomicTaskSpec, taskDir: string, jobDirectory?: string): string {
  const receiptTarget = jobDirectory ? `${jobDirectory}/${ATOMIC_TASK_RECEIPT_FILE}` : `<任务目录>/${ATOMIC_TASK_RECEIPT_FILE}`;
  const contract = `{"schemaVersion":1,"atomicTaskId":"${spec.id}","ok":true,"checks":[{"id":"<检查项>","ok":true,"detail":"<说明>"}]}`;
  const gate: string[] = [];
  if (spec.gates?.script) gate.push(`脚本 ${spec.gates.script.runner}${spec.gates.script.required === false ? '（可观察）' : '（必需）'}`);
  if (spec.gates?.rubric) gate.push(`评分 rubric ${spec.gates.rubric.enforcement ?? 'observe'}（阈值 ${spec.gates.rubric.threshold ?? 0.8}）`);
  const ports = (label: string, ports?: AtomicTaskSpec['inputs']) => ports?.length
    ? `${label}：${ports.map(port => port.name).join('、')}` : '';
  return [
    `[原子任务] ${spec.id}@${spec.version} · 目录 ${taskDir} · 技能 ${spec.skillPath}`,
    ...(spec.title ? [`标题：${spec.title}`] : []),
    ...(spec.summary ? [`摘要：${spec.summary}`] : []),
    ...(ports('输入', spec.inputs) ? [ports('输入', spec.inputs)] : []),
    ...(ports('输出', spec.outputs) ? [ports('输出', spec.outputs)] : []),
    `按 ${taskDir}/task.json 与本任务技能执行。完成后的结构化回执（必须）：写入 ${receiptTarget}，`
      + `或放进 metadata.1agents.result.atomicTaskReceipt，或在最终答复末尾给出 \`\`\`json 代码块 ${contract}`,
    ...(gate.length ? [`门禁：${gate.join('；')}`] : []),
    '下一步建议由网关依据派单前冻结的规格下发；不要自行声明 suggestedNextSteps/nextSteps。',
  ].join('\n');
}
