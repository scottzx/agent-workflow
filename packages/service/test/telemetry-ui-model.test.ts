/**
 * PR-T3 workbench telemetry: the pure presentation logic and the module wiring.
 *
 * The panel's whole job is to render what the gateway projected, so the risks worth testing are
 * (a) turning an unmeasured value into a displayed zero, (b) mis-drawing a share, and (c) the tab not
 * being reachable. None of these need a DOM: the decisions live in `telemetry-model.ts`, and the tab is
 * a hash mapping.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    DAG_NODE_LABEL_FONT_PX,
    DAG_NODE_LABEL_MAX_EM,
    DAG_NODE_LABEL_WIDTH,
    DAG_NODE_WIDTH,
    DAG_PADDING,
    ROUTER_HEAVY_THRESHOLD,
    displayWidthEm,
    buildTraceDagLayout,
    confidenceLabel,
    dagEdgeTone,
    edgeKindLabel,
    filterTraces,
    formatCostSpeedup,
    formatMs,
    formatRatio,
    formatTokens,
    formatUsd,
    routerRatioLabel,
    routerSplit,
    routerTone,
    sessionSplit,
    shapeCounts,
    shapeLabel,
    spectrumEntryKind,
    timingSegmentLabel,
    timingSegments,
    timingShares,
} from '../workbench-ui/src/telemetry-model.js';
import { hashForModule, moduleFromHash, modules } from '../workbench-ui/src/routing.js';
import type {
    AcpConcurrencyGroup, AcpTopologyEdge, AcpTopologyEdgeKind, AcpTraceJobNode, AcpTraceSummary,
} from '../workbench-ui/src/types.js';

const summary = (traceId: string, overrides: Partial<AcpTraceSummary> = {}): AcpTraceSummary => ({
    traceId, jobs: 1, attempts: 1, maxConcurrency: 1, shape: 'single_hop', totalTokens: 0, sessions: 2,
    openAttempts: 0, startedAt: '2026-12-05T01:00:00.000Z', endedAt: '2026-12-05T01:00:10.000Z',
    traceWallMs: 10_000, ...overrides,
});

// -------------------------------------------------------------------------------------------------
// The tab is reachable and round-trips
// -------------------------------------------------------------------------------------------------

test('telemetry is a top-level module with its own hash and a round-trip', () => {
    assert.ok(modules.includes('telemetry'), 'the tab must be registered');
    assert.equal(hashForModule('telemetry'), '#acp/telemetry');
    assert.equal(moduleFromHash('#acp/telemetry'), 'telemetry');
    // A look-alike must not silently open the telemetry tab.
    assert.equal(moduleFromHash('#acp/telemetry-old'), undefined);
    assert.equal(moduleFromHash('#other/telemetry'), undefined);
});

// -------------------------------------------------------------------------------------------------
// Unmeasured stays unmeasured
// -------------------------------------------------------------------------------------------------

test('an unmeasured metric renders as an em dash, never as a zero', () => {
    // Money, ratios and durations are the three families where a fake zero would be a false claim.
    assert.equal(formatUsd(undefined), '—');
    assert.equal(formatCostSpeedup(undefined), '—');
    assert.equal(formatRatio(undefined), '—');
    assert.equal(formatMs(undefined), '—');
    assert.equal(formatTokens(undefined), '—');
    // Non-finite values are treated the same way rather than printing NaN/Infinity at a person.
    assert.equal(formatUsd(Number.NaN), '—');
    assert.equal(formatMs(Number.POSITIVE_INFINITY), '—');
    // A REAL zero still prints as a number: the gateway only reports 0 when it measured one.
    assert.equal(formatUsd(0), '$0');
    assert.equal(formatRatio(0), '0.000');
    assert.equal(formatMs(0), '0 ms');
    assert.equal(formatTokens(0), '0');
});

test('costSpeedup is shown as money per second, because its unit is USD per millisecond', () => {
    // 0.0004 USD/ms is 0.4 USD/s. Showing "0.0004" alone would read as a multiplier.
    assert.equal(formatCostSpeedup(0.0004), '$0.4/s');
    assert.equal(formatCostSpeedup(0), '$0/s');
    // Precision: a sub-cent density keeps enough digits to be comparable between two traces.
    assert.match(formatCostSpeedup(0.0000004), /^\$0\.0004\/s$/);
});

test('durations scale to the unit a person reads fastest', () => {
    assert.equal(formatMs(999), '999 ms');
    assert.equal(formatMs(1_000), '1.0 s');
    assert.equal(formatMs(12_345), '12 s');
    assert.equal(formatMs(90_000), '1 分 30 秒');
});

test('token counts group by locale and keep a measured zero', () => {
    assert.equal(formatTokens(0), '0');
    assert.equal(formatTokens(1_234), (1234).toLocaleString());
});

// -------------------------------------------------------------------------------------------------
// Timing breakdown
// -------------------------------------------------------------------------------------------------

test('the five timing segments keep a missing anchor absent instead of zero', () => {
    const segments = timingSegments({ queueMs: 120, executionMs: undefined, humanWaitMs: 0,
        noticeDeliveryMs: 30, noticeAckMs: undefined });
    assert.deepEqual(segments.map(segment => [segment.key, segment.ms]), [
        ['queue', 120], ['execution', undefined], ['humanWait', 0],
        ['noticeDelivery', 30], ['noticeAck', undefined],
    ]);
    // A negative or fractional input is cleaned, not passed through.
    assert.equal(timingSegments({ queueMs: -5 })[0]!.ms, 0);
    assert.equal(timingSegments({ queueMs: 10.7 })[0]!.ms, 11);
});

test('a timing bar gives no width to an unmeasured segment', () => {
    const shares = timingShares(timingSegments({ queueMs: 300, executionMs: 100, humanWaitMs: undefined }));
    const byKey = new Map(shares.map(share => [share.key, share.share]));
    assert.equal(byKey.get('queue'), 0.75);
    assert.equal(byKey.get('execution'), 0.25);
    assert.equal(byKey.get('humanWait'), 0, 'an absent anchor contributes no share at all');
    // Nothing measured: every share is 0 so the caller can show its empty state rather than a bar.
    assert.deepEqual(timingShares(timingSegments({})).map(share => share.share), [0, 0, 0, 0, 0]);
});

test('every timing segment and edge kind has a real label in both languages', () => {
    for (const key of ['queue', 'execution', 'humanWait', 'noticeDelivery', 'noticeAck'] as const) {
        assert.ok(timingSegmentLabel(key, 'zh-CN').length > 0);
        assert.ok(timingSegmentLabel(key, 'en').length > 0);
        assert.notEqual(timingSegmentLabel(key, 'en'), key, 'an English label must be words, not the key');
    }
    for (const kind of ['decompose', 'return_to_router', 'reroute', 'handoff', 'cross_session_msg', 'review_of'] as const) {
        assert.notEqual(edgeKindLabel(kind, 'en'), kind);
    }
    assert.equal(confidenceLabel('explicit', 'en'), 'Declared');
    assert.equal(confidenceLabel('inferred', 'en'), 'Inferred');
    assert.equal(shapeLabel('parallel_fanout', 'en'), 'Parallel fan-out');
});

// -------------------------------------------------------------------------------------------------
// Router share
// -------------------------------------------------------------------------------------------------

test('the self-vs-routed split always sums to one and clamps out-of-range input', () => {
    for (const ratio of [0, 0.25, 0.5, 1, -0.4, 1.6, Number.NaN]) {
        const split = routerSplit({ routerRatio: ratio });
        assert.ok(split.routerRatio >= 0 && split.routerRatio <= 1, `ratio ${ratio} must be clamped`);
        assert.equal(split.selfShare + split.routerRatio, 1, 'the two shares partition the bar');
    }
    // The F5 boundary: a session that routed nothing is entirely self work.
    assert.deepEqual(routerSplit({ routerRatio: 0 }), { routerRatio: 0, selfShare: 1 });
    // A pure coordinator is entirely routed.
    assert.deepEqual(routerSplit({ routerRatio: 1 }), { routerRatio: 1, selfShare: 0 });
});

test('the router tone names the four real cases at their exact boundaries', () => {
    assert.equal(routerTone(0), 'none');
    assert.equal(routerTone(0.01), 'mixed');
    // The threshold is inclusive: exactly half is already "heavy".
    assert.equal(routerTone(ROUTER_HEAVY_THRESHOLD), 'heavy');
    assert.equal(routerTone(ROUTER_HEAVY_THRESHOLD - 0.001), 'mixed');
    assert.equal(routerTone(1), 'pure');
    // Out-of-range input is clamped rather than producing a fifth, unstyled tone.
    assert.equal(routerTone(-1), 'none');
    assert.equal(routerTone(2), 'pure');
    // The wording distinguishes all four, so a reader never has to infer the case from a colour.
    const labels = new Set([routerRatioLabel(0, 'en'), routerRatioLabel(0.5, 'en'), routerRatioLabel(1, 'en')]);
    assert.equal(labels.size, 3);
});

test('a session bar splits on real milliseconds, not on the ratio', () => {
    const split = sessionSplit({ executedMs: 3_000, delegatedMs: 9_000, executedAttempts: 2, routedOutCount: 1 });
    assert.equal(split.executedShare, 0.25);
    assert.equal(split.delegatedShare, 0.75);
    // The gateway's own ratio for that profile is 9_000 / 12_000 = 0.75: the bar agrees with it.
    assert.equal(routerSplit({ routerRatio: 0.75 }).routerRatio, split.delegatedShare);
    // Nothing ran at all: both shares are 0 so the caller shows an empty state, not a full bar.
    assert.deepEqual(sessionSplit({ executedMs: 0, delegatedMs: 0, executedAttempts: 0, routedOutCount: 0 }),
        { executedMs: 0, delegatedMs: 0, executedShare: 0, delegatedShare: 0, executedAttempts: 0, routedOutCount: 0 });
    // Negative input cannot invert a bar.
    assert.equal(sessionSplit({ executedMs: -10, delegatedMs: 5, executedAttempts: 1, routedOutCount: 1 }).executedShare, 0);
});

test('a spectrum row says which of the four roles the session played', () => {
    assert.match(spectrumEntryKind({ executedAttempts: 0, routedOutCount: 3 }, 'en'), /coordinator/i);
    assert.match(spectrumEntryKind({ executedAttempts: 2, routedOutCount: 0 }, 'en'), /^Executor$/);
    assert.equal(spectrumEntryKind({ executedAttempts: 1, routedOutCount: 1 }, 'en'), 'Coordinator and executor');
    assert.match(spectrumEntryKind({ executedAttempts: 0, routedOutCount: 0 }, 'en'), /edges/i);
});

// -------------------------------------------------------------------------------------------------
// The trace list
// -------------------------------------------------------------------------------------------------

test('the trace filter narrows by shape, id and open rounds without dropping rows silently', () => {
    const traces = [
        summary('trace-a', { shape: 'single_hop' }),
        summary('trace-b', { shape: 'parallel_fanout', openAttempts: 1 }),
        summary('trace-c', { shape: 'rework_loop' }),
    ];
    assert.equal(filterTraces(traces, {}).length, 3, 'an empty filter keeps everything');
    assert.deepEqual(filterTraces(traces, { shape: 'parallel_fanout' }).map(item => item.traceId), ['trace-b']);
    assert.deepEqual(filterTraces(traces, { shape: 'all' }).map(item => item.traceId), ['trace-a', 'trace-b', 'trace-c'],
        'the "all" filter value is not a shape');
    assert.deepEqual(filterTraces(traces, { openOnly: true }).map(item => item.traceId), ['trace-b']);
    // The query is a case-insensitive substring of the traceId, and whitespace is not a filter.
    assert.deepEqual(filterTraces(traces, { query: 'TRACE-C' }).map(item => item.traceId), ['trace-c']);
    assert.equal(filterTraces(traces, { query: '   ' }).length, 3);
    assert.equal(filterTraces(traces, { query: 'trace-z' }).length, 0);
});

test('the shape filter bar counts every shape, including the ones with no rows', () => {
    const counts = shapeCounts([summary('a', { shape: 'single_hop' }), summary('b', { shape: 'single_hop' }),
        summary('c', { shape: 'hybrid_dag' })]);
    assert.deepEqual(counts, { single_hop: 2, sequential: 0, parallel_fanout: 0, rework_loop: 0, hybrid_dag: 1 });
    // A zero is a real count here: the filter button exists and reads 0 rather than disappearing.
    assert.equal(counts.rework_loop, 0);
});

test('the page model exports no recency comparator: that口径 belongs to the gateway alone', async () => {
    // S3: the frontend used to carry its own `sortTraceSummaries` implementing the backend's
    // end → lastEdge → start rule. Two implementations of one ordering口径 can drift silently, so the
    // export is gone. This asserts its absence, which fails if someone re-adds it.
    const model = await import('../workbench-ui/src/telemetry-model.js');
    assert.equal('sortTraceSummaries' in model, false, 'the page must not re-implement the gateway ordering');
    assert.equal('compareTraceSummaryRecency' in model, false, 'and must not import the backend comparator either');
});

test('the page keeps the gateway order instead of re-deriving the recency rule', () => {
    // The backend sorts by `compareTraceSummaryRecency` (end → last edge → start, then traceId). The page
    // must not implement that口径 a second time: `filterTraces` is a stable predicate, so whatever order
    // the gateway sent survives filtering verbatim.
    const gatewayOrder = [
        summary('trace-newest', { endedAt: '2026-12-05T09:00:00.000Z' }),
        summary('trace-middle', { endedAt: '2026-12-05T08:00:00.000Z' }),
        summary('trace-oldest', { endedAt: '2026-12-05T07:00:00.000Z' }),
    ];
    assert.deepEqual(filterTraces(gatewayOrder, {}).map(item => item.traceId),
        ['trace-newest', 'trace-middle', 'trace-oldest'], 'no filter means no reorder');

    // Deliberately hand it a list that is NOT in recency order: the page must preserve that order too,
    // because deciding otherwise would be the duplicated rule this change removes.
    const arbitrary = [summary('trace-b', { endedAt: '2026-12-05T07:00:00.000Z' }),
        summary('trace-a', { endedAt: '2026-12-05T09:00:00.000Z' })];
    assert.deepEqual(filterTraces(arbitrary, {}).map(item => item.traceId), ['trace-b', 'trace-a'],
        'the page does not re-sort: ordering is the gateway contract');

    // A shape filter narrows without reshuffling the survivors.
    const mixed = [
        summary('trace-1', { shape: 'single_hop' }),
        summary('trace-2', { shape: 'rework_loop' }),
        summary('trace-3', { shape: 'single_hop' }),
    ];
    assert.deepEqual(filterTraces(mixed, { shape: 'single_hop' }).map(item => item.traceId), ['trace-1', 'trace-3']);
    // And the caller's array is never mutated.
    const input = [summary('x'), summary('y')];
    filterTraces(input, { query: 'x' });
    assert.deepEqual(input.map(item => item.traceId), ['x', 'y']);
});

// -------------------------------------------------------------------------------------------------
// PR-T4: the 2D DAG layout
//
// The panel used to draw a trace as two flat lists (job cards, then edges), so "which task caused
// which" had to be reconstructed by hand from ids. `buildTraceDagLayout` turns the same projection into
// geometry. The risks worth testing are (a) a picture that changes between two renders of one trace,
// (b) a node drawn at a made-up position, and (c) a self-loop or a return hop silently disappearing.
// -------------------------------------------------------------------------------------------------

const dagNode = (jobId: string, overrides: Partial<AcpTraceJobNode> = {}): AcpTraceJobNode => ({
    jobId, traceId: 'trace-root', originSessionId: 'router', executionStatus: 'completed', targetId: 'legacy:local',
    updatedAt: '2026-12-05T01:00:10.000Z', attempts: [], ...overrides,
});
const dagEdge = (edgeId: string, kind: AcpTopologyEdgeKind, fromJobId: string | undefined, toJobId: string | undefined,
    overrides: Partial<AcpTopologyEdge> = {}): AcpTopologyEdge => ({
    edgeId, traceId: 'trace-root', kind, confidence: 'explicit', ...(fromJobId ? { fromJobId } : {}),
    ...(toJobId ? { toJobId } : {}), recordedAt: '2026-12-05T01:00:05.000Z', ...overrides,
});
const trace = (nodes: AcpTraceJobNode[], edges: AcpTopologyEdge[] = [], concurrencyGroups: AcpConcurrencyGroup[] = []) =>
    ({ nodes, edges, concurrencyGroups });

test('PR-T4: a single-hop trace is one box in one layer, with no invented edge', () => {
    const layout = buildTraceDagLayout(trace([dagNode('job-1', { title: 'solo task' })]));
    assert.equal(layout.empty, false);
    assert.equal(layout.layers, 1);
    assert.equal(layout.nodes.length, 1);
    assert.deepEqual(layout.edges, []);
    assert.equal(layout.droppedEdges, 0);
    const [node] = layout.nodes;
    assert.equal(node!.label, 'solo task');
    assert.equal(node!.layer, 0);
    assert.equal(node!.row, 0);
    assert.equal(node!.x, DAG_PADDING);
    assert.ok(layout.width > 0 && layout.height > 0, 'the viewBox must have a real size');
});

test('PR-T4: a parallel fan-out stacks siblings vertically in one layer and draws one band behind them', () => {
    const layout = buildTraceDagLayout(trace(
        [dagNode('root', { title: 'router' }), dagNode('a', { title: 'worker A' }), dagNode('b', { title: 'worker B' })],
        [dagEdge('e1', 'decompose', 'root', 'a'), dagEdge('e2', 'decompose', 'root', 'b')],
        [{ key: 'origin:router', scope: 'origin', jobIds: ['a', 'b'], startMs: 0, endMs: 1_000, maxConcurrency: 2 }],
    ));
    assert.equal(layout.layers, 2, 'root in layer 0, both children in layer 1');
    const byId = new Map(layout.nodes.map(node => [node.jobId, node]));
    assert.equal(byId.get('root')!.layer, 0);
    assert.equal(byId.get('a')!.layer, 1);
    assert.equal(byId.get('b')!.layer, 1);
    assert.equal(byId.get('a')!.x, byId.get('b')!.x, 'same layer means same column');
    assert.notEqual(byId.get('a')!.y, byId.get('b')!.y, 'siblings must never overlap on one row');
    assert.ok(byId.get('a')!.x > byId.get('root')!.x, 'depth goes left to right');
    // One band, behind exactly the two concurrent tasks.
    assert.equal(layout.bands.length, 1);
    const [band] = layout.bands;
    assert.deepEqual(band!.jobIds.sort(), ['a', 'b']);
    assert.equal(band!.maxConcurrency, 2);
    assert.ok(band!.x <= byId.get('a')!.x && band!.width > 0 && band!.height > 0, 'the band wraps its members');
    // The band must sit behind the boxes it describes, not run off the viewBox.
    assert.ok(band!.x >= 0 && band!.y >= 0);
    assert.ok(band!.x + band!.width <= layout.width && band!.y + band!.height <= layout.height);
    // Two real hops, both forward, both tone-coded as decomposition.
    assert.equal(layout.edges.length, 2);
    assert.ok(layout.edges.every(edge => edge.kind === 'decompose' && edge.tone === 'decompose'));
    assert.ok(layout.edges.every(edge => !edge.backward && !edge.selfLoop));
});

test('PR-T4: a rework_loop self-loop is drawn as an arc above its own box, never as a straight line', () => {
    const layout = buildTraceDagLayout(trace([dagNode('job-1')],
        [dagEdge('e-loop', 'reroute', 'job-1', 'job-1', { latencyMs: 1_500 })]));
    assert.equal(layout.edges.length, 1);
    const [loop] = layout.edges;
    assert.equal(loop!.selfLoop, true);
    assert.equal(loop!.backward, false, 'a self-loop is its own case, not a backward hop');
    assert.equal(loop!.tone, 'reroute');
    assert.equal(loop!.latencyMs, 1_500);
    // The arc leaves and returns to the TOP edge, so it can never be read as a chain hop.
    const node = layout.nodes[0]!;
    assert.match(loop!.path, /^M /);
    assert.ok(loop!.labelY < node.y, 'the latency label sits above the box');
    assert.ok(layout.height > node.y + node.height, 'the viewBox must include the arc headroom');
});

test('PR-T4: a handoff and a return hop keep their own tone, and a backward hop curves below the rows', () => {
    const layout = buildTraceDagLayout(trace(
        [dagNode('a'), dagNode('b'), dagNode('c')],
        [dagEdge('e-fwd', 'handoff', 'a', 'b', { latencyMs: 42 }),
         dagEdge('e-back', 'return_to_router', 'b', 'a', { latencyMs: 7 }),
         dagEdge('e-inferred', 'review_of', 'b', 'c', { confidence: 'inferred' })],
    ));
    const byId = new Map(layout.edges.map(edge => [edge.edgeId, edge]));
    assert.equal(byId.get('e-fwd')!.tone, 'handoff');
    assert.equal(byId.get('e-fwd')!.backward, false);
    assert.equal(byId.get('e-fwd')!.latencyMs, 42);
    assert.equal(byId.get('e-back')!.tone, 'return');
    assert.equal(byId.get('e-back')!.backward, true, 'a return to an earlier column is a backward hop');
    assert.equal(byId.get('e-inferred')!.tone, 'review');
    assert.equal(byId.get('e-inferred')!.dashed, true, 'an inferred hop is dashed; a declared one is solid');
    assert.equal(byId.get('e-fwd')!.dashed, false);
    // A backward hop's label must clear its own curve: the cubic's apex sits at ~0.75·drop, so the label
    // is placed below it. Two backward hops get separate lanes, so neither curve nor label can collide.
    const lanes = layout.edges.filter(edge => edge.backward).map(edge => edge.labelY);
    assert.equal(new Set(lanes).size, lanes.length, 'each backward hop owns its own lane');
    for (const edge of layout.edges.filter(item => item.backward)) {
        assert.ok(edge.labelY <= layout.height - 4, 'the label must fit inside the viewBox');
    }
    // Every kind maps to its own class suffix, so the palette stays data-driven.
    assert.equal(dagEdgeTone('decompose'), 'decompose');
    assert.equal(dagEdgeTone('reroute'), 'reroute');
    assert.equal(dagEdgeTone('cross_session_msg'), 'message');
    assert.notEqual(dagEdgeTone('decompose'), dagEdgeTone('handoff'));
});

test('PR-T4: an empty trace yields an empty layout, and an edge with no box is dropped and counted', () => {
    const empty = buildTraceDagLayout(trace([]));
    assert.equal(empty.empty, true);
    assert.deepEqual([empty.width, empty.height, empty.nodes.length, empty.edges.length, empty.bands.length], [0, 0, 0, 0, 0]);

    // A hop whose endpoint is a session (not a job in this trace) has no box: it must not be drawn at a
    // guessed position, and the count tells the panel to say so instead of pretending the graph is complete.
    const partial = buildTraceDagLayout(trace([dagNode('a'), dagNode('b')],
        [dagEdge('e-real', 'decompose', 'a', 'b'),
         dagEdge('e-ghost', 'cross_session_msg', 'a', undefined, { toSessionId: 'some-session' }),
         dagEdge('e-unknown', 'decompose', 'a', 'job-not-in-trace')]));
    assert.equal(partial.edges.length, 1);
    assert.equal(partial.droppedEdges, 2);
    assert.deepEqual(partial.edges.map(edge => edge.edgeId), ['e-real']);
});

test('PR-T4: the layout is deterministic — two renders of one trace are byte-identical', () => {
    const build = () => buildTraceDagLayout(trace(
        [dagNode('b'), dagNode('a'), dagNode('root'), dagNode('c')],
        [dagEdge('e3', 'reroute', 'a', 'a'), dagEdge('e1', 'decompose', 'root', 'a'),
         dagEdge('e2', 'decompose', 'root', 'b'), dagEdge('e4', 'handoff', 'b', 'c')],
        [{ key: 'parent:root', scope: 'parent', jobIds: ['b', 'a'], startMs: 0, endMs: 10, maxConcurrency: 2 }],
    ));
    // Deliberately hand the nodes in a different order: the picture must not depend on input order.
    assert.equal(JSON.stringify(build()), JSON.stringify(build()));
    const shuffled = buildTraceDagLayout(trace(
        [dagNode('c'), dagNode('root'), dagNode('b'), dagNode('a')],
        [dagEdge('e4', 'handoff', 'b', 'c'), dagEdge('e2', 'decompose', 'root', 'b'),
         dagEdge('e1', 'decompose', 'root', 'a'), dagEdge('e3', 'reroute', 'a', 'a')],
        [{ key: 'parent:root', scope: 'parent', jobIds: ['a', 'b'], startMs: 0, endMs: 10, maxConcurrency: 2 }],
    ));
    assert.equal(JSON.stringify(shuffled), JSON.stringify(build()), 'input order must not move a box');
});

test('PR-T4: a cyclic trace terminates and still places every node', () => {
    // A reroute back into the root is a legal ledger shape; relaxation must stop instead of hanging.
    const layout = buildTraceDagLayout(trace([dagNode('a'), dagNode('b')],
        [dagEdge('e1', 'decompose', 'a', 'b'), dagEdge('e2', 'reroute', 'b', 'a')]));
    assert.equal(layout.nodes.length, 2);
    assert.equal(layout.edges.length, 2);
    assert.ok(layout.layers >= 2, 'the forward hop still created a second column');
});

// -------------------------------------------------------------------------------------------------
// PR-T4 S3/S5: the label must FIT the box, and the layout order must not depend on a locale
//
// S3 — the defect: `dagLabel` clipped at 22 CODE POINTS. That is only correct for Latin text: 22 CJK
// ideographs are ~22em wide against a ~13em budget, so a Chinese title ran straight through the box's
// rounded rect and collided with the next column. Clipping on ESTIMATED WIDTH keeps every script inside.
//
// S5 — the defect: every layout sort used `localeCompare`, which is locale- and ICU-version-dependent.
// The same trace could then order two nodes differently on two machines, so a screenshot of a bug could
// not be compared with a later one. Code-point comparison makes the layout byte-identical everywhere.
// -------------------------------------------------------------------------------------------------

test('PR-T4 S3: a long CJK title is clipped to the box budget instead of overflowing it', () => {
    // 22 code points: exactly what the old rule would have kept whole.
    const cjk = '中文标题测试一二三四五六七八九十甲乙丙丁戊己庚辛壬癸';
    assert.ok(Array.from(cjk).length > 22, 'the fixture is longer than the old 22-code-point limit');
    const layout = buildTraceDagLayout(trace([dagNode('job-cjk', { title: cjk })]));
    const label = layout.nodes[0]!.label;
    assert.ok(label.endsWith('…'), 'an over-budget title is marked as clipped');
    assert.ok(label.length < cjk.length, 'something was actually removed');
    // The real assertion: the ESTIMATED display width fits the box's usable width, in em and in px.
    const em = displayWidthEm(label);
    assert.ok(em <= DAG_NODE_LABEL_MAX_EM, `label occupies ${em.toFixed(2)}em, budget is ${DAG_NODE_LABEL_MAX_EM.toFixed(2)}em`);
    assert.ok(em * DAG_NODE_LABEL_FONT_PX <= DAG_NODE_LABEL_WIDTH,
        `label occupies ${(em * DAG_NODE_LABEL_FONT_PX).toFixed(1)}px, the box offers ${DAG_NODE_LABEL_WIDTH}px`);
    // And it is not needlessly short: the budget is really used, so a CJK title still says something.
    assert.ok(em >= DAG_NODE_LABEL_MAX_EM - 1.1, `label uses only ${em.toFixed(2)}em of a ${DAG_NODE_LABEL_MAX_EM.toFixed(2)}em budget`);
    // The old rule would have produced 23 characters here — provably wider than the box.
    assert.ok(displayWidthEm(Array.from(cjk).slice(0, 21).join('') + '…') > DAG_NODE_LABEL_MAX_EM,
        'the pre-fix 22-code-point clip really does overflow, so this test is falsifiable');
});

test('PR-T4 S3: an ASCII title keeps its old behaviour, and a short title is never touched', () => {
    // Half-width text is charged 0.55em, so 22 characters still fit comfortably and stay whole.
    const ascii = 'deploy the release';
    assert.equal(buildTraceDagLayout(trace([dagNode('job-a', { title: ascii })])).nodes[0]!.label, ascii);
    const longAscii = 'a very long ascii title that used to be clipped at twenty-two code points';
    const clipped = buildTraceDagLayout(trace([dagNode('job-b', { title: longAscii })])).nodes[0]!.label;
    assert.ok(clipped.endsWith('…'));
    assert.ok(displayWidthEm(clipped) <= DAG_NODE_LABEL_MAX_EM);
    // A short CJK title is not clipped at all: 6 ideographs are 6em, well inside the budget.
    assert.equal(buildTraceDagLayout(trace([dagNode('job-c', { title: '中文标题测试' })])).nodes[0]!.label, '中文标题测试');
    // No title at all falls back to the job id, and that is clipped on width too.
    const fallback = buildTraceDagLayout(trace([dagNode('a-very-long-job-identifier-with-no-title-at-all')])).nodes[0]!.label;
    assert.ok(displayWidthEm(fallback) <= DAG_NODE_LABEL_MAX_EM);
    // The geometry the budget is derived from is the geometry the layout actually uses.
    assert.equal(DAG_NODE_LABEL_WIDTH, DAG_NODE_WIDTH - 20);
});

test('PR-T4 S5: layout order is code-point order, independent of the host locale', () => {
    // The comparator the layout must use is `a < b ? -1 : a > b ? 1 : 0`. Two independent checks:
    //   1. it agrees with the raw code-unit comparison, and
    //   2. it DISAGREES with `localeCompare` on ids a case-insensitive collation reorders — so the
    //      assertion below really fails if the implementation goes back to `localeCompare`.
    const ids = ['job-b', 'Job-B', 'job-a', 'Job-A', 'job-C'];
    const codePoints = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    // 'J' (0x4A) sorts before 'j' (0x6A), so the two 'Job-*' ids come first; the trailing letter then
    // decides inside each group.
    assert.deepEqual(codePoints, ['Job-A', 'Job-B', 'job-C', 'job-a', 'job-b'],
        'code points put every uppercase initial before every lowercase one');
    assert.notDeepEqual([...ids].sort((a, b) => a.localeCompare(b)), codePoints,
        'a locale collation really does order these ids differently, so the check is falsifiable');

    const layout = buildTraceDagLayout(trace(ids.map(id => dagNode(id))));
    const rowOrder = [...layout.nodes].sort((a, b) => a.row - b.row).map(node => node.jobId);
    assert.deepEqual(rowOrder, codePoints, 'one layer is ordered by code point, not by locale collation');

    // The layout is a pure function of its input: no locale, no clock, no randomness. Rendering the same
    // trace twice (and from a shuffled input) must be byte-identical.
    const build = () => JSON.stringify(buildTraceDagLayout(trace(
        ids.map(id => dagNode(id)),
        [dagEdge('e1', 'decompose', 'Job-A', 'job-a'), dagEdge('e2', 'decompose', 'job-b', 'job-C')],
        [{ key: 'origin:router', scope: 'origin', jobIds: ['job-b', 'Job-B'], startMs: 0, endMs: 10, maxConcurrency: 2 }],
    )));
    assert.equal(build(), build(), 'two renders of one trace are byte-identical');
    assert.equal(buildTraceDagLayout(trace([...ids].reverse().map(id => dagNode(id)))).nodes
        .sort((a, b) => a.row - b.row).map(node => node.jobId).join(','), codePoints.join(','),
        'input order must not move a box');
});
