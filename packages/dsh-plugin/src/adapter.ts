/** Presents an external Agent's output through DSH's existing streaming surface. */
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { LlmAdapter, GenerateOptions, StreamChunk, LlmModelInfo, ContentBlock, MessageId, LlmError } from '@deepseek-ai/dsh-llm';
import { loadDshLlm } from './host-runtime.js';
import type { DiagnosticLog } from './diagnostics.js';
import type {} from '@deepseek-ai/dsh-user-approval';
import type {} from '@deepseek-ai/dsh-user-questions';
import type {} from '@deepseek-ai/dsh-commands';
import type {} from '@deepseek-ai/dsh-session-projection';
import type {} from '@deepseek-ai/dsh-agent-preset-registry';
import type { McpServer, NewSessionRequest, SessionUpdate, RequestPermissionRequest, RequestPermissionResponse, SessionConfigOption, SessionModeState, AvailableCommand } from '@agentclientprotocol/sdk';
import { RequestError } from '@agentclientprotocol/sdk';
import { connect, object, type JsonObject } from './transport.js';
import { State, hasActiveWriter, type Binding } from './state.js';
import {
  compactRemoteTool,
  extractQuestionItems,
  extractTodosFromPlan,
  extractTodosFromTool,
  formatQuestionAnswersForPrompt,
  isAskQuestionTool,
  mergeTool,
  shouldEmitToolUpdate,
  type NormalizedQuestion,
  type QuestionAnswerItem,
  type RemoteTool,
  type TodoItem,
} from './tool-events.js';
import { AcpSubagentMirror } from './subagent-mirror.js';
import { currentA2AExecution } from '@1agents/acp-service/a2a';
import { toSafeError } from '@1agents/acp-service/runtime';
import { capacityPendingOf, noteProcessCapacity, noteProcessReady, noteSessionRestore, requestWhenAdmitted } from './process-admission.js';
import { acpFromProcessView, buildLocalAnswerPayload, LocalAnswerError, type ProcessAnswerDetail,
  type ProcessQuestionInput, type ProcessRequestClient } from './process-requests.js';
import { canonicalPermissionToolTitle, normalizeAcpToolFacts, type PermissionRisk, type PermissionToolKind } from './permission-facts.js';
import { steerApprovalRejectionNote } from './native-approvals.js';
import type { A2AAcpConfigOption, A2AAcpConfigOptionChoice, A2AAcpOptionItem, A2AAcpOptions, A2AOptionCatalog } from '@1agents/acp-service/a2a';
import { AgentSessionSettings, migrateOptionId, pinnedModeError, pinnedOptionError, replayPinnedOptions } from './session-settings.js';
import { isForwardableSource, selectPromptInput, sourceOf } from './prompt-input.js';
import {
  collectDurableUserMessages,
  materializePromptText,
  type DshAttachmentStoreLike,
  type DshFsPathMapperLike,
} from './prompt-attachments.js';
import { acpMcpExecutionContextForSession, type AcpMcpSessionContext } from './mcp-registry.js';

// Owned by dsh-sandbox-policy, which this plugin does not link: the last logged sandbox/mode switch, or null.
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap { sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access' | null }
}

type SessionSeqArg = Parameters<Agent['session']['eventAt']>[0];
type TurnBoundaryState = { openTurnStartSeq: (SessionSeqArg & number) | null; lastStepStartSeq?: (SessionSeqArg & number) | null; lastTurn: number };
function turnBoundaryOf(ctx: Context, session: Agent['session']): TurnBoundaryState | undefined {
  const agents = ctx.agents as unknown as { turnBoundaryOf?: (s: Agent['session']) => TurnBoundaryState } | undefined;
  if (typeof agents?.turnBoundaryOf === 'function') return agents.turnBoundaryOf(session);
  return ctx.sessionProjections?.stateOf?.(session, 'turnBoundary') as TurnBoundaryState | undefined;
}
export interface SessionPolicy {
  /** Exact workspace and ACP registry name; no global or wildcard policy. */
  cwd: string;
  agent: string;
  /**
   * Accepted so older host configs still load. Not sent and not applied.
   * Tool posture comes from ACP settings: native mode and config options.
   */
  permissionMode?: 'approve-reads' | 'approve-all' | 'deny-all';
  initialModeId?: string;
}
export interface Config { serviceUrl: string; agents: string[]; stateDirectory: string; reconnectAttempts: number; reconnectDelayMs: number; sessionPolicies?: SessionPolicy[] }
export function validateSessionPolicies(policies: SessionPolicy[] = []): SessionPolicy[] {
  const seen = new Set<string>();
  if (!Array.isArray(policies)) throw new Error('sessionPolicies must be an array');
  return policies.map(policy => {
    if (!policy || typeof policy.cwd !== 'string' || !isAbsolute(policy.cwd)
      || typeof policy.agent !== 'string' || !/^[a-z0-9_-]+$/i.test(policy.agent)
      || (policy.permissionMode !== undefined && !['approve-reads', 'approve-all', 'deny-all'].includes(policy.permissionMode))
      || (policy.initialModeId !== undefined && (typeof policy.initialModeId !== 'string' || !policy.initialModeId))) {
      throw new Error('Invalid workspace-scoped ACP session policy');
    }
    const normalized = { ...policy, cwd: resolve(policy.cwd) };
    const key = JSON.stringify([normalized.cwd, normalized.agent]);
    if (seen.has(key)) throw new Error('Duplicate workspace-scoped ACP session policy');
    seen.add(key); return normalized;
  });
}
export interface SessionUsageSnapshot {
  used: number;
  size: number;
  cost?: { amount: number; currency: string };
  breakdown?: Record<string, unknown>;
}
export interface AgentUsageWindow {
  name: string;
  scope?: string;
  seconds?: number | null;
  usedPct?: number;
  remainingPct?: number;
  resetsAt?: string | null;
}
export interface AgentUsageReport {
  supported: boolean;
  ok: boolean;
  agent: string;
  type: string;
  source?: string;
  status?: string;
  plan?: string;
  balance?: number | null;
  credits?: number | string | null;
  retrievedAt?: string;
  windows?: AgentUsageWindow[];
  formatted?: string;
  error?: string;
}
export interface Capabilities {
  agent: string;
  writable?: boolean;
  blocked?: 'active-writer';
  commands: AvailableCommand[];
  configOptions: SessionConfigOption[];
  modes?: SessionModeState;
  usage?: SessionUsageSnapshot;
}
type Link = Awaited<ReturnType<typeof connect>>;
/** A failed remote close must keep its identity until the host explicitly recovers it. */
type RecoveringBinding = Binding & { initializationCleanupPending?: true };
const recoveryMessage = 'ACP session initialization failed and remote cleanup could not be confirmed; host recovery is required before retrying.';
type AcpStream = { turn: number; step: number; requestId: string; messagePhase?: 'commentary' | 'final_answer'; messageId?: string };

/** Only the negotiated service's direct canonical error data is a projection. */
function serviceProjection(error: unknown): JsonObject | undefined {
  if (!(error instanceof RequestError) || error.code !== -32000
    || !error.data || typeof error.data !== 'object' || Array.isArray(error.data)) return;
  const data = error.data as JsonObject;
  if (typeof data.category !== 'string' || !['quota', 'rate_limit', 'budget', 'auth', 'cancelled', 'timeout', 'permission', 'unknown'].includes(data.category)) return;
  if (typeof data.origin !== 'string' || !['cli', 'runtime', 'queue', 'acp', 'service', 'transport', 'dsh', 'a2a'].includes(data.origin)) return;
  if (typeof data.retryable !== 'boolean' || typeof data.outcomeUnknown !== 'boolean') return;
  return data;
}

/** Only actual cancellation rejections may replace a racing provider failure. */
function isDeletedAcpSession(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { code?: unknown; message?: unknown };
  return value.code === -32003 || value.message === 'Session was deleted';
}

function isCancellationRejection(error: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  if (error === signal.reason) return true;
  // The SDK leaves a canceled request pending for the peer's reply. A real
  // service error can still arrive; only its cancellation reply is an abort.
  if (error instanceof RequestError) return error.code === -32800;
  // node:timers/promises rejects its canceled reconnect delay with this cause.
  return error instanceof Error && error.name === 'AbortError' && error.cause === signal.reason;
}

const ownedFailures = new WeakMap<Error, ReturnType<typeof toSafeError>>();

function emitAdapterTiming(stage: string, fields: Record<string, string | number | boolean | undefined>): void {
  if (process.env.ACP_TIMING_LOG === '0') return;
  const parts = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${typeof value === 'number' ? value.toFixed(1) : String(value)}`);
  console.log(`[acp-timing] ${stage} ${parts.join(' ')}`);
}

let LlmErrorCtor: new (...args: any[]) => LlmError;
/** One host class for every `instanceof LlmError` check. Loaded before generate/delete entry points. */
export async function ensureLlmError(): Promise<void> {
  if (!LlmErrorCtor) LlmErrorCtor = (await loadDshLlm()).LlmError as new (...args: any[]) => LlmError;
}
function isLlmError(error: unknown): error is LlmError {
  return !!LlmErrorCtor && error instanceof LlmErrorCtor;
}
/** The official host receives its normal error; complete facts live in the plugin domain. */
function publicFailure(safe: ReturnType<typeof toSafeError>, _requestId: string): LlmError {
  if (!LlmErrorCtor) throw new Error('LlmError is not loaded');
  const error = Object.assign(new LlmErrorCtor(safe.message, safe.code ?? 'ACP_TURN_FAILED'), safe);
  ownedFailures.set(error, safe); return error;
}

/** Producer/consumer queue; errors are delivered after already received chunks. */
class Queue<T> {
  values: T[] = []; done = false; error: unknown;
  private wake = Promise.withResolvers<void>();
  push(value: T) { this.values.push(value); this.wake.resolve(); }
  end(error?: unknown) { this.done = true; this.error = error; this.wake.resolve(); }
  async *read() {
    while (true) {
      while (this.values.length) yield this.values.shift()!;
      if (this.done) { if (this.error) throw this.error; return; }
      await this.wake.promise;
      this.wake = Promise.withResolvers<void>();
    }
  }
}

/** Flatten a single-level or grouped ACP SessionConfigOption into `{ value, name? }` choices. */
function flattenConfigOptionChoices(option: unknown): A2AAcpConfigOptionChoice[] {
  const choices: A2AAcpConfigOptionChoice[] = [];
  const rawList = option && typeof option === 'object' && Array.isArray((option as { options?: unknown }).options)
    ? (option as { options: readonly unknown[] }).options
    : [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { value?: unknown; name?: unknown; options?: unknown };
    if (typeof record.value === 'string' && record.value) {
      choices.push({ value: record.value, ...(typeof record.name === 'string' && record.name ? { name: record.name } : {}) });
    }
    if (!Array.isArray(record.options)) continue;
    for (const child of record.options) {
      if (!child || typeof child !== 'object') continue;
      const c = child as { value?: unknown; name?: unknown };
      if (typeof c.value === 'string' && c.value) {
        choices.push({ value: c.value, ...(typeof c.name === 'string' && c.name ? { name: c.name } : {}) });
      }
    }
  }
  return choices;
}

/** Re-exported so the workbench→ACP view mapping can be unit tested without a linked DeepSeek Harness install. */
export { acpFromProcessView };

export class AcpAdapter implements LlmAdapter {
  private state: State;
  private initializationFailures = new Map<string, Error>();
  private controllers = new Map<string, AbortController>();
  private jobs = new Set<Promise<void>>();
  private links = new Map<string, Promise<Link>>();
  private connections = new Map<string, Promise<Link>>();
  private capabilities = new Map<string, Capabilities>();
  private commandScopes = new Map<string, () => Promise<unknown>>();
  private commandContexts = new Map<string, Context>();
  private commandDisposers = new Map<string, (() => void)[]>();
  private output = new Map<string, (update: SessionUpdate) => void>();
  private lifetime = new AbortController();
  private readonly sessionSettings: AgentSessionSettings;
  /** Per-session task-scoped ACP options (never persisted to global AgentSessionSettings). */
  private readonly taskOptions = new Map<string, A2AAcpOptions>();
  /** MCP servers offered when a session is created or restored, aggregated from built-in and plugin providers. */
  mcpServersFor?: (context: AcpMcpSessionContext) => McpServer[] | Promise<McpServer[]>;
  /** Optional hook notified whenever a DSH session binds/restores an ACP & native agent session ID. */
  onSessionBound?: (info: {
    dshSessionId: string;
    agent: string;
    acpSessionId?: string;
    agentSessionId?: string;
    nativeSessionId?: string;
  }) => void;
  constructor(private ctx: Context, private config: Config, private readonly diagnostics?: DiagnosticLog, private readonly processRequests?: ProcessRequestClient) {
    this.state = new State(config.stateDirectory);
    this.sessionSettings = new AgentSessionSettings(config.stateDirectory);
  }
  providerInfo(provider: string) { return { id: provider, name: 'ACP Agents' }; }
  providerRetryPolicy() { return { mode: 'normal' as const, maxRetries: 0, retryableCodes: [], initialDelayMs: 1000, maxDelayMs: 1000, jitterRatio: 0 }; }
  imageRequestPricing() { return undefined; }
  /** Keep DSH's normalized image dimensions untouched; uploaded images are staged to `/tmp` for ACP Agents. */
  imageRequestTarget(_provider: string, _model: string, image: { width: number; height: number; bytes: number }) {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes };
  }
  async listModels(provider: string): Promise<LlmModelInfo[]> {
    return [];
  }
  async resolveModel(provider: string, model: string) {
    if (!this.config.agents.includes(model)) throw new Error(`ACP Agent is not configured: ${model}`);
    return { provider, id: model, name: `ACP · ${model}`, inputModalities: ['text' as const, 'image' as const] };
  }
  async prepareCall(provider: string, model: string) { return { model: await this.resolveModel(provider, model), stream: (o: GenerateOptions) => this.stream(o) }; }
  async dispose() {
    for (const c of this.controllers.values()) c.abort();
    this.lifetime.abort();
    await Promise.allSettled(this.jobs);
    for (const link of await Promise.allSettled(this.links.values())) if (link.status === 'fulfilled') link.value.close();
    for (const disposers of this.commandDisposers.values()) for (const dispose of disposers) dispose();
    this.links.clear();
    await Promise.allSettled([...this.commandScopes.values()].map(dispose => dispose()));
    this.commandScopes.clear();
    this.commandContexts.clear();
  }
  agentName(agent: Agent): string | undefined {
    const preset = this.ctx.sessionProjections.stateOf(agent.session, 'agentPreset');
    if (typeof preset !== 'string' || !preset.startsWith('oneagents-acp-')) return;
    const name = preset.slice('oneagents-acp-'.length);
    return this.config.agents.includes(name) ? name : undefined;
  }
  async describe(agent: Agent): Promise<Capabilities | null> {
    const name = this.agentName(agent);
    if (!name) return null;
    try { await this.connection(agent); }
    catch (error) {
      if (!this.state.get(agent.id)?.imported || !hasActiveWriter(error)) throw error;
      return { agent: name, commands: [], configOptions: [], writable: false, blocked: 'active-writer' };
    }
    return { ...this.capabilities.get(agent.id)!, writable: true };
  }
  async configure(agent: Agent, configId: string, value: string): Promise<Capabilities> {
    if (this.controllers.has(agent.id)) throw new Error('Wait for the current ACP turn to finish before changing configuration');
    const link = await this.connection(agent);
    const sessionId = this.state.get(agent.id)!.sessionId!;
    const capabilities = this.capabilities.get(agent.id)!;
    const name = this.agentName(agent);
    const cwd = agent.session.header.cwd;
    if (configId === '$mode') {
      if (!capabilities.modes?.availableModes.some(m => m.id === value)) throw new Error('Unknown ACP mode');
      await link.rpc.request('session/set_mode', { sessionId, modeId: value });
      capabilities.modes.currentModeId = value;
      if (name && cwd) this.sessionSettings.remember(cwd, name, { modeId: value });
    } else {
      const option = capabilities.configOptions.find(o => o.id === configId);
      if (!option) throw new Error('Unknown ACP configuration');
      const result = await link.rpc.request('session/set_config_option', { sessionId, configId, value });
      capabilities.configOptions = result.configOptions;
      if (name && cwd) this.sessionSettings.remember(cwd, name, { option: { id: configId, value, ...(option.category === 'model' || option.id === 'model' ? { model: true } : {}) } });
    }
    return capabilities;
  }
  async usage(agent: Agent, signal?: AbortSignal): Promise<AgentUsageReport> {
    const name = this.agentName(agent);
    if (!name) throw new Error('This session is not bound to an ACP Agent');
    const report = await this.fetchAgentUsage(name, signal);
    if (!report) throw new Error('ACP service usage endpoint is unavailable');
    return report;
  }
  private async fetchAgentUsage(agentName: string, signal?: AbortSignal): Promise<AgentUsageReport | undefined> {
    const endpoint = new URL(`/agents/${encodeURIComponent(agentName)}/usage`, this.config.serviceUrl);
    const timeout = AbortSignal.timeout(15_000);
    const combined = signal
      ? AbortSignal.any([this.lifetime.signal, signal, timeout])
      : AbortSignal.any([this.lifetime.signal, timeout]);
    let response: Response;
    try {
      response = await fetch(endpoint, { headers: { accept: 'application/json' }, signal: combined });
    } catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return undefined;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
    const record = body as Record<string, unknown>;
    if (typeof record.supported !== 'boolean') return undefined;
    return record as unknown as AgentUsageReport;
  }
  /** Import native history without prompting; callers persist the returned service identity before creating DSH history.
   * @param name Configured ACP registry identifier.
   * @param cwd Existing original working directory.
   * @param nativeSessionId Original Agent session identifier.
   * @returns Binding using the service’s new identity and resume restoration mode.
   */
  async importNative(name: string, cwd: string, nativeSessionId: string): Promise<Binding> {
    if (!this.config.agents.includes(name)) throw new Error(`ACP Agent is not configured: ${name}`);
    const endpoint = new URL(`/agents/${encodeURIComponent(name)}`, this.config.serviceUrl);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    const task = (async () => {
      const link = await connect(endpoint.href, {
        update: () => {},
        permission: async () => ({ outcome: { outcome: 'cancelled' } }),
        question: async () => ({ outcome: 'cancelled' }),
        plan: async () => ({ outcome: 'abandoned' }),
      }, this.lifetime.signal);
      try {
        const capacityId = `import:${nativeSessionId}`;
        const result = object(await requestWhenAdmitted({
          signal: this.lifetime.signal,
          isPending: capacityPendingOf,
          cancel: async () => { await link.rpc.request('_1agents/capacity/cancel', { capacityId }).catch(() => undefined); },
          request: () => link.rpc.request('_1agents/session/import', {
            sessionId: nativeSessionId, cwd, mcpServers: [],
            // Bridge permissionMode is not sent. The imported session keeps the
            // Agent's own mode and config options (ACP 设置).
            _meta: { '1agents': { capacityId } },
          }, { cancellationSignal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(60_000)]) }),
        }));
        if (typeof result.sessionId !== 'string' || !result.sessionId) throw new Error('ACP import returned no service session ID');
        return { agent: name, cwd, endpoint: endpoint.href, sessionId: result.sessionId, restoreMethod: 'session/resume' as const };
      } finally { link.close(); await link.closed; }
    })();
    const settled = task.then(() => {}, () => {});
    this.jobs.add(settled);
    try { return await task; } finally { this.jobs.delete(settled); }
  }
  private publishCommands(agent: Agent, commands: AvailableCommand[]): void {
    const scope = this.commandContexts.get(agent.id);
    if (!scope) return; // A final transport notification may follow Agent disposal.
    for (const dispose of this.commandDisposers.get(agent.id) ?? []) dispose();
    const disposers: (() => void)[] = [];
    this.commandDisposers.set(agent.id, disposers);
    const seen = new Set<string>();
    let hasPlan = false;
    for (const command of commands) {
      // Normalize optional leading slashes advertised by some ACP adapters.
      const name = command.name.replace(/^\/+/, '');
      // /model is the client picker over the Agent's advertised model options;
      // /usage is a DSH host command (commandUi / adapter.run) and collides.
      if (name === 'model' || name === 'usage' || !/^[a-z][a-z0-9_-]*$/.test(name)) continue;
      // Some adapters advertise both `/name` and `name`; a duplicate name throws
      // inside scope.commands.register, so keep only the first normalized one.
      if (seen.has(name)) continue;
      seen.add(name);
      if (name === 'plan') hasPlan = true;
      disposers.push(scope.commands.register({
        name, description: command.description || `ACP /${name}`,
        // DSH 0.3 needs an input descriptor to accept arguments; commands
        // advertised without one would submit bare and drop the trailing text.
        input: { hint: command.input?.hint?.trim() || 'Arguments' },
        handler: ({ rawInput }) => {
          this.followAcpCommand(agent, name, rawInput);
          return { kind: 'success' };
        },
      }));
    }
    // DSH 0.3 ships a global built-in /plan that would intercept the line and
    // strip the prefix. A session-scoped command shadows it until the remote
    // advertises its own plan command (then the remote entry replaces this).
    if (!hasPlan) disposers.push(this.registerPlanFallback(agent, scope));
  }
  private followAcpCommand(agent: Agent, name: string, rawInput: string): void {
    const separator = rawInput.length > 0 && !/^\s/.test(rawInput) ? ' ' : '';
    agent.followup({ id: randomUUID() as MessageId, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `/${name}${separator}${rawInput}` }] });
  }
  private registerPlanFallback(agent: Agent, scope: Context): () => void {
    return scope.commands.register({
      name: 'plan',
      description: 'Send /plan to the ACP Agent',
      input: { hint: 'Arguments' },
      handler: ({ rawInput }) => {
        this.followAcpCommand(agent, 'plan', rawInput);
        return { kind: 'success' };
      },
    });
  }
  private ensurePlanFallback(agent: Agent): void {
    if (this.commandDisposers.has(agent.id)) return;
    const scope = this.commandContexts.get(agent.id);
    if (!scope) return;
    this.commandDisposers.set(agent.id, [this.registerPlanFallback(agent, scope)]);
  }
  /** Register task-scoped ACP options for a DSH session (never persisted to global AgentSessionSettings). */
  setTaskOptions(sessionId: string, options: A2AAcpOptions | undefined): void {
    if (options === undefined) this.taskOptions.delete(sessionId);
    else this.taskOptions.set(sessionId, structuredClone(options));
  }
  /**
   * Probe an ACP Agent's live `configOptions` and `modes` without injecting MCP servers,
   * minting a DreamMate scoped token, or persisting anything to global AgentSessionSettings.
   */
  async probeOptions(input: { agentPreset: string; cwd: string; signal?: AbortSignal }): Promise<A2AOptionCatalog> {
    if (!input.agentPreset.startsWith('oneagents-acp-')) {
      throw Object.assign(new Error('probeOptions applies only to oneagents-acp-* presets'), { code: 'OPTION_KIND_MISMATCH' });
    }
    const name = input.agentPreset.slice('oneagents-acp-'.length);
    if (!this.config.agents.includes(name)) {
      throw Object.assign(new Error(`ACP Agent preset "${input.agentPreset}" is not enabled on this host`), {
        code: 'PRESET_UNSUPPORTED',
        availablePresets: ['standard', ...this.config.agents.map(agent => `oneagents-acp-${agent}`)],
      });
    }
    const endpoint = new URL(`/agents/${encodeURIComponent(name)}`, this.config.serviceUrl);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    const handshake = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(60_000), ...(input.signal ? [input.signal] : [])]);
    const link = await connect(endpoint.href, {
      update: () => {},
      permission: async () => ({ outcome: { outcome: 'cancelled' } }),
      question: async () => ({ outcome: { outcome: 'cancelled' } }),
      plan: async () => ({ outcome: { outcome: 'cancelled' } }),
      closed: () => {},
    }, handshake);
    let acpSessionId: string | undefined;
    try {
      const result = await link.rpc.request('session/new', { cwd: input.cwd, mcpServers: [] }, { cancellationSignal: handshake }) as {
        sessionId?: string;
        configOptions?: SessionConfigOption[];
        modes?: { currentModeId?: string; availableModes?: { id: string; name?: string }[] };
      };
      acpSessionId = typeof result.sessionId === 'string' ? result.sessionId : undefined;
      const rawOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
      const configOptions: A2AAcpConfigOption[] = rawOptions
        .filter(opt => opt && typeof opt.id === 'string' && opt.id)
        .map(opt => ({
          id: opt.id,
          ...(typeof opt.name === 'string' && opt.name ? { name: opt.name } : {}),
          ...(typeof opt.category === 'string' && opt.category ? { category: opt.category } : {}),
          ...(typeof opt.currentValue === 'string' && opt.currentValue ? { currentValue: opt.currentValue } : {}),
          options: flattenConfigOptionChoices(opt),
        }));
      const currentOptions: A2AAcpOptionItem[] = configOptions
        .filter(opt => typeof opt.currentValue === 'string' && opt.currentValue)
        .map(opt => ({ id: opt.id, value: opt.currentValue! }));
      const modes = Array.isArray(result.modes?.availableModes)
        ? result.modes!.availableModes.map(m => ({ id: m.id, ...(typeof m.name === 'string' && m.name ? { name: m.name } : {}) }))
        : undefined;
      return {
        kind: 'acp',
        preset: input.agentPreset,
        agent: name,
        current: {
          ...(typeof result.modes?.currentModeId === 'string' && result.modes.currentModeId ? { modeId: result.modes.currentModeId } : {}),
          options: currentOptions,
        },
        ...(modes?.length ? { modes } : {}),
        configOptions,
      };
    } finally {
      if (acpSessionId) {
        await link.rpc.request('session/delete', { sessionId: acpSessionId }, { cancellationSignal: AbortSignal.timeout(5_000) }).catch(() => undefined);
      }
      link.close();
    }
  }
  /** Apply task-scoped ACP options (model-first, fail-closed, never saved to global AgentSessionSettings). */
  private async applyExplicitTaskOptions(
    name: string,
    link: Link,
    sessionId: string,
    capabilities: Capabilities,
    taskOptions: A2AAcpOptions,
    cancellationSignal: AbortSignal,
  ): Promise<{ optionsApplied: number; modeApplied: boolean }> {
    let advertised = capabilities.configOptions;
    let optionsApplied = 0;
    const migrated = (taskOptions.options ?? []).map(item => {
      const id = migrateOptionId(name, item.id);
      const found = advertised.find(opt => opt.id === id);
      const isModel = found?.category === 'model' || id === 'model';
      return { id, value: item.value, ...(isModel ? { model: true as const } : {}) };
    });
    for (const option of replayPinnedOptions(migrated)) {
      const mismatch = pinnedOptionError(name, option, advertised);
      if (mismatch) {
        const currentOpt = advertised.find(item => item.id === option.id);
        const choices = currentOpt ? flattenConfigOptionChoices(currentOpt).map(c => c.value).slice(0, 12) : [];
        const suffix = choices.length ? `. Available for ${option.id}: ${choices.join(', ')}` : '';
        throw Object.assign(new Error(`${mismatch}${suffix}`), { code: 'OPTION_UNAVAILABLE' });
      }
      const current = advertised.find(item => item.id === option.id);
      if (current?.currentValue === option.value) continue;
      const next = await link.rpc.request('session/set_config_option', { sessionId, configId: option.id, value: option.value }, { cancellationSignal });
      advertised = next.configOptions ?? [];
      capabilities.configOptions = advertised;
      optionsApplied += 1;
    }
    if (!taskOptions.modeId) return { optionsApplied, modeApplied: false };
    const modeMismatch = pinnedModeError(name, taskOptions.modeId, capabilities.modes?.availableModes);
    if (modeMismatch) throw Object.assign(new Error(modeMismatch), { code: 'OPTION_UNAVAILABLE' });
    if (capabilities.modes?.currentModeId === taskOptions.modeId) return { optionsApplied, modeApplied: false };
    await link.rpc.request('session/set_mode', { sessionId, modeId: taskOptions.modeId }, { cancellationSignal });
    if (capabilities.modes) capabilities.modes.currentModeId = taskOptions.modeId;
    return { optionsApplied, modeApplied: true };
  }
  /** Replay this Agent's own accepted values. Another Agent's catalog is never consulted. */
  private async applyPinnedSettings(name: string, cwd: string, link: Link, sessionId: string, capabilities: Capabilities, policy: SessionPolicy | undefined, cancellationSignal: AbortSignal): Promise<{ optionsApplied: number; modeApplied: boolean }> {
    const pinned = this.sessionSettings.get(cwd, name);
    let advertised = capabilities.configOptions;
    let optionsApplied = 0;
    for (const option of replayPinnedOptions(pinned?.options ?? [])) {
      // Saved options are preferences, not requirements. An Agent can change
      // its catalog per model (agy acp hides thought_level for its orchestrator
      // models) or after an upgrade; replay only values the live catalog still
      // advertises, then let the client render that catalog. The pin stays
      // saved and applies again when the Agent advertises it once more.
      if (pinnedOptionError(name, option, advertised)) continue;
      const current = advertised.find(item => item.id === option.id);
      if (current?.currentValue === option.value) continue;
      const next = await link.rpc.request('session/set_config_option', { sessionId, configId: option.id, value: option.value }, { cancellationSignal });
      advertised = next.configOptions ?? [];
      capabilities.configOptions = advertised;
      optionsApplied += 1;
    }
    const modeId = pinned?.modeId ?? policy?.initialModeId;
    if (!modeId) return { optionsApplied, modeApplied: false };
    const mismatch = pinned?.modeId
      ? pinnedModeError(name, modeId, capabilities.modes?.availableModes)
      : capabilities.modes?.availableModes.some(mode => mode.id === modeId) ? undefined : 'Configured initial ACP mode is not advertised by the Agent';
    if (mismatch) {
      // A saved mode is best-effort for the same reason as a saved option.
      if (pinned?.modeId) return { optionsApplied, modeApplied: false };
      throw new Error(mismatch);
    }
    if (capabilities.modes?.currentModeId === modeId) return { optionsApplied, modeApplied: false };
    await link.rpc.request('session/set_mode', { sessionId, modeId }, { cancellationSignal });
    if (capabilities.modes) capabilities.modes.currentModeId = modeId;
    return { optionsApplied, modeApplied: true };
  }
  private async connection(agent: Agent, capacityId?: string, callerSignal?: AbortSignal): Promise<Link> {
    await ensureLlmError();
    const operation = (this.connections.get(agent.id) ?? Promise.resolve())
      .catch(() => undefined).then(() => this.openConnection(agent, capacityId, callerSignal));
    this.connections.set(agent.id, operation);
    try { return await operation; }
    finally { if (this.connections.get(agent.id) === operation) this.connections.delete(agent.id); }
  }
  private async openConnection(agent: Agent, capacityId?: string, callerSignal?: AbortSignal): Promise<Link> {
    const name = this.agentName(agent);
    if (!name) throw new Error('ACP is available only in an ACP Agent preset; start a new ACP session');
    const cwd = agent.session.header.cwd;
    if (!cwd) throw new Error('Create the ACP session in a workspace first');
    const endpoint = new URL(`/agents/${encodeURIComponent(name)}`, this.config.serviceUrl);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    const initializationFailure = this.initializationFailures.get(agent.id);
    if (initializationFailure) throw initializationFailure;
    let binding = this.state.get(agent.id);
    if (binding && 'initializationCleanupPending' in binding) throw new Error(recoveryMessage);
    if (binding && (binding.agent !== name || binding.cwd !== cwd || binding.endpoint !== endpoint.href)) {
      const boundary = turnBoundaryOf(this.ctx, agent.session);
      const previousEndpoint = new URL(`/agents/${encodeURIComponent(binding.agent)}`, this.config.serviceUrl);
      previousEndpoint.protocol = endpoint.protocol;
      if (binding.imported || !boundary || boundary.openTurnStartSeq !== null || boundary.lastTurn > 0
        || binding.agent === name || binding.cwd !== cwd || binding.endpoint !== previousEndpoint.href) {
        throw new Error('This session is bound to another ACP Agent or endpoint; start a new session');
      }
      // Capability discovery may bind a draft before its first turn.
      // Retire its transport and commands before initializing the selected Agent.
      (await this.links.get(agent.id))?.close();
      this.links.delete(agent.id);
      this.capabilities.delete(agent.id);
      for (const dispose of this.commandDisposers.get(agent.id) ?? []) dispose();
      this.commandDisposers.delete(agent.id);
      binding = undefined;
    }
    const existing = this.links.get(agent.id);
    if (existing) return existing;
    if (binding?.imported && !binding.sessionId) {
      // Retry the original native identity after its writer releases it; never open an empty replacement.
      binding = { ...await this.importNative(name, cwd, binding.imported.nativeSessionId), imported: binding.imported };
      this.state.save(agent.id, binding);
    }
    const operation = (async () => {
      const openStartedAt = performance.now();
      if (!this.commandContexts.has(agent.id)) {
        const fiber = await agent.ctx.inject(['commands'], scope => {
          this.commandContexts.set(agent.id, scope);
          scope.effect(() => async () => {
            const link = this.links.get(agent.id), active = this.controllers.get(agent.id);
            active?.abort();
            // Keep the response transport alive while the official loop drains
            // cancellation and the plugin commits its diagnostic receipt.
            if (active) try { await agent.whenIdle(); } catch { /* The loop also reports a failed disposal. */ }
            try { (await link)?.close(); } catch { /* Connection setup already failed. */ }
            if (this.links.get(agent.id) === link) this.links.delete(agent.id);
            if (this.commandContexts.get(agent.id) === scope) {
              this.commandContexts.delete(agent.id);
              this.commandScopes.delete(agent.id);
              this.capabilities.delete(agent.id);
              this.commandDisposers.delete(agent.id);
            }
          });
        });
        this.commandScopes.set(agent.id, async () => fiber.dispose());
      }
      const capabilities: Capabilities = { agent: name, commands: [], configOptions: [] };
      this.capabilities.set(agent.id, capabilities);
      this.ensurePlanFallback(agent);
      const interactionSignal = (signal: AbortSignal) => AbortSignal.any([signal, this.lifetime.signal, ...(this.controllers.has(agent.id) ? [this.controllers.get(agent.id)!.signal] : [])]);
      let linkRef: Link | undefined;
      const tWsConnect = performance.now();
      const link = await connect(endpoint.href, {
        update: update => {
          if (this.capabilities.get(agent.id) !== capabilities) return;
          if (update.sessionUpdate === 'available_commands_update') {
            capabilities.commands = update.availableCommands;
            this.publishCommands(agent, update.availableCommands);
          } else if (update.sessionUpdate === 'config_option_update') capabilities.configOptions = update.configOptions;
          else if (update.sessionUpdate === 'current_mode_update' && capabilities.modes) capabilities.modes.currentModeId = update.currentModeId;
          else if (update.sessionUpdate === 'usage_update') {
            const breakdown = update._meta && typeof update._meta === 'object' && !Array.isArray(update._meta)
              && typeof (update._meta as Record<string, unknown>).usage === 'object'
              && (update._meta as Record<string, unknown>).usage !== null
              ? (update._meta as Record<string, unknown>).usage as Record<string, unknown>
              : undefined;
            capabilities.usage = {
              used: update.used,
              size: update.size,
              ...(update.cost ? { cost: update.cost } : {}),
              ...(breakdown ? { breakdown } : {}),
            };
          }
          this.output.get(agent.id)?.(update);
        },
        permission: (p, s) => this.permission(agent, p, interactionSignal(s)),
        question: (p, s) => this.question(agent, p, interactionSignal(s)),
        plan: (p, s) => this.plan(agent, p, interactionSignal(s)),
        closed: closedSessionId => {
          const currentBinding = this.state.get(agent.id);
          if (currentBinding?.sessionId && currentBinding.sessionId !== closedSessionId) return;
          if (this.links.get(agent.id) === operation) this.links.delete(agent.id);
          linkRef?.close();
        },
      }, this.lifetime.signal);
      const wsConnectInitMs = performance.now() - tWsConnect;
      linkRef = link;
      let createdBinding: Binding | undefined;
      try {
        const policy = this.config.sessionPolicies?.find(p => p.cwd === resolve(cwd) && p.agent === name);
        // Bridge permissionMode (approve-reads / approve-all / deny-all) is not
        // sent. Mode and reasoning effort come from ACP 设置: session/set_mode,
        // session/set_config_option, or the settings kept by a native import.
        // initialModeId below still selects an advertised native mode.
        const lifecycle = binding ? 'restore' : 'new';
        const execution = acpMcpExecutionContextForSession(agent.id, cwd);
        const mcpServers = this.mcpServersFor
          ? await this.mcpServersFor({
            sessionId: agent.id, agent: name, cwd, lifecycle,
            ...(link.mcpCapabilities ? { mcpCapabilities: link.mcpCapabilities } : {}),
            ...(execution ? { execution } : {}),
          })
          : [];
        this.lifetime.signal.throwIfAborted();
        callerSignal?.throwIfAborted();
        const params: NewSessionRequest = { cwd, mcpServers, ...(capacityId ? { _meta: { '1agents': { capacityId } } } : {}) };
        const admit = <T>(request: () => Promise<T>): Promise<T> => capacityId
          ? requestWhenAdmitted({
            request,
            signal: callerSignal ? AbortSignal.any([this.lifetime.signal, callerSignal]) : this.lifetime.signal,
            isPending: capacityPendingOf,
            onPending: pending => noteProcessCapacity(agent.id, pending),
            cancel: async () => { await link.rpc.request('_1agents/capacity/cancel', { capacityId }).catch(() => undefined); },
          })
          : request();
        // Queue waits return immediately. This 60s bound covers only the attempt that holds the slot.
        const handshake = () => AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(60_000), ...(callerSignal ? [callerSignal] : [])]);
        const restoreMethod = binding ? binding.restoreMethod ?? (link.supportsResume ? 'session/resume' : 'session/load') : undefined;
        const tRpc = performance.now();
        const result = binding
          ? await admit(() => link.rpc.request(restoreMethod!, { ...params, sessionId: binding.sessionId! }, { cancellationSignal: handshake() }))
          : await admit(() => link.rpc.request('session/new', params, { cancellationSignal: handshake() }));
        const rpcMs = performance.now() - tRpc;
        if (binding && restoreMethod) noteSessionRestore(agent.id, restoreMethod);
        if (!binding) createdBinding = { agent: name, endpoint: endpoint.href, cwd, sessionId: (result as { sessionId: string }).sessionId };
        capabilities.configOptions = result.configOptions ?? capabilities.configOptions;
        capabilities.modes = result.modes ?? undefined;
        // A new session replays only this Agent's accepted settings. Loading an
        // existing session keeps the mode and options already on that session.
        let pinnedSettingsMs = 0;
        let pinnedOptions = 0;
        let pinnedModeApplied = false;
        if (!binding) {
          const tPinned = performance.now();
          const explicitTaskOptions = this.taskOptions.get(agent.id);
          const applied = explicitTaskOptions !== undefined
            ? await this.applyExplicitTaskOptions(name, link, (result as { sessionId: string }).sessionId, capabilities, explicitTaskOptions, handshake())
            : await this.applyPinnedSettings(name, resolve(cwd), link, (result as { sessionId: string }).sessionId, capabilities, policy, handshake());
          pinnedSettingsMs = performance.now() - tPinned;
          pinnedOptions = applied.optionsApplied;
          pinnedModeApplied = applied.modeApplied;
        }
        const tStateSave = performance.now();
        if (createdBinding) this.state.save(agent.id, createdBinding);
        const stateSaveMs = performance.now() - tStateSave;
        const acpSessionId = binding?.sessionId ?? createdBinding?.sessionId;
        const resultMeta = (result as { _meta?: Record<string, unknown> })?._meta;
        const oneagentsMeta = resultMeta && typeof resultMeta['1agents'] === 'object' && resultMeta['1agents'] !== null
          ? resultMeta['1agents'] as Record<string, unknown>
          : undefined;
        const agentSessionId = typeof oneagentsMeta?.agentSessionId === 'string' && oneagentsMeta.agentSessionId.trim()
          ? oneagentsMeta.agentSessionId.trim()
          : undefined;
        try {
          this.onSessionBound?.({
            dshSessionId: agent.id,
            agent: name,
            ...(acpSessionId ? { acpSessionId } : {}),
            ...(agentSessionId ? { agentSessionId } : {}),
            ...(binding?.imported?.nativeSessionId ? { nativeSessionId: binding.imported.nativeSessionId } : {}),
          });
        } catch { /* best-effort: alias registration must never break session attachment */ }
        void link.closed.then(() => { if (this.links.get(agent.id) === operation) this.links.delete(agent.id); });
        emitAdapterTiming('dsh.open_connection', {
          method: restoreMethod ?? 'session/new',
          agent: name,
          dsh_session: agent.id,
          acp_session: acpSessionId,
          mcp_count: mcpServers.length,
          total_ms: performance.now() - openStartedAt,
          ws_connect_init_ms: wsConnectInitMs,
          rpc_ms: rpcMs,
          pinned_settings_ms: pinnedSettingsMs,
          pinned_options: pinnedOptions,
          pinned_mode_applied: pinnedModeApplied,
          state_save_ms: stateSaveMs,
        });
        return link;
      } catch (error) {
        if (binding && isDeletedAcpSession(error)) {
          link.close();
          const deleted = new LlmErrorCtor('Session was deleted', 'SESSION_DELETED');
          // The stream catch replaces unowned errors with ACP_TURN_FAILED. Keep this code.
          ownedFailures.set(deleted, toSafeError(deleted, { origin: 'acp', outcomeUnknown: false }));
          throw deleted;
        }
        let failure = error;
        if (createdBinding) {
          const cleanup = new AbortController();
          try {
            // SDK cancellation alone only notifies the peer, so bound the wait locally as well.
            await Promise.race([
              link.rpc.request('session/close', { sessionId: createdBinding.sessionId! }, { cancellationSignal: cleanup.signal }),
              delay(5000, undefined, { signal: cleanup.signal }).then(() => { throw new Error(recoveryMessage); }),
            ]);
          } catch {
            // Preserve a recovery identity rather than create another process on retry.
            const recoveryError = new Error(recoveryMessage);
            this.initializationFailures.set(agent.id, recoveryError);
            const recovering: RecoveringBinding = { ...createdBinding, initializationCleanupPending: true };
            try { this.state.save(agent.id, recovering); }
            catch { /* The in-memory guard still blocks retry if local storage is also unavailable. */ }
            failure = recoveryError;
          } finally { cleanup.abort(); }
        }
        link.close();
        throw failure;
      }
    })();
    this.links.set(agent.id, operation);
    try { return await operation; }
    catch (error) { if (this.links.get(agent.id) === operation) this.links.delete(agent.id); throw error; }
  }
  /** Ordinary ACP release. The binding, session id, and restore method stay. No session/delete. */
  async releaseSession(sessionId: string): Promise<{ processReleased: true | 'pending'; acp: boolean }> {
    this.taskOptions.delete(sessionId);
    const agent = this.ctx.agents.get(sessionId as never);
    if (!agent) {
      const error = new Error('Session not found') as Error & { code: string };
      error.code = 'SESSION_NOT_FOUND';
      throw error;
    }
    if (!this.agentName(agent)) return { processReleased: true, acp: false };
    const binding = this.state.get(agent.id);
    const pending = this.links.get(agent.id);
    const link = pending ? await pending.catch(() => undefined) : undefined;
    let processReleased: true | 'pending' = 'pending';
    if (link && binding?.sessionId) {
      try {
        const result = await link.rpc.request('session/close', { sessionId: binding.sessionId }, {
          cancellationSignal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(60_000)]),
        }) as { _meta?: Record<string, { processReleased?: unknown } | undefined> } | undefined;
        // The service confirms only after it saw the agent exit and its process lease disappear.
        if (result?._meta?.['1agents']?.processReleased === true) processReleased = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (!/not found|Session not found|-32001/i.test(message)) {
          const wrapped = new Error('Remote session close failed') as Error & { code: string };
          wrapped.code = 'REMOTE_UNAVAILABLE';
          throw wrapped;
        }
      }
      link.close();
      if (this.links.get(agent.id) === pending) this.links.delete(agent.id);
    }
    return { processReleased, acp: true };
  }
  /**
   * Reclaim the agent process of every Session the Host archived. Archiving stops the session's
   * work in DSH, but the ACP process and its device capacity slot belong to the service daemon,
   * so the archive has to close them explicitly instead of leaving them to time out.
   */
  async releaseArchivedSessions(archived: ReadonlySet<string>): Promise<void> {
    for (const sessionId of archived) {
      const pending = this.links.get(sessionId);
      if (!pending) continue;
      try { await this.releaseSession(sessionId); continue; }
      catch { /* Not found (the agent was already gone) or the daemon is unreachable; retry locally. */ }
      try { (await pending)?.close(); } catch { /* Connection setup already failed. */ }
      if (this.links.get(sessionId) === pending) this.links.delete(sessionId);
    }
  }
  /**
   * Controlled delete. ACP session/delete closes the process and marks the record deleted.
   * The DSH session and its history stay. A detached session gets a bare link, so no agent process starts.
   */
  async deleteSession(sessionId: string): Promise<{ processReleased: true | 'pending'; acp: boolean }> {
    this.taskOptions.delete(sessionId);
    await ensureLlmError();
    const agent = this.ctx.agents.get(sessionId as never);
    if (!agent) {
      const error = new Error('Session not found') as Error & { code: string };
      error.code = 'SESSION_NOT_FOUND';
      throw error;
    }
    if (!this.agentName(agent)) return { processReleased: true, acp: false };
    const binding = this.state.get(agent.id);
    if (!binding?.sessionId || 'initializationCleanupPending' in binding) return { processReleased: true, acp: true };
    const pending = this.links.get(agent.id);
    const attached = pending ? await pending.catch(() => undefined) : undefined;
    const link = attached ?? await connect(binding.endpoint, {
      update: () => {},
      permission: async () => ({ outcome: { outcome: 'cancelled' } }),
      question: async () => ({ outcome: 'cancelled' }),
      plan: async () => ({ outcome: 'abandoned' }),
    }, this.lifetime.signal);
    try {
      await link.rpc.request('session/delete', { sessionId: binding.sessionId }, {
        cancellationSignal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(60_000)]),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (!/not found|Session not found|-32001/i.test(message)) {
        const wrapped = new Error('Remote session delete failed') as Error & { code: string };
        wrapped.code = 'REMOTE_UNAVAILABLE';
        throw wrapped;
      }
    } finally {
      link.close();
      if (attached && this.links.get(agent.id) === pending) this.links.delete(agent.id);
    }
    return { processReleased: attached ? 'pending' : true, acp: true };
  }
  async sessionStatus(sessionId: string): Promise<{ attached: boolean; activeTurn: boolean }> {
    const agent = this.ctx.agents.get(sessionId as never);
    if (!agent) return { attached: false, activeTurn: false };
    return { attached: this.links.has(agent.id), activeTurn: this.controllers.has(agent.id) };
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await ensureLlmError();
    const agent = options.sessionId ? this.ctx.agents.get(options.sessionId) : undefined;
    if (!agent || options.purpose) throw new Error('ACP requires a foreground DSH session; auxiliary model calls are unsupported');
    if (this.controllers.has(agent.id)) throw new Error('ACP session already has a running request');
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    signal.addEventListener('abort', () => controller.abort(), { once: true });
    this.controllers.set(agent.id, controller);
    const queue = new Queue<StreamChunk>();
    const task = this.run(agent, options, signal, queue).then(() => queue.end(), error => queue.end(error));
    this.jobs.add(task);
    try { yield* queue.read(); }
    finally { controller.abort(); await task; this.jobs.delete(task); this.controllers.delete(agent.id); }
  }
  private async permission(agent: Agent, params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    const allow = params.options.find(o => o.kind === 'allow_once');
    const deny = params.options.find(o => o.kind === 'reject_once');
    if (!allow) return { outcome: { outcome: 'cancelled' } };
    // DSH full access never asks, so its approval service would reject every ACP request. The user's switch to
    // full access is the grant: allow without asking. The fold reads only an explicit sandbox/mode switch.
    if (this.ctx.sessionProjections.stateOf(agent.session, 'sandboxMode') === 'danger-full-access') {
      return { outcome: { outcome: 'selected', optionId: allow.optionId } };
    }
    const toolCall = params.toolCall;
    // ACP tool calls carry their own structured facts; never correlate with DSH `tools/pre-execute`.
    const facts = normalizeAcpToolFacts(toolCall);
    const toolName = (canonicalPermissionToolTitle(toolCall.name, toolCall.kind, facts?.argv) ?? toolCall.title) || 'ACP tool';
    const reason = JSON.stringify(toolCall.rawInput ?? toolCall.content ?? {}, null, 2);
    // An A2A turn also offers the approval to the workbench; the first answer wins. The tool call id keeps
    // each call its own request, so an earlier approval never covers a later identical command.
    const body: unknown[] = [toolCall.toolCallId, toolName, reason];
    if (facts) body.push([facts.toolKind, facts.argv ?? null, facts.paths ?? null, facts.risk ?? null]);
    const { value: result, requestId } = await this.withProcessRequest(agent, signal, { kind: 'permission', body,
      toolTitle: toolName.slice(0, 500), toolDetail: reason.slice(0, 16 * 1024),
      ...(facts ? { toolKind: facts.toolKind, ...(facts.argv ? { argv: facts.argv } : {}), ...(facts.paths ? { paths: facts.paths } : {}), ...(facts.risk ? { risk: facts.risk } : {}) } : {}),
      local: async localSignal => {
        const decision = await this.ctx.approval.request({ agent, toolName, reason, signal: localSignal });
        return { outcome: decision === 'allowed-once' ? 'approved' : decision === 'rejected' ? 'rejected' : 'cancelled' };
      } });
    // A workbench rejection without stopTask carries a reason: forward it into the child session so it can adjust
    // instead of blindly retrying. The local UI path has no requestId and no note, so it keeps its old behavior.
    if (requestId && result.outcome === 'rejected' && !result.stopTask && typeof result.note === 'string' && result.note.trim()) {
      steerApprovalRejectionNote(agent, { requestId, toolName, note: result.note });
    }
    const selected = result.outcome === 'approved' ? allow : result.outcome === 'rejected' ? deny : undefined;
    return { outcome: selected ? { outcome: 'selected', optionId: selected.optionId } : { outcome: 'cancelled' } };
  }
  private questionsOf(p: JsonObject): ProcessQuestionInput[] {
    return (Array.isArray(p.questions) ? p.questions : []).map((value, i) => {
      const q = object(value);
      const id = typeof q.id === 'string' && q.id.trim() !== '' ? q.id.trim() : String(i);
      const options = Array.isArray(q.options)
        ? q.options
          .map(item => {
            if (typeof item === 'string') {
              const label = item.trim();
              return label ? { label } : undefined;
            }
            const o = object(item);
            const label = typeof o.label === 'string' ? o.label.trim() : '';
            if (!label) return undefined;
            return { label, ...(typeof o.description === 'string' && o.description.trim() ? { description: o.description } : {}) };
          })
          .filter((opt): opt is { label: string; description?: string } => opt !== undefined)
        : undefined;
      return {
        id,
        question: String(q.question ?? ''),
        ...(typeof q.header === 'string' && q.header.trim() ? { header: q.header } : {}),
        ...(options && options.length > 0 ? { options } : {}),
        multiSelect: q.multiSelect === true || q.is_multi_select === true || q.multi_select === true,
      };
    });
  }
  private async askQuestions(agent: Agent, questions: ProcessQuestionInput[], signal: AbortSignal): Promise<JsonObject> {
    try {
      const result = await this.ctx.userQuestions.ask({ agent, questions, signal });
      const { answers, answerDetails } = buildLocalAnswerPayload(questions, result.answers);
      const hasOtherText = Object.values(answerDetails).some(detail => typeof detail.otherText === 'string');
      return { outcome: 'accepted', answers, ...(hasOtherText ? { answerDetails } : {}) };
    } catch (error) {
      if (signal.aborted) return { outcome: 'cancelled' };
      throw error;
    }
  }
  private async collectInteractiveQuestionAnswers(
    agent: Agent,
    questions: NormalizedQuestion[],
    signal: AbortSignal,
  ): Promise<
    | { outcome: 'accepted'; answerItems: QuestionAnswerItem[] }
    | { outcome: 'cancelled'; errorCode: 'ASK_CANCELLED' | 'ASK_ABORTED' | 'OTHER_REQUIRES_TEXT' | 'ANSWER_REJECTED' }
    | { outcome: 'unavailable' }
  > {
    const hasLocalUi = typeof this.ctx.userQuestions?.ask === 'function';
    const hasWorkbench = Boolean(this.processRequests && currentA2AExecution(agent.id));
    if (!hasLocalUi && !hasWorkbench) return { outcome: 'unavailable' };
    let capturedAnswerItems: QuestionAnswerItem[] | undefined;
    let capturedCancelCode: 'ASK_CANCELLED' | 'ASK_ABORTED' | 'OTHER_REQUIRES_TEXT' | 'ANSWER_REJECTED' | undefined;
    try {
      const { value } = await this.withProcessRequest(agent, signal, {
        kind: 'question',
        body: questions,
        questions,
        local: async askSignal => {
          if (!hasLocalUi) return { outcome: 'unavailable' };
          try {
            const result = await this.ctx.userQuestions.ask({ agent, questions, signal: askSignal });
            const { answers, answerDetails } = buildLocalAnswerPayload(questions, result.answers);
            const hasOtherText = Object.values(answerDetails).some(detail => typeof detail.otherText === 'string');
            capturedAnswerItems = result.answers.map(a => ({
              id: a.id,
              selected: Array.isArray(a.selected) ? a.selected.map(String) : [],
              ...(typeof a.custom === 'string' && a.custom !== '' ? { custom: a.custom } : {}),
            }));
            return { outcome: 'accepted', answers, ...(hasOtherText ? { answerDetails } : {}) };
          } catch (error) {
            const code = typeof (error as { code?: unknown } | null)?.code === 'string'
              ? (error as { code: string }).code
              : undefined;
            if (askSignal.aborted || code === 'ASK_ABORTED') {
              capturedAnswerItems = undefined;
              capturedCancelCode = 'ASK_ABORTED';
              return { outcome: 'cancelled' };
            }
            if (code === 'ASK_CANCELLED') {
              capturedAnswerItems = undefined;
              capturedCancelCode = 'ASK_CANCELLED';
              return { outcome: 'cancelled' };
            }
            // A local "other" answer without text is a validation error, not an accepted answer. Clear any
            // captured items and let it surface so the card fails closed instead of reaching the agent.
            if (error instanceof LocalAnswerError || code === 'OTHER_REQUIRES_TEXT' || code === 'ANSWER_REJECTED') {
              capturedAnswerItems = undefined;
              capturedCancelCode = error instanceof LocalAnswerError ? error.code : code as 'OTHER_REQUIRES_TEXT' | 'ANSWER_REJECTED';
              throw error;
            }
            throw error;
          }
        },
      });
      if (value.outcome === 'unavailable') return { outcome: 'unavailable' };
      if (value.outcome !== 'accepted') {
        const errorCode = capturedCancelCode ?? (signal.aborted ? 'ASK_ABORTED' : 'ASK_CANCELLED');
        return { outcome: 'cancelled', errorCode };
      }
      if (capturedAnswerItems && capturedAnswerItems.length > 0) {
        return { outcome: 'accepted', answerItems: capturedAnswerItems };
      }
      const rawAnswers = typeof value.answers === 'object' && value.answers !== null
        ? (value.answers as Record<string, unknown>)
        : {};
      const derived: QuestionAnswerItem[] = questions.map(q => {
        const v = rawAnswers[q.question];
        const selected = Array.isArray(v)
          ? v.map(String).filter(s => s !== '')
          : typeof v === 'string' && v !== ''
            ? [v]
            : [];
        return { id: q.id, selected };
      });
      return { outcome: 'accepted', answerItems: derived };
    } catch (error) {
      const code = typeof (error as { code?: unknown } | null)?.code === 'string'
        ? (error as { code: string }).code
        : undefined;
      if (signal.aborted || code === 'ASK_ABORTED') return { outcome: 'cancelled', errorCode: 'ASK_ABORTED' };
      if (code === 'ASK_CANCELLED') return { outcome: 'cancelled', errorCode: 'ASK_CANCELLED' };
      if (code === 'OTHER_REQUIRES_TEXT' || code === 'ANSWER_REJECTED') return { outcome: 'cancelled', errorCode: code };
      if (code === 'NO_PROVIDER' || code === 'CALLER_NOT_LIVE' || code === 'DELEGATED_CALLER') {
        return { outcome: 'unavailable' };
      }
      return { outcome: 'unavailable' };
    }
  }
  private async askPlan(agent: Agent, content: string, signal: AbortSignal): Promise<JsonObject> {
    try {
      const result = await this.ctx.userQuestions.ask({ agent, signal, questions: [{ id: 'plan', question: 'ACP Agent 请求执行计划', detail: content, options: [{ label: '批准' }, { label: '拒绝' }], intent: { kind: 'plan-review', approve: '批准' } }] });
      return { outcome: result.answers[0]?.selected.includes('批准') ? 'approved' : 'rejected' };
    } catch (error) { if (signal.aborted) return { outcome: 'abandoned' }; throw error; }
  }
  private async question(agent: Agent, p: JsonObject, signal: AbortSignal): Promise<JsonObject> {
    const questions = this.questionsOf(p);
    const { value } = await this.withProcessRequest(agent, signal, { kind: 'question', body: questions, questions, local: askSignal => this.askQuestions(agent, questions, askSignal) });
    return value;
  }
  private async plan(agent: Agent, p: JsonObject, signal: AbortSignal): Promise<JsonObject> {
    const planContent = String(p.planContent ?? '');
    const { value } = await this.withProcessRequest(agent, signal, { kind: 'plan', body: planContent, planContent, local: askSignal => this.askPlan(agent, planContent, askSignal) });
    return value;
  }
  /** The workbench answer completes this wait. A later A2A user message does not. */
  private async withProcessRequest(agent: Agent, signal: AbortSignal, spec: {
    kind: 'question' | 'plan' | 'permission'; body: unknown; questions?: ProcessQuestionInput[]; planContent?: string;
    toolTitle?: string; toolDetail?: string;
    toolKind?: PermissionToolKind; argv?: string[]; paths?: string[]; risk?: PermissionRisk;
    local: (signal: AbortSignal) => Promise<JsonObject>;
  }): Promise<{ value: JsonObject; requestId?: string }> {
    const fallback = spec.kind === 'plan' ? 'abandoned' : 'cancelled';
    if (!this.processRequests) return { value: await spec.local(signal) };
    const binding = currentA2AExecution(agent.id);
    if (!binding) return { value: await spec.local(signal) };
    const requestId = `prc-${createHash('sha256').update(JSON.stringify([binding.jobId, binding.attemptId, spec.kind, spec.body])).digest('hex').slice(0, 32)}`;
    let opened: { requestId: string };
    try { opened = await this.processRequests.open({ requestId, jobId: binding.jobId, attemptId: binding.attemptId, sessionId: agent.id, kind: spec.kind, questions: spec.questions, planContent: spec.planContent,
      ...(spec.toolTitle ? { toolTitle: spec.toolTitle, toolDetail: spec.toolDetail,
        ...(spec.toolKind ? { toolKind: spec.toolKind, ...(spec.argv ? { argv: spec.argv } : {}), ...(spec.paths ? { paths: spec.paths } : {}), ...(spec.risk ? { risk: spec.risk } : {}) } : {}) } : {}) }); }
    catch { return { value: await spec.local(signal) }; }
    if (signal.aborted) {
      try { await this.reportProcess(binding.jobId, opened.requestId, fallback, undefined, `dsh-cancel:${opened.requestId}`); }
      catch { /* cleanup only: an unreachable gateway leaves the card to expire */ }
      return { value: { outcome: fallback }, requestId: opened.requestId };
    }
    const child = new AbortController(), waitAbort = new AbortController();
    const stop = () => { child.abort(signal.reason); waitAbort.abort(signal.reason); };
    signal.addEventListener('abort', stop, { once: true });
    const localTask = spec.local(child.signal);
    const remoteTask = this.processRequests.wait({ jobId: binding.jobId, requestId: opened.requestId, signal: AbortSignal.any([signal, waitAbort.signal]) });
    void localTask.catch(() => {});
    void remoteTask.catch(() => {});
    try {
      const winner = await Promise.race([
        localTask.then(value => ({ source: 'local' as const, value })),
        remoteTask.then(value => ({ source: 'workbench' as const, value })),
      ]);
      if (winner.source === 'local') {
        waitAbort.abort();
        const outcome = typeof winner.value.outcome === 'string' ? winner.value.outcome : fallback;
        const answers = winner.value.answers as Record<string, string | string[]> | undefined;
        const reportedDetails = winner.value.answerDetails as Record<string, ProcessAnswerDetail> | undefined;
        // A legacy-only local answer (no custom text) still has to be reported as a structured answer:
        // wrap each value in { value } so the gateway never has to accept an answers-only report.
        const answerDetails = reportedDetails ?? (answers
          ? Object.fromEntries(Object.entries(answers).map(([key, value]) => [key, { value }]))
          : undefined);
        const closed = outcome === 'cancelled' || outcome === 'abandoned';
        // A real click in the DSH desktop UI is a person decision relayed for its page. Cancel/abandon
        // fallbacks are cleanup, not an answer, so they never claim to be a person.
        try {
          // Wait for the durable gateway decision before handing the answer to the ACP agent. A 400 here
          // (for example an "other" answer without text) must never be delivered as an accepted answer.
          await this.reportProcess(binding.jobId, opened.requestId, outcome, answers,
            closed ? `dsh-cancel:${opened.requestId}` : `dsh-ui:${opened.requestId}`,
            closed ? undefined : { asPerson: true, answerDetails });
        } catch (error) {
          try { await this.reportProcess(binding.jobId, opened.requestId, fallback, undefined, `dsh-cancel:${opened.requestId}`); }
          catch { /* best-effort cleanup so no card stays pending */ }
          if (!closed) throw new LocalAnswerError('ANSWER_REJECTED',
            `Gateway refused the process request answer: ${error instanceof Error ? error.message : String(error)}`);
        }
        return { value: winner.value, requestId: opened.requestId };
      }
      child.abort();
      return { value: acpFromProcessView(spec.kind, winner.value), requestId: opened.requestId };
    } catch (error) {
      child.abort(); waitAbort.abort();
      if (signal.aborted) {
        try { await this.reportProcess(binding.jobId, opened.requestId, fallback, undefined, `dsh-cancel:${opened.requestId}`); }
        catch { /* cleanup only */ }
        return { value: { outcome: fallback }, requestId: opened.requestId };
      }
      // ANSWER_REJECTED already closed the card in the local-wins branch; don't report a second cancel.
      if (!(error instanceof LocalAnswerError && error.code === 'ANSWER_REJECTED')) {
        try { await this.reportProcess(binding.jobId, opened.requestId, fallback, undefined, `dsh-cancel:${opened.requestId}`); }
        catch { /* cleanup only; the original error is what the caller must see */ }
      }
      throw error;
    } finally { signal.removeEventListener('abort', stop); }
  }
  private reportProcess(jobId: string, requestId: string, outcome: string, answers?: Record<string, string | string[]>,
    clientRequestId?: string, options?: { asPerson?: boolean; answerDetails?: Record<string, ProcessAnswerDetail> }): Promise<void> {
    return this.processRequests!.report({ jobId, requestId, clientRequestId: clientRequestId ?? `dsh-ui:${requestId}`, outcome,
      ...(answers ? { answers } : {}), ...(options?.answerDetails ? { answerDetails: options.answerDetails } : {}),
      ...(options?.asPerson ? { asPerson: true } : {}) });
  }
  private async run(agent: Agent, options: GenerateOptions, signal: AbortSignal, queue: Queue<StreamChunk>): Promise<void> {
    const cwd = agent.session.header.cwd;
    if (!cwd) throw new Error('Create the ACP session in a workspace first');
    if (this.agentName(agent) !== options.model) throw new Error('ACP is available only in its matching Agent preset; start a new ACP session');
    // Only newly admitted input goes to the stateful remote Agent. Its native
    // conversation already owns prior turns and tool results.
    const importedIds = new Set(this.state.get(agent.id)?.imported?.messageIds ?? []);
    const selection = selectPromptInput(options.messages, importedIds);
    if (selection.kind === 'noop') {
      // This step carries only a DSH-injected user message, such as the `user-approval` notice that follows a
      // mid-turn policy change. Nothing is forwarded and nothing failed: finishing the step lets DSH complete
      // the turn and consume the next queued message instead of aborting it with a misleading prompt error.
      queue.push({ type: 'finish', reason: { kind: 'stop' } });
      return;
    }
    const input = selection.input;
    const hostService = <T>(serviceName: string): T | undefined => {
      const getter = (this.ctx as unknown as { get?: (key: string) => unknown } | undefined)?.get;
      if (typeof getter === 'function') return getter.call(this.ctx, serviceName) as T | undefined;
      return (this.ctx as unknown as Record<string, unknown> | undefined)?.[serviceName] as T | undefined;
    };
    const durableMessages = collectDurableUserMessages(
      agent.session as unknown as { snapshotEvents?: () => readonly { type?: unknown; data?: unknown }[] } | undefined,
      input,
    );
    const text = await materializePromptText(selection, {
      attachments: hostService<DshAttachmentStoreLike>('attachments'),
      fs: hostService<DshFsPathMapperLike>('fs'),
      durableMessages,
      signal,
    });
    const requestId = 'dsh-' + createHash('sha256').update(JSON.stringify([agent.id, input.map(m => m.id)])).digest('hex');
    const endpoint = new URL(`/agents/${encodeURIComponent(options.model)}`, this.config.serviceUrl); endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    let binding = this.state.get(agent.id);
    if (binding && (binding.agent !== options.model || binding.cwd !== cwd || binding.endpoint !== endpoint.href)) throw new Error('This session is bound to another ACP Agent or endpoint; start a new session');
    const seen = new Set<number>();
    const tools = new Map<string, RemoteTool>();
    const emittedTools = new Map<string, RemoteTool>();
    const answeredAskIds = new Set<string>();
    const subagentMirror = new AcpSubagentMirror(this.ctx, agent, requestId);
    let lastTodosJson = '';
    const syncTodos = (todos: TodoItem[] | undefined) => {
      if (!todos) return;
      if (todos.length === 0 && lastTodosJson === '') return;
      const serialized = JSON.stringify(todos);
      if (serialized === lastTodosJson) return;
      lastTodosJson = serialized;
      try {
        const session = agent.session as unknown as { append?: (type: string, data: unknown) => unknown } | undefined;
        if (typeof session?.append === 'function') session.append('todo/write', { todos });
      } catch {
        // Ignore when the host session does not register the todo/write event.
      }
    };
    type BufferedTextChunk = { text: string; identity: Pick<AcpStream, 'messagePhase' | 'messageId'> };
    let pendingAskFallback: BufferedTextChunk[] = [];
    const hasPendingAskTool = () => [...tools.values()].some(
      t => typeof t.toolCallId === 'string' && t.toolCallId !== ''
        && isAskQuestionTool(t) && t.status !== 'completed' && t.status !== 'failed'
        && !answeredAskIds.has(t.toolCallId),
    );
    const boundary = turnBoundaryOf(this.ctx, agent.session);
    const stepStart = boundary?.lastStepStartSeq == null ? undefined : agent.session.eventAt(boundary.lastStepStartSeq);
    const turn = boundary?.lastTurn ?? 0;
    const step = stepStart?.type === 'step/start' ? stepStart.data.step : 0;
    let index = 0, current: 'text' | 'reasoning' | undefined, content = '', answer = '';
    let hasPhasedText = false, streamedFinalAnswer = false;
    let currentStream: AcpStream | undefined;
    let activeRequestId = requestId;
    let promptText = text;
    let seqOffset = 0;
    let maxEmittedSeq = 0;
    let askRound = 0;
    const MAX_ASK_ROUNDS = 10;
    let mirrorOutcome: 'completed' | 'aborted' | 'error' = 'error';
    const acpStream = { turn, step, requestId };
    const endBlock = () => { if (current) { queue.push({ type: 'block-end', index, block: { type: current, text: content, acpStream: currentStream } as ContentBlock }); index++; current = undefined; currentStream = undefined; content = ''; } };
    const emitToolSnapshot = (tool: RemoteTool, sequence: number) => {
      endBlock();
      if (sequence > maxEmittedSeq) maxEmittedSeq = sequence;
      const block = { type: 'text' as const, text: '', acpTool: { turn, step, requestId, sequence, tool } };
      queue.push({ type: 'block-start', index, blockType: 'text' });
      queue.push({ type: 'block-end', index, block });
      index++;
    };
    const emit = (kind: 'text' | 'reasoning', text: string, identity: Pick<AcpStream, 'messagePhase' | 'messageId'> = {}) => {
      if (!text) return;
      const stream = { ...acpStream, ...identity };
      if (current !== kind || currentStream?.messagePhase !== stream.messagePhase || currentStream?.messageId !== stream.messageId) {
        endBlock(); current = kind; currentStream = stream;
        queue.push({ type: 'block-start', index, blockType: kind, acpStream: stream } as StreamChunk);
      }
      content += text;
      if (kind === 'text') {
        answer += text;
        if (identity.messagePhase !== undefined) hasPhasedText = true;
        if (identity.messagePhase === 'final_answer') streamedFinalAnswer = true;
      }
      const chunk = kind === 'text' ? { type: 'text-delta' as const, index, text, acpStream: stream } : { type: 'reasoning-delta' as const, index, text, acpStream: stream };
      queue.push(chunk);
    };
    const flushPendingAskFallback = () => {
      if (pendingAskFallback.length === 0) return;
      const buffered = pendingAskFallback;
      pendingAskFallback = [];
      for (const item of buffered) emit('text', item.text, item.identity);
    };
    const update = (u: SessionUpdate) => {
      const meta = u._meta?.['1agents'] as JsonObject | undefined;
      if (meta?.turnId !== activeRequestId) return;
      if (typeof meta.sequence !== 'number' || !Number.isFinite(meta.sequence)) return;
      // Normalize negative zero so the recorded stream sequence is lossless JSON.
      const rawSequence = Object.is(meta.sequence, -0) ? 0 : meta.sequence;
      if (seen.has(rawSequence)) return;
      seen.add(rawSequence);
      const sequence = seqOffset + rawSequence;
      if (u.sessionUpdate === 'plan') {
        syncTodos(extractTodosFromPlan(u));
        return;
      }
      if ((u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk')
        && u.content.type === 'text' && typeof u.content.text === 'string') {
        const identity: Pick<AcpStream, 'messagePhase' | 'messageId'> = {
          ...(meta.messagePhase === 'commentary' || meta.messagePhase === 'final_answer' ? { messagePhase: meta.messagePhase } : {}),
          ...(typeof meta.messageId === 'string' ? { messageId: meta.messageId } : {}),
        };
        if (u.sessionUpdate === 'agent_message_chunk' && hasPendingAskTool()) {
          // Buffer plain-text CLI fallback emitted after a pending `ask_question`
          // so DSH does not duplicate the interactive QuestionComposer card in prose.
          pendingAskFallback.push({ text: u.content.text, identity });
          return;
        }
        emit(u.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning', u.content.text, identity);
      }
      else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
        if (answeredAskIds.has(u.toolCallId)) return;
        if (subagentMirror.handleToolEvent(u, sequence)) return;
        const tool = mergeTool(tools.get(u.toolCallId), u);
        tools.set(u.toolCallId, tool);
        if (!hasPendingAskTool()) flushPendingAskFallback();
        syncTodos(extractTodosFromTool(tool));
        subagentMirror.noteParentInvoke(tool);
        const compacted = compactRemoteTool(tool);
        if (!shouldEmitToolUpdate(emittedTools.get(u.toolCallId), compacted)) return;
        emittedTools.set(u.toolCallId, compacted);
        // Known stream records preserve plugin metadata across save/reload.
        // Empty text is inert; only the plugin projects it into remote Tool cards.
        emitToolSnapshot(compacted, sequence);
      }
    };
    let active: Awaited<ReturnType<typeof connect>> | undefined;
    let requestSent = false, nativeConfirmed = false;
    const save = async (action: () => Promise<unknown>) => {
      try { await action(); } catch {
        throw publicFailure(toSafeError(undefined, { origin: 'dsh', operationId: requestId,
          outcomeUnknown: requestSent && !nativeConfirmed }), requestId);
      }
    };
    let diagnosticId: string | undefined;
    const cancelled = (outcomeUnknown: boolean, origin: 'dsh' | 'acp' = 'dsh'): LlmError => publicFailure(
      toSafeError(new DOMException('ACP execution cancelled.', 'AbortError'), { origin, operationId: requestId, outcomeUnknown }), requestId);
    const cancel = () => { if (binding?.sessionId) void active?.rpc.notify('session/cancel', { sessionId: binding.sessionId }).catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (/^\/(?:usage|quota)\s*$/i.test(promptText.trim())) {
        const usageReport = await this.fetchAgentUsage(options.model, signal);
        signal.throwIfAborted();
        if (usageReport?.supported) {
          const reply = usageReport.formatted
            || (usageReport.error ? `查询配额失败：${usageReport.error}` : '未获取到配额数据。');
          emit('text', reply, { messagePhase: 'final_answer' });
          endBlock();
          mirrorOutcome = 'completed';
          queue.push({ type: 'finish', reason: { kind: 'stop' } });
          return;
        }
      }
      if (this.diagnostics) await save(async () => {
        const turnStartSeq = boundary?.openTurnStartSeq;
        if (turnStartSeq == null) throw new Error('ACP diagnostic turn boundary is unavailable');
        // Old failed turns may have no assistant message separating their input.
        // Only this turn's admitted user messages can own this attempt's facts.
        const admittedIds = new Set(agent.session.snapshotEvents().flatMap(event =>
          event.type === 'user/message' && event.seq > turnStartSeq ? [event.data.id] : []));
        const admitted = input.filter(message => message.id !== undefined && admittedIds.has(message.id));
        diagnosticId = await this.diagnostics!.begin({ sessionId: agent.id, turn,
          turnStartSeq, stepStartSeq: boundary?.lastStepStartSeq ?? 0, nativeRequestId: requestId,
          messageIds: [...new Set(admitted.flatMap(m => m.id === undefined ? [] : [m.id]))],
          requestIds: [...new Set(admitted.flatMap(m => {
            const source = sourceOf(m);
            return m.role === 'user' && isForwardableSource(source?.kind) && typeof source?.rpcId === 'string' ? [source.rpcId] : [];
          }))],
        });
      });
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        try {
          this.output.set(agent.id, update);
          const capacityId = input.flatMap(message => {
            const source = sourceOf(message);
            return message.role === 'user' && source?.kind === 'user' && typeof source.rpcId === 'string'
              && source.rpcId.startsWith('a2a-') ? [source.rpcId] : [];
          })[0];
          try {
            active = await this.connection(agent, capacityId, signal);
            noteProcessReady(agent.id);
          } catch (error) {
            noteProcessCapacity(agent.id, undefined);
            throw error;
          }
          binding = this.state.get(agent.id)!;
          signal.throwIfAborted();
          if (diagnosticId && askRound === 0) await save(() => this.diagnostics!.submitted(diagnosticId!));
          signal.throwIfAborted();
          requestSent = true;
          const result = await active.rpc.request('session/prompt', { sessionId: binding.sessionId!, prompt: [{ type: 'text', text: promptText }],
            _meta: { '1agents': { turnManaged: true, turnId: activeRequestId, requestId: activeRequestId } } }, { cancellationSignal: signal });
          nativeConfirmed = true;
          if (diagnosticId && askRound === 0) await save(() => this.diagnostics!.confirmed(diagnosticId!));
          // A received terminal reply establishes the outcome even if the consumer
          // just aborted. Preserve cancellation without emitting any more chunks.
          if (signal.aborted) {
            pendingAskFallback = [];
            mirrorOutcome = 'aborted';
            throw cancelled(false, result.stopReason === 'cancelled' ? 'acp' : 'dsh');
          }
          let askHandledByHost = false;
          if (result.stopReason !== 'cancelled' && askRound < MAX_ASK_ROUNDS) {
            const pendingAsk = [...tools.values()].reverse().find(
              t => typeof t.toolCallId === 'string' && t.toolCallId !== ''
                && isAskQuestionTool(t) && t.status !== 'completed' && t.status !== 'failed'
                && !answeredAskIds.has(t.toolCallId),
            );
            const pendingAskId = pendingAsk?.toolCallId;
            const pendingQuestions = pendingAsk ? extractQuestionItems(pendingAsk) : [];
            if (pendingAsk && pendingAskId && pendingQuestions.length > 0) {
              endBlock();
              const collected = await this.collectInteractiveQuestionAnswers(agent, pendingQuestions, signal);
              if (collected.outcome === 'accepted') {
                // Native UI handled the question; discard CLI plain-text fallback.
                pendingAskFallback = [];
                const settledAsk = compactRemoteTool({
                  ...pendingAsk,
                  status: 'completed',
                  content: [{ type: 'content', content: { type: 'text', text: JSON.stringify({ answers: collected.answerItems }) } }],
                });
                emittedTools.set(pendingAskId, settledAsk);
                answeredAskIds.add(pendingAskId);
                emitToolSnapshot(settledAsk, maxEmittedSeq + 1);
                askRound += 1;
                activeRequestId = `${requestId}:q${askRound}`;
                promptText = formatQuestionAnswersForPrompt(pendingQuestions, collected.answerItems);
                seqOffset = maxEmittedSeq + 10;
                seen.clear();
                tools.clear();
                answer = '';
                hasPhasedText = false;
                streamedFinalAnswer = false;
                requestSent = false;
                nativeConfirmed = false;
                attempt = -1;
                continue;
              }
              if (collected.outcome === 'cancelled') {
                // Native UI handled cancellation; discard CLI plain-text fallback.
                askHandledByHost = true;
                pendingAskFallback = [];
                const { content: _dropContent, ...pendingBase } = pendingAsk;
                const cancelledAsk = compactRemoteTool({
                  ...pendingBase,
                  status: 'failed',
                  rawOutput: { code: collected.errorCode },
                });
                emittedTools.set(pendingAskId, cancelledAsk);
                emitToolSnapshot(cancelledAsk, maxEmittedSeq + 1);
                if (signal.aborted) {
                  mirrorOutcome = 'aborted';
                  throw cancelled(false, 'dsh');
                }
              } else {
                // Non-interactive host: keep the plain-text fallback visible.
                flushPendingAskFallback();
              }
            }
          }
          if (!askHandledByHost) flushPendingAskFallback();
          const meta = result._meta?.['1agents'] as JsonObject | undefined;
          const hasTerminalAnswer = typeof meta?.finalAnswer === 'string' && (meta.finalAnswer.length > 0 || hasPhasedText);
          if (!askHandledByHost && typeof meta?.finalAnswer === 'string' && (!answer || (hasPhasedText && !streamedFinalAnswer))) {
            emit('text', meta.finalAnswer, { messagePhase: 'final_answer' });
          }
          endBlock();
          if (hasTerminalAnswer) {
            // The terminal answer is authoritative even when it is empty for phased turns.
            // For unphased turns, an empty terminal answer must not overwrite streamed text
            // or force a missing-final-answer failure after a valid tool-only end_turn.
            const block = { type: 'text' as const, text: '', acpResult: { ...acpStream, finalAnswer: meta.finalAnswer } };
            queue.push({ type: 'block-start', index, blockType: 'text' });
            queue.push({ type: 'block-end', index, block });
            index++;
          }
          if (result.stopReason === 'cancelled') {
            mirrorOutcome = 'aborted';
            throw cancelled(false, 'acp');
          }
          mirrorOutcome = 'completed';
          queue.push({ type: 'finish', reason: result.stopReason === 'max_tokens' ? { kind: 'max-tokens' } : { kind: 'stop' } });
          return;
        } catch (error) {
          if (isLlmError(error)) throw error;
          if (isCancellationRejection(error, signal)) { mirrorOutcome = 'aborted'; endBlock(); throw cancelled(requestSent); }
          // An idle-reaped session can detach right before session/prompt arrives.
          // requireSession rejects with -32001 before touching the agent, so re-attach once via session/load.
          const detachedSession = error instanceof RequestError && error.code === -32001
            && /not attached/i.test(error.message) && !nativeConfirmed && Boolean(binding?.sessionId);
          if (detachedSession && attempt < Math.max(1, this.config.reconnectAttempts)) {
            const stale = active;
            const current = this.links.get(agent.id);
            if (current && (await current.catch(() => undefined)) === stale) this.links.delete(agent.id);
            stale?.close();
            requestSent = false;
            continue;
          }
          // Only transport loss is retried. The managed request ID makes an
          // uncertain delivery idempotent; provider errors remain errors.
          if (error instanceof RequestError || (active && active.ws.readyState === 1) || attempt >= this.config.reconnectAttempts) {
            const transportLost = !active || active.ws.readyState !== 1;
            // The negotiated service sends its canonical projection directly in
            // RequestError.data. Other native and transport errors remain raw.
            const projected = serviceProjection(error);
            const safe = toSafeError(projected ?? error, { trustedProjection: projected !== undefined,
              origin: transportLost ? 'transport' : 'dsh', operationId: requestId,
              outcomeUnknown: projected ? projected.outcomeUnknown === true : transportLost && requestSent });
            // A pending import has no service identity while its original
            // writer owns the native session. Retain that local explanation
            // without copying the failed restoration's provider message.
            if (!requestSent && binding?.imported && !binding.sessionId && safe.category === 'unknown') {
              safe.message = 'The imported ACP session is not ready; check for an active writer before retrying.';
            }
            // Complete facts are saved in the plugin domain before the official
            // host normalizes this ordinary LlmError.
            throw publicFailure(safe, requestId);
          }
          await delay(this.config.reconnectDelayMs, undefined, { signal });
        } finally { active = undefined; }
      }
    } catch (error) {
      const failure = isCancellationRejection(error, signal) ? cancelled(requestSent && !nativeConfirmed) : error;
      if (diagnosticId) {
        const safe = failure instanceof Error && ownedFailures.get(failure) || toSafeError(failure, {
          origin: 'dsh', operationId: requestId, outcomeUnknown: requestSent && !nativeConfirmed });
        try { await this.diagnostics!.settle(diagnosticId, safe); } catch {
          throw publicFailure(toSafeError(undefined, { origin: 'dsh', operationId: requestId,
            outcomeUnknown: requestSent && !nativeConfirmed }), requestId);
        }
      }
      throw failure instanceof Error && ownedFailures.has(failure) ? failure : publicFailure(toSafeError(failure, {
        origin: 'dsh', operationId: requestId, outcomeUnknown: requestSent && !nativeConfirmed }), requestId);
    } finally {
      signal.removeEventListener('abort', cancel);
      this.output.delete(agent.id);
      await subagentMirror.finishAll(mirrorOutcome);
    }
  }
}
