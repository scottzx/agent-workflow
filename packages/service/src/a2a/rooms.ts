/**
 * Small multi-session rooms (Step 2). History is durable. A post wakes nobody unless it @-mentions
 * a member other than the sender. Mentions inside one quiet window collapse into a single Markdown
 * frame per recipient. Consecutive agent wakes stop at `maxAutoHops`; a person post resets the counter.
 * This module does not talk to a host: the gateway delivers the batches `onWake` receives.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { z } from 'zod';

export const ROOM_MEMBER_CAP = 16;
export const ROOM_DEBOUNCE_MS = 2_000;
export const ROOM_DEFAULT_MAX_AUTO_HOPS = 8;
export const ROOM_HISTORY_CAP = 400;
export const ROOM_EVENT_MAX_STREAMS = 64;
/** Leave headroom for the host envelope below its hard 256 KiB body limit. */
export const ROOM_WAKE_MAX_BYTES = 200 * 1024;
const id = z.string().trim().min(1).max(512);
const hostId = z.string().trim().min(1).max(128);

export class RoomError extends Error {
  constructor(readonly code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'full', message: string) {
    super(message);
    this.name = 'RoomError';
  }
}

const memberSchema = z.object({ sessionId: id, host: hostId }).strict();
export const roomCreateSchema = z.object({
  sessionId: id,
  host: hostId,
  title: z.string().trim().min(1).max(120).optional(),
  members: z.array(memberSchema).max(ROOM_MEMBER_CAP - 1).optional(),
  maxAutoHops: z.union([z.literal(6), z.literal(7), z.literal(8)]).optional(),
  clientRequestId: id.optional(),
}).strict();
export const roomMembersSchema = z.object({
  sessionId: id,
  host: hostId,
  roomId: id,
  action: z.enum(['list', 'add', 'remove']),
  memberSessionId: id.optional(),
  memberHost: hostId.optional(),
}).strict();
export const roomPostSchema = z.object({
  sessionId: id,
  host: hostId,
  roomId: id,
  text: z.string().trim().min(1).max(16 * 1024),
  messageId: id.optional(),
  authorKind: z.enum(['agent', 'person']).default('agent'),
}).strict();
export const roomHistorySchema = z.object({
  sessionId: id,
  host: hostId,
  roomId: id,
  limit: z.number().int().min(1).max(100).optional(),
  before: z.number().int().min(1).optional(),
}).strict();

export interface RoomWake {
  roomId: string;
  deliveryId: string;
  /** Frozen message identities for this frame; retries never absorb newer posts. */
  seqs: number[];
  toSessionId: string;
  toHost: string;
  fromSessionId: string;
  fromHost: string;
  text: string;
  summary: string;
}

interface Member { sessionId: string; host: string; joinedAt: string; lastPostedAt?: string }
interface RoomMessage {
  seq: number;
  messageId: string;
  fromSessionId: string;
  fromHost: string;
  text: string;
  mentions: string[];
  createdAt: string;
  authorKind: 'agent' | 'person';
  wake: 'none' | 'scheduled' | 'delivered' | 'suppressed';
  /** Recipients of a delivered frame. Never includes the sender. */
  recipients?: string[];
}
interface RoomRecord {
  roomId: string;
  title?: string;
  createdAt: string;
  createdBySessionId: string;
  createdByHost: string;
  clientRequestId?: string;
  maxAutoHops: number;
  autoHops: number;
  nextSeq: number;
  members: Member[];
  messages: RoomMessage[];
  pendingSeqs: number[];
  /** Durable frozen frames written before host enqueue; retries reuse these exact ids and bodies. */
  retryWakes: RoomWake[];
}
interface RoomFile { version: 1; rooms: RoomRecord[] }

export interface RoomServiceOptions {
  directory: string;
  now?: () => number;
  debounceMs?: number;
  schedule?: (delayMs: number, run: () => void) => { cancel: () => void };
  onWake?: (wakes: RoomWake[]) => void;
}

interface RoomFrame { eventId: number; name: string; data: Record<string, unknown> }
interface RoomStream { roomId: string; res: ServerResponse }

const MENTION = /@([A-Za-z0-9][A-Za-z0-9_.:-]{0,200})/g;

function atomicWrite(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, file);
}

function plain(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
}

export class RoomService {
  private readonly file: string;
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly schedule: (delayMs: number, run: () => void) => { cancel: () => void };
  private readonly onWake?: (wakes: RoomWake[]) => void;
  private rooms: RoomRecord[] = [];
  private readonly timers = new Map<string, { cancel: () => void }>();
  private readonly streams = new Set<RoomStream>();
  private readonly buffers = new Map<string, RoomFrame[]>();
  private readonly cursors = new Map<string, number>();
  private heartbeat?: NodeJS.Timeout;
  private closed = false;

  constructor(options: RoomServiceOptions) {
    this.file = path.join(options.directory, 'rooms.json');
    this.now = options.now ?? Date.now;
    this.debounceMs = options.debounceMs ?? ROOM_DEBOUNCE_MS;
    this.schedule = options.schedule ?? ((delayMs, run) => {
      const timer = setTimeout(run, delayMs);
      timer.unref?.();
      return { cancel: () => clearTimeout(timer) };
    });
    this.onWake = options.onWake;
    this.load();
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) timer.cancel();
    this.timers.clear();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    for (const stream of this.streams) { try { stream.res.end(); } catch { /* already gone */ } }
    this.streams.clear();
  }

  create(input: z.output<typeof roomCreateSchema>) {
    const members = input.members ?? [];
    const seen = new Set<string>([input.sessionId]);
    for (const member of members) {
      if (seen.has(member.sessionId)) throw new RoomError('invalid', `Duplicate member ${member.sessionId}`);
      seen.add(member.sessionId);
    }
    if (seen.size > ROOM_MEMBER_CAP) throw new RoomError('full', `A room has at most ${ROOM_MEMBER_CAP} members`);
    if (input.clientRequestId) {
      const prior = this.rooms.find(room => room.clientRequestId === input.clientRequestId && room.createdBySessionId === input.sessionId);
      if (prior) {
        const same = prior.members.map(member => `${member.host}\0${member.sessionId}`).sort().join('\n')
          === [input, ...members].map(member => `${member.host}\0${member.sessionId}`).sort().join('\n')
          && (prior.title ?? '') === (input.title ?? '')
          && prior.maxAutoHops === (input.maxAutoHops ?? ROOM_DEFAULT_MAX_AUTO_HOPS);
        if (!same) throw new RoomError('conflict', 'clientRequestId was already used for a different room');
        return this.view(prior);
      }
    }
    const at = new Date(this.now()).toISOString();
    const room: RoomRecord = {
      roomId: `room-${randomUUID()}`,
      ...(input.title ? { title: input.title } : {}),
      createdAt: at,
      createdBySessionId: input.sessionId,
      createdByHost: input.host,
      ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
      maxAutoHops: input.maxAutoHops ?? ROOM_DEFAULT_MAX_AUTO_HOPS,
      autoHops: 0,
      nextSeq: 1,
      members: [{ sessionId: input.sessionId, host: input.host, joinedAt: at },
        ...members.map(member => ({ sessionId: member.sessionId, host: member.host, joinedAt: at }))],
      messages: [],
      pendingSeqs: [],
      retryWakes: [],
    };
    this.rooms.push(room);
    this.save();
    this.publish(room.roomId, 'room_members', { action: 'created', ...this.roster(room) });
    return this.view(room);
  }

  members(input: z.output<typeof roomMembersSchema>) {
    const room = this.requireMember(input.roomId, input.sessionId, input.host);
    if (input.action === 'list') return this.view(room);
    if (input.action === 'add') {
      if (!input.memberSessionId || !input.memberHost) throw new RoomError('invalid', 'add requires memberSessionId and memberHost');
      if (room.members.some(member => member.sessionId === input.memberSessionId)) return this.view(room);
      if (room.members.length >= ROOM_MEMBER_CAP) throw new RoomError('full', `A room has at most ${ROOM_MEMBER_CAP} members`);
      room.members.push({ sessionId: input.memberSessionId, host: input.memberHost, joinedAt: new Date(this.now()).toISOString() });
      this.save();
      this.publish(room.roomId, 'room_members', { action: 'add', sessionId: input.memberSessionId, ...this.roster(room) });
      return this.view(room);
    }
    if (!input.memberSessionId) throw new RoomError('invalid', 'remove requires memberSessionId');
    if (input.memberSessionId !== input.sessionId && input.sessionId !== room.createdBySessionId) {
      throw new RoomError('forbidden', 'Only the member or the room creator can remove a member');
    }
    if (!room.members.some(member => member.sessionId === input.memberSessionId)) throw new RoomError('not_found', 'Member is not in the room');
    room.members = room.members.filter(member => member.sessionId !== input.memberSessionId);
    this.save();
    this.publish(room.roomId, 'room_members', { action: 'remove', sessionId: input.memberSessionId, ...this.roster(room) });
    if (room.retryWakes.length > 0) this.arm(room.roomId);
    return this.view(room);
  }

  post(input: z.input<typeof roomPostSchema>) {
    const room = this.requireMember(input.roomId, input.sessionId, input.host);
    const authorKind = input.authorKind ?? 'agent';
    const text = plain(input.text);
    if (!text) throw new RoomError('invalid', 'text is empty');
    if (input.messageId) {
      const prior = room.messages.find(message => message.messageId === input.messageId);
      if (prior) {
        if (prior.text !== text || prior.fromSessionId !== input.sessionId) throw new RoomError('conflict', 'messageId was already used for different content');
        return { ...this.messageView(prior), roomId: room.roomId, recipients: prior.recipients ?? [], replayed: true };
      }
    }
    const mentions = this.mentions(room, text, input.sessionId);
    const at = new Date(this.now()).toISOString();
    const author = room.members.find(member => member.sessionId === input.sessionId)!;
    author.lastPostedAt = at;
    if (authorKind === 'person') room.autoHops = 0;
    const suppressed = authorKind !== 'person' && mentions.length > 0 && room.autoHops >= room.maxAutoHops;
    const message: RoomMessage = {
      seq: room.nextSeq++,
      messageId: input.messageId ?? `room-post-${randomUUID()}`,
      fromSessionId: input.sessionId,
      fromHost: input.host,
      text,
      mentions,
      createdAt: at,
      authorKind,
      wake: mentions.length === 0 ? 'none' : suppressed ? 'suppressed' : 'scheduled',
    };
    room.messages.push(message);
    if (message.wake === 'scheduled') room.pendingSeqs.push(message.seq);
    this.trimHistory(room);
    this.save();
    this.publish(room.roomId, 'room_message', {
      messageId: message.messageId, seq: message.seq, fromSessionId: message.fromSessionId,
      mentions, wake: message.wake, createdAt: at, autoHops: room.autoHops, maxAutoHops: room.maxAutoHops,
    });
    if (message.wake === 'scheduled') this.arm(room.roomId);
    if (message.wake === 'suppressed') {
      this.publish(room.roomId, 'room_wake', { suppressed: true, autoHops: room.autoHops, maxAutoHops: room.maxAutoHops, messageId: message.messageId });
    }
    return { ...this.messageView(message), roomId: room.roomId, replayed: false };
  }

  history(input: z.output<typeof roomHistorySchema>) {
    const room = this.requireMember(input.roomId, input.sessionId, input.host);
    return this.page(room, input.limit ?? 50, input.before);
  }

  /** Workbench read. Membership is not required; the page is already authenticated. */
  snapshot(roomId: string) {
    const room = this.rooms.find(item => item.roomId === roomId);
    if (!room) throw new RoomError('not_found', 'Room not found');
    return { ...this.view(room), messages: this.page(room, 50).messages };
  }

  /** Forward a workbench process-request frame into every room that lists the session. */
  relayProcess(input: { name: 'process_request' | 'process_request_resolved'; sessionId?: string; originSessionId: string; data: Record<string, unknown> }): void {
    for (const room of this.rooms) {
      const hit = room.members.some(member => member.sessionId === input.originSessionId || (input.sessionId !== undefined && member.sessionId === input.sessionId));
      if (hit) this.publish(room.roomId, input.name, input.data);
    }
  }

  openEvents(req: IncomingMessage, res: ServerResponse, roomId: string, afterEventId?: number, forceResync = false): 'opened' | 'missing' | 'too_many_streams' {
    if (!this.rooms.some(room => room.roomId === roomId)) return 'missing';
    if (this.closed) return 'missing';
    if (this.streams.size >= ROOM_EVENT_MAX_STREAMS) return 'too_many_streams';
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    const stream: RoomStream = { roomId, res };
    this.streams.add(stream);
    const forget = () => { this.streams.delete(stream); if (this.streams.size === 0 && this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = undefined; } };
    res.on('close', forget);
    req.on('close', forget);
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => { for (const item of this.streams) { try { item.res.write(': ping\n\n'); } catch { /* dead */ } } }, 15_000);
      this.heartbeat.unref?.();
    }
    const room = this.rooms.find(item => item.roomId === roomId)!;
    const cursor = this.cursors.get(roomId) ?? 0;
    this.write(stream, 'snapshot', { eventId: cursor, ...this.roster(room), cursor });
    if (forceResync) {
      this.write(stream, 'resync_required', { eventId: cursor, cursor, reason: 'cursor_invalid' });
      return 'opened';
    }
    if (afterEventId === undefined) return 'opened';
    const buffer = this.buffers.get(roomId) ?? [];
    const oldest = buffer[0]?.eventId ?? cursor + 1;
    if (afterEventId > cursor) {
      this.write(stream, 'resync_required', { eventId: cursor, cursor, reason: 'cursor_future' });
      return 'opened';
    }
    if (afterEventId < oldest - 1) {
      this.write(stream, 'resync_required', { eventId: cursor, cursor, reason: 'cursor_expired' });
      return 'opened';
    }
    for (const frame of buffer) {
      if (frame.eventId > afterEventId) this.write(stream, frame.name, frame.data);
    }
    return 'opened';
  }

  private arm(roomId: string): void {
    this.timers.get(roomId)?.cancel();
    if (this.debounceMs <= 0) { this.flush(roomId); return; }
    const handle = this.schedule(this.debounceMs, () => { this.timers.delete(roomId); this.flush(roomId); });
    this.timers.set(roomId, handle);
  }

  private flush(roomId: string): void {
    const room = this.rooms.find(item => item.roomId === roomId);
    if (!room) return;
    this.pruneRetryWakes(room);
    // Retry the exact frozen frames first. New posts stay in pendingSeqs and can never change the id or
    // body of a frame that may already have been partially enqueued before a crash/storage error.
    if (room.retryWakes.length > 0) {
      const retry = room.retryWakes;
      try { this.onWake?.(retry); }
      catch {
        if (this.debounceMs > 0) this.arm(roomId);
        return;
      }
      this.markDelivered(room, retry);
      room.retryWakes = [];
      room.autoHops += 1;
      this.trimHistory(room);
      this.save();
      this.publish(room.roomId, 'room_wake', {
        suppressed: false, retried: true, autoHops: room.autoHops, maxAutoHops: room.maxAutoHops,
        recipients: [...new Set(retry.map(wake => wake.toSessionId))], deliveryIds: retry.map(wake => wake.deliveryId),
      });
    }
    if (room.pendingSeqs.length === 0) return;
    const pending = room.messages.filter(message => room.pendingSeqs.includes(message.seq) && message.wake === 'scheduled');
    room.pendingSeqs = [];
    if (pending.length === 0) return;
    if (room.autoHops >= room.maxAutoHops) {
      for (const message of pending) message.wake = 'suppressed';
      this.save();
      this.publish(room.roomId, 'room_wake', { suppressed: true, autoHops: room.autoHops, maxAutoHops: room.maxAutoHops });
      return;
    }
    const byRecipient = new Map<string, RoomMessage[]>();
    for (const message of pending) {
      for (const sessionId of message.mentions) {
        const list = byRecipient.get(sessionId) ?? [];
        list.push(message);
        byRecipient.set(sessionId, list);
      }
    }
    const wakes: RoomWake[] = [];
    for (const [sessionId, messages] of byRecipient) {
      const member = room.members.find(item => item.sessionId === sessionId);
      if (!member) continue;
      for (const batch of splitRoomBatches(room, messages)) {
        const seqs = batch.map(message => message.seq);
        // Fixed-length and deterministic: safe for session-delivery's 512-char messageId limit and stable
        // across process restarts. The full seq list/body remain frozen separately in retryWakes.
        const digest = createHash('sha256').update(JSON.stringify([room.roomId, seqs, sessionId])).digest('hex').slice(0, 32);
        wakes.push({
          roomId: room.roomId,
          deliveryId: `room-wake:${digest}`,
          seqs,
          toSessionId: sessionId,
          toHost: member.host,
          fromSessionId: `room:${room.roomId}`,
          fromHost: room.createdByHost,
          text: formatRoomBatch(room, batch),
          summary: roomSummary(room, batch.length),
        });
      }
    }
    const deliveredSeqs = new Set(wakes.flatMap(wake => wake.seqs));
    for (const message of pending) if (!deliveredSeqs.has(message.seq)) message.wake = 'suppressed';
    // Persist the frozen batch BEFORE the host enqueue. A crash after enqueue but before the success write
    // replays the same ids, which the durable session pump deduplicates.
    room.retryWakes = wakes;
    this.save();
    if (wakes.length === 0) { room.retryWakes = []; this.save(); return; }
    try { this.onWake?.(wakes); }
    catch {
      if (this.debounceMs > 0) this.arm(roomId);
      return;
    }
    this.markDelivered(room, wakes);
    room.retryWakes = [];
    room.autoHops += 1;
    this.trimHistory(room);
    this.save();
    this.publish(room.roomId, 'room_wake', {
      suppressed: false, autoHops: room.autoHops, maxAutoHops: room.maxAutoHops,
      recipients: [...new Set(wakes.map(wake => wake.toSessionId))], deliveryIds: wakes.map(wake => wake.deliveryId),
    });
  }

  /** Never drop a message that is still waiting for, or frozen into, host delivery. */
  private trimHistory(room: RoomRecord): void {
    if (room.messages.length <= ROOM_HISTORY_CAP) return;
    const protectedSeqs = new Set([...room.pendingSeqs, ...room.retryWakes.flatMap(wake => wake.seqs)]);
    const kept = room.messages.filter(message => protectedSeqs.has(message.seq));
    const slots = Math.max(0, ROOM_HISTORY_CAP - kept.length);
    const recent = slots === 0 ? [] : room.messages.filter(message => !protectedSeqs.has(message.seq)).slice(-slots);
    room.messages = [...kept, ...recent].sort((a, b) => a.seq - b.seq);
  }

  private pruneRetryWakes(room: RoomRecord): void {
    const before = room.retryWakes;
    const kept = before.filter(wake => room.members.some(member => member.sessionId === wake.toSessionId && member.host === wake.toHost));
    if (kept.length === before.length) return;
    const keptSeqs = new Set(kept.flatMap(wake => wake.seqs));
    for (const wake of before) {
      if (kept.includes(wake)) continue;
      for (const seq of wake.seqs) {
        const message = room.messages.find(item => item.seq === seq);
        if (message && !keptSeqs.has(seq) && !room.pendingSeqs.includes(seq)) message.wake = 'suppressed';
      }
    }
    room.retryWakes = kept;
    this.save();
  }

  private markDelivered(room: RoomRecord, wakes: readonly RoomWake[]): void {
    for (const wake of wakes) {
      for (const seq of wake.seqs) {
        const message = room.messages.find(item => item.seq === seq);
        if (!message) continue;
        message.wake = 'delivered';
        message.recipients = [...new Set([...(message.recipients ?? []), wake.toSessionId])];
      }
    }
  }

  private mentions(room: RoomRecord, text: string, sender: string): string[] {
    const found = new Set<string>();
    for (const match of text.matchAll(MENTION)) {
      const token = match[1]!;
      if (token === sender) continue;
      if (room.members.some(member => member.sessionId === token)) found.add(token);
    }
    return [...found];
  }

  private requireMember(roomId: string, sessionId: string, host: string): RoomRecord {
    const room = this.rooms.find(item => item.roomId === roomId);
    if (!room) throw new RoomError('not_found', 'Room not found');
    if (!room.members.some(member => member.sessionId === sessionId && member.host === host)) throw new RoomError('forbidden', 'Only a room member can do that');
    return room;
  }

  private view(room: RoomRecord) {
    return {
      roomId: room.roomId,
      ...(room.title ? { title: room.title } : {}),
      createdAt: room.createdAt,
      createdBySessionId: room.createdBySessionId,
      maxAutoHops: room.maxAutoHops,
      autoHops: room.autoHops,
      memberCount: room.members.length,
      members: room.members.map(member => ({
        sessionId: member.sessionId,
        host: member.host,
        joinedAt: member.joinedAt,
        ...(member.lastPostedAt ? { lastPostedAt: member.lastPostedAt } : {}),
        presence: 'not_tracked' as const,
      })),
    };
  }

  private roster(room: RoomRecord) {
    return { roomId: room.roomId, memberCount: room.members.length, members: this.view(room).members, autoHops: room.autoHops, maxAutoHops: room.maxAutoHops };
  }

  private page(room: RoomRecord, limit: number, before?: number) {
    const filtered = before === undefined ? room.messages : room.messages.filter(message => message.seq < before);
    const slice = filtered.slice(-limit);
    return { roomId: room.roomId, messages: slice.map(message => this.messageView(message)), autoHops: room.autoHops, maxAutoHops: room.maxAutoHops };
  }

  private messageView(message: RoomMessage) {
    return {
      seq: message.seq, messageId: message.messageId, fromSessionId: message.fromSessionId, fromHost: message.fromHost,
      text: message.text, mentions: message.mentions, createdAt: message.createdAt, authorKind: message.authorKind,
      wake: message.wake, ...(message.recipients ? { recipients: message.recipients } : {}),
    };
  }

  private publish(roomId: string, name: string, data: Record<string, unknown>): void {
    const eventId = (this.cursors.get(roomId) ?? 0) + 1;
    this.cursors.set(roomId, eventId);
    const frame: RoomFrame = { eventId, name, data: { eventId, roomId, ...data } };
    const buffer = this.buffers.get(roomId) ?? [];
    buffer.push(frame);
    if (buffer.length > 200) buffer.splice(0, buffer.length - 200);
    this.buffers.set(roomId, buffer);
    for (const stream of this.streams) {
      if (stream.roomId === roomId) this.write(stream, name, frame.data);
    }
  }

  private write(stream: RoomStream, name: string, data: Record<string, unknown>): void {
    const id = typeof data.eventId === 'number' ? `id: ${data.eventId}\n` : '';
    try { stream.res.write(`${id}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* dead socket */ }
  }

  private load(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as RoomFile;
      if (parsed?.version === 1 && Array.isArray(parsed.rooms)) this.rooms = parsed.rooms;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const room of this.rooms) {
      room.retryWakes ??= [];
      if (room.pendingSeqs.length > 0 || room.retryWakes.length > 0) this.arm(room.roomId);
    }
  }

  private save(): void { atomicWrite(this.file, { version: 1, rooms: this.rooms } satisfies RoomFile); }
}

export function formatRoomBatch(room: { roomId: string; title?: string }, messages: readonly { fromSessionId: string; createdAt: string; text: string }[]): string {
  const head = `[群聊 ${room.roomId}${room.title ? ` · ${room.title}` : ''} · 合并 ${messages.length} 条]`;
  const body = messages.map((message, index) => `**${index + 1}/${messages.length}** · ${message.fromSessionId} · ${message.createdAt}\n${message.text}`).join('\n\n');
  return [head, '只投递给被 @ 的成员。发件人不会收到回投。', '', body].join('\n');
}

/** Split one recipient's mentions into host-safe frames while preserving message order. */
function splitRoomBatches(room: { roomId: string; title?: string }, messages: readonly { seq: number; fromSessionId: string; createdAt: string; text: string }[]) {
  const batches: (typeof messages)[] = [];
  let current: (typeof messages) = [];
  for (const message of messages) {
    const candidate = [...current, message];
    if (current.length > 0 && Buffer.byteLength(formatRoomBatch(room, candidate), 'utf8') > ROOM_WAKE_MAX_BYTES) {
      batches.push(current);
      current = [message];
    } else current = candidate;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function roomSummary(room: { roomId: string; title?: string }, count: number): string {
  const title = room.title ? `${room.title} ` : '';
  const text = `群聊 ${title}${room.roomId}：${count} 条 @ 你`;
  return text.length <= 240 ? text : `${text.slice(0, 239)}…`;
}
