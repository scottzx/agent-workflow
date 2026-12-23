/**
 * P1-6 ticket_submit nudge budget — independent from async-todo idle watchdog (`watchdog.nudgeSlots`).
 */
import { createHash } from 'node:crypto';
import type { Ticket } from './ticket.js';
import { TicketError } from './ticket.js';

export const TICKET_NUDGE_KIND = 'ticket_submit' as const;

export interface TicketNudgeSlot {
  revision: number;
  submissionId: string;
  generatedAt: string;
  textSha256: string;
  messageId?: string;
}

/** Durable per-ticket nudge state; never reuses async-todo `watchdog.epoch/nudgesInEpoch`. */
export interface TicketNudgeState {
  epoch: number;
  nudgesInEpoch: number;
  lastNudgeAt?: string;
  lastSignature?: string;
  nudgeSlots: Record<string, TicketNudgeSlot>;
  circuitOpen?: boolean;
}

export interface TicketNudgeClaimInput {
  ticketId: string;
  submissionId: string;
  revision: number;
  text: string;
  maxNudges: number;
  nowIso?: string;
}

export interface TicketNudgeClaimResult {
  claimed: boolean;
  replayed?: boolean;
  conflict?: boolean;
  messageId?: string;
  reason?: string;
}

function textSha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function ticketNudgeSlotKey(submissionId: string, revision: number): string {
  return `${TICKET_NUDGE_KIND}:${submissionId}:${revision}`;
}

export function ticketNudgeMessageId(ticketId: string, submissionId: string, revision: number, text: string): string {
  return `ticket-nudge:${ticketId}:${submissionId}:r${revision}:${textSha256(text).slice(0, 16)}`;
}

export function ensureTicketNudgeState(ticket: Ticket): TicketNudgeState {
  ticket.ticketNudge ??= { epoch: 1, nudgesInEpoch: 0, nudgeSlots: {} };
  return ticket.ticketNudge;
}

/**
 * Claim one owner nudge slot. Same key + same text → no-op replay; same key + different text → conflict
 * (opens circuit). Budget is scoped to `ticketNudge` only.
 */
export function claimTicketNudgeSlot(ticket: Ticket, input: TicketNudgeClaimInput): TicketNudgeClaimResult {
  const state = ensureTicketNudgeState(ticket);
  if (state.circuitOpen) return { claimed: false, reason: 'circuit_open' };
  if (state.nudgesInEpoch >= input.maxNudges) return { claimed: false, reason: 'budget_exhausted' };
  const slotKey = ticketNudgeSlotKey(input.submissionId, input.revision);
  const digest = textSha256(input.text);
  const existing = state.nudgeSlots[slotKey];
  if (existing) {
    if (existing.textSha256 === digest) {
      return { claimed: false, replayed: true, messageId: existing.messageId, reason: 'already_sent' };
    }
    state.circuitOpen = true;
    throw new TicketError('ticket nudge slot content conflict', 'conflict');
  }
  const nowIso = input.nowIso ?? new Date().toISOString();
  const messageId = ticketNudgeMessageId(input.ticketId, input.submissionId, input.revision, input.text);
  state.nudgeSlots[slotKey] = { revision: input.revision, submissionId: input.submissionId, generatedAt: nowIso, textSha256: digest, messageId };
  state.nudgesInEpoch += 1;
  state.lastNudgeAt = nowIso;
  state.lastSignature = `${input.revision}:${digest.slice(0, 12)}`;
  return { claimed: true, messageId };
}
