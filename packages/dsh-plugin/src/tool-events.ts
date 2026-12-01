/** Display metadata on empty stream blocks never becomes a local tool request. */
import type { SessionUpdate } from '@agentclientprotocol/sdk';

type ToolUpdate = Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>;
export interface RemoteTool {
  toolCallId: string;
  title?: string | null;
  name?: string;
  status?: ToolUpdate['status'];
  kind?: ToolUpdate['kind'];
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: ToolUpdate['content'];
  locations?: ToolUpdate['locations'];
}
export interface ToolEvent {
  turn: number;
  step: number;
  requestId: string;
  sequence: number;
  tool: RemoteTool;
}

export const MAX_TOOL_CONTENT_ITEMS = 8;
export const MAX_TOOL_TEXT_CHARS = 4096;
export const MAX_TOOL_TOTAL_CONTENT_CHARS = 8192;
export const MAX_TOOL_INPUT_FIELD_CHARS = 2048;
export const MAX_TOOL_COMMAND_CHARS = 4096;
export const MAX_TOOL_LOCATIONS = 16;

const PRESERVED_INPUT_KEYS = new Set([
  'Path', 'path', 'file_path', 'target_file',
  'Cwd', 'cwd', 'Url', 'url', 'Query', 'query',
  'Pattern', 'pattern', 'toolSummary', 'description',
  'Role', 'TypeName', 'Workspace',
]);
const COMMAND_INPUT_KEYS = new Set(['CommandLine', 'command']);

/** Truncate text on a valid UTF-16 boundary with an explicit omission marker. */
function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return `… [truncated, ${text.length} chars omitted]`;
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  const omitted = text.length - end;
  return `${text.slice(0, end)}\n… [truncated, ${omitted} chars omitted]`;
}

function compactJsonValue(
  value: unknown,
  limits: { maxStringChars: number; maxDepth: number; maxArrayItems: number; maxObjectKeys: number },
  depth = 0,
): unknown {
  if (typeof value === 'string') return truncateText(value, limits.maxStringChars);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= limits.maxDepth) return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
  if (Array.isArray(value)) {
    const items = value.slice(0, limits.maxArrayItems).map(item => compactJsonValue(item, limits, depth + 1));
    if (value.length > limits.maxArrayItems) items.push(`… [${value.length - limits.maxArrayItems} items omitted]`);
    return items;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  const count = Math.min(entries.length, limits.maxObjectKeys);
  for (let i = 0; i < count; i++) {
    const [key, entryValue] = entries[i]!;
    if (entryValue === undefined) continue;
    out[key] = compactJsonValue(entryValue, limits, depth + 1);
  }
  if (entries.length > limits.maxObjectKeys) {
    out._truncatedKeys = entries.length - limits.maxObjectKeys;
  }
  return out;
}

function compactRawInput(rawInput: unknown): unknown {
  if (typeof rawInput === 'string') return truncateText(rawInput, MAX_TOOL_INPUT_FIELD_CHARS);
  if (rawInput === null || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return compactJsonValue(rawInput, {
      maxStringChars: MAX_TOOL_INPUT_FIELD_CHARS,
      maxDepth: 3,
      maxArrayItems: 32,
      maxObjectKeys: 32,
    });
  }
  const entries = Object.entries(rawInput as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  const count = Math.min(entries.length, 32);
  for (let i = 0; i < count; i++) {
    const [key, value] = entries[i]!;
    if (value === undefined) continue;
    if (typeof value === 'string') {
      if (PRESERVED_INPUT_KEYS.has(key)) out[key] = value;
      else if (COMMAND_INPUT_KEYS.has(key)) out[key] = truncateText(value, MAX_TOOL_COMMAND_CHARS);
      else out[key] = truncateText(value, MAX_TOOL_INPUT_FIELD_CHARS);
    } else {
      out[key] = compactJsonValue(value, {
        maxStringChars: 512,
        maxDepth: 3,
        maxArrayItems: 32,
        maxObjectKeys: 24,
      }, 1);
    }
  }
  if (entries.length > 32) out._truncatedKeys = entries.length - 32;
  return out;
}

function compactEmbeddedContent(
  inner: Record<string, unknown>,
  remaining: number,
): { value: Record<string, unknown>; consumed: number } {
  const type = inner.type;
  if (type === 'image' || type === 'audio') {
    const out: Record<string, unknown> = { type };
    if (typeof inner.mimeType === 'string') out.mimeType = truncateText(inner.mimeType, 128);
    if (typeof inner.uri === 'string') out.uri = truncateText(inner.uri, 512);
    if (typeof inner.data === 'string') out.data = `[omitted, ${inner.data.length} chars]`;
    const serialized = JSON.stringify(out).length;
    return { value: out, consumed: Math.max(128, Math.min(remaining, serialized)) };
  }
  if (type === 'resource' && inner.resource && typeof inner.resource === 'object' && !Array.isArray(inner.resource)) {
    const res = inner.resource as Record<string, unknown>;
    const outRes: Record<string, unknown> = {};
    let consumed = 128;
    if (typeof res.uri === 'string') outRes.uri = truncateText(res.uri, 512);
    if (typeof res.mimeType === 'string') outRes.mimeType = truncateText(res.mimeType, 128);
    if (typeof res.text === 'string') {
      const limit = Math.min(MAX_TOOL_TEXT_CHARS, Math.max(0, remaining - consumed));
      outRes.text = truncateText(res.text, limit);
      consumed += Math.min(res.text.length, limit);
    }
    if (typeof res.blob === 'string') {
      outRes.blob = `[omitted, ${res.blob.length} chars]`;
    }
    return { value: { type: 'resource', resource: outRes }, consumed: Math.min(remaining, consumed) };
  }
  const bounded = compactJsonValue(inner, {
    maxStringChars: Math.min(512, remaining),
    maxDepth: 3,
    maxArrayItems: 16,
    maxObjectKeys: 16,
  }) as Record<string, unknown>;
  return { value: bounded, consumed: Math.max(128, Math.min(remaining, JSON.stringify(bounded).length)) };
}

function compactContent(content: ToolUpdate['content']): { content: ToolUpdate['content']; hasDisplayContent: boolean } {
  if (!Array.isArray(content) || content.length === 0) return { content: undefined, hasDisplayContent: false };
  const compacted: NonNullable<ToolUpdate['content']> = [];
  let remaining = MAX_TOOL_TOTAL_CONTENT_CHARS;
  let hasDisplayContent = false;
  for (const item of content) {
    if (compacted.length >= MAX_TOOL_CONTENT_ITEMS || remaining <= 0) break;
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'content' && item.content && typeof item.content === 'object') {
      if (item.content.type === 'text' && typeof item.content.text === 'string') {
        if (item.content.text.trim() === '') continue;
        const limit = Math.min(MAX_TOOL_TEXT_CHARS, remaining);
        const text = truncateText(item.content.text, limit);
        remaining -= Math.min(item.content.text.length, limit);
        compacted.push({ ...item, content: { ...item.content, text } });
        hasDisplayContent = true;
      } else {
        const { value, consumed } = compactEmbeddedContent(item.content as Record<string, unknown>, remaining);
        remaining -= consumed;
        compacted.push({ ...item, content: value as typeof item.content });
      }
      continue;
    }
    if (item.type === 'diff' && typeof item.path === 'string') {
      const half = Math.max(256, Math.min(MAX_TOOL_TEXT_CHARS, Math.floor(remaining / 2)));
      const oldText = typeof item.oldText === 'string' ? truncateText(item.oldText, half) : item.oldText;
      const newText = typeof item.newText === 'string' ? truncateText(item.newText, half) : item.newText;
      remaining -= Math.min(typeof item.oldText === 'string' ? item.oldText.length : 0, half)
        + Math.min(typeof item.newText === 'string' ? item.newText.length : 0, half);
      compacted.push({ ...item, path: truncateText(item.path, 512), oldText, newText });
      hasDisplayContent = true;
      continue;
    }
    const bounded = compactJsonValue(item, {
      maxStringChars: Math.min(MAX_TOOL_TEXT_CHARS, remaining),
      maxDepth: 3,
      maxArrayItems: 16,
      maxObjectKeys: 16,
    });
    remaining -= Math.max(128, Math.min(remaining, JSON.stringify(bounded).length));
    compacted.push(bounded as NonNullable<ToolUpdate['content']>[number]);
  }
  return { content: compacted.length > 0 ? compacted : undefined, hasDisplayContent };
}

/** ACP updates replace supplied fields and leave omitted fields intact. */
export function mergeTool(previous: RemoteTool | undefined, update: ToolUpdate): RemoteTool {
  const tool: RemoteTool = { ...previous, toolCallId: update.toolCallId };
  for (const key of ['title', 'status', 'kind', 'rawInput', 'rawOutput', 'content', 'locations'] as const) {
    if (update[key] !== undefined && (update[key] !== null || key === 'rawInput' || key === 'rawOutput')) Object.assign(tool, { [key]: update[key] });
  }
  // The service's friendly name is display metadata, separate from ACP's title.
  const name = (update._meta?.['1agents'] as { toolName?: string } | undefined)?.toolName;
  if (name && (name !== 'Tool' || !tool.name)) tool.name = name;
  return tool;
}

/**
 * Produce a bounded, display-ready RemoteTool snapshot for DSH session logs.
 * Full payloads stay in the native Agent transcript; DSH keeps bounded display
 * fields and drops rawOutput when content already carries text or diff output.
 */
export function compactRemoteTool(tool: RemoteTool): RemoteTool {
  const out: RemoteTool = { toolCallId: tool.toolCallId };
  if (tool.title !== undefined) out.title = typeof tool.title === 'string' ? truncateText(tool.title, 512) : tool.title;
  if (tool.name !== undefined) out.name = tool.name;
  if (tool.status !== undefined) out.status = tool.status;
  if (tool.kind !== undefined) out.kind = tool.kind;
  if (tool.rawInput !== undefined) out.rawInput = compactRawInput(tool.rawInput);
  if (Array.isArray(tool.locations) && tool.locations.length > 0) {
    out.locations = tool.locations.slice(0, MAX_TOOL_LOCATIONS);
  }
  const { content, hasDisplayContent } = compactContent(tool.content);
  if (content !== undefined) out.content = content;
  if (!hasDisplayContent && tool.rawOutput !== undefined) {
    out.rawOutput = compactJsonValue(tool.rawOutput, {
      maxStringChars: MAX_TOOL_TEXT_CHARS,
      maxDepth: 4,
      maxArrayItems: 32,
      maxObjectKeys: 32,
    });
  }
  return out;
}

function isSettledStatus(status: RemoteTool['status']): boolean {
  return status === 'completed' || status === 'failed';
}

/**
 * Decide whether a compacted tool snapshot adds new observable state beyond
 * the last snapshot already emitted into the DSH stream.
 */
export function shouldEmitToolUpdate(previous: RemoteTool | undefined, next: RemoteTool): boolean {
  if (!previous) return true;
  if (isSettledStatus(previous.status)) {
    if (!isSettledStatus(next.status)) return false;
    return JSON.stringify(previous) !== JSON.stringify(next);
  }
  if (previous.status === 'in_progress' && next.status === 'pending') {
    const sameWithoutStatus = JSON.stringify({ ...previous, status: undefined })
      === JSON.stringify({ ...next, status: undefined });
    if (sameWithoutStatus) return false;
  }
  return JSON.stringify(previous) !== JSON.stringify(next);
}
