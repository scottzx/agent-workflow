/**
 * Gateway-side adapter for the execution phase-1 session heartbeat (commit 39f5ef33).
 *
 * Execution owns the durable contract: `board.heartbeat = { config, state? }` and five `JobLedger`
 * methods ({@link HeartbeatLedgerPort}). This module adapts that contract at the gateway boundary so
 * the gateway can feature-detect it and stay a safe no-op until the execution methods are present.
 * It deliberately owns NO budget/quiet/circuit logic — those are the ledger's single source of truth
 * (`recordHeartbeatNudge` returns the seven outcomes). Gateway-only helpers here are the deterministic
 * delivery id and the window dedupe key.
 *
 * Scope (confirmed MVP semantics): the session heartbeat's ENABLE SWITCH is
 * `board.heartbeat.config.enabled`; the usual wake suppression still applies (healthy binding,
 * pushable FIFO head, no live job or human wait). A per-todo `wakePolicy.nudgeWhenIdle` belongs to the
 * todo-based watchdog and never suppresses a session heartbeat.
 */
import { createHash } from 'node:crypto';
import { heartbeatDedupeKey } from '../execution/async-todo.js';
import type {
  AsyncTodoHeartbeatConfig, AsyncTodoHeartbeatState, AsyncTodoHeartbeatView, ResolvedHeartbeatConfig,
} from '../execution/async-todo.js';

export type {
  AsyncTodoHeartbeatConfig, AsyncTodoHeartbeatState, AsyncTodoHeartbeatView, ResolvedHeartbeatConfig,
};

/** The seven outcomes of the ledger's authoritative heartbeat claim. */
export type HeartbeatNudgeOutcome =
  'recorded' | 'duplicate' | 'throttled' | 'budget_exhausted' | 'disabled' | 'stale' | 'conflict';

/**
 * The DURABLE API the gateway expects from execution phase 1. Signatures mirror the actual exports;
 * the adapter exists only to feature-detect the contract and to keep gateway imports narrow.
 */
export interface HeartbeatLedgerPort {
  configureHeartbeat(originSessionId: string, config: AsyncTodoHeartbeatConfig, at: string): AsyncTodoHeartbeatView;
  getHeartbeatState(originSessionId: string): AsyncTodoHeartbeatView;
  recordHeartbeatNudge(originSessionId: string, input: {
    now: string; dedupeKey?: string; expectedWindowStart?: string;
  }): { outcome: HeartbeatNudgeOutcome; view: AsyncTodoHeartbeatView };
  openHeartbeatCircuit(originSessionId: string): boolean;
  resetHeartbeatWindow(originSessionId: string, at: string): boolean;
}

const HEARTBEAT_PORT_METHODS: readonly (keyof HeartbeatLedgerPort)[] = [
  'configureHeartbeat', 'getHeartbeatState', 'recordHeartbeatNudge',
  'openHeartbeatCircuit', 'resetHeartbeatWindow',
];

/** Feature-detect the phase-1 contract. A partial implementation is refused (fail closed). */
export function resolveHeartbeatPort(ledger: unknown): HeartbeatLedgerPort | undefined {
  if (ledger === null || typeof ledger !== 'object') return undefined;
  const candidate = ledger as Record<string, unknown>;
  if (!HEARTBEAT_PORT_METHODS.every(name => typeof candidate[name] === 'function')) return undefined;
  return candidate as unknown as HeartbeatLedgerPort;
}

/** The stable dedupe key of one idle-heartbeat window, using execution's own key function. */
export function heartbeatWindowDedupeKey(windowStart: string): string {
  return heartbeatDedupeKey('idle', windowStart);
}

/**
 * Deterministic `messageId` of one heartbeat wake. Every input is a persisted fact (source, origin,
 * window start, dedupe key), so a crash/restart replays the same id instead of inventing a duplicate.
 * Distinct prefix from the todo watchdog's `async-todo:` ids.
 */
export function heartbeatMessageId(sourceId: string, originSessionId: string, dedupeKey: string): string {
  const digest = createHash('sha256')
    .update(['session-heartbeat', sourceId, originSessionId, dedupeKey].join('\n'))
    .digest('hex');
  return `async-todo-heartbeat:${digest}`;
}
