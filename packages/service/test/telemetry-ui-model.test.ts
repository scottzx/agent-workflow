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
    DAG_NODE_BADGE_EM,
    DAG_NODE_LABEL_FONT_PX,
    DAG_NODE_LABEL_MAX_EM,
    DAG_NODE_LABEL_WIDTH,
    DAG_NODE_WIDTH,
    DAG_PADDING,
    ROUTER_HEAVY_THRESHOLD,
    UNASSIGNED_WORKSPACE,
    displayWidthEm,
    branchTreeToneForIdentity,
    buildBranchTreeLayout,
    buildTraceDagLayout,
    clipText,
    confidenceLabel,
    coordinatorLabel,
    coordinatorNodeId,
    coordinatorRoleLabel,
    dagEdgeTone,
    edgeKindLabel,
    filterTraces,
    formatCostSpeedup,
    formatMs,
    formatRatio,
    formatTokens,
    formatUsd,
    groupTracesByWorkspace,
    primaryCoordinatorSession,
    routerRatioLabel,
    routerSplit,
    routerTone,
    sessionSplit,
    shapeCounts,
    shapeLabel,
    shortTraceId,
    spectrumEntryKind,
    timelineView,
    timingSegmentLabel,
    timingSegments,
    timingShares,
    traceDisplayTitle,
    traceShortTitle,
    traceWorkspaceFilterOptions,
    traceWorkspaceLabel,
} from '../workbench-ui/src/telemetry-model.js';
import { hashForModule, moduleFromHash, modules } from '../workbench-ui/src/routing.js';
import type {
    AcpConcurrencyGroup, AcpSessionTimeline, AcpTopologyEdge, AcpTopologyEdgeKind, AcpTraceJobNode, AcpTraceSummary,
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

test('PR-T4/T6: an empty trace yields an empty layout, and an edge with no resolvable box is dropped and counted', () => {
    const empty = buildTraceDagLayout(trace([]));
    assert.equal(empty.empty, true);
    assert.deepEqual([empty.width, empty.height, empty.nodes.length, empty.edges.length, empty.bands.length], [0, 0, 0, 0, 0]);

    // A hop whose endpoint is a SESSION now resolves to a collaborator box (PR-T6), so only the hop
    // that names a job absent from this trace is a layout failure.
    const partial = buildTraceDagLayout(trace([dagNode('a'), dagNode('b')],
        [dagEdge('e-real', 'decompose', 'a', 'b'),
         dagEdge('e-ghost', 'cross_session_msg', 'a', undefined, { toSessionId: 'some-session' }),
         dagEdge('e-unknown', 'decompose', 'a', 'job-not-in-trace')]));
    assert.equal(partial.droppedEdges, 1);
    assert.deepEqual(partial.edges.map(edge => edge.edgeId).sort(), ['e-ghost', 'e-real']);
    assert.equal(partial.nodes.find(node => node.jobId === 'peer:some-session')?.nodeKind, 'peer_session');
});

// -------------------------------------------------------------------------------------------------
// PR-T6: `cross_session_msg` gets a real collaborator box
//
// The old layout dropped every message hop because it pointed at a session, not a job. The risk now is
// the opposite: inventing a box that cannot be traced back to a session id, or hiding a dropped edge
// behind a busy picture. These tests pin both: every drawn message edge lands on a `peer_session` box
// whose `sessionId` is the click target, and `droppedEdges` only counts hops with no resolvable endpoint.
// -------------------------------------------------------------------------------------------------

test('PR-T6: a cross_session_msg to an external session draws a peer_session box in the rightmost column', () => {
    const layout = buildTraceDagLayout(trace(
        [dagNode('job-1', { title: 'worker' })],
        [dagEdge('e-msg', 'cross_session_msg', 'job-1', undefined, {
            fromSessionId: 'session-owner', toSessionId: 'session-peer-2', latencyMs: 1_200,
        })],
    ));
    assert.equal(layout.droppedEdges, 0, 'a message whose target session has a box is not a dropped edge');
    const peers = layout.nodes.filter(node => node.nodeKind === 'peer_session');
    assert.equal(peers.length, 1, 'the sender session of an in-trace job must not become an orphan peer box');
    const peer = peers[0]!;
    assert.equal(peer.jobId, 'peer:session-peer-2');
    assert.equal(peer.sessionId, 'session-peer-2', 'the click target is the session id, not the synthetic node id');
    const task = layout.nodes.find(node => node.jobId === 'job-1')!;
    assert.ok(peer.layer > task.layer, 'the collaborator column sits after every task column');
    assert.ok(peer.x > task.x, 'rightmost column means a larger x');
    const message = layout.edges.find(edge => edge.edgeId === 'e-msg')!;
    assert.equal(message.tone, 'message');
    assert.equal(message.fromJobId, 'job-1');
    assert.equal(message.toJobId, peer.jobId);
    assert.equal(message.latencyMs, 1_200);
});

test('PR-T6: a reply from a collaborator session back to a task keeps the message tone and draws backward', () => {
    const layout = buildTraceDagLayout(trace(
        [dagNode('a'), dagNode('b')],
        [dagEdge('e-fwd', 'decompose', 'a', 'b'),
         dagEdge('e-reply', 'cross_session_msg', undefined, 'b', {
             fromSessionId: 'session-peer-9', latencyMs: 80,
         })],
    ));
    assert.equal(layout.droppedEdges, 0);
    const peer = layout.nodes.find(node => node.jobId === 'peer:session-peer-9')!;
    assert.equal(peer.sessionId, 'session-peer-9');
    const reply = layout.edges.find(edge => edge.edgeId === 'e-reply')!;
    assert.equal(reply.fromJobId, peer.jobId);
    assert.equal(reply.toJobId, 'b');
    assert.equal(reply.tone, 'message');
    assert.equal(reply.backward, true, 'a peer on the right replying leftwards is a backward hop');
    assert.equal(reply.latencyMs, 80);
});

test('PR-T6: peers are ordered by code point, so the picture does not depend on edge order', () => {
    const build = (edges: AcpTopologyEdge[]) => buildTraceDagLayout(trace([dagNode('job-1')], edges));
    const a = dagEdge('e1', 'cross_session_msg', 'job-1', undefined, { toSessionId: 'session-z' });
    const b = dagEdge('e2', 'cross_session_msg', 'job-1', undefined, { toSessionId: 'session-a' });
    const forward = build([a, b]);
    const reverse = build([b, a]);
    assert.deepEqual(forward.nodes.filter(node => node.nodeKind === 'peer_session').map(node => node.sessionId),
        ['session-a', 'session-z']);
    assert.equal(JSON.stringify(forward), JSON.stringify(reverse), 'input order must not move a collaborator box');
});

test('PR-T6: a session already represented by the coordinator root is not duplicated as a peer', () => {
    // Two dangling roots from one session -> the PR-T5 coordinator root appears. A message hop to that
    // same session must land on the PM box, not spawn a second `peer:` box for it.
    const layout = buildTraceDagLayout(trace(
        [dagNode('root-a', { originSessionId: 'session-router' }), dagNode('root-b', { originSessionId: 'session-router' })],
        [dagEdge('e-msg', 'cross_session_msg', 'root-a', undefined, { toSessionId: 'session-router' })],
    ));
    assert.equal(layout.coordinatorSessionId, 'session-router');
    assert.equal(layout.droppedEdges, 0);
    assert.equal(layout.nodes.some(node => node.jobId === 'peer:session-router'), false);
    const message = layout.edges.find(edge => edge.edgeId === 'e-msg')!;
    assert.equal(message.toJobId, 'coordinator:session-router');
    assert.equal(message.tone, 'message');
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

// -------------------------------------------------------------------------------------------------
// PR-T5: the coordinator root and the return-latENCY hop
//
// The defect this repairs: a real 总管 PM (coordinator) fans work out over several turns, so a trace
// frequently has TWO OR MORE root tasks with no shared upstream job. The old layout dropped those
// roots into column 0 with nothing to their left — they read as two unrelated traces on one canvas and
// the coordinator that dispatched both was invisible. PR-T5 draws a synthetic `coordinator` box in
// column 0 and a `dispatch` hop from it to every root it originated, so the fan-out reads as "one
// coordinator dispatched these two".
//
// The risks worth a falsifiable test are (a) a dual-root fan-out that still leaves a floating box with
// no upstream, (b) a `return_to_router` hop that names the coordinator SESSION and loses its latency
// on the way to a box it can finally land on, and (c) the empty trace being corrupted by the new
// `coordinatorDispatchIds` field.
// -------------------------------------------------------------------------------------------------

const pmNode = (jobId: string, overrides: Partial<AcpTraceJobNode> = {}): AcpTraceJobNode =>
    dagNode(jobId, { originSessionId: 'session-pm', ...overrides });

test('PR-T5: two roots with no shared upstream job get a single coordinator root that dispatches both', () => {
    // `root-a` and `root-b` are both dispatched by the PM session and neither is downstream of the
    // other; only their CHILDREN are linked, so the trace really has two roots.
    const layout = buildTraceDagLayout(trace(
        [pmNode('root-a', { title: '独立任务甲' }), pmNode('root-b', { title: '独立任务乙' }),
         pmNode('child-a', { title: '甲的下游' }), pmNode('child-b', { title: '乙的下游' })],
        [dagEdge('e1', 'decompose', 'root-a', 'child-a'), dagEdge('e2', 'decompose', 'root-b', 'child-b')],
    ));
    const byId = new Map(layout.nodes.map(node => [node.jobId, node]));

    // The coordinator root exists, is a distinct kind, sits in column 0 (before every root) and names
    // the PM rather than claiming to be a job that ran.
    assert.equal(layout.coordinatorSessionId, 'session-pm');
    const root = byId.get(coordinatorNodeId('session-pm'));
    assert.ok(root, 'the coordinator root box must be drawn');
    assert.equal(root!.nodeKind, 'coordinator');
    assert.equal(root!.layer, 0, 'the coordinator is the left-most box');
    assert.equal(root!.status, 'coordinator');
    assert.equal(root!.subtitle, coordinatorRoleLabel('zh-CN'));
    assert.ok(layout.coordinatorDispatchIds.includes('root-a') && layout.coordinatorDispatchIds.includes('root-b'),
        'the coordinator roots both its dangling tasks');
    assert.equal(layout.coordinatorDispatchIds.length, 2);

    // Every job box reports itself as a `job`, not a coordinator, and REAL job nodes are never in
    // column 0: the only column-0 box is the synthetic root.
    for (const node of layout.nodes.filter(node => node.nodeKind === 'job')) assert.notEqual(node.layer, 0);
    for (const jobId of ['root-a', 'root-b']) {
        const node = byId.get(jobId)!;
        assert.equal(node.nodeKind, 'job');
        assert.ok(node.x > root!.x, 'every root sits to the right of the coordinator');
    }

    // No dangling node survives: every job box has at least one hop INTO it from upstream — the
    // coordinator's dispatch hop when the job is a root, a real decompose otherwise.
    const upstreamOf = new Map<string, number>();
    for (const edge of layout.edges) {
        if (edge.toJobId) upstreamOf.set(edge.toJobId, (upstreamOf.get(edge.toJobId) ?? 0) + 1);
    }
    for (const node of layout.nodes) {
        if (node.nodeKind === 'coordinator') continue;
        assert.ok((upstreamOf.get(node.jobId) ?? 0) > 0, `node ${node.jobId} must not be dangling`);
    }

    // Two real dispatch hops carry the coordinator → root story and are tone-coded, never silent.
    const dispatchEdges = layout.edges.filter(edge => edge.kind === 'decompose'
        && edge.fromJobId === coordinatorNodeId('session-pm'));
    assert.equal(dispatchEdges.length, 2);
    assert.ok(dispatchEdges.every(edge => edge.backward === false && edge.selfLoop === false));
});

test('PR-T5: a single root trace gets NO coordinator box (no invented supervisor)', () => {
    // One root, one child: there is no dual fan-out and no homeless return to explain, so inventing a
    // PM box would be drawing a supervisor that nothing in the trace required.
    const solo = buildTraceDagLayout(trace(
        [pmNode('root', { title: '唯一任务' }), pmNode('child', { title: '下游' })],
        [dagEdge('e1', 'decompose', 'root', 'child')],
    ));
    assert.equal(solo.coordinatorSessionId, undefined);
    assert.equal(solo.coordinatorDispatchIds.length, 0, 'nothing was dispatched by a drawn coordinator');
    assert.ok(!solo.nodes.some(node => node.nodeKind === 'coordinator'), 'no synthetic box may be drawn');
    assert.equal(solo.nodes.length, 2, 'exactly the real job boxes, nothing more');

    // A trace with two roots but NO edges at all has no causal story, so it must not invent one either.
    const edgeless = buildTraceDagLayout(trace([pmNode('a'), pmNode('b')], []));
    assert.equal(edgeless.coordinatorSessionId, undefined);
});

test('PR-T5: a return_to_router hop back to the coordinator keeps its latency on the box it lands on', () => {
    // `return_to_router` names a SESSION, not a job. Before PR-T5 the `child-b → PM` hop had no box to
    // point at and was dropped; now it lands on the coordinator root and the hop's own latency must
    // survive the redraw — the "回流到总管用了多久" measurement is exactly what the panel needs.
    const layout = buildTraceDagLayout(trace(
        [pmNode('root-a'), pmNode('root-b'), pmNode('child-a'), pmNode('child-b')],
        [dagEdge('e1', 'decompose', 'root-a', 'child-a'),
         dagEdge('e2', 'decompose', 'root-b', 'child-b'),
         dagEdge('e-back', 'return_to_router', 'child-b', undefined,
             { toSessionId: 'session-pm', latencyMs: 850 })],
    ));
    assert.equal(layout.coordinatorSessionId, 'session-pm');
    const back = layout.edges.find(edge => edge.edgeId === 'e-back');
    assert.ok(back, 'the return hop must be drawn, not dropped');
    assert.equal(back!.toJobId, coordinatorNodeId('session-pm'), 'it lands on the coordinator root');
    assert.equal(back!.backward, true, 'a return to the left-most column is a backward hop');
    assert.equal(back!.tone, 'return');
    assert.equal(back!.latencyMs, 850, 'return_latencyMs is preserved through the layout');
    assert.ok(back!.labelX !== undefined && back!.labelY !== undefined);
});

test('PR-T5: an empty trace is still an empty graph with no coordinator fields polluting it', () => {
    const layout = buildTraceDagLayout(trace([]));
    assert.equal(layout.empty, true);
    assert.deepEqual([layout.width, layout.height, layout.nodes.length, layout.edges.length, layout.bands.length],
        [0, 0, 0, 0, 0]);
    assert.equal(layout.coordinatorDispatchIds.length, 0, 'the new field is present and empty, not undefined');
    assert.equal(layout.coordinatorSessionId, undefined, 'no session is invented for an empty trace');
    // A trace that once had edges but whose projection returned no nodes must still surface the drop.
    assert.equal(buildTraceDagLayout(trace([], [dagEdge('e', 'decompose', undefined, undefined)])).droppedEdges, 1);
});

test('PR-T5: the PM box label is a short, deterministic id and a localized role line', () => {
    assert.equal(coordinatorNodeId('session-pm'), 'coordinator:session-pm');
    assert.equal(coordinatorLabel('session-abc12345'), 'abc12345', 'the distinguishing suffix survives, the prefix does not');
    assert.equal(coordinatorLabel('session-abc12345').length <= 8, true, 'the label stays inside the box width');
    assert.ok(coordinatorRoleLabel('zh-CN').includes('PM'), 'the role reads as PM in Chinese');
    assert.ok(coordinatorRoleLabel('en').includes('Coordinator'), 'and as Coordinator in English');
});

// -------------------------------------------------------------------------------------------------
// PR-T5: the coordinator-session turn timeline
//
// The gateway projects the timeline; `timelineView` decides how to SHOW it. The four states a panel
// must tell apart are loading, fail-open unavailable (journal missing/unreadable), a real list, and a
// genuinely empty session. Turning "unavailable" into an empty list would claim a false thing, so the
// state machine is the contract worth pinning here.
// -------------------------------------------------------------------------------------------------

const turn = (overrides: Partial<import('../workbench-ui/src/telemetry-model.js').TimelineTurnRowSource> = {}) => ({
    turn: 1, steps: 3, toolCalls: 2, todoUpdates: 1, inputTokens: 100, outputTokens: 50, dispatchedJobs: [],
    ...overrides,
});

test('PR-T5: the timeline panel has four distinct states and never lies about them', () => {
    // Loading is its own state, distinct from "no turns yet".
    assert.deepEqual(timelineView(undefined, { loading: true }).state, 'loading');

    // A fail-open refusal (missing/unreadable journal) is NOT an empty list: it explains itself.
    const unavailable = timelineView({ available: false, reason: 'session_not_found', turns: [],
        summary: { totalTurns: 0, localOnlyTurns: 0, a2aTurns: 0, totalTokens: 0 } });
    assert.equal(unavailable.state, 'unavailable');
    assert.match(unavailable.notice ?? '', /session_not_found/);
    assert.deepEqual(unavailable.rows, []);

    // A real session that genuinely had zero turns is a different state, with a real measurement.
    const empty = timelineView({ available: true, turns: [], summary: { totalTurns: 0, localOnlyTurns: 0,
        a2aTurns: 0, totalTokens: 0 } });
    assert.equal(empty.state, 'empty');

    // And no response at all before the promise resolves is not "empty" either.
    assert.equal(timelineView(undefined).state, 'empty');
});

test('PR-T5: a turn list renders durations, counters and anchored jobs as display strings', () => {
    const view = timelineView({ available: true, turns: [
        turn({ turn: 1, durationMs: 1_250, steps: 3, toolCalls: 2, todoUpdates: 1, inputTokens: 100, outputTokens: 50 }),
        turn({ turn: 2, steps: 0, dispatchedJobs: [{ jobId: 'job-7', traceId: 'trace-9', title: 'grep the log', executionStatus: 'completed' }] }),
        turn({ turn: 3, reason: 'canceled' }),
    ], summary: { totalTurns: 3, localOnlyTurns: 1, a2aTurns: 1, totalDurationMs: 15_000, totalTokens: 600 } });

    assert.equal(view.state, 'list');
    const [first, jobTurn, canceled] = view.rows;
    assert.equal(first!.duration, '1.3 s');
    assert.equal(first!.steps, '3');
    assert.equal(first!.toolCalls, '2');
    assert.equal(first!.tokens, '150');
    // A turn with no anchor renders an em dash for a duration that was never closed.
    assert.equal(canceled!.duration, '—');
    assert.equal(canceled!.reason, 'canceled');
    // Dispatched jobs are projected to ids/traces/labels/status, never to raw blob text.
    assert.deepEqual(jobTurn!.jobs, [{ jobId: 'job-7', traceId: 'trace-9', label: 'grep the log', status: 'completed' }]);
    const byKey = new Map(view.summary.map(row => [row.key, row.value]));
    assert.equal(byKey.get('turns'), '3');
    assert.equal(byKey.get('a2a'), '1');
    assert.equal(byKey.get('localOnly'), '1');
    assert.equal(byKey.get('tokens'), '600');
    assert.equal(byKey.get('duration'), '15 s');
});

test('PR-T5: labels are clipped to intact code points, never a lone surrogate', () => {
    assert.equal(clipText('short', 40), 'short');
    assert.equal(clipText('a'.repeat(50), 10), 'aaaaaaaaa…');
    // A job title that is untrusted text is truncated, but a surrogate pair is never split.
    assert.ok(Array.from(clipText('骨架'.repeat(30), 10)).every(ch => ch !== '\uFFFD'));
    // Emoji occupy a full code point and are preserved whole when the budget allows.
    assert.equal(clipText('🚀'.repeat(3), 2), '🚀…');
});

test('PR-T5: the primary coordinator is the session that dispatched the most work, deterministically', () => {
    const profile = (sessionId: string, routedOutCount: number, routerRatio: number) =>
        ({ sessionId, executedAttempts: 0, executedMs: 0, executedTokens: 0, routedOutCount,
            delegatedMs: 0, routerRatio });
    // The PM dispatched the most tasks, so it wins even though another session has a higher ratio.
    assert.equal(primaryCoordinatorSession({ sessionProfiles: [
        profile('session-worker', 1, 0.1), profile('session-pm', 5, 0.9),
    ] }), 'session-pm');
    // Same dispatch count → the coordinatOR (higher routed share) wins.
    assert.equal(primaryCoordinatorSession({ sessionProfiles: [
        profile('session-a', 3, 0.5), profile('session-b', 3, 0.8),
    ] }), 'session-b');
    // Tie → deterministic code-point order, with no dependence on insertion order.
    assert.equal(primaryCoordinatorSession({ sessionProfiles: [profile('session-b', 2, 0.5), profile('session-a', 2, 0.5)] }), 'session-a');
    // No profiles but an origin on the nodes falls back to that origin.
    assert.equal(primaryCoordinatorSession({ sessionProfiles: [], nodes: [{ originSessionId: 'session-pm' }] }), 'session-pm');
});

test('PR-T5 M1: un-anchored dispatches are surfaced, never dropped, and keep the panel out of "empty"', () => {
    const view = timelineView({ available: true, turns: [], unmatchedJobs: [
        { jobId: 'job-x', traceId: 'trace-x', title: '  孤儿派发  ', executionStatus: 'working' },
        { jobId: 'job-y', executionStatus: 'completed' }, // no traceId → its own trace
    ], summary: { totalTurns: 0, localOnlyTurns: 0, a2aTurns: 0, totalTokens: 0 } });
    assert.equal(view.state, 'list', 'real work exists even when no turn anchors it');
    assert.deepEqual(view.unmatchedJobs.map(job => [job.jobId, job.traceId, job.label, job.status]), [
        ['job-x', 'trace-x', '孤儿派发', 'working'],
        ['job-y', 'job-y', 'job-y', 'completed'],
    ]);
    // The summary label no longer claims "local exploration": a turn with no anchored dispatch is
    // described as exactly that (M1 wording).
    const localOnly = view.summary.find(row => row.key === 'localOnly')!;
    assert.equal(localOnly.label, '未匹配派发轮次');
    assert.equal(localOnly.label.includes('本地探索'), false);

    // Without un-anchored jobs an empty session is still honestly empty.
    assert.equal(timelineView({ available: true, turns: [], unmatchedJobs: [],
        summary: { totalTurns: 0, localOnlyTurns: 0, a2aTurns: 0, totalTokens: 0 } }).state, 'empty');
    // Loading and unavailable carry an empty list, never a phantom one.
    assert.deepEqual(timelineView(undefined, { loading: true }).unmatchedJobs, []);
    assert.deepEqual(timelineView({ available: false, turns: [],
        summary: { totalTurns: 0, localOnlyTurns: 0, a2aTurns: 0, totalTokens: 0 } }).unmatchedJobs, []);
});

// ---------------------------------------------------------------------------------------------
// PR-T7: workspace grouping / filtering, readable titles, DAG badge width, spanning message arc
// ---------------------------------------------------------------------------------------------

test('PR-T7: traces group by workspace and fold merged worktrees into the same group', () => {
    const traces = [
        summary('trace-a', { workspaceLabel: '1acp', workspacePath: '/Users/x/1acp', endedAt: '2026-12-05T03:00:00.000Z' }),
        // A merged worktree trace resolves to the SAME workspace as its main repo: it must join that group.
        summary('trace-b', { workspaceLabel: '1acp', workspacePath: '/Users/x/1acp', endedAt: '2026-12-05T02:00:00.000Z' }),
        summary('trace-c', { workspaceLabel: 'offical-website', workspacePath: '/Users/x/offical-website', endedAt: '2026-12-05T01:00:00.000Z' }),
        summary('trace-d', {}, ), // no workspace → 未归属
    ];
    const groups = groupTracesByWorkspace(traces);
    assert.equal(groups.length, 3, 'two 1acp + one offical-website + one 未归属 = three distinct groups');
    // Groups sort by the most recent trace inside them (newest first).
    assert.equal(groups[0]!.label, '1acp');
    assert.deepEqual(groups[0]!.traces.map(item => item.traceId).sort(), ['trace-a', 'trace-b']);
    const unassigned = groups.find(group => group.label === UNASSIGNED_WORKSPACE)!;
    assert.deepEqual(unassigned.traces.map(item => item.traceId), ['trace-d']);
    assert.equal(traceWorkspaceLabel(summary('x')), UNASSIGNED_WORKSPACE);
});

test('PR-T7: workspace filter capsules count traces, sort by recency and filter by key', () => {
    const traces = [
        summary('a', { workspaceLabel: '1acp', workspacePath: '/Users/x/1acp', endedAt: '2026-12-05T01:00:00.000Z' }),
        summary('b', { workspaceLabel: '1acp', workspacePath: '/Users/x/1acp', endedAt: '2026-12-05T02:00:00.000Z' }),
        summary('c', { workspaceLabel: 'offical-website', workspacePath: '/Users/x/offical-website', endedAt: '2026-12-05T05:00:00.000Z' }),
        summary('d', { endedAt: '2026-12-05T00:30:00.000Z' }),
    ];
    const options = traceWorkspaceFilterOptions(traces);
    // S2: capsules are ordered by most recent activity, NOT count descending (offical-website is newer than 1acp).
    assert.equal(options[0]!.label, 'offical-website');
    assert.equal(options[1]!.label, '1acp');
    const oneacp = options.find(option => option.label === '1acp')!;
    const unassigned = options.find(option => option.label === UNASSIGNED_WORKSPACE)!;
    assert.equal(oneacp.count, 2);
    assert.equal(unassigned.count, 1);
    // Selecting a workspace by its key shows only that workspace's traces.
    assert.deepEqual(filterTraces(traces, { workspace: oneacp.key }).map(item => item.traceId), ['a', 'b']);
    assert.deepEqual(filterTraces(traces, { workspace: unassigned.key }).map(item => item.traceId), ['d']);
});

test('PR-T7 (S1): distinct workspace paths with the same basename stay in separate groups', () => {
    const traces = [
        summary('a', { workspaceLabel: '1acp', workspacePath: '/Users/alice/1acp', endedAt: '2026-12-05T02:00:00.000Z' }),
        summary('b', { workspaceLabel: '1acp', workspacePath: '/Users/bob/1acp', endedAt: '2026-12-05T01:00:00.000Z' }),
    ];
    const groups = groupTracesByWorkspace(traces);
    assert.equal(groups.length, 2, 'two different roots named 1acp must not merge');
    assert.deepEqual(groups.map(g => g.workspacePath), ['/Users/alice/1acp', '/Users/bob/1acp']);
    assert.deepEqual(filterTraces(traces, { workspace: groups[0]!.key }).map(t => t.traceId), ['a']);
});

test('PR-T7: search matches title, workspace label and coordinator session title', () => {
    const traces = [
        summary('trace-1', { title: '网站改版', workspaceLabel: 'offical-website' }),
        summary('trace-2', { title: '重构数据层', workspaceLabel: '1acp', coordinatorSessionTitle: '主管-重构' }),
        summary('trace-3', { workspaceLabel: '1acp' }),
    ];
    assert.deepEqual(filterTraces(traces, { query: '网站' }).map(item => item.traceId), ['trace-1']);
    assert.deepEqual(filterTraces(traces, { query: 'offical-website' }).map(item => item.traceId), ['trace-1']);
    assert.deepEqual(filterTraces(traces, { query: '重构' }).map(item => item.traceId), ['trace-2']);
    assert.deepEqual(filterTraces(traces, { query: 'trace-3' }).map(item => item.traceId), ['trace-3']);
});

test('PR-T7: readable titles fall back from title → coordinatorSessionTitle → traceId', () => {
    assert.equal(traceDisplayTitle(summary('t1', { title: 'T' })), 'T');
    assert.equal(traceDisplayTitle(summary('t2', { coordinatorSessionTitle: '协' })), '协');
    assert.equal(traceDisplayTitle(summary('t3')), 't3');
    assert.equal(traceShortTitle(summary('trace-very-long-id-here')), shortTraceId('trace-very-long-id-here'));
});

test('PR-T7: DAG coordinator/peer boxes prefer a readable session title and reserve badge width', () => {
    // Two dangling roots from one origin → a synthetic coordinator ("总管 PM") box is drawn.
    const longTitle = '一个非常非常非常非常非常非常非常非常非常非常非常非常非常非常长的中文标题';
    const layout = buildTraceDagLayout(
        trace(
            [dagNode('root-1', { originSessionId: 'pm' }), dagNode('root-2', { originSessionId: 'pm' })],
            [dagEdge('m', 'cross_session_msg', 'root-1', undefined, { toSessionId: 'peer' })],
        ),
        { sessionTitles: { pm: longTitle, peer: '协作者标题' }, workspaceLabel: '1acp' },
    );
    const coordinator = layout.nodes.find(node => node.nodeKind === 'coordinator');
    assert.ok(coordinator, 'a coordinator root exists for two dangling roots');
    // The badge occupies DAG_NODE_BADGE_EM; the label must not spill into it.
    assert.ok(displayWidthEm(coordinator!.label) <= DAG_NODE_LABEL_MAX_EM - DAG_NODE_BADGE_EM,
        `the label ${coordinator!.label} must fit beside the PM badge`);
    const peer = layout.nodes.find(node => node.nodeKind === 'peer_session');
    assert.ok(peer, 'a collaborator box exists for the message peer');
    assert.ok(displayWidthEm(peer!.label) <= DAG_NODE_LABEL_MAX_EM - DAG_NODE_BADGE_EM,
        `the peer label ${peer!.label} must fit beside the MSG badge`);
    // Without a session title the coordinator falls back to `${workspaceLabel} PM`, then the short id.
    const fallback = buildTraceDagLayout(
        trace([dagNode('x-1', { originSessionId: 'pm2' }), dagNode('x-2', { originSessionId: 'pm2' })],
            [dagEdge('m2', 'cross_session_msg', 'x-1', undefined, { toSessionId: 'peer2' })]),
        { workspaceLabel: '1acp' },
    );
    const fb = fallback.nodes.find(node => node.nodeKind === 'coordinator');
    assert.equal(fb!.label, '1acp PM');
});

test('PR-T7: a cross-session message spanning columns arches over the intermediate column', () => {
    // root(0) → a(1) → b(2); a message from root to b skips column 1.
    const layout = buildTraceDagLayout(trace(
        [dagNode('root'), dagNode('a'), dagNode('b')],
        [dagEdge('d1', 'decompose', 'root', 'a'),
         dagEdge('d2', 'decompose', 'a', 'b'),
         dagEdge('msg', 'cross_session_msg', 'root', 'b')],
    ));
    const byId = new Map(layout.nodes.map(node => [node.jobId, node]));
    assert.equal(byId.get('root')!.layer + 2, byId.get('b')!.layer, 'the message spans more than one column');
    const message = layout.edges.find(edge => edge.edgeId === 'msg');
    assert.ok(message, 'the spanning message edge is drawn');
    // Parse `M x0 y0 C x1 y1, x2 y2, x3 y3`: the cubic control points (x1,y1),(x2,y2) must sit ABOVE
    // the start y0 (= the box's top center y), i.e. a top arch, not a straight line through the gaps.
    const numbers = message!.path.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
    assert.ok(numbers.length >= 8, `expected 8+ numbers in the path, got ${message!.path}`);
    const [startY] = [numbers[1]!];
    const controlYs = [numbers[3]!, numbers[5]!];
    const endY = numbers[7]!;
    for (const controlY of controlYs) {
        assert.ok(controlY < startY, `control y ${controlY} must be above the start ${startY} (top arch)`);
    }
    assert.equal(endY, startY, 'the arc returns to the same vertical level as both box tops');
});

test('PR-T7 (M2): span=3 and span=4 forward cross_session_msg top arches never clip above viewBox, and backward messages use bottom arc', () => {
    // 4-column chain n0(0)→n1(1)→n2(2)→n3(3) plus peer(4):
    // - forward msg n1→peer-a has span=3 (layer 1 → layer 4);
    // - forward msg n0→peer-b has span=4 (layer 0 → layer 4).
    const forwardLayout = buildTraceDagLayout(trace(
        [dagNode('n0'), dagNode('n1'), dagNode('n2'), dagNode('n3')],
        [
            dagEdge('d1', 'decompose', 'n0', 'n1'),
            dagEdge('d2', 'decompose', 'n1', 'n2'),
            dagEdge('d3', 'decompose', 'n2', 'n3'),
            dagEdge('msg-span3', 'cross_session_msg', 'n1', undefined, { toSessionId: 'peer-a', latencyMs: 1200 }),
            dagEdge('msg-span4', 'cross_session_msg', 'n0', undefined, { toSessionId: 'peer-b', latencyMs: 482064 }),
        ],
    ));
    for (const id of ['msg-span3', 'msg-span4']) {
        const edge = forwardLayout.edges.find(e => e.edgeId === id);
        assert.ok(edge, `${id} must be rendered`);
        const nums = edge!.path.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
        assert.ok(nums.length >= 8);
        const startY = nums[1]!;
        const ctrlY1 = nums[3]!;
        const ctrlY2 = nums[5]!;
        const endY = nums[7]!;
        assert.ok(ctrlY1 < startY && ctrlY2 < endY, `${id} must arch above startY=${startY}/endY=${endY}`);
        assert.ok(ctrlY1 >= 8 && ctrlY2 >= 8, `${id} control points (${ctrlY1}, ${ctrlY2}) must stay >= 8 inside viewBox`);
        assert.ok(edge!.labelY >= 16, `${id} labelY=${edge!.labelY} must stay >= 16 so 10px text + stroke halo never clips`);
        assert.ok(edge!.labelY <= forwardLayout.height, `${id} labelY must stay within layout.height=${forwardLayout.height}`);
    }
    // Backward cross_session_msg (n3→n0) must route via bottom arc (ctrlY > startY), not top arch.
    const backLayout = buildTraceDagLayout(trace(
        [dagNode('n0'), dagNode('n1'), dagNode('n2'), dagNode('n3')],
        [
            dagEdge('d1', 'decompose', 'n0', 'n1'),
            dagEdge('d2', 'decompose', 'n1', 'n2'),
            dagEdge('d3', 'decompose', 'n2', 'n3'),
            dagEdge('msg-back', 'cross_session_msg', 'n3', 'n0', { latencyMs: 500 }),
        ],
    ));
    const back = backLayout.edges.find(e => e.edgeId === 'msg-back');
    assert.ok(back, 'backward cross_session_msg must be rendered');
    const backNums = back!.path.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
    assert.ok(backNums[3]! > backNums[1]! && backNums[5]! > backNums[1]!,
        `backward cross_session_msg must route via bottom arc (ctrlY > startY), got ${back!.path}`);
});

test('PR-T8: timelineView formats todo created/updated/closed breakdown for turns and summary', () => {
    const zh = timelineView({
        available: true,
        turns: [
            { turn: 1, durationMs: 2_000, steps: 2, toolCalls: 1, todoUpdates: 10, todoCreated: 5, todoUpdated: 4, todoClosed: 4, inputTokens: 10, outputTokens: 5, dispatchedJobs: [] },
            { turn: 2, durationMs: 1_000, steps: 1, toolCalls: 0, todoUpdates: 0, todoCreated: 0, todoUpdated: 0, todoClosed: 0, inputTokens: 0, outputTokens: 0, dispatchedJobs: [] },
        ],
        summary: { totalTurns: 2, localOnlyTurns: 2, a2aTurns: 0, totalDurationMs: 3_000, totalTokens: 15, totalTodoCreated: 5, totalTodoUpdated: 4, totalTodoClosed: 4 },
    }, { language: 'zh-CN' });
    assert.equal(zh.rows[0]!.todoSummary, '新建 5 · 更新 4 · 关闭 4');
    assert.equal(zh.rows[1]!.todoSummary, '0');
    const todosMetric = zh.summary.find(m => m.key === 'todos');
    assert.ok(todosMetric, 'summary includes todos breakdown when non-zero');
    assert.equal(todosMetric!.value, '5 / 4 / 4');

    // Legacy payload without breakdown fields falls back cleanly to todoUpdates string.
    const legacy = timelineView({
        available: true,
        turns: [{ turn: 1, steps: 1, toolCalls: 0, todoUpdates: 7, inputTokens: 0, outputTokens: 0, dispatchedJobs: [] }],
        summary: { totalTurns: 1, localOnlyTurns: 1, a2aTurns: 0, totalTokens: 0 },
    }, { language: 'zh-CN' });
    assert.equal(legacy.rows[0]!.todoSummary, '7');
    assert.equal(legacy.summary.find(m => m.key === 'todos'), undefined);
});

// -------------------------------------------------------------------------------------------------
// PR-T9: vertical Git branch tree — lane reuse, concurrency, and silent-run collapsing
// -------------------------------------------------------------------------------------------------

interface SimpleTurn {
    jobId?: string;
    traceId?: string;
    title?: string;
    childSessionId?: string;
    returnTurn?: number;
    branchKind?: 'dispatch' | 'review' | 'rework';
    executionStatus?: string;
    failureReason?: 'timeout' | 'cancelled' | 'rejected' | 'auth' | 'quota' | 'permission' | 'rate_limit' | 'budget' | 'unknown';
    gate?: { status: 'passed' | 'rejected' | 'pending' | 'none'; kinds: Array<'review' | 'acceptance' | 'approval' | 'workflow'>; reviewRounds?: number; attempts?: number };
}

/**
 * A tiny branch-tree fixture: `turns` is a map of turnNo → { dispatched, returned } where each sub-task
 * may be a string (jobId, dispatched here, returnTurn 0=never) or an object. Returns a minimal
 * `AcpSessionTimeline`-shaped object the layout can consume.
 */
function treeTimeline(turns: Record<number, { dispatched?: SimpleTurn[]; returned?: SimpleTurn[] }>): AcpSessionTimeline {
    const rows = Object.keys(turns).sort((a, b) => Number(a) - Number(b)).map(turnNo => {
        const spec = turns[Number(turnNo)]!;
        const jobs = (spec.dispatched ?? []).map(s => {
            const base = typeof s === 'string'
                ? { jobId: s, title: s }
                : { jobId: s.jobId!, title: s.title ?? s.jobId!, ...(s.childSessionId ? { childSessionId: s.childSessionId } : {}), ...(s.failureReason ? { failureReason: s.failureReason } : {}), ...(s.gate ? { gate: s.gate } : {}) };
            return { ...base, traceId: typeof s === 'string' ? base.jobId : (s.traceId ?? base.jobId), executionStatus: typeof s === 'string' ? 'completed' : (s.executionStatus ?? 'completed'), branchKind: (typeof s === 'string' ? 'dispatch' : s.branchKind ?? 'dispatch') };
        });
        const returned = (spec.returned ?? []).map(s => {
            const jobId = typeof s === 'string' ? s : s.jobId!;
            return {
                jobId, title: typeof s === 'string' ? jobId : (s.title ?? jobId),
                traceId: typeof s === 'string' ? jobId : (s.traceId ?? jobId),
                executionStatus: typeof s === 'string' ? 'completed' : (s.executionStatus ?? 'completed'),
                ...(typeof s === 'string' ? {} : s.childSessionId ? { childSessionId: s.childSessionId } : {}),
                ...(typeof s === 'string' ? {} : s.failureReason ? { failureReason: s.failureReason } : {}),
                ...(typeof s === 'string' ? {} : s.gate ? { gate: s.gate } : {}),
                branchKind: typeof s === 'string' ? 'dispatch' : s.branchKind ?? 'dispatch',
            };
        });
        return {
            turn: Number(turnNo), steps: 1, toolCalls: 0, todoUpdates: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0,
            dispatchedJobs: jobs,
            returnedJobs: returned.map(job => ({ ...job, returnTurn: Number(turnNo) })),
            crossSessionMessages: [],
        };
    });
    return {
        sessionId: 'session-tree', available: true,
        turns: rows,
        unmatchedJobs: [],
        summary: { totalTurns: rows.length, totalSteps: 0, totalToolCalls: 0, totalTodoUpdates: 0, a2aTurns: 0, localOnlyTurns: rows.length, totalTokens: 0 },
    };
}

test('PR-T9: branch A (T2→T4) holds lane 1 and releases it, so branch B (T5→T7) reuses lane 1; maxLane stays 1', () => {
    const timeline = treeTimeline({
        1: {}, 2: { dispatched: [{ jobId: 'A' }] }, 3: {}, 4: { returned: [{ jobId: 'A' }] },
        5: { dispatched: [{ jobId: 'B' }] }, 6: {}, 7: { returned: [{ jobId: 'B' }] },
    });
    const layout = buildBranchTreeLayout(timeline);
    assert.equal(layout.maxLane, 1, 'two sequential branches MUST reuse the same lane; maxLane must never grow to 2');
    const rowOfTurn = (no: number) => layout.rows.find(row => row.kind === 'turn' && row.turns[0]!.turn === no)!;
    const forkA = rowOfTurn(2).forks.find(fork => fork.jobId === 'A')!;
    const mergeA = rowOfTurn(4).merges.find(merge => merge.jobId === 'A')!;
    const forkB = rowOfTurn(5).forks.find(fork => fork.jobId === 'B')!;
    const mergeB = rowOfTurn(7).merges.find(merge => merge.jobId === 'B')!;
    assert.equal(forkA.lane, 1);
    assert.equal(mergeA.lane, 1);
    assert.equal(forkB.lane, 1, 'branch B reuses lane 1 freed by branch A');
    assert.equal(mergeB.lane, 1);
});

test('PR-T9: concurrent branches A (T2→T6) and B (T3→T6) use lanes 1 and 2, merge together at T6, then C reuses lane 1', () => {
    const timeline = treeTimeline({
        1: {}, 2: { dispatched: [{ jobId: 'A' }] }, 3: { dispatched: [{ jobId: 'B' }] },
        6: { returned: [{ jobId: 'A' }, { jobId: 'B' }] }, 7: { dispatched: [{ jobId: 'C' }] },
    });
    const layout = buildBranchTreeLayout(timeline);
    assert.equal(layout.maxLane, 2, 'two concurrent branches need exactly two lanes');
    const rowOfTurn = (no: number) => layout.rows.find(row => row.kind === 'turn' && row.turns[0]!.turn === no)!;
    assert.equal(rowOfTurn(2).forks.find(fork => fork.jobId === 'A')!.lane, 1);
    assert.equal(rowOfTurn(3).forks.find(fork => fork.jobId === 'B')!.lane, 2);
    const mergeRow = rowOfTurn(6);
    assert.equal(mergeRow.merges.length, 2, 'both branches merge back into the same turn at once');
    assert.equal(mergeRow.merges.map(merge => merge.lane).sort().join(','), '1,2');
    assert.equal(mergeRow.merges.some(merge => merge.jobId === 'A'), true);
    assert.equal(mergeRow.merges.some(merge => merge.jobId === 'B'), true);
    // After both merge at T6, lane 1 is free again: C at T7 reuses it.
    assert.equal(rowOfTurn(7).forks.find(fork => fork.jobId === 'C')!.lane, 1);
});

test('PR-T9: silent local-only turns collapse into one row, and expand back into per-turn rows', () => {
    const timeline = treeTimeline({
        1: {}, 2: {}, 3: {}, 4: {}, 5: {}, 6: { dispatched: [{ jobId: 'Z' }] },
    });
    const collapsed = buildBranchTreeLayout(timeline);
    const collapsedRow = collapsed.rows.find(row => row.kind === 'collapsed' && row.runKey === 'T1-T5');
    assert.ok(collapsedRow, 'T1–T5 with no activity must collapse to a single run row');
    assert.equal((collapsedRow! as { turnCount: number }).turnCount, 5);
    assert.equal(collapsed.rows.filter(row => row.kind === 'collapsed').length, 1);

    // Expanding the run yields the underlying turns as ordinary rows.
    const expanded = buildBranchTreeLayout(timeline, { expandedRuns: new Set(['T1-T5']) });
    assert.equal(expanded.rows.filter(row => row.kind === 'turn' && row.turns.length === 1).length, 6);
    assert.equal(expanded.rows.some(row => row.kind === 'collapsed'), false);
});

test('PR-T9: an unfinished branch (no returnTurn) keeps its lane open through the bottom', () => {
    const timeline = treeTimeline({
        1: {}, 2: { dispatched: [{ jobId: 'RUN' }] }, 3: {}, 4: {},
    });
    const layout = buildBranchTreeLayout(timeline);
    assert.equal(layout.maxLane, 1);
    const lastRow = layout.rows[layout.rows.length - 1]!;
    // The open branch must still be drawn as a through-rail on the last row (kind 'turn' or 'collapsed').
    assert.equal(lastRow.passingLanes.some(pass => pass.branchKey === 'RUN'), true, 'open branch rail reaches the bottom');
});

test('PR-T9: a branch that spans a collapsed run keeps its rail on the collapsed row and releases the lane where it merges', () => {
    // A forks at T2; T3–T6 are pure-local (a collapsed run); A merges at T7.
    const timeline = treeTimeline({
        1: {}, 2: { dispatched: [{ jobId: 'A' }] },
        3: {}, 4: {}, 5: {}, 6: {},
        7: { returned: [{ jobId: 'A' }] },
    });
    const layout = buildBranchTreeLayout(timeline);
    assert.equal(layout.maxLane, 1);
    const collapsedRow = layout.rows.find(row => row.kind === 'collapsed');
    assert.ok(collapsedRow, 'T3–T6 must collapse to a single run row');
    assert.equal(collapsedRow!.runKey, 'T3-T6');
    // The rail must be present ON the collapsed row: otherwise the picture breaks across the fold.
    assert.equal(collapsedRow!.passingLanes.some(pass => pass.branchKey === 'A'), true,
        'the collapsed row carries the through-rail for a branch spanning it');
    assert.equal(collapsedRow!.passingLanes.find(pass => pass.branchKey === 'A')!.lane, 1);
    // The merge row releases the lane: no passing rail there, and the merge is recorded on lane 1.
    const mergeRow = layout.rows.find(row => row.kind === 'turn' && row.turns[0]!.turn === 7)!;
    assert.equal(mergeRow.merges.some(merge => merge.branchKey === 'A' && merge.lane === 1), true);
    assert.equal(mergeRow.passingLanes.some(pass => pass.branchKey === 'A'), false, 'the merged lane is released, not still passing');
    // The lane is genuinely free afterwards: a later fork reuses lane 1 and maxLane never grew.
    const after = treeTimeline({
        1: {}, 2: { dispatched: [{ jobId: 'A' }] }, 3: {}, 4: {}, 5: {}, 6: {}, 7: { returned: [{ jobId: 'A' }] },
        8: { dispatched: [{ jobId: 'B' }] },
    });
    const afterLayout = buildBranchTreeLayout(after);
    assert.equal(afterLayout.maxLane, 1, 'the freed lane is reused; maxLane stays 1');
});

test('PR-T9: fork + same-turn round-trip + still-open mixed — maxLane equals the peak concurrency, never more', () => {
    // T2: A forks (stays open). T3: B forks AND returns on the same turn (round-trip).
    // T4: C forks. Peak concurrency = A + B + C? No: B is released on T3, so peak = A + B at T3 (2),
    // then A + C at T4 (2). maxLane must be exactly 2, never 3.
    const timeline = treeTimeline({
        1: {},
        2: { dispatched: [{ jobId: 'A' }] },
        3: { dispatched: [{ jobId: 'B' }], returned: [{ jobId: 'B' }] },
        4: { dispatched: [{ jobId: 'C' }] },
        5: {},
    });
    const layout = buildBranchTreeLayout(timeline);
    assert.equal(layout.maxLane, 2, 'a same-turn round-trip does not permanently widen the tree');
    const rowOf = (no: number) => layout.rows.find(row => row.kind === 'turn' && row.turns[0]!.turn === no)!;
    assert.equal(rowOf(2).forks.find(fork => fork.jobId === 'A')!.lane, 1);
    // B is a same-turn round trip: it is recorded as both a fork and a merge on T3, and as sameTurnBranches.
    assert.equal(rowOf(3).sameTurnBranches.some(fork => fork.branchKey === 'B'), true, 'B is a same-turn loop');
    assert.equal(rowOf(3).merges.some(merge => merge.branchKey === 'B'), true);
    // C reuses a lane (1 or 2) but the tree never needed a third column.
    assert.ok(rowOf(4).forks.find(fork => fork.jobId === 'C')!.lane <= 2);
    // A is still open at the bottom: it is a passing rail on the last row.
    const lastRow = layout.rows[layout.rows.length - 1]!;
    assert.equal(lastRow.passingLanes.some(pass => pass.branchKey === 'A'), true, 'A stays open to the bottom');
});

test('PR-T12: branchTreeToneForIdentity linear-probes past colliding active tones', () => {
    // Both 'session-a' and 'worker-1' hash to the same base palette bucket (`p5`).
    const baseA = branchTreeToneForIdentity('session-a');
    const baseB = branchTreeToneForIdentity('worker-1');
    assert.equal(baseA, baseB, 'fixture precondition: both identities collide on the same raw hash bucket');
    // With `baseA` already held by an active concurrent branch, `worker-1` must probe to the next slot.
    const probed = branchTreeToneForIdentity('worker-1', new Set([baseA]));
    assert.notEqual(probed, baseA, 'linear probe must avoid colliding with an active concurrent tone');
    assert.match(probed, /^p[0-7]$/);
});

test('PR-T12: concurrent parallel branches with colliding hashes and identical branchKind receive DISTINCT palette tones', () => {
    // 'session-a' and 'worker-1' collide on the same raw FNV-1a bucket; without linear probing in
    // `buildBranchTreeLayout`, both branches would share a tone and this assertion turns RED.
    const timeline = treeTimeline({
        1: { dispatched: [
            { jobId: 'rev-1', childSessionId: 'session-a', branchKind: 'review' },
            { jobId: 'rev-2', childSessionId: 'worker-1', branchKind: 'review' },
            { jobId: 'rev-3', childSessionId: 'session-r3', branchKind: 'review' },
        ] },
        2: {},
        3: { returned: [{ jobId: 'rev-1' }, { jobId: 'rev-2' }, { jobId: 'rev-3' }] },
    });
    const layout = buildBranchTreeLayout(timeline);
    const t1 = layout.rows.find(row => row.kind === 'turn' && row.turns[0]!.turn === 1)!;
    const tones = t1.forks.map(fork => fork.tone);
    assert.equal(new Set(tones).size, 3, `three concurrent branches (including a hash collision) must get 3 distinct palette tones, got: ${tones.join(',')}`);
    for (const tone of tones) assert.match(tone, /^p[0-7]$/, 'branch tones come from the 8-color palette, not branchKind');
});

test('PR-T12: the same childSessionId keeps one stable color across multiple dispatches, and fork/passing/merge share the exact same tone', () => {
    const timeline = treeTimeline({
        1: { dispatched: [{ jobId: 'j-1', childSessionId: 'session-worker-shared', branchKind: 'dispatch' }] },
        2: {},
        3: { returned: [{ jobId: 'j-1' }] },
        4: { dispatched: [{ jobId: 'j-2', childSessionId: 'session-worker-shared', branchKind: 'rework' }] },
        5: { returned: [{ jobId: 'j-2' }] },
    });
    const layout = buildBranchTreeLayout(timeline);
    const rowOf = (no: number) => layout.rows.find(row => row.kind === 'turn' && row.turns[0]!.turn === no)!;
    const fork1 = rowOf(1).forks[0]!;
    const pass2 = rowOf(2).passingLanes.find(p => p.branchKey === 'j-1')!;
    const merge3 = rowOf(3).merges[0]!;
    const fork2 = rowOf(4).forks[0]!;
    const merge5 = rowOf(5).merges[0]!;
    assert.match(fork1.tone, /^p[0-7]$/);
    assert.equal(pass2.tone, fork1.tone, 'passing rail keeps the exact fork color');
    assert.equal(merge3.tone, fork1.tone, 'merge badge keeps the exact fork color');
    assert.equal(fork2.tone, fork1.tone, 'same childSessionId keeps the exact same color on rework');
    assert.equal(merge5.tone, fork1.tone, 'rework merge keeps the exact same color');
});

test('PR-T13: failed/canceled jobs become orphan terminations (no merge to trunk) and release their lanes for reuse', () => {
    const timeline = treeTimeline({
        1: { dispatched: [{ jobId: 'bad-1', executionStatus: 'failed', failureReason: 'timeout', gate: { status: 'none', kinds: [] } }] },
        2: {},
        3: { returned: [{ jobId: 'bad-1', executionStatus: 'failed', failureReason: 'timeout' }] },
        4: { dispatched: [{ jobId: 'ok-2', executionStatus: 'completed', gate: { status: 'passed', kinds: ['review'], reviewRounds: 2, attempts: 2 } }] },
        5: { returned: [{ jobId: 'ok-2', executionStatus: 'completed' }] },
    });
    const layout = buildBranchTreeLayout(timeline);
    const rowOf = (no: number) => layout.rows.find(row => row.kind === 'turn' && row.turns[0]!.turn === no)!;
    assert.equal(rowOf(1).forks[0]!.orphan, true, 'failed fork is flagged orphan');
    assert.equal(rowOf(3).merges.length, 0, 'orphan branch must NOT merge back into trunk');
    assert.equal(rowOf(3).terminations.length, 1, 'orphan branch terminates on its own lane');
    assert.equal(rowOf(3).terminations[0]!.failureReason, 'timeout');
    assert.equal(layout.maxLane, 1, 'terminated orphan branch releases its lane for ok-2 to reuse');
    assert.equal(rowOf(5).merges.length, 1, 'successful ok-2 still merges normally into trunk');
    assert.deepEqual(layout.gateSummary, { total: 2, gated: 1, passed: 1, rejected: 0, pending: 0, ungated: 1, orphans: 1 });
});

test('PR-T14: buildBranchTreeLayout extracts trace swimlanes and focusedTraceId isolates one swimlane while collapsing unrelated turns', () => {
    const timeline = treeTimeline({
        1: { dispatched: [{ jobId: 'a1', traceId: 'trace-A', title: 'Task A', executionStatus: 'completed', gate: { status: 'passed', kinds: ['review'] } }] },
        2: { returned: [{ jobId: 'a1', traceId: 'trace-A', executionStatus: 'completed' }] },
        3: { dispatched: [{ jobId: 'b1', traceId: 'trace-B', title: 'Task B', executionStatus: 'failed', failureReason: 'timeout', gate: { status: 'none', kinds: [] } }] },
        4: { returned: [{ jobId: 'b1', traceId: 'trace-B', executionStatus: 'failed' }] },
        5: { dispatched: [{ jobId: 'b2', traceId: 'trace-B', title: 'Task B rework', executionStatus: 'completed', gate: { status: 'passed', kinds: ['review'] } }] },
        6: { returned: [{ jobId: 'b2', traceId: 'trace-B', executionStatus: 'completed' }] },
    });
    const full = buildBranchTreeLayout(timeline);
    assert.equal(full.swimlanes?.length, 2, 'full session lists both trace swimlanes');
    assert.equal(full.swimlanes![0]!.traceId, 'trace-A');
    assert.equal(full.swimlanes![0]!.jobCount, 1);
    assert.equal(full.swimlanes![1]!.traceId, 'trace-B');
    assert.equal(full.swimlanes![1]!.jobCount, 2);
    assert.equal(full.swimlanes![1]!.hasOrphan, true);

    const focused = buildBranchTreeLayout(timeline, { focusedTraceId: 'trace-B' });
    assert.equal(focused.focusedTraceId, 'trace-B');
    assert.equal(focused.swimlanes?.length, 2, 'swimlane switcher still exposes all swimlanes while one is focused');
    // Turns 1-2 only had trace-A, so under trace-B focus they collapse into one local run!
    assert.equal(focused.rows[0]!.kind, 'collapsed', 'unrelated turns 1-2 collapse cleanly under swimlane focus');
    assert.equal(focused.rows[0]!.fromTurn, 1);
    assert.equal(focused.rows[0]!.toTurn, 2);
    const allForkIds = focused.rows.flatMap(r => r.forks.map(f => f.jobId));
    assert.deepEqual(allForkIds, ['b1', 'b2'], 'only trace-B branches appear when focused on trace-B');
    assert.deepEqual(focused.gateSummary, { total: 2, gated: 1, passed: 1, rejected: 0, pending: 0, ungated: 1, orphans: 1 });
});

test('PR-T16: gateFilter isolates ungated / attention / orphan branches while preserving gateSummary totals', () => {
    const timeline = treeTimeline({
        1: { dispatched: [{ jobId: 'ok-1', traceId: 't1', executionStatus: 'completed', gate: { status: 'passed', kinds: ['review'] } }] },
        2: { returned: [{ jobId: 'ok-1', traceId: 't1', executionStatus: 'completed', gate: { status: 'passed', kinds: ['review'] } }] },
        3: { dispatched: [{ jobId: 'bare-1', traceId: 't2', executionStatus: 'completed', gate: { status: 'none', kinds: [] } }] },
        4: { returned: [{ jobId: 'bare-1', traceId: 't2', executionStatus: 'completed', gate: { status: 'none', kinds: [] } }] },
        5: { dispatched: [{ jobId: 'fail-1', traceId: 't3', executionStatus: 'failed', failureReason: 'timeout', gate: { status: 'rejected', kinds: ['review'] } }] },
        6: { returned: [{ jobId: 'fail-1', traceId: 't3', executionStatus: 'failed', failureReason: 'timeout', gate: { status: 'rejected', kinds: ['review'] } }] },
    });
    const ungated = buildBranchTreeLayout(timeline, { gateFilter: 'ungated' });
    assert.deepEqual(ungated.rows.flatMap(r => r.forks.map(f => f.jobId)), ['bare-1']);
    assert.deepEqual(ungated.rows.flatMap(r => r.merges.map(m => m.jobId)), ['bare-1'], 'filtered ungated branch still merges back into trunk');
    assert.equal(ungated.rows[0]!.kind, 'collapsed', 'non-matching turns 1-2 collapse cleanly');
    assert.deepEqual(ungated.gateSummary, { total: 3, gated: 2, passed: 1, rejected: 1, pending: 0, ungated: 1, orphans: 1 });

    const orphan = buildBranchTreeLayout(timeline, { gateFilter: 'orphan' });
    assert.deepEqual(orphan.rows.flatMap(r => r.forks.map(f => f.jobId)), ['fail-1']);
    assert.equal(orphan.gateSummary?.orphans, 1);
});

test('PR-T18: ids and branch titles stay inside a phone-width budget instead of widening the row', () => {
    // A sessionId / traceId is the widest unbreakable string on the page, so `shortTraceId` must bound
    // it. CR R1 (S4): the ACTUAL contract is UTF-16 based — it drops the `trace-` prefix, keeps up to
    // 10 units as-is and otherwise slices to 8 units plus `…`. It is not code-point aware, so an id
    // whose 8th unit lands inside a surrogate pair is cut there. That is acceptable because ids are
    // hex/UUID strings (ASCII); the mobile rule is what guarantees no overflow (`overflow-wrap:
    // anywhere`), not this helper. The assertion below pins the real behaviour rather than a claim.
    for (const raw of [
        'trace-0123456789abcdef0123456789abcdef',
        'session-9f8e7d6c-5b4a-3210-fedc-ba9876543210',
        '短会话-一二三四五六七八九十',
    ]) {
        const short = shortTraceId(raw);
        assert.ok(short.length <= 9, `${raw} → ${short} must fit 9 UTF-16 units`);
        assert.ok(!short.includes('trace-'), 'the prefix is dropped, not counted against the budget');
        assert.equal(short.length, 9, `${raw} is long enough to be truncated`);
        assert.ok(short.endsWith('…'), 'a truncated id is marked with an ellipsis');
    }
    // A short id is returned verbatim: the helper never truncates something that already fits, and
    // exactly 10 units is still "fits".
    assert.equal(shortTraceId('abc'), 'abc');
    assert.equal(shortTraceId('trace-abcdefghij'), 'abcdefghij');
    assert.equal(shortTraceId('trace-abcdefghijk'), 'abcdefgh…');
    // Documented limitation of the UTF-16 slice: an emoji spanning the cut leaves a lone surrogate.
    // Pinned here so a future switch to `Array.from` is a visible, deliberate change.
    assert.equal(shortTraceId('a😀😀😀😀😀'), 'a😀😀😀\ud83d…');
    // Every id the gateway actually emits is ASCII, where UTF-16 units and code points coincide.
    assert.equal(shortTraceId('session-9f8e7d6c-5b4a-3210'), 'session-…');

    // Branch capsules clip at 44 / 32 characters; the clip is code-point based so it cannot split an
    // emoji into two broken halves on a narrow screen.
    const long = '很长的分支标题'.repeat(12);
    assert.equal(Array.from(clipText(long, 44)).length, 44);
    assert.ok(clipText(long, 44).endsWith('…'));
    assert.equal(clipText(long, 44), clipText(long, 44), 'clipping is deterministic');
    const emoji = '😀'.repeat(60);
    const clipped = clipText(emoji, 10);
    assert.equal(Array.from(clipped).length, 10);
    assert.equal(Array.from(clipped).slice(0, 9).join(''), '😀'.repeat(9), 'no surrogate pair is cut in half');
    // Text that already fits is untouched, so a short branch title keeps its exact wording.
    assert.equal(clipText('修登录', 44), '修登录');

    // The detail heading prefers the human title, falls back to the coordinator session, then the raw
    // id: a heading is the object's identity, and the mobile rule wraps it (`overflow-wrap: anywhere`)
    // rather than abbreviating it. The compact back bar and the list rows use `traceShortTitle`.
    assert.equal(traceDisplayTitle({ traceId: 'trace-x', title: '修复登录' }), '修复登录');
    assert.equal(traceDisplayTitle({ traceId: 'trace-x', coordinatorSessionTitle: '总管会话' }), '总管会话');
    assert.equal(traceDisplayTitle({ traceId: 'trace-0123456789' }), 'trace-0123456789');
    assert.equal(traceShortTitle({ traceId: 'trace-x', title: '', coordinatorSessionTitle: '总管会话' }), '总管会话');
    assert.equal(traceShortTitle({ traceId: 'trace-0123456789abcdef' }), '01234567…');
});
