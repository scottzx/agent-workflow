/** Installable Cordis bundle. Uses only existing Host services and preset registrations. */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-host-webserver';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { openDiagnostics } from './diagnostics.js';
import { AcpAdapter, ensureLlmError, validateSessionPolicies, type Config } from './adapter.js';
import { discoverPresets } from './discovery.js';
import { NativeSessions } from './imports.js';
import { acquireService, resolveServiceOptions, type ServiceOptions } from './service-process.js';
import { mountDshA2A, resolveA2AWorkbench, type A2AHostRef, type DshA2AOptions } from './a2a.js';
import { installA2AManualRecoveryObserver } from './a2a-executor.js';
import { createWorkbenchProcessClient } from './process-requests.js';
import { selectAcpRoute } from './preset-route.js';
import { registerNativeApprovals } from './native-approvals.js';
import { registerNativeUserQuestions } from './native-user-questions.js';
import type {} from '@deepseek-ai/dsh-tools';
import type { ExecutorTicketArgs } from '@1agents/acp-service/a2a';
import { currentA2AExecution } from '@1agents/acp-service/a2a';
import { roomArguments, roomDshParameters, roomToolDefinitions, type RoomToolName } from './room-tools.js';
import {
  CONVERSATION_INBOX_DESCRIPTION,
  CONVERSATION_INBOX_PARAMETERS,
  CONVERSATION_INBOX_PATH,
  CONVERSATION_INBOX_TOOL,
  CONVERSATION_REPLY_DESCRIPTION,
  CONVERSATION_REPLY_PARAMETERS,
  CONVERSATION_REPLY_PATH,
  CONVERSATION_REPLY_TOOL,
  CONVERSATION_SEND_DESCRIPTION,
  CONVERSATION_SEND_PARAMETERS,
  CONVERSATION_SEND_PATH,
  CONVERSATION_SEND_TOOL,
  COORDINATOR_MCP_PATH,
  PM_MCP_PATH,
  REVIEW_MCP_HTTP_PATH,
  REVIEW_SUBMIT_PATH,
  ReviewHandBack,
  ROOM_MCP_PATH,
  SESSION_BIND_PATH,
  TIMELINE_MCP_PATH,
  SESSION_BIND_TOOL,
  SUBMIT_DESCRIPTION,
  SUBMIT_TOOL,
  SUMMARY_DESCRIPTION,
  conversationInboxArguments,
  conversationReplyArguments,
  conversationSendArguments,
  conversationSendRoute,
  type ConversationInboxArgs,
  type ConversationReplyArgs,
  type ConversationSendArgs,
  type SessionBindArgs,
} from './review.js';
import { ROLE_RULES_PATH, type RoleRulesPhaseName } from './role-rules-spec.js';
import { COORDINATOR_TOOLS, coordinatorDshParameters } from './coordinator-spec.js';
import { runCoordinatorToolText } from './coordinator-tools.js';
import { PM_TOOL_SPECS, pmDshParameters } from './pm-spec.js';
import { runPmToolText } from './pm-tools.js';
import { readSessionRoleRules } from './role-rules-session.js';
import { createTicketGateway, runTaskSubmitTool, runTicketTool, taskSubmitTool, ticketTools } from './ticket-tools.js';
import { TASK_SUBMIT_PATH } from './explicit-submit-spec.js';
import { createTimelineBridge } from './timeline-bridge.js';
import { writePiMcpBridgeDescriptor } from './pi-mcp-bridge.js';
import { HANDOFF_PATH, type HandoffTool } from './handoff-spec.js';
import { syncGlobalAcpService } from './sync-global.js';
import { handoffTools } from './handoff-tools.js';
import { runHandoffTool } from './handoff-executor.js';
import { TICKET_PATH, type TicketTool } from './ticket-spec.js';
import { createSessionDeliverHandler, SESSION_DELIVER_PATH } from './session-notice.js';
import { registerRowConfigRpc } from './row-config.js';
import { registerPrCoachPreset } from './preset.js';
import { normalizeHiddenAgents, partitionPresets, presetCatalog, presetVisibilityFile, readPresetVisibility, sameHidden, writePresetVisibility } from './preset-visibility.js';
import { loadDshTools } from './host-runtime.js';
import { ACP_MCP_SERVICE_NAME, AcpMcpServerRegistry, CONVERSATION_MCP_SERVER_NAME } from './mcp-registry.js';
import {
  PM_TOOL_NAMES,
  TOOL_CATALOG_SERVICE_NAME,
  buildDefaultToolCatalog,
  createToolCatalogService,
  resolveCoordinatorToolsForSession,
  resolvePmToolsForSession,
  resolveSessionCapabilityRole,
  resolveToolsForCapabilityRole,
  type SessionCapabilityRoleKind,
} from './tool-catalog.js';
export type { DshA2AOptions } from './a2a.js';
export { PR_COACH_PRESET_ID, PR_COACH_ROLE_ID, PR_COACH_SKILLS, prCoachPresetDefinition, registerPrCoachPreset } from './preset.js';
export {
  ACP_MCP_SERVICE_NAME,
  CONVERSATION_MCP_SERVER_NAME,
  DREAMMATE_SESSION_AUTH_SERVICE_NAME,
  revokeDreamMateJobToken,
  type AcpMcpExecutionContext,
  type AcpMcpProvider,
  type AcpMcpProviderResult,
  type AcpMcpRegistry,
  type AcpMcpSessionContext,
  type DreammateSessionAuthService,
} from './mcp-registry.js';
export {
  PM_TOOL_NAMES,
  TOOL_CATALOG_SERVICE_NAME,
  buildDefaultToolCatalog,
  createToolCatalogService,
  resolveCoordinatorToolsForSession,
  resolvePmToolsForSession,
  resolveSessionCapabilityRole,
  resolveToolsForCapabilityRole,
  type CapabilityPack,
  type CapabilityPackId,
  type CapabilityPackRole,
  type OneAgentsToolCatalog,
  type OneAgentsToolCatalogListener,
  type OneAgentsToolCatalogRegistry,
  type OneAgentsToolCatalogService,
  type PmToolName,
  type SessionCapabilityRoleKind,
  type SessionCapabilityRoleOptions,
} from './tool-catalog.js';

/** Kept identical to packages/service/src/dsh.ts. Do not re-export them from the package root: that cycle breaks HMR. */
export const name = 'oneagents-acp';
export const inject = ['llm', 'agents', 'approval', 'userQuestions', 'commands', 'sessionProjections', 'webServer', 'sessionController', 'modelController', 'agentPresets', 'sessions', 'sessionPersistence', 'workspaceRegistry', 'tools', 'connection'];

type Stop = () => void | Promise<void>;
type DshPluginInput = Partial<Config & ServiceOptions> & {
  a2a?: Omit<DshA2AOptions, 'workbench'> & {
    workbench?: DshA2AOptions['workbench'] & { defaultHost?: string };
  };
  diagnosticsDirectory?: string;
  prCoachPreset?: boolean;
  hiddenAgents?: unknown;
};

export async function apply(ctx: Context, input: DshPluginInput = {}): Promise<void> {
  registerRowConfigRpc(ctx);
  // One plugin install updates the global acp-service CLI. A failure must not stop DSH.
  try {
    const synced = await syncGlobalAcpService();
    if (synced.updated) console.log(`acp-service global CLI updated ${synced.from ?? '(none)'} -> ${synced.version}`);
  } catch (error) { console.warn(`acp-service global CLI was not updated: ${error instanceof Error ? error.message : String(error)}`); }
  // Host classes are cached before any tool or adapter error is constructed.
  await ensureLlmError();
  const { defineTool } = await loadDshTools();
  const homePath = ctx.get('dshHomePath') as ((...parts: string[]) => string) | undefined;
  const home = homePath ? homePath() : process.env.DSH_HOME || join(homedir(), '.dsh');
  const service = resolveServiceOptions(input);
  const { serviceUrl } = service;
  let presets = input.agents === undefined
    ? await discoverPresets(serviceUrl)
    : [...new Set(input.agents)].map(id => ({ id, label: id, type: '' }));
  // Hidden presets keep their Agent usable for existing sessions and explicit
  // `agents` configuration, but never appear in the new-session picker. The CLI owns
  // the visibility file; the row config only seeds it the first time, so `acp-service
  // presets …` and a hand-written config never fight over the same setting.
  const visibilityFile = presetVisibilityFile(home);
  const fileHidden = readPresetVisibility(visibilityFile);
  let hiddenAgents = fileHidden ?? normalizeHiddenAgents(input.hiddenAgents);
  if (fileHidden === undefined) writePresetVisibility(visibilityFile, hiddenAgents);
  const config: Config = {
    serviceUrl, agents: presets.map(preset => preset.id),
    stateDirectory: input.stateDirectory ?? join(home, 'plugins', '1agents-acp', 'sessions'),
    reconnectAttempts: input.reconnectAttempts ?? 5, reconnectDelayMs: input.reconnectDelayMs ?? 1000,
    sessionPolicies: validateSessionPolicies(input.sessionPolicies),
  };
  if (config.agents.some(a => !/^[a-z0-9_-]+$/i.test(a))) throw new Error('agents must contain ACP registry names');
  if (!Number.isSafeInteger(config.reconnectAttempts) || config.reconnectAttempts < 0 || !Number.isSafeInteger(config.reconnectDelayMs) || config.reconnectDelayMs < 1) throw new Error('Invalid ACP reconnect policy');
  const diagnosticOwner = await openDiagnostics(resolve(input.diagnosticsDirectory ?? join(config.stateDirectory, 'diagnostics')), { onConflict: 'readonly' });
  const { diagnostics } = diagnosticOwner;
  if (diagnosticOwner.mode === 'read-only') console.warn('oneagents-acp diagnostics are read-only because another instance owns the storage');
  let releaseService: Stop = async () => {};
  const stops: Stop[] = [];
  let review: ReviewHandBack | undefined;
  let a2aHost: A2AHostRef | undefined;
  let closeA2A: (() => Promise<void>) | undefined;
  /**
   * Disposers captured from the objects the start creates. They are handles, not
   * the objects themselves: a closure over the object would widen it to
   * `| undefined` and make every use inside a callback a compile error.
   */
  let disposeNativeSessions: (() => Promise<void>) | undefined;
  let disposeAdapter: (() => Promise<void>) | undefined;
  let torndown = false;
  /**
   * The one release chain for a failed start and for a normal unload. Every step is
   * attempted even when an earlier one throws: a skipped step leaks a DirectoryLease,
   * and the next hot reload then silently degrades to read-only instead of failing.
   */
  const teardown = async (): Promise<unknown[]> => {
    if (torndown) return [];
    torndown = true;
    const errors: unknown[] = [];
    for (const stop of [...stops].reverse()) {
      try { await stop(); } catch (error) { errors.push(error); }
    }
    stops.length = 0;
    if (a2aHost) a2aHost.current = undefined;
    if (review) review.host = undefined;
    try { await closeA2A?.(); } catch (error) { errors.push(error); }
    try { await disposeNativeSessions?.(); } catch (error) { errors.push(error); }
    try { await disposeAdapter?.(); } catch (error) { errors.push(error); }
    try { await diagnosticOwner.close(); } catch (error) { errors.push(error); }
    try { await releaseService(); } catch (error) { errors.push(error); }
    return errors;
  };
  try {
    releaseService = await acquireService(service);
    // Explicit `agents` keeps its configured ids/labels, but the service inventory still supplies the
    // underlying Agent type needed by Antigravity-only client features (e.g. `file://` link bridge).
    if (input.agents !== undefined) {
      try {
        const discovered = await discoverPresets(serviceUrl);
        const types = new Map(discovered.map(agent => [agent.id, agent.type]));
        for (const preset of presets) preset.type = types.get(preset.id) ?? '';
      } catch { /* best-effort: keep empty type when discovery is unreachable */ }
    }
    const a2aEnabled = Boolean(input.a2a && input.a2a.enabled !== false);
    const bypassApprovalMode = input.a2a?.bypassApprovalMode;
    if (bypassApprovalMode !== undefined && bypassApprovalMode !== 'workbench' && bypassApprovalMode !== 'native') {
      throw new Error('a2a.bypassApprovalMode must be "workbench" or "native"');
    }
    // Conversation tools only need a gateway workbench; they must remain available on hosts that
    // deliberately disable inbound A2A (for example to avoid competing for the A2A listener port).
    const workbenchConfig = input.a2a?.workbench as (DshA2AOptions['workbench'] & { defaultHost?: string }) | undefined;
    const hasWorkbenchConfig = Boolean(workbenchConfig?.url?.trim() || input.a2a?.workbenchConfigFile?.trim());
    const workbench = hasWorkbenchConfig
      ? await resolveA2AWorkbench(input.a2a?.workbench, input.a2a?.workbenchConfigFile)
      : undefined;
    const defaultHost = workbenchConfig?.defaultHost?.trim() || process.env.ONEAGENTS_SESSION_HOST?.trim() || 'dsh-local';
    const processRequests = workbench ? createWorkbenchProcessClient(workbench) : undefined;
    const adapter = new AcpAdapter(ctx, config, diagnostics, processRequests);
    disposeAdapter = async () => { await adapter.dispose(); };
    const sessionBoundHandlers: Array<NonNullable<AcpAdapter['onSessionBound']>> = [];
    adapter.onSessionBound = info => {
      for (const handler of sessionBoundHandlers) {
        try { handler(info); } catch { /* best-effort */ }
      }
    };
    const gateway = workbench ? createTicketGateway(workbench) : undefined;
    if (gateway) {
      sessionBoundHandlers.push(info => {
        const aliases = [...new Set([info.agentSessionId, info.acpSessionId, info.nativeSessionId]
          .filter((id): id is string => typeof id === 'string' && id.length > 0 && id !== info.dshSessionId))];
        if (aliases.length === 0) return;
        void gateway.invoke('session_alias_register', {
          originSessionId: info.dshSessionId,
          aliases,
          agent: info.agent,
        }).catch(() => undefined);
      });
    }
    const track = (dispose: unknown) => { if (typeof dispose === 'function') stops.push(dispose as Stop); };
    const mcpRegistry = new AcpMcpServerRegistry();
    adapter.mcpServersFor = context => mcpRegistry.resolveAll(context);
    stops.push(() => { mcpRegistry.dispose(); });
    const mcpService = mcpRegistry.service();
    const toolCatalogRegistry = createToolCatalogService(buildDefaultToolCatalog({ hasGateway: Boolean(gateway) }));
    stops.push(() => { toolCatalogRegistry.dispose(); });
    const toolCatalogService = toolCatalogRegistry.service();
    const reflect = (ctx as unknown as { reflect?: { provide?: (serviceName: string, value: unknown) => () => void } }).reflect;
    if (typeof reflect?.provide === 'function') {
      track(reflect.provide(ACP_MCP_SERVICE_NAME, mcpService));
      track(reflect.provide(TOOL_CATALOG_SERVICE_NAME, toolCatalogService));
    } else {
      ctx.provide(ACP_MCP_SERVICE_NAME, mcpService);
      ctx.provide(TOOL_CATALOG_SERVICE_NAME, toolCatalogService);
    }
    track(ctx.llm.registerAdapter(['1agents-acp'], adapter));
    // Archiving a Session in DSH stops its work but never reaches the service daemon, where the
    // ACP process and its device capacity slot live. Sweep the Host's archive set so an archived
    // session gives its slot back at once instead of holding it until the daemon restarts.
    const interval = Number(process.env.DSH_ACP_ARCHIVE_SWEEP_MS);
    const every = Number.isFinite(interval) && interval >= 0 ? interval : 2000;
    if (every !== 0) {
      const timer = setInterval(() => {
        const registry = ctx.get('workspaceRegistry') as { archivedSessionIds?: readonly unknown[] } | undefined;
        const archived = registry?.archivedSessionIds ?? [];
        if (archived.length === 0) return;
        void adapter.releaseArchivedSessions(new Set(archived.map(String)));
      }, every);
      timer.unref?.();
      stops.push(() => clearInterval(timer));
    }
    if (a2aEnabled && processRequests) track(registerNativeApprovals(ctx, processRequests, { bypassApprovalMode: input.a2a?.bypassApprovalMode }));
    if (a2aEnabled && processRequests) track(registerNativeUserQuestions(ctx, processRequests));
    const nativeSessions = new NativeSessions(ctx, adapter, config);
    disposeNativeSessions = async () => { await nativeSessions.dispose(); };
    ctx.provide('oneagentsAcpSessions', nativeSessions);
    const sessionDeliverHandler = createSessionDeliverHandler(ctx);
    // DSH 0.3.0-rc.2+ defaults `webServer.register` auth to `'required'` (DSH browser login).
    // Machine-to-machine session delivery from `a2a-gateway` carries no browser cookie, so register
    // `SESSION_DELIVER_PATH` as a dedicated exact route with `auth: 'anonymous'` (guarded by direct
    // loopback and non-proxied checks inside `createSessionDeliverHandler`), while keeping the
    // `/api/1agents-acp` browser routes (`presets`, `usage`, `session`) behind host cookie auth.
    track(ctx.webServer.register({ kind: 'exact', path: SESSION_DELIVER_PATH, auth: 'anonymous', handler: sessionDeliverHandler }));
    track(ctx.webServer.register({ kind: 'prefix', path: '/api/1agents-acp', handler: async (req, res) => {
      const url = new URL(req.url!, 'http://localhost');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      try {
        if (url.pathname === '/api/1agents-acp/presets' && req.method === 'GET') {
          res.end(JSON.stringify({ agents: presetCatalog(presets, hiddenAgents) }));
          return;
        }
        if (url.pathname === '/api/1agents-acp/usage' && req.method === 'GET') {
          const id = url.searchParams.get('id');
          if (!id || id.length > 256) throw new Error('Session id required');
          const resolved = await ctx.sessionController.resolveAgent(id as SessionId);
          if ('error' in resolved) throw resolved.error;
          const abort = new AbortController();
          req.once('close', () => { if (!res.writableEnded) abort.abort(); });
          const report = await adapter.usage(resolved.agent, abort.signal);
          res.statusCode = !report.supported ? 404 : report.ok ? 200 : report.error?.includes('not installed') ? 503 : 502;
          res.end(JSON.stringify(report));
          return;
        }
        if (url.pathname !== '/api/1agents-acp/session' || !['GET', 'POST'].includes(req.method!)) { res.statusCode = 404; res.end('{}'); return; }
        const id = url.searchParams.get('id');
        if (!id || id.length > 256) throw new Error('Session id required');
        const resolved = await ctx.sessionController.resolveAgent(id as SessionId);
        if ('error' in resolved) throw resolved.error;
        const agent = resolved.agent;
        if (req.method === 'GET') { res.end(JSON.stringify(await adapter.describe(agent))); return; }
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) throw new Error('Cross-origin configuration is not allowed');
        let body = '';
        for await (const chunk of req) { body += String(chunk); if (body.length > 16384) throw new Error('Request body too large'); }
        const value = JSON.parse(body);
        if (typeof value.configId !== 'string' || typeof value.value !== 'string') throw new Error('configId and value must be strings');
        res.end(JSON.stringify(await adapter.configure(agent, value.configId, value.value)));
      } catch (error) { res.statusCode = 400; res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })); }
    } }));
    const registeredPresets = new Map<string, Stop>();
    const syncPresets = async (hidden: string[]) => {
      const visible = partitionPresets(presets, hidden).visible;
      const wanted = new Set(visible.map(preset => preset.id));
      for (const [agent, dispose] of [...registeredPresets]) {
        if (wanted.has(agent)) continue;
        registeredPresets.delete(agent);
        await dispose();
      }
      for (const { id: agent, label } of visible) {
        if (registeredPresets.has(agent)) continue;
        const dispose = await ctx.agentPresets.register({
          id: `oneagents-acp-${agent}`,
          name: `ACP · ${label}`,
          description: `当前会话直接连接 ${agent}；切换 Agent 请新建会话。`,
          order: 20,
          plugins: [
            { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: '', complete: true, includeRuntimeContext: false } },
            { id: 'acp-session', name: '@1agents/acp-service/dsh/preset', config: { agent } },
          ],
        });
        registeredPresets.set(agent, dispose);
      }
    };
    await syncPresets(hiddenAgents);
    if (input.prCoachPreset === true) {
      track(await registerPrCoachPreset(ctx));
    }
    stops.push(async () => {
      const pending = [...registeredPresets.values()];
      registeredPresets.clear();
      for (const dispose of pending) await dispose();
    });
    // The CLI writes the visibility file; poll it so `acp-service presets …` applies
    // without touching the profile patch or restarting the host.
    const visibilityPoll = setInterval(() => {
      let next: string[] | undefined;
      try { next = readPresetVisibility(visibilityFile); } catch (error) {
        console.warn(`oneagents-acp: preset visibility ignored: ${error instanceof Error ? error.message : error}`);
        return;
      }
      if (next === undefined || sameHidden(next, hiddenAgents)) return;
      hiddenAgents = next;
      void rediscover();
      void syncPresets(hiddenAgents).catch(error => {
        console.warn(`oneagents-acp: preset resync failed: ${error instanceof Error ? error.message : error}`);
      });
    }, 1000);
    visibilityPoll.unref?.();
    stops.push(() => clearInterval(visibilityPoll));
    // `acp-service profile add|remove` changes the service's Agent list, not the patch.
    // Re-discover so a new profile becomes a preset (hidden by default) without a restart.
    const agentSignature = (list: ReadonlyArray<{ id: string; label: string }>) =>
      list.map(preset => `${preset.id}\u0000${preset.label}`).sort().join('\u0001');
    const rediscover = async () => {
      if (input.agents !== undefined) return;
      try {
        const next = await discoverPresets(serviceUrl);
        if (agentSignature(next) === agentSignature(presets)) return;
        presets = next;
        await syncPresets(hiddenAgents);
      } catch (error) {
        console.warn(`oneagents-acp: preset rediscovery failed: ${error instanceof Error ? error.message : error}`);
      }
    };
    const rediscoveryPoll = setInterval(() => { void rediscover(); }, 15_000);
    rediscoveryPoll.unref?.();
    stops.push(() => clearInterval(rediscoveryPoll));
    // A preset chosen on a session that is already running is composed onto its
    // live agent instead of creating one, so the route the preset proposes is
    // never recorded and the next step rejects it. Record it here.
    track(ctx.on('agent-preset/selected', (sessionId: SessionId, agentPreset: string) => {
      void selectAcpRoute(ctx, sessionId, agentPreset, presets.map(preset => preset.id));
    }));
    if (input.a2a) {
      a2aHost = {};
      ctx.provide('oneagentsA2aHost', a2aHost);
    }
    const webServer = ctx.webServer as typeof ctx.webServer | undefined;
    if (webServer && typeof webServer.register === 'function') {
      const reviewServer = await ReviewHandBack.open(join(home, 'plugins', '1agents-acp', 'review.secret'), workbench);
      review = reviewServer;
      const protocol = (webServer as { protocol?: string }).protocol ?? 'http:';
      const port = (webServer as { port?: number }).port;
      const origin = typeof port === 'number' && Number.isSafeInteger(port) && port > 0
        ? `${protocol}//127.0.0.1:${port}`
        : 'http://127.0.0.1';
      sessionBoundHandlers.push(info => {
        if (!info.agentSessionId) return;
        const spec = reviewServer.mcpServer(info.dshSessionId, origin, {
          transport: 'http',
          agent: info.agent,
          defaultHost,
        });
        if (!('url' in spec) || typeof spec.url !== 'string') return;
        const headers: Record<string, string> = {};
        if (Array.isArray(spec.headers)) {
          for (const entry of spec.headers) {
            if (entry && typeof entry.name === 'string' && typeof entry.value === 'string') {
              headers[entry.name] = entry.value;
            }
          }
        }
        writePiMcpBridgeDescriptor({
          agentSessionId: info.agentSessionId,
          dshSessionId: info.dshSessionId,
          url: spec.url,
          headers,
        });
      });
      const runRoleRules = (sessionId: string, args: { roleId: string; phase?: RoleRulesPhaseName }) => readSessionRoleRules({
        sessionId,
        roleId: args.roleId,
        ...(args.phase ? { phase: args.phase } : {}),
        resolveAgent: id => ctx.sessionController.resolveAgent(id as SessionId),
      });
      // Resolve a session's workspace cwd for dispatch defaults / atomic-task scanning. Best effort:
      // a session without a cwd simply leaves it for the gateway target binding to fill.
      const resolveSessionCwd = async (sessionId: string): Promise<string | undefined> => {
        try {
          const resolved = await ctx.sessionController.resolveAgent(sessionId as SessionId);
          if (!resolved || typeof resolved !== 'object' || 'error' in resolved) return undefined;
          const cwd = (resolved as { agent?: { session?: { header?: { cwd?: unknown } } } }).agent?.session?.header?.cwd;
          return typeof cwd === 'string' && cwd.trim() ? cwd : undefined;
        } catch { return undefined; }
      };
      const tools = ctx.tools as { register?: (tool: unknown) => (() => void) } | undefined;
      const registerTool = (tool: unknown) => {
        if (typeof tools?.register === 'function') track(tools.register(tool));
      };
      // DSH 0.3.0-rc.2+ defaults `webServer.register` auth to `'required'` (DSH browser login).
      // All `reviewServer` loopback endpoints authenticate callers via per-session HMAC Bearer
      // tokens in `reviewServer.authorized(...)`, so opt out of the host browser cookie gate.
      track(webServer.register({ kind: 'exact', path: ROLE_RULES_PATH, auth: 'anonymous', handler: reviewServer.roleRulesHandler(runRoleRules) }));
      if (a2aEnabled) {
        track(webServer.register({ kind: 'exact', path: REVIEW_SUBMIT_PATH, auth: 'anonymous', handler: reviewServer.handler }));
        registerTool(defineTool({
          name: SUBMIT_TOOL, description: SUBMIT_DESCRIPTION,
          parameters: { summary: { type: 'string', required: true, description: SUMMARY_DESCRIPTION } },
          output: { schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string', required: true } } },
            // defineTool comes from the lazily loaded host module, so it carries no
            // contextual type for these callbacks. Spell the parameters out.
            render: (_args: unknown, value: { message: string }) => [{ type: 'text', text: value.message }] },
          async execute(args: { summary: string }, exec: { agent?: { id: string } }) {
            if (!exec.agent) throw new Error(`${SUBMIT_TOOL} requires an owning agent session`);
            return { message: await reviewServer.submit(exec.agent.id, args.summary) };
          },
        }));
      }
      // The stdio callbacks and the in-process HTTP endpoint run the same ticket/handoff/conversation logic; only
      // the workbench exposes them, so they stay undefined otherwise (the tools are still listed, calls report unavailable).
      let runTicket: ((sessionId: string, tool: TicketTool, args: Record<string, unknown>) => Promise<string>) | undefined;
      let runTaskSubmit: ((sessionId: string, args: Record<string, unknown>) => Promise<string>) | undefined;
      let runHandoff: ((sessionId: string, tool: HandoffTool, args: Record<string, unknown>) => Promise<string>) | undefined;
      let runConversationSend: ((sessionId: string, args: ConversationSendArgs) => Promise<string>) | undefined;
      let runConversationReply: ((sessionId: string, args: ConversationReplyArgs) => Promise<string>) | undefined;
      let runConversationInbox: ((sessionId: string, args: ConversationInboxArgs) => Promise<string>) | undefined;
      let runSessionBind: ((sessionId: string, args: SessionBindArgs) => Promise<string>) | undefined;
      let runCoordinator: ((sessionId: string, tool: string, args: Record<string, unknown>) => Promise<string>) | undefined;
      let coordinatorPm: ((sessionId: string) => Promise<boolean>) | undefined;
      let allowedCoordinatorTools: ((sessionId: string) => Promise<ReadonlySet<string>>) | undefined;
      let runPm: ((sessionId: string, tool: string, args: Record<string, unknown>) => Promise<string>) | undefined;
      let allowedPmTools: ((sessionId: string) => Promise<ReadonlySet<string>>) | undefined;
      let runRoom: ((sessionId: string, tool: string, args: Record<string, unknown>) => Promise<string>) | undefined;
      if (gateway) {
        const querySessionCapabilities = async (sessionId: string): Promise<{ pm: boolean | null; roleKind?: SessionCapabilityRoleKind }> => {
          const view = await gateway.invoke('session_capability_get', { originSessionId: sessionId }) as {
            capabilities?: { pm?: unknown; roleKind?: unknown } | null;
          };
          const caps = view.capabilities;
          const pm = caps && typeof caps.pm === 'boolean' ? caps.pm : null;
          const roleKind = caps && (caps.roleKind === 'alice' || caps.roleKind === 'bob' || caps.roleKind === 'pm' || caps.roleKind === 'specialist')
            ? caps.roleKind
            : undefined;
          return roleKind ? { pm, roleKind } : { pm };
        };
        coordinatorPm = async (sessionId: string): Promise<boolean> => {
          const { pm, roleKind } = await querySessionCapabilities(sessionId);
          return roleKind !== 'bob' && roleKind !== 'specialist' && pm === true;
        };
        allowedCoordinatorTools = async (sessionId: string): Promise<ReadonlySet<string>> => {
          const isA2AWorker = a2aEnabled && Boolean(currentA2AExecution(sessionId));
          if (isA2AWorker) return new Set();
          const { pm, roleKind } = await querySessionCapabilities(sessionId);
          return resolveCoordinatorToolsForSession(toolCatalogRegistry.get(), { isA2AWorker: false, pm, roleKind });
        };
        // PM collaboration tools (`issue`, `pr`) resolve independently of Layer B coordinator tools,
        // so active A2A Workers still receive `issue`/`pr` without opening `delegation`.
        allowedPmTools = async (sessionId: string): Promise<ReadonlySet<string>> => {
          const isA2AWorker = a2aEnabled && Boolean(currentA2AExecution(sessionId));
          if (isA2AWorker) {
            return resolvePmToolsForSession(toolCatalogRegistry.get(), { isA2AWorker: true });
          }
          const { pm, roleKind } = await querySessionCapabilities(sessionId);
          return resolvePmToolsForSession(toolCatalogRegistry.get(), { isA2AWorker: false, pm, roleKind });
        };
        const compactConversationSendResult = (raw: unknown): unknown => {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
          const row = raw as Record<string, unknown>;
          if (!('receipt' in row) || typeof row.messageId !== 'string') return raw;
          return {
            messageId: row.messageId,
            ...(typeof row.threadId === 'string' ? { threadId: row.threadId } : {}),
            ...(typeof row.toSessionId === 'string' ? { toSessionId: row.toSessionId } : {}),
            ...(typeof row.replyToMessageId === 'string' ? { replyToMessageId: row.replyToMessageId } : {}),
            status: row.status,
            ...(row.expectsReply === true ? { expectsReply: true } : {}),
          };
        };
        runConversationSend = async (sessionId, args) => JSON.stringify(compactConversationSendResult(await gateway.invoke('session_message_send', {
          fromSessionId: sessionId,
          fromHost: defaultHost,
          toSessionId: args.toSessionId,
          text: args.text,
          ...(args.toHost ? { toHost: args.toHost } : {}),
          ...(args.summary ? { summary: args.summary } : {}),
          ...(args.mode ? { mode: args.mode } : {}),
          ...(args.messageId ? { messageId: args.messageId } : {}),
          ...(args.expectsReply !== undefined ? { expectsReply: args.expectsReply } : {}),
          ...(args.traceId ? { traceId: args.traceId } : {}),
        })));
        runConversationReply = async (sessionId, args) => JSON.stringify(compactConversationSendResult(await gateway.invoke('session_message_reply', {
          fromSessionId: sessionId,
          fromHost: defaultHost,
          replyToMessageId: args.replyToMessageId,
          text: args.text,
          ...(args.messageId ? { messageId: args.messageId } : {}),
          ...(args.mode ? { mode: args.mode } : {}),
          ...(args.summary ? { summary: args.summary } : {}),
          ...(args.expectsReply !== undefined ? { expectsReply: args.expectsReply } : {}),
        })));
        runConversationInbox = async (sessionId, args) => JSON.stringify(await gateway.invoke('session_message_inbox', {
          sessionId,
          host: defaultHost,
          ...(args.direction ? { direction: args.direction } : {}),
          ...(args.pendingOnly !== undefined ? { pendingOnly: args.pendingOnly } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.offset !== undefined ? { offset: args.offset } : {}),
        }));
        runSessionBind = async (sessionId, args) => JSON.stringify(await gateway.invoke('session_bind', {
          originSessionId: sessionId,
          host: args.host?.trim() || defaultHost,
          sessionId,
        }));
        runRoom = async (sessionId, tool, rawArgs) => {
          const parsed = roomArguments(tool as RoomToolName, rawArgs);
          if ('error' in parsed) throw new Error(parsed.error);
          return JSON.stringify(await gateway.invoke(tool, { ...parsed.value, sessionId, host: defaultHost }));
        };
        for (const tool of roomToolDefinitions({ room_create: roomDshParameters('room_create'), room_members: roomDshParameters('room_members'),
          room_post: roomDshParameters('room_post'), room_history: roomDshParameters('room_history') })) {
          registerTool(defineTool({
            name: tool.name, description: tool.description, parameters: tool.parameters,
            output: { schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string', required: true } } },
              render: (_args: unknown, value: { message: string }) => [{ type: 'text' as const, text: value.message }] },
            async execute(args: Record<string, unknown>, exec: { agent?: { id: string } }) {
              if (!exec.agent) throw new Error(`${tool.name} requires an owning agent session`);
              return { message: await runRoom!(exec.agent.id, tool.name, args) };
            },
          }));
        }
        track(webServer.register({ kind: 'exact', path: ROOM_MCP_PATH, auth: 'anonymous', handler: reviewServer.roomHandler(runRoom) }));
        // The 5 Layer B coordinator tools: one executor shared by native, HTTP and stdio surfaces.
        runCoordinator = async (sessionId: string, tool: string, args: Record<string, unknown>): Promise<string> => {
          // M3: an active A2A executor session must never reach the coordinator surface. Otherwise it
          // could borrow the workbench bearer for `observe(telemetry)` or dispatch as its own origin. Fail
          // closed BEFORE any gateway/telemetry call, exactly like `runTicketTool` does for tickets.
          if (a2aEnabled && Boolean(currentA2AExecution(sessionId))) {
            throw new Error('A2A 执行中的子工位不能调用协调者工具（Layer B）；这些工具只对非执行中的主理会话开放。');
          }
          const allowed = await allowedCoordinatorTools!(sessionId);
          if (!allowed.has(tool)) {
            throw new Error(`PM stamp required: tool "${tool}" is not granted to this session's CapabilityPack role`);
          }
          const cwd = await resolveSessionCwd(sessionId);
          return runCoordinatorToolText(gateway, {
            sessionId, defaultHost, ...(cwd ? { cwd } : {}),
            workbench: { url: workbench!.url, ...(workbench!.token ? { token: workbench!.token } : {}) },
            roleRules: roleArgs => runRoleRules(sessionId, {
              roleId: roleArgs.roleId,
              ...(roleArgs.phase ? { phase: roleArgs.phase } : {}),
            }),
          }, tool, args);
        };
        const coordinatorMessageOutput = { schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string', required: true } } },
          render: (_args: unknown, value: { message: string }) => [{ type: 'text' as const, text: value.message }] } as const;
        for (const spec of COORDINATOR_TOOLS) {
          registerTool(defineTool({
            name: spec.name, description: spec.description,
            parameters: coordinatorDshParameters(spec),
            output: coordinatorMessageOutput,
            execute: (args: Record<string, unknown>, exec: { agent?: { id: string } }) => {
              if (!exec.agent) throw new Error(`${spec.name} requires an owning agent session`);
              return runCoordinator!(exec.agent.id, spec.name, args).then(message => ({ message }));
            },
          }));
        }
        track(webServer.register({ kind: 'exact', path: COORDINATOR_MCP_PATH, auth: 'anonymous',
          handler: reviewServer.coordinatorHandler((sessionId, tool, args) => runCoordinator!(sessionId, tool, args),
            // The loopback endpoint enforces the same fail-closed guard as the native/HTTP surfaces.
            { blocked: sessionId => a2aEnabled && Boolean(currentA2AExecution(sessionId)), isPm: coordinatorPm!, allowedTools: allowedCoordinatorTools! }) }));
        // The 2 PM collaboration tools (`issue`, `pr`): one executor shared by native, HTTP and stdio surfaces.
        runPm = async (sessionId: string, tool: string, args: Record<string, unknown>): Promise<string> => {
          const allowed = await allowedPmTools!(sessionId);
          if (!allowed.has(tool)) {
            throw new Error(`PM tool "${tool}" is not granted to this session's CapabilityPack role`);
          }
          const cwd = await resolveSessionCwd(sessionId);
          return runPmToolText(gateway, { sessionId, ...(cwd ? { cwd } : {}) }, tool, args);
        };
        for (const spec of PM_TOOL_SPECS) {
          registerTool(defineTool({
            name: spec.name,
            description: spec.description,
            parameters: pmDshParameters(spec),
            output: coordinatorMessageOutput,
            execute: (args: Record<string, unknown>, exec: { agent?: { id: string } }) => {
              if (!exec.agent) throw new Error(`${spec.name} requires an owning agent session`);
              return runPm!(exec.agent.id, spec.name, args).then(message => ({ message }));
            },
          }));
        }
        track(webServer.register({ kind: 'exact', path: PM_MCP_PATH, auth: 'anonymous',
          handler: reviewServer.pmHandler((sessionId, tool, args) => runPm!(sessionId, tool, args),
            { allowedTools: allowedPmTools! }) }));
        if (a2aEnabled) {
          for (const tool of ticketTools(gateway, defineTool)) registerTool(tool);
          registerTool(taskSubmitTool(gateway, defineTool));
          for (const tool of handoffTools(gateway, defineTool)) registerTool(tool);
          runTicket = (sessionId, tool, args) => runTicketTool(gateway, sessionId, tool, args as ExecutorTicketArgs, 'mcp');
          runTaskSubmit = (sessionId, args) => runTaskSubmitTool(gateway, sessionId, args, 'mcp');
          runHandoff = (sessionId, tool, args) => runHandoffTool(gateway, sessionId, tool, args, 'mcp');
          track(webServer.register({ kind: 'exact', path: TICKET_PATH, auth: 'anonymous', handler: reviewServer.ticketHandler(runTicket) }));
          track(webServer.register({ kind: 'exact', path: TASK_SUBMIT_PATH, auth: 'anonymous', handler: reviewServer.taskSubmitHandler(runTaskSubmit) }));
          track(webServer.register({ kind: 'exact', path: HANDOFF_PATH, auth: 'anonymous', handler: reviewServer.handoffHandler(runHandoff) }));
        }
        // Native `standard` DSH sessions get the same identity-anchor tools, bound from `exec.agent.id`.
        registerTool(defineTool({
          name: CONVERSATION_SEND_TOOL,
          description: CONVERSATION_SEND_DESCRIPTION,
          parameters: CONVERSATION_SEND_PARAMETERS,
          output: { schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string', required: true } } },
            render: (_args: unknown, value: { message: string }) => [{ type: 'text', text: value.message }] },
          async execute(args: ConversationSendArgs, exec: { agent?: { id: string } }) {
            if (!exec.agent) throw new Error(`${CONVERSATION_SEND_TOOL} requires an owning agent session`);
            const parsed = conversationSendArguments(args);
            if ('error' in parsed) throw new Error(parsed.error);
            // PR-T6: the native tool shares the unified route with the MCP surfaces. A reply must hit
            // `conversation_reply` (deriving its target from the referenced message), never the send
            // path with a missing `toSessionId`.
            const route = conversationSendRoute(parsed.value);
            return { message: route.kind === 'reply'
              ? await runConversationReply!(exec.agent.id, route.args)
              : await runConversationSend!(exec.agent.id, route.args) };
          },
        }));
        registerTool(defineTool({
          name: CONVERSATION_REPLY_TOOL,
          description: CONVERSATION_REPLY_DESCRIPTION,
          parameters: CONVERSATION_REPLY_PARAMETERS,
          output: { schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string', required: true } } },
            render: (_args: unknown, value: { message: string }) => [{ type: 'text', text: value.message }] },
          async execute(args: ConversationReplyArgs, exec: { agent?: { id: string } }) {
            if (!exec.agent) throw new Error(`${CONVERSATION_REPLY_TOOL} requires an owning agent session`);
            const parsed = conversationReplyArguments(args);
            if ('error' in parsed) throw new Error(parsed.error);
            return { message: await runConversationReply!(exec.agent.id, parsed.value) };
          },
        }));
        registerTool(defineTool({
          name: CONVERSATION_INBOX_TOOL,
          description: CONVERSATION_INBOX_DESCRIPTION,
          parameters: CONVERSATION_INBOX_PARAMETERS,
          output: { schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string', required: true } } },
            render: (_args: unknown, value: { message: string }) => [{ type: 'text', text: value.message }] },
          async execute(args: ConversationInboxArgs, exec: { agent?: { id: string } }) {
            if (!exec.agent) throw new Error(`${CONVERSATION_INBOX_TOOL} requires an owning agent session`);
            const parsed = conversationInboxArguments(args);
            if ('error' in parsed) throw new Error(parsed.error);
            return { message: await runConversationInbox!(exec.agent.id, parsed.value) };
          },
        }));
        registerTool(defineTool({
          name: SESSION_BIND_TOOL,
          description: '一键把当前会话绑定到宿主，以便自动接收 A2A 完成通知与跨会话留言。originSessionId 与 sessionId 均由当前会话自动锁定。',
          parameters: { host: { type: 'string', description: '可选：目标宿主名，省略用默认宿主。' } },
          output: { schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string', required: true } } },
            render: (_args: unknown, value: { message: string }) => [{ type: 'text', text: value.message }] },
          async execute(args: SessionBindArgs, exec: { agent?: { id: string } }) {
            if (!exec.agent) throw new Error(`${SESSION_BIND_TOOL} requires an owning agent session`);
            return { message: await runSessionBind!(exec.agent.id, { ...(args.host ? { host: args.host } : {}) }) };
          },
        }));
        track(webServer.register({ kind: 'exact', path: CONVERSATION_SEND_PATH, auth: 'anonymous', handler: reviewServer.conversationSendHandler(runConversationSend) }));
        track(webServer.register({ kind: 'exact', path: CONVERSATION_REPLY_PATH, auth: 'anonymous', handler: reviewServer.conversationReplyHandler(runConversationReply) }));
        track(webServer.register({ kind: 'exact', path: CONVERSATION_INBOX_PATH, auth: 'anonymous', handler: reviewServer.conversationInboxHandler(runConversationInbox) }));
        track(webServer.register({ kind: 'exact', path: SESSION_BIND_PATH, auth: 'anonymous', handler: reviewServer.sessionBindHandler(runSessionBind) }));
      }
      const timelineBridge = createTimelineBridge(ctx);
      track(webServer.register({ kind: 'exact', path: TIMELINE_MCP_PATH, auth: 'anonymous',
        handler: reviewServer.timelineHandler(timelineBridge, coordinatorPm ? { isPm: coordinatorPm } : undefined) }));
      // HTTP-capable ACP agents (agy/claude/codex and their profiles) connect here without spawning review-mcp.js.
      track(webServer.register({ kind: 'exact', path: REVIEW_MCP_HTTP_PATH, auth: 'anonymous',
        handler: reviewServer.mcpHttpHandler({
          origin, defaultHost, runTicket, runTaskSubmit, runHandoff, runRoleRules, runConversationSend, runConversationReply, runConversationInbox, runSessionBind, runRoom,
          // Assigned above only when a workbench gateway is configured; undefined keeps the tools hidden.
          runCoordinator,
          coordinatorPm,
          allowedCoordinatorTools,
          runPm,
          allowedPmTools,
          allowSubmit: a2aEnabled,
          hasA2AExecution: id => a2aEnabled && Boolean(currentA2AExecution(id)),
          listTimelineTools: id => timelineBridge.listTools(id),
          runTimelineTool: (id, tool, args) => timelineBridge.callTool(id, tool, args),
        }) }));
      const mountedReview = reviewServer;
      track(mcpRegistry.registerInternal({
        id: CONVERSATION_MCP_SERVER_NAME,
        order: 0,
        resolve: ({ sessionId, agent, mcpCapabilities }) => {
          // The 5 Layer B tools are exposed to a session only while it is NOT itself running an A2A
          // execution task; the stdio fallback learns this because the endpoint is only injected then.
          const coordinator = runCoordinator && !(a2aEnabled && Boolean(currentA2AExecution(sessionId)))
            ? { url: new URL(COORDINATOR_MCP_PATH, origin).href } : undefined;
          const pm = runPm ? { url: new URL(PM_MCP_PATH, origin).href } : undefined;
          const room = runRoom ? { url: new URL(ROOM_MCP_PATH, origin).href } : undefined;
          const timeline = { url: new URL(TIMELINE_MCP_PATH, origin).href };
          return [mountedReview.mcpServer(sessionId, origin, { agent, mcpCapabilities, defaultHost, ...(coordinator ? { coordinator } : {}), ...(pm ? { pm } : {}), ...(room ? { room } : {}), timeline })];
        },
      }));
    }
    if (a2aEnabled && input.a2a && review) {
      const mountedReview = review;
      const mountedHost = a2aHost!;
      // bindEffect false: this fiber's single disposer below owns A2A close. A second
      // ctx.effect would race it, because Cordis unloads sibling effects concurrently.
      closeA2A = await mountDshA2A(ctx, input.a2a, join(home, 'plugins', '1agents-acp', 'a2a'), diagnostics, {
        release: sessionId => adapter.releaseSession(sessionId),
        delete: sessionId => adapter.deleteSession(sessionId),
        status: sessionId => adapter.sessionStatus(sessionId),
        probeOptions: probe => adapter.probeOptions(probe),
        setTaskOptions: (sessionId, opts) => adapter.setTaskOptions(sessionId, opts),
        enabledPresets: () => config.agents.map(agent => `oneagents-acp-${agent}`),
      }, host => { mountedReview.host = host; mountedHost.current = host; }, false);
      track(installA2AManualRecoveryObserver(ctx, {
        getHost: () => mountedHost.current,
        recoverFailed: (sessionId, summary) => mountedReview.recoverFailed(sessionId, summary),
        hasActiveA2AExecution: sessionId => Boolean(currentA2AExecution(sessionId)),
      }));
    }
    // One effect, disposed as a single awaited chain. Sibling ctx.effect() calls run
    // concurrently on fiber unload and can release a DirectoryLease while the next
    // hot reload is already trying to take it. The same chain is the failed-start
    // rollback, so a start that dies after the A2A mount releases exactly as much.
    ctx.effect(() => async () => {
      const errors = await teardown();
      if (!errors.length) return;
      throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'oneagents-acp teardown failed');
    });
  } catch (error) {
    // The start failed. Release everything it had already taken, then keep the
    // original failure as the reason: a release error must not hide it.
    const errors = await teardown();
    if (errors.length) console.warn(`oneagents-acp rollback released ${errors.length} resource(s) with errors:`, errors);
    throw error;
  }
}
