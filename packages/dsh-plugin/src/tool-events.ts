/** Display metadata on empty stream blocks never becomes a local tool request. */
import type { SessionUpdate } from '@agentclientprotocol/sdk';

type ToolUpdate = Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>;
export interface RemoteTool {
  // ACP defines this as a string, but a malformed upstream may omit it. It is
  // normalized (never written as `undefined`) when snapshots are produced.
  toolCallId?: string;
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

interface CompactLimits {
  maxStringChars: number;
  maxDepth: number;
  maxArrayItems: number;
  maxObjectKeys: number;
}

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

/**
 * True only for plain JSON records: a null prototype or the intrinsic
 * Object.prototype. Exotic prototypes (Date, Error, Map, class instances) are
 * rejected so they are never passed through as if they were plain objects.
 */
function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/**
 * Strict lossless-JSON normalizer aligned with DSH `snapshotJsonValue`
 * (`@deepseek-ai/dsh-util-values`). Every value it returns is guaranteed to
 * survive a lossless JSON round trip: no `undefined`/function/symbol/bigint,
 * no `NaN`/`Infinity`/`-0`, no sparse array holes, no exotic prototypes and no
 * cycles. `undefined`/function/symbol signals "omit this key": object callers
 * skip the property, array callers substitute `null`.
 */
function compactJsonValue(
  value: unknown,
  limits: CompactLimits,
  depth = 0,
  seen: Set<object> = new Set(),
): unknown {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'string') return truncateText(value as string, limits.maxStringChars);
  if (kind === 'boolean') return value;
  if (kind === 'number') {
    const num = value as number;
    return Number.isFinite(num) ? (Object.is(num, -0) ? 0 : num) : null;
  }
  if (kind === 'bigint') return truncateText(String(value as bigint), limits.maxStringChars);
  if (kind === 'undefined' || kind === 'function' || kind === 'symbol') return undefined;

  const object = value as object;
  if (seen.has(object)) return '[circular]';
  if (depth >= limits.maxDepth) {
    return Array.isArray(object) ? `[Array(${(object as unknown[]).length})]` : '[Object]';
  }

  if (Array.isArray(object)) {
    const source = object as unknown[];
    const count = Math.min(source.length, limits.maxArrayItems);
    seen.add(object);
    const items: unknown[] = [];
    // Explicit index loop avoids leaving holes from a sparse source array.
    for (let i = 0; i < count; i++) {
      const normalized = compactJsonValue(source[i], limits, depth + 1, seen);
      items.push(normalized === undefined ? null : normalized);
    }
    seen.delete(object);
    if (source.length > limits.maxArrayItems) {
      items.push(`… [${source.length - limits.maxArrayItems} items omitted]`);
    }
    return items;
  }

  // Non-plain objects are never passed through with their exotic prototype.
  if (!isPlainObject(object)) {
    if (object instanceof Date) {
      const time = object.getTime();
      return Number.isFinite(time) ? object.toISOString() : truncateText(String(object), limits.maxStringChars);
    }
    if (object instanceof Error) return truncateText(String(object), limits.maxStringChars);
    // Map/Set/custom class instances fall through: enumerable own properties are
    // copied into a fresh plain object (empty for Map/Set), which is lossless.
  }

  const entries = Object.entries(object as Record<string, unknown>);
  const count = Math.min(entries.length, limits.maxObjectKeys);
  const out: Record<string, unknown> = {};
  seen.add(object);
  for (let i = 0; i < count; i++) {
    const [key, entryValue] = entries[i]!;
    const normalized = compactJsonValue(entryValue, limits, depth + 1, seen);
    // undefined/function/symbol keys must not be written at all.
    if (normalized === undefined) continue;
    out[key] = normalized;
  }
  seen.delete(object);
  if (entries.length > limits.maxObjectKeys) {
    out._truncatedKeys = entries.length - limits.maxObjectKeys;
  }
  return out;
}

/** Copy enumerable own fields of `source` into a fresh plain object, excluding
 * `exclude`, normalizing every value through {@link compactJsonValue}. */
function losslessExtras(
  source: Record<string, unknown>,
  exclude: readonly string[],
  limits: CompactLimits,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (exclude.includes(key)) continue;
    const normalized = compactJsonValue(value, limits);
    if (normalized === undefined) continue;
    out[key] = normalized;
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
      const normalized = compactJsonValue(value, {
        maxStringChars: 512,
        maxDepth: 5,
        maxArrayItems: 32,
        maxObjectKeys: 24,
      }, 1);
      if (normalized !== undefined) out[key] = normalized;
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
    const serialized = JSON.stringify(out)?.length ?? 0;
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
  return { value: bounded, consumed: Math.max(128, Math.min(remaining, JSON.stringify(bounded)?.length ?? 0)) };
}

const CONTENT_ITEM_LIMITS: CompactLimits = {
  maxStringChars: MAX_TOOL_TEXT_CHARS,
  maxDepth: 3,
  maxArrayItems: 16,
  maxObjectKeys: 16,
};

function compactContent(content: ToolUpdate['content']): { content: ToolUpdate['content']; hasDisplayContent: boolean } {
  if (!Array.isArray(content) || content.length === 0) return { content: undefined, hasDisplayContent: false };
  const compacted: NonNullable<ToolUpdate['content']> = [];
  let remaining = MAX_TOOL_TOTAL_CONTENT_CHARS;
  let hasDisplayContent = false;
  for (const item of content) {
    if (compacted.length >= MAX_TOOL_CONTENT_ITEMS || remaining <= 0) break;
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'content' && item.content && typeof item.content === 'object') {
      const inner = item.content as Record<string, unknown>;
      // Sanitize every extra field on the wrapper AND the embedded block so a
      // stray `annotations: { audience: undefined }` never survives.
      const itemExtras = losslessExtras(item as unknown as Record<string, unknown>, ['type', 'content'], CONTENT_ITEM_LIMITS);
      if (inner.type === 'text' && typeof inner.text === 'string') {
        if (inner.text.trim() === '') continue;
        const limit = Math.min(MAX_TOOL_TEXT_CHARS, remaining);
        const text = truncateText(inner.text, limit);
        remaining -= Math.min(inner.text.length, limit);
        const innerExtras = losslessExtras(inner, ['type', 'text'], CONTENT_ITEM_LIMITS);
        compacted.push({
          ...itemExtras,
          type: 'content',
          content: { ...innerExtras, type: 'text', text },
        } as NonNullable<ToolUpdate['content']>[number]);
        hasDisplayContent = true;
      } else {
        const { value, consumed } = compactEmbeddedContent(inner, remaining);
        remaining -= consumed;
        compacted.push({ ...itemExtras, type: 'content', content: value } as NonNullable<ToolUpdate['content']>[number]);
      }
      continue;
    }
    if (item.type === 'diff' && typeof item.path === 'string') {
      const diff = item as unknown as Record<string, unknown>;
      const half = Math.max(256, Math.min(MAX_TOOL_TEXT_CHARS, Math.floor(remaining / 2)));
      const extras = losslessExtras(diff, ['type', 'path', 'oldText', 'newText'], CONTENT_ITEM_LIMITS);
      const next: Record<string, unknown> = { ...extras, type: 'diff', path: truncateText(item.path, 512) };
      let consumed = 0;
      // Only an explicit string is truncated and written; null stays null; an
      // absent/undefined side must NOT appear as an `oldText`/`newText` key.
      if (typeof diff.oldText === 'string') {
        next.oldText = truncateText(diff.oldText, half);
        consumed += Math.min(diff.oldText.length, half);
      } else if (diff.oldText === null) {
        next.oldText = null;
      }
      if (typeof diff.newText === 'string') {
        next.newText = truncateText(diff.newText, half);
        consumed += Math.min(diff.newText.length, half);
      } else if (diff.newText === null) {
        next.newText = null;
      }
      remaining -= consumed;
      compacted.push(next as unknown as NonNullable<ToolUpdate['content']>[number]);
      hasDisplayContent = true;
      continue;
    }
    const bounded = compactJsonValue(item, {
      maxStringChars: Math.min(MAX_TOOL_TEXT_CHARS, remaining),
      maxDepth: 3,
      maxArrayItems: 16,
      maxObjectKeys: 16,
    });
    remaining -= Math.max(128, Math.min(remaining, JSON.stringify(bounded)?.length ?? 0));
    if (bounded !== undefined) compacted.push(bounded as NonNullable<ToolUpdate['content']>[number]);
  }
  return { content: compacted.length > 0 ? compacted : undefined, hasDisplayContent };
}

/**
 * Normalize an ACP `toolCallId` for lossless-JSON output. Only a string is a
 * valid identifier; a finite number is coerced to its string form. Anything
 * else (`undefined`, object, bigint, ...) yields `undefined` so callers omit the
 * key entirely instead of writing `toolCallId: undefined`, which DSH
 * `snapshotJsonValue` rejects.
 */
function normalizeToolCallId(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** ACP updates replace supplied fields and leave omitted fields intact. */
export function mergeTool(previous: RemoteTool | undefined, update: ToolUpdate): RemoteTool {
  const tool: RemoteTool = { ...previous };
  // Preserve the previous valid id when the update omits (or supplies a
  // non-string) toolCallId; never clobber it with `undefined`.
  const toolCallId = normalizeToolCallId((update as { toolCallId?: unknown }).toolCallId);
  if (toolCallId !== undefined) tool.toolCallId = toolCallId;
  else if (previous?.toolCallId !== undefined) tool.toolCallId = previous.toolCallId;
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
 *
 * Every returned field is normalized — the `toolCallId` via {@link
 * normalizeToolCallId} (a string, or a finite number coerced to string, else the
 * key is omitted) and everything else via {@link compactJsonValue} — so the
 * whole snapshot always satisfies DSH `snapshotJsonValue`.
 */
export function compactRemoteTool(tool: RemoteTool): RemoteTool {
  const out: Partial<RemoteTool> = {};
  const toolCallId = normalizeToolCallId(tool.toolCallId);
  if (toolCallId !== undefined) out.toolCallId = toolCallId;
  if (tool.title !== undefined) {
    const title = compactJsonValue(tool.title, { maxStringChars: 512, maxDepth: 2, maxArrayItems: 8, maxObjectKeys: 8 });
    if (title !== undefined) out.title = title as RemoteTool['title'];
  }
  if (tool.name !== undefined) {
    const name = compactJsonValue(tool.name, { maxStringChars: 512, maxDepth: 2, maxArrayItems: 8, maxObjectKeys: 8 });
    if (name !== undefined) out.name = name as RemoteTool['name'];
  }
  if (tool.status !== undefined) {
    const status = compactJsonValue(tool.status, { maxStringChars: 64, maxDepth: 2, maxArrayItems: 8, maxObjectKeys: 8 });
    if (status !== undefined) out.status = status as RemoteTool['status'];
  }
  if (tool.kind !== undefined) {
    const kind = compactJsonValue(tool.kind, { maxStringChars: 64, maxDepth: 2, maxArrayItems: 8, maxObjectKeys: 8 });
    if (kind !== undefined) out.kind = kind as RemoteTool['kind'];
  }
  if (tool.rawInput !== undefined) {
    const rawInput = compactRawInput(tool.rawInput);
    if (rawInput !== undefined) out.rawInput = rawInput;
  }
  if (Array.isArray(tool.locations) && tool.locations.length > 0) {
    const locations: NonNullable<RemoteTool['locations']> = [];
    for (const location of tool.locations.slice(0, MAX_TOOL_LOCATIONS)) {
      const normalized = compactJsonValue(location, { maxStringChars: 512, maxDepth: 3, maxArrayItems: 16, maxObjectKeys: 16 });
      if (normalized !== undefined) locations.push(normalized as NonNullable<RemoteTool['locations']>[number]);
    }
    if (locations.length > 0) out.locations = locations;
  }
  const { content, hasDisplayContent } = compactContent(tool.content);
  if (content !== undefined) out.content = content;
  if (!hasDisplayContent && tool.rawOutput !== undefined) {
    const rawOutput = compactJsonValue(tool.rawOutput, {
      maxStringChars: MAX_TOOL_TEXT_CHARS,
      maxDepth: 4,
      maxArrayItems: 32,
      maxObjectKeys: 32,
    });
    if (rawOutput !== undefined) out.rawOutput = rawOutput;
  }
  return out as RemoteTool;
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

export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface NormalizedQuestionOption {
  label: string;
  description?: string;
}

export interface NormalizedQuestion {
  id: string;
  question: string;
  header?: string;
  options?: NormalizedQuestionOption[];
  multiSelect: boolean;
}

export interface QuestionAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
}

export interface SubagentInvokeInfo {
  toolCallId: string;
  label: string;
  role?: string;
  typeName?: string;
  prompt?: string;
  model?: string;
}

function cleanToolIdentifier(tool: RemoteTool): string {
  const rawName = typeof tool.name === 'string' ? tool.name.trim() : '';
  if (rawName && rawName !== 'Tool') return rawName;
  const rawTitle = typeof tool.title === 'string' ? tool.title.trim() : '';
  const match = /^Run\s+([a-zA-Z0-9_.:/-]+)$/.exec(rawTitle);
  return match ? match[1]! : rawTitle;
}

export function normalizeTodoStatus(status: unknown): TodoItem['status'] {
  if (status === 'completed' || status === 'done' || status === 'skipped') return 'completed';
  if (status === 'in_progress' || status === 'running' || status === 'active') return 'in_progress';
  return 'pending';
}

/**
 * Normalize Antigravity `steps`, DSH `todos`, or ACP `plan.entries` into
 * deduplicated DSH `TodoItem[]` (matching `@deepseek-ai/dsh-tool-todo`).
 */
export function normalizeTodoList(items: unknown): TodoItem[] {
  if (!Array.isArray(items)) return [];
  const byContent = new Map<string, TodoItem>();
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const rawText = typeof record.content === 'string' ? record.content : typeof record.title === 'string' ? record.title : '';
    const content = rawText.trim();
    if (!content) continue;
    byContent.set(content, { content, status: normalizeTodoStatus(record.status) });
  }
  return [...byContent.values()];
}

const TODO_TOOL_IDS = new Set(['update_steps', 'todo_write', 'TodoWrite']);

export function extractTodosFromTool(tool: RemoteTool): TodoItem[] | undefined {
  const id = cleanToolIdentifier(tool);
  const input = tool.rawInput;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  if (!TODO_TOOL_IDS.has(id) && !Array.isArray(record.steps)) return undefined;
  const rawList = Array.isArray(record.todos) ? record.todos : Array.isArray(record.steps) ? record.steps : undefined;
  if (!rawList) return undefined;
  return normalizeTodoList(rawList);
}

export function extractTodosFromPlan(update: SessionUpdate): TodoItem[] | undefined {
  if (update.sessionUpdate !== 'plan') return undefined;
  const entries = (update as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return undefined;
  return normalizeTodoList(entries);
}

const ASK_QUESTION_TOOL_IDS = new Set(['ask_question', 'ask_user_question']);

export function isAskQuestionTool(tool: RemoteTool): boolean {
  return ASK_QUESTION_TOOL_IDS.has(cleanToolIdentifier(tool));
}

export function extractQuestionItems(tool: RemoteTool): NormalizedQuestion[] {
  const input = tool.rawInput;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  const rawQuestions = (input as { questions?: unknown }).questions;
  if (!Array.isArray(rawQuestions)) return [];
  const result: NormalizedQuestion[] = [];
  const usedIds = new Set<string>();
  for (let i = 0; i < rawQuestions.length; i++) {
    const item = rawQuestions[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const q = item as Record<string, unknown>;
    const question = typeof q.question === 'string' ? q.question.trim() : '';
    if (!question) continue;
    const rawId = typeof q.id === 'string' && q.id.trim() !== '' ? q.id.trim() : `q-${i + 1}`;
    let id = rawId;
    let suffix = 2;
    while (usedIds.has(id)) { id = `${rawId}-${suffix++}`; }
    usedIds.add(id);
    const header = typeof q.header === 'string' && q.header.trim() !== '' ? q.header.trim() : undefined;
    let options: NormalizedQuestionOption[] | undefined;
    if (Array.isArray(q.options)) {
      const parsed: NormalizedQuestionOption[] = [];
      for (const opt of q.options) {
        if (typeof opt === 'string') {
          const label = opt.trim();
          if (label) parsed.push({ label });
        } else if (opt && typeof opt === 'object' && !Array.isArray(opt)) {
          const rec = opt as Record<string, unknown>;
          const label = typeof rec.label === 'string' ? rec.label.trim() : '';
          if (!label) continue;
          const description = typeof rec.description === 'string' && rec.description.trim() !== '' ? rec.description.trim() : undefined;
          parsed.push(description ? { label, description } : { label });
        }
      }
      if (parsed.length > 0) options = parsed;
    }
    const multiSelect = q.multiSelect === true || q.is_multi_select === true || q.multi_select === true;
    result.push({
      id,
      question,
      ...(header ? { header } : {}),
      ...(options ? { options } : {}),
      multiSelect,
    });
  }
  return result;
}

/**
 * Format structured DSH user-question answers into a clear reply prompt for
 * ACP agents (like Antigravity) whose `ask_question` tool yields the turn.
 */
export function formatQuestionAnswersForPrompt(
  questions: readonly NormalizedQuestion[],
  answers: readonly QuestionAnswerItem[],
): string {
  const byId = new Map(answers.map(a => [a.id, a]));
  const answerText = (q: NormalizedQuestion): string => {
    const a = byId.get(q.id);
    if (!a) return '(skipped)';
    const parts = [...a.selected.filter(s => s.trim() !== '')];
    if (typeof a.custom === 'string' && a.custom.trim() !== '') parts.push(a.custom.trim());
    return parts.length > 0 ? parts.join(', ') : '(skipped)';
  };
  if (questions.length === 1) return answerText(questions[0]!);
  return questions.map((q, idx) => `${idx + 1}. ${q.question}\nAnswer: ${answerText(q)}`).join('\n\n');
}

const SUBAGENT_TOOL_PREFIX_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;

export function parsePrefixedSubagentToolId(
  toolCallId: string,
): { subagentId: string; innerToolCallId: string } | null {
  const match = SUBAGENT_TOOL_PREFIX_RE.exec(toolCallId);
  if (!match) return null;
  return { subagentId: match[1]!.toLowerCase(), innerToolCallId: match[2]! };
}

export function isSubagentInvokeTool(tool: RemoteTool): boolean {
  const id = cleanToolIdentifier(tool);
  return id === 'invoke_subagent' || id === 'subagent';
}

export function extractSubagentInvokeInfo(tool: RemoteTool): SubagentInvokeInfo | undefined {
  if (!isSubagentInvokeTool(tool) || typeof tool.toolCallId !== 'string' || tool.toolCallId === '') return undefined;
  const input = tool.rawInput;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { toolCallId: tool.toolCallId, label: 'ACP Subagent' };
  }
  const rec = input as Record<string, unknown>;
  const role = typeof rec.Role === 'string' && rec.Role.trim() ? rec.Role.trim()
    : typeof rec.description === 'string' && rec.description.trim() ? rec.description.trim() : undefined;
  const typeName = typeof rec.TypeName === 'string' && rec.TypeName.trim() ? rec.TypeName.trim()
    : typeof rec.subagent_type === 'string' && rec.subagent_type.trim() ? rec.subagent_type.trim() : undefined;
  const prompt = typeof rec.Prompt === 'string' && rec.Prompt.trim() ? rec.Prompt.trim()
    : typeof rec.prompt === 'string' && rec.prompt.trim() ? rec.prompt.trim() : undefined;
  const model = typeof rec.Model === 'string' && rec.Model.trim() ? rec.Model.trim() : undefined;
  const label = role ?? (typeName ? `${typeName} subagent` : 'ACP Subagent');
  return {
    toolCallId: tool.toolCallId,
    label,
    ...(role ? { role } : {}),
    ...(typeName ? { typeName } : {}),
    ...(prompt ? { prompt } : {}),
    ...(model ? { model } : {}),
  };
}
