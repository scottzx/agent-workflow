/**
 * Pure presentation logic for the read-only telemetry panel (PR-T3).
 *
 * The gateway owns every measurement: this module only decides how to *show* what it projected. Keeping
 * the decisions here (instead of inside the .tsx views) is what lets the Node test program check them
 * without a DOM, and it is also the one place that guarantees the panel never turns "the host reported
 * nothing" into a displayed `0`.
 */
import type {
    AcpSessionRoleProfile,
    AcpSessionSpectrumEntry,
    AcpTopologyEdgeKind,
    AcpTraceShape,
    AcpTraceSummary,
} from './types.js';

/**
 * The five-segment timing breakdown of one attempt, in display order.
 *
 * PR-T1's clock has six segments; `queue` and `execution` are the two that describe the executor's own
 * turn, and `humanWait` is *inside* the working window (it is subtracted from `executionMs`, so it is
 * shown beside it rather than as a sixth bar). `notice` covers delivery and ack of the return hop.
 */
export type TimingSegmentKey = 'queue' | 'execution' | 'humanWait' | 'noticeDelivery' | 'noticeAck';

export interface TimingSegment {
    key: TimingSegmentKey;
    ms?: number;
}

/** Ordered, non-negative segments. A missing anchor stays `undefined` so the view can print an em dash. */
export function timingSegments(durations: {
    queueMs?: number;
    executionMs?: number;
    humanWaitMs?: number;
    noticeDeliveryMs?: number;
    noticeAckMs?: number;
}): TimingSegment[] {
    const clean = (value: number | undefined): number | undefined =>
        value === undefined || !Number.isFinite(value) ? undefined : Math.max(0, Math.round(value));
    return [
        { key: 'queue', ms: clean(durations.queueMs) },
        { key: 'execution', ms: clean(durations.executionMs) },
        { key: 'humanWait', ms: clean(durations.humanWaitMs) },
        { key: 'noticeDelivery', ms: clean(durations.noticeDeliveryMs) },
        { key: 'noticeAck', ms: clean(durations.noticeAckMs) },
    ];
}

/**
 * Share of each measured segment, for a proportional bar.
 *
 * A segment with no anchor contributes nothing to the denominator AND gets no width, so an unmeasured
 * segment can never be rendered as a zero-width-but-real slice. When nothing is measured every share
 * is 0 and the caller shows the empty state instead of a bar.
 */
export function timingShares(segments: readonly TimingSegment[]): Array<{ key: TimingSegmentKey; share: number }> {
    const total = segments.reduce((sum, segment) => sum + (segment.ms ?? 0), 0);
    return segments.map(segment => ({ key: segment.key, share: total > 0 && segment.ms !== undefined ? segment.ms / total : 0 }));
}

/**
 * The "self work vs routed out" split of one session, as two shares that always sum to 1.
 *
 * `routerRatio` is the gateway's coordination share; `selfShare` is its complement. A session with no
 * routing at all is `{ routerRatio: 0, selfShare: 1 }` — the F5 boundary, kept visible instead of
 * hidden behind a conditional.
 */
export function routerSplit(profile: { routerRatio: number }): { routerRatio: number; selfShare: number } {
    const ratio = Number.isFinite(profile.routerRatio) ? Math.min(1, Math.max(0, profile.routerRatio)) : 0;
    return { routerRatio: ratio, selfShare: 1 - ratio };
}

/** Human wording for a coordination share; used by the badge and the tooltip. */
export function routerRatioLabel(ratio: number, language = 'zh-CN'): string {
    const text = (zh: string, en: string) => (language === 'zh-CN' ? zh : en);
    const value = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
    if (value === 0) return text('不路由（自己干）', 'No routing (does its own work)');
    if (value === 1) return text('纯路由协调', 'Pure routing coordinator');
    return text('自干与路由混合', 'Mixes own work and routing');
}

/** Shape labels: what the topology actually looked like, in the operator's words. */
export function shapeLabel(shape: AcpTraceShape, language = 'zh-CN'): string {
    const text = (zh: string, en: string) => (language === 'zh-CN' ? zh : en);
    const labels: Record<AcpTraceShape, [string, string]> = {
        single_hop: ['单跳', 'Single hop'],
        sequential: ['顺序链', 'Sequential chain'],
        parallel_fanout: ['并行分发', 'Parallel fan-out'],
        rework_loop: ['打回重做', 'Rework loop'],
        hybrid_dag: ['混合有向图', 'Hybrid DAG'],
    };
    return text(...(labels[shape] ?? [shape, shape]));
}

/** Edge kinds: the six causal hops PR-T1 records. */
export function edgeKindLabel(kind: AcpTopologyEdgeKind, language = 'zh-CN'): string {
    const text = (zh: string, en: string) => (language === 'zh-CN' ? zh : en);
    const labels: Record<AcpTopologyEdgeKind, [string, string]> = {
        decompose: ['任务拆解', 'Decomposition'],
        return_to_router: ['回到协调者', 'Return to router'],
        reroute: ['改派', 'Re-route'],
        handoff: ['交接', 'Handoff'],
        cross_session_msg: ['跨会话消息', 'Cross-session message'],
        review_of: ['审查', 'Review of'],
    };
    return text(...(labels[kind] ?? [kind, kind]));
}

/** Confidence is a data-provenance fact, not a quality judgement: say which one it is. */
export function confidenceLabel(confidence: 'explicit' | 'inferred', language = 'zh-CN'): string {
    return language === 'zh-CN'
        ? confidence === 'explicit' ? '显式声明' : '推导'
        : confidence === 'explicit' ? 'Declared' : 'Inferred';
}

/** Segment labels for the timing bar and the breakdown list. */
export function timingSegmentLabel(key: TimingSegmentKey, language = 'zh-CN'): string {
    const text = (zh: string, en: string) => (language === 'zh-CN' ? zh : en);
    const labels: Record<TimingSegmentKey, [string, string]> = {
        queue: ['排队', 'Queued'],
        execution: ['执行', 'Executing'],
        humanWait: ['等人（已从执行扣除）', 'Waiting on a person (excluded from execution)'],
        noticeDelivery: ['回执送达', 'Notice delivered'],
        noticeAck: ['回执确认', 'Notice acked'],
    };
    return text(...labels[key]);
}

/**
 * Money formatting with nanodollar precision (PR-T2 stores 9 decimals).
 *
 * `undefined` renders as an em dash, never `$0.00`: "the host priced nothing" and "it cost nothing" are
 * different statements and the panel must not merge them.
 */
export function formatUsd(value: number | undefined): string {
    if (value === undefined || !Number.isFinite(value)) return '—';
    const digits = value !== 0 && Math.abs(value) < 0.01 ? 6 : 4;
    return `$${value.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '')}`;
}

/** Token counts use the page's locale grouping; `0` is a real measured zero and prints as `0`. */
export function formatTokens(value: number | undefined): string {
    if (value === undefined || !Number.isFinite(value)) return '—';
    return Math.round(value).toLocaleString();
}

/** A ratio keeps three decimals so two adjacent traces stay distinguishable. */
export function formatRatio(value: number | undefined): string {
    if (value === undefined || !Number.isFinite(value)) return '—';
    return value.toFixed(3);
}

/**
 * Duration in the unit a human reads fastest: sub-second stays in ms, then s, then m.
 *
 * `undefined` is an em dash. A real `0` prints `0 ms` — the gateway only reports 0 when it measured one.
 */
export function formatMs(value: number | undefined, language = 'zh-CN'): string {
    const text = (zh: string, en: string) => (language === 'zh-CN' ? zh : en);
    if (value === undefined || !Number.isFinite(value)) return '—';
    const ms = Math.max(0, Math.round(value));
    if (ms < 1000) return `${ms} ms`;
    const seconds = ms / 1000;
    if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
    const minutes = Math.floor(seconds / 60);
    const rest = Math.round(seconds % 60);
    return text(`${minutes} 分 ${rest} 秒`, `${minutes} min ${rest} s`);
}

/**
 * `costSpeedup` is **USD per millisecond**, so it is read as money density, not as a multiplier.
 * Showing "USD/s" keeps the number human-scaled while stating the unit it really has.
 */
export function formatCostSpeedup(value: number | undefined): string {
    if (value === undefined || !Number.isFinite(value)) return '—';
    return `${formatUsd(value * 1000)}/s`;
}

/**
 * One filter value for the trace list. The list is small (the gateway caps how many traces it
 * projects), so filtering happens on what was already fetched — no extra request per keystroke.
 */
export interface TraceFilter {
    shape?: AcpTraceShape | 'all';
    /** Matches the traceId, or any job id the caller already knows belongs to it. */
    query?: string;
    /** Only traces with an open round. */
    openOnly?: boolean;
}

export function filterTraces(traces: readonly AcpTraceSummary[], filter: TraceFilter): AcpTraceSummary[] {
    const needle = (filter.query ?? '').trim().toLowerCase();
    return traces.filter(trace => {
        if (filter.shape && filter.shape !== 'all' && trace.shape !== filter.shape) return false;
        if (filter.openOnly && trace.openAttempts === 0) return false;
        if (!needle) return true;
        return trace.traceId.toLowerCase().includes(needle);
    });
}

/** Counts per shape, for the filter bar. Every known shape is present so the bar never jumps. */
export function shapeCounts(traces: readonly AcpTraceSummary[]): Record<AcpTraceShape, number> {
    const counts: Record<AcpTraceShape, number> = { single_hop: 0, sequential: 0, parallel_fanout: 0, rework_loop: 0, hybrid_dag: 0 };
    for (const trace of traces) counts[trace.shape] += 1;
    return counts;
}

/**
 * A session row is "coordination-heavy" when most of its work happened elsewhere.
 *
 * The threshold is deliberately a named constant: the panel colours by this rule, and a test asserts the
 * boundary rather than trusting a magic number embedded in JSX.
 */
export const ROUTER_HEAVY_THRESHOLD = 0.5;

export function routerTone(ratio: number): 'none' | 'mixed' | 'heavy' | 'pure' {
    const value = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
    if (value === 0) return 'none';
    if (value === 1) return 'pure';
    return value >= ROUTER_HEAVY_THRESHOLD ? 'heavy' : 'mixed';
}

/**
 * The self-vs-routed breakdown of one session, in milliseconds.
 *
 * `delegatedMs` is the execution time of the attempts it caused to run elsewhere; `executedMs` is its
 * own. Neither is derived from `routerRatio`, so the bar and the badge can be cross-checked by eye.
 */
export function sessionSplit(profile: Pick<AcpSessionRoleProfile, 'executedMs' | 'delegatedMs' | 'executedAttempts' | 'routedOutCount'>) {
    const executed = Math.max(0, profile.executedMs);
    const delegated = Math.max(0, profile.delegatedMs);
    const total = executed + delegated;
    return {
        executedMs: executed,
        delegatedMs: delegated,
        /** 0 when nothing ran at all: the caller shows the empty state instead of a full bar. */
        executedShare: total > 0 ? executed / total : 0,
        delegatedShare: total > 0 ? delegated / total : 0,
        executedAttempts: Math.max(0, profile.executedAttempts),
        routedOutCount: Math.max(0, profile.routedOutCount),
    };
}

/**
 * Which side of a spectrum entry the page should highlight first: a pure coordinator has no executed
 * work to show, a leaf executor has no routed work. Keeps the detail copy honest.
 */
export function spectrumEntryKind(entry: Pick<AcpSessionSpectrumEntry, 'executedAttempts' | 'routedOutCount'>, language = 'zh-CN'): string {
    const text = (zh: string, en: string) => (language === 'zh-CN' ? zh : en);
    if (entry.executedAttempts === 0 && entry.routedOutCount === 0) return text('仅出现在因果边中', 'Only appears in causal edges');
    if (entry.executedAttempts === 0) return text('纯协调者', 'Pure coordinator');
    if (entry.routedOutCount === 0) return text('执行者', 'Executor');
    return text('协调 + 执行', 'Coordinator and executor');
}

/**
 * Trace rows are already newest-first from the gateway; this re-sort exists for the filtered view so a
 * shape filter cannot silently reorder them by array index.
 */
export function sortTraceSummaries(traces: readonly AcpTraceSummary[]): AcpTraceSummary[] {
    const at = (trace: AcpTraceSummary): number => {
        for (const value of [trace.endedAt, trace.lastEdgeAt, trace.startedAt]) {
            const parsed = value === undefined ? Number.NaN : Date.parse(value);
            if (Number.isFinite(parsed)) return parsed;
        }
        return Number.NEGATIVE_INFINITY;
    };
    return [...traces].sort((a, b) => at(b) - at(a) || a.traceId.localeCompare(b.traceId));
}
