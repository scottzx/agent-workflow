/**
 * Pure helpers for the step-level block-recovery actions, kept out of the components so they can be
 * unit-tested without rendering. The reset-session rule is the one that bit us: the page must never
 * fabricate an executor role for a block that has no recorded lost session, or it would reset (and
 * thereby clear) a perfectly healthy executor companion session.
 */
import type { AcpBlockedReason, AcpCompanionRole } from './types.js';

/** The block facts the reset-session rule depends on; both `AcpStepRecord` and `AcpApprovalStepGate` satisfy it. */
export interface BlockedSessionInfo {
    blockedReason?: AcpBlockedReason;
    blockedSessionRole?: AcpCompanionRole;
}

/**
 * Whether "approve reopening only the disconnected companion session" is legitimate for this step.
 * Only a genuine `session_lost` block that names the lost role qualifies; a bounce-limit or gate error,
 * or a block with no recorded role, has nothing to reopen.
 */
export function canResetBlockedSession(step: BlockedSessionInfo): boolean {
    return step.blockedReason === 'session_lost' && Boolean(step.blockedSessionRole);
}

/** The recover request body for reopening a lost session. The `role` is included only when the block
 * actually names a lost session — never defaulted to `'executor'`. */
export function buildResetSessionRequest(
    step: BlockedSessionInfo,
    note?: string
): { action: 'reset_session'; role?: AcpCompanionRole; note?: string } {
    const trimmed = note?.trim();
    return {
        action: 'reset_session',
        ...(step.blockedSessionRole ? { role: step.blockedSessionRole } : {}),
        ...(trimmed ? { note: trimmed } : {}),
    };
}
