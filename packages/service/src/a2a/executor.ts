/** Official A2A executor with durable DSH context bindings and independent turns. */
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { Role, Task, TaskState, Message, type SendMessageRequest } from '@a2a-js/sdk';
import { ContentTypeNotSupportedError, RequestMalformedError, UnsupportedOperationError } from '@a2a-js/sdk/errors';
import { AgentEvent, type AgentExecutor, type ExecutionEventBus, type RequestContext, resolveUserScope } from '@a2a-js/sdk/server';
import { a2aRequestId } from './request-id.js';
import { toSafeError, type SafeError } from '@1agents/acp-service/runtime';
import type { FileA2AStore } from './store.js';
import { type A2ABackend, type A2APrepareInput, type A2ARoleSkills, type A2ARunResult, type A2ATarget } from './types.js';
import { loadRoleSkills } from '../roles/index.js';
import { agentPromptPrefix, readAgentFile } from '../execution/agent-files.js';
import { A2APreflightError, a2aPreflightRequirementsSchema } from './preflight.js';
import { a2aResultContractSchema, A2AResultValidationError, createA2AResultMetadata, saveA2AResultMetadata,
  type A2AHostUsage, type A2AResultContract, type A2AResultMetadata } from './result-metadata.js';
import { CapacityGovernor, CapacityError, type CapacityOptions, type CapacityLease } from '../capacity.js';
import { CapacityQueue } from '../capacity-queue.js';
import { safeErrorCode, safeErrorText } from '../safe-error-summary.js';

const FAILURE_MESSAGES: Record<NonNullable<A2ARunResult['failureReason']>, string> = {
  'missing-final-answer': 'DSH completed the task without a final answer; ACP final-answer metadata contained no final output',
  'empty-turn': 'DSH completed the task with empty output and no tool activity',
  'provider-error-banner': 'Provider returned a standalone error banner instead of completing the task',
  'max-tokens': 'DSH reached the model output token limit',
  forked: 'DSH task turn was closed by a session fork',
  'unsupported-ending': 'DSH returned an unsupported turn ending',
  discarded: 'DSH discarded the queued task before execution',
  disposed: 'DSH session was disposed before the task finished',
  aborted: 'DSH task execution was canceled',
  interrupted: 'DSH task execution was interrupted',
};

const settledStates = new Set<TaskState>([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED,
  TaskState.TASK_STATE_INPUT_REQUIRED,
]);

export interface A2AExecutionOptions {
  /** Trusted host policy. All A2A executions are automatic; request metadata cannot override it. */
  capacity?: CapacityOptions;
  defaultCwd?: string;
  defaultAgentPreset?: string;
  workspaces?: Record<string, string>;
  /** Role profiles are controlled by the execution host; the skills themselves are read from the session's `.agents/skills`. */
  roleSkills?: { profiles: Record<string, string>;
    /** Optional compatibility binding for fresh fixed-preset contexts only. */
    presetRoles?: Record<string, string> };
}

/** Validate trusted host configuration before acquiring a state-directory lease. */
export function validateA2AExecutionOptions(options: A2AExecutionOptions): void {
  new CapacityGovernor(options.capacity);
  const roles = options.roleSkills;
  if (roles === undefined) return;
  if (!roles || typeof roles !== 'object' || !roles.profiles || typeof roles.profiles !== 'object' || Array.isArray(roles.profiles)
      || Object.entries(roles.profiles).some(([id, path]) => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(id)
        || typeof path !== 'string' || !isAbsolute(path) || path.includes('\0'))) throw new Error('Role skills require host-owned absolute profile paths');
  if (roles.presetRoles !== undefined && (!roles.presetRoles || typeof roles.presetRoles !== 'object' || Array.isArray(roles.presetRoles)
      || Object.entries(roles.presetRoles).some(([preset, roleId]) => !preset.trim() || preset.length > 256 || preset.includes('\0')
        || typeof roleId !== 'string' || !Object.hasOwn(roles.profiles, roleId)))) throw new Error('Role preset bindings must reference registered host profiles');
}

class RoleSkillLoadingError extends Error {
  constructor(cause: unknown) { super('Role skills could not be loaded or verified; the model was not started', { cause }); }
}

const sessionFailureCodes = new Set(['SESSION_NOT_FOUND', 'SESSION_DELETED', 'SESSION_CLOSED', 'SESSION_CONFLICT', 'SESSION_ATTACH_IN_PROGRESS', 'MODEL_UNAVAILABLE', 'MODEL_SELECTION_UNSUPPORTED', 'PRESET_UNSUPPORTED', 'UNKNOWN_MODEL_OR_GROUP', 'OPTION_UNAVAILABLE', 'OPTION_KIND_MISMATCH']);
/** Host-authored model/preset failure text only. A mismatch keeps the static sentence and drops whatever else the error carried. */
const MODEL_FAILURE_MESSAGE = /^(?:Unknown model or routing group: [\p{L}\p{N}][\p{L}\p{N}._:/@+-]{0,127}(?:\. Available: [\p{L}\p{N}][\p{L}\p{N}._:/@+-]{0,127}(?:, [\p{L}\p{N}][\p{L}\p{N}._:/@+-]{0,127})*)?|The requested model is not in the DSH model catalog\.|DSH did not select [\p{L}\p{N}][\p{L}\p{N}._:/@+-]{0,127}|Configure the model on the DSH headless profile|provider and model apply only to standard presets|acpOptions apply only to oneagents-acp-\* presets|Only the configured DSH headless composition is supported)$/u;

function modelFailureMessage(error: unknown, code: string | undefined): string | undefined {
  if (code !== 'UNKNOWN_MODEL_OR_GROUP' && code !== 'MODEL_UNAVAILABLE' && code !== 'MODEL_SELECTION_UNSUPPORTED' && code !== 'PRESET_UNSUPPORTED' && code !== 'OPTION_UNAVAILABLE' && code !== 'OPTION_KIND_MISMATCH') return undefined;
  const message = error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
    ? (error as { message: string }).message : '';
  if (code === 'OPTION_UNAVAILABLE' || code === 'OPTION_KIND_MISMATCH') {
    const sanitized = message && !/\p{Cc}/u.test(message) && message.length <= 512 ? safeErrorText(message, 512) : '';
    return sanitized || 'The requested ACP option is not advertised by this agent.';
  }
  if (MODEL_FAILURE_MESSAGE.test(message)) {
    const sanitized = safeErrorText(message, 512);
    if (sanitized) return sanitized;
  }
  if (code === 'UNKNOWN_MODEL_OR_GROUP') return 'Unknown model or routing group.';
  if (code === 'MODEL_SELECTION_UNSUPPORTED') return 'provider and model apply only to standard presets';
  if (code === 'PRESET_UNSUPPORTED') return 'The requested agent preset is not supported by this host.';
  return 'The requested model is not in the DSH model catalog.';
}

function sessionFailureCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  const queue = [error];
  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    const record = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof record.code === 'string' && sessionFailureCodes.has(record.code)) return record.code;
    if (record.code === -32003 || record.message === 'Session was deleted') return 'SESSION_DELETED';
    if (typeof record.message === 'string' && /cwd conflicts|preset conflicts|identity conflicts/.test(record.message)) return 'SESSION_CONFLICT';
    if (record.cause !== undefined) queue.push(record.cause);
  }
  return undefined;
}

async function waitForPreparation(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let abort!: () => void;
  const canceled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { await Promise.race([previous, canceled]); }
  finally { signal.removeEventListener('abort', abort); }
}

/** Validate application metadata before the SDK starts an execution. */
export function parseA2AInput(request: SendMessageRequest, options: A2AExecutionOptions): {
  prompt: string; input: A2APrepareInput; resultContract?: A2AResultContract;
  execution?: { jobId: string; attemptId: string; originSessionId?: string; traceId?: string };
} {
  const message = request.message;
  if (!message?.messageId.trim() || message.role !== Role.ROLE_USER) throw new RequestMalformedError('A user message with messageId is required');
  if (!message.parts.length || message.parts.some(part => part.content?.$case !== 'text' || (part.mediaType && part.mediaType !== 'text/plain'))) {
    throw new ContentTypeNotSupportedError('DSH A2A accepts text/plain parts');
  }
  const prompt = message.parts.map(part => part.content?.value as string).join('\n');
  if (!prompt.trim()) throw new RequestMalformedError('Prompt must contain text');
  const metadata: unknown = request.metadata?.['1agents'];
  if (metadata !== undefined && (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))) throw new RequestMalformedError('metadata.1agents must be an object');
  const value = (metadata ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(value)) if (!['cwd', 'agentPreset', 'workspace', 'preflight', 'resultContract', 'roleId', 'agentFile', 'provider', 'model', 'reasoning', 'execution', 'sandboxMode', 'awaitOptions', 'acpOptions'].includes(key)) throw new RequestMalformedError(`Unknown metadata.1agents field: ${key}`);
  for (const key of ['cwd', 'agentPreset', 'workspace', 'roleId', 'agentFile', 'provider', 'model']) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || !(value[key] as string).trim())) throw new RequestMalformedError(`${key} must be a nonempty string`);
  }
  // A reasoning effort is an opaque catalog id: keep it bounded and reject control characters.
  if (value.reasoning !== undefined && (typeof value.reasoning !== 'string' || !(value.reasoning as string).trim()
      || (value.reasoning as string).length > 64 || /\p{Cc}/u.test(value.reasoning as string))) {
    throw new RequestMalformedError('reasoning must be a nonempty string of at most 64 characters without control characters');
  }
  // A remote caller may only ever narrow its own writes. Any other value — including a widening
  // sandbox name — is rejected before a session is prepared, so it cannot escalate permissions.
  if (value.sandboxMode !== undefined && value.sandboxMode !== 'read-only') {
    throw new RequestMalformedError('metadata.1agents.sandboxMode may only be "read-only"');
  }
  if ((value.provider === undefined) !== (value.model === undefined)) throw new RequestMalformedError('provider and model must be passed together');
  // Fail closed before any session preparation: an orphan reasoning value cannot select a model.
  if (value.reasoning !== undefined && (value.provider === undefined || value.model === undefined)) throw new RequestMalformedError('reasoning requires provider and model');
  if (value.roleId !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value.roleId as string)
      || !options.roleSkills || !Object.hasOwn(options.roleSkills.profiles, value.roleId as string))) throw new RequestMalformedError('Unknown host role');
  if (value.agentFile !== undefined && (!isAbsolute(value.agentFile as string) || (value.agentFile as string).includes('\0')
      )) throw new RequestMalformedError('agentFile must be an absolute path');
  if (value.cwd && value.workspace) throw new RequestMalformedError('Use cwd or workspace, not both');
  let cwd = value.cwd as string | undefined;
  if (value.workspace) {
    cwd = options.workspaces?.[value.workspace as string];
    if (!cwd) throw new RequestMalformedError(`Unknown workspace: ${value.workspace}`);
  }
  if (value.awaitOptions !== undefined && typeof value.awaitOptions !== 'boolean') {
    throw new RequestMalformedError('metadata.1agents.awaitOptions must be a boolean');
  }
  const acpOptions = acpOptionsOf(value.acpOptions);
  if (acpOptions && (value.provider !== undefined || value.model !== undefined || value.reasoning !== undefined)) {
    throw new RequestMalformedError('acpOptions cannot be combined with provider/model/reasoning');
  }
  const preflight = value.preflight === undefined ? undefined : a2aPreflightRequirementsSchema.safeParse(value.preflight);
  if (preflight && !preflight.success) throw new RequestMalformedError('Invalid preflight requirements');
  const resultContract = value.resultContract === undefined ? undefined : a2aResultContractSchema.safeParse(value.resultContract);
  if (resultContract && !resultContract.success) throw new RequestMalformedError('Invalid result contract');
  const execution = executionOf(value.execution);
  return { prompt, input: { cwd, agentPreset: value.agentPreset as string | undefined,
    ...(preflight?.success ? { preflight: preflight.data } : {}),
    ...(value.roleId ? { roleId: value.roleId as string } : {}),
    ...(value.agentFile ? { agentFile: value.agentFile as string } : {}),
    ...(value.provider ? { provider: value.provider as string, model: value.model as string } : {}),
    ...(value.reasoning ? { reasoning: value.reasoning as string } : {}),
    ...(value.sandboxMode === 'read-only' ? { sandboxMode: 'read-only' as const } : {}),
    ...(value.awaitOptions === true ? { awaitOptions: true } : {}),
    ...(acpOptions ? { acpOptions } : {}) },
    ...(resultContract?.success ? { resultContract: resultContract.data } : {}),
    ...(execution ? { execution } : {}) };
}

function acpOptionsOf(value: unknown): A2APrepareInput['acpOptions'] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RequestMalformedError('acpOptions must be an object');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (key !== 'modeId' && key !== 'options') throw new RequestMalformedError(`Unknown metadata.1agents.acpOptions field: ${key}`);
  let modeId: string | undefined;
  if (record.modeId !== undefined) {
    if (typeof record.modeId !== 'string' || !record.modeId.trim() || record.modeId.length > 128 || /\p{Cc}/u.test(record.modeId)) {
      throw new RequestMalformedError('acpOptions.modeId must be a nonempty string of at most 128 characters without control characters');
    }
    modeId = record.modeId.trim();
  }
  let options: { id: string; value: string }[] | undefined;
  if (record.options !== undefined) {
    if (!Array.isArray(record.options) || record.options.length > 32) throw new RequestMalformedError('acpOptions.options must be an array of at most 32 items');
    options = record.options.map((entry, idx) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new RequestMalformedError(`acpOptions.options[${idx}] must be an object`);
      const item = entry as Record<string, unknown>;
      for (const k of Object.keys(item)) if (k !== 'id' && k !== 'value') throw new RequestMalformedError(`Unknown acpOptions.options[${idx}] field: ${k}`);
      if (typeof item.id !== 'string' || !item.id.trim() || item.id.length > 128 || /\p{Cc}/u.test(item.id)) {
        throw new RequestMalformedError(`acpOptions.options[${idx}].id must be a nonempty string`);
      }
      if (typeof item.value !== 'string' || !item.value.trim() || item.value.length > 256 || /\p{Cc}/u.test(item.value)) {
        throw new RequestMalformedError(`acpOptions.options[${idx}].value must be a nonempty string`);
      }
      return { id: item.id.trim(), value: item.value.trim() };
    });
  }
  return { ...(modeId ? { modeId } : {}), ...(options ? { options } : {}) };
}

function executionOf(value: unknown): { jobId: string; attemptId: string; originSessionId?: string; traceId?: string } | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RequestMalformedError('execution must be an object');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'jobId' && key !== 'attemptId' && key !== 'originSessionId' && key !== 'traceId') {
      throw new RequestMalformedError(`Unknown metadata.1agents.execution field: ${key}`);
    }
  }
  for (const key of ['jobId', 'attemptId'] as const) {
    const item = record[key];
    if (typeof item !== 'string' || !item.trim() || item.length > 512 || item.includes('\0')) throw new RequestMalformedError(`execution.${key} must be a nonempty string`);
  }
  for (const key of ['originSessionId', 'traceId'] as const) {
    const item = record[key];
    if (item !== undefined && (typeof item !== 'string' || !item.trim() || item.length > 512 || item.includes('\0'))) {
      throw new RequestMalformedError(`execution.${key} must be a nonempty string`);
    }
  }
  return {
    jobId: (record.jobId as string).trim(),
    attemptId: (record.attemptId as string).trim(),
    ...(typeof record.originSessionId === 'string' ? { originSessionId: record.originSessionId.trim() } : {}),
    ...(typeof record.traceId === 'string' ? { traceId: record.traceId.trim() } : {}),
  };
}

/** SDK owns the execution lifetime; an HTTP disconnect never aborts this signal. */
export class A2ASessionExecutor implements AgentExecutor {
  private readonly capacity: CapacityQueue;
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private readonly awaitingInput = new Map<string, { contextId: string; target: A2ATarget; result: A2AResultMetadata; execution?: { jobId: string; attemptId: string } }>();
  private readonly preparing = new Map<string, Promise<void>>();
  private stopped = false;
  constructor(private readonly backend: A2ABackend, private readonly store: FileA2AStore, private readonly options: A2AExecutionOptions) {
    validateA2AExecutionOptions(options);
    this.capacity = new CapacityQueue(options.capacity);
  }

  private roleIdFor(input: A2APrepareInput, saved: A2ATarget | undefined): string | undefined {
    if (input.roleId) return input.roleId;
    // Existing contexts keep their original typed or untyped identity even if
    // the host later adds or changes preset-to-role compatibility bindings.
    if (saved) return saved.roleId;
    const preset = input.agentPreset ?? this.options.defaultAgentPreset, bindings = this.options.roleSkills?.presetRoles;
    return preset && bindings && Object.hasOwn(bindings, preset) ? bindings[preset] : undefined;
  }

  private async roleFor(input: A2APrepareInput, saved: A2ATarget | undefined): Promise<{ roleId: string; summary: A2ARoleSkills; promptPrefix: string } | undefined> {
    const roleId = this.roleIdFor(input, saved);
    if (!roleId) return undefined;
    if (saved && (!saved.roleSkills || saved.roleId !== roleId)) throw new Error('An existing context cannot change its role');
    const configuration = this.options.roleSkills;
    if (!configuration || !Object.hasOwn(configuration.profiles, roleId)) throw new Error('The saved role is no longer configured on this host');
    const cwd = input.cwd ?? saved?.cwd ?? this.options.defaultCwd;
    if (!cwd) throw new Error('A role needs a working directory that holds its skills');
    // Skills are read from the working directory as they are; a continuation sees the current files, not a pinned copy.
    const loaded = await loadRoleSkills({ profilePath: configuration.profiles[roleId], cwd });
    const summary: A2ARoleSkills = { roleId: loaded.roleId, roleVersion: loaded.roleVersion, roleDirectory: loaded.roleDirectory,
      ...(loaded.entryGuidePath ? { entryGuidePath: loaded.entryGuidePath } : {}),
      skills: loaded.skills.map(({ key, name, directory, guidePath }) => ({ key, name, directory, guidePath })) };
    if (Buffer.byteLength(loaded.instructions) > 65536) throw new Error('Role instructions exceed the host prompt budget');
    const guides = summary.skills.map(skill => `- ${skill.key}: ${skill.guidePath}`).join('\n');
    return { roleId, summary, promptPrefix: `宿主已加载角色 ${roleId}。本会话工作目录 ${cwd} 的 .agents/skills 提供下列技能，先读取适用指南及其配套资源；不要重新检索或安装技能。\n${guides}\n${loaded.instructions}\n\n上游任务：\n` };
  }

  isRunning(taskId: string): boolean { return this.active.has(taskId); }

  /** A person took the session over: the pending question is no longer answered through A2A. */
  async releaseInput(taskId: string): Promise<void> {
    const pending = this.awaitingInput.get(taskId);
    this.awaitingInput.delete(taskId);
    if (pending?.execution) {
      try { await this.backend.onJobTerminal?.(pending.execution.jobId, 'completed', 'a2a_input_released'); } catch { /* fail-open */ }
    }
  }

  async execute(context: RequestContext, bus: ExecutionEventBus): Promise<void> {
    if (this.stopped) throw new UnsupportedOperationError('A2A host is stopping');
    if (this.active.has(context.taskId)) throw new UnsupportedOperationError('This task already has an active execution');
    const controller = new AbortController();
    this.awaitingInput.delete(context.taskId);
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    this.active.set(context.taskId, { controller, done });
    let published = false;
    let settled = false;
    let target: A2ATarget | undefined;
    let returnedError: SafeError | undefined;
    let returnedFailureMessage: string | undefined;
    const startedAt = new Date().toISOString();
    let resultContract: A2AResultContract | undefined;
    let resultMetadata: A2AResultMetadata | undefined;
    let executionMeta: { jobId: string; attemptId: string; originSessionId?: string; traceId?: string } | undefined;
    /**
     * The host's authoritative usage for this turn, once resolved (PR-T2 S4, hardened in PR-T4 M2).
     *
     * It is assigned the instant `backend.run` returns, from the DIRECT `A2ARunResult.usage` field, and
     * then refreshed from whatever the first metadata build resolved. Both steps matter:
     *
     *   - `createA2AResultMetadata` takes and CONSUMES the recorded hand-off slot, so after the first
     *     build the value lives only here;
     *   - the build can also throw by itself (an `A2AResultValidationError` from artifact or preflight
     *     checks). Assigning before the build is what keeps the sample alive through that failure.
     *
     * Any rebuild — the catch branch below, or a retry — must pass it back explicitly, or a measurement
     * the host really reported would be silently lost.
     */
    let hostUsage: A2AHostUsage | undefined;
    let capacityLease: CapacityLease | undefined;
    let capacityFailure: CapacityError | undefined;
    // DSH deduplicates prompts by rpcId across the whole session. A Task can
    // have several input-required turns, each with its own message identity.
    const requestId = a2aRequestId(context.taskId, context.userMessage.messageId);
    const status = (state: TaskState, text?: string, error?: SafeError, capacity?: { code: 'CAPACITY_PENDING'; position: number; waitedMs: number }, slots?: { taskSlot: { limit: number; used: number }; processSlot: { limit: number; used: number; headWaitMs: number } }): void => {
      if (settledStates.has(state)) settled = true;
      bus.publish(AgentEvent.statusUpdate({ taskId: context.taskId, contextId: context.contextId,
        status: { state, timestamp: new Date().toISOString(), message: text ? Message.fromJSON({
          messageId: randomUUID(), role: 'ROLE_AGENT', contextId: context.contextId, taskId: context.taskId, parts: [{ text }],
        }) : undefined }, metadata: target || error || resultMetadata || capacity || slots || executionMeta ? { '1agents': {
          ...target, ...(executionMeta ? { execution: executionMeta } : {}),
          ...(resultMetadata ? { result: resultMetadata } : {}), ...(error ? { error } : {}),
          ...(capacity ? { capacity } : {}),
          ...(slots ? { taskSlot: slots.taskSlot, processSlot: slots.processSlot } : {}),
        } } : undefined }));
    };
    const submitted = (text?: string): void => {
      if (published) return;
      const task = Task.fromJSON({ ...Task.toJSON(context.task ?? Task.fromJSON({ id: context.taskId, contextId: context.contextId })) as object,
        status: { state: 'TASK_STATE_SUBMITTED', timestamp: new Date().toISOString(),
          ...(text ? { message: { messageId: randomUUID(), role: 'ROLE_AGENT', contextId: context.contextId,
            taskId: context.taskId, parts: [{ text }] } } : {}) },
        metadata: { ...context.task?.metadata, '1agents': { ...(target ?? {}), ...(executionMeta ? { execution: executionMeta } : {}) } } });
      bus.publish(AgentEvent.task(task));
      published = true;
    };
    const pendingCapacity = (): void => {
      const message = 'Pending: waiting in FIFO order for device memory and ACP capacity.';
      submitted(message);
      status(TaskState.TASK_STATE_SUBMITTED, message);
    };
    const acquireCapacity = (signal = controller.signal) => this.capacity.acquire({ kind: 'task', source: 'automatic', id: requestId }, {
      signal, onPending: pendingCapacity,
    });
    const beforeStart = async (hostSignal?: AbortSignal): Promise<void> => {
      const signal = hostSignal ? AbortSignal.any([controller.signal, hostSignal]) : controller.signal;
      for (;;) {
        signal.throwIfAborted();
        try { await capacityLease!.recheck(); break; }
        catch (error) {
          if (!(error instanceof CapacityError)) throw error;
          await capacityLease!.release();
          capacityLease = undefined;
          pendingCapacity();
          capacityLease = await acquireCapacity(signal);
        }
      }
      signal.throwIfAborted();
      // ACP process admission is still ahead of this call. Stay submitted until the slot is held.
      if (!target?.agentPreset?.startsWith('oneagents-acp-')) status(TaskState.TASK_STATE_WORKING);
    };
    try {
      const parsed = parseA2AInput(context.request, this.options);
      const { prompt, input } = parsed;
      executionMeta = parsed.execution;
      resultContract = parsed.resultContract;
      // Only role loading needs early admission for potentially cold packages.
      // Ordinary clients retain the first Task's prepared session metadata.
      if (this.roleIdFor(input, this.store.loadTarget(context.contextId, context.context))) submitted();
      const key = JSON.stringify([context.context.tenant ?? '', resolveUserScope(context.context), context.contextId]);
      if (this.preparing.has(key)) {
        const message = 'Pending: waiting for an earlier task to prepare this session.';
        submitted(message);
        status(TaskState.TASK_STATE_SUBMITTED, message);
      }
      const previous = this.preparing.get(key) ?? Promise.resolve();
      let promptPrefix = '';
      let unlock!: () => void;
      const lock = new Promise<void>(resolve => { unlock = resolve; });
      // A canceled waiter must not let later requests bypass its still-pending predecessor.
      const tail = previous.then(() => lock);
      this.preparing.set(key, tail);
      void tail.then(() => { if (this.preparing.get(key) === tail) this.preparing.delete(key); });
      try {
        await waitForPreparation(previous, controller.signal);
        controller.signal.throwIfAborted();
        const saved = this.store.loadTarget(context.contextId, context.context);
        if (saved?.state === 'deleted') throw Object.assign(new Error('Session was deleted'), { code: 'SESSION_DELETED' });
        if (saved?.roleSkills) submitted();
        let role;
        try { role = await this.roleFor(input, saved); }
        catch (error) { throw new RoleSkillLoadingError(error); }
        controller.signal.throwIfAborted();
        const agentPreset = input.agentPreset ?? saved?.agentPreset ?? this.options.defaultAgentPreset;
        // ACP Agents publish their own model options through session/set_config_option.
        if (input.provider && agentPreset?.startsWith('oneagents-acp-')) throw Object.assign(new Error('provider and model apply only to standard presets'), { code: 'MODEL_SELECTION_UNSUPPORTED' });
        if (input.acpOptions && !agentPreset?.startsWith('oneagents-acp-')) throw Object.assign(new Error('acpOptions apply only to oneagents-acp-* presets'), { code: 'OPTION_KIND_MISMATCH' });
        // ACP session preparation can wait in backend admission; publish early submission so
        // returnImmediately callers do not block on prepare(), without falsely claiming a queue wait.
        if (agentPreset?.startsWith('oneagents-acp-')) submitted();
        // Acquire only after context/role waits, immediately before session creation.
        capacityLease = await acquireCapacity();
        controller.signal.throwIfAborted();
        target = await this.backend.prepare({ sessionId: saved?.sessionId,
          cwd: input.cwd ?? saved?.cwd ?? this.options.defaultCwd,
          agentPreset,
          ...(input.preflight ? { preflight: input.preflight } : {}),
          ...(input.provider ? { provider: input.provider, model: input.model } : {}),
          ...(input.reasoning ? { reasoning: input.reasoning } : {}),
          // A read-only routing hop must reach the host, which is where the sandbox is enforced.
          ...(input.sandboxMode ? { sandboxMode: input.sandboxMode } : {}),
          ...(input.awaitOptions ? { awaitOptions: true } : {}),
          ...(input.acpOptions ? { acpOptions: input.acpOptions } : {}) }, { signal: controller.signal });
        if (input.provider && !target.provider) throw Object.assign(new Error('The host did not apply the requested model'), { code: 'MODEL_UNAVAILABLE' });
        // The DSH session keeps its earlier selection; report it until a new value is passed.
        if (!target.provider && saved?.provider) { target.provider = saved.provider; target.model = saved.model;
          if (saved.reasoning) target.reasoning = saved.reasoning; }
        if (role) { target.roleId = role.roleId; target.roleSkills = role.summary; promptPrefix = role.promptPrefix; }
        // A path agent's role is read on this host, inside the session's real cwd. A continuation already carries it in its history.
        if (input.agentFile && !saved?.sessionId) {
          let agent;
          try { agent = await readAgentFile(input.agentFile, target.cwd ?? ''); }
          catch (error) { throw Object.assign(new Error(`Cannot load path agent: ${error instanceof Error ? error.message : String(error)}`), { code: 'AGENT_FILE_INVALID' }); }
          promptPrefix += agentPromptPrefix(agent);
        }
        this.store.saveTarget(context.contextId, target, context.context);
      } finally {
        unlock();
      }
      submitted();
      controller.signal.throwIfAborted();
      // Two-step option negotiation: stop after prepare() with the live optionCatalog in
      // TASK_STATE_INPUT_REQUIRED, without running a prompt or minting a DreamMate scoped token.
      if (input.awaitOptions) {
        resultMetadata = await createA2AResultMetadata({
          taskId: context.taskId, contextId: context.contextId,
          requestId, startedAt, outcome: 'input-required', target, contract: resultContract,
        });
        await saveA2AResultMetadata(resultMetadata, target);
        this.awaitingInput.set(context.taskId, {
          contextId: context.contextId, target, result: resultMetadata,
        });
        status(TaskState.TASK_STATE_INPUT_REQUIRED, 'Awaiting caller option confirmation before starting execution');
        return;
      }
      // Preparation can include I/O or a cold ACP handshake. Never start the
      // model using a memory observation taken before that work.
      await beforeStart();
      const onCapacity = (pending: { code: 'CAPACITY_PENDING'; position: number; waitedMs: number } | undefined): void => {
        if (settled || !target?.agentPreset?.startsWith('oneagents-acp-')) return;
        void this.capacity.slotView().then(slots => {
          if (settled) return;
          if (pending) {
            submitted();
            status(TaskState.TASK_STATE_SUBMITTED, 'CAPACITY_PENDING', undefined, pending, slots);
          } else status(TaskState.TASK_STATE_WORKING, undefined, undefined, undefined, slots);
        }).catch(() => {
          if (settled) return;
          if (pending) {
            submitted();
            status(TaskState.TASK_STATE_SUBMITTED, 'CAPACITY_PENDING', undefined, pending);
          } else status(TaskState.TASK_STATE_WORKING);
        });
      };
      const enrichedExecution = parsed.execution
        ? {
          ...parsed.execution,
          traceId: parsed.execution.traceId ?? parsed.execution.jobId,
          ...(target.roleId ? { roleId: target.roleId } : {}),
          ...(input.sandboxMode ? { sandboxMode: input.sandboxMode } : {}),
          ...(target.cwd ? { projectRoot: target.cwd } : {}),
        }
        : undefined;
      const result = await this.backend.run(target, promptPrefix + prompt, { requestId, signal: controller.signal, beforeStart, onCapacity,
        ...(enrichedExecution ? { execution: enrichedExecution } : {}) });
      settled = true;
      // M2: take the DIRECT sample the moment the turn returns, BEFORE the first metadata build.
      //
      // The build below can throw on its own (artifact validation, a preflight directory that moved),
      // and by then it has already consumed the hand-off slot. Reading `result.usage` only after the
      // build succeeded meant that a turn which really reported usage entered the catch branch with
      // `hostUsage` still undefined, so the rebuild published a metadata record with no measurement at
      // all. Assigning here makes the value survive any failure of the build itself.
      hostUsage = result.usage;
      returnedError = result.outcome === 'failed' && result.error !== undefined
        ? toSafeError(result.error, { origin: 'a2a', operationId: requestId }) : undefined;
      returnedFailureMessage = result.outcome === 'failed'
        && typeof result.failureReason === 'string'
        && Object.hasOwn(FAILURE_MESSAGES, result.failureReason)
        && !(result.failureReason === 'provider-error-banner' && returnedError !== undefined)
        ? FAILURE_MESSAGES[result.failureReason] : undefined;
      controller.signal.throwIfAborted();
      // Publish the final answer first so failed artifact validation remains diagnosable.
      if (result.text) bus.publish(AgentEvent.artifactUpdate({ taskId: context.taskId, contextId: context.contextId,
        artifact: { artifactId: `${context.taskId}-${randomUUID()}`, name: 'DSH response', description: '',
          parts: [{ content: { $case: 'text', value: result.text }, mediaType: 'text/plain', filename: '', metadata: undefined }], metadata: undefined, extensions: [] },
        append: false, lastChunk: true, metadata: undefined }));
      resultMetadata = await createA2AResultMetadata({ taskId: context.taskId, contextId: context.contextId,
        requestId, startedAt, outcome: result.outcome, target, contract: resultContract,
        // PR-T4: the DIRECT channel. A backend that measured its own turn returns the sample on the
        // result, so this build does not depend on the process-global hand-off slot at all — which is
        // what makes it survive a hot-reloaded host holding two module instances.
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.backgroundTasksPending ? { backgroundTasksPending: true } : {}),
        ...(typeof result.failureReason === 'string' && Object.hasOwn(FAILURE_MESSAGES, result.failureReason) ? { failureReason: result.failureReason } : {}) });
      // The builder CONSUMES the host usage slot for this request. Keep the value it resolved so the
      // catch branch below can hand it back instead of losing a measurement the host already reported.
      hostUsage = resultMetadata.usage ?? hostUsage;
      await saveA2AResultMetadata(resultMetadata, target);
      if (resultMetadata.artifacts.some(artifact => artifact.url)) {
        bus.publish(AgentEvent.artifactUpdate({ taskId: context.taskId, contextId: context.contextId,
          artifact: { artifactId: `${context.taskId}-verified-artifacts`, name: 'Verified artifacts', description: '',
            parts: resultMetadata.artifacts.filter(artifact => artifact.url).map(artifact => ({
              content: { $case: 'url' as const, value: artifact.url! }, mediaType: artifact.mediaType ?? 'application/octet-stream',
              filename: '', metadata: { sha256: artifact.sha256, size: artifact.size },
            })), metadata: { verifiedBy: '1agents/a2a-host' }, extensions: [] },
          append: false, lastChunk: true, metadata: undefined }));
      }
      if (result.outcome === 'input-required') this.awaitingInput.set(context.taskId, {
        contextId: context.contextId, target, result: resultMetadata,
        ...(enrichedExecution ? { execution: enrichedExecution } : {}),
      });
      const error = result.outcome === 'failed'
        ? toSafeError(returnedError, { origin: 'a2a', operationId: requestId }) : undefined;
      status(result.outcome === 'completed' ? TaskState.TASK_STATE_COMPLETED : result.outcome === 'input-required' ? TaskState.TASK_STATE_INPUT_REQUIRED : TaskState.TASK_STATE_FAILED, returnedFailureMessage ?? error?.message ?? result.detail, error);
    } catch (error) {
      settled = true;
      if (error instanceof CapacityError) capacityFailure = error;
      if (!published) bus.publish(AgentEvent.task(Task.fromJSON({ id: context.taskId, contextId: context.contextId,
        status: { state: 'TASK_STATE_SUBMITTED', timestamp: new Date().toISOString() },
        ...(executionMeta ? { metadata: { '1agents': { execution: executionMeta } } } : {}) })));
      const projected = controller.signal.aborted && returnedError ? returnedError : toSafeError(error, { origin: 'a2a', operationId: requestId });
      const cancellationOnly = controller.signal.aborted && !returnedError && error === controller.signal.reason;
      const safe = toSafeError(cancellationOnly ? new DOMException('A2A task canceled', 'AbortError') : projected, {
        origin: 'a2a', operationId: requestId, outcomeUnknown: projected.outcomeUnknown,
      });
      const modelCode = sessionFailureCode(error);
      const validationCode = capacityFailure?.code ?? modelCode ?? (error instanceof A2AResultValidationError ? error.code : error instanceof RoleSkillLoadingError ? 'role-skills-unavailable' : undefined);
      resultMetadata = await createA2AResultMetadata({ taskId: context.taskId, contextId: context.contextId,
        requestId, startedAt, outcome: controller.signal.aborted ? 'canceled' : 'failed', target, contract: resultContract,
        validationCode,
        ...(error instanceof A2APreflightError ? { preflight: error.report } : {}),
        // S4: the success path already consumed the host's usage sample. Rebuilding metadata here must
        // pass it back explicitly — the slot is empty by now, so omitting it would silently drop a
        // measurement the host really reported (e.g. a save failure after a completed turn).
        ...(hostUsage ? { usage: hostUsage } : {}) });
      try { await saveA2AResultMetadata(resultMetadata, target); }
      catch { resultMetadata.validation = { status: 'failed', code: 'result-record-write-failed' }; delete resultMetadata.recordPath; }
      const failureMessage = cancellationOnly
        ? undefined
        : (capacityFailure?.message ?? modelFailureMessage(error, modelCode) ?? returnedFailureMessage);
      const publishedCode = !cancellationOnly && !safe.code ? safeErrorCode(validationCode) : undefined;
      const publishedMessage = failureMessage ? safeErrorText(failureMessage, 512) : undefined;
      const publishedError: SafeError = {
        ...safe,
        ...(publishedCode ? { code: publishedCode } : {}),
        ...(publishedMessage && (!safe.message || safe.message === 'ACP execution failed.') ? { message: publishedMessage } : {}),
      };
      status(
        controller.signal.aborted ? TaskState.TASK_STATE_CANCELED : TaskState.TASK_STATE_FAILED,
        publishedMessage ?? safe.message,
        publishedError,
      );
    } finally {
      settled = true;
      // Release failures retain the durable reservation and cannot strand close().
      try { await capacityLease?.release(); }
      catch { console.warn('ACP task capacity reservation could not be released'); }
      this.active.delete(context.taskId);
      finish();
    }
  }

  async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
    const execution = this.active.get(taskId);
    if (!execution) {
      const pending = this.awaitingInput.get(taskId);
      if (!pending) throw new UnsupportedOperationError('No active execution for this task');
      this.awaitingInput.delete(taskId);
      const result: A2AResultMetadata = { ...pending.result, finishedAt: new Date().toISOString(), outcome: 'canceled' };
      try { await saveA2AResultMetadata(result, pending.target); }
      catch { result.validation = { status: 'failed', code: 'result-record-write-failed' }; delete result.recordPath; }
      bus.publish(AgentEvent.statusUpdate({ taskId, contextId: pending.contextId,
        status: { state: TaskState.TASK_STATE_CANCELED, timestamp: result.finishedAt, message: undefined },
        metadata: { '1agents': { ...pending.target, ...(pending.execution ? { execution: pending.execution } : {}), result } } }));
      if (pending.execution?.jobId) {
        try { await this.backend.onJobTerminal?.(pending.execution.jobId, 'canceled', 'a2a_awaiting_input_canceled'); }
        catch { /* fail-open: cancellation already settled */ }
      }
      return;
    }
    execution.controller.abort(new Error('A2A task canceled'));
    await execution.done;
  }

  async close(): Promise<void> {
    this.stopped = true;
    for (const execution of this.active.values()) execution.controller.abort(new Error('A2A host stopped'));
    await Promise.all([...this.active.values()].map(execution => execution.done));
  }
}
