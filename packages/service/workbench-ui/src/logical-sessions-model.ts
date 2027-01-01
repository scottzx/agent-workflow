/**
 * Pure read-only view helpers for the unified logical-session tab (`#acp/telemetry?tab=logical`).
 * Keeps filtering, lookup, and shell-chain ordering verifiable without a DOM.
 */
import type { AcpLogicalSession, AcpLogicalSessionKind } from './types.js';

export type LogicalSessionKindFilter = 'all' | AcpLogicalSessionKind;

export interface LogicalSessionKindCounts {
    all: number;
    resident: number;
    a2a: number;
    user: number;
    human: number;
    rotated: number;
}

export interface LogicalSessionFilter {
    kind?: LogicalSessionKindFilter;
    rotatedOnly?: boolean;
    query?: string;
}

export interface LogicalShellTimelineItem {
    index: number;
    sessionId: string;
    host: string;
    boundAt: string;
    retiredAt?: string;
    archived: boolean;
    rotatedOutTo?: string;
    reason?: string;
    isCurrent: boolean;
    isRetired: boolean;
}

export function logicalKindCounts(sessions: readonly AcpLogicalSession[]): LogicalSessionKindCounts {
    const counts: LogicalSessionKindCounts = { all: sessions.length, resident: 0, a2a: 0, user: 0, human: 0, rotated: 0 };
    for (const session of sessions) {
        counts[session.kind] += 1;
        if (session.shells.length > 1) counts.rotated += 1;
    }
    return counts;
}

export function filterLogicalSessions(
    sessions: readonly AcpLogicalSession[],
    filter: LogicalSessionFilter = {},
): AcpLogicalSession[] {
    const kind = filter.kind ?? 'all';
    const rotatedOnly = Boolean(filter.rotatedOnly);
    const needle = (filter.query ?? '').trim().toLowerCase();
    return sessions.filter(session => {
        if (kind !== 'all' && session.kind !== kind) return false;
        if (rotatedOnly && session.shells.length <= 1) return false;
        if (!needle) return true;
        const fields: Array<string | undefined> = [
            session.logicalSessionId,
            session.kind,
            session.capabilities?.roleKind,
            session.capabilities?.roleId,
            session.capabilities?.homeCwd,
            session.a2a?.jobId,
            session.a2a?.originSessionId,
            session.a2a?.targetId,
            session.a2a?.role,
            session.a2a?.agentPreset,
            session.currentShell.sessionId,
            session.currentShell.host,
        ];
        for (const shell of session.shells) {
            fields.push(shell.sessionId, shell.host, shell.reason, shell.rotatedOutTo);
        }
        return fields.some(value => typeof value === 'string' && value.toLowerCase().includes(needle));
    });
}

export function findLogicalSessionForPhysicalId(
    sessions: readonly AcpLogicalSession[],
    sessionId: string | undefined,
): AcpLogicalSession | undefined {
    const needle = (sessionId ?? '').trim();
    if (!needle) return undefined;
    return sessions.find(session =>
        session.logicalSessionId === needle
        || session.currentShell.sessionId === needle
        || session.shells.some(shell => shell.sessionId === needle),
    );
}

export function orderedShellChain(session: AcpLogicalSession): LogicalShellTimelineItem[] {
    const currentId = session.currentShell.sessionId;
    return session.shells.map((shell, idx) => ({
        index: idx + 1,
        sessionId: shell.sessionId,
        host: shell.host,
        boundAt: shell.boundAt,
        ...(shell.retiredAt ? { retiredAt: shell.retiredAt } : {}),
        archived: shell.archived === true,
        ...(shell.rotatedOutTo ? { rotatedOutTo: shell.rotatedOutTo } : {}),
        ...(shell.reason ? { reason: shell.reason } : {}),
        isCurrent: shell.sessionId === currentId && !shell.retiredAt,
        isRetired: Boolean(shell.retiredAt) || shell.archived === true,
    }));
}
