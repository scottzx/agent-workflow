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
    ROUTER_HEAVY_THRESHOLD,
    confidenceLabel,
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
import type { AcpTraceSummary } from '../workbench-ui/src/types.js';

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
