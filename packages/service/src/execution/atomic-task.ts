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
 */
export const atomicTaskReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  atomicTaskId: text(128).optional(),
  taskId: text(128).optional(),
  ok: z.boolean(),
  checks: z.array(receiptCheckSchema).max(50),
  rubric: receiptRubricSchema.optional(),
}).strict()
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
