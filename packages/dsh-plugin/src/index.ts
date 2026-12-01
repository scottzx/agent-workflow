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
import { createWorkbenchProcessClient } from './process-requests.js';
import { selectAcpRoute } from './preset-route.js';
import { registerNativeApprovals } from './native-approvals.js';
import { registerNativeUserQuestions } from './native-user-questions.js';
import type {} from '@deepseek-ai/dsh-tools';
import type { ExecutorTicketArgs } from '@1agents/acp-service/a2a';
import { currentA2AExecution } from '@1agents/acp-service/a2a';
import { CONVERSATION_SEND_PATH, CONVERSATION_SEND_TOOL, REVIEW_MCP_HTTP_PATH, REVIEW_SUBMIT_PATH, ReviewHandBack, SESSION_BIND_PATH, SESSION_BIND_TOOL, SUBMIT_DESCRIPTION, SUBMIT_TOOL, SUMMARY_DESCRIPTION, type ConversationSendArgs, type SessionBindArgs } from './review.js';
import { ROLE_RULES_PATH, type RoleRulesPhaseName } from './role-rules-spec.js';
import { readSessionRoleRules } from './role-rules-session.js';
import { createTicketGateway, runTicketTool, ticketTools } from './ticket-tools.js';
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
export type { DshA2AOptions } from './a2a.js';
export { PR_COACH_PRESET_ID, PR_COACH_ROLE_ID, PR_COACH_SKILLS, prCoachPresetDefinition, registerPrCoachPreset } from './preset.js';
export {
  ACP_MCP_SERVICE_NAME,
  CONVERSATION_MCP_SERVER_NAME,
  type AcpMcpProvider,
  type AcpMcpProviderResult,
  type AcpMcpRegistry,
  type AcpMcpSessionContext,
} from './mcp-registry.js';

/** Kept identical to packages/service/src/dsh.ts. Do not re-export them from the package root: that cycle breaks HMR. */
export const name = 'oneagents-acp';
export const inject = ['llm', 'agents', 'approval', 'userQuestions', 'commands', 'sessionProjections', 'webServer', 'sessionController', 'agentPresets', 'sessions', 'sessionPersistence', 'workspaceRegistry', 'tools', 'connection'];

type Stop = () => void | Promise<void>;

export async function apply(ctx: Context, input: Partial<Config & ServiceOptions> & { a2a?: DshA2AOptions; diagnosticsDirectory?: string; prCoachPreset?: boolean; hiddenAgents?: unknown } = {}): Promise<void> {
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
    : [...new Set(input.agents)].map(id => ({ id, label: id }));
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
    const a2aEnabled = Boolean(input.a2a && input.a2a.enabled !== false);
    const bypassApprovalMode = input.a2a?.bypassApprovalMode;
    if (bypassApprovalMode !== undefined && bypassApprovalMode !== 'workbench' && bypassApprovalMode !== 'native') {
      throw new Error('a2a.bypassApprovalMode must be "workbench" or "native"');
    }
    const workbench = a2aEnabled ? await resolveA2AWorkbench(input.a2a?.workbench, input.a2a?.workbenchConfigFile) : undefined;
    const processRequests = workbench ? createWorkbenchProcessClient(workbench) : undefined;
    const adapter = new AcpAdapter(ctx, config, diagnostics, processRequests);
    disposeAdapter = async () => { await adapter.dispose(); };
    const track = (dispose: unknown) => { if (typeof dispose === 'function') stops.push(dispose as Stop); };
    const mcpRegistry = new AcpMcpServerRegistry();
    adapter.mcpServersFor = context => mcpRegistry.resolveAll(context);
    stops.push(() => { mcpRegistry.dispose(); });
    const mcpService = mcpRegistry.service();
    const reflect = (ctx as unknown as { reflect?: { provide?: (serviceName: string, value: unknown) => () => void } }).reflect;
    if (typeof reflect?.provide === 'function') {
      track(reflect.provide(ACP_MCP_SERVICE_NAME, mcpService));
    } else {
      ctx.provide(ACP_MCP_SERVICE_NAME, mcpService);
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
    if (processRequests) track(registerNativeApprovals(ctx, processRequests, { bypassApprovalMode: input.a2a?.bypassApprovalMode }));
    if (processRequests) track(registerNativeUserQuestions(ctx, processRequests));
    const nativeSessions = new NativeSessions(ctx, adapter, config);
    disposeNativeSessions = async () => { await nativeSessions.dispose(); };
    ctx.provide('oneagentsAcpSessions', nativeSessions);
    const sessionDeliverHandler = createSessionDeliverHandler(ctx);
    track(ctx.webServer.register({ kind: 'prefix', path: '/api/1agents-acp', handler: async (req, res) => {
      const url = new URL(req.url!, 'http://localhost');
      if (url.pathname === SESSION_DELIVER_PATH && req.method === 'POST') {
        await sessionDeliverHandler(req, res);
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      try {
        if (url.pathname === '/api/1agents-acp/presets' && req.method === 'GET') {
          res.end(JSON.stringify({ agents: presetCatalog(presets, hiddenAgents) }));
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
      const reviewServer = await ReviewHandBack.open(join(home, 'plugins', '1agents-acp', 'review.secret'), workbench);
      review = reviewServer;
      const origin = `${(ctx.webServer as { protocol?: string }).protocol ?? 'http:'}//127.0.0.1:${ctx.webServer.port}`;
      const defaultHost = process.env.ONEAGENTS_SESSION_HOST?.trim() || 'dsh-local';
      const runRoleRules = (sessionId: string, args: { roleId: string; phase?: RoleRulesPhaseName }) => readSessionRoleRules({
        sessionId,
        roleId: args.roleId,
        ...(args.phase ? { phase: args.phase } : {}),
        resolveAgent: id => ctx.sessionController.resolveAgent(id as SessionId),
      });
      track(ctx.webServer.register({ kind: 'exact', path: REVIEW_SUBMIT_PATH, handler: reviewServer.handler }));
      track(ctx.webServer.register({ kind: 'exact', path: ROLE_RULES_PATH, handler: reviewServer.roleRulesHandler(runRoleRules) }));
      track(ctx.tools.register(defineTool({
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
      })));
      // The stdio callbacks and the in-process HTTP endpoint run the same ticket/handoff/conversation logic; only
      // the workbench exposes them, so they stay undefined otherwise (the tools are still listed, calls report unavailable).
      let runTicket: ((sessionId: string, tool: TicketTool, args: Record<string, unknown>) => Promise<string>) | undefined;
      let runHandoff: ((sessionId: string, tool: HandoffTool, args: Record<string, unknown>) => Promise<string>) | undefined;
      let runConversationSend: ((sessionId: string, args: ConversationSendArgs) => Promise<string>) | undefined;
      let runSessionBind: ((sessionId: string, args: SessionBindArgs) => Promise<string>) | undefined;
      if (workbench) {
        const gateway = createTicketGateway(workbench);
        runConversationSend = async (sessionId, args) => JSON.stringify(await gateway.invoke('session_message_send', {
          fromSessionId: sessionId,
          toSessionId: args.toSessionId,
          text: args.text,
          ...(args.toHost ? { toHost: args.toHost } : {}),
          ...(args.summary ? { summary: args.summary } : {}),
          ...(args.mode ? { mode: args.mode } : {}),
          ...(args.messageId ? { messageId: args.messageId } : {}),
        }));
        runSessionBind = async (sessionId, args) => JSON.stringify(await gateway.invoke('session_bind', {
          originSessionId: sessionId,
          host: args.host?.trim() || defaultHost,
          sessionId,
        }));
        for (const tool of ticketTools(gateway, defineTool)) track(ctx.tools.register(tool));
        for (const tool of handoffTools(gateway, defineTool)) track(ctx.tools.register(tool));
        // Native `standard` DSH sessions get the same identity-anchor tools, bound from `exec.agent.id`.
        track(ctx.tools.register(defineTool({
          name: CONVERSATION_SEND_TOOL,
          description: '跨对话留言：把一句话送到另一个会话。发件方身份由当前会话自动锁定，不接受调用方传 fromSessionId。',
          parameters: {
            toSessionId: { type: 'string', required: true, description: '接收消息的会话 ID。' },
            text: { type: 'string', required: true, description: '留言正文。' },
            toHost: { type: 'string', description: '可选：目标会话所在宿主。' },
            summary: { type: 'string', description: '可选：给接收方看的摘要。' },
            mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue（默认）或 steer。' },
            messageId: { type: 'string', description: '可选：稳定幂等键。' },
          },
          output: { schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string', required: true } } },
            render: (_args: unknown, value: { message: string }) => [{ type: 'text', text: value.message }] },
          async execute(args: ConversationSendArgs, exec: { agent?: { id: string } }) {
            if (!exec.agent) throw new Error(`${CONVERSATION_SEND_TOOL} requires an owning agent session`);
            // The sender is always the owning session; a caller-supplied sender id is never accepted.
            return { message: await runConversationSend!(exec.agent.id, args) };
          },
        })));
        track(ctx.tools.register(defineTool({
          name: SESSION_BIND_TOOL,
          description: '一键把当前会话绑定到宿主，以便自动接收 A2A 完成通知与跨会话留言。originSessionId 与 sessionId 均由当前会话自动锁定。',
          parameters: { host: { type: 'string', description: '可选：目标宿主名，省略用默认宿主。' } },
          output: { schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string', required: true } } },
            render: (_args: unknown, value: { message: string }) => [{ type: 'text', text: value.message }] },
          async execute(args: SessionBindArgs, exec: { agent?: { id: string } }) {
            if (!exec.agent) throw new Error(`${SESSION_BIND_TOOL} requires an owning agent session`);
            return { message: await runSessionBind!(exec.agent.id, { ...(args.host ? { host: args.host } : {}) }) };
          },
        })));
        runTicket = (sessionId, tool, args) => runTicketTool(gateway, sessionId, tool, args as ExecutorTicketArgs, 'mcp');
        runHandoff = (sessionId, tool, args) => runHandoffTool(gateway, sessionId, tool, args, 'mcp');
        track(ctx.webServer.register({ kind: 'exact', path: TICKET_PATH, handler: reviewServer.ticketHandler(runTicket) }));
        track(ctx.webServer.register({ kind: 'exact', path: HANDOFF_PATH, handler: reviewServer.handoffHandler(runHandoff) }));
        track(ctx.webServer.register({ kind: 'exact', path: CONVERSATION_SEND_PATH, handler: reviewServer.conversationSendHandler(runConversationSend) }));
        track(ctx.webServer.register({ kind: 'exact', path: SESSION_BIND_PATH, handler: reviewServer.sessionBindHandler(runSessionBind) }));
      }
      // HTTP-capable ACP agents (agy/claude/codex and their profiles) connect here without spawning review-mcp.js.
      track(ctx.webServer.register({ kind: 'exact', path: REVIEW_MCP_HTTP_PATH,
        handler: reviewServer.mcpHttpHandler({
          origin, defaultHost, runTicket, runHandoff, runRoleRules, runConversationSend, runSessionBind,
          hasA2AExecution: id => Boolean(currentA2AExecution(id)),
        }) }));
      const mountedReview = reviewServer;
      const mountedHost = a2aHost;
      track(mcpRegistry.registerInternal({
        id: CONVERSATION_MCP_SERVER_NAME,
        order: 0,
        resolve: ({ sessionId, agent, mcpCapabilities }) => (mountedReview.host ? [mountedReview.mcpServer(sessionId, origin, { agent, mcpCapabilities })] : []),
      }));
      // bindEffect false: this fiber's single disposer below owns A2A close. A second
      // ctx.effect would race it, because Cordis unloads sibling effects concurrently.
      closeA2A = await mountDshA2A(ctx, input.a2a, join(home, 'plugins', '1agents-acp', 'a2a'), diagnostics, {
        release: sessionId => adapter.releaseSession(sessionId),
        delete: sessionId => adapter.deleteSession(sessionId),
        status: sessionId => adapter.sessionStatus(sessionId),
      }, host => { mountedReview.host = host; mountedHost.current = host; }, false);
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
