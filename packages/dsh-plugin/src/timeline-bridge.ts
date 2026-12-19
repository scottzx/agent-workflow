/**
 * Per-session bridge exposing DSH's official Timeline plugin tools (`timeline_tree`,
 * `timeline_tasks`, `timeline_pull`, `timeline_read`, `timeline_reply`) through the
 * existing `oneagents-conversation` MCP channel so ACP agents (Antigravity, Claude,
 * Codex, Pi) share the same single-session task-tree UI as native DSH agents.
 *
 * Security & scope invariants:
 *   - Strict allowlist: ONLY the 5 `timeline_*` tools are ever bridged. Host tools such
 *     as `bash`, `file_edit`, `subagent`, or legacy `todo_write` are NEVER bridged.
 *   - Zero fallback: when `@deepseek-ai/dsh-timeline` is not enabled on the host (none of
 *     the 5 tools exist in the session's tool registry), `listTools()` returns `[]`.
 *   - Respects DSH delegation masks: whenever `agent.ctx.tools` exists on the owning
 *     session agent, lookup and execution go strictly through that scoped registry (never
 *     bypassing `agent.ctx.tools.restrict({ deny: planningTools })`).
 */
import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';

/** Exact allowlist of DSH Timeline planning tools exposed over MCP when enabled on the host. */
export const DSH_TIMELINE_TOOL_NAMES = [
  'timeline_tree',
  'timeline_tasks',
  'timeline_pull',
  'timeline_read',
  'timeline_reply',
] as const;

export type DshTimelineToolName = typeof DSH_TIMELINE_TOOL_NAMES[number];

const TIMELINE_TOOL_SET: ReadonlySet<string> = new Set(DSH_TIMELINE_TOOL_NAMES);

const TIMELINE_SCOPE_NOTE = '（DSH 本会话时间轴任务树：记录当前会话自身步骤与进度，不用于跨会话 A2A 派单）';

export interface McpBridgedToolDef {
  name: DshTimelineToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface DshToolLike {
  name?: unknown;
  description?: unknown;
  parameters?: unknown;
  inputSchema?: unknown;
  jsonSchema?: unknown;
  toJsonSchema?: () => unknown;
  output?: {
    render?: (args: unknown, value: unknown) => unknown;
  };
  execute?: (args: Record<string, unknown>, exec: Record<string, unknown>) => unknown;
}

interface DshToolsRegistryLike {
  get?: (name: string) => DshToolLike | undefined;
  getAll?: () => readonly DshToolLike[];
  execute?: (input: {
    calls: readonly { id: string; name: string; arguments: string }[];
    agent?: DshAgentLike;
    signal?: AbortSignal;
  }) => unknown;
}

interface DshAgentLike {
  id?: string;
  ctx?: { tools?: DshToolsRegistryLike };
}

export interface DshTimelineBridge {
  listTools(sessionId: string): McpBridgedToolDef[];
  callTool(sessionId: string, toolName: string, args: Record<string, unknown>): Promise<string>;
}

/** True only for the 5 allowlisted DSH Timeline tool names. */
export function isDshTimelineToolName(name: unknown): name is DshTimelineToolName {
  return typeof name === 'string' && TIMELINE_TOOL_SET.has(name);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function isObjectJsonSchema(value: unknown): value is Record<string, unknown> {
  const rec = asRecord(value);
  return Boolean(rec && rec.type === 'object' && (!('properties' in rec) || asRecord(rec.properties)));
}

/** Convert one DSH `defineTool` parameter node into standard JSON Schema. */
function convertDshParamNode(raw: unknown): Record<string, unknown> {
  const node = asRecord(raw);
  if (!node) return {};
  if (typeof node.toJsonSchema === 'function') {
    try {
      const produced = asRecord((node.toJsonSchema as () => unknown)());
      if (produced) return produced;
    } catch { /* fall through to structural conversion */ }
  }
  const out: Record<string, unknown> = {};
  if (typeof node.type === 'string') out.type = node.type;
  if (typeof node.description === 'string' && node.description.trim()) out.description = node.description;
  if (Array.isArray(node.enum)) out.enum = [...node.enum];
  for (const key of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern', 'default'] as const) {
    if (node[key] !== undefined) out[key] = node[key];
  }
  if (typeof node.additionalProperties === 'boolean') out.additionalProperties = node.additionalProperties;
  if (node.items !== undefined) out.items = convertDshParamNode(node.items);
  const props = asRecord(node.properties);
  if (props) {
    const convertedProps: Record<string, unknown> = {};
    const required: string[] = Array.isArray(node.required)
      ? node.required.filter((item): item is string => typeof item === 'string')
      : [];
    for (const [key, child] of Object.entries(props)) {
      const childRec = asRecord(child);
      if (childRec?.required === true && !required.includes(key)) required.push(key);
      convertedProps[key] = convertDshParamNode(child);
    }
    out.type = out.type ?? 'object';
    out.properties = convertedProps;
    if (required.length) out.required = required;
  }
  if (Array.isArray(node.oneOf)) out.oneOf = node.oneOf.map(convertDshParamNode);
  if (Array.isArray(node.anyOf)) out.anyOf = node.anyOf.map(convertDshParamNode);
  return out;
}

/**
 * Project a DSH host `ToolDefinition` into a valid MCP JSON Schema `{ type: 'object', ... }`.
 * Handles pre-built JSON Schema, Schemastery/toJsonSchema builders, and DSH `defineTool` parameter maps.
 */
export function dshToolToMcpInputSchema(tool: DshToolLike): Record<string, unknown> {
  if (isObjectJsonSchema(tool.inputSchema)) return { ...tool.inputSchema };
  if (isObjectJsonSchema(tool.jsonSchema)) return { ...tool.jsonSchema };
  if (typeof tool.toJsonSchema === 'function') {
    try {
      const schema = tool.toJsonSchema();
      if (isObjectJsonSchema(schema)) return { ...schema };
    } catch { /* fall through */ }
  }
  const params = asRecord(tool.parameters);
  if (params) {
    if (typeof params.toJsonSchema === 'function') {
      try {
        const schema = (params.toJsonSchema as () => unknown)();
        if (isObjectJsonSchema(schema)) return { ...schema };
      } catch { /* fall through */ }
    }
    if (isObjectJsonSchema(params)) return { ...params };
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, rawChild] of Object.entries(params)) {
      const child = asRecord(rawChild);
      if (child?.required === true) required.push(key);
      properties[key] = convertDshParamNode(rawChild);
    }
    return {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
    };
  }
  return { type: 'object', properties: {}, additionalProperties: true };
}

function formatToolDescription(raw: unknown, name: DshTimelineToolName): string {
  const base = typeof raw === 'string' && raw.trim() ? raw.trim() : `DSH Timeline tool: ${name}`;
  return base.includes('DSH 本会话时间轴任务树') ? base : `${base} ${TIMELINE_SCOPE_NOTE}`;
}

function extractTextFromBlocks(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts: string[] = [];
  for (const item of value) {
    const block = asRecord(item);
    if (!block) continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.length ? parts.join('\n') : undefined;
}

function formatExecutionResult(args: Record<string, unknown>, value: unknown, tool: DshToolLike): string {
  if (typeof value === 'string') return value;
  const directBlocks = extractTextFromBlocks(value);
  if (directBlocks !== undefined) return directBlocks;
  const rec = asRecord(value);
  if (rec) {
    if (rec.isError === true) {
      const errText = extractTextFromBlocks(rec.content)
        ?? (typeof rec.error === 'string' ? rec.error : undefined)
        ?? (typeof rec.message === 'string' ? rec.message : undefined);
      throw new Error(errText || 'Timeline tool execution failed');
    }
    const contentBlocks = extractTextFromBlocks(rec.content);
    if (contentBlocks !== undefined) return contentBlocks;
    const outputBlocks = extractTextFromBlocks(rec.output);
    if (outputBlocks !== undefined) return outputBlocks;
    if ('result' in rec && rec.result !== undefined) {
      return formatExecutionResult(args, rec.result, tool);
    }
  }
  if (typeof tool.output?.render === 'function') {
    try {
      const rendered = tool.output.render(args, value);
      if (typeof rendered === 'string') return rendered;
      const renderedBlocks = extractTextFromBlocks(rendered);
      if (renderedBlocks !== undefined) return renderedBlocks;
    } catch { /* fall through to JSON serialization */ }
  }
  if (value === undefined || value === null) return JSON.stringify({ ok: true });
  return JSON.stringify(value);
}

function lookupTool(registry: DshToolsRegistryLike | undefined, name: DshTimelineToolName): DshToolLike | undefined {
  if (!registry) return undefined;
  if (typeof registry.get === 'function') {
    try {
      const found = registry.get(name);
      if (found) return found;
    } catch {
      return undefined;
    }
  }
  if (typeof registry.getAll === 'function') {
    try {
      const all = registry.getAll();
      if (Array.isArray(all)) return all.find(item => item?.name === name);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Create a per-session DSH Timeline bridge bound to the Cordis host context.
 *
 * Lookup order:
 *   1. If `ctx.agents.get(sessionId)` has its own scoped `agent.ctx.tools`, use ONLY that
 *      registry so DSH's own subagent restrictions (`restrict({ deny: planningTools })`)
 *      are strictly enforced.
 *   2. Only when no owning agent or scoped registry exists yet (e.g. initial handshake
 *      before agent hydration) fall back to root `ctx.tools` for read-only discovery.
 */
export function createTimelineBridge(ctx: Context): DshTimelineBridge {
  const resolveSessionScope = (sessionId: string): { agent?: DshAgentLike; registry?: DshToolsRegistryLike } => {
    const agents = (ctx as unknown as { agents?: { get?: (id: string) => DshAgentLike | undefined } }).agents;
    let agent: DshAgentLike | undefined;
    try { agent = agents?.get?.(sessionId); } catch { agent = undefined; }
    if (agent?.ctx?.tools) return { agent, registry: agent.ctx.tools };
    const rootTools = (ctx as unknown as { tools?: DshToolsRegistryLike }).tools;
    return { ...(agent ? { agent } : {}), ...(rootTools ? { registry: rootTools } : {}) };
  };

  return {
    listTools(sessionId: string): McpBridgedToolDef[] {
      const { registry } = resolveSessionScope(sessionId);
      if (!registry) return [];
      const defs: McpBridgedToolDef[] = [];
      for (const name of DSH_TIMELINE_TOOL_NAMES) {
        const tool = lookupTool(registry, name);
        if (!tool) continue;
        defs.push({
          name,
          description: formatToolDescription(tool.description, name),
          inputSchema: dshToolToMcpInputSchema(tool),
        });
      }
      return defs;
    },

    async callTool(sessionId: string, toolName: string, args: Record<string, unknown>): Promise<string> {
      if (!isDshTimelineToolName(toolName)) {
        throw new Error(`Unsupported DSH Timeline tool: ${toolName}`);
      }
      const { agent, registry } = resolveSessionScope(sessionId);
      const tool = lookupTool(registry, toolName);
      if (!tool) {
        throw new Error(`DSH Timeline tool "${toolName}" is not enabled or is restricted for this session`);
      }
      const signal = AbortSignal.timeout(60_000);
      // Prefer the registry's execution pipeline when available (validation + hooks + session binding).
      if (typeof registry?.execute === 'function') {
        const callId = `mcp-timeline-${randomUUID()}`;
        let batch: unknown;
        try {
          batch = await Promise.resolve(registry.execute({
            calls: [{ id: callId, name: toolName, arguments: JSON.stringify(args) }],
            ...(agent ? { agent } : {}),
            signal,
          }));
        } catch (error) {
          const base = error instanceof Error ? error.message : String(error);
          const cause = error instanceof Error && 'cause' in error ? (error as { cause?: unknown }).cause : undefined;
          const detail = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : undefined;
          throw new Error(detail && !base.includes(detail) ? `${base}: ${detail}` : base);
        }
        const batchRec = asRecord(batch);
        const list = Array.isArray(batch)
          ? batch
          : Array.isArray(batchRec?.results)
            ? batchRec.results
            : undefined;
        if (list) {
          const entry = list.find(item => {
            const itemRec = asRecord(item);
            return itemRec?.callId === callId || itemRec?.id === callId;
          }) ?? list[0];
          const rec = asRecord(entry);
          if (rec?.error) {
            const err = rec.error;
            throw new Error(err instanceof Error ? err.message : typeof err === 'string' ? err : JSON.stringify(err));
          }
          return formatExecutionResult(args, entry, tool);
        }
        if (batch !== undefined) return formatExecutionResult(args, batch, tool);
      }
      if (typeof tool.execute !== 'function') {
        throw new Error(`DSH Timeline tool "${toolName}" is not executable on this host`);
      }
      const raw = await Promise.resolve(tool.execute(args, { ...(agent ? { agent } : {}), sessionId, signal }));
      return formatExecutionResult(args, raw, tool);
    },
  };
}
