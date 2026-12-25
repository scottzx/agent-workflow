/**
 * Async Goal & Progressive Todo v1 (PR-B) — the DETERMINISTIC vertical compiler.
 *
 * One ordered `TodoItem[]` compiles to one linear `StepWorkflow`, so a supervisor never has to author a
 * workflow by hand at dispatch time and the remote executor only ever sees the CURRENT step.
 *
 * Design: `docs/design/async-goal-and-progressive-todo-20261210.md` (§3.5, §5.1–§5.3, §5.5, §7.3).
 *
 * Non-negotiable invariants encoded here:
 *   - **Deterministic, linear, ordered.** Step k depends on exactly step k-1; stepId is
 *     `todo-<todoId>` (stable hash only when the raw id would exceed the step-id limit). The same input
 *     always compiles to the same workflow.
 *   - **Explicit booleans only.** Every step emits `gates.humanGate` as an explicit `true`/`false`
 *     (`input.gates.humanGate ?? advancePolicy === 'person'`). The workflow compiler and
 *     `normalizeGates()` both default an omitted value to `true`, so relying on the omission would
 *     silently gate every Todo step behind a person.
 *   - **Whole-batch atomic pre-freeze.** Every `atomicTaskId` is loaded with `loadAtomicTaskSpec()`
 *     against the ONE Job-level cwd BEFORE `ledger.prepare`, so a bad package fails the whole batch
 *     with zero Jobs and zero Attempts; the freeze (never the id) is what the step carries forward.
 *   - **Nothing about a later step leaks.** The compiler only produces the workflow bytes; the prompt
 *     builder discloses one step at a time from the frozen declaration.
 */
import {
  AsyncTodoError, atomicTaskScriptCheckId, normalizeTodoGates, todoItemInputSchema, todoStepId,
  type TodoAcceptanceSpec, type TodoItemInput,
} from './async-todo.js';
import { loadAtomicTaskSpec, type AtomicTaskFreeze } from './atomic-task.js';
import type { StepDefinition, StepGatesConfig, StepRecord, StepSubmitMode } from './step-orchestration.js';
import type { TodoAdvancePolicy } from './async-todo.js';
import { stepWorkflowSchema, type StepWorkflow, type StepWorkflowStep } from '../rsi/engine.js';

/** A queue is 1..50 items on the private path (§7.3 acceptance: N=1..50 deterministic compilation). */
export const MAX_QUEUE_TODOS = 50;

/** One compiled queue item: the frozen contract plus the native step it produced. */
export interface CompiledTodoContract {
  todoId: string;
  stepId: string;
  title: string;
  /** The raw Todo goal (the plan keeps it verbatim). */
  goal: string;
  /** The composed per-step disclosure body: goal + verifiable criteria (+ frozen package facts). */
  stepGoal: string;
  input: TodoItemInput;
  acceptance: TodoAcceptanceSpec;
  gates: StepGatesConfig;
  submitMode: StepSubmitMode;
  atomicTaskId?: string;
  atomicTaskFreeze?: AtomicTaskFreeze;
}

export interface CompiledAsyncTodoQueue {
  workflow: StepWorkflow;
  todos: CompiledTodoContract[];
  /** The canonical Job-level cwd every atomic package was loaded from (absent without atomic tasks). */
  atomicTaskCwd?: string;
  /** `atomicTaskId -> freeze digest`, for the prepare receipt / audit trail. */
  freezeDigests: Record<string, string>;
}

export interface CompileQueueOptions {
  /**
   * The step this batch's first item must depend on. Omitted on the initial compile (first step has no
   * dependency); set to the current locked tail's predecessor when appending at runtime (§5.5).
   */
  previousStepId?: string;
  /** Session slots inherited by a runtime append (the job already owns them on the initial compile). */
  sessions?: StepWorkflow['sessions'];
  /** The pre-frozen atomic packages, keyed by id (see {@link prefreezeAtomicTaskPackages}). */
  freezes?: ReadonlyMap<string, AtomicTaskFreeze>;
  /** The canonical Job-level cwd the atomic packages were loaded from (echoed for the prepare receipt). */
  cwd?: string;
}

function fail(message: string): never {
  throw new AsyncTodoError('invalid', message);
}

/**
 * Parse and normalize one ordered queue batch.
 *
 * A vertical queue requires a stable caller-declared `todoId` per item (the step id and every later
 * review/acceptance reference are derived from it, and the batch is frozen before `ledger.prepare`
 * could issue one). Dependencies are validated as a DAG AND against the declared order: the compiled
 * chain is linear, so an item may only depend on items that come before it.
 */
export function normalizeQueueTodoInputs(raws: readonly unknown[], options: { minItems?: number } = {}): TodoItemInput[] {
  if (!Array.isArray(raws) || raws.length === 0) fail('A vertical Async Todo queue requires at least one item');
  const minItems = options.minItems ?? 1;
  if (raws.length < minItems) fail(`A vertical Async Todo queue requires at least ${minItems} items`);
  if (raws.length > MAX_QUEUE_TODOS) fail(`A vertical Async Todo queue accepts at most ${MAX_QUEUE_TODOS} items`);
  const parsed: TodoItemInput[] = raws.map((raw, index) => {
    const result = todoItemInputSchema.safeParse(raw);
    if (!result.success) {
      fail(`todo item ${index}: ${result.error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ')}`);
    }
    if (!result.data.todoId) fail(`todo item ${index} requires an explicit stable todoId for a vertical queue`);
    return result.data;
  });
  const seen = new Set<string>();
  parsed.forEach((todo, index) => {
    if (seen.has(todo.todoId!)) fail(`Duplicate todoId in one queue: ${todo.todoId}`);
    seen.add(todo.todoId!);
    const laterIds = new Set(parsed.slice(index + 1).map(item => item.todoId!));
    for (const dependency of todo.dependsOn) {
      if (dependency === todo.todoId) fail(`Todo ${todo.todoId} cannot depend on itself`);
      if (seen.has(dependency)) continue;
      if (laterIds.has(dependency)) {
        fail(`Todo ${todo.todoId} depends on later item ${dependency}; a vertical queue compiles in the declared order`);
      }
      fail(`Todo ${todo.todoId} depends on unknown todo ${dependency}`);
    }
  });
  return parsed;
}

/** The acceptance contract of one item: explicit when supplied, goal-derived otherwise (§3.5). */
function acceptanceOf(input: TodoItemInput): TodoAcceptanceSpec {
  if (input.acceptance) {
    return {
      criteria: [...input.acceptance.criteria],
      ...(input.acceptance.requiredArtifacts ? { requiredArtifacts: [...input.acceptance.requiredArtifacts] } : {}),
      allowHumanOverride: input.acceptance.allowHumanOverride === true,
    };
  }
  return { criteria: [input.goal.length > 2000 ? input.goal.slice(0, 2000) : input.goal], allowHumanOverride: false };
}

/**
 * Reject a Todo whose explicit gate contract contradicts the package it names. A conflict is refused
 * BEFORE any Job exists — never silently resolved in favour of one side (§5.2 item 9).
 */
function assertAtomicTaskContractConsistent(input: TodoItemInput, freeze: AtomicTaskFreeze): void {
  const declared = input.gates.script;
  if (declared?.checks?.length) {
    fail(`Todo ${input.todoId}: atomic task ${freeze.spec.id} owns its script checks; do not declare gates.script.checks`);
  }
  const rubric = input.gates.rubric;
  if (rubric && freeze.rubric) {
    const declaredDimensions = [...(rubric.dimensions ?? [])].sort();
    const frozenDimensions = freeze.rubric.dimensions.map(dimension => dimension.id).sort();
    const conflicts = (rubric.enforcement !== undefined && rubric.enforcement !== freeze.rubric.enforcement)
      || (rubric.threshold !== undefined && rubric.threshold !== freeze.rubric.threshold)
      || (declaredDimensions.length > 0 && declaredDimensions.join('\u0000') !== frozenDimensions.join('\u0000'));
    if (conflicts) fail(`Todo ${input.todoId}: explicit rubric conflicts with the frozen rubric of atomic task ${freeze.spec.id}`);
  }
  if (!freeze.rubric && rubric) {
    fail(`Todo ${input.todoId}: atomic task ${freeze.spec.id} declares no rubric; an explicit rubric cannot be invented for it`);
  }
}

/** The frozen package's required outputs, which replace any hand-written `requiredArtifacts`. */
function frozenOutputsOf(freeze: AtomicTaskFreeze): string[] {
  return (freeze.spec.outputs ?? [])
    .filter(output => output.path !== undefined && output.required !== false)
    .map(output => output.path!)
    .filter((value, index, all) => all.indexOf(value) === index);
}

/** The native gate config of one compiled step — always with an EXPLICIT boolean `humanGate`. */
function gatesOf(input: TodoItemInput, freeze: AtomicTaskFreeze | undefined): StepGatesConfig {
  const normalized = normalizeTodoGates(input.gates, input.advancePolicy);
  if (!freeze) return normalized;
  const checks = [atomicTaskScriptCheckId(freeze.spec.id)];
  const maxBounces = input.gates.script?.maxBounces;
  return {
    ...normalized,
    script: { checks, ...(maxBounces !== undefined ? { maxBounces } : {}) },
    ...(freeze.rubric
      ? {
        rubric: {
          dimensions: freeze.rubric.dimensions.map(dimension => dimension.id),
          enforcement: freeze.rubric.enforcement,
          threshold: freeze.rubric.threshold,
          ...(input.gates.rubric?.maxBounces !== undefined ? { maxBounces: input.gates.rubric.maxBounces } : {}),
        },
      }
      : {}),
  };
}

/** The composed per-step goal that the progressive-disclosure prompt shows (§5.3). */
function composeStepGoal(input: TodoItemInput, acceptance: TodoAcceptanceSpec, freeze: AtomicTaskFreeze | undefined): string {
  const lines = [input.goal.trim(), '', '【本步验收标准】', ...acceptance.criteria.map(criterion => `- ${criterion}`)];
  if (freeze) {
    lines.push('', `【原子任务】${freeze.spec.id}（冻结 digest=${freeze.digest}）`);
    const outputs = frozenOutputsOf(freeze);
    if (outputs.length) lines.push('【冻结产物】', ...outputs.map(output => `- ${output}`));
    if (acceptance.requiredArtifacts?.length) lines.push('【附加产物】', ...acceptance.requiredArtifacts.map(output => `- ${output}`));
  }
  return lines.join('\n').slice(0, 4000);
}

/**
 * Compile an ordered Todo batch into one linear step workflow.
 *
 * This is pure (no I/O, no ledger): the atomic freezes are supplied by
 * {@link prefreezeAtomicTaskPackages}, which the gateway awaits BEFORE `ledger.prepare`.
 */
export function compileAsyncTodosToStepWorkflow(
  todos: readonly TodoItemInput[],
  options: CompileQueueOptions = {},
): CompiledAsyncTodoQueue {
  const compiled: CompiledTodoContract[] = [];
  const steps: StepWorkflowStep[] = [];
  const freezeDigests: Record<string, string> = {};
  let atomicTaskCwd: string | undefined;
  let previousStepId = options.previousStepId;
  for (const input of todos) {
    const freeze = input.atomicTaskId ? options.freezes?.get(input.atomicTaskId) : undefined;
    if (input.atomicTaskId && !freeze) {
      fail(`Todo ${input.todoId}: atomic task ${input.atomicTaskId} was not pre-frozen before compilation`);
    }
    if (freeze) {
      assertAtomicTaskContractConsistent(input, freeze);
      freezeDigests[freeze.spec.id] = freeze.digest;
      atomicTaskCwd ??= options.cwd;
    }
    const stepId = todoStepId(input.todoId!);
    const acceptance = acceptanceOf(input);
    const gates = gatesOf(input, freeze);
    const stepGoal = composeStepGoal(input, acceptance, freeze);
    const requiredArtifacts = freeze
      ? [...frozenOutputsOf(freeze), ...(acceptance.requiredArtifacts ?? [])].filter((value, index, all) => all.indexOf(value) === index)
      : acceptance.requiredArtifacts;
    const workflowStep: StepWorkflowStep = {
      id: stepId,
      title: input.title,
      ...(previousStepId !== undefined ? { dependsOn: [previousStepId] } : {}),
      submitMode: input.submitMode,
      ...(input.completionPolicy ? { completionPolicy: structuredClone(input.completionPolicy) } : {}),
      goal: stepGoal,
      asyncTodoId: input.todoId!,
      gates: {
        ...(gates.script ? { script: gates.script } : {}),
        ...(gates.checklist ? { checklist: gates.checklist } : {}),
        ...(gates.rubric ? { rubric: gates.rubric } : {}),
        // EXPLICIT: never rely on the omitted-value default of `normalizeGates()` / the compiler.
        humanGate: gates.humanGate,
      },
      ...(requiredArtifacts?.length ? { requiredArtifacts } : {}),
      ...(input.atomicTaskId !== undefined ? { atomicTaskId: input.atomicTaskId } : {}),
      ...(freeze !== undefined ? { atomicTaskFreeze: freeze } : {}),
      ...(acceptance.allowHumanOverride ? { allowHumanOverride: true } : {}),
    };
    steps.push(workflowStep);
    compiled.push({
      todoId: input.todoId!,
      stepId,
      title: input.title,
      goal: input.goal,
      stepGoal,
      input,
      acceptance,
      gates,
      submitMode: input.submitMode,
      ...(input.atomicTaskId !== undefined ? { atomicTaskId: input.atomicTaskId } : {}),
      ...(freeze !== undefined ? { atomicTaskFreeze: freeze } : {}),
    });
    previousStepId = stepId;
  }
  // A runtime tail batch's first step legitimately depends on a step that lives OUTSIDE this batch, so
  // the standalone workflow validation runs on a detached copy; the full chain is re-validated by the
  // ledger mutation (and by `initializeSteps` for the initial compile).
  const validationSteps = options.previousStepId === undefined
    ? steps
    : steps.map((step, index) => {
      if (index !== 0) return step;
      const { dependsOn: _external, ...rest } = step;
      return rest;
    });
  const validated = stepWorkflowSchema.parse({
    schemaVersion: 2,
    ...(options.sessions ? { sessions: options.sessions } : {}),
    steps: validationSteps,
  }) as StepWorkflow;
  const workflow: StepWorkflow = { ...validated, steps };
  return { workflow, todos: compiled, ...(atomicTaskCwd !== undefined ? { atomicTaskCwd } : {}), freezeDigests };
}

/**
 * Pre-freeze EVERY atomic package of one batch, before `ledger.prepare`.
 *
 * All packages are loaded with the SAME Job-level `cwd` (`stepRuntime.cwd`; there is no per-step cwd).
 * Any failure throws and therefore leaves zero Jobs and zero Attempts behind.
 */
export async function prefreezeAtomicTaskPackages(
  todos: readonly TodoItemInput[],
  options: { cwd?: string },
): Promise<Map<string, AtomicTaskFreeze>> {
  const freezes = new Map<string, AtomicTaskFreeze>();
  const ids = [...new Set(todos.map(todo => todo.atomicTaskId).filter((value): value is string => value !== undefined))];
  if (!ids.length) return freezes;
  if (!options.cwd) fail('input.atomicTaskId requires an execution cwd');
  for (const atomicTaskId of ids) {
    try {
      const loaded = await loadAtomicTaskSpec(options.cwd, atomicTaskId);
      freezes.set(atomicTaskId, loaded);
    } catch (error) {
      fail(`atomic task ${atomicTaskId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return freezes;
}

/** Every step definition of a compiled queue, as the pure state machine consumes them. */
export function stepDefinitionsOf(workflow: StepWorkflow): StepDefinition[] {
  return workflow.steps.map(step => ({
    stepId: step.id,
    title: step.title,
    ...(step.dependsOn ? { dependsOn: [...step.dependsOn] } : {}),
    submitMode: step.submitMode,
    ...(step.completionPolicy ? { completionPolicy: structuredClone(step.completionPolicy) } : {}),
    goal: step.goal,
    asyncTodoId: step.asyncTodoId,
    gates: {
      ...(step.gates?.script ? { script: { ...step.gates.script } } : {}),
      ...(step.gates?.checklist ? { checklist: { ...step.gates.checklist } } : {}),
      ...(step.gates?.rubric ? { rubric: { ...step.gates.rubric } } : {}),
      humanGate: step.gates?.humanGate ?? true,
    },
  }));
}

/**
 * Build the `locked` StepRecords of a runtime tail append. They are created exactly like
 * `initializeSteps()` would create a non-first step (attemptCount 0, no startedAt) so the job's
 * ledger state stays a single deterministic projection of its workflow.
 */
export function buildLockedTailRecords(
  workflow: StepWorkflow,
  nowIso: string,
): StepRecord[] {
  return stepDefinitionsOf(workflow).map(definition => ({
    stepId: definition.stepId,
    title: definition.title,
    dependsOn: [...(definition.dependsOn ?? [])],
    submitMode: definition.submitMode ?? 'turn_end',
    gates: definition.gates as StepGatesConfig,
    status: 'locked',
    attemptCount: 0,
    scriptBounceCount: 0,
    qaRevisionCount: 0,
    rubricBounceCount: 0,
    gateReceipts: {},
    ...(definition.goal !== undefined ? { goal: definition.goal } : {}),
    ...(definition.completionPolicy !== undefined ? { completionPolicy: structuredClone(definition.completionPolicy) } : {}),
    ...(definition.asyncTodoId !== undefined ? { asyncTodoId: definition.asyncTodoId } : {}),
    updatedAt: nowIso,
  }));
}

/**
 * Apply one contract change (goal / gates) to a still-locked queue item — the ONLY mutable part of a
 * running queue (§5.5). Returns the new workflow step and the new step record; both must be written in
 * the same ledger mutation.
 */
export function applyQueueContractChange(
  workflowStep: StepWorkflowStep,
  step: StepRecord,
  patch: { goal?: string; gates?: Partial<StepGatesConfig> },
  advancePolicy: TodoAdvancePolicy,
  nowIso: string,
): { workflowStep: StepWorkflowStep; step: StepRecord } {
  // S2: a contract patch goes through the SAME normalization as the initial compile, so the persisted
  // `humanGate` is ALWAYS an explicit boolean — an omitted key must never be written as `undefined`.
  const gates: StepGatesConfig = patch.gates
    ? normalizeTodoGates(patch.gates, advancePolicy)
    : normalizeTodoGates(step.gates, advancePolicy);
  const goal = patch.goal ?? workflowStep.goal;
  return {
    workflowStep: {
      ...workflowStep,
      ...(goal !== undefined ? { goal } : {}),
      gates: {
        ...(gates.script ? { script: gates.script } : {}),
        ...(gates.checklist ? { checklist: gates.checklist } : {}),
        ...(gates.rubric ? { rubric: gates.rubric } : {}),
        humanGate: gates.humanGate,
      },
    },
    step: {
      ...step,
      ...(goal !== undefined ? { goal } : {}),
      gates,
      updatedAt: nowIso,
    },
  };
}
