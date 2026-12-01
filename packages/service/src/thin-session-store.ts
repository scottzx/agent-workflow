/**
 * Thin-index session store wrapper for acp-service (`acpx-state/sessions/*.json`).
 *
 * Dual-truth + thin-index architecture:
 * - Native Agent storage owns full model context (used via `session/resume`).
 * - Host UI (DSH `session.v4.jsonl.zstd`) owns unified display/search/audit history.
 * - `acpx-state` is a thin routing index + turn-journal reconciliation anchor.
 *
 * For native-resumable sessions, `bridge.js` only reads `User.id`/`Text` and
 * `Agent.Text` from `record.messages` (for `runtimeTurnContent` reconciliation);
 * persisting full `ToolUse` (including unbounded `input`), `Thinking`, and
 * `tool_results` duplicates multi-megabyte payloads on every save.
 */

export type ThinSessionStoreMode = 'thin' | 'full';

export interface ThinSessionStoreOptions {
  mode?: ThinSessionStoreMode;
  maxResumableMessages?: number;
  maxFallbackMessages?: number;
  maxUserTextChars?: number;
  maxAgentTextChars?: number;
  maxThinkingChars?: number;
  maxToolInputChars?: number;
}

export interface SessionStoreLike<TRecord = Record<string, unknown>> {
  load(sessionId: string): Promise<TRecord | undefined>;
  save(record: TRecord): Promise<void>;
  rebind?(sourceSessionId: string, record: TRecord): Promise<void>;
}

export const DEFAULT_MAX_RESUMABLE_MESSAGES = 20;
export const DEFAULT_MAX_FALLBACK_MESSAGES = 40;
export const DEFAULT_MAX_USER_TEXT_CHARS = 4000;
export const DEFAULT_MAX_AGENT_TEXT_CHARS = 8000;
export const DEFAULT_MAX_THINKING_CHARS = 2000;
export const DEFAULT_MAX_TOOL_INPUT_CHARS = 2048;

function trimText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 3) return value.slice(0, Math.max(0, maxChars));
  let end = maxChars - 3;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}...`;
}

function compactValue(value: unknown, maxStringChars: number, depth = 0): unknown {
  if (typeof value === 'string') return trimText(value, maxStringChars);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 3) return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
  if (Array.isArray(value)) {
    return value.slice(0, 16).map(item => compactValue(item, Math.min(maxStringChars, 512), depth + 1));
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [key, item] of entries.slice(0, 24)) {
    if (item === undefined) continue;
    out[key] = compactValue(item, maxStringChars, depth + 1);
  }
  return out;
}

/** Whether the underlying Agent advertises native session/resume persistence. */
export function supportsNativeResume(record: unknown): boolean {
  if (!record || typeof record !== 'object') return false;
  const caps = (record as Record<string, unknown>).agentCapabilities
    ?? (record as Record<string, unknown>).agent_capabilities;
  if (!caps || typeof caps !== 'object') return false;
  const sessionCaps = (caps as Record<string, unknown>).sessionCapabilities
    ?? (caps as Record<string, unknown>).session_capabilities;
  if (!sessionCaps || typeof sessionCaps !== 'object') return false;
  return (sessionCaps as Record<string, unknown>).resume != null;
}

function resolveMode(explicit?: ThinSessionStoreMode): ThinSessionStoreMode {
  if (explicit === 'thin' || explicit === 'full') return explicit;
  return process.env.ACP_SESSION_STORE_MODE === 'full' ? 'full' : 'thin';
}

function compactUserMessage(user: Record<string, unknown>, maxUserTextChars: number): Record<string, unknown> {
  const content = Array.isArray(user.content)
    ? user.content.map(item => {
        if (item && typeof item === 'object' && 'Text' in item && typeof (item as { Text: unknown }).Text === 'string') {
          return { Text: trimText((item as { Text: string }).Text, maxUserTextChars) };
        }
        return item;
      })
    : [];
  return { ...user, content };
}

function compactAgentMessageResumable(agent: Record<string, unknown>, maxAgentTextChars: number): Record<string, unknown> {
  const content = Array.isArray(agent.content)
    ? agent.content.flatMap(item => {
        if (item && typeof item === 'object' && 'Text' in item && typeof (item as { Text: unknown }).Text === 'string') {
          return [{ Text: trimText((item as { Text: string }).Text, maxAgentTextChars) }];
        }
        return [];
      })
    : [];
  return { ...agent, content, tool_results: {} };
}

function compactAgentMessageFallback(
  agent: Record<string, unknown>,
  limits: { maxAgentTextChars: number; maxThinkingChars: number; maxToolInputChars: number },
): Record<string, unknown> {
  const content = Array.isArray(agent.content)
    ? agent.content.map(item => {
        if (!item || typeof item !== 'object') return item;
        if ('Text' in item && typeof (item as { Text: unknown }).Text === 'string') {
          return { Text: trimText((item as { Text: string }).Text, limits.maxAgentTextChars) };
        }
        if ('Thinking' in item && item.Thinking && typeof item.Thinking === 'object') {
          const thinking = item.Thinking as Record<string, unknown>;
          return {
            Thinking: {
              ...thinking,
              ...(typeof thinking.text === 'string' ? { text: trimText(thinking.text, limits.maxThinkingChars) } : {}),
            },
          };
        }
        if ('ToolUse' in item && item.ToolUse && typeof item.ToolUse === 'object') {
          const toolUse = item.ToolUse as Record<string, unknown>;
          return {
            ToolUse: {
              ...toolUse,
              ...(typeof toolUse.raw_input === 'string'
                ? { raw_input: trimText(toolUse.raw_input, limits.maxToolInputChars) }
                : {}),
              ...(toolUse.input !== undefined
                ? { input: compactValue(toolUse.input, Math.min(limits.maxToolInputChars, 1024)) }
                : {}),
            },
          };
        }
        return item;
      })
    : [];
  return { ...agent, content, tool_results: {} };
}

/**
 * Return a non-mutating thin-index copy of a runtime SessionRecord for disk persistence.
 */
export function compactSessionRecordForThinIndex<TRecord extends Record<string, unknown>>(
  record: TRecord,
  options: ThinSessionStoreOptions = {},
): TRecord {
  const mode = resolveMode(options.mode);
  if (mode === 'full') return record;
  if (!record || typeof record !== 'object' || !Array.isArray(record.messages)) return record;

  const resumable = supportsNativeResume(record);
  const maxMessages = resumable
    ? (options.maxResumableMessages ?? DEFAULT_MAX_RESUMABLE_MESSAGES)
    : (options.maxFallbackMessages ?? DEFAULT_MAX_FALLBACK_MESSAGES);
  const maxUserTextChars = options.maxUserTextChars ?? DEFAULT_MAX_USER_TEXT_CHARS;
  const maxAgentTextChars = options.maxAgentTextChars ?? DEFAULT_MAX_AGENT_TEXT_CHARS;
  const maxThinkingChars = options.maxThinkingChars ?? DEFAULT_MAX_THINKING_CHARS;
  const maxToolInputChars = options.maxToolInputChars ?? DEFAULT_MAX_TOOL_INPUT_CHARS;

  const tail = maxMessages > 0 && record.messages.length > maxMessages
    ? record.messages.slice(-maxMessages)
    : record.messages;

  const compactedMessages = tail.map(entry => {
    if (!entry || typeof entry !== 'object') return entry;
    const msg = entry as Record<string, unknown>;
    if (msg.User && typeof msg.User === 'object') {
      return { User: compactUserMessage(msg.User as Record<string, unknown>, maxUserTextChars) };
    }
    if (msg.Agent && typeof msg.Agent === 'object') {
      const agent = msg.Agent as Record<string, unknown>;
      return {
        Agent: resumable
          ? compactAgentMessageResumable(agent, maxAgentTextChars)
          : compactAgentMessageFallback(agent, { maxAgentTextChars, maxThinkingChars, maxToolInputChars }),
      };
    }
    return entry;
  });

  return {
    ...record,
    messages: compactedMessages,
  };
}

/**
 * Wrap an AcpSessionStore so every persisted record is compacted into a thin
 * routing index without mutating the runtime's in-memory session state.
 */
export function createThinSessionStore<TRecord extends Record<string, unknown>>(
  inner: SessionStoreLike<TRecord>,
  options: ThinSessionStoreOptions = {},
): SessionStoreLike<TRecord> {
  const store: SessionStoreLike<TRecord> = {
    load: sessionId => inner.load(sessionId),
    save: record => inner.save(compactSessionRecordForThinIndex(record, options)),
  };
  if (typeof inner.rebind === 'function') {
    const rebind = inner.rebind.bind(inner);
    store.rebind = (sourceSessionId, record) => rebind(sourceSessionId, compactSessionRecordForThinIndex(record, options));
  }
  return store;
}
