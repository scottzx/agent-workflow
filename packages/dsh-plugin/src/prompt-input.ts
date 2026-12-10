/**
 * Chooses what a single DSH step forwards to the stateful remote ACP Agent.
 *
 * `GenerateOptions.messages` can end with a user-role message that DSH itself injected, such as the
 * `user-approval` notice emitted when the user changes the approval policy mid-turn. Such a step has nothing to
 * say to the remote Agent, so it must end normally instead of failing. This module carries no `@deepseek-ai/*`
 * runtime import so its selection rules can be tested without a linked DSH install; it accepts structural
 * parameters so both the real `RequestMessage[]` and the local host shims type-check without casts.
 */

/** Structural subset of DSH's `ImageAttachmentRef` (`@deepseek-ai/dsh-attachment`). */
export interface ImageAttachmentRefLike {
  readonly attachmentId: string;
  readonly mediaType: string;
  readonly width?: number;
  readonly height?: number;
  readonly bytes?: number;
  readonly name?: string;
}

/** Structural subset of DSH's `FileAttachmentRef` (`@deepseek-ai/dsh-attachment`). */
export interface FileAttachmentRefLike {
  readonly attachmentId: string;
  readonly name: string;
  readonly bytes?: number;
}

/** Normalized prompt content blocks this plugin can forward to a remote ACP Agent. */
export type ForwardablePromptBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly attachment: ImageAttachmentRefLike; readonly offloaded?: boolean }
  | { readonly type: 'image'; readonly data: string; readonly mediaType?: string; readonly mimeType?: string; readonly name?: string }
  | { readonly type: 'file'; readonly attachment: FileAttachmentRefLike };

/** The parts of a DSH request message this selection reads; `content` and `source` stay opaque here. */
export interface PromptMessage {
  readonly id?: string;
  readonly role: string;
  readonly source?: unknown;
  readonly content?: readonly unknown[];
}

/**
 * `noop`: the step carries only DSH-owned injected messages, so there is nothing to forward.
 * `prompt`: the forwarded messages, their ordered validated content blocks, and the joined text portion.
 */
export type PromptSelection<M extends PromptMessage> =
  | { readonly kind: 'noop' }
  | {
    readonly kind: 'prompt';
    readonly input: readonly M[];
    readonly blocks: readonly ForwardablePromptBlock[];
    readonly text: string;
  };

/** Message sources this plugin forwards to the remote Agent. Every other source is DSH-owned context. */
export function isForwardableSource(kind: unknown): boolean {
  return kind === 'user' || kind === '1agents-acp';
}

/** The opaque `source` DSH attaches to a durable or client-forwarded user message. */
export function sourceOf(message: { readonly source?: unknown }): { kind?: unknown; rpcId?: unknown } | undefined {
  return message.source as { kind?: unknown; rpcId?: unknown } | undefined;
}

export function isTextBlock(block: unknown): block is { readonly type: 'text'; readonly text: string } {
  return Boolean(block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
    && typeof (block as { text?: unknown }).text === 'string');
}

export function isImageAttachmentRef(value: unknown): value is ImageAttachmentRefLike {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  return typeof ref.attachmentId === 'string' && ref.attachmentId.length > 0
    && typeof ref.mediaType === 'string' && ref.mediaType.length > 0;
}

export function isFileAttachmentRef(value: unknown): value is FileAttachmentRefLike {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  return typeof ref.attachmentId === 'string' && ref.attachmentId.length > 0
    && typeof ref.name === 'string' && ref.name.length > 0;
}

function isImageBlock(block: unknown): block is Extract<ForwardablePromptBlock, { type: 'image' }> {
  if (!block || typeof block !== 'object' || (block as { type?: unknown }).type !== 'image') return false;
  const record = block as Record<string, unknown>;
  if (isImageAttachmentRef(record.attachment)) return true;
  return typeof record.data === 'string' && record.data.length > 0;
}

function isFileBlock(block: unknown): block is Extract<ForwardablePromptBlock, { type: 'file' }> {
  if (!block || typeof block !== 'object' || (block as { type?: unknown }).type !== 'file') return false;
  return isFileAttachmentRef((block as Record<string, unknown>).attachment);
}

function isForwardableBlock(block: unknown): block is ForwardablePromptBlock {
  return isTextBlock(block) || isImageBlock(block) || isFileBlock(block);
}

/** A user-role message whose source marks it as DSH-hosted context rather than something the user typed. */
function isHostInjectedUser(message: PromptMessage): boolean {
  const kind = sourceOf(message)?.kind;
  return message.role === 'user' && typeof kind === 'string' && !isForwardableSource(kind);
}

/**
 * Selects this step's new user input from the messages that follow the last assistant reply.
 *
 * A remote ACP Agent owns its own conversation, so only messages after the last `assistant` message are new,
 * and only user messages this plugin forwards (and has not already imported) are sent. A step whose only new
 * user message is DSH-owned context (for example `user-approval`) resolves to `noop` so the caller can finish
 * the step without a remote connection, keeping the DSH turn alive for the next queued message.
 */
export function selectPromptInput<M extends PromptMessage>(messages: readonly M[], importedIds: ReadonlySet<string>): PromptSelection<M> {
  let start = messages.length - 1;
  while (start >= 0 && messages[start].role !== 'assistant') start--;
  const tail = messages.slice(start + 1);
  const input = tail.filter(message => {
    if (message.role !== 'user' || !isForwardableSource(sourceOf(message)?.kind)) return false;
    const id = message.id;
    return id === undefined || !importedIds.has(id);
  });
  if (!input.length) {
    // DSH-owned context is not a prompt: finish this step instead of reporting a request the user never made.
    if (tail.some(isHostInjectedUser)) return { kind: 'noop' };
    throw new Error('No forwardable text prompt was supplied to the ACP plugin');
  }
  const rawBlocks: readonly unknown[] = input.flatMap(message => message.content ?? []);
  if (!rawBlocks.length || !rawBlocks.every(isForwardableBlock)) {
    throw new Error('This ACP plugin accepts text, image, and file prompts only');
  }
  const blocks: readonly ForwardablePromptBlock[] = rawBlocks;
  const text = blocks.filter(isTextBlock).map(block => block.text).join('\n\n');
  return { kind: 'prompt', input, blocks, text };
}
