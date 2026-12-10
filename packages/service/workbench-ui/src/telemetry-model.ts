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
    AcpSessionTimeline,
    AcpTimelineJob,
    AcpTimelineTurn,
    AcpTopologyEdgeKind,
    AcpTraceShape,
    AcpTraceSummary,
    AcpTraceTopology,
} from './types.js';

/**
 * The five-segment timing breakdown of one attempt, in display order.
 *
 * `computeAttemptDurations` returns six fields; `totalMs` is the whole span, not a segment, so it is
 * deliberately not one of these five. `queue` and `execution` describe the executor's own turn,
 * `humanWait` is *inside* the working window (it is already subtracted from `executionMs`, so it is
 * shown beside that segment as an annotation, not stacked into the same bar), and the return hop has
 * TWO separate segments: `noticeDelivery` (terminal → delivered) and `noticeAck` (delivered → acked).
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
    if (value === 0) return text('全亲自执行', 'All own work');
    if (value === 1) return text('纯派发协调', 'Pure coordinator');
    return text('执行与派发混合', 'Mixes own work and delegation');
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
    /** Matches the trace title, workspace label, coordinator session title or the traceId. */
    query?: string;
    /** Only traces with an open round. */
    openOnly?: boolean;
    /** Group to show; `UNASSIGNED_WORKSPACE` selects traces with no resolved workspace. */
    workspace?: string;
}

/** Group label for traces whose workspace could not be resolved. */
export const UNASSIGNED_WORKSPACE = '未归属';

/**
 * The identity a trace's workspace for GROUPING: prefer the concrete `workspacePath` (two directories
 * named `build` under different roots are DIFFERENT workspaces), then the label, then unassigned.
 */
export function workspaceGroupKey(trace: Pick<AcpTraceSummary, 'workspaceLabel' | 'workspacePath'>): string {
    if (trace.workspacePath && trace.workspacePath.trim().length > 0) return trace.workspacePath;
    if (trace.workspaceLabel && trace.workspaceLabel.trim().length > 0) return `label:${trace.workspaceLabel}`;
    return UNASSIGNED_WORKSPACE;
}

/** The DISPLAY label a trace belongs to: its resolved workspace label, or {@link UNASSIGNED_WORKSPACE}. */
export function traceWorkspaceLabel(trace: Pick<AcpTraceSummary, 'workspaceLabel' | 'workspacePath'>): string {
    if (trace.workspaceLabel && trace.workspaceLabel.trim().length > 0) return trace.workspaceLabel;
    return UNASSIGNED_WORKSPACE;
}

/** A short, readable form of a full `traceId` (used only as a secondary label / fallback title). */
export function shortTraceId(traceId: string): string {
    const bare = traceId.startsWith('trace-') ? traceId.slice('trace-'.length) : traceId;
    return bare.length > 10 ? `${bare.slice(0, 8)}…` : bare;
}

/** The main display title of a trace: its title, else the coordinator session title, else the traceId. */
export function traceDisplayTitle(trace: Pick<AcpTraceSummary, 'traceId' | 'title' | 'coordinatorSessionTitle'>): string {
    return trace.title || trace.coordinatorSessionTitle || trace.traceId;
}

/** Like {@link traceDisplayTitle} but the final fallback is a SHORT traceId (for compact cards). */
export function traceShortTitle(trace: Pick<AcpTraceSummary, 'traceId' | 'title' | 'coordinatorSessionTitle'>): string {
    return trace.title || trace.coordinatorSessionTitle || shortTraceId(trace.traceId);
}

function includesToken(haystack: string | undefined, needle: string): boolean {
    return typeof haystack === 'string' && haystack.length > 0 && haystack.toLowerCase().includes(needle);
}

export function filterTraces(traces: readonly AcpTraceSummary[], filter: TraceFilter): AcpTraceSummary[] {
    const needle = (filter.query ?? '').trim().toLowerCase();
    const workspaceFilter = filter.workspace;
    return traces.filter(trace => {
        if (filter.shape && filter.shape !== 'all' && trace.shape !== filter.shape) return false;
        if (filter.openOnly && trace.openAttempts === 0) return false;
        if (workspaceFilter !== undefined && workspaceFilter !== '' && workspaceGroupKey(trace) !== workspaceFilter) return false;
        if (!needle) return true;
        return includesToken(trace.traceId, needle)
            || includesToken(trace.title, needle)
            || includesToken(trace.workspaceLabel, needle)
            || includesToken(trace.coordinatorSessionTitle, needle);
    });
}

/** A group of traces that share one workspace, keyed by its concrete path (S1). */
export interface WorkspaceGroup {
    /** Stable group key: the workspace path, else `label:<label>`, else {@link UNASSIGNED_WORKSPACE}. */
    key: string;
    /** The display label (`workspaceLabel`, or {@link UNASSIGNED_WORKSPACE}). */
    label: string;
    /** The full workspace path, when any trace in the group resolved one. */
    workspacePath?: string;
    traces: AcpTraceSummary[];
}

function traceActivityMs(trace: AcpTraceSummary): number {
    for (const value of [trace.endedAt, trace.lastEdgeAt, trace.startedAt]) {
        const parsed = value === undefined ? Number.NaN : Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return Number.NEGATIVE_INFINITY;
}

function compareTraceDesc(a: AcpTraceSummary, b: AcpTraceSummary): number {
    const byActivity = traceActivityMs(b) - traceActivityMs(a);
    return byActivity || (a.traceId < b.traceId ? -1 : a.traceId > b.traceId ? 1 : 0);
}

/**
 * Group traces by workspace, newest activity first. Groups sort by the most recent trace inside them, so
 * the workspace filter capsules read "most recently active first"; within a group traces stay in recency
 * order too. Grouping is by concrete `workspacePath` (S1) so identically-named dirs under different roots
 * never merge; traces whose workspace could not be resolved fall back to label / unassigned.
 */
export function groupTracesByWorkspace(traces: readonly AcpTraceSummary[]): WorkspaceGroup[] {
    const byKey = new Map<string, AcpTraceSummary[]>();
    for (const trace of traces) {
        const key = workspaceGroupKey(trace);
        const list = byKey.get(key) ?? [];
        list.push(trace);
        byKey.set(key, list);
    }
    const groups: WorkspaceGroup[] = [...byKey.entries()].map(([key, list]) => ({
        key,
        label: traceWorkspaceLabel(list[0]!),
        workspacePath: list.find(t => t.workspacePath)?.workspacePath,
        traces: list.sort(compareTraceDesc),
    }));
    // Newest member first — the SAME order the capsules are shown in.
    groups.sort((a, b) => traceActivityMs(b.traces[0]!) - traceActivityMs(a.traces[0]!)
        || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
    return groups;
}

/** One workspace "capsule" in the filter bar. `key` is what a filter matches; `label` is what renders. */
export interface WorkspaceFilterOption {
    key: string;
    label: string;
    count: number;
}

/**
 * The ordered list of workspace "capsules" for the filter bar: each distinct workspace (newest active
 * first), carrying its display label and its trace count. The caller prepends the "全部工作空间" option.
 */
export function traceWorkspaceFilterOptions(traces: readonly AcpTraceSummary[]): WorkspaceFilterOption[] {
    const groups = groupTracesByWorkspace(traces);
    return groups.map(group => ({ key: group.key, label: group.label, count: group.traces.length }));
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


// -------------------------------------------------------------------------------------------------
// 2D DAG layout (PR-T4)
//
// The panel used to show a trace as two flat lists: job cards, then a list of edges. That is faithful
// but unreadable — "which task caused which" had to be reconstructed by hand from `from`/`to` ids. This
// section turns the SAME projection into geometry. It measures nothing: every number it consumes comes
// from `nodes`, `edges` and `concurrencyGroups`, and every number it produces is a pixel coordinate.
//
// Two properties matter more than prettiness:
//   1. DETERMINISM. The same trace must always produce the same picture, or a screenshot of a bug
//      cannot be compared with a later one. So no `Date.now()`, no `Math.random()`, and every sort has
//      a total tiebreak on an id.
//   2. NO INVENTED STRUCTURE. A node with no edges is placed in layer 0 and left there; an edge whose
//      endpoint is not in this trace is DROPPED (and counted), never drawn to a made-up position.
// -------------------------------------------------------------------------------------------------

/** Geometry of one task box. All values are CSS pixels inside the returned `viewBox`. */
export interface TraceDagNode {
    jobId: string;
    /**
     * What this box is:
     *   - `job` — a real ledger task;
     *   - `coordinator` — the synthetic "总管 PM" root that stands for the coordinating session
     *     itself, so a parallel fan-out reads as "one coordinator dispatched these two" instead of
     *     two boxes floating with no upstream (PR-T5);
     *   - `peer_session` — a lightweight collaborator session that exchanged a `cross_session_msg`
     *     with a task or with the coordinator (PR-T6). It is a session, not a ledger job.
     */
    nodeKind: 'job' | 'coordinator' | 'peer_session';
    /** Display title, already clipped by the caller; the raw id stays available for a tooltip. */
    label: string;
    /**
     * The session this synthetic box stands for (`coordinator` / `peer_session`). Absent on job
     * boxes: a job's session is `originSessionId` on the ledger node, which this layout does not own.
     */
    sessionId?: string;
    /** A second, smaller line for the coordinator box (`PM / 协调者`); absent on job boxes. */
    subtitle?: string;
    /** Topological depth, 0 = the root side. Left → right. */
    layer: number;
    /** Row inside the layer. Parallel siblings get consecutive rows, never the same one. */
    row: number;
    x: number;
    y: number;
    width: number;
    height: number;
    status: string;
    attempts: number;
    /** Concurrency groups this task belongs to, in stable key order. */
    groups: string[];
}

/** One drawn hop. `path` is a ready-to-render SVG path; the caller only picks a class from `tone`. */
export interface TraceDagEdge {
    edgeId: string;
    kind: AcpTopologyEdgeKind;
    confidence: 'explicit' | 'inferred';
    fromJobId?: string;
    toJobId?: string;
    path: string;
    labelX: number;
    labelY: number;
    latencyMs?: number;
    /** A task that routed back into itself (a rework round): drawn as an arc above the box. */
    selfLoop: boolean;
    /** A hop that points left (a return/reroute): drawn as a curve under the row, not a straight line. */
    backward: boolean;
    /** CSS class suffix; one per edge kind so the palette is data-driven, not hard-coded in JSX. */
    tone: string;
    dashed: boolean;
}

/** The background band behind one concurrency group: the visual statement of "these ran together". */
export interface TraceDagBand {
    key: string;
    scope: 'origin' | 'parent';
    jobIds: string[];
    x: number;
    y: number;
    width: number;
    height: number;
    maxConcurrency: number;
}

export interface TraceDagLayout {
    /** viewBox size. Zero-width/height with `empty: true` when there is nothing to draw. */
    width: number;
    height: number;
    nodes: TraceDagNode[];
    edges: TraceDagEdge[];
    bands: TraceDagBand[];
    /** How many depth columns the layout used. */
    layers: number;
    /** Edges whose `from`/`to` job is not in this trace. Counted so the panel can say so honestly. */
    droppedEdges: number;
    /** True when the trace has no node at all: the caller renders its empty state, not an empty SVG. */
    empty: boolean;
    /**
     * The coordinating session whose synthetic root box was added, when one was (PR-T5). Absent when
     * the trace has no coordinator to draw — a single session that both dispatched and executed.
     */
    coordinatorSessionId?: string;
    /** Job ids the coordinator root dispatched (the formerly dangling roots), in stable order. */
    coordinatorDispatchIds: string[];
}

/**
 * A code-point comparison: `a < b ? -1 : a > b ? 1 : 0`.
 *
 * `String.prototype.localeCompare` is the wrong tool for a LAYOUT sort. It is locale- and
 * ICU-version-dependent, so the same trace could order two nodes differently on two machines (or after a
 * Node upgrade with a different default collation) and the picture would silently change shape. Every
 * sort in this module only needs a TOTAL, stable order on ids — not a human-collation order — so the raw
 * code-point comparison is what makes the layout byte-identical everywhere.
 */
function compareCodePoints(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

/** Fixed box metrics. Named constants so the CSS and the layout cannot drift apart silently. */
export const DAG_NODE_WIDTH = 176;
export const DAG_NODE_HEIGHT = 62;
export const DAG_GAP_X = 72;
export const DAG_GAP_Y = 20;
export const DAG_PADDING = 26;
/**
 * Horizontal room a node's label may use, in CSS pixels: the box width minus the 10px inset on both
 * sides. The label is drawn at `x + 10` with no wrapping, so anything wider than this overflows the
 * rounded rect and collides with the next column.
 */
export const DAG_NODE_LABEL_WIDTH = DAG_NODE_WIDTH - 20;
/** The label's font size in `app.css` (`.acp-telemetry-dag-node-label`). Widths are expressed in em. */
export const DAG_NODE_LABEL_FONT_PX = 12;
/** Same, expressed in em: the budget a label may occupy at `DAG_NODE_LABEL_FONT_PX`. */
export const DAG_NODE_LABEL_MAX_EM = DAG_NODE_LABEL_WIDTH / DAG_NODE_LABEL_FONT_PX;
/**
 * Reserved horizontal room (in em of the label font) that a node's RIGHT-side caption badge (`PM` /
 * `MSG`) occupies. A node that renders such a badge must shrink its label budget by this much, or the
 * label's ellipsis would run under the pill. Conservative: over-reserving only shortens the label.
 */
export const DAG_NODE_BADGE_EM = 4;
/** Minimum Y (px) the top of any forward-spanning message arc may reach, incl. its label & stroke. */
export const TOP_ARC_MIN_Y = 18;
/** Extra room above the first row for self-loop arcs, which are drawn outside their box. */
const DAG_LOOP_LIFT = 22;
const DAG_BAND_PAD = 9;
/** Extra room above a band's members so the band's own caption never lands on a node. */
const DAG_BAND_CAPTION = 15;

/** The class suffix for one edge kind. The six kinds stay visually distinct in both themes. */
export function dagEdgeTone(kind: AcpTopologyEdgeKind): string {
    switch (kind) {
        case 'decompose': return 'decompose';
        case 'review_of': return 'review';
        case 'reroute': return 'reroute';
        case 'handoff': return 'handoff';
        case 'return_to_router': return 'return';
        case 'cross_session_msg': return 'message';
        default: return 'other';
    }
}

/**
 * Longest-path depth for every node, left → right.
 *
 * The input is a real ledger graph, so a cycle is a legal, expected shape: a `reroute` can point back at
 * an earlier task, and a `rework_loop` points at its own source. Two naive approaches both fail here and
 * both were rejected during development:
 *
 *   - Relaxing over every edge never converges on a cycle; each pass adds a column.
 *   - Removing back-edges with a depth-first search makes the columns depend on which node the search
 *     happened to start at, which put a trace's root in the middle of its own picture.
 *
 * So depth is taken from a MAXIMAL ACYCLIC SUBSET chosen in a canonical order: edges are considered
 * forward-kind first (`decompose` / `review_of` / `handoff` / `cross_session_msg` — in this edge model
 * work always moves outward along those), then `reroute`, then `return_to_router`. An edge is kept
 * unless it would close a cycle, which is checked with a union-find. The result is deterministic, always
 * finite, and — the property that matters for a reader — a root stays on the left even when the graph
 * loops back into it. Rejected edges are still drawn as backward curves; they just do not define depth.
 */
const DAG_FORWARD_KINDS: ReadonlySet<AcpTopologyEdgeKind> = new Set(['decompose', 'review_of', 'handoff', 'cross_session_msg']);
const dagEdgePriority = (kind: AcpTopologyEdgeKind): number =>
    DAG_FORWARD_KINDS.has(kind) ? 0 : kind === 'reroute' ? 1 : 2;

function dagDepths(jobIds: readonly string[], edges: readonly { from?: string; to?: string; kind: AcpTopologyEdgeKind; edgeId: string }[]): Map<string, number> {
    const order = [...jobIds].sort(compareCodePoints);
    const known = new Set(order);
    const candidates = edges
        .filter(edge => edge.from !== undefined && edge.to !== undefined && edge.from !== edge.to
            && known.has(edge.from) && known.has(edge.to))
        .sort((a, b) => dagEdgePriority(a.kind) - dagEdgePriority(b.kind)
            || compareCodePoints(a.from!, b.from!) || compareCodePoints(a.to!, b.to!) || compareCodePoints(a.edgeId, b.edgeId));

    // Union-find over the job ids: an edge whose endpoints are already connected would close a cycle.
    const parent = new Map<string, string>(order.map(jobId => [jobId, jobId]));
    const find = (jobId: string): string => {
        let root = jobId;
        while (parent.get(root) !== root) root = parent.get(root)!;
        // Path compression, so a long chain of accepted hops stays cheap.
        let cursor = jobId;
        while (parent.get(cursor) !== root) { const next = parent.get(cursor)!; parent.set(cursor, root); cursor = next; }
        return root;
    };
    const kept: Array<{ from: string; to: string }> = [];
    for (const edge of candidates) {
        const a = find(edge.from!), b = find(edge.to!);
        if (a === b) continue;
        parent.set(a, b);
        kept.push({ from: edge.from!, to: edge.to! });
    }

    const out = new Map<string, string[]>(order.map(jobId => [jobId, []]));
    for (const edge of kept) out.get(edge.from)!.push(edge.to);
    for (const targets of out.values()) targets.sort(compareCodePoints);
    const depth = new Map<string, number>(order.map(jobId => [jobId, 0]));
    // Relaxation over an acyclic set always converges; `order.length` passes is a safe, finite bound.
    for (let pass = 0; pass < order.length; pass += 1) {
        let changed = false;
        for (const jobId of order) {
            for (const next of out.get(jobId)!) {
                const candidate = (depth.get(jobId) ?? 0) + 1;
                if (candidate > (depth.get(next) ?? 0)) { depth.set(next, candidate); changed = true; }
            }
        }
        if (!changed) break;
    }
    return depth;
}

/**
 * Approximate display width of one code point, in em of the label's font.
 *
 * A real measurement needs a DOM and a font, and neither exists in the Node test program that checks this
 * layout. So the layout uses a deliberately PESSIMISTIC estimate: a CJK / full-width glyph is charged a
 * full em (its actual advance is ~1em in every UI font), and ASCII / half-width text is charged 0.55em,
 * which is wider than a proportional UI font renders lowercase but narrower than the widest capitals.
 * Over-estimating is the safe direction: the label ends up slightly short of the box edge, never past it.
 */
function glyphEm(codePoint: number): number {
    // CJK ideographs, kana, Hangul, full-width forms, CJK punctuation and the wide emoji blocks.
    const wide = (codePoint >= 0x1100 && codePoint <= 0x115F)   // Hangul Jamo
        || (codePoint >= 0x2E80 && codePoint <= 0x303E)         // CJK radicals, punctuation
        || (codePoint >= 0x3041 && codePoint <= 0x33FF)         // kana, CJK compatibility
        || (codePoint >= 0x3400 && codePoint <= 0x4DBF)         // CJK extension A
        || (codePoint >= 0x4E00 && codePoint <= 0x9FFF)         // CJK unified ideographs
        || (codePoint >= 0xA000 && codePoint <= 0xA4CF)         // Yi
        || (codePoint >= 0xAC00 && codePoint <= 0xD7A3)         // Hangul syllables
        || (codePoint >= 0xF900 && codePoint <= 0xFAFF)         // CJK compatibility ideographs
        || (codePoint >= 0xFE30 && codePoint <= 0xFE4F)         // CJK compatibility forms
        || (codePoint >= 0xFF00 && codePoint <= 0xFF60)         // full-width forms
        || (codePoint >= 0xFFE0 && codePoint <= 0xFFE6)         // full-width signs
        || (codePoint >= 0x1F300 && codePoint <= 0x1FAFF)       // emoji
        || (codePoint >= 0x20000 && codePoint <= 0x3FFFD);      // CJK extension B+
    return wide ? 1 : 0.55;
}

/** Total estimated display width of a string, in em. */
export function displayWidthEm(text: string): number {
    let total = 0;
    for (const character of text) total += glyphEm(character.codePointAt(0) ?? 0);
    return total;
}

/**
 * A short display label that FITS the node box. The full id stays on the node and is used as the SVG
 * `<title>`.
 *
 * The previous rule clipped at 22 code points, which is only correct for Latin text: 22 CJK ideographs
 * are ~22em wide against a ~13em budget, so a Chinese title ran straight through the box's rounded rect
 * and into the next column. Clipping on ESTIMATED WIDTH instead keeps every script inside the box, and
 * the ellipsis is charged for too, so the result never overflows even by the ellipsis' own width.
 */
function dagLabel(title: string | undefined, jobId: string, reservedEm = 0): string {
    const source = (title ?? '').trim() || jobId;
    // Nodes that carry a RIGHT-side badge (`PM` / `MSG`) reserve {@link DAG_NODE_BADGE_EM} so the
    // ellipsis never runs under the pill (PR-T7 visual fix).
    const maxEm = Math.max(0, DAG_NODE_LABEL_MAX_EM - reservedEm);
    if (displayWidthEm(source) <= maxEm) return source;
    const ellipsis = '…';
    // Reserve the ellipsis' own advance; a label that is exactly the budget plus "…" still overflows.
    const budget = maxEm - displayWidthEm(ellipsis);
    let kept = '';
    let width = 0;
    for (const character of source) {
        const next = glyphEm(character.codePointAt(0) ?? 0);
        if (width + next > budget) break;
        kept += character;
        width += next;
    }
    // A single glyph wider than the whole budget (an em-box on a tiny box) still needs a label.
    return kept ? `${kept}${ellipsis}` : ellipsis;
}

/**
 * The short, display-safe form of a coordinating session id (PR-T5).
 *
 * The full id is a `session-<uuid>`; a box has room for eight characters of it. The prefix is stripped
 * so the visible part is the distinguishing one, and the raw id stays on the node for the tooltip.
 */
export function coordinatorLabel(sessionId: string): string {
    const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId;
    return (bare || sessionId).slice(0, 8);
}

/** The role line printed on the coordinator box. Localized, because it is prose, not an identifier. */
export function coordinatorRoleLabel(language = 'zh-CN'): string {
    return language === 'zh-CN' ? 'PM / 协调者' : 'PM / Coordinator';
}

/** The synthetic node id of the coordinator root: `coordinator:<sessionId>`. */
export function coordinatorNodeId(sessionId: string): string {
    return `coordinator:${sessionId}`;
}

/** The synthetic node id of a collaborating session: `peer:<sessionId>` (PR-T6). */
export function peerSessionNodeId(sessionId: string): string {
    return `peer:${sessionId}`;
}

/** The role line printed on a collaborator box. Localized, because it is prose, not an identifier. */
export function peerSessionRoleLabel(language = 'zh-CN'): string {
    return language === 'zh-CN' ? '协作者会话' : 'Peer session';
}

/**
 * Which session, if any, should get a synthetic "总管 PM" root box (PR-T5).
 *
 * The defect this repairs: a real coordinator fans work out over several turns and often dispatches
 * TWO OR MORE root tasks with no shared upstream job (`ef7af2af` and `98b14f65` in the 官网改造 case).
 * Those roots have no incoming job edge, so the old layout dropped them into column 0 with nothing to
 * their left — they looked like two unrelated traces sharing a canvas, and the coordinator that
 * dispatched both was invisible.
 *
 * A coordinator is only drawn when the trace actually shows one, because inventing a box for every
 * isolated node would be the same lie in the other direction:
 *
 *   - the trace must carry at least one edge (there has to be a causal story), AND
 *   - either two or more dangling root tasks exist, or a `return_to_router` hop points at a session
 *     with no box to land on.
 *
 * The session is chosen deterministically: the one that owns the most dangling roots, then the one the
 * most return hops come back to, then code-point order of the id. No clock, no map iteration order.
 */
function dagCoordinatorSession(
    trace: Pick<AcpTraceTopology, 'nodes' | 'edges'>,
    roots: readonly string[],
): string | undefined {
    if (trace.edges.length === 0) return undefined;
    const byId = new Map(trace.nodes.map(node => [node.jobId, node] as const));
    /** Return hops that currently have no box to point at: the coordinator would give them one. */
    const homelessReturns = trace.edges.filter(edge =>
        edge.kind === 'return_to_router' && edge.toSessionId !== undefined && edge.toJobId === undefined);
    if (roots.length < 2 && homelessReturns.length === 0) return undefined;
    const rootVotes = new Map<string, number>();
    for (const jobId of roots) {
        const sessionId = byId.get(jobId)?.originSessionId;
        if (!sessionId) continue;
        rootVotes.set(sessionId, (rootVotes.get(sessionId) ?? 0) + 1);
    }
    const returnVotes = new Map<string, number>();
    for (const edge of homelessReturns) {
        const sessionId = edge.toSessionId!;
        returnVotes.set(sessionId, (returnVotes.get(sessionId) ?? 0) + 1);
    }
    // Only the sessions that own a dangling root or receive a return hop are candidates: a dispatch
    // edge's `fromSessionId` alone is not enough, because an unrelated third-party session is not the
    // coordinator of this trace.
    const candidates = new Set<string>([...rootVotes.keys(), ...returnVotes.keys()]);
    const ordered = [...candidates].sort(compareCodePoints);
    let best: string | undefined;
    let bestScore: [number, number] = [-1, -1];
    for (const sessionId of ordered) {
        const score: [number, number] = [rootVotes.get(sessionId) ?? 0, returnVotes.get(sessionId) ?? 0];
        if (score[0] > bestScore[0] || (score[0] === bestScore[0] && score[1] > bestScore[1])) {
            best = sessionId;
            bestScore = score;
        }
    }
    return best;
}

/**
 * Build the deterministic 2D layout of one trace.
 *
 * Left → right is topological depth; top → bottom inside a layer is concurrency-group order, then job
 * id. That makes a `parallel_fanout` read as a vertical stack of siblings and a `sequential` chain as a
 * straight line — the two shapes the operator most needs to tell apart at a glance.
 *
 * PR-T5 adds the coordinator root: when the trace shows a session dispatching several dangling root
 * tasks (or receiving return hops), a `coordinator` box is placed in column 0 and a `dispatch` edge is
 * drawn from it to every root. Nothing else about the geometry changes — a trace with a single root, or
 * with no edges at all, is laid out exactly as before.
 */
export function buildTraceDagLayout(
    trace: Pick<AcpTraceTopology, 'nodes' | 'edges' | 'concurrencyGroups'>,
    options: {
        language?: string;
        /** Readable titles keyed by sessionId (PR-T7): used for coordinator/peer boxes and edge tooltips. */
        sessionTitles?: Record<string, string>;
        /** The trace's resolved workspace label, for the `${label} PM` fallback title (PR-T7). */
        workspaceLabel?: string;
    } = {},
): TraceDagLayout {
    const jobIds = trace.nodes.map(node => node.jobId);
    const known = new Set(jobIds);
    const byId = new Map(trace.nodes.map(node => [node.jobId, node]));

    // Stable group order first: everything below sorts on it.
    const groups = [...trace.concurrencyGroups]
        .filter(group => group.jobIds.some(jobId => known.has(jobId)))
        .sort((a, b) => compareCodePoints(a.key, b.key));
    const groupRank = new Map<string, number>();
    const groupsOf = new Map<string, string[]>();
    groups.forEach((group, index) => {
        for (const jobId of [...group.jobIds].sort(compareCodePoints)) {
            if (!known.has(jobId)) continue;
            if (!groupRank.has(jobId)) groupRank.set(jobId, index);
            groupsOf.set(jobId, [...(groupsOf.get(jobId) ?? []), group.key]);
        }
    });

    if (jobIds.length === 0) {
        return { width: 0, height: 0, nodes: [], edges: [], bands: [], layers: 0, droppedEdges: trace.edges.length,
            empty: true, coordinatorDispatchIds: [] };
    }

    // Dangling roots: jobs no other job in this trace dispatches. These are exactly the boxes the old
    // layout left floating in column 0 when a coordinator fanned out twice.
    const upstream = new Set<string>();
    for (const edge of trace.edges) {
        if (edge.fromJobId && edge.toJobId && edge.fromJobId !== edge.toJobId && known.has(edge.toJobId)) upstream.add(edge.toJobId);
    }
    const roots = jobIds.filter(jobId => !upstream.has(jobId)).sort(compareCodePoints);
    const coordinatorSessionId = dagCoordinatorSession(trace, roots);
    /** The roots the coordinator root dispatches: every dangling root it originated. */
    const dispatchIds = coordinatorSessionId === undefined ? []
        : roots.filter(jobId => byId.get(jobId)!.originSessionId === coordinatorSessionId);

    // PR-T6: collaborator sessions named by a `cross_session_msg` hop. They are NOT ledger jobs, so
    // they are placed in one extra column AFTER every task column instead of taking part in the
    // depth computation: a message never reorders the work graph, it annotates who talked to whom.
    // The coordinator session is excluded — its root box already stands for it — and so is the sender
    // session of an edge whose job endpoint is already in this trace: that endpoint wins below, so a
    // peer box for it would be an orphan with no line attached.
    const peerSessions = [...new Set(trace.edges
        .filter(edge => edge.kind === 'cross_session_msg')
        .flatMap(edge => [
            edge.fromJobId !== undefined && known.has(edge.fromJobId) ? undefined : edge.fromSessionId,
            edge.toJobId !== undefined && known.has(edge.toJobId) ? undefined : edge.toSessionId,
        ])
        .filter((sessionId): sessionId is string => sessionId !== undefined && sessionId !== coordinatorSessionId))]
        .sort(compareCodePoints);

    // The coordinator box occupies `jobId = 'coordinator:<sessionId>'`; it takes part in the depth
    // computation like a real node so the roots land in column 1 behind it.
    const coordinatorId = coordinatorSessionId === undefined ? undefined : coordinatorNodeId(coordinatorSessionId);
    const layoutIds = coordinatorId === undefined ? jobIds : [...jobIds, coordinatorId];
    const layoutEdges = coordinatorId === undefined ? trace.edges.map(edge => ({ from: edge.fromJobId, to: edge.toJobId, kind: edge.kind, edgeId: edge.edgeId }))
        : [...trace.edges.map(edge => ({ from: edge.fromJobId, to: edge.toJobId, kind: edge.kind, edgeId: edge.edgeId })),
            ...dispatchIds.map(jobId => ({ from: coordinatorId, to: jobId, kind: 'decompose' as AcpTopologyEdgeKind,
                edgeId: `coordinator-dispatch:${jobId}` }))];
    const depth = dagDepths(layoutIds, layoutEdges);
    // Only forward hops shape the columns; a backward hop is drawn as a curve but must not push a node
    // right of the task it returns to.
    const layers = new Map<number, string[]>();
    for (const jobId of layoutIds) {
        const layer = depth.get(jobId) ?? 0;
        layers.set(layer, [...(layers.get(layer) ?? []), jobId]);
    }

    const position = new Map<string, TraceDagNode>();
    const layerKeys = [...layers.keys()].sort((a, b) => a - b);
    let widest = 0;
    for (const layer of layerKeys) {
        const rows = [...layers.get(layer)!].sort((a, b) =>
            (groupRank.get(a) ?? Number.MAX_SAFE_INTEGER) - (groupRank.get(b) ?? Number.MAX_SAFE_INTEGER)
            || compareCodePoints(a, b));
        widest = Math.max(widest, rows.length);
        rows.forEach((jobId, row) => {
            const x = DAG_PADDING + layer * (DAG_NODE_WIDTH + DAG_GAP_X);
            const y = DAG_PADDING + DAG_LOOP_LIFT + row * (DAG_NODE_HEIGHT + DAG_GAP_Y);
            if (jobId === coordinatorId) {
                // The synthetic root is not a ledger job: it has no attempts, no status and no group.
                // Its label is the short session id, its subtitle the role, and it never claims work.
                // PR-T7: prefer a readable title from `sessionTitles`; fall back to `${workspace} PM`,
                // then to the short session id. The badge reserves horizontal space beside the label.
                const coordinatorSessionIdSafe = coordinatorSessionId!;
                const coordinatorTitle = options.sessionTitles?.[coordinatorSessionIdSafe]
                    ?? (options.workspaceLabel ? `${options.workspaceLabel} PM` : undefined);
                position.set(jobId, {
                    jobId,
                    nodeKind: 'coordinator',
                    sessionId: coordinatorSessionIdSafe,
                    label: dagLabel(coordinatorTitle, coordinatorLabel(coordinatorSessionIdSafe), DAG_NODE_BADGE_EM),
                    subtitle: coordinatorRoleLabel(options.language ?? 'zh-CN'),
                    layer,
                    row,
                    x, y,
                    width: DAG_NODE_WIDTH,
                    height: DAG_NODE_HEIGHT,
                    status: 'coordinator',
                    attempts: 0,
                    groups: [],
                });
                return;
            }
            const node = byId.get(jobId)!;
            position.set(jobId, {
                jobId,
                nodeKind: 'job',
                label: dagLabel(node.title, jobId),
                layer,
                row,
                x, y,
                width: DAG_NODE_WIDTH,
                height: DAG_NODE_HEIGHT,
                status: node.executionStatus,
                attempts: node.attempts.length,
                groups: groupsOf.get(jobId) ?? [],
            });
        });
    }

    // PR-T6: one lightweight box per collaborator session, in a single column to the right of the
    // deepest task column. The row order is the code-point order of the session id, so two renders of
    // one trace stack the same collaborators identically. The label is width-clipped exactly like a
    // job title, which keeps a long `session-<uuid>` (or a CJK id) inside the box.
    if (peerSessions.length > 0) {
        const peerLayer = Math.max(...layerKeys) + 1;
        widest = Math.max(widest, peerSessions.length);
        peerSessions.forEach((sessionId, row) => {
            const x = DAG_PADDING + peerLayer * (DAG_NODE_WIDTH + DAG_GAP_X);
            const y = DAG_PADDING + DAG_LOOP_LIFT + row * (DAG_NODE_HEIGHT + DAG_GAP_Y);
            position.set(peerSessionNodeId(sessionId), {
                jobId: peerSessionNodeId(sessionId),
                nodeKind: 'peer_session',
                sessionId,
                // PR-T7: prefer a readable collaborator title; fall back to the short session id.
                label: dagLabel(options.sessionTitles?.[sessionId], coordinatorLabel(sessionId), DAG_NODE_BADGE_EM),
                subtitle: peerSessionRoleLabel(options.language ?? 'zh-CN'),
                layer: peerLayer,
                row,
                x, y,
                width: DAG_NODE_WIDTH,
                height: DAG_NODE_HEIGHT,
                status: 'peer',
                attempts: 0,
                groups: [],
            });
        });
        layerKeys.push(peerLayer);
    }

    const placed = [...position.values()];
    const width = DAG_PADDING * 2 + (layerKeys.length - 1) * (DAG_NODE_WIDTH + DAG_GAP_X) + DAG_NODE_WIDTH;
    let height = DAG_PADDING * 2 + DAG_LOOP_LIFT + widest * (DAG_NODE_HEIGHT + DAG_GAP_Y) - DAG_GAP_Y;

    /**
     * Resolve one edge endpoint to a box.
     *
     * PR-T5/T6: a hop may name a SESSION instead of a job (`return_to_router`, `cross_session_msg`).
     * The coordinator session resolves to its synthetic root; a collaborator session resolves to its
     * lightweight `peer_session` box. A job id always wins when that job is in this trace, so an edge
     * carrying both keeps pointing at the task it names rather than degrading to a session box.
     */
    const resolveEndpoint = (jobId: string | undefined, sessionId: string | undefined): TraceDagNode | undefined => {
        if (jobId !== undefined) {
            const job = position.get(jobId);
            if (job) return job;
        }
        if (sessionId === undefined) return undefined;
        if (coordinatorId !== undefined && sessionId === coordinatorSessionId) return position.get(coordinatorId);
        return position.get(peerSessionNodeId(sessionId));
    };

    // PR-T7 M2: a FORWARD `cross_session_msg` that skips an intermediate column is drawn as a top arch
    // over the intermediate boxes. That arch (and its latency label) rises above the boxes, so it can be
    // clipped by the SVG viewBox's top edge. If ANY such arc would paint above `TOP_ARC_MIN_Y`, shift the
    // WHOLE layout down by just enough that every arc, every label and the 3px stroke halo stay on screen.
    let topShift = 0;
    {
        let minTopY = Number.POSITIVE_INFINITY;
        for (const edge of trace.edges) {
            if (edge.kind !== 'cross_session_msg') continue;
            const from = resolveEndpoint(edge.fromJobId, edge.fromSessionId);
            const to = resolveEndpoint(edge.toJobId, edge.toSessionId);
            // Top arch applies only to FORWARD spanning hops; a backward message stays on the bottom arc.
            if (!from || !to || !(to.layer > from.layer + 1)) continue;
            const lift = Math.min(52, 26 + (to.layer - from.layer) * 6);
            const y = Math.min(from.y, to.y);
            // Control points sit `lift` above the box top; the label is `0.7·lift + 10px` higher still.
            minTopY = Math.min(minTopY, y - lift, y - lift * 0.7 - 10);
        }
        if (Number.isFinite(minTopY) && minTopY < TOP_ARC_MIN_Y) {
            topShift = Math.ceil(TOP_ARC_MIN_Y - minTopY);
        }
    }
    if (topShift > 0) {
        for (const node of position.values()) node.y += topShift;
        height += topShift;
    }

    // Concurrency bands: one rectangle behind each group's members, in the same stable order.
    const bands: TraceDagBand[] = [];
    for (const group of groups) {
        const members = group.jobIds.map(jobId => position.get(jobId)).filter((node): node is TraceDagNode => node !== undefined);
        if (members.length < 2) continue;
        const minX = Math.min(...members.map(node => node.x)) - DAG_BAND_PAD;
        // The caption sits in the band's own top padding, never over a box.
        const minY = Math.min(...members.map(node => node.y)) - DAG_BAND_PAD - DAG_BAND_CAPTION;
        const maxX = Math.max(...members.map(node => node.x + node.width)) + DAG_BAND_PAD;
        const maxY = Math.max(...members.map(node => node.y + node.height)) + DAG_BAND_PAD;
        // Members are ordered by their PLACED position, not by the order the group listed them: the
        // layout must not depend on how the projection happened to order its ids.
        const ordered = [...members].sort((a, b) => a.layer - b.layer || a.row - b.row || compareCodePoints(a.jobId, b.jobId));
        bands.push({ key: group.key, scope: group.scope, jobIds: ordered.map(node => node.jobId),
            x: minX, y: minY, width: maxX - minX, height: maxY - minY, maxConcurrency: group.maxConcurrency });
    }

    const edges: TraceDagEdge[] = [];
    let droppedEdges = 0;
    /** Per-backward-hop lane index: keeps return curves from overlapping each other. */
    let backwardLane = 0;
    for (const edge of trace.edges) {
        const from = resolveEndpoint(edge.fromJobId, edge.fromSessionId);
        const to = resolveEndpoint(edge.toJobId, edge.toSessionId);
        // Only an endpoint that cannot be resolved to ANY box is a layout failure. A message hop to a
        // collaborator session now HAS a box, so it is drawn (PR-T6) instead of being counted as lost.
        if (!from || !to) { droppedEdges += 1; continue; }
        const selfLoop = from.jobId === to.jobId;
        const backward = !selfLoop && to.layer <= from.layer;
        const latency = edge.latencyMs === undefined ? undefined : Math.max(0, Math.round(edge.latencyMs));
        let path: string, labelX: number, labelY: number;
        if (selfLoop) {
            // A rework round: an arc that leaves the top edge and comes back, so it can never be
            // confused with the straight chain behind it.
            const cx = from.x + from.width / 2, top = from.y;
            path = `M ${cx - 26} ${top} C ${cx - 26} ${top - 34}, ${cx + 26} ${top - 34}, ${cx + 26} ${top}`;
            labelX = cx; labelY = top - 36;
        } else if (edge.kind === 'cross_session_msg' && to.layer > from.layer + 1) {
            // PR-T7 M2: a FORWARD message that skips an intermediate column must not be drawn as a
            // straight line through (and visually behind) the task boxes it passes. Arch it OVER the
            // top edges of both boxes instead — the mirror image of the bottom `return_to_router` arc —
            // and put its latency label ABOVE the apex so the curve never runs through the glyphs. The
            // layout pre-shifts everything down (topShift) so no arch clips at the SVG viewBox top.
            const x1 = from.x + from.width / 2, y1 = from.y;
            const x2 = to.x + to.width / 2, y2 = to.y;
            const lift = Math.min(52, 26 + (to.layer - from.layer) * 6);
            path = `M ${x1} ${y1} C ${x1} ${y1 - lift}, ${x2} ${y2 - lift}, ${x2} ${y2}`;
            labelX = (x1 + x2) / 2; labelY = Math.min(y1, y2) - lift * 0.7 - 10;
        } else if (backward) {
            // A return/reroute points left: curve below both rows instead of crossing the boxes. Each
            // backward hop gets its own lane, so two of them never draw the same curve or stack their
            // latency labels on top of each other.
            const lane = backwardLane++;
            const x1 = from.x + from.width / 2, y1 = from.y + from.height;
            const x2 = to.x + to.width / 2, y2 = to.y + to.height;
            const drop = 24 + lane * 20 + Math.abs(from.row - to.row) * 4;
            path = `M ${x1} ${y1} C ${x1} ${y1 + drop}, ${x2} ${y2 + drop}, ${x2} ${y2}`;
            // The cubic's apex is at ~0.75·drop; put the label just BELOW it so the curve never runs
            // through the glyphs.
            labelX = (x1 + x2) / 2; labelY = Math.max(y1, y2) + drop * 0.75 + 12;
        } else {
            const x1 = from.x + from.width, y1 = from.y + from.height / 2;
            const x2 = to.x, y2 = to.y + to.height / 2;
            const bend = Math.max(24, (x2 - x1) / 2);
            path = `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
            labelX = (x1 + x2) / 2; labelY = (y1 + y2) / 2 - 5;
        }
        edges.push({ edgeId: edge.edgeId, kind: edge.kind, confidence: edge.confidence,
            fromJobId: from.jobId, toJobId: to.jobId,
            path, labelX, labelY, ...(latency === undefined ? {} : { latencyMs: latency }),
            selfLoop, backward, tone: dagEdgeTone(edge.kind), dashed: edge.confidence === 'inferred' });
    }

    // The coordinator's dispatch fan-out. It is synthesized here (not by the gateway) because it is a
    // STATEMENT ABOUT THE PICTURE — "this session dispatched these roots" — and it is drawn with the
    // ordinary decompose tone so the reader needs no new legend entry for the hop itself; the SOURCE box
    // is what carries the new meaning.
    if (coordinatorId !== undefined) {
        const hub = position.get(coordinatorId);
        if (hub) {
            for (const jobId of dispatchIds) {
                const target = position.get(jobId);
                if (!target) continue;
                const x1 = hub.x + hub.width, y1 = hub.y + hub.height / 2;
                const x2 = target.x, y2 = target.y + target.height / 2;
                const bend = Math.max(24, (x2 - x1) / 2);
                edges.push({
                    edgeId: `coordinator-dispatch:${jobId}`, kind: 'decompose', confidence: 'inferred',
                    fromJobId: coordinatorId, toJobId: jobId,
                    path: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`,
                    labelX: (x1 + x2) / 2, labelY: (y1 + y2) / 2 - 5,
                    selfLoop: false, backward: false, tone: 'dispatch', dashed: true,
                });
            }
        }
    }

    // Deterministic draw order: kinds first, then ids, so the same trace always paints identically.
    edges.sort((a, b) => compareCodePoints(a.tone, b.tone) || compareCodePoints(a.edgeId, b.edgeId));
    // A backward hop curves BELOW the rows; the viewBox has to include those curves and their labels.
    const lowest = edges.reduce((bottom, edge) => edge.backward ? Math.max(bottom, edge.labelY + 10) : bottom, height);
    return { width, height: Math.max(height, lowest), nodes: placed, edges, bands, layers: layerKeys.length, droppedEdges,
        empty: false,
        ...(coordinatorSessionId === undefined ? {} : { coordinatorSessionId }),
        coordinatorDispatchIds: [...dispatchIds] };
}

// -------------------------------------------------------------------------------------------------
// PR-T5: the coordinator-session turn timeline
//
// The gateway projects the timeline; this section decides how to SHOW it. The three states the panel
// must distinguish are: still loading, fail-open unavailable (the gateway answered but the journal is
// missing/unreadable), and a real list. Turning "unavailable" into an empty list would claim "this
// session had no turns", which is a different and false statement.
// -------------------------------------------------------------------------------------------------

/** What the timeline block should render, given the fetch state and the gateway answer. */
export type TimelineViewState = 'loading' | 'unavailable' | 'list' | 'empty';

export interface TimelineView {
    state: TimelineViewState;
    /** The sentence shown above the list, or the fail-open explanation. Never contains file content. */
    notice?: string;
    /** One line per turn, already formatted for display. */
    rows: TimelineTurnRow[];
    summary: TimelineSummaryRow[];
    /**
     * Dispatches the gateway could not anchor to any turn (before the first turn, after the last, or
     * with no timestamp). They are surfaced as their own list — dropping them would silently claim the
     * session dispatched less work than it did (M1).
     */
    unmatchedJobs: TimelineUnmatchedJob[];
}

/** One un-anchored dispatch, formatted for the list. */
export interface TimelineUnmatchedJob {
    jobId: string;
    traceId: string;
    label: string;
    status: string;
}

/** One turn as the list renders it. All values are display strings so the view holds no logic. */
export interface TimelineTurnRow {
    turn: number;
    /** `12 s` / `1 分 30 秒` / an em dash when the turn never closed. */
    duration: string;
    steps: string;
    toolCalls: string;
    tokens: string;
    todoUpdates: string;
    /** Explicit lifecycle breakdown (`新建 X · 更新 Y · 关闭 Z` / `0`), falling back to `todoUpdates` for older servers. */
    todoSummary: string;
    /** `null` when the turn dispatched nothing: the view prints its own "local only" wording. */
    jobs: Array<{ jobId: string; traceId: string; label: string; status: string }>;
    reason?: string;
}

/** One summary metric, in display order. */
export interface TimelineSummaryRow {
    key: 'turns' | 'localOnly' | 'a2a' | 'duration' | 'tokens' | 'todos';
    label: string;
    value: string;
}

/**
 * Build the timeline view model.
 *
 * `timeline === undefined` while `loading` is the loading state; once a response arrives, `available:
 * false` becomes the fail-open `unavailable` state and is NEVER rendered as an empty list. A session
 * that really has zero turns is `empty` (a different sentence, and a real measurement).
 */
export function timelineView(
    timeline: { available: boolean; reason?: string; turns: readonly TimelineTurnRowSource[]; summary: TimelineSummarySource;
        unmatchedJobs?: readonly TimelineJobRowSource[] } | undefined,
    options: { loading?: boolean; language?: string } = {},
): TimelineView {
    const language = options.language ?? 'zh-CN';
    const text = (zh: string, en: string) => (language === 'zh-CN' ? zh : en);
    if (options.loading) {
        return { state: 'loading', notice: text('正在读取主管会话轮次…', 'Loading the coordinator turns…'), rows: [], summary: [], unmatchedJobs: [] };
    }
    if (!timeline) return { state: 'empty', rows: [], summary: [], unmatchedJobs: [] };
    if (!timeline.available) {
        // The reason is a short machine token from the gateway (`session_not_found`, `session_unreadable:
        // ...`), never journal content, so echoing it is safe and tells the operator which case it was.
        return {
            state: 'unavailable',
            notice: text(
                `这条会话没有可读的轮次记录（${timeline.reason ?? 'unavailable'}）。这只是少了时间线，不影响任务与遥测。`,
                `No readable turn journal for this session (${timeline.reason ?? 'unavailable'}). Only the timeline is missing; tasks and telemetry are unaffected.`,
            ),
            rows: [],
            summary: [],
            unmatchedJobs: [],
        };
    }
    const formatTodoBreakdown = (created?: number, updated?: number, closed?: number, fallback?: number): string => {
        if (created === undefined && updated === undefined && closed === undefined) {
            return String(fallback ?? 0);
        }
        const c = created ?? 0, u = updated ?? 0, cl = closed ?? 0;
        if (c === 0 && u === 0 && cl === 0) return '0';
        return text(`新建 ${c} · 更新 ${u} · 关闭 ${cl}`, `Created ${c} · Updated ${u} · Closed ${cl}`);
    };
    const rows = timeline.turns.map(turn => ({
        turn: turn.turn,
        duration: formatMs(turn.durationMs, language),
        steps: String(turn.steps),
        toolCalls: String(turn.toolCalls),
        tokens: formatTokens(turn.inputTokens + turn.outputTokens),
        todoUpdates: String(turn.todoUpdates),
        todoSummary: formatTodoBreakdown(turn.todoCreated, turn.todoUpdated, turn.todoClosed, turn.todoUpdates),
        jobs: turn.dispatchedJobs.map(job => ({
            jobId: job.jobId,
            traceId: job.traceId,
            // The caller-supplied title is untrusted TEXT: it is clipped here and rendered as a JSX text
            // node, never as markup.
            label: clipText((job.title ?? '').trim() || job.jobId, 40),
            status: job.executionStatus,
        })),
        ...(turn.reason === undefined ? {} : { reason: turn.reason }),
    }));
    // M1: the un-anchored dispatches are part of the answer, not noise. They are projected exactly like
    // an anchored job so the panel can render them as clickable trace buttons.
    const unmatchedJobs: TimelineUnmatchedJob[] = (timeline.unmatchedJobs ?? []).map(job => ({
        jobId: job.jobId,
        traceId: job.traceId ?? job.jobId,
        label: clipText((job.title ?? '').trim() || job.jobId, 40),
        status: job.executionStatus,
    }));
    const summary: TimelineSummaryRow[] = [
        { key: 'turns', label: text('总轮次', 'Turns'), value: String(timeline.summary.totalTurns) },
        { key: 'localOnly', label: text('未匹配派发轮次', 'Unmatched-dispatch turns'), value: String(timeline.summary.localOnlyTurns) },
        { key: 'a2a', label: text('A2A 派发轮次', 'A2A turns'), value: String(timeline.summary.a2aTurns) },
        { key: 'duration', label: text('总耗时', 'Total duration'), value: formatMs(timeline.summary.totalDurationMs, language) },
        { key: 'tokens', label: text('总 Token', 'Total tokens'), value: formatTokens(timeline.summary.totalTokens) },
    ];
    const totalTodoC = timeline.summary.totalTodoCreated ?? 0;
    const totalTodoU = timeline.summary.totalTodoUpdated ?? 0;
    const totalTodoCl = timeline.summary.totalTodoClosed ?? 0;
    if (totalTodoC + totalTodoU + totalTodoCl > 0) {
        summary.push({
            key: 'todos',
            label: text('待办（新建/更新/关闭）', 'Todos (new/upd/closed)'),
            value: `${totalTodoC} / ${totalTodoU} / ${totalTodoCl}`,
        });
    }
    // A session with no turn but with un-anchored dispatches is NOT "empty": there is real work to show.
    const state: TimelineViewState = rows.length === 0 && unmatchedJobs.length === 0 ? 'empty' : 'list';
    return { state, rows, summary, unmatchedJobs };
}

/** The un-anchored job fields the view model reads. Structural so a test can pass a plain object. */
export interface TimelineJobRowSource {
    jobId: string;
    traceId?: string;
    title?: string;
    executionStatus: string;
}

/** The turn fields the view model reads. Structural so a test can pass a plain object. */
export interface TimelineTurnRowSource {
    turn: number;
    durationMs?: number;
    steps: number;
    toolCalls: number;
    todoUpdates: number;
    todoCreated?: number;
    todoUpdated?: number;
    todoClosed?: number;
    inputTokens: number;
    outputTokens: number;
    reason?: string;
    dispatchedJobs: ReadonlyArray<{ jobId: string; traceId: string; title?: string; executionStatus: string }>;
}
export interface TimelineSummarySource {
    totalTurns: number;
    localOnlyTurns: number;
    a2aTurns: number;
    totalDurationMs?: number;
    totalTokens: number;
    totalTodoCreated?: number;
    totalTodoUpdated?: number;
    totalTodoClosed?: number;
}

/**
 * Clip a string to `max` CODE POINTS, appending an ellipsis when something was removed.
 *
 * Code points, not UTF-16 units: clipping a surrogate pair in half would produce a lone surrogate and
 * render as a replacement glyph. The width-based clipping used for DAG boxes is a different problem
 * (it needs to fit a pixel budget); this one only needs a bounded, intact string.
 */
export function clipText(text: string, max: number): string {
    const points = Array.from(text);
    if (points.length <= max) return text;
    return `${points.slice(0, Math.max(0, max - 1)).join('')}…`;
}

/**
 * Which session the Trace detail should load a timeline for (PR-T5).
 *
 * The "main coordinating session" is the one that dispatched the most work in this trace, which is the
 * same session the DAG's coordinator root stands for. The order of evidence:
 *
 *   1. the session with the largest `routedOutCount` (it caused the most tasks to run);
 *   2. then the one with the highest `routerRatio` (it coordinated rather than executed);
 *   3. then code-point order of the id, so the choice is deterministic.
 *
 * Returns `undefined` when the trace has no session profile at all — the panel then shows its
 * "no coordinator" state instead of requesting a timeline for a made-up id.
 */
export function primaryCoordinatorSession(
    trace: Pick<AcpTraceTopology, 'sessionProfiles'> & { nodes?: ReadonlyArray<{ originSessionId?: string }> },
): string | undefined {
    const profiles = [...trace.sessionProfiles]
        .filter(profile => typeof profile.sessionId === 'string' && profile.sessionId.length > 0)
        .sort((a, b) => b.routedOutCount - a.routedOutCount
            || b.routerRatio - a.routerRatio
            || compareCodePoints(a.sessionId, b.sessionId));
    if (profiles.length > 0) return profiles[0]!.sessionId;
    // A trace with no profiles can still name the origin that dispatched its jobs.
    const origins = [...new Set((trace.nodes ?? []).map(node => node.originSessionId).filter((id): id is string => typeof id === 'string' && id.length > 0))]
        .sort(compareCodePoints);
    return origins[0];
}

// -------------------------------------------------------------------------------------------------
// PR-T9: vertical Git Branch Tree layout
//
// Builds the layout for the vertical "Git commit-graph" branch tree that replaces the 2D DAG on the
// Trace detail. The trunk (lane 0) is the coordinator's own turns top-to-bottom; sub-tasks branch off
// to the right and merge back. A single, greedy "lane reuse" pass keeps the number of columns equal to
// the MAXIMUM number of concurrently-running branches (usually 1–3), never growing unbounded to the
// right: when a branch merges back its lane is immediately freed for a later fork to reuse.
//
// This is a PURE function with no DOM and no timers, so the tricky allocation logic is unit-tested
// directly (see telemetry-ui-model.test.ts).
// -------------------------------------------------------------------------------------------------

/** A sub-task branch, as the layout awaits/consumes it. `job` carries the drawn-box metadata. */
export interface BranchTreeFork {
    branchKey: string;
    jobId: string;
    title: string;
    childSessionId?: string;
    /** The lane (>= 1) this branch occupies. */
    lane: number;
    /** The trunk turn that dispatched it. */
    forkTurn: number;
    /** The trunk turn it merged back (or terminated) on; `undefined` while the branch is still running. */
    returnTurn?: number;
    durationMs?: number;
    branchKind?: 'dispatch' | 'review' | 'rework';
    /** CSS class suffix: palette slot `p0`..`p7`. */
    tone: string;
    /** True when the branch has not merged yet (still open at the bottom). */
    open: boolean;
    /** PR-T13: true when executionStatus is failed/canceled/rejected (orphan branch, never merges to trunk). */
    orphan?: boolean;
    job: AcpTimelineJob;
}

/** PR-T13: one orphan branch that terminated on this turn without merging back into the trunk. */
export interface BranchTreeTermination {
    branchKey: string;
    jobId: string;
    title: string;
    lane: number;
    forkTurn: number;
    endTurn: number;
    executionStatus: string;
    failureReason?: AcpTimelineJob['failureReason'];
    tone: string;
    job: AcpTimelineJob;
}

/** PR-T13: aggregated gate coverage across non-review dispatched work tasks in this session. */
export type BranchTreeGateFilter = 'all' | 'ungated' | 'attention' | 'orphan';

export interface BranchTreeGateSummary {
    total: number;
    gated: number;
    passed: number;
    rejected: number;
    pending: number;
    ungated: number;
    orphans: number;
}

/** True when a job ended in a non-merged failure/cancel/reject state (orphan branch). */
export function isOrphanBranchStatus(status: string | undefined): boolean {
    return status === 'failed' || status === 'canceled' || status === 'rejected';
}

/** One branch merging back into the trunk on a row. */
export interface BranchTreeMerge {
    branchKey: string;
    jobId: string;
    title: string;
    childSessionId?: string;
    /** Which lane it was on before merging. */
    lane: number;
    forkTurn: number;
    returnTurn: number;
    durationMs?: number;
    tone: string;
    job: AcpTimelineJob;
}

/** A vertical rail drawn through a row for a still-running branch. */
export interface BranchTreePassing {
    lane: number;
    branchKey: string;
    tone: string;
    orphan?: boolean;
}

/** One cross-session message anchored to a row (clicking it switches reference frame). */
export interface BranchTreeMessage {
    messageId: string;
    direction: 'out' | 'in';
    peerSessionId: string;
    peerSessionTitle?: string;
    tone: string;
}

/** Shared fields every tree row carries. */
export interface BranchTreeRowBase {
    /** `T<N>` for a single turn, `T<from>-T<to>` for a collapsed run. Matches `expandedRuns`. */
    runKey: string;
    fromTurn: number;
    toTurn: number;
    /** How many underlying turns this row spans (1 for `turn` rows, >=2 for `collapsed`). */
    turnCount: number;
    // Aggregated business metrics over the row's turns.
    totalSteps: number;
    totalToolCalls: number;
    totalTokens: number;
    todoCreated: number;
    todoUpdated: number;
    todoClosed: number;
    totalDurationMs?: number;
    /** The raw turns, in turn order (1 for a `turn` row, N for a collapsed one). */
    turns: AcpTimelineTurn[];
}

/** A single coordinator turn row of the branch tree (may dispatch/merge/message). */
export interface BranchTreeTurnRow extends BranchTreeRowBase {
    kind: 'turn';
    forks: BranchTreeFork[];
    merges: BranchTreeMerge[];
    /** PR-T13: failed/canceled/rejected orphan branches that end on this turn without merging to trunk. */
    terminations: BranchTreeTermination[];
    messages: BranchTreeMessage[];
    /** Rails for branches alive during this row that neither fork nor merge exactly here. */
    passingLanes: BranchTreePassing[];
    /**
     * Branches that fork AND merge (or terminate as orphan) on this same turn. Drawn as a compact
     * loop (or dead-end stub for orphan) anchored at the trunk dot rather than a full-height rail.
     */
    sameTurnBranches: BranchTreeFork[];
}

/** A collapsed run of pure-local turns; expandable back into per-turn rows. */
export interface BranchTreeCollapsedRow extends BranchTreeRowBase {
    kind: 'collapsed';
    expanded?: boolean;
    forks: BranchTreeFork[];
    merges: BranchTreeMerge[];
    terminations: BranchTreeTermination[];
    messages: BranchTreeMessage[];
    passingLanes: BranchTreePassing[];
    sameTurnBranches: BranchTreeFork[];
}

export type BranchTreeRow = BranchTreeTurnRow | BranchTreeCollapsedRow;

export interface BranchTreeSwimlane {
    traceId: string;
    title: string;
    tone: string;
    jobCount: number;
    firstTurn: number;
    lastTurn: number;
    hasOrphan: boolean;
}

export interface BranchTreeLayout {
    /** The number of columns used, === the maximum number of concurrently-running branches. */
    maxLane: number;
    rows: BranchTreeRow[];
    /** True when there is no turn at all. */
    empty: boolean;
    /** The display title / workspace for the trunk (breadcrumb), when the timeline carries them. */
    sessionTitle?: string;
    workspaceLabel?: string;
    /** PR-T13: gate coverage counts across non-review work jobs in the current view. */
    gateSummary?: BranchTreeGateSummary;
    /** PR-T14: deterministic causal-trace swimlanes present in this session (full session, unaffected by focus). */
    swimlanes?: BranchTreeSwimlane[];
    /** PR-T14: active swimlane focus (`traceId`), when filtering the session backbone to one causal story. */
    focusedTraceId?: string;
}

/** A run of silent (no fork/merge/message) pure-local turns collapses when it is at least this long. */
export const BRANCH_TREE_COLLAPSE_MIN = 2;

/** Number of distinct palette hues used to color branches by session/task identity (PR-T12). */
export const BRANCH_TREE_PALETTE_SIZE = 8;

/** CSS suffix for a branch semantic kind (legacy helper; branch rails now color by session/task identity). */
export function branchTreeTone(kind: 'dispatch' | 'review' | 'rework' | undefined): string {
    return kind ?? 'dispatch';
}

/** Stable identity key for branch coloring: same child session keeps one color; fallback to `jobId`. */
export function branchTreeColorKey(job: { childSessionId?: string; jobId: string }): string {
    const session = job.childSessionId?.trim();
    return session || job.jobId;
}

/** PR-T14: deterministic causal swimlane key (`traceId`, falling back to `jobId`). */
export function branchTreeSwimlaneKey(job: { traceId?: string; jobId: string }): string {
    const trace = job.traceId?.trim();
    return trace || job.jobId;
}

/** Deterministic FNV-1a 32-bit hash for stable palette selection across renders. */
function hashIdentity(value: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < value.length; i += 1) {
        hash ^= value.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
}

/**
 * Pick a deterministic palette tone (`p0`..`p7`) for a branch's session/task identity.
 * When `activeTones` is supplied (tones currently held by other live concurrent branches), probes
 * linearly so concurrent parallel branches avoid colliding on the same hue whenever a free slot exists.
 */
export function branchTreeToneForIdentity(identity: string, activeTones?: ReadonlySet<string>): string {
    const start = hashIdentity(identity) % BRANCH_TREE_PALETTE_SIZE;
    if (!activeTones || activeTones.size === 0 || activeTones.size >= BRANCH_TREE_PALETTE_SIZE) {
        return `p${start}`;
    }
    for (let offset = 0; offset < BRANCH_TREE_PALETTE_SIZE; offset += 1) {
        const candidate = `p${(start + offset) % BRANCH_TREE_PALETTE_SIZE}`;
        if (!activeTones.has(candidate)) return candidate;
    }
    return `p${start}`;
}

function branchTitle(job: { title?: string; jobId: string }): string {
    const title = (job.title ?? '').trim();
    return title || job.jobId;
}

function turnHasActivity(turn: AcpTimelineTurn): boolean {
    if ((turn.dispatchedJobs?.length ?? 0) > 0) return true;
    if ((turn.returnedJobs?.length ?? 0) > 0) return true;
    if ((turn.crossSessionMessages?.length ?? 0) > 0) return true;
    return false;
}

function metricTotals(turns: readonly AcpTimelineTurn[]) {
    let totalSteps = 0, totalToolCalls = 0, totalTokens = 0;
    let todoCreated = 0, todoUpdated = 0, todoClosed = 0;
    let durationMs: number | undefined;
    for (const turn of turns) {
        totalSteps += turn.steps ?? 0;
        totalToolCalls += turn.toolCalls ?? 0;
        totalTokens += (turn.inputTokens ?? 0) + (turn.outputTokens ?? 0);
        todoCreated += turn.todoCreated ?? 0;
        todoUpdated += turn.todoUpdated ?? 0;
        todoClosed += turn.todoClosed ?? 0;
        if (typeof turn.durationMs === 'number') durationMs = (durationMs ?? 0) + turn.durationMs;
    }
    return { totalSteps, totalToolCalls, totalTokens, todoCreated, todoUpdated, todoClosed, totalDurationMs: durationMs };
}

/**
 * A single greedy pass that allocates lanes to branches and frees them the moment they merge.
 *
 * `active[key]` holds the lane index of a still-running branch; `null` means the lane is free. Lane 0
 * is the trunk (never allocated). A fork grabs the SMALLEST free lane >= 1; a merge releases its lane
 * right on that turn, so a later fork reuses it (and the layout never widens beyond the true current
 * concurrency).
 */
export function buildBranchTreeLayout(
    timeline: AcpSessionTimeline | undefined,
    options: { expandedRuns?: ReadonlySet<string>; focusedTraceId?: string; gateFilter?: BranchTreeGateFilter } = {},
): BranchTreeLayout {
    const layout: BranchTreeLayout = { maxLane: 0, rows: [], empty: true };
    if (!timeline) return layout;
    layout.empty = timeline.turns.length === 0;
    if (timeline.sessionTitle) layout.sessionTitle = timeline.sessionTitle;
    if (timeline.workspaceLabel) layout.workspaceLabel = timeline.workspaceLabel;

    const rawTurns = [...timeline.turns].sort((a, b) => a.turn - b.turn);
    if (rawTurns.length === 0) return layout;

    // ---- 0. PR-T14: collect deterministic causal-trace swimlanes across the full session. --------
    const swimlaneMap = new Map<string, BranchTreeSwimlane & { hasNonReviewTitle: boolean }>();
    for (const turn of rawTurns) {
        for (const job of turn.dispatchedJobs ?? []) {
            const traceId = branchTreeSwimlaneKey(job);
            const endTurn = typeof job.returnTurn === 'number' ? Math.max(turn.turn, job.returnTurn) : turn.turn;
            const title = branchTitle(job);
            const isReview = job.branchKind === 'review';
            const orphan = isOrphanBranchStatus(job.executionStatus);
            const existing = swimlaneMap.get(traceId);
            if (!existing) {
                swimlaneMap.set(traceId, {
                    traceId,
                    title,
                    tone: branchTreeToneForIdentity(traceId),
                    jobCount: 1,
                    firstTurn: turn.turn,
                    lastTurn: endTurn,
                    hasOrphan: orphan,
                    hasNonReviewTitle: !isReview,
                });
            } else {
                existing.jobCount += 1;
                if (turn.turn < existing.firstTurn) existing.firstTurn = turn.turn;
                if (endTurn > existing.lastTurn) existing.lastTurn = endTurn;
                if (orphan) existing.hasOrphan = true;
                if (!existing.hasNonReviewTitle && !isReview) {
                    existing.title = title;
                    existing.hasNonReviewTitle = true;
                }
            }
        }
    }
    if (swimlaneMap.size > 0) {
        layout.swimlanes = [...swimlaneMap.values()]
            .sort((a, b) => a.firstTurn - b.firstTurn || a.traceId.localeCompare(b.traceId))
            .map(({ hasNonReviewTitle: _ignore, ...lane }) => lane);
    }

    const focusedTraceId = options.focusedTraceId?.trim() || undefined;
    if (focusedTraceId) layout.focusedTraceId = focusedTraceId;
    const scopedTurns = focusedTraceId
        ? rawTurns.map(turn => ({
            ...turn,
            dispatchedJobs: (turn.dispatchedJobs ?? []).filter(job => branchTreeSwimlaneKey(job) === focusedTraceId),
            returnedJobs: (turn.returnedJobs ?? []).filter(job => branchTreeSwimlaneKey(job) === focusedTraceId),
            crossSessionMessages: [],
        }))
        : rawTurns;

    // PR-T13 / PR-T16: compute gate & orphan counts over the current trace scope BEFORE applying
    // `gateFilter`, so quick-filter pills keep accurate totals while one filter is active.
    const seenScopedJobs = new Set<string>();
    let gateTotal = 0, gated = 0, passed = 0, rejected = 0, pending = 0, ungated = 0, orphans = 0;
    for (const turn of scopedTurns) {
        for (const job of turn.dispatchedJobs ?? []) {
            if (seenScopedJobs.has(job.jobId)) continue;
            seenScopedJobs.add(job.jobId);
            if (isOrphanBranchStatus(job.executionStatus)) orphans += 1;
            if (job.branchKind === 'review') continue;
            if (!job.gate) continue;
            gateTotal += 1;
            if (job.gate.status === 'none') { ungated += 1; }
            else {
                gated += 1;
                if (job.gate.status === 'passed') passed += 1;
                else if (job.gate.status === 'rejected') rejected += 1;
                else pending += 1;
            }
        }
    }
    if (gateTotal > 0 || orphans > 0) {
        layout.gateSummary = { total: gateTotal, gated, passed, rejected, pending, ungated, orphans };
    }

    const gateFilter = options.gateFilter ?? 'all';
    const matchesGateFilter = (job: AcpTimelineJob): boolean => {
        if (gateFilter === 'all') return true;
        if (gateFilter === 'orphan') return isOrphanBranchStatus(job.executionStatus);
        if (job.branchKind === 'review' || !job.gate) return false;
        if (gateFilter === 'ungated') return job.gate.status === 'none';
        return job.gate.status === 'rejected' || job.gate.status === 'pending';
    };
    const turns = gateFilter !== 'all'
        ? scopedTurns.map(turn => ({
            ...turn,
            dispatchedJobs: (turn.dispatchedJobs ?? []).filter(matchesGateFilter),
            returnedJobs: (turn.returnedJobs ?? []).filter(matchesGateFilter),
            crossSessionMessages: [],
        }))
        : scopedTurns;

    // ---- 1. Partition turns into render rows (collapsing silent runs). --------------------------
    // A silent run of `BRANCH_TREE_COLLAPSE_MIN`+ pure-local turns becomes one `collapsed` row, which
    // expands back into per-turn rows when its runKey is in `expandedRuns`.
    interface Group { kind: 'turn' | 'collapsed'; turns: AcpTimelineTurn[]; runKey: string; expanded?: boolean }
    const groups: Group[] = [];
    let silentRun: AcpTimelineTurn[] = [];
    const flushSilent = (): void => {
        if (silentRun.length === 0) return;
        if (silentRun.length >= BRANCH_TREE_COLLAPSE_MIN) {
            const fromTurn = silentRun[0]!.turn, toTurn = silentRun[silentRun.length - 1]!.turn;
            const runKey = `T${fromTurn}-T${toTurn}`;
            const expanded = Boolean(options.expandedRuns?.has(runKey));
            if (expanded) {
                for (const turn of silentRun) groups.push({ kind: 'turn', turns: [turn], runKey: `T${turn.turn}` });
            } else {
                groups.push({ kind: 'collapsed', turns: silentRun, runKey, expanded: false });
            }
        } else {
            for (const turn of silentRun) groups.push({ kind: 'turn', turns: [turn], runKey: `T${turn.turn}` });
        }
        silentRun = [];
    };
    for (const turn of turns) {
        if (turnHasActivity(turn)) { flushSilent(); groups.push({ kind: 'turn', turns: [turn], runKey: `T${turn.turn}` }); }
        else silentRun.push(turn);
    }
    flushSilent();

    // ---- 2. Assign lanes and build rows in a single forward pass. -------------------------------
    const maxLaneTracker = { value: 0 };
    const laneOf = new Map<string, number>(); // branchKey(fork) -> active lane
    const activeTone = new Map<string, string>(); // branchKey -> palette tone (`p0`..`p7`) while active
    const toneByIdentity = new Map<string, string>(); // childSessionId || jobId -> stable palette tone
    const freeLanes: number[] = []; // sorted ascending free lanes (reuse pool)
    const occupied = new Set<number>(); // lanes currently in use (>=1)
    const allocateLane = (): number => {
        const reused = freeLanes[0];
        if (reused !== undefined) {
            freeLanes.shift();
            occupied.add(reused);
            return reused;
        }
        const lane = maxLaneTracker.value + 1;
        maxLaneTracker.value = lane;
        occupied.add(lane);
        return lane;
    };
    const releaseLane = (lane: number): void => {
        if (lane < 1) return; // never free the trunk
        occupied.delete(lane);
        freeLanes.push(lane);
        freeLanes.sort((a, b) => a - b);
    };
    // Collect the fork turn and eventual return of every job so forks can show their merge target.
    const jobFacts = new Map<string, { forkTurn: number; job: AcpTimelineJob; returnTurn?: number }>();
    for (const turn of turns) {
        for (const job of turn.dispatchedJobs ?? []) {
            const existing = jobFacts.get(job.jobId);
            if (!existing) jobFacts.set(job.jobId, { forkTurn: turn.turn, job, returnTurn: undefined });
        }
        for (const job of turn.returnedJobs ?? []) {
            if (job.returnTurn === turn.turn) {
                const existing = jobFacts.get(job.jobId);
                if (existing) existing.returnTurn = turn.turn;
            }
        }
    }

    for (const group of groups) {
        // The FIRST turn of the group is what the row is "at" for activity checks; a collapsed row has
        // no fork/merge by construction, so `fromTurn` is the only anchor it needs.
        const groupTurns = group.turns;
        const row: BranchTreeRow = {
            kind: group.kind,
            runKey: group.runKey,
            fromTurn: groupTurns[0]!.turn,
            toTurn: groupTurns[groupTurns.length - 1]!.turn,
            turnCount: groupTurns.length,
            ...(group.expanded !== undefined ? { expanded: group.expanded } : {}),
            totalSteps: 0,
            totalToolCalls: 0,
            totalTokens: 0,
            todoCreated: 0,
            todoUpdated: 0,
            todoClosed: 0,
            turns: groupTurns,
            forks: [] as BranchTreeFork[],
            merges: [] as BranchTreeMerge[],
            terminations: [] as BranchTreeTermination[],
            messages: [] as BranchTreeMessage[],
            passingLanes: [] as BranchTreePassing[],
            sameTurnBranches: [] as BranchTreeFork[],
        } as BranchTreeRow;
        const totals = metricTotals(groupTurns);
        row.totalSteps = totals.totalSteps;
        row.totalToolCalls = totals.totalToolCalls;
        row.totalTokens = totals.totalTokens;
        row.todoCreated = totals.todoCreated;
        row.todoUpdated = totals.todoUpdated;
        row.todoClosed = totals.todoClosed;
        if (totals.totalDurationMs !== undefined) row.totalDurationMs = totals.totalDurationMs;
        // Collapsed rows have no forks/merges (guaranteed by partitioning) — only rails.
        if (group.kind === 'turn') {
            const turn = groupTurns[0]!;
            // ---- forks on this turn (allocate lanes first so a same-turn self-return still works) ----
            for (const job of turn.dispatchedJobs ?? []) {
                const lane = allocateLane();
                laneOf.set(job.jobId, lane);
                const identity = branchTreeColorKey(job);
                let tone = toneByIdentity.get(identity);
                if (!tone) {
                    const usedNow = new Set(activeTone.values());
                    tone = branchTreeToneForIdentity(identity, usedNow);
                    toneByIdentity.set(identity, tone);
                }
                activeTone.set(job.jobId, tone);
                const fact = jobFacts.get(job.jobId);
                const forkTurn = fact?.forkTurn ?? turn.turn;
                const returnTurn = fact?.returnTurn;
                const orphan = isOrphanBranchStatus(job.executionStatus);
                row.forks.push({
                    branchKey: job.jobId, jobId: job.jobId, title: branchTitle(job), lane,
                    ...(job.childSessionId ? { childSessionId: job.childSessionId } : {}),
                    forkTurn,
                    ...(returnTurn !== undefined ? { returnTurn } : {}),
                    ...(job.durationMs !== undefined ? { durationMs: job.durationMs } : {}),
                    ...(job.branchKind ? { branchKind: job.branchKind } : {}),
                    tone,
                    open: returnTurn === undefined,
                    ...(orphan ? { orphan: true } : {}),
                    job,
                });
            }
            // ---- merges / orphan terminations on this turn (after forks, releasing lanes for reuse) ----
            const returned = (turn.returnedJobs ?? []).filter(job => job.returnTurn === turn.turn);
            for (const job of returned) {
                const lane = laneOf.get(job.jobId);
                if (lane === undefined) continue; // not a tracked fork — skip rail but keep the badge
                const tone = activeTone.get(job.jobId) ?? toneByIdentity.get(branchTreeColorKey(job)) ?? branchTreeToneForIdentity(branchTreeColorKey(job));
                const fact = jobFacts.get(job.jobId);
                const forkTurn = fact?.forkTurn ?? turn.turn;
                if (isOrphanBranchStatus(job.executionStatus)) {
                    // PR-T13: failed/canceled/rejected branches terminate as dead-end orphans, never merging to trunk.
                    row.terminations.push({
                        branchKey: job.jobId, jobId: job.jobId, title: branchTitle(job),
                        lane, forkTurn, endTurn: turn.turn,
                        executionStatus: job.executionStatus,
                        ...(job.failureReason ? { failureReason: job.failureReason } : {}),
                        tone, job,
                    });
                } else {
                    row.merges.push({
                        branchKey: job.jobId, jobId: job.jobId, title: branchTitle(job),
                        ...(job.childSessionId ? { childSessionId: job.childSessionId } : {}),
                        lane, forkTurn, returnTurn: turn.turn,
                        ...(job.durationMs !== undefined ? { durationMs: job.durationMs } : {}),
                        tone, job,
                    });
                }
                // Release the lane the moment the branch ends (merged or terminated) so a later fork reuses it.
                releaseLane(lane);
                laneOf.delete(job.jobId);
                activeTone.delete(job.jobId);
                // A fork and its end on the SAME turn is a compact glyph, not a full-height rail.
                if (forkTurn === turn.turn) {
                    const fork = row.forks.find(item => item.branchKey === job.jobId);
                    if (fork) row.sameTurnBranches.push(fork);
                }
            }
            // ---- cross-session messages ----
            for (const message of turn.crossSessionMessages ?? []) {
                row.messages.push({
                    messageId: message.messageId, direction: message.direction,
                    peerSessionId: message.peerSessionId,
                    ...(message.peerSessionTitle ? { peerSessionTitle: message.peerSessionTitle } : {}),
                    tone: 'message',
                });
            }
        }
        // ---- rails for still-running branches that pass through / continue past this row ----
        // Every lane still held after the forks/merges above is a through-rail. Branches that fork on
        // THIS row draw their own arc (no pass-through rail on the same row); everything else — a
        // branch forked earlier, still open, or one that continues past a collapsed run — is a rail.
        for (const [branchKey, lane] of laneOf) {
            const base = jobFacts.get(branchKey);
            const forkTurn = base?.forkTurn ?? -1;
            const tone = activeTone.get(branchKey) ?? 'p0';
            // A rail that forks exactly here has no separate vertical segment to draw (the arc covers it).
            const forkedHere = group.kind === 'turn' && forkTurn === groupTurns[0]!.turn;
            if (forkedHere) continue;
            const orphan = isOrphanBranchStatus(base?.job.executionStatus);
            row.passingLanes.push({ lane, branchKey, tone, ...(orphan ? { orphan: true } : {}) });
        }
        layout.rows.push(row);
    }

    layout.maxLane = maxLaneTracker.value;
    return layout;
}
