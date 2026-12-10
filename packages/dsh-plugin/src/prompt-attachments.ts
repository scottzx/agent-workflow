/**
 * Stages DSH-uploaded images and files into a sandbox-readable temporary directory and projects them into
 * deterministic text handles for remote ACP Agents.
 *
 * Why staging to `/tmp` instead of passing `~/.dsh/attachments/v1/...` or raw base64 inline:
 * 1. DSH stores normalized images under `~/.dsh/attachments/v1/objects/<sha2>/<sha256>` with NO file extension,
 *    and stores verbatim files under `~/.dsh/attachments/v1/files/<sha2>/<sha256>/<name>`. Both live under
 *    `~/.dsh/`, which is blocked by `dsh-path-fence` and outside most ACP Agents' workspace/sandbox read roots.
 * 2. Not every ACP Agent advertises `promptCapabilities.image` (and ACP `session/prompt` has no generic binary
 *    file block); sending inline image blocks to text-only backends fails with `UnsupportedPromptContentError`.
 * 3. Staging content-addressed read-only copies with real extensions under `/tmp/1agents-acp-attachments-<uid>/`
 *    gives every ACP Agent (Claude, Codex, Antigravity, Gemini, Magpie, etc.) a deterministic, sandbox-readable
 *    local path that survives follow-up turns and retries without breaking `requestId` idempotency.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, rm, stat, unlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  isFileAttachmentRef,
  isTextBlock,
  type FileAttachmentRefLike,
  type ForwardablePromptBlock,
  type ImageAttachmentRefLike,
  type PromptMessage,
} from './prompt-input.js';

/** Minimal structural face of DSH's `AttachmentStore` (`ctx.get('attachments')`). */
export interface DshAttachmentStoreLike {
  imageHostPath?(ref: ImageAttachmentRefLike): string | undefined;
  readImage?(ref: ImageAttachmentRefLike, signal?: AbortSignal): Promise<{ ref: ImageAttachmentRefLike; data: Uint8Array }>;
  fileHostPath?(ref: FileAttachmentRefLike): string | undefined;
  readFileStream?(ref: FileAttachmentRefLike, signal?: AbortSignal): AsyncIterable<Uint8Array>;
}

/** Minimal structural face of DSH's filesystem path mapper (`ctx.get('fs')`). */
export interface DshFsPathMapperLike {
  processPathFromHostPath?(hostPath: string): string | undefined;
}

export interface MaterializePromptOptions {
  /** DSH attachment store (`ctx.get('attachments')`), optional for inline-only callers. */
  readonly attachments?: DshAttachmentStoreLike;
  /** DSH filesystem path mapper (`ctx.get('fs')`), used to detect paths `dsh-llm` projected into text. */
  readonly fs?: DshFsPathMapperLike;
  /** Durable unprojected `user/message` entries from `agent.session`, keyed by message id. */
  readonly durableMessages?: ReadonlyMap<string, PromptMessage>;
  /** Override base staging directory (primarily for tests). */
  readonly stagingDir?: string;
  readonly signal?: AbortSignal;
}

const SHA256_REF_PATTERN = /^sha256:([a-f0-9]{16,64})$/i;
const STALE_ENTRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const lastCleanupByRoot = new Map<string, number>();

const IMAGE_MEDIA_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/jpg': ['.jpg', '.jpeg'],
  'image/webp': ['.webp'],
  'image/gif': ['.gif'],
  'image/bmp': ['.bmp'],
  'image/svg+xml': ['.svg'],
};

function currentUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

function defaultStagingRoot(): string {
  const envOverride = process.env.DSH_ACP_ATTACHMENT_TMPDIR?.trim();
  if (envOverride) return resolve(envOverride);
  const uid = currentUid();
  const dirName = uid !== undefined ? `1agents-acp-attachments-${uid}` : '1agents-acp-attachments';
  if (process.platform === 'win32') return join(tmpdir(), dirName);
  return join('/tmp', dirName);
}

async function verifyOwnedDirectory(dir: string): Promise<boolean> {
  try {
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    const uid = currentUid();
    if (uid !== undefined && info.uid !== uid) return false;
    return true;
  } catch {
    return false;
  }
}

async function ensureStagingRoot(explicitRoot?: string): Promise<string> {
  const target = explicitRoot ? resolve(explicitRoot) : defaultStagingRoot();
  const prepare = async (dir: string): Promise<string> => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!await verifyOwnedDirectory(dir)) {
      throw new Error(`Refusing to use unsafe attachment staging directory: ${dir}`);
    }
    if (process.platform !== 'win32') {
      await chmod(dir, 0o700).catch(() => {});
    }
    return dir;
  };
  try {
    return await prepare(target);
  } catch (error) {
    if (explicitRoot) throw error;
    const uid = currentUid();
    const fallback = join(realpathSync(tmpdir()), uid !== undefined ? `1agents-acp-attachments-${uid}` : '1agents-acp-attachments');
    if (fallback === target) throw error;
    return await prepare(fallback);
  }
}

async function pruneStaleEntries(root: string): Promise<void> {
  const now = Date.now();
  const last = lastCleanupByRoot.get(root) ?? 0;
  if (now - last < CLEANUP_INTERVAL_MS) return;
  lastCleanupByRoot.set(root, now);
  try {
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = join(root, entry.name);
      try {
        const info = await lstat(fullPath);
        if (info.isSymbolicLink()) continue;
        if (now - info.mtimeMs > STALE_ENTRY_MAX_AGE_MS) {
          await rm(fullPath, { recursive: true, force: true });
        }
      } catch { /* Best-effort cleanup only. */ }
    }
  } catch { /* Best-effort cleanup only. */ }
}

function utf8Prefix(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let out = '';
  let bytes = 0;
  for (const ch of value) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (bytes + len > maxBytes) break;
    out += ch;
    bytes += len;
  }
  return out;
}

function sanitizeLeafName(rawName: string | undefined, fallback: string): string {
  if (!rawName) return fallback;
  const leaf = rawName.slice(Math.max(rawName.lastIndexOf('/'), rawName.lastIndexOf('\\')) + 1);
  const cleaned = leaf
    .replace(/[\u0000-\u001f\u007f:*?"<>|]/g, '_')
    .trim()
    .replace(/[. ]+$/u, '');
  const bounded = utf8Prefix(cleaned, 180).replace(/[. ]+$/u, '');
  if (!bounded || bounded === '.' || bounded === '..') return fallback;
  return bounded;
}

export function extensionForImageMediaType(mediaType: string): string {
  const normalized = mediaType.trim().toLowerCase();
  const known = IMAGE_MEDIA_EXTENSIONS[normalized];
  if (known) return known[0];
  return '.img';
}

function imageLeafName(rawName: string | undefined, mediaType: string): string {
  const normalized = mediaType.trim().toLowerCase();
  const ext = extensionForImageMediaType(normalized);
  const accepted = IMAGE_MEDIA_EXTENSIONS[normalized] ?? [ext];
  if (!rawName) return `image${ext}`;
  const clean = sanitizeLeafName(rawName, `image${ext}`);
  const lower = clean.toLowerCase();
  if (accepted.some(suffix => lower.endsWith(suffix))) return clean;
  return `${utf8Prefix(clean, Math.max(1, 180 - ext.length))}${ext}`;
}

function sniffImageMediaType(bytes: Uint8Array): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  return 'image/png';
}

function digestPrefixFromId(attachmentId: string): string {
  const match = SHA256_REF_PATTERN.exec(attachmentId.trim());
  if (match?.[1]) return match[1].slice(0, 16).toLowerCase();
  return createHash('sha256').update(attachmentId).digest('hex').slice(0, 16);
}

function shortDigest(attachmentId: string): string {
  const match = SHA256_REF_PATTERN.exec(attachmentId.trim());
  if (match?.[1]) return `sha256:${match[1].slice(0, 8).toLowerCase()}`;
  return attachmentId;
}

async function canReuseStagedFile(targetPath: string, expectedBytes?: number): Promise<boolean> {
  try {
    const info = await lstat(targetPath);
    if (!info.isFile() || info.isSymbolicLink()) return false;
    const uid = currentUid();
    if (uid !== undefined && info.uid !== uid) return false;
    if (expectedBytes !== undefined && info.size !== expectedBytes) return false;
    const now = new Date();
    await utimes(targetPath, now, now).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function publishAtomic(
  stagingRoot: string,
  digest16: string,
  leafName: string,
  expectedBytes: number | undefined,
  writeChunks: (write: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
): Promise<string> {
  const dir = join(stagingRoot, digest16);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!await verifyOwnedDirectory(dir)) {
    throw new Error(`Refusing to write into unsafe attachment directory: ${dir}`);
  }
  const targetPath = join(dir, leafName);
  if (await canReuseStagedFile(targetPath, expectedBytes)) {
    const now = new Date();
    await utimes(dir, now, now).catch(() => {});
    return targetPath;
  }
  const tempPath = join(dir, `.tmp-${randomUUID()}`);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
    | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
  const handle = await open(tempPath, flags, 0o600);
  try {
    await writeChunks(async chunk => {
      if (chunk.byteLength > 0) await handle.writeFile(chunk);
    });
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  }
  try {
    await rename(tempPath, targetPath);
    const now = new Date();
    await utimes(dir, now, now).catch(() => {});
    return targetPath;
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    if (await canReuseStagedFile(targetPath, expectedBytes)) return targetPath;
    throw error;
  }
}

async function readableFilePath(candidate: string | undefined): Promise<string | undefined> {
  if (!candidate) return undefined;
  try {
    const info = await stat(candidate);
    return info.isFile() ? candidate : undefined;
  } catch {
    return undefined;
  }
}

async function copyFileIntoWriter(
  sourcePath: string,
  write: (chunk: Uint8Array) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const stream = createReadStream(sourcePath, { highWaterMark: 1 << 16 });
  const abort = () => { stream.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Aborted')); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      await write(chunk as Uint8Array);
    }
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

async function stageDurableImage(
  ref: ImageAttachmentRefLike,
  stagingRoot: string,
  attachments: DshAttachmentStoreLike | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const digest16 = digestPrefixFromId(ref.attachmentId);
  const leafName = imageLeafName(ref.name, ref.mediaType);
  let hostPath: string | undefined;
  try {
    hostPath = await readableFilePath(attachments?.imageHostPath?.(ref));
  } catch {
    hostPath = undefined;
  }
  if (hostPath) {
    return await publishAtomic(stagingRoot, digest16, leafName, ref.bytes, async write => {
      await copyFileIntoWriter(hostPath!, write, signal);
    });
  }
  if (typeof attachments?.readImage === 'function') {
    const stored = await attachments.readImage(ref, signal);
    return await publishAtomic(stagingRoot, digest16, leafName, stored.data.byteLength, async write => {
      await write(stored.data);
    });
  }
  throw new Error(`Unable to stage uploaded image ${ref.name ?? ref.attachmentId}: DSH attachment store is unavailable`);
}

async function stageInlineImage(
  block: { readonly data: string; readonly mediaType?: string; readonly mimeType?: string; readonly name?: string },
  stagingRoot: string,
): Promise<{ readonly stagedPath: string; readonly ref: ImageAttachmentRefLike }> {
  const bytes = Buffer.from(block.data, 'base64');
  if (bytes.byteLength === 0) throw new Error('Uploaded inline image is empty');
  const mediaType = (block.mediaType ?? block.mimeType)?.trim() || sniffImageMediaType(bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const ref: ImageAttachmentRefLike = {
    attachmentId: `sha256:${sha256}`,
    mediaType,
    bytes: bytes.byteLength,
    ...(block.name ? { name: block.name } : {}),
  };
  const stagedPath = await publishAtomic(
    stagingRoot,
    sha256.slice(0, 16),
    imageLeafName(block.name, mediaType),
    bytes.byteLength,
    async write => { await write(bytes); },
  );
  return { stagedPath, ref };
}

async function stageDurableFile(
  ref: FileAttachmentRefLike,
  stagingRoot: string,
  attachments: DshAttachmentStoreLike | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const digest16 = digestPrefixFromId(ref.attachmentId);
  const leafName = sanitizeLeafName(ref.name, 'file');
  let hostPath: string | undefined;
  try {
    hostPath = await readableFilePath(attachments?.fileHostPath?.(ref));
  } catch {
    hostPath = undefined;
  }
  if (hostPath) {
    return await publishAtomic(stagingRoot, digest16, leafName, ref.bytes, async write => {
      await copyFileIntoWriter(hostPath!, write, signal);
    });
  }
  if (typeof attachments?.readFileStream === 'function') {
    return await publishAtomic(stagingRoot, digest16, leafName, ref.bytes, async write => {
      for await (const chunk of attachments.readFileStream!(ref, signal)) {
        signal?.throwIfAborted();
        await write(chunk);
      }
    });
  }
  throw new Error(`Unable to stage uploaded file ${ref.name}: DSH attachment store is unavailable`);
}

export function formatStagedImageHandle(ref: ImageAttachmentRefLike, stagedPath: string): string {
  const label = ref.name ? `${JSON.stringify(ref.name)} (${shortDigest(ref.attachmentId)})` : shortDigest(ref.attachmentId);
  const meta: string[] = [];
  if (typeof ref.width === 'number' && typeof ref.height === 'number' && ref.width > 0 && ref.height > 0) {
    meta.push(`${ref.width}x${ref.height}px`);
  }
  meta.push(ref.mediaType);
  if (typeof ref.bytes === 'number' && ref.bytes > 0) {
    meta.push(`${ref.bytes} bytes`);
  }
  return `[Uploaded image ${label} (${meta.join(', ')}): temporary read-only copy saved at ${JSON.stringify(stagedPath)}. Inspect this path with your image or file reading tool when its contents are needed; copy it to a writable location before modifying it.]`;
}

export function formatStagedFileHandle(ref: FileAttachmentRefLike, stagedPath: string): string {
  const meta: string[] = [];
  if (typeof ref.bytes === 'number' && ref.bytes >= 0) meta.push(`${ref.bytes} bytes`);
  meta.push(shortDigest(ref.attachmentId));
  return `[Uploaded file ${JSON.stringify(ref.name)} (${meta.join(', ')}): temporary read-only copy saved at ${JSON.stringify(stagedPath)}. Read this path with your file tools when its contents are needed; copy it to a writable location before modifying it.]`;
}

function offloadedFallbackText(ref: ImageAttachmentRefLike): string {
  const label = ref.name ? `${JSON.stringify(ref.name)} (${shortDigest(ref.attachmentId)})` : shortDigest(ref.attachmentId);
  return `[Uploaded image ${label} was offloaded and its local copy is unavailable; ask the user to attach it again if needed.]`;
}

/**
 * Collect the latest durable `user/message` events matching `input` from DSH's `agent.session`.
 * DSH's `dsh-llm` projects `FileBlock` into text before invoking `adapter.stream()`, so reading
 * the durable session log recovers the original `FileAttachmentRef`s and allows staging them into `/tmp`.
 */
export function collectDurableUserMessages(
  session: { snapshotEvents?: () => readonly { type?: unknown; data?: unknown }[] } | undefined,
  input: readonly PromptMessage[],
): Map<string, PromptMessage> {
  const wanted = new Set(input.flatMap(message => message.id ? [message.id] : []));
  const found = new Map<string, PromptMessage>();
  if (wanted.size === 0 || typeof session?.snapshotEvents !== 'function') return found;
  const events = session.snapshotEvents();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.type !== 'user/message' || !event.data || typeof event.data !== 'object') continue;
    const message = event.data as PromptMessage;
    if (typeof message.id === 'string' && wanted.has(message.id) && !found.has(message.id)) {
      found.set(message.id, message);
      if (found.size === wanted.size) break;
    }
  }
  return found;
}

function durableFilesOf(message: PromptMessage | undefined): FileAttachmentRefLike[] {
  if (!message?.content) return [];
  const files: FileAttachmentRefLike[] = [];
  for (const block of message.content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'file') {
      const attachment = (block as { attachment?: unknown }).attachment;
      if (isFileAttachmentRef(attachment)) files.push(attachment);
    }
  }
  return files;
}

function rewriteProjectedFilePath(
  text: string,
  ref: FileAttachmentRefLike,
  stagedPath: string,
  originalPaths: readonly string[],
): { text: string; replaced: boolean } {
  let next = text;
  let replaced = false;
  for (const original of originalPaths) {
    if (!original || original === stagedPath) continue;
    const quotedOriginal = JSON.stringify(original);
    if (next.includes(quotedOriginal)) {
      next = next.split(quotedOriginal).join(JSON.stringify(stagedPath));
      replaced = true;
    } else if (next.includes(original)) {
      next = next.split(original).join(stagedPath);
      replaced = true;
    }
  }
  if (replaced) return { text: next, replaced: true };
  // If `dsh-llm` could not resolve a readable path (e.g. `ctx.fs` returned undefined), replace its
  // unreadable-file notice with our staged `/tmp` handle.
  const digest = shortDigest(ref.attachmentId);
  const escapedName = JSON.stringify(ref.name);
  if (next.includes(escapedName) && next.includes(digest) && next.includes('cannot access a readable path')) {
    return { text: formatStagedFileHandle(ref, stagedPath), replaced: true };
  }
  return { text: next, replaced: false };
}

/**
 * Materializes a validated `selectPromptInput` selection into the text prompt sent over ACP `session/prompt`.
 *
 * - Pure text messages with no durable file attachments return the unchanged joined text with zero disk I/O.
 * - `ImageBlock`s (durable DSH refs or inline base64) are staged to `/tmp/1agents-acp-attachments-<uid>/...`
 *   with a matching image file extension and converted into model-facing handle text.
 * - `FileBlock`s (whether still raw in `message.content` or already projected by `dsh-llm` to `~/.dsh/...`)
 *   are staged verbatim into `/tmp/1agents-acp-attachments-<uid>/...` and their paths are rewritten/emitted.
 */
export async function materializePromptText<M extends PromptMessage>(
  selection: { readonly input: readonly M[]; readonly blocks: readonly ForwardablePromptBlock[]; readonly text: string },
  options: MaterializePromptOptions = {},
): Promise<string> {
  const hasRawMedia = selection.blocks.some(block => block.type !== 'text');
  const durableFileEntries = new Map<M, FileAttachmentRefLike[]>();
  let hasDurableProjectedFiles = false;
  if (options.durableMessages && options.durableMessages.size > 0) {
    for (const message of selection.input) {
      if (!message.id) continue;
      const files = durableFilesOf(options.durableMessages.get(message.id));
      if (files.length > 0) {
        durableFileEntries.set(message, files);
        hasDurableProjectedFiles = true;
      }
    }
  }
  if (!hasRawMedia && !hasDurableProjectedFiles) {
    return selection.text;
  }

  const stagingRoot = await ensureStagingRoot(options.stagingDir);
  void pruneStaleEntries(stagingRoot);

  const outputParts: string[] = [];
  for (const message of selection.input) {
    const rawBlocks = (message.content ?? []) as readonly ForwardablePromptBlock[];
    const hasMessageRawFiles = rawBlocks.some(block => block.type === 'file');
    const projectedFiles = !hasMessageRawFiles ? (durableFileEntries.get(message) ?? []) : [];
    const stagedProjectedFiles: Array<{
      readonly ref: FileAttachmentRefLike;
      readonly stagedPath: string;
      readonly originalPaths: readonly string[];
      matched: boolean;
    }> = [];

    for (const fileRef of projectedFiles) {
      const stagedPath = await stageDurableFile(fileRef, stagingRoot, options.attachments, options.signal);
      const originalPaths: string[] = [];
      let hostPath: string | undefined;
      try { hostPath = options.attachments?.fileHostPath?.(fileRef); } catch { hostPath = undefined; }
      const mappedPath = hostPath ? options.fs?.processPathFromHostPath?.(hostPath) : undefined;
      if (mappedPath) originalPaths.push(mappedPath);
      if (hostPath && !originalPaths.includes(hostPath)) originalPaths.push(hostPath);
      stagedProjectedFiles.push({ ref: fileRef, stagedPath, originalPaths, matched: false });
    }

    for (const block of rawBlocks) {
      if (isTextBlock(block)) {
        let text = block.text;
        for (const item of stagedProjectedFiles) {
          const rewritten = rewriteProjectedFilePath(text, item.ref, item.stagedPath, item.originalPaths);
          text = rewritten.text;
          if (rewritten.replaced) item.matched = true;
        }
        if (text.length > 0) outputParts.push(text);
        continue;
      }
      if (block.type === 'image') {
        if ('attachment' in block) {
          try {
            const stagedPath = await stageDurableImage(block.attachment, stagingRoot, options.attachments, options.signal);
            outputParts.push(formatStagedImageHandle(block.attachment, stagedPath));
          } catch (error) {
            if (block.offloaded === true) {
              outputParts.push(offloadedFallbackText(block.attachment));
            } else {
              throw error;
            }
          }
        } else {
          const { stagedPath, ref } = await stageInlineImage(block, stagingRoot);
          outputParts.push(formatStagedImageHandle(ref, stagedPath));
        }
        continue;
      }
      if (block.type === 'file') {
        const stagedPath = await stageDurableFile(block.attachment, stagingRoot, options.attachments, options.signal);
        outputParts.push(formatStagedFileHandle(block.attachment, stagedPath));
      }
    }

    // If a durable file was staged but `dsh-llm`'s projected text did not match any known pattern,
    // still append the staged `/tmp` handle so the ACP Agent always receives the readable path.
    for (const item of stagedProjectedFiles) {
      if (!item.matched) {
        outputParts.push(formatStagedFileHandle(item.ref, item.stagedPath));
      }
    }
  }

  return outputParts.join('\n\n');
}
