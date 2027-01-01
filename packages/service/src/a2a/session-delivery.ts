/** Durable admission to host-owned conversation queues; acceptance is not business completion. */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { z } from 'zod';
import { deliverSessionMessage, isBareUuid, messageCorrelationSchema, normalizeCorrelation, normalizeSessionIdForHost, SESSION_DELIVERY_MODES, SessionDeliveryError, sessionNoticeSchema, type MessageCorrelation, type SessionDeliveryMode, type SessionHost, type SessionNoticeMeta } from './session-hosts.js';
import { extractTodoSnapshotBlocks, pickLatestTodoSnapshot } from './notices.js';
import type { GatewaySqliteDatabase } from './sqlite-db.js';

const id = z.string().trim().min(1).max(512);
/** Names owned by Object.prototype: never a configured host alias, even if an own property was written. */
const FORBIDDEN_HOST_ALIASES = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf']);
/** Pinned to the L0 vocabulary; the tuple is exported by session-hosts so it cannot drift. */
const deliveryModeSchema = z.enum(SESSION_DELIVERY_MODES);
/** One host admission can carry several queued messages; stay well below the 256 KiB host body limit. */
export const MAX_BATCH_BYTES = 200 * 1024;
const MERGE_SUMMARY_MAX_CHARS = 240;
/** Identity of a message body, kept after the body itself is dropped from an admitted delivery. */
const textDigest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
/** Everything a merged segment shows about one queued message. */
export interface MergeBatchEntry {
  messageId: string;
  fromSessionId?: string;
  fromHost?: string;
  expectsReply?: boolean;
  replyToMessageId?: string;
  threadId?: string;
  notice?: SessionNoticeMeta;
  createdAt: string;
  text: string;
}
/** Minimal recipient-facing metadata: only the public id and a plain reply instruction. */
export function formatSessionMessageMetadata(message: Pick<MergeBatchEntry, 'messageId' | 'expectsReply'>): string {
  const lines = [`msg_id: ${message.messageId}`];
  if (message.expectsReply !== undefined) lines.push(message.expectsReply ? '请回复。' : '无需回复。');
  return lines.join('\n');
}
/** Bounded single-line body preview for inbox rows; full admitted bodies stay dropped. */
export function messagePreview(text: string): string {
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 240).join('');
}
/**
 * Frame a queue batch as numbered Chinese segments. The real UTF-8 size of this output is the only
 * merge budget check: attribution fields (`来自: <sessionId>`, message IDs) can be hundreds of
 * bytes each, so an estimate would let an over-limit body through.
 */
export function formatMergedBatchText(batch: readonly MergeBatchEntry[]): string {
  const snapshots: { revision: number; block: string }[] = [];
  const segments = batch.map((entry, index) => {
    const extracted = extractTodoSnapshotBlocks(entry.text);
    snapshots.push(...extracted.snapshots);
    const cleanText = extracted.body;
    const source = entry.fromSessionId
      ? `来自: ${entry.fromSessionId}`
      : entry.notice ? `系统通知: ${entry.messageId}` : `系统消息: ${entry.messageId}`;
    // Skip outer msg_id/reply hint when the message body already carries the exact same inline header.
    const hasInlineMsgId = cleanText.split('\n', 4).some(line => line === `msg_id: ${entry.messageId}`);
    // Reply entries still need their own msg_id even when no reply expectation is set.
    const metadata = !hasInlineMsgId && (entry.fromSessionId || entry.expectsReply !== undefined || entry.replyToMessageId)
      ? formatSessionMessageMetadata(entry)
      : '';
    return [`[第 ${index + 1}/${batch.length} 条]`, source, ...(metadata ? [metadata] : []), '', cleanText].join('\n');
  });
  const latestSnapshot = pickLatestTodoSnapshot(snapshots);
  return [
    `[队列合并 · 共 ${batch.length} 条消息]`,
    ...segments,
    ...(latestSnapshot ? [latestSnapshot] : []),
  ].join('\n\n');
}
/** Message ID namespaces owned by durable task notifications; callers must never queue into them. */
export const RESERVED_MESSAGE_ID_PREFIXES = ['a2a-notice:', 'execution-notice:', 'process-request:', 'sub-notice:', 'async-todo:'] as const;
export function isReservedMessageId(messageId: string): boolean {
  return RESERVED_MESSAGE_ID_PREFIXES.some(prefix => messageId.startsWith(prefix));
}
export const sessionOriginSchema = z.object({ originSessionId: id }).strict();
export const sessionBindSchema = sessionOriginSchema.extend({ host: id, sessionId: id }).strict();
export const sessionCapabilityRoleKindSchema = z.enum(['alice', 'bob', 'pm', 'specialist']);
export type SessionCapabilityRoleKind = z.infer<typeof sessionCapabilityRoleKindSchema>;
export function isRoleKindConsistentWithPm(pm: boolean, roleKind: SessionCapabilityRoleKind | undefined): boolean {
  if (roleKind === undefined) return true;
  if (roleKind === 'alice' || roleKind === 'pm') return pm === true;
  return pm === false;
}
function canonicalCapabilities(caps: SessionCapabilities): SessionCapabilities {
  return {
    pm: caps.pm,
    resident: caps.resident,
    homeCwd: caps.homeCwd,
    ...(caps.roleKind !== undefined ? { roleKind: caps.roleKind } : {}),
    ...(caps.roleId !== undefined ? { roleId: caps.roleId } : {}),
  };
}
export const sessionCapabilitySchema = z.object({
  pm: z.boolean(),
  resident: z.boolean(),
  homeCwd: z.string().trim().min(1).max(4096),
  roleKind: sessionCapabilityRoleKindSchema.optional(),
  roleId: z.string().trim().min(1).max(128).optional(),
}).strict().superRefine((value, ctx) => {
  if (!isRoleKindConsistentWithPm(value.pm, value.roleKind)) {
    ctx.addIssue({
      code: 'custom',
      path: ['roleKind'],
      message: `roleKind "${value.roleKind}" conflicts with pm=${value.pm} (alice/pm require pm=true; bob/specialist require pm=false)`,
    });
  }
});
export const sessionCapabilityDeclareSchema = sessionOriginSchema.extend({
  host: id,
  sessionId: id,
  capabilities: sessionCapabilitySchema,
}).strict();
export const sessionCapabilityGetSchema = sessionOriginSchema.strict();
export const sessionMessageSchema = sessionOriginSchema.extend({ messageId: id }).strict();
/** Internal enqueue contract used by cross-session send/reply; never exposed by `session_send`. */
export const sessionEnqueueSchema = sessionMessageSchema.extend({
  /** Sender identity shown to the receiving session; older gateways omit it. */
  fromSessionId: id.optional(),
  /** Sender host alias, persisted so a reply needs no caller-supplied destination. */
  fromHost: id.optional(),
  text: z.string().min(1).max(256 * 1024).refine(value => Boolean(value.trim())),
  mode: deliveryModeSchema.optional(),
  notice: sessionNoticeSchema.optional(),
  /** Advisory reply expectation; absent is equivalent to false for old records. */
  expectsReply: z.boolean().optional(),
  /** Parent message for a reply; roots omit it. */
  replyToMessageId: id.optional(),
  /** Root conversation id. Roots normally use their own messageId. */
  threadId: id.optional(),
  /** Optional inbox preview; defaults to a bounded preview of the delivered body. */
  preview: z.string().max(240).optional(),
  /** Optional L0 `MessageCorrelation` tags; older saved deliveries simply do not have them. */
  correlation: messageCorrelationSchema.optional(),
}).strict();
/** Public `session_send` contract. Reply/thread fields are deliberately rejected here. */
export const sessionSendSchema = sessionMessageSchema.extend({
  fromSessionId: id.optional(),
  text: z.string().min(1).max(256 * 1024).refine(value => Boolean(value.trim())),
  mode: deliveryModeSchema.optional(),
  notice: sessionNoticeSchema.optional(),
  correlation: messageCorrelationSchema.optional(),
}).strict();
export const sessionResolveSchema = sessionMessageSchema.extend({ accepted: z.boolean(), note: id, hostReceiptId: id.optional() }).strict();
/**
 * Private ops RPC `session_host_migrate`: after the configured host entry's address changed (new
 * port/URL, proxy switch) re-stamp every stored binding/delivery fingerprint for one host alias in
 * a single atomic transaction. `confirm: true` is an explicit acknowledgement of the re-point.
 */
export const sessionHostMigrateSchema = z.object({
  host: z.string().trim().min(1).max(512),
  confirm: z.literal(true),
  note: z.string().trim().min(1).max(512),
  releaseMismatchUnknown: z.boolean().optional().default(true),
}).strict();

export interface SessionCapabilities {
  pm: boolean;
  resident: boolean;
  homeCwd: string;
  roleKind?: SessionCapabilityRoleKind;
  roleId?: string;
}
export interface SessionBinding {
  originSessionId: string;
  host: string;
  sessionId: string;
  createdAt: string;
}
export interface StoredBinding extends SessionBinding {
  hostFingerprint: string;
  /** Private PM/role stamp declared by SuperAgent; never part of the public session_bind contract. */
  capabilities?: SessionCapabilities;
}
export type SessionDeliveryStatus = 'pending' | 'dispatching' | 'retrying' | 'accepted' | 'unknown' | 'rejected';
export interface SessionDeliveryCounts {
  total: number;
  pending: number;
  dispatching: number;
  retrying: number;
  accepted: number;
  unknown: number;
  rejected: number;
}
export interface SessionBindingStatus {
  originSessionId: string;
  bound: boolean;
  binding?: SessionBinding;
  deliveries: SessionDeliveryCounts & { unprocessed: number };
  blocked: boolean;
}
export interface SessionDeliverySummary {
  bindings: number;
  deliveries: SessionDeliveryCounts;
  blockedOrigins: number;
  /** Subscriber queues only. A blocked target is not an owner origin. */
  subscriberDeliveries: SessionDeliveryCounts;
  blockedTargets: number;
}
export interface SessionDeliveryReceipt extends SessionBinding {
  messageId: string;
  fromSessionId?: string;
  fromHost?: string;
  mode?: SessionDeliveryMode;
  notice?: SessionNoticeMeta;
  correlation?: MessageCorrelation;
  expectsReply?: boolean;
  replyToMessageId?: string;
  threadId?: string;
  preview?: string;
  status: SessionDeliveryStatus;
  attempts: number;
  updatedAt: string;
  nextAttemptAt?: string;
  hostReceiptId?: string;
  error?: string;
  errorCode?: string;
  httpStatus?: number;
  processedAt?: string;
  resolutionNote?: string;
}
export interface Delivery extends SessionDeliveryReceipt { text: string; textSha256?: string; hostFingerprint: string }
const deliveryStatusSchema = z.enum(['pending', 'dispatching', 'retrying', 'accepted', 'unknown', 'rejected']);
const bindingSchema = sessionBindSchema.extend({ createdAt: id, hostFingerprint: id }).strict();
const storedBindingSchema = bindingSchema.extend({ capabilities: sessionCapabilitySchema.optional() }).strict();
/** The stored body may be emptied once a delivery is admitted; its 64-byte digest then carries identity. */
const storedTextSchema = z.string().max(256 * 1024);
const textIdentity = z.object({ textSha256: z.string().regex(/^[a-f0-9]{64}$/).optional() });
const requireBodyOrDigest = (value: { text: string; textSha256?: string }, ctx: z.RefinementCtx): void => {
  if (!(value.text && value.text.trim()) && !value.textSha256) ctx.addIssue({ code: 'custom', path: ['text'], message: 'A stored delivery needs its text or a textSha256 digest' });
};
const deliverySchema = bindingSchema.extend({
  messageId: id, fromSessionId: id.optional(), fromHost: id.optional(), text: storedTextSchema, mode: deliveryModeSchema.optional(), notice: sessionNoticeSchema.optional(),
  correlation: messageCorrelationSchema.optional(), expectsReply: z.boolean().optional(), replyToMessageId: id.optional(), threadId: id.optional(),
  preview: z.string().max(240).optional(),
  status: deliveryStatusSchema,
  attempts: z.number().int().nonnegative(), updatedAt: id,
  nextAttemptAt: id.optional(), hostReceiptId: id.optional(), error: id.optional(),
  errorCode: id.optional(), httpStatus: z.number().int().optional(),
  processedAt: id.optional(), resolutionNote: id.optional(),
  ...textIdentity.shape,
}).strict().superRefine(requireBodyOrDigest);
/** Subscriber deliveries are not owner bindings. Old files omit this array. */
const targetDeliverySchema = z.object({
  targetKey: z.string().trim().min(1).max(1200),
  host: id,
  sessionId: id,
  hostFingerprint: id,
  messageId: id,
  fromSessionId: id.optional(),
  fromHost: id.optional(),
  text: storedTextSchema,
  mode: deliveryModeSchema.optional(),
  notice: sessionNoticeSchema.optional(),
  correlation: messageCorrelationSchema.optional(),
  expectsReply: z.boolean().optional(),
  replyToMessageId: id.optional(),
  threadId: id.optional(),
  preview: z.string().max(240).optional(),
  status: deliveryStatusSchema,
  attempts: z.number().int().nonnegative(),
  createdAt: id,
  updatedAt: id,
  nextAttemptAt: id.optional(),
  hostReceiptId: id.optional(),
  error: id.optional(),
  errorCode: id.optional(),
  httpStatus: z.number().int().optional(),
  processedAt: id.optional(),
  resolutionNote: id.optional(),
  ...textIdentity.shape,
}).strict().superRefine(requireBodyOrDigest);
/** One durable audit record of a controlled `session_host_migrate` (no fingerprint, URL or credential). */
export const sessionHostMigrationSchema = z.object({
  migrationId: id,
  host: id,
  updatedBindings: z.number().int().nonnegative(),
  updatedDeliveries: z.number().int().nonnegative(),
  updatedTargetDeliveries: z.number().int().nonnegative(),
  releasedDeliveries: z.number().int().nonnegative(),
  releasedTargetDeliveries: z.number().int().nonnegative(),
  note: id,
  migratedAt: id,
}).strict();
export type SessionHostMigration = z.output<typeof sessionHostMigrationSchema>;
/**
 * The authoritative on-disk contract for `session-delivery.json`. It is exported so every other
 * consumer (the SQLite migration, the SQLite store import) validates against exactly this shape
 * instead of maintaining a private mirror that can silently drift (PR #74 CR R2 C4 / S-4).
 */
export const sessionDeliveryStateSchema = z.object({
  version: z.literal(1),
  bindings: z.array(storedBindingSchema),
  deliveries: z.array(deliverySchema),
  targetDeliveries: z.array(targetDeliverySchema).optional(),
  hostMigrations: z.array(sessionHostMigrationSchema).optional(),
}).strict();
export type TargetDelivery = z.output<typeof targetDeliverySchema>;
export interface SessionDeliveryState { version: 1; bindings: StoredBinding[]; deliveries: Delivery[]; targetDeliveries: TargetDelivery[]; hostMigrations?: SessionHostMigration[] }
export interface TargetDeliveryReceipt {
  targetKey: string;
  host: string;
  sessionId: string;
  messageId: string;
  fromSessionId?: string;
  fromHost?: string;
  mode?: SessionDeliveryMode;
  notice?: SessionNoticeMeta;
  correlation?: MessageCorrelation;
  expectsReply?: boolean;
  replyToMessageId?: string;
  threadId?: string;
  preview?: string;
  status: SessionDeliveryStatus;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  nextAttemptAt?: string;
  hostReceiptId?: string;
  error?: string;
  errorCode?: string;
  httpStatus?: number;
  processedAt?: string;
  resolutionNote?: string;
}
export interface TargetEnqueueInput {
  targetKey: string;
  host: string;
  sessionId: string;
  messageId: string;
  fromSessionId?: string;
  fromHost?: string;
  text: string;
  mode?: SessionDeliveryMode;
  notice?: SessionNoticeMeta;
  correlation?: MessageCorrelation;
  expectsReply?: boolean;
  replyToMessageId?: string;
  threadId?: string;
  preview?: string;
}

export type SessionMessageReplyState = 'awaiting_reply' | 'replied' | 'no_reply_expected' | 'replied_unexpectedly';
export interface SessionMessageThreadSummary {
  messageId: string;
  lastMessageId: string;
  threadId: string;
  direction: 'sent' | 'received';
  fromSessionId: string;
  fromHost?: string;
  toSessionId: string;
  toHost: string;
  createdAt: string;
  updatedAt: string;
  expectsReply: boolean;
  pending: boolean;
  deliveryStatus: SessionDeliveryStatus;
  replyState: SessionMessageReplyState;
  replyCount: number;
  firstReplyAt?: string;
  lastReplyAt?: string;
  closedAt?: string;
  summary?: string;
  preview?: string;
}
export interface SessionMessageInboxResult {
  items: SessionMessageThreadSummary[];
  total: number;
  hasMore: boolean;
}
export interface SessionMessageInboxInput {
  sessionId: string;
  host?: string;
  direction?: 'all' | 'sent' | 'received';
  pendingOnly?: boolean;
  limit?: number;
  offset?: number;
}
export interface ResolvedSessionMessageReply {
  parentMessageId: string;
  threadId: string;
  toHost: string;
  toSessionId: string;
  parentCorrelation?: MessageCorrelation;
}

/**
 * Validate a raw persisted payload against the single authoritative session-delivery contract.
 *
 * Beyond the `.strict()` shape it enforces the semantic invariants the JSON loader has always
 * enforced: unique `originSessionId` bindings, unique `(originSessionId, messageId)` deliveries,
 * unique `(targetKey, messageId)` subscriber deliveries, and that every delivery's host/session/
 * hostFingerprint still matches its owning binding (`Session delivery binding mismatch`). Returning
 * the normalized state (`targetDeliveries` defaults to `[]`) keeps callers from re-deriving it.
 */
export function parseSessionDeliveryState(raw: unknown): SessionDeliveryState {
  const result = sessionDeliveryStateSchema.safeParse(raw);
  if (!result.success) throw new Error(`does not match the SessionDelivery state schema: ${result.error.message}`);
  const state: SessionDeliveryState = { version: 1, bindings: result.data.bindings, deliveries: result.data.deliveries,
    targetDeliveries: result.data.targetDeliveries ?? [], hostMigrations: result.data.hostMigrations ?? [] };
  const origins = new Set<string>();
  for (const binding of state.bindings) {
    if (origins.has(binding.originSessionId)) throw new Error(`duplicate binding for originSessionId ${JSON.stringify(binding.originSessionId)}`);
    origins.add(binding.originSessionId);
  }
  const byOrigin = new Map(state.bindings.map(binding => [binding.originSessionId, binding] as const));
  const messages = new Set<string>();
  for (const delivery of state.deliveries) {
    const key = JSON.stringify([delivery.originSessionId, delivery.messageId]);
    if (messages.has(key)) throw new Error(`duplicate delivery for (originSessionId, messageId) ${key}`);
    messages.add(key);
    const binding = byOrigin.get(delivery.originSessionId);
    if (!binding || binding.host !== delivery.host || binding.sessionId !== delivery.sessionId || binding.hostFingerprint !== delivery.hostFingerprint) throw new Error('Session delivery binding mismatch');
  }
  const targets = new Set<string>();
  for (const delivery of state.targetDeliveries) {
    const key = JSON.stringify([delivery.targetKey, delivery.messageId]);
    if (targets.has(key)) throw new Error(`duplicate targetDelivery for (targetKey, messageId) ${key}`);
    targets.add(key);
  }
  return state;
}

/**
 * Apply the loader-time fixups the JSON backend has always performed: drop a meaningless
 * `correlation: {}` (so the receipt, the stored bytes and the idempotency check agree) and turn a
 * crashed `dispatching` admission into `unknown` so it blocks its FIFO until an operator resolves it.
 * Returns the records that changed so a persistence backend can write exactly those rows back.
 */
export function normalizeLoadedSessionDeliveryState(state: SessionDeliveryState): { deliveries: Delivery[]; targets: TargetDelivery[] } {
  const deliveries: Delivery[] = [];
  const targets: TargetDelivery[] = [];
  for (const delivery of state.deliveries) {
    let changed = false;
    if (delivery.correlation && !normalizeCorrelation(delivery.correlation)) { delete delivery.correlation; changed = true; }
    if (delivery.status === 'dispatching') {
      delivery.status = 'unknown';
      delivery.error = 'Gateway restarted during host admission; verify the host before resolving';
      delivery.updatedAt = new Date().toISOString();
      changed = true;
    }
    if (changed) deliveries.push(delivery);
  }
  for (const delivery of state.targetDeliveries) {
    let changed = false;
    if (delivery.correlation && !normalizeCorrelation(delivery.correlation)) { delete delivery.correlation; changed = true; }
    if (delivery.status === 'dispatching') {
      delivery.status = 'unknown';
      delivery.error = 'Gateway restarted during host admission; verify the host before resolving';
      delivery.updatedAt = new Date().toISOString();
      changed = true;
    }
    if (changed) targets.push(delivery);
  }
  return { deliveries, targets };
}

/** Credentials may rotate; a host alias must never silently redirect saved messages. */
function fingerprint(host: SessionHost): string {
  // A stable logical hostId pins the fingerprint to the host identity only: changing the entry URL,
  // port or proxy must NOT invalidate every saved binding. Without hostId the legacy locator hash
  // stays byte-identical (credentials/timeout/hostId are never part of it).
  if (host.hostId !== undefined) {
    return createHash('sha256').update(JSON.stringify({ kind: host.kind, hostId: host.hostId })).digest('hex');
  }
  const { headers, timeoutMs, hostId: _hostId, ...locator } = host as SessionHost & { headers?: unknown; timeoutMs?: number; hostId?: string };
  return createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.entries(locator).sort(([a], [b]) => a.localeCompare(b))))).digest('hex');
}
/** Fixed prefix of the blocked-delivery message written when the saved host fingerprint no longer matches. */
const HOST_FINGERPRINT_MISMATCH_ERROR = 'Saved host configuration is missing or its destination changed';
const HOST_FINGERPRINT_MISMATCH_HINT = `${HOST_FINGERPRINT_MISMATCH_ERROR}; run session_host_migrate to migrate this host and release blocked deliveries`;
const HOST_FINGERPRINT_CHANGED_ERROR = 'Origin session host fingerprint changed: the configured host entry no longer matches this binding; run session_host_migrate to migrate this host';
function publicBinding(binding: StoredBinding): SessionBinding {
  const { hostFingerprint: _hostFingerprint, capabilities: _capabilities, ...view } = binding;
  return view;
}
function receipt(delivery: Delivery): SessionDeliveryReceipt {
  const { text, textSha256, hostFingerprint, ...view } = delivery;
  return { ...view };
}
function targetReceipt(delivery: TargetDelivery): TargetDeliveryReceipt {
  const { text, textSha256, hostFingerprint, ...view } = delivery;
  return { ...view };
}
const noticeSummary = (notice: SessionNoticeMeta | undefined): string | undefined =>
  notice?.form === 'notice' ? notice.summary : undefined;

function emptyCounts(): SessionDeliveryCounts {
  return { total: 0, pending: 0, dispatching: 0, retrying: 0, accepted: 0, unknown: 0, rejected: 0 };
}
function tally(deliveries: readonly { status: SessionDeliveryStatus; processedAt?: string }[]): SessionDeliveryCounts & { unprocessed: number } {
  const counts: SessionDeliveryCounts & { unprocessed: number } = { ...emptyCounts(), unprocessed: 0 };
  for (const delivery of deliveries) {
    counts.total += 1;
    counts[delivery.status] += 1;
    if (!delivery.processedAt) counts.unprocessed += 1;
  }
  return counts;
}
function countsOf(deliveries: readonly { status: SessionDeliveryStatus; processedAt?: string }[]): SessionDeliveryCounts {
  const counts = tally(deliveries);
  return {
    total: counts.total, pending: counts.pending, dispatching: counts.dispatching, retrying: counts.retrying,
    accepted: counts.accepted, unknown: counts.unknown, rejected: counts.rejected,
  };
}
function summaryOf(bindings: readonly StoredBinding[], deliveries: readonly Delivery[], targets: readonly TargetDelivery[]): SessionDeliverySummary {
  const blockedOrigins = new Set(deliveries.flatMap(delivery => delivery.status === 'unknown' || delivery.status === 'rejected' ? [delivery.originSessionId] : []));
  const blockedTargets = new Set(targets.flatMap(delivery => delivery.status === 'unknown' || delivery.status === 'rejected' ? [delivery.targetKey] : []));
  return { bindings: bindings.length, deliveries: countsOf(deliveries), blockedOrigins: blockedOrigins.size, subscriberDeliveries: countsOf(targets), blockedTargets: blockedTargets.size };
}

/**
 * The synchronous persistence contract every backend must satisfy. `SessionDelivery` owns the
 * delivery state machine (FIFO batching, retries, admission) and talks to storage only through this
 * interface, so the JSON file backend and the SQLite backend are interchangeable.
 */
export interface SessionDeliveryStore {
  readonly healthy: boolean;
  loadBindings(): StoredBinding[];
  findBinding(originSessionId: string): StoredBinding | undefined;
  upsertBinding(binding: StoredBinding): void;
  findDelivery(originSessionId: string, messageId: string): Delivery | undefined;
  insertDelivery(delivery: Delivery): void;
  updateDeliveries(deliveries: readonly Delivery[]): void;
  listActiveDeliveries(): Delivery[];
  listDeliveriesByOrigin(originSessionId: string): Delivery[];
  findTargetDelivery(targetKey: string, messageId: string): TargetDelivery | undefined;
  insertTargetDelivery(delivery: TargetDelivery): void;
  updateTargetDeliveries(deliveries: readonly TargetDelivery[]): void;
  listActiveTargetDeliveries(): TargetDelivery[];
  listTargetDeliveriesByTarget(targetKey: string): TargetDelivery[];
  /** Append one durable `session_host_migrate` audit record inside the caller's transaction. */
  insertHostMigration(migration: SessionHostMigration): void;
  /** Durable host-migration audit trail, oldest first. */
  listHostMigrations(): SessionHostMigration[];
  /** Remove one owner delivery row (used only to clean up a just-admitted-then-rejected record). */
  deleteDelivery(originSessionId: string, messageId: string): boolean;
  /** Remove one subscriber/direct-target delivery row. */
  deleteTargetDelivery(targetKey: string, messageId: string): boolean;
  /** O(1) backend-computed counters for `/health`; never a scan of the retained history. */
  summaryCounts(): SessionDeliverySummary;
  transaction<T>(fn: () => T): T;
  close(): void;
}

/**
 * The default backend: a single `session-delivery.json` rewritten atomically after each mutation, the
 * exact behavior the gateway shipped before the SQLite pilot. It keeps the parsed state in memory and
 * hands callers live references, so the state machine's in-place edits are what get persisted.
 */
export class JsonSessionDeliveryStore implements SessionDeliveryStore {
  private readonly file: string;
  private state: SessionDeliveryState;
  private storageFailed = false;
  private closed = false;
  private txDepth = 0;
  private readonly bindingByOrigin = new Map<string, StoredBinding>();
  private readonly deliveryByKey = new Map<string, Delivery>();
  private readonly targetDeliveryByKey = new Map<string, TargetDelivery>();

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = path.join(directory, 'session-delivery.json');
    try {
      const state = parseSessionDeliveryState(JSON.parse(readFileSync(this.file, 'utf8')));
      normalizeLoadedSessionDeliveryState(state);
      this.state = state;
      this.save();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = { version: 1, bindings: [], deliveries: [], targetDeliveries: [], hostMigrations: [] };
    }
    this.rebuildIndexes();
  }

  private static compositeKey(scope: string, messageId: string): string { return `${scope}\0${messageId}`; }

  private rebuildIndexes(): void {
    this.bindingByOrigin.clear();
    for (const binding of this.state.bindings) this.bindingByOrigin.set(binding.originSessionId, binding);
    this.deliveryByKey.clear();
    for (const delivery of this.state.deliveries) {
      this.deliveryByKey.set(JsonSessionDeliveryStore.compositeKey(delivery.originSessionId, delivery.messageId), delivery);
    }
    this.targetDeliveryByKey.clear();
    for (const delivery of this.state.targetDeliveries) {
      this.targetDeliveryByKey.set(JsonSessionDeliveryStore.compositeKey(delivery.targetKey, delivery.messageId), delivery);
    }
  }

  get healthy(): boolean { return !this.storageFailed; }
  private save(): void {
    if (this.storageFailed) throw new Error('Session delivery storage is unavailable; repair storage and restart the gateway');
    // Inside a store transaction every write is deferred to the single atomic commit in transaction().
    if (this.txDepth > 0) return;
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    // Old gateways reject an unknown key. Omit optional queues until they are used.
    const { targetDeliveries, hostMigrations, ...ownerState } = this.state;
    const payload = {
      ...ownerState,
      ...(targetDeliveries.length ? { targetDeliveries } : {}),
      ...(hostMigrations && hostMigrations.length ? { hostMigrations } : {}),
    };
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(payload)); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temporary, this.file);
      const dir = openSync(path.dirname(this.file), 'r');
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } catch {
      this.storageFailed = true;
      throw new Error('Session delivery storage is unavailable; repair storage and restart the gateway');
    }
  }
  loadBindings(): StoredBinding[] { return this.state.bindings; }
  findBinding(originSessionId: string): StoredBinding | undefined { return this.bindingByOrigin.get(originSessionId); }
  upsertBinding(binding: StoredBinding): void {
    const previous = this.bindingByOrigin.get(binding.originSessionId);
    if (previous) {
      const index = this.state.bindings.indexOf(previous);
      if (index >= 0) this.state.bindings[index] = binding;
      this.bindingByOrigin.set(binding.originSessionId, binding);
      try { this.save(); } catch (error) {
        if (index >= 0) this.state.bindings[index] = previous;
        this.bindingByOrigin.set(binding.originSessionId, previous);
        throw error;
      }
    } else {
      this.state.bindings.push(binding);
      this.bindingByOrigin.set(binding.originSessionId, binding);
      try { this.save(); } catch (error) {
        this.state.bindings.pop();
        this.bindingByOrigin.delete(binding.originSessionId);
        throw error;
      }
    }
  }
  findDelivery(originSessionId: string, messageId: string): Delivery | undefined {
    return this.deliveryByKey.get(JsonSessionDeliveryStore.compositeKey(originSessionId, messageId));
  }
  insertDelivery(delivery: Delivery): void {
    const key = JsonSessionDeliveryStore.compositeKey(delivery.originSessionId, delivery.messageId);
    const previous = this.deliveryByKey.get(key);
    this.state.deliveries.push(delivery);
    this.deliveryByKey.set(key, delivery);
    try { this.save(); } catch (error) {
      this.state.deliveries.pop();
      if (previous !== undefined) this.deliveryByKey.set(key, previous); else this.deliveryByKey.delete(key);
      throw error;
    }
  }
  updateDeliveries(): void { this.save(); }
  listActiveDeliveries(): Delivery[] { return this.state.deliveries; }
  listDeliveriesByOrigin(originSessionId: string): Delivery[] { return this.state.deliveries.filter(value => value.originSessionId === originSessionId); }
  findTargetDelivery(targetKey: string, messageId: string): TargetDelivery | undefined {
    return this.targetDeliveryByKey.get(JsonSessionDeliveryStore.compositeKey(targetKey, messageId));
  }
  insertTargetDelivery(delivery: TargetDelivery): void {
    const key = JsonSessionDeliveryStore.compositeKey(delivery.targetKey, delivery.messageId);
    const previous = this.targetDeliveryByKey.get(key);
    this.state.targetDeliveries.push(delivery);
    this.targetDeliveryByKey.set(key, delivery);
    try { this.save(); } catch (error) {
      this.state.targetDeliveries.pop();
      if (previous !== undefined) this.targetDeliveryByKey.set(key, previous); else this.targetDeliveryByKey.delete(key);
      throw error;
    }
  }
  updateTargetDeliveries(): void { this.save(); }
  listActiveTargetDeliveries(): TargetDelivery[] { return this.state.targetDeliveries; }
  listTargetDeliveriesByTarget(targetKey: string): TargetDelivery[] { return this.state.targetDeliveries.filter(value => value.targetKey === targetKey); }
  insertHostMigration(migration: SessionHostMigration): void {
    (this.state.hostMigrations ??= []).push(migration);
    try { this.save(); } catch (error) { this.state.hostMigrations!.pop(); throw error; }
  }
  listHostMigrations(): SessionHostMigration[] { return this.state.hostMigrations ?? []; }
  deleteDelivery(originSessionId: string, messageId: string): boolean {
    const key = JsonSessionDeliveryStore.compositeKey(originSessionId, messageId);
    const target = this.deliveryByKey.get(key);
    if (!target) return false;
    const index = this.state.deliveries.indexOf(target);
    if (index < 0) return false;
    const removed = this.state.deliveries.splice(index, 1)[0]!;
    this.deliveryByKey.delete(key);
    try { this.save(); } catch (error) {
      this.state.deliveries.splice(index, 0, removed);
      this.deliveryByKey.set(key, removed);
      throw error;
    }
    return true;
  }
  deleteTargetDelivery(targetKey: string, messageId: string): boolean {
    const key = JsonSessionDeliveryStore.compositeKey(targetKey, messageId);
    const target = this.targetDeliveryByKey.get(key);
    if (!target) return false;
    const index = this.state.targetDeliveries.indexOf(target);
    if (index < 0) return false;
    const removed = this.state.targetDeliveries.splice(index, 1)[0]!;
    this.targetDeliveryByKey.delete(key);
    try { this.save(); } catch (error) {
      this.state.targetDeliveries.splice(index, 0, removed);
      this.targetDeliveryByKey.set(key, removed);
      throw error;
    }
    return true;
  }
  summaryCounts(): SessionDeliverySummary { return summaryOf(this.state.bindings, this.state.deliveries, this.state.targetDeliveries); }
  /**
   * One atomic in-memory + on-disk transaction for the JSON backend: writes are deferred to a single
   * save() at the end, and any failure (including the save) restores the complete pre-transaction
   * state so a half-applied mutation can never survive in memory or on disk.
   */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    const snapshot = structuredClone(this.state);
    this.txDepth = 1;
    try {
      const result = fn();
      this.txDepth = 0;
      this.save();
      return result;
    } catch (error) {
      this.txDepth = 0;
      this.state = snapshot;
      this.rebuildIndexes();
      throw error;
    }
  }
  close(): void { this.closed = true; }
}

export interface SessionDeliveryOptions {
  storageBackend?: 'json' | 'sqlite';
  db?: GatewaySqliteDatabase;
  dbPath?: string;
}

/**
 * One entry of a batch the host just accepted. `updatedAt` is the exact moment the batch was durably
 * marked `accepted`, which is what telemetry records as `noticeDeliveredAt` — not a later poll.
 */
export interface AcceptedDeliveryEntry {
  originSessionId: string;
  messageId: string;
  updatedAt: string;
  fromSessionId?: string;
  correlation?: MessageCorrelation;
}
/** Best-effort observer of an admitted batch. It must never throw into the delivery pump. */
export type OnEntriesAccepted = (entries: readonly AcceptedDeliveryEntry[]) => void;

const requireFromHere = createRequire(import.meta.url);
type SqliteSessionDeliveryModule = typeof import('./session-delivery-sqlite.js');
let cachedSqliteModule: SqliteSessionDeliveryModule | undefined;
/**
 * Synchronously load the SQLite backend only when explicitly selected. The `json` default never
 * touches this path, so `node:sqlite` (and its `ExperimentalWarning`) is never loaded for ordinary
 * `a2a invoke`/`a2a gateway` commands or default-backend unit tests.
 */
function loadSqliteModule(): SqliteSessionDeliveryModule {
  if (!cachedSqliteModule) cachedSqliteModule = requireFromHere('./session-delivery-sqlite.js') as SqliteSessionDeliveryModule;
  return cachedSqliteModule;
}

/** Owned by the gateway's single-writer storage lease. */
export class SessionDelivery {
  private readonly store: SessionDeliveryStore;
  private readonly controller = new AbortController();
  private pumping?: Promise<void>;
  private repump = false;
  private closed = false;
  /** Optional post-admission observer (telemetry). Registered after construction; never required. */
  private onEntriesAccepted?: OnEntriesAccepted;

  constructor(directory: string, private readonly hosts: Record<string, SessionHost>, options: SessionDeliveryOptions = {}) {
    if ((options.storageBackend ?? 'json') === 'sqlite') {
      const { SqliteSessionDeliveryStore } = loadSqliteModule();
      this.store = new SqliteSessionDeliveryStore({ directory, db: options.db, dbPath: options.dbPath });
    } else {
      this.store = new JsonSessionDeliveryStore(directory);
    }
  }

  /** Register the post-admission observer. Optional and idempotent; a later call replaces the callback. */
  setOnEntriesAccepted(callback: OnEntriesAccepted | undefined): void { this.onEntriesAccepted = callback; }

  get healthy(): boolean { return this.store.healthy; }
  private requireWritable(): void {
    if (this.closed) throw new Error('Session delivery is closed');
    if (!this.store.healthy) throw new Error('Session delivery storage is unavailable; repair storage and restart the gateway');
  }
  hasBinding(originSessionId: string): boolean { return this.store.findBinding(originSessionId) !== undefined; }
  hasDelivery(originSessionId: string, messageId: string): boolean { return this.store.findDelivery(originSessionId, messageId) !== undefined; }
  hasTargetDelivery(targetKey: string, messageId: string): boolean { return this.store.findTargetDelivery(targetKey, messageId) !== undefined; }
  /** Configured host aliases, used to resolve an implicit cross-session message target. */
  hostNames(): string[] { return Object.keys(this.hosts); }
  /**
   * Own-property host lookup. Reserved prototype keys (`__proto__`, `constructor`, `prototype`,
   * `toString`, `valueOf`) never resolve, even when the configured object carries an own property
   * with that name: every call path stays fail-closed with `Unknown session host`.
   */
  private getHost(alias: string): SessionHost | undefined {
    if (FORBIDDEN_HOST_ALIASES.has(alias)) return undefined;
    return Object.hasOwn(this.hosts, alias) ? this.hosts[alias] : undefined;
  }
  /** Resolved kind for a configured host alias; undefined when the alias is unknown. */
  hostKind(hostAlias: string): SessionHost['kind'] | undefined { return this.getHost(hostAlias)?.kind; }
  /** Normalize a session id for one host alias: only a DSH host turns a bare UUID into `session-<uuid>`. */
  normalizeSessionId(hostAlias: string, sessionId: string): string {
    const host = this.getHost(hostAlias);
    return host ? normalizeSessionIdForHost(host, sessionId) : sessionId;
  }
  /** Hosts already bound to one host session, without duplicates. */
  hostsForSession(sessionId: string): string[] {
    const bindings = this.store.loadBindings();
    const hosts = new Set(bindings.filter(value => value.sessionId === sessionId).map(value => value.host));
    // A DSH binding stores the canonical lowercase `session-<uuid>` while a caller may only hold the
    // bare UUID. Direct matches always win; when both a bare (e.g. Codex) binding and a canonical DSH
    // binding exist, BOTH hosts are returned so multi-host ambiguity protection refuses to guess. The
    // lowercased comparison also catches legacy `session-<UPPER>` bindings written before lowercase.
    if (isBareUuid(sessionId)) {
      const canonical = `session-${sessionId.toLowerCase()}`;
      for (const binding of bindings) {
        if (this.getHost(binding.host)?.kind !== 'dsh') continue;
        if (binding.sessionId !== canonical && binding.sessionId.toLowerCase() !== canonical) continue;
        hosts.add(binding.host);
      }
    }
    return [...hosts];
  }
  /** The single owner origin of one (host, session) target. Ambiguous targets have no owner FIFO. */
  originForTarget(host: string, sessionId: string): string | undefined {
    // Compare after the same per-host normalization as bind(): a historical bare-UUID DSH binding
    // (written before `session-<uuid>` became canonical) must still resolve to its owner FIFO.
    const hostConfig = this.getHost(host);
    const target = hostConfig ? normalizeSessionIdForHost(hostConfig, sessionId) : sessionId;
    const origins = [...new Set(this.store.loadBindings()
      .filter(value => value.host === host
        && (hostConfig ? normalizeSessionIdForHost(hostConfig, value.sessionId) : value.sessionId) === target)
      .map(value => value.originSessionId))];
    return origins.length === 1 ? origins[0] : undefined;
  }
  bind(input: z.output<typeof sessionBindSchema>): SessionBinding {
    this.requireWritable();
    const host = this.getHost(input.host);
    if (!host) throw new Error('Unknown session host');
    const sessionId = normalizeSessionIdForHost(host, input.sessionId);
    if (host.kind === 'codex' && !z.uuid().safeParse(sessionId).success) throw new Error('Codex session ID must be a thread UUID');
    const previous = this.store.findBinding(input.originSessionId);
    if (previous) {
      if (previous.host !== input.host || previous.sessionId !== sessionId) throw new Error('Origin session is already bound to a different host or session');
      if (previous.hostFingerprint !== fingerprint(host)) throw new Error(HOST_FINGERPRINT_CHANGED_ERROR);
      return publicBinding(previous);
    }
    const binding: StoredBinding = { ...input, sessionId, hostFingerprint: fingerprint(host), createdAt: new Date().toISOString() };
    this.store.upsertBinding(binding);
    return publicBinding(binding);
  }

  /** Freeze the SuperAgent-issued PM/role stamp. Private RPC only; never added to /manifest. */
  declareCapabilities(input: z.output<typeof sessionCapabilityDeclareSchema>): { originSessionId: string; capabilities: SessionCapabilities } {
    this.requireWritable();
    const host = this.getHost(input.host);
    if (!host) throw new Error('Unknown session host');
    const sessionId = normalizeSessionIdForHost(host, input.sessionId);
    if (host.kind === 'codex' && !z.uuid().safeParse(sessionId).success) throw new Error('Codex session ID must be a thread UUID');
    if (!isRoleKindConsistentWithPm(input.capabilities.pm, input.capabilities.roleKind)) {
      throw new Error('Session capabilities roleKind conflicts with pm boolean');
    }
    const previous = this.store.findBinding(input.originSessionId);
    if (previous) {
      if (previous.host !== input.host || previous.sessionId !== sessionId) {
        throw new Error('Origin session is already bound to a different host or session');
      }
      if (previous.hostFingerprint !== fingerprint(host)) throw new Error(HOST_FINGERPRINT_CHANGED_ERROR);
    }
    const next = canonicalCapabilities(input.capabilities);
    const prev = previous?.capabilities;
    if (prev) {
      const frozenError = 'Session capabilities are frozen; a different declaration requires a new session binding';
      if (prev.pm !== next.pm || prev.resident !== next.resident || prev.homeCwd !== next.homeCwd) {
        throw new Error(frozenError);
      }
      // Allow one-time additive backfill of roleKind/roleId (undefined -> valid); once set, both are frozen.
      if (prev.roleKind !== undefined && next.roleKind !== prev.roleKind) {
        throw new Error('Session capabilities are frozen; roleKind cannot be changed once declared');
      }
      if (prev.roleId !== undefined && next.roleId !== prev.roleId) {
        throw new Error('Session capabilities are frozen; roleId cannot be changed once declared');
      }
    }
    const binding: StoredBinding = previous
      ? { ...previous, capabilities: next }
      : { originSessionId: input.originSessionId, host: input.host, sessionId,
        hostFingerprint: fingerprint(host), createdAt: new Date().toISOString(), capabilities: next };
    this.store.upsertBinding(binding);
    return { originSessionId: input.originSessionId, capabilities: { ...binding.capabilities! } };
  }

  /** Read-only snapshot of stored bindings without hostFingerprint, for logical-session backfill. */
  listBindings(): Array<Omit<StoredBinding, 'hostFingerprint'>> {
    this.requireWritable();
    return this.store.loadBindings().map(({ hostFingerprint: _hostFingerprint, ...rest }) => structuredClone(rest));
  }

  /**
   * Controlled host-entry migration: after a configured host alias legitimately moved (new port,
   * URL or proxy) re-stamp every stored fingerprint for that alias in ONE atomic transaction, so
   * blockages caused only by the fingerprint mismatch can be released again. A failure rolls back
   * memory and disk completely. Nothing about the host credential, URL or fingerprint is returned
   * or persisted in the audit record; only counts, the host alias, note and timestamps are kept.
   */
  migrateHost(input: z.output<typeof sessionHostMigrateSchema>): SessionHostMigration {
    this.requireWritable();
    const host = this.getHost(input.host);
    if (!host) throw new Error('Unknown session host');
    const nextFingerprint = fingerprint(host);
    const release = input.releaseMismatchUnknown !== false;
    const bindings = this.store.loadBindings().filter(binding => binding.host === input.host);
    const deliveries = this.store.listActiveDeliveries().filter(delivery => delivery.host === input.host);
    const targets = this.store.listActiveTargetDeliveries().filter(delivery => delivery.host === input.host);
    const snapshots = [...bindings, ...deliveries, ...targets].map(record => ({ record: record as unknown as Record<string, unknown>, snapshot: { ...record } as Record<string, unknown> }));
    try {
      return this.store.transaction(() => {
        const migratedAt = new Date().toISOString();
        const changedBindings = bindings.filter(binding => binding.hostFingerprint !== nextFingerprint);
        for (const binding of changedBindings) binding.hostFingerprint = nextFingerprint;
        for (const binding of changedBindings) this.store.upsertBinding(binding);

        const changedDeliveries: Delivery[] = [];
        let releasedDeliveries = 0;
        for (const delivery of deliveries) {
          let changed = false;
          if (delivery.hostFingerprint !== nextFingerprint) { delivery.hostFingerprint = nextFingerprint; changed = true; }
          if (release && delivery.status === 'unknown' && delivery.attempts === 0
            && delivery.error?.includes(HOST_FINGERPRINT_MISMATCH_ERROR) === true) {
            delivery.status = 'pending';
            delete delivery.error; delete delivery.errorCode; delete delivery.httpStatus; delete delivery.nextAttemptAt;
            delivery.resolutionNote = input.note;
            delivery.updatedAt = migratedAt;
            releasedDeliveries += 1;
            changed = true;
          }
          if (changed) changedDeliveries.push(delivery);
        }
        if (changedDeliveries.length) this.store.updateDeliveries(changedDeliveries);

        const changedTargets: TargetDelivery[] = [];
        let releasedTargetDeliveries = 0;
        for (const delivery of targets) {
          let changed = false;
          if (delivery.hostFingerprint !== nextFingerprint) { delivery.hostFingerprint = nextFingerprint; changed = true; }
          if (release && delivery.status === 'unknown' && delivery.attempts === 0
            && delivery.error?.includes(HOST_FINGERPRINT_MISMATCH_ERROR) === true) {
            delivery.status = 'pending';
            delete delivery.error; delete delivery.errorCode; delete delivery.httpStatus; delete delivery.nextAttemptAt;
            delivery.resolutionNote = input.note;
            delivery.updatedAt = migratedAt;
            releasedTargetDeliveries += 1;
            changed = true;
          }
          if (changed) changedTargets.push(delivery);
        }
        if (changedTargets.length) this.store.updateTargetDeliveries(changedTargets);

        const record: SessionHostMigration = {
          migrationId: randomUUID(),
          host: input.host,
          updatedBindings: changedBindings.length,
          updatedDeliveries: changedDeliveries.length,
          updatedTargetDeliveries: changedTargets.length,
          releasedDeliveries,
          releasedTargetDeliveries,
          note: input.note,
          migratedAt,
        };
        this.store.insertHostMigration(record);
        return record;
      });
    } catch (error) {
      for (const { record, snapshot } of snapshots) {
        for (const key of Object.keys(record)) if (!(key in snapshot)) delete record[key];
        Object.assign(record, snapshot);
      }
      throw error;
    }
  }

  capabilitiesOf(originSessionId: string): SessionCapabilities | undefined {
    const binding = this.store.findBinding(originSessionId);
    return binding?.capabilities ? { ...binding.capabilities } : undefined;
  }

  /** Private sentinel input: canonicalizable home directories declared resident by SuperAgent. */
  residentHomeCwds(): string[] {
    return this.store.loadBindings().flatMap(binding => binding.capabilities?.resident === true && binding.capabilities.homeCwd
      ? [binding.capabilities.homeCwd] : []);
  }
  enqueue(input: z.output<typeof sessionEnqueueSchema>): SessionDeliveryReceipt {
    this.requireWritable();
    const fromHost = input.fromHost ? this.getHost(input.fromHost) : undefined;
    if (input.fromHost && !fromHost) throw new Error('Unknown sender session host');
    const fromSessionId = input.fromSessionId !== undefined && fromHost ? normalizeSessionIdForHost(fromHost, input.fromSessionId) : input.fromSessionId;
    // An empty `correlation: {}` names no context; store it as absent so the file and the receipt agree.
    const correlation = normalizeCorrelation(input.correlation);
    const preview = input.preview;
    const previous = this.store.findDelivery(input.originSessionId, input.messageId);
    if (previous) {
      const sameNotice = JSON.stringify(previous.notice ?? null) === JSON.stringify(input.notice ?? null);
      // The context tags are part of the payload: reusing an id for another context is a different message.
      const sameCorrelation = JSON.stringify(previous.correlation ?? null) === JSON.stringify(correlation ?? null);
      // Once admitted, the body is dropped and only its digest remains; compare against that when present.
      const sameBody = previous.textSha256 ? previous.textSha256 === textDigest(input.text) : previous.text === input.text;
      if (!sameBody || (previous.mode ?? 'queue') !== (input.mode ?? 'queue') || !sameNotice || !sameCorrelation
        || previous.fromSessionId !== fromSessionId || previous.fromHost !== input.fromHost
        || (previous.expectsReply ?? false) !== (input.expectsReply ?? false)
        || previous.replyToMessageId !== input.replyToMessageId || previous.threadId !== input.threadId
        || (previous.preview !== undefined && preview !== undefined && previous.preview !== preview)) {
        throw new Error('Message ID was already used for different content');
      }
      return receipt(previous);
    }
    const stored = this.store.findBinding(input.originSessionId);
    if (!stored) throw new Error('Origin session is not bound');
    // Strip binding-only private fields (e.g. `capabilities`) so persisted Delivery rows pass strict reload validation.
    const { capabilities: _capabilities, ...binding } = stored;
    const now = new Date().toISOString();
    const delivery: Delivery = {
      ...binding,
      messageId: input.messageId,
      ...(fromSessionId ? { fromSessionId } : {}),
      ...(input.fromHost ? { fromHost: input.fromHost } : {}),
      text: input.text,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.notice ? { notice: input.notice } : {}),
      ...(correlation ? { correlation } : {}),
      ...(input.expectsReply !== undefined ? { expectsReply: input.expectsReply } : {}),
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(preview ? { preview } : {}),
      createdAt: now,
      updatedAt: now,
      attempts: 0,
      status: 'pending',
    };
    this.store.insertDelivery(delivery);
    return receipt(delivery);
  }
  /**
   * Resolve a subscriber target without creating a binding.
   * An origin target must already be bound. An explicit host must exist; Codex session IDs must be UUIDs.
   */
  resolveTarget(input: { originSessionId?: string; host?: string; sessionId?: string }): { host: string; sessionId: string } {
    const byOrigin = Boolean(input.originSessionId);
    const byHost = Boolean(input.host || input.sessionId);
    if (byOrigin === byHost) throw new Error('Subscription target must be exactly one of originSessionId or host+sessionId');
    if (byOrigin) {
      const binding = this.store.findBinding(input.originSessionId!);
      if (!binding) throw new Error('Subscription origin session is not bound');
      const host = this.getHost(binding.host);
      if (!host) throw new Error('Unknown session host');
      return { host: binding.host, sessionId: normalizeSessionIdForHost(host, binding.sessionId) };
    }
    if (!input.host || !input.sessionId) throw new Error('Explicit subscription target requires both host and sessionId');
    const host = this.getHost(input.host);
    if (!host) throw new Error('Unknown session host');
    const sessionId = normalizeSessionIdForHost(host, input.sessionId);
    if (host.kind === 'codex' && !z.uuid().safeParse(sessionId).success) throw new Error('Codex session ID must be a thread UUID');
    return { host: input.host, sessionId };
  }
  /** Queue one subscriber delivery on its own FIFO. A blocked target never shares the owner origin queue. */
  enqueueTarget(input: TargetEnqueueInput): TargetDeliveryReceipt {
    this.requireWritable();
    const targetKey = input.targetKey.trim();
    if (!targetKey || targetKey.length > 1200) throw new Error('Invalid subscription target key');
    const host = this.getHost(input.host);
    if (!host) throw new Error('Unknown session host');
    const fromHost = input.fromHost ? this.getHost(input.fromHost) : undefined;
    if (input.fromHost && !fromHost) throw new Error('Unknown sender session host');
    const sessionId = normalizeSessionIdForHost(host, input.sessionId);
    const fromSessionId = input.fromSessionId !== undefined && fromHost ? normalizeSessionIdForHost(fromHost, input.fromSessionId) : input.fromSessionId;
    if (host.kind === 'codex' && !z.uuid().safeParse(sessionId).success) throw new Error('Codex session ID must be a thread UUID');
    const text = sessionEnqueueSchema.shape.text.parse(input.text);
    // Same rule as enqueue(): an empty correlation object is no context, so it is stored as absent.
    const correlation = normalizeCorrelation(input.correlation);
    const preview = input.preview;
    const previous = this.store.findTargetDelivery(targetKey, input.messageId);
    if (previous) {
      const sameNotice = JSON.stringify(previous.notice ?? null) === JSON.stringify(input.notice ?? null);
      const sameCorrelation = JSON.stringify(previous.correlation ?? null) === JSON.stringify(correlation ?? null);
      const sameBody = previous.textSha256 ? previous.textSha256 === textDigest(text) : previous.text === text;
      if (!sameBody || (previous.mode ?? 'queue') !== (input.mode ?? 'queue') || !sameNotice || !sameCorrelation
        || previous.host !== input.host || previous.sessionId !== sessionId
        || previous.fromSessionId !== fromSessionId || previous.fromHost !== input.fromHost
        || (previous.expectsReply ?? false) !== (input.expectsReply ?? false)
        || previous.replyToMessageId !== input.replyToMessageId || previous.threadId !== input.threadId
        || (previous.preview !== undefined && preview !== undefined && previous.preview !== preview)) {
        throw new Error('Message ID was already used for different content');
      }
      return targetReceipt(previous);
    }
    const now = new Date().toISOString();
    const delivery: TargetDelivery = {
      targetKey,
      host: input.host,
      sessionId,
      hostFingerprint: fingerprint(host),
      messageId: input.messageId,
      ...(fromSessionId ? { fromSessionId } : {}),
      ...(input.fromHost ? { fromHost: input.fromHost } : {}),
      text,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.notice ? { notice: input.notice } : {}),
      ...(correlation ? { correlation } : {}),
      ...(input.expectsReply !== undefined ? { expectsReply: input.expectsReply } : {}),
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(preview ? { preview } : {}),
      createdAt: now,
      updatedAt: now,
      attempts: 0,
      status: 'pending',
    };
    this.store.insertTargetDelivery(delivery);
    return targetReceipt(delivery);
  }
  getTarget(input: { targetKey: string; messageId: string }): TargetDeliveryReceipt {
    this.requireWritable();
    const delivery = this.store.findTargetDelivery(input.targetKey, input.messageId);
    if (!delivery) throw new Error('Delivery not found for this subscription target');
    return targetReceipt(delivery);
  }
  /** Resolve a reply solely from the public message id and the authenticated recipient identity. */
  resolveReply(input: { replyToMessageId: string; fromSessionId: string; host?: string }): ResolvedSessionMessageReply {
    this.requireWritable();
    // A DSH caller may hold only the bare UUID while the stored recipient id is `session-<uuid>`.
    let fromSessionId = input.fromSessionId;
    if (input.host !== undefined) {
      const host = this.getHost(input.host);
      if (host) fromSessionId = normalizeSessionIdForHost(host, fromSessionId);
    } else if (isBareUuid(fromSessionId)) {
      const candidates = this.hostsForSession(fromSessionId);
      if (candidates.length === 1) fromSessionId = this.normalizeSessionId(candidates[0]!, fromSessionId);
    }
    const records: (Delivery | TargetDelivery)[] = [
      ...this.store.listActiveDeliveries(),
      ...this.store.listActiveTargetDeliveries(),
    ];
    const matches = [...new Map(records
      .filter(record => record.messageId === input.replyToMessageId
        && record.fromSessionId !== undefined
        && record.sessionId === fromSessionId
        && (!input.host || record.host === input.host))
      .sort((a, b) => Number(b.status === 'accepted') - Number(a.status === 'accepted'))
      .map(record => [JSON.stringify([record.host, record.sessionId, record.messageId]), record] as const)).values()];
    if (matches.length === 0) throw new Error('Reply target message was not found for this recipient session');
    if (matches.length > 1) throw new Error('Reply target message id is ambiguous across session hosts');
    const parent = matches[0]!;
    if (parent.status !== 'accepted') throw new Error('Reply target message has not been accepted by the host yet');
    if (!parent.fromSessionId) throw new Error('Reply target message has no sender identity');
    const inferredHosts = this.hostsForSession(parent.fromSessionId);
    const toHost = parent.fromHost ?? (inferredHosts.length === 1 ? inferredHosts[0] : undefined);
    if (!toHost) throw new Error('Cannot resolve a unique sender host for reply target message');
    const target = this.resolveTarget({ host: toHost, sessionId: parent.fromSessionId });
    const threadId = parent.threadId ?? parent.messageId;
    return {
      parentMessageId: parent.messageId,
      threadId,
      toHost: target.host,
      toSessionId: target.sessionId,
      ...(parent.correlation ? { parentCorrelation: parent.correlation } : {}),
    };
  }
  /** DSH callers may pass a bare UUID; resolve it to the canonical `session-<uuid>` before matching. */
  private inboxSessionId(sessionId: string, hostAlias: string | undefined): string {
    if (hostAlias !== undefined) {
      const host = this.getHost(hostAlias);
      return host ? normalizeSessionIdForHost(host, sessionId) : sessionId;
    }
    if (!isBareUuid(sessionId)) return sessionId;
    const candidates = this.hostsForSession(sessionId);
    return candidates.length === 1 ? this.normalizeSessionId(candidates[0]!, sessionId) : sessionId;
  }
  /** Thread view derived from accepted reply deliveries, so failed admissions never count as replies. */
  inbox(input: SessionMessageInboxInput): SessionMessageInboxResult {
    this.requireWritable();
    const direction = input.direction ?? 'all';
    const limit = input.limit ?? 50;
    const offset = input.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('Inbox limit must be an integer between 1 and 200');
    if (!Number.isInteger(offset) || offset < 0) throw new Error('Inbox offset must be a non-negative integer');
    const sessionId = this.inboxSessionId(input.sessionId, input.host);
    const records: (Delivery | TargetDelivery)[] = [
      ...this.store.listActiveDeliveries(),
      ...this.store.listActiveTargetDeliveries(),
    ];
    const byMessageId = new Map<string, (Delivery | TargetDelivery)[]>();
    for (const record of records) {
      if (!record.fromSessionId) continue;
      const list = byMessageId.get(record.messageId) ?? [];
      list.push(record);
      byMessageId.set(record.messageId, list);
    }
    const parentForReply = (reply: Delivery | TargetDelivery): Delivery | TargetDelivery | undefined =>
      (byMessageId.get(reply.replyToMessageId ?? '') ?? [])
        .filter(parent => reply.fromSessionId === parent.sessionId && reply.sessionId === parent.fromSessionId
          && (!parent.fromHost || reply.host === parent.fromHost)
          && (!reply.fromHost || reply.fromHost === parent.host))
        .sort((a, b) => Number(b.status === 'accepted') - Number(a.status === 'accepted'))[0];
    const validReplies = records.filter(record => {
      if (!record.replyToMessageId || record.status !== 'accepted' || !record.fromSessionId) return false;
      return parentForReply(record) !== undefined;
    });
    const repliesByThread = new Map<string, (Delivery | TargetDelivery)[]>();
    for (const reply of validReplies) {
      const threadId = reply.threadId ?? reply.replyToMessageId!;
      const list = repliesByThread.get(threadId) ?? [];
      list.push(reply);
      repliesByThread.set(threadId, list);
    }
    const rootByThread = new Map<string, Delivery | TargetDelivery>();
    for (const record of records) {
      if (!record.fromSessionId || record.replyToMessageId) continue;
      const threadId = record.threadId ?? record.messageId;
      const rootKey = JSON.stringify([threadId, record.fromSessionId, record.sessionId, record.host]);
      const previous = rootByThread.get(rootKey);
      if (!previous || (previous.status !== 'accepted' && record.status === 'accepted')) rootByThread.set(rootKey, record);
    }
    const roots = [...rootByThread.values()];
    const items: SessionMessageThreadSummary[] = [];
    for (const root of roots) {
      const threadId = root.threadId ?? root.messageId;
      const threadRecords = [root, ...(repliesByThread.get(threadId) ?? [])]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const involved = threadRecords.filter(record =>
        (record.fromSessionId === sessionId && (!input.host || record.fromHost === input.host))
        || (record.sessionId === sessionId && (!input.host || record.host === input.host)));
      const latest = involved.at(-1);
      if (!latest) continue;
      const latestDirection: 'sent' | 'received' = latest.sessionId === sessionId ? 'received' : 'sent';
      if (direction !== 'all' && direction !== latestDirection) continue;
      const replies = repliesByThread.get(threadId) ?? [];
      const replyToLatest = replies.find(reply => reply.replyToMessageId === latest.messageId);
      const expectsReply = latest.expectsReply ?? false;
      const pending = latestDirection === 'received' && latest.status === 'accepted' && expectsReply && !replyToLatest;
      if (input.pendingOnly && !pending) continue;
      const replyTimes = replies.map(reply => reply.updatedAt).sort();
      const firstReplyAt = replyTimes[0];
      const lastReplyAt = replyTimes.at(-1);
      const replyState: SessionMessageReplyState = expectsReply && !replyToLatest
        ? 'awaiting_reply'
        : replyToLatest
          ? (expectsReply ? 'replied' : 'replied_unexpectedly')
          : latest.replyToMessageId
            ? ((root.expectsReply ?? false) ? 'replied' : 'replied_unexpectedly')
            : 'no_reply_expected';
      items.push({
        messageId: root.messageId,
        lastMessageId: latest.messageId,
        threadId,
        direction: latestDirection,
        fromSessionId: root.fromSessionId!,
        ...(root.fromHost ? { fromHost: root.fromHost } : {}),
        toSessionId: root.sessionId,
        toHost: root.host,
        createdAt: root.createdAt,
        updatedAt: latest.updatedAt,
        expectsReply,
        pending,
        deliveryStatus: latest.status,
        replyState,
        replyCount: replies.length,
        ...(firstReplyAt ? { firstReplyAt } : {}),
        ...(lastReplyAt ? { lastReplyAt } : {}),
        ...(lastReplyAt && !pending && latestDirection === 'received' ? { closedAt: lastReplyAt } : {}),
        ...(noticeSummary(latest.notice) ? { summary: noticeSummary(latest.notice) } : {}),
        ...(latest.preview ? { preview: latest.preview } : {}),
      });
    }
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.messageId.localeCompare(a.messageId));
    const page = items.slice(offset, offset + limit);
    return { items: page, total: items.length, hasMore: offset + page.length < items.length };
  }
  /**
   * The blocking reason at the head of one FIFO, if any. The head is the first message the pump would
   * consider (`status !== 'accepted' && !processedAt`); only a `rejected` or `unknown` head blocks the
   * queue, so callers can fail closed before appending behind an already-refused admission.
   */
  blockedHeadError(kind: 'owner' | 'target', scopeId: string): { status: 'rejected' | 'unknown'; error?: string } | undefined {
    const fifo: readonly (Delivery | TargetDelivery)[] = kind === 'owner'
      ? this.store.listDeliveriesByOrigin(scopeId)
      : this.store.listTargetDeliveriesByTarget(scopeId);
    const head = fifo.find(entry => entry.status !== 'accepted' && !entry.processedAt);
    if (!head || (head.status !== 'rejected' && head.status !== 'unknown')) return undefined;
    return { status: head.status, ...(head.error ? { error: head.error } : {}) };
  }
  /**
   * The REAL head of one owner FIFO and whether a new owner message could be pushed past it (§4.4, A24).
   *
   * The head is the first row the pump would consider (`status !== 'accepted' && !processedAt`); an
   * `accepted` or already-processed historical row never blocks. `blockedHeadError()` only knows two of
   * the four suppress states (`rejected` / `unknown`), so the Watchdog must not use it alone: a
   * `dispatching` head is a host call in flight, and an UNDUE `retrying` head is a scheduled retry that
   * a new message would have to wait behind. A DUE retry is pushable — the pump is about to consume it.
   *
   * Pure read: it never mutates the queue, never advances a retry and never touches storage health.
   */
  ownerQueueHeadState(originSessionId: string, nowMs: number): {
    blocked: boolean;
    status?: SessionDeliveryStatus;
    reason?: 'dispatching' | 'retrying' | 'unknown' | 'rejected';
    nextAttemptAt?: string;
    error?: string;
  } {
    // `accepted` rows are already admitted and a processed row is history: neither is a queue head.
    const head = this.store.listDeliveriesByOrigin(originSessionId).find(entry => entry.status !== 'accepted' && !entry.processedAt);
    if (!head) return { blocked: false };
    const detail = { status: head.status, ...(head.nextAttemptAt ? { nextAttemptAt: head.nextAttemptAt } : {}), ...(head.error ? { error: head.error } : {}) };
    if (head.status === 'dispatching') return { blocked: true, reason: 'dispatching', ...detail };
    if (head.status === 'unknown') return { blocked: true, reason: 'unknown', ...detail };
    if (head.status === 'rejected') return { blocked: true, reason: 'rejected', ...detail };
    if (head.status === 'retrying') {
      const due = head.nextAttemptAt === undefined ? 0 : Date.parse(head.nextAttemptAt);
      // An unparseable/absent schedule is treated as DUE: the pump's own rule decides, and a Watchdog
      // may never suppress on a fact it cannot read.
      if (Number.isFinite(due) && due > nowMs) return { blocked: true, reason: 'retrying', ...detail };
      return { blocked: false, ...detail };
    }
    // `pending`: the ordinary case — nothing is ahead of a new message but an unclaimed row.
    return { blocked: false, ...detail };
  }

  /**
   * Delete one just-enqueued record that the host explicitly rejected, so a failed cross-session send
   * leaves no dirty delivery (and no `blockedTargets`/`blockedOrigins`). Guarded on the exact
   * `rejected` status: an `accepted`/`pending`/`dispatching`/`retrying`/`unknown` row is never touched.
   */
  discardRejectedDelivery(kind: 'owner' | 'target', scopeId: string, messageId: string): boolean {
    this.requireWritable();
    const record = kind === 'owner'
      ? this.store.findDelivery(scopeId, messageId)
      : this.store.findTargetDelivery(scopeId, messageId);
    if (!record || record.status !== 'rejected') return false;
    return kind === 'owner'
      ? this.store.deleteDelivery(scopeId, messageId)
      : this.store.deleteTargetDelivery(scopeId, messageId);
  }
  /**
   * Delete one brand-new message row that provably never left this process, so a rejected queue head
   * cannot strand a dirty `pending` row at the tail. The guard `status === 'pending' && attempts === 0`
   * is a mathematical proof the message was never handed to a host: the pump increments `attempts`
   * and flips the row to `dispatching` atomically before any host call, so such a row carries zero
   * duplicate-delivery risk. It never touches `dispatching`/`accepted`/`unknown`/`retrying`/`rejected`
   * or any row with `attempts > 0`.
   */
  discardPendingDelivery(kind: 'owner' | 'target', scopeId: string, messageId: string): boolean {
    this.requireWritable();
    const record = kind === 'owner'
      ? this.store.findDelivery(scopeId, messageId)
      : this.store.findTargetDelivery(scopeId, messageId);
    if (!record || record.status !== 'pending' || record.attempts !== 0) return false;
    return kind === 'owner'
      ? this.store.deleteDelivery(scopeId, messageId)
      : this.store.deleteTargetDelivery(scopeId, messageId);
  }
  get(input: z.output<typeof sessionMessageSchema>): SessionDeliveryReceipt { this.requireWritable(); return receipt(this.find(input)); }
  getBindingStatus(originSessionId: string): SessionBindingStatus {
    this.requireWritable();
    const stored = this.store.findBinding(originSessionId);
    const deliveries = tally(this.store.listDeliveriesByOrigin(originSessionId));
    const blocked = deliveries.unknown > 0 || deliveries.rejected > 0;
    if (!stored) return { originSessionId, bound: false, deliveries, blocked };
    const { hostFingerprint: _hostFingerprint, capabilities: _capabilities, ...binding } = stored;
    return { originSessionId, bound: true, binding, deliveries, blocked };
  }
  /** Backend-computed counters for /health. The SQLite backend answers in O(1); a storage failure stays on `healthy`. */
  summary(): SessionDeliverySummary { return this.store.summaryCounts(); }
  private find(input: z.output<typeof sessionMessageSchema>): Delivery {
    const delivery = this.store.findDelivery(input.originSessionId, input.messageId);
    if (!delivery) throw new Error('Delivery not found for this origin session');
    return delivery;
  }
  resolve(input: z.output<typeof sessionResolveSchema>): SessionDeliveryReceipt {
    this.requireWritable();
    const delivery = this.find(input);
    if (!['unknown', 'rejected'].includes(delivery.status)) throw new Error('Only unknown or rejected host admission can be resolved');
    this.mutateAndPersist([delivery], 'owner', () => {
      delivery.status = input.accepted ? 'accepted' : 'pending';
      delivery.resolutionNote = input.note;
      if (input.hostReceiptId) delivery.hostReceiptId = input.hostReceiptId;
      delivery.updatedAt = new Date().toISOString();
      delete delivery.error; delete delivery.errorCode; delete delivery.httpStatus; delete delivery.nextAttemptAt;
    });
    return receipt(delivery);
  }
  acknowledgeNotice(originSessionId: string, noticeId: string): void {
    this.acknowledgeMessage(originSessionId, `a2a-notice:${noticeId}`);
  }
  acknowledgeProcessRequest(originSessionId: string, requestId: string): void {
    this.acknowledgeMessage(originSessionId, `process-request:${requestId}`);
  }
  acknowledgeMessage(originSessionId: string, messageId: string): void {
    this.requireWritable();
    const delivery = this.store.findDelivery(originSessionId, messageId);
    if (delivery && !delivery.processedAt) {
      this.mutateAndPersist([delivery], 'owner', () => {
        delivery.processedAt = new Date().toISOString(); delivery.updatedAt = delivery.processedAt;
      });
    }
  }
  /** One FIFO entry: an owner delivery or a subscriber/direct target delivery. */
  private due(entry: Delivery | TargetDelivery, now: number): boolean {
    if (entry.nextAttemptAt && Date.parse(entry.nextAttemptAt) > now) return false;
    return entry.status === 'pending' || entry.status === 'retrying';
  }
  /**
   * The contiguous run of due queue messages behind one FIFO head. A steer message is always alone and
   * ends the run; unknown, rejected, dispatching, not-yet-due retrying and different host/session
   * entries are hard boundaries, so a failed or uncertain admission is never merged with later work.
   */
  private collectBatch(head: Delivery | TargetDelivery, fifo: readonly (Delivery | TargetDelivery)[]): (Delivery | TargetDelivery)[] {
    if (head.mode === 'steer') return [head];
    const start = fifo.indexOf(head);
    if (start < 0) return [head];
    const now = Date.now();
    const batch: (Delivery | TargetDelivery)[] = [];
    for (let index = start; index < fifo.length; index++) {
      const entry = fifo[index]!;
      // Acknowledged before dispatch: it will never be delivered, so it cannot be a merge partner either.
      if (entry.processedAt) continue;
      if (entry.mode === 'steer') break;
      if (!this.due(entry, now)) break;
      if (entry.host !== head.host || entry.sessionId !== head.sessionId || entry.hostFingerprint !== head.hostFingerprint) break;
      // The exact formatted UTF-8 size is the budget: framing includes sender and message IDs.
      if (batch.length && Buffer.byteLength(formatMergedBatchText([...batch, entry]), 'utf8') > MAX_BATCH_BYTES) break;
      batch.push(entry);
    }
    return batch.length ? batch : [head];
  }
  /** A batch that carries any notice collapses into one notice summary; a pure relay batch stays relay. */
  private batchNotice(batch: readonly (Delivery | TargetDelivery)[]): SessionNoticeMeta | undefined {
    if (batch.length === 1) return batch[0]!.notice;
    if (!batch.some(entry => entry.notice)) return undefined;
    if (batch.some(entry => entry.notice?.form === 'notice')) {
      const first = batch.find(entry => entry.notice?.form === 'notice')!;
      const detail = first.notice?.form === 'notice' ? first.notice.summary : '';
      const raw = `队列合并 · 共 ${batch.length} 条消息${detail ? `：${detail}` : ''}`;
      const summary = raw.length <= MERGE_SUMMARY_MAX_CHARS ? raw : `${raw.slice(0, MERGE_SUMMARY_MAX_CHARS - 1)}…`;
      return { form: 'notice', summary };
    }
    return batch.every(entry => entry.notice?.form === 'relay') ? { form: 'relay' } : undefined;
  }
  private persistBatch(batch: readonly (Delivery | TargetDelivery)[], kind: 'owner' | 'target'): void {
    this.store.transaction(() => {
      if (kind === 'owner') this.store.updateDeliveries(batch as Delivery[]);
      else this.store.updateTargetDeliveries(batch as TargetDelivery[]);
    });
  }
  /**
   * Apply in-place mutations to `entries` and persist them as one batch. The entries are live objects
   * shared with the store's in-memory state, so a failed write must not leave them mutated: every
   * entry's own properties are snapshotted first and restored exactly (new fields removed, dropped
   * fields like `nextAttemptAt`/`error`/`text` reinstated) if the transaction rejects. Otherwise a
   * storage failure would strand a delivery in `dispatching` or leak a half-applied status.
   */
  private mutateAndPersist(entries: readonly (Delivery | TargetDelivery)[], kind: 'owner' | 'target', mutate: () => void): void {
    const snapshots = entries.map(entry => ({ entry, snapshot: { ...entry } as Record<string, unknown> }));
    mutate();
    try {
      this.persistBatch(entries, kind);
    } catch (error) {
      for (const { entry, snapshot } of snapshots) {
        const target = entry as unknown as Record<string, unknown>;
        for (const key of Object.keys(target)) if (!(key in snapshot)) delete target[key];
        Object.assign(target, snapshot);
      }
      throw error;
    }
  }
  /**
   * Deliver the head of one FIFO plus its mergeable queue tail. `scopeId` is the owner origin or the
   * subscriber target key, never mixed. A single message keeps its historical host message ID.
   */
  private async pumpQueue(head: Delivery | TargetDelivery | undefined, scopeId: string, fifo: readonly (Delivery | TargetDelivery)[], kind: 'owner' | 'target'): Promise<void> {
    if (!head || this.closed || !this.store.healthy) return;
    // The first unresolved admission holds later messages in this FIFO only.
    if (['unknown', 'rejected', 'dispatching'].includes(head.status)) return;
    if (head.nextAttemptAt && Date.parse(head.nextAttemptAt) > Date.now()) return;
    const host = this.getHost(head.host);
    if (!host || fingerprint(host) !== head.hostFingerprint) {
      this.mutateAndPersist([head], kind, () => {
        head.status = 'unknown'; head.error = HOST_FINGERPRINT_MISMATCH_HINT;
        head.updatedAt = new Date().toISOString();
      });
      return;
    }
    const batch = this.collectBatch(head, fifo);
    const text = batch.length === 1 ? batch[0]!.text : formatMergedBatchText(batch);
    const notice = this.batchNotice(batch);
    const mode = batch.length > 1 ? 'queue' : (batch[0]!.mode ?? 'queue');
    const startedAt = new Date().toISOString();
    // Mark the whole batch in flight atomically before the host call, so a restart never re-sends part of it.
    this.mutateAndPersist(batch, kind, () => {
      for (const entry of batch) {
        entry.status = 'dispatching'; entry.attempts++; entry.updatedAt = startedAt;
        delete entry.nextAttemptAt; delete entry.error; delete entry.errorCode; delete entry.httpStatus;
      }
    });
    let failure: { status: SessionDeliveryStatus; error: string; retryable: boolean; errorCode?: string; httpStatus?: number } | undefined;
    let result: Awaited<ReturnType<typeof deliverSessionMessage>> | undefined;
    try {
      // Host deduplication keeps the ledger scope; a merged batch hashes every message ID in order.
      const hostMessageId = `1agents-session:${createHash('sha256').update(JSON.stringify([scopeId, ...batch.map(entry => entry.messageId)])).digest('hex')}`;
      result = await deliverSessionMessage(host, {
        sessionId: head.sessionId, messageId: hostMessageId, text,
        ...(mode === 'steer' ? { mode } : {}),
        ...(notice ? { notice } : {}),
        ...(batch.length === 1 && batch[0]!.fromSessionId ? { fromSessionId: batch[0]!.fromSessionId } : {}),
        ...(batch.length === 1 && batch[0]!.fromHost ? { fromHost: batch[0]!.fromHost } : {}),
        ...(batch.length === 1 && batch[0]!.fromSessionId ? {
          logicalMessageId: batch[0]!.messageId,
          threadId: batch[0]!.threadId ?? batch[0]!.messageId,
          ...(batch[0]!.expectsReply !== undefined ? { expectsReply: batch[0]!.expectsReply } : {}),
          ...(batch[0]!.replyToMessageId ? { replyToMessageId: batch[0]!.replyToMessageId } : {}),
        } : {}),
        // A merged segment carries several contexts, so only a single message can name one honestly.
        ...(batch.length === 1 && batch[0]!.correlation ? { correlation: batch[0]!.correlation } : {}),
      }, this.controller.signal);
    } catch (error) {
      const deliveryError = error instanceof SessionDeliveryError ? error : undefined;
      const facts = deliveryError
        ? { ...(deliveryError.code !== undefined ? { errorCode: deliveryError.code } : {}),
          ...(deliveryError.httpStatus !== undefined ? { httpStatus: deliveryError.httpStatus } : {}) }
        : {};
      failure = deliveryError && deliveryError.retryable && !deliveryError.outcomeUnknown
        ? { status: 'retrying', retryable: true, error: deliveryError.message, ...facts }
        : {
          status: deliveryError && !deliveryError.outcomeUnknown ? 'rejected' : 'unknown',
          retryable: false,
          error: deliveryError ? deliveryError.message : 'Host admission failed; verify delivery before retrying',
          ...facts,
        };
    }
    if (failure) {
      const failed = failure;
      const updatedAt = new Date().toISOString();
      this.mutateAndPersist(batch, kind, () => {
        for (const entry of batch) {
          entry.status = failed.status;
          if (failed.retryable) {
            entry.nextAttemptAt = new Date(Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(entry.attempts - 1, 6))).toISOString();
          }
          entry.error = failed.error;
          if (failed.errorCode !== undefined) entry.errorCode = failed.errorCode; else delete entry.errorCode;
          if (failed.httpStatus !== undefined) entry.httpStatus = failed.httpStatus; else delete entry.httpStatus;
          entry.updatedAt = updatedAt;
        }
      });
      return;
    }
    const admitted = result!;
    const updatedAt = new Date().toISOString();
    this.mutateAndPersist(batch, kind, () => {
      for (const entry of batch) {
        entry.status = 'accepted'; entry.hostReceiptId = admitted.hostReceiptId; entry.updatedAt = updatedAt;
        delete entry.error; delete entry.errorCode; delete entry.httpStatus;
        // Admitted and confirmed in the host queue: the body is no longer needed for a resend. Keep only a
        // 64-byte digest so a repeat of the same messageId can still be told apart from different content.
        if (entry.text) { entry.textSha256 = textDigest(entry.text); entry.text = ''; }
      }
    });
    // Only AFTER the batch is durably `accepted` may telemetry learn the delivery moment. A callback that
    // throws must not undo an admission the host already granted, so it is isolated here.
    this.notifyAccepted(batch, kind, updatedAt);
  }
  /** Fan the accepted batch out to the optional observer, isolated from the delivery pump. */
  private notifyAccepted(batch: readonly (Delivery | TargetDelivery)[], kind: 'owner' | 'target', updatedAt: string): void {
    const callback = this.onEntriesAccepted;
    // Owner FIFOs are the only ones that carry an origin session; a subscriber target has no origin.
    if (!callback || kind !== 'owner') return;
    try {
      callback(batch.map(entry => ({
        originSessionId: (entry as Delivery).originSessionId,
        messageId: entry.messageId,
        updatedAt,
        ...(entry.fromSessionId ? { fromSessionId: entry.fromSessionId } : {}),
        ...(entry.correlation ? { correlation: entry.correlation } : {}),
      })));
    } catch (error) {
      console.warn(`[session-delivery] accepted-entry observer failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async reconcile(): Promise<void> {
    if (this.closed || !this.store.healthy) return;
    if (this.pumping) { this.repump = true; return this.pumping; }
    const run = async (): Promise<void> => {
      do {
        this.repump = false;
        const ownerFifos = new Map<string, Delivery[]>();
        for (const value of this.store.listActiveDeliveries()) {
          const fifo = ownerFifos.get(value.originSessionId);
          if (fifo) fifo.push(value); else ownerFifos.set(value.originSessionId, [value]);
        }
        const targetFifos = new Map<string, TargetDelivery[]>();
        for (const value of this.store.listActiveTargetDeliveries()) {
          const fifo = targetFifos.get(value.targetKey);
          if (fifo) fifo.push(value); else targetFifos.set(value.targetKey, [value]);
        }
        // Owner origins and subscriber targets are separate FIFOs and run side by side.
        await Promise.allSettled([
          ...[...ownerFifos].map(([origin, fifo]) => this.pumpQueue(fifo.find(value => value.status !== 'accepted' && !value.processedAt), origin, fifo, 'owner')),
          ...[...targetFifos].map(([targetKey, fifo]) => this.pumpQueue(fifo.find(value => value.status !== 'accepted' && !value.processedAt), targetKey, fifo, 'target')),
        ]);
      } while (this.repump && !this.closed && this.store.healthy);
    };
    this.pumping = run();
    try { await this.pumping; } finally { this.pumping = undefined; }
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true; this.controller.abort(); await this.pumping;
    this.store.close();
  }
}
