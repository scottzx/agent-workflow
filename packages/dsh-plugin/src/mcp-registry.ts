/**
 * Cordis-provided registry of MCP server providers injected into DSH ACP sessions.
 *
 * Keeps `@1agents/acp-service` decoupled from specific MCP plugins (such as
 * `dreammate-node`): external DSH plugins optionally attach via
 * `ctx.inject(['oneagentsAcpMcp'], ...)` regardless of plugin load order, and
 * release cleanly via Cordis disposers on unload or hot reload.
 */
import type { McpServer } from '@agentclientprotocol/sdk';
import { currentA2AExecution } from '@1agents/acp-service/a2a';

/** Cordis service name provided unconditionally by `oneagents-acp`. */
export const ACP_MCP_SERVICE_NAME = 'oneagentsAcpMcp';

/** Optional Cordis service provided by `dreammate-node` DSH plugin for Phase B-1 session/job token lifecycle. */
export const DREAMMATE_SESSION_AUTH_SERVICE_NAME = 'dreammateSessionAuth';

/**
 * Fail-open Phase B-1 hook: when an L3 A2A Worker job reaches a terminal state (`completed` /
 * `failed` / `canceled`), ask the optional `dreammateSessionAuth` Cordis service to revoke its
 * `dmt_` tokens. Non-terminal outcomes (such as `input-required`) are skipped.
 */
export async function revokeDreamMateJobToken(
  ctx: unknown,
  jobId: string | undefined,
  outcome: 'completed' | 'failed' | 'canceled' | 'input-required',
  reason?: string,
): Promise<boolean> {
  if (!jobId || !jobId.trim() || outcome === 'input-required') return false;
  let auth: DreammateSessionAuthService | undefined;
  try {
    const carrier = ctx as { get?: (name: string) => unknown; [key: string]: unknown } | undefined;
    if (typeof carrier?.get === 'function') {
      auth = carrier.get(DREAMMATE_SESSION_AUTH_SERVICE_NAME) as DreammateSessionAuthService | undefined;
    }
    if (!auth && carrier && typeof carrier === 'object') {
      auth = carrier[DREAMMATE_SESSION_AUTH_SERVICE_NAME] as DreammateSessionAuthService | undefined;
    }
  } catch {
    return false;
  }
  if (typeof auth?.revokeJob !== 'function') return false;
  try {
    await auth.revokeJob(jobId.trim(), reason ?? `a2a_${outcome}`);
    return true;
  } catch {
    return false;
  }
}

export interface DreammateSessionAuthService {
  revokeJob?(jobId: string, reason?: string): Promise<{ revokedCount?: number } | void>;
}

/** Optional read-only execution metadata forwarded on `AcpMcpSessionContext` for L3 Worker scoped-token issuance. */
export interface AcpMcpExecutionContext {
  readonly originSessionId?: string;
  readonly jobId?: string;
  readonly attemptId?: string;
  readonly traceId?: string;
  readonly roleLayer?: 'L1' | 'L2' | 'L3';
  readonly roleId?: string;
  readonly sandboxMode?: 'read-only';
  readonly projectRoot?: string;
  /** Optional pre-translated TokenScope; omitted lets the auth provider apply safe defaults. */
  readonly scope?: Readonly<Record<string, unknown>>;
}

/**
 * Projects the live A2A execution binding for one DSH session into the read-only context shape
 * shared with ACP MCP providers. Reads the same `currentA2AExecution` map that `AcpAdapter`
 * consults during the `session/new` / `session/load` handshake, so consumers such as
 * `dreammate-node` can lazily issue job-scoped `dmt_` tokens between handshakes.
 * Returns `undefined` when no execution is active for the session.
 */
export function acpMcpExecutionContextForSession(
  sessionId: string,
  fallbackProjectRoot?: string,
): AcpMcpExecutionContext | undefined {
  const execution = currentA2AExecution(sessionId);
  if (!execution) return undefined;
  const projectRoot = execution.projectRoot ?? fallbackProjectRoot;
  return Object.freeze({
    jobId: execution.jobId,
    attemptId: execution.attemptId,
    traceId: execution.traceId ?? execution.jobId,
    roleLayer: 'L3',
    ...(execution.originSessionId ? { originSessionId: execution.originSessionId } : {}),
    ...(execution.roleId ? { roleId: execution.roleId } : {}),
    ...(execution.sandboxMode ? { sandboxMode: execution.sandboxMode } : {}),
    ...(projectRoot !== undefined ? { projectRoot } : {}),
  });
}

/** The conversation identity-anchor MCP server name; the built-in provider runs under this name. */
export const CONVERSATION_MCP_SERVER_NAME = 'oneagents-conversation';

/** Historical name, kept reserved so neither an old client nor a malicious plugin can shadow it. */
export const LEGACY_CONVERSATION_MCP_SERVER_NAME = 'oneagents-review';

/** Built-in MCP server names that external providers may not shadow. */
export const RESERVED_ACP_MCP_SERVER_NAMES: ReadonlySet<string> = new Set([
  CONVERSATION_MCP_SERVER_NAME,
  LEGACY_CONVERSATION_MCP_SERVER_NAME,
]);

/** Default ordering for external providers; built-in providers run at order 0. */
export const DEFAULT_ACP_MCP_PROVIDER_ORDER = 100;

export interface AcpMcpSessionContext {
  /** DSH session / agent identifier. */
  readonly sessionId: string;
  /** ACP registry or profile identifier (for example `agy2`, `codex`, `claude`). */
  readonly agent: string;
  /** Session workspace directory. */
  readonly cwd: string;
  /** Whether the session is being created (`session/new`) or restored (`session/load` / `session/resume`). */
  readonly lifecycle: 'new' | 'restore';
  /**
   * MCP transports the Agent advertised in `initialize` (`agentCapabilities.mcpCapabilities`). `undefined`
   * means the Agent advertised nothing and providers must fall back to their own conservative defaults.
   */
  readonly mcpCapabilities?: { readonly http?: boolean; readonly sse?: boolean };
  /**
   * Present when this ACP session is running an active A2A Worker execution (L3), allowing MCP
   * providers such as `dreammate-node` to issue job-scoped `dmt_` tokens with locked `traceId`
   * and `readOnly` enforcement without `1ACP` holding root issuer credentials.
   */
  readonly execution?: AcpMcpExecutionContext;
}

export type AcpMcpProviderResult =
  | McpServer
  | readonly McpServer[]
  | null
  | undefined;

export interface AcpMcpProvider {
  /** Stable identifier used for diagnostics and conflict reporting. */
  readonly id: string;
  /** Lower values run first. Defaults to 100; built-in `oneagents-conversation` uses 0. */
  readonly order?: number;
  /** Resolves zero or more ACP v1 `McpServer` entries for one session handshake. */
  resolve(context: AcpMcpSessionContext): AcpMcpProviderResult | Promise<AcpMcpProviderResult>;
}

/** Public Cordis service facade exposed as `oneagentsAcpMcp`. */
export interface AcpMcpRegistry {
  /** Registers an MCP provider and returns an idempotent disposer. */
  register(provider: AcpMcpProvider): () => void;
  /**
   * Read-only lookup of the active A2A Worker execution bound to one DSH session.
   * Mirrors the `execution` forwarded on the ACP session handshake so DSH tool execution
   * can detect L3 context and issue job-scoped `dmt_` tokens between handshakes.
   * Returns `undefined` when the session has no active execution and never mutates it.
   * The returned context is a frozen snapshot: copy it before extending.
   * When the binding did not record a `projectRoot`, the returned context omits that field
   * (callers may fall back to the DSH session cwd, matching the handshake's `projectRoot ?? cwd`).
   */
  executionForSession?(sessionId: string): AcpMcpExecutionContext | undefined;
}

interface ProviderEntry {
  readonly token: symbol;
  readonly id: string;
  readonly order: number;
  readonly seq: number;
  readonly internal: boolean;
  readonly provider: AcpMcpProvider;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as UnknownRecord;
}

function parseNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function parseStringArray(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of strings`);
  return value.map((item, index) => {
    if (typeof item !== 'string') throw new Error(`${field}[${index}] must be a string`);
    return item;
  });
}

function parseNameValuePairs(value: unknown, field: string): Array<{ name: string; value: string }> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of { name, value } entries`);
  return value.map((raw, index) => {
    const entry = asRecord(raw);
    if (!entry) throw new Error(`${field}[${index}] must be an object`);
    const name = parseNonEmptyString(entry.name, `${field}[${index}].name`);
    if (typeof entry.value !== 'string') throw new Error(`${field}[${index}].value must be a string`);
    return { name, value: entry.value };
  });
}

function parseMeta(value: unknown): Record<string, unknown> | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const record = asRecord(value);
  if (!record) throw new Error('_meta must be an object or null');
  return { ...record };
}

/**
 * Validates and normalizes one MCP server entry into the ACP v1 wire shape.
 *
 * Stdio entries omit `type` on the wire (even if a provider sets `type: 'stdio'`),
 * because ACP v1 `McpServerStdio` has no `type` discriminator and adapters such as
 * `claude-agent-acp` ignore stdio entries carrying `type`.
 */
export function normalizeAcpMcpServer(raw: unknown): McpServer {
  const record = asRecord(raw);
  if (!record) throw new Error('MCP server entry must be an object');
  const name = parseNonEmptyString(record.name, 'name');
  const _meta = parseMeta(record._meta);
  const metaField = _meta !== undefined ? { _meta } : {};
  const rawType = record.type;

  if (rawType === undefined || rawType === 'stdio') {
    const command = parseNonEmptyString(record.command, 'command');
    const args = parseStringArray(record.args, 'args');
    const env = parseNameValuePairs(record.env, 'env');
    return { name, command, args, env, ...metaField };
  }

  if (rawType === 'http' || rawType === 'sse') {
    const url = parseNonEmptyString(record.url, 'url');
    const headers = parseNameValuePairs(record.headers, 'headers');
    return { type: rawType, name, url, headers, ...metaField };
  }

  throw new Error(`unsupported MCP transport type "${String(rawType)}" (expected stdio, http, or sse)`);
}

function validateProvider(provider: AcpMcpProvider): { id: string; order: number } {
  if (!provider || typeof provider !== 'object') {
    throw new TypeError('ACP MCP provider must be an object');
  }
  if (typeof provider.id !== 'string' || provider.id.trim().length === 0) {
    throw new TypeError('ACP MCP provider.id must be a non-empty string');
  }
  if (typeof provider.resolve !== 'function') {
    throw new TypeError(`ACP MCP provider "${provider.id.trim()}" must supply a resolve(context) function`);
  }
  const order = provider.order ?? DEFAULT_ACP_MCP_PROVIDER_ORDER;
  if (typeof order !== 'number' || !Number.isFinite(order)) {
    throw new TypeError(`ACP MCP provider "${provider.id.trim()}".order must be a finite number`);
  }
  return { id: provider.id.trim(), order };
}

export class AcpMcpServerRegistry {
  private readonly entries = new Map<symbol, ProviderEntry>();
  private nextSeq = 0;
  private disposed = false;

  constructor(private readonly warn: (message: string) => void = message => console.warn(message)) {}

  /** Public facade exposed to external DSH plugins via Cordis. */
  service(): AcpMcpRegistry {
    return {
      register: provider => this.register(provider),
      executionForSession: sessionId => acpMcpExecutionContextForSession(sessionId),
    };
  }

  /** Registers an external plugin provider. Returns an idempotent disposer. */
  register(provider: AcpMcpProvider): () => void {
    return this.add(provider, false);
  }

  /** Registers a built-in `oneagents-acp` provider (runs before external providers and may emit reserved names). */
  registerInternal(provider: AcpMcpProvider): () => void {
    return this.add(provider, true);
  }

  private add(provider: AcpMcpProvider, internal: boolean): () => void {
    const { id, order } = validateProvider(provider);
    if (this.disposed) return () => {};
    const token = Symbol(id);
    this.entries.set(token, { token, id, order, seq: this.nextSeq++, internal, provider });
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.entries.delete(token);
    };
  }

  /** Number of currently registered providers (built-in plus external). */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Resolves all registered providers in deterministic order for one session handshake.
   * Provider errors and invalid entries are isolated so a faulty plugin never blocks ACP sessions.
   */
  async resolveAll(context: AcpMcpSessionContext): Promise<McpServer[]> {
    if (this.disposed || this.entries.size === 0) return [];
    const snapshot = [...this.entries.values()].sort((left, right) => {
      if (left.internal !== right.internal) return left.internal ? -1 : 1;
      if (left.order !== right.order) return left.order - right.order;
      return left.seq - right.seq;
    });
    const frozenExecution = context.execution
      ? Object.freeze({
        ...context.execution,
        ...(context.execution.scope ? { scope: Object.freeze({ ...context.execution.scope }) } : {}),
      })
      : undefined;
    const frozenContext: AcpMcpSessionContext = Object.freeze({
      sessionId: context.sessionId,
      agent: context.agent,
      cwd: context.cwd,
      lifecycle: context.lifecycle,
      // Freeze a defensive copy only when negotiated, so the context shape is unchanged for older callers.
      ...(context.mcpCapabilities ? { mcpCapabilities: Object.freeze({ ...context.mcpCapabilities }) } : {}),
      ...(frozenExecution ? { execution: frozenExecution } : {}),
    });
    const servers: McpServer[] = [];
    const seenNames = new Map<string, string>();

    for (const entry of snapshot) {
      let resolved: AcpMcpProviderResult;
      try {
        resolved = await entry.provider.resolve(frozenContext);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.warn(`oneagents-acp: MCP provider "${entry.id}" failed: ${message}`);
        continue;
      }
      if (resolved === null || resolved === undefined) continue;
      let items: readonly unknown[];
      if (Array.isArray(resolved)) {
        items = resolved;
      } else if (typeof resolved === 'object') {
        items = [resolved];
      } else {
        this.warn(`oneagents-acp: MCP provider "${entry.id}" returned an unsupported result`);
        continue;
      }
      for (const raw of items) {
        if (raw === null || raw === undefined) continue;
        let server: McpServer;
        try {
          server = normalizeAcpMcpServer(raw);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.warn(`oneagents-acp: MCP provider "${entry.id}" returned invalid server entry: ${message}`);
          continue;
        }
        if (!entry.internal && RESERVED_ACP_MCP_SERVER_NAMES.has(server.name)) {
          this.warn(`oneagents-acp: MCP provider "${entry.id}" cannot override reserved server "${server.name}"`);
          continue;
        }
        const existingProvider = seenNames.get(server.name);
        if (existingProvider !== undefined) {
          this.warn(`oneagents-acp: duplicate MCP server "${server.name}" from provider "${entry.id}" ignored (already provided by "${existingProvider}")`);
          continue;
        }
        seenNames.set(server.name, entry.id);
        servers.push(server);
      }
    }

    return servers;
  }

  /** Releases all providers and ignores subsequent registrations on this instance. */
  dispose(): void {
    this.disposed = true;
    this.entries.clear();
  }
}
