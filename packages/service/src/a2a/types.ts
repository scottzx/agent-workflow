/** Execution interfaces shared by DSH and future standalone A2A hosts. */
import type { SafeError } from '@1agents/acp-service/runtime';
import type { A2AModelCatalog } from './model-catalog.js';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { A2AExecutionRef } from './execution-binding.js';
import type { A2AHostUsage } from './result-metadata.js';

const roleText = z.string().min(1).max(4096).refine(value => !value.includes('\0'));
const rolePath = roleText.refine(isAbsolute, 'Expected an absolute role path');
/** Host-authored summary of the role skills a session was given: each one sits in the session's `.agents/skills`. */
export const a2aRoleSkillsSchema = z.object({
  roleId: roleText, roleVersion: roleText, roleDirectory: rolePath, entryGuidePath: rolePath.optional(),
  skills: z.array(z.object({ key: roleText, name: roleText, directory: rolePath, guidePath: rolePath }).strict()).min(1).max(100),
}).strict();
export type A2ARoleSkills = z.infer<typeof a2aRoleSkillsSchema>;

/** Explicit host-side requirements checked without creating an agent session. */
export interface A2APreflightRequirements {
  allowedDirectories?: string[];
  jobDirectory?: string;
  /** Shared deliverable directory for one case. Must already exist; never a role or job directory. */
  artifactSpace?: string;
  /** `<cwd>/.1agents/roles/<roleId>/published`. The host may create this exact path. */
  rolePublication?: string;
  requiredFiles?: string[];
  /**
   * Extra host paths the task may READ only. Each is canonicalised (realpath) and must clear the
   * sensitive-path blacklist before the host grants it `ro`; a task can never widen to a write through
   * this field.
   */
  readOnlyPaths?: string[];
  python?: { executable: string; modules: string[] };
  node?: { executable: string; modules?: string[]; moduleRoot?: string };
  /** The sandbox this target runs commands in, when it has one. */
  sandbox?: { name: string; image?: string; network: 'none' | 'bridge'; writableRoots?: string[]; env?: string[] };
}
export interface A2APreflightInput extends A2APreflightRequirements { cwd: string }
export interface A2APreflightReport {
  ok: boolean;
  checkedAt: string;
  cwd: string;
  jobDirectory?: string;
  artifactSpace?: string;
  rolePublication?: string;
  checks: { id: string; ok: boolean; detail?: string }[];
}

/** One key/value ACP session config option selected for an A2A task. */
export interface A2AAcpOptionItem {
  id: string;
  value: string;
}

/** Task-scoped ACP configuration (never persisted to global AgentSessionSettings). */
export interface A2AAcpOptions {
  modeId?: string;
  options?: A2AAcpOptionItem[];
}

export interface A2AAcpConfigOptionChoice {
  value: string;
  name?: string;
}

export interface A2AAcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options: A2AAcpConfigOptionChoice[];
}

export interface A2AAcpModeOption {
  id: string;
  name?: string;
}

/** Unified option catalog returned when `awaitOptions: true` pauses a task in `input-required`. */
export type A2AOptionCatalog =
  | {
      kind: 'standard';
      preset: string;
      default: A2AModelCatalog['default'];
      groups: A2AModelCatalog['groups'];
      failures?: A2AModelCatalog['failures'];
    }
  | {
      kind: 'acp';
      preset: string;
      agent: string;
      current: {
        modeId?: string;
        options: A2AAcpOptionItem[];
      };
      modes?: A2AAcpModeOption[];
      configOptions: A2AAcpConfigOption[];
    };

/** Caller-provided option selection for unified two-step dispatch/continue. */
export type A2ASelectedOptions =
  | {
      kind: 'standard';
      confirmDefault?: true;
      provider?: string;
      model?: string;
      reasoning?: string;
    }
  | {
      kind: 'acp';
      confirmDefault?: true;
      modeId?: string;
      options?: A2AAcpOptionItem[];
    };

export type A2AOptionMode = 'select' | 'last';

export interface A2ATarget {
  sessionId: string;
  cwd: string;
  agentPreset?: string;
  preflight?: A2APreflightReport;
  /** Logical host binding; several bindings may use one canonical skill profile. */
  roleId?: string;
  roleSkills?: A2ARoleSkills;
  /** Set when this target was attached again through session/load or session/resume. */
  resumed?: boolean;
  restoreMethod?: 'session/load' | 'session/resume';
  /** Absent on records written before session close. Callers treat that as attached. */
  state?: 'attached' | 'busy' | 'idle' | 'closing' | 'closed' | 'stale' | 'deleted';
  lastUsedAt?: string;
  lifecycle?: { mode: 'persistent' | 'one-shot'; idleTtlSeconds?: number; closeAfter?: 'terminal' | 'ack' };
  /** Model the host selected for a standard preset. Absent when the session uses the host default. */
  provider?: string;
  model?: string;
  /** Reasoning effort id the host selected for that model, when the model declares efforts. */
  reasoning?: string;
  /** Task-scoped ACP options applied for an `oneagents-acp-*` preset. */
  acpOptions?: A2AAcpOptions;
  /** Live option catalog probed during `awaitOptions: true` preparation. */
  optionCatalog?: A2AOptionCatalog;
}

export interface A2ACloseResult {
  processReleased: true | 'pending';
  /** False when the preset has no ACP child process. */
  acp?: boolean;
}

export interface A2ASessionStatus {
  attached: boolean;
  activeTurn: boolean;
  lastUsedAt?: string;
  runningBackgroundTask?: boolean;
}

/** Omitted location and preset reuse a saved context or the host defaults. */
export interface A2APrepareInput {
  sessionId?: string;
  cwd?: string;
  agentPreset?: string;
  preflight?: A2APreflightRequirements;
  /** Only selects a host-configured profile; clients cannot supply profile or cache configuration. */
  roleId?: string;
  /** Optional existing parent lock under the host cache's locks directory. */
  /** A path agent's agents/*.md inside cwd; its body prefixes the first message of a new session. Not combined with roleId. */
  agentFile?: string;
  /** Standard presets only, passed together. Omitted keeps the session's current or host-default model. */
  provider?: string;
  model?: string;
  /** A reasoning effort id declared by the selected model's catalog `reasoning.efforts`. Only valid with provider and model. */
  reasoning?: string;
  /**
   * Host-enforced read-only sandbox. Only a `readOnly: true` routing candidate sets it, and the host
   * must refuse the task when it cannot enforce it. There is deliberately no other value: a remote
   * client must never be able to widen its own permissions through this field.
   */
  sandboxMode?: 'read-only';
  /**
   * Two-step option negotiation: probe and return the live `optionCatalog` (standard catalog or
   * ACP `configOptions`/`modes`) and pause in `TASK_STATE_INPUT_REQUIRED` without running a prompt
   * or minting a DreamMate scoped token.
   */
  awaitOptions?: boolean;
  /** Task-scoped ACP config options (`oneagents-acp-*` presets only). */
  acpOptions?: A2AAcpOptions;
}

/** A single DSH turn's output, without transport or host dependencies. */
export interface A2ARunResult {
  text: string;
  outcome: 'completed' | 'failed' | 'input-required';
  detail?: string;
  /** Bounded, safe failure context; execution state is independent of recovery policy. */
  error?: SafeError;
  /** Known host endings select a fixed explanation without forwarding raw detail. */
  failureReason?: 'missing-final-answer' | 'empty-turn' | 'provider-error-banner' | 'max-tokens' | 'forked' | 'unsupported-ending'
    | 'discarded' | 'disposed' | 'aborted' | 'interrupted';
  /** True when the turn ended while host/ACP tool tasks were still running in the background. */
  backgroundTasksPending?: boolean;
  /**
   * The host's authoritative usage for the turn it just ran (PR-T4).
   *
   * This is the DIRECT channel: a backend that measured its own turn hands the sample back on the
   * result itself, so the result-metadata builder never depends on a process-global hand-off slot. The
   * slot still exists for backends that only know how to `recordHostUsage`, but it is a second line of
   * defence, not the primary one — a hot-reloaded host can end up with two module instances of the
   * registry, and a direct field survives that.
   *
   * Absent means "the host measured nothing", never zero. The gateway sanitises whatever arrives
   * through the same whitelist as the slot, so an unexpected key can never reach result metadata.
   */
  usage?: A2AHostUsage;
}

/** Dispatch-boundary rejection raised before a session/task is allocated (e.g. account quota / HTTP 429 / 503). */
export class A2ADispatchRejectedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly category: 'quota' | 'rate_limit' | 'http_429' | 'http_5xx' | 'timeout' | 'auth',
    message: string,
  ) {
    super(message);
    this.name = 'A2ADispatchRejectedError';
  }
}

/** Read-only query input for a host's live option catalog (standard or ACP preset). */
export interface A2AOptionCatalogInput {
  agentPreset?: string;
  cwd?: string;
}

/** Implementations own session admission, execution and precise cancellation. */
export interface A2ABackend {
  /** Does not allocate a session or submit a model prompt. */
  preflight?(input: A2APreflightInput): Promise<A2APreflightReport>;
  /** Standard preset routes on this host. Does not allocate a session or submit a prompt. */
  modelCatalog?(): Promise<A2AModelCatalog>;
  /** Optional read-only option catalog for a standard or ACP preset. Does not allocate a session or submit a prompt. */
  optionCatalog?(input: A2AOptionCatalogInput): Promise<A2AOptionCatalog>;
  /** Optional dispatch-boundary route/quota admission check run before allocating a Task. Throw `A2ADispatchRejectedError` (e.g. 429/quota) to reject cleanly at admission. */
  checkRouteAvailability?(input: { provider?: string; model?: string; agentPreset?: string; cwd?: string; signal?: AbortSignal }): Promise<void> | void;
  /** Optional read-only reconciliation; never resumes or repeats execution. */
  recover?(target: A2ATarget, options: { requestId: string }): Promise<SafeError | undefined>;
  /** Cancel pending admission and drain owned initialization before rejecting an aborted preparation. */
  prepare(input: A2APrepareInput, options?: { signal: AbortSignal }): Promise<A2ATarget>;
  run(target: A2ATarget, prompt: string, options: { requestId: string; signal: AbortSignal;
    /** Hosts with a session queue call this again immediately before submitting the prompt. */
    beforeStart?: (signal?: AbortSignal) => Promise<void>;
    /** Process-slot wait stays submitted. Undefined means the handshake has started. */
    onCapacity?: (pending: { code: 'CAPACITY_PENDING'; position: number; waitedMs: number } | undefined) => void;
    /** Set by the gateway. The DSH host binds it for the prompt and never puts the workbench credential here. */
    execution?: A2AExecutionRef }): Promise<A2ARunResult>;
  /** Ordinary session release. Hosts that cannot close omit this and the gateway reports UNSUPPORTED. */
  close?(target: A2ATarget, options?: { signal?: AbortSignal }): Promise<A2ACloseResult>;
  status?(target: A2ATarget): Promise<A2ASessionStatus>;
  /** Controlled delete: ACP session/delete, never DSH history. The gateway sends it only when allowDelete is set. */
  delete?(target: A2ATarget): Promise<A2ACloseResult>;
  /** Optional Phase B-1 hook invoked when a job transitions to a terminal state outside `run()` (e.g. canceling an `input-required` task). */
  onJobTerminal?(jobId: string, outcome: 'completed' | 'failed' | 'canceled', reason?: string): Promise<void> | void;
}
