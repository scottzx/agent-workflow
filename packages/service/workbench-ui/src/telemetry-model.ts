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
    /** Display title, already clipped by the caller; the raw id stays available for a tooltip. */
    label: string;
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
function dagLabel(title: string | undefined, jobId: string): string {
    const source = (title ?? '').trim() || jobId;
    if (displayWidthEm(source) <= DAG_NODE_LABEL_MAX_EM) return source;
    const ellipsis = '…';
    // Reserve the ellipsis' own advance; a label that is exactly the budget plus "…" still overflows.
    const budget = DAG_NODE_LABEL_MAX_EM - displayWidthEm(ellipsis);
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
 * Build the deterministic 2D layout of one trace.
 *
 * Left → right is topological depth; top → bottom inside a layer is concurrency-group order, then job
 * id. That makes a `parallel_fanout` read as a vertical stack of siblings and a `sequential` chain as a
 * straight line — the two shapes the operator most needs to tell apart at a glance.
 */
export function buildTraceDagLayout(trace: Pick<AcpTraceTopology, 'nodes' | 'edges' | 'concurrencyGroups'>): TraceDagLayout {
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
        return { width: 0, height: 0, nodes: [], edges: [], bands: [], layers: 0, droppedEdges: trace.edges.length, empty: true };
    }

    const depth = dagDepths(jobIds, trace.edges.map(edge => ({ from: edge.fromJobId, to: edge.toJobId, kind: edge.kind, edgeId: edge.edgeId })));
    // Only forward hops shape the columns; a backward hop is drawn as a curve but must not push a node
    // right of the task it returns to.
    const layers = new Map<number, string[]>();
    for (const jobId of jobIds) {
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
            const node = byId.get(jobId)!;
            position.set(jobId, {
                jobId,
                label: dagLabel(node.title, jobId),
                layer,
                row,
                x: DAG_PADDING + layer * (DAG_NODE_WIDTH + DAG_GAP_X),
                y: DAG_PADDING + DAG_LOOP_LIFT + row * (DAG_NODE_HEIGHT + DAG_GAP_Y),
                width: DAG_NODE_WIDTH,
                height: DAG_NODE_HEIGHT,
                status: node.executionStatus,
                attempts: node.attempts.length,
                groups: groupsOf.get(jobId) ?? [],
            });
        });
    }

    const placed = [...position.values()];
    const width = DAG_PADDING * 2 + (layerKeys.length - 1) * (DAG_NODE_WIDTH + DAG_GAP_X) + DAG_NODE_WIDTH;
    const height = DAG_PADDING * 2 + DAG_LOOP_LIFT + widest * (DAG_NODE_HEIGHT + DAG_GAP_Y) - DAG_GAP_Y;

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
        const from = edge.fromJobId ? position.get(edge.fromJobId) : undefined;
        const to = edge.toJobId ? position.get(edge.toJobId) : undefined;
        // An edge into a session (not a job) has no box to point at; it is not a layout failure.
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
            ...(edge.fromJobId ? { fromJobId: edge.fromJobId } : {}), ...(edge.toJobId ? { toJobId: edge.toJobId } : {}),
            path, labelX, labelY, ...(latency === undefined ? {} : { latencyMs: latency }),
            selfLoop, backward, tone: dagEdgeTone(edge.kind), dashed: edge.confidence === 'inferred' });
    }

    // Deterministic draw order: kinds first, then ids, so the same trace always paints identically.
    edges.sort((a, b) => compareCodePoints(a.tone, b.tone) || compareCodePoints(a.edgeId, b.edgeId));
    // A backward hop curves BELOW the rows; the viewBox has to include those curves and their labels.
    const lowest = edges.reduce((bottom, edge) => edge.backward ? Math.max(bottom, edge.labelY + 10) : bottom, height);
    return { width, height: Math.max(height, lowest), nodes: placed, edges, bands, layers: layerKeys.length, droppedEdges, empty: false };
}
