/**
 * Gateway-side session heartbeat for empty-items Async Todo boards (scheme A, phase 2).
 *
 * Execution phase 1 (job dd3f9038, branch `1acp/isolation/b4a5fdab-…`) owns the DURABLE side: it extends
 * `AsyncTodoWatchdogState` with `heartbeat` (opt-in config) and `heartbeatState` (independent counters,
 * slots and circuit), and exposes the {@link HeartbeatLedgerPort} methods on `JobLedger`. This module
 * adapts that contract at the gateway boundary so phase 2 can land, compile and be tested on its own.
 *
 * While phase 1 is not present, {@link resolveHeartbeatPort} returns `undefined` and EVERY heartbeat
 * path is a safe no-op: nothing is written to `ledger_async_todos.items`, no business todo is created and
 * the existing todo-based watchdog keeps its byte-for-byte behaviour.
 *
 * Design invariants mirrored from the todo watchdog (§4.4):
 *  - a heartbeat borrows the gateway-observable facts (binding health, FIFO head, live job state);
 *  - the `messageId` is deterministic and the slot is claimed BEFORE enqueue, so a crash in between is
 *    healable without spending a new budget;
 *  - a reused id with different bytes opens an INDEPENDENT heartbeat circuit, never the todo circuit.
 */
import { createHash } from 'node:crypto';
import type { AsyncTodoBoard } from '../execution/async-todo.js';

/** Opt-in config persisted at `board.watchdog.heartbeat` by execution phase 1. */
export interface AsyncTodoHeartbeatConfig {
  /** Opt-in. A board with this flag absent/false is silent (default off). */
  enabled: boolean;
  /** Minimum silence before a heartbeat. Default 15 minutes. */
  quietGraceMs?: number;
  /** Maximum heartbeats per epoch. Default 1; 0 opts out. */
  maxNudges?: number;
  /** Minimum spacing between two heartbeats. Default 1 hour. */
  intervalMs?: number;
}

/** Independent heartbeat counters/slots persisted at `board.watchdog.heartbeatState`. */
export interface AsyncTodoHeartbeatState {
  epoch: number;
  nudgesInEpoch: number;
  lastHeartbeatAt?: string;
  slots: Record<string, { boardRevision: number; generatedAt: string; textSha256: string; messageId?: string }>;
  circuitOpen?: boolean;
  /** A heartbeat-only quiet anchor: last real owner activity on this origin. */
  lastActivityAt?: string;
}

/** The board shape expected once execution phase 1 lands. Only additive fields are assumed. */
export type HeartbeatBoard = AsyncTodoBoard & {
  watchdog: AsyncTodoBoard['watchdog'] & {
    heartbeat?: AsyncTodoHeartbeatConfig;
    heartbeatState?: AsyncTodoHeartbeatState;
  };
};

/** Input of one heartbeat slot claim. Mirrors `recordAsyncTodoNudge` without touching todo state. */
export interface HeartbeatClaimInput {
  epoch: number;
  nudgeIndex: number;
  boardRevision: number;
  generatedAt: string;
  textSha256: string;
  messageId: string;
  signature: string;
}

export interface HeartbeatClaimResult {
  outcome: 'recorded' | 'duplicate' | 'conflict' | 'stale';
  epoch: number;
  nudgesInEpoch: number;
  circuitOpen: boolean;
}

/**
 * The durable API the gateway expects from execution phase 1.
 *
 * Every method reads/writes `board.watchdog.heartbeat` / `board.watchdog.heartbeatState` on an
 * EXISTING board (one that may legally have `items === {}`). `configure…` may create such a board,
 * but MUST NOT insert a business todo. Counters, slots and the circuit are isolated from the
 * todo-based watchdog's `epoch` / `nudgesInEpoch` / `nudgeSlots` / `circuitOpen`.
 */
export interface HeartbeatLedgerPort {
  configureAsyncTodoHeartbeat(
    originSessionId: string,
    config: AsyncTodoHeartbeatConfig,
    options?: { clientRequestId?: string; expectedBoardRevision?: number },
  ): { boardRevision: number; heartbeat: AsyncTodoHeartbeatConfig };
  getAsyncTodoHeartbeatConfig(originSessionId: string): AsyncTodoHeartbeatConfig | undefined;
  getAsyncTodoHeartbeatState(originSessionId: string): AsyncTodoHeartbeatState | undefined;
  recordAsyncTodoHeartbeat(originSessionId: string, input: HeartbeatClaimInput): HeartbeatClaimResult;
  openAsyncTodoHeartbeatCircuit(originSessionId: string): boolean;
}

const HEARTBEAT_PORT_METHODS: readonly (keyof HeartbeatLedgerPort)[] = [
  'configureAsyncTodoHeartbeat',
  'getAsyncTodoHeartbeatConfig',
  'getAsyncTodoHeartbeatState',
  'recordAsyncTodoHeartbeat',
  'openAsyncTodoHeartbeatCircuit',
];

/**
 * Feature-detect the phase-1 contract on a duck-typed ledger. Partial implementations are refused:
 * a half-integrated contract must never produce a half-enforced heartbeat.
 */
export function resolveHeartbeatPort(ledger: unknown): HeartbeatLedgerPort | undefined {
  if (ledger === null || typeof ledger !== 'object') return undefined;
  const candidate = ledger as Record<string, unknown>;
  if (!HEARTBEAT_PORT_METHODS.every(name => typeof candidate[name] === 'function')) return undefined;
  return candidate as unknown as HeartbeatLedgerPort;
}

export const DEFAULT_HEARTBEAT_QUIET_GRACE_MS = 900_000;
export const DEFAULT_HEARTBEAT_MAX_NUDGES = 1;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 3_600_000;

/** Bounded, defaulted config values. Invalid values fall back to the documented default. */
export function heartbeatQuietGraceMs(config: AsyncTodoHeartbeatConfig): number {
  return validPositive(config.quietGraceMs, DEFAULT_HEARTBEAT_QUIET_GRACE_MS);
}
export function heartbeatMaxNudges(config: AsyncTodoHeartbeatConfig): number {
  if (typeof config.maxNudges === 'number' && Number.isSafeInteger(config.maxNudges)
    && config.maxNudges >= 0 && config.maxNudges <= 10) return config.maxNudges;
  return DEFAULT_HEARTBEAT_MAX_NUDGES;
}
export function heartbeatIntervalMs(config: AsyncTodoHeartbeatConfig): number {
  return validPositive(config.intervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS);
}
function validPositive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * The ONE quiet anchor of a heartbeat: the newest of the board's own last change, the last real
 * business activity, the last owner wake and the heartbeat's own activity anchor. The heartbeat
 * write-back is in none of them, so a heartbeat never refreshes the clock it reads.
 */
export function heartbeatQuietAnchor(board: HeartbeatBoard, state?: AsyncTodoHeartbeatState): number {
  const watchdog = board.watchdog;
  const values = [board.updatedAt, watchdog.quietSince, watchdog.lastOwnerWakeAt, state?.lastActivityAt]
    .map(value => (value === undefined ? Number.NaN : Date.parse(value)))
    .filter(value => Number.isFinite(value));
  return values.length ? Math.max(...values) : Number.NaN;
}

/** Deterministic `messageId` of one heartbeat slot (a distinct prefix from todo nudges). */
export function heartbeatMessageId(sourceId: string, originSessionId: string, epoch: number, nudgeIndex: number): string {
  const digest = createHash('sha256')
    .update(['session-heartbeat', sourceId, originSessionId, String(epoch), String(nudgeIndex)].join('\n'))
    .digest('hex');
  return `async-todo-heartbeat:${digest}`;
}

/** The slot key of one heartbeat, namespaced apart from the todo watchdog's `${epoch}:${index}`. */
export function heartbeatSlotKey(epoch: number, nudgeIndex: number): string {
  return `h:${epoch}:${nudgeIndex}`;
}

/** Business-fact signature frozen at claim time for a heartbeat board (items must be empty). */
export function heartbeatSignature(board: HeartbeatBoard): string {
  return createHash('sha256')
    .update(['heartbeat', board.originSessionId, String(board.boardRevision)].join('\n'))
    .digest('hex');
}
