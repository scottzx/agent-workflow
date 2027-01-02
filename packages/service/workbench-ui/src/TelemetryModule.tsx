/**
 * Read-only topology and role-spectrum panel (PR-T3).
 *
 * The gateway projects every number here; this module renders them. It has no form that writes, no
 * mutation call and no local re-derivation of a metric — the only client it touches is
 * `acpTelemetryService`, whose three methods are all GETs.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { acpTelemetryService } from './api';
import { useCanvasPan } from './canvas-pan';
import {
    branchTreeSwimlaneKey,
    buildBranchTreeLayout,
    buildTraceDagLayout,
    clipText,
    confidenceLabel,
    coordinatorRoleLabel,
    edgeKindLabel,
    filterTraces,
    formatCostSpeedup,
    formatMs,
    formatRatio,
    formatTokens,
    formatUsd,
    groupTracesByWorkspace,
    routerRatioLabel,
    routerSplit,
    routerTone,
    primaryCoordinatorSession,
    sessionSplit,
    shapeCounts,
    shapeLabel,
    shortTraceId,
    spectrumEntryKind,
    timingSegmentLabel,
    timingSegments,
    timingShares,
    traceDisplayTitle,
    traceShortTitle,
    traceWorkspaceFilterOptions,
    traceWorkspaceLabel,
    UNASSIGNED_WORKSPACE,
} from './telemetry-model';
import type { BranchTreeGateFilter, BranchTreeRow } from './telemetry-model';
import {
    filterLogicalSessions,
    findLogicalSessionForPhysicalId,
    logicalKindCounts,
    orderedShellChain,
    type LogicalSessionKindFilter,
} from './logical-sessions-model';
import type { TelemetrySubtab } from './routing';
import type {
    AcpLogicalSession,
    AcpLogicalSessionKind,
    AcpLogicalSessionList,
    AcpSessionRoleProfile,
    AcpSessionSpectrum,
    AcpSessionTimeline,
    AcpTraceList,
    AcpTraceShape,
    AcpTraceSummary,
    AcpTraceTopology,
} from './types';
import { date, EmptyState, ErrorState, InfoHint, language, Status, text } from './ui';

const SHAPES: AcpTraceShape[] = ['single_hop', 'sequential', 'parallel_fanout', 'rework_loop', 'hybrid_dag'];
const SHAPE_FILTERS: Array<AcpTraceShape | 'all'> = ['all', ...SHAPES];

/** One session in the reference-frame stack: the id the tree loads, plus the labels its crumb shows. */
export interface SessionFrame {
    sessionId: string;
    title?: string;
    workspaceLabel?: string;
}

/**
 * PR-T18: the phone master/detail switch is ONE state value, not two booleans that can disagree.
 *
 * `frames` is the drill-down stack (frames[0] is the trunk) and `listOpen` says which half of the
 * split is on screen. Keeping them together is what makes the phone flow falsifiable: every action
 * below has exactly one legal outcome, so "back to the list" can never leave a stale frame behind and
 * "pick a session" can never leave the list covering the tree.
 */
export interface SessionViewState {
    frames: SessionFrame[];
    listOpen: boolean;
}

export type SessionViewAction =
    | { kind: 'list' }
    | { kind: 'root'; frame: SessionFrame }
    | { kind: 'drill'; frame: SessionFrame }
    | { kind: 'pop'; index: number };

export const initialSessionView: SessionViewState = { frames: [], listOpen: false };

/** The next master/detail state for one navigation. A no-op action returns the SAME object. */
export function reduceSessionView(state: SessionViewState, action: SessionViewAction): SessionViewState {
    switch (action.kind) {
        case 'list':
            // Going back keeps the frame stack: the tree is still mounted behind the list on desktop,
            // and re-opening the same session must not reload its timeline.
            return state.listOpen ? state : { frames: state.frames, listOpen: true };
        case 'root': {
            const only = state.frames.length === 1 ? state.frames[0] : undefined;
            // Re-picking the session already shown as the trunk is a no-op, so it must not reset
            // the reader's scroll position either (CR R1 S1).
            if (!state.listOpen && only && only.sessionId === action.frame.sessionId) return state;
            return { frames: [action.frame], listOpen: false };
        }
        case 'drill': {
            const last = state.frames[state.frames.length - 1];
            const sameAsTrunk = last !== undefined && last.sessionId === action.frame.sessionId;
            // Drilling into the session already on screen would push a duplicate crumb.
            if (sameAsTrunk && !state.listOpen) return state;
            // With the list covering the tree, the same drill is still a real navigation: it closes
            // the list, but it must not duplicate the crumb it already sits on.
            if (sameAsTrunk) return { frames: state.frames, listOpen: false };
            return { frames: [...state.frames, action.frame], listOpen: false };
        }
        case 'pop': {
            if (!Number.isInteger(action.index) || action.index < 0 || action.index >= state.frames.length) return state;
            if (action.index === state.frames.length - 1) return state;
            return { frames: state.frames.slice(0, action.index + 1), listOpen: false };
        }
        default:
            return state;
    }
}

/**
 * Whether this action actually moves the reader to a different screen — the cases that reset scroll.
 *
 * CR R1 (M1): this MUST be derived from the reducer, never from `action.kind`. A breadcrumb `pop`
 * back to an ancestor session really does swap the tree on screen and must start at the top, while a
 * `pop` onto the current frame, a repeated `drill` into the same session, a repeated `root` and a
 * `list` while already listing are no-ops that must NOT yank the reader upward. `reduceSessionView`
 * already encodes exactly that distinction by returning the same object for a no-op, so identity is
 * the single source of truth here.
 */
export function sessionViewResetsScroll(state: SessionViewState, action: SessionViewAction): boolean {
    return reduceSessionView(state, action) !== state;
}

/**
 * A phone navigation that replaces the visible pane must start at the top of that pane; otherwise the
 * reader lands mid-tree on content they never chose. Guarded so the pure module stays importable in node.
 */
export function scrollPageToTop(): void {
    if (typeof window === 'undefined' || typeof window.scrollTo !== 'function') return;
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
}

/** One failed read, as the sentence the panel shows. Never a stack trace. */
const failureText = (reason: unknown): string => (reason instanceof Error ? reason.message : String(reason));

/** One labelled number. `undefined` renders as an em dash — the "not measured" mark, never a zero. */
function Metric({ label, value, hint }: { label: string; value: string; hint?: string }) {
    return (
        <div class="acp-telemetry-metric" title={hint}>
            <dt>{label}</dt>
            <dd class="acp-nums">{value}</dd>
        </div>
    );
}

/** The proportional bar of the measured timing segments. Unmeasured segments are simply absent. */
function TimingBar({ segments }: { segments: ReturnType<typeof timingSegments> }) {
    const shares = timingShares(segments);
    const measured = segments.filter(segment => segment.ms !== undefined);
    if (measured.length === 0) {
        return <p class="acp-muted">{text('这一轮还没有可测量的时间锚点。', 'This round has no measurable time anchor yet.')}</p>;
    }
    return (
        <>
            <div class="acp-telemetry-bar" role="img" aria-label={text('耗时构成', 'Timing breakdown')}>
                {shares
                    .filter((share, index) => segments[index]!.ms !== undefined && share.share > 0)
                    .map(share => (
                        <span
                            key={share.key}
                            class={`acp-telemetry-bar-seg is-${share.key}`}
                            style={{ flexGrow: share.share }}
                            title={`${timingSegmentLabel(share.key, language)} · ${formatMs(segments.find(segment => segment.key === share.key)!.ms, language)}`}
                        />
                    ))}
            </div>
            <ul class="acp-telemetry-segments">
                {segments.map(segment => (
                    <li key={segment.key} class={segment.ms === undefined ? 'is-absent' : undefined}>
                        <span>{timingSegmentLabel(segment.key, language)}</span>
                        <span class="acp-nums">{formatMs(segment.ms, language)}</span>
                    </li>
                ))}
            </ul>
        </>
    );
}

/** Self-work vs routed-out share of one session, as a two-tone bar plus its numbers. */
function RouterSplitBar({ profile }: { profile: Pick<AcpSessionRoleProfile, 'executedMs' | 'delegatedMs' | 'executedAttempts' | 'routedOutCount' | 'routerRatio'> }) {
    const split = sessionSplit(profile);
    const { routerRatio, selfShare } = routerSplit(profile);
    return (
        <>
            <div class="acp-telemetry-split" role="img" aria-label={text('亲自执行与派发协作占比', 'Own work vs delegated work')}>
                <span class="is-self" style={{ flexGrow: selfShare }} title={`${text('亲自执行', 'Own work')} ${formatMs(split.executedMs, language)}`} />
                <span class="is-routed" style={{ flexGrow: routerRatio }} title={`${text('派发协作', 'Delegated')} ${formatMs(split.delegatedMs, language)}`} />
            </div>
            <small class="acp-telemetry-split-legend">
                <span class="is-self">{text('亲自执行', 'Own work')} {formatMs(split.executedMs, language)} · {split.executedAttempts} {text('次', 'rounds')}</span>
                <span class="is-routed">{text('派发协作', 'Delegated')} {formatMs(split.delegatedMs, language)} · {split.routedOutCount} {text('次', 'hops')}</span>
            </small>
        </>
    );
}

/** Compact token display for dense list cards (exact number stays in `title`). */
function formatCompactTokens(value: number | undefined): string {
    if (value === undefined || !Number.isFinite(value)) return '—';
    const n = Math.round(value);
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    if (n >= 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
    return n.toLocaleString();
}

function TraceRow({ trace, selected, onOpen }: { trace: AcpTraceSummary; selected: boolean; onOpen: () => void }) {
    const title = traceShortTitle(trace);
    const workspace = traceWorkspaceLabel(trace);
    const tooltip = `${trace.traceId}${trace.title ? `\n${trace.title}` : ''}${trace.workspacePath ? `\n${trace.workspacePath}` : ''}`;
    const hasSpeedup = trace.parallelSpeedup !== undefined && Number.isFinite(trace.parallelSpeedup);
    const hasCostRate = trace.costSpeedup !== undefined && Number.isFinite(trace.costSpeedup);
    const hasTokens = trace.totalTokens !== undefined && Number.isFinite(trace.totalTokens) && trace.totalTokens > 0;
    const hasCost = trace.totalCostUsd !== undefined && Number.isFinite(trace.totalCostUsd) && trace.totalCostUsd > 0;
    const hasMeasuredRow = hasSpeedup || hasCostRate || hasTokens || hasCost;
    return (
        <button type="button" class={`acp-telemetry-trace${selected ? ' is-selected' : ''}`} onClick={onOpen}>
            <span class="acp-telemetry-trace-head" title={tooltip}>
                <strong class="acp-telemetry-trace-title">{title}</strong>
                <span class="acp-telemetry-workspace-tag">{workspace}</span>
                <span class={`acp-telemetry-shape is-${trace.shape}`}>{shapeLabel(trace.shape, language)}</span>
                {trace.openAttempts > 0 && <span class="acp-telemetry-open">{text(`${trace.openAttempts} 轮进行中`, `${trace.openAttempts} open`)}</span>}
            </span>
            <span class="acp-telemetry-trace-meta acp-nums">
                <span>{date(trace.startedAt)}{trace.endedAt ? ` → ${date(trace.endedAt)}` : ''}</span>
                <span class="acp-telemetry-trace-id" title={trace.traceId}>{shortTraceId(trace.traceId)}</span>
            </span>
            <span class="acp-telemetry-trace-facts acp-nums">
                <span>{text('任务', 'Jobs')} {trace.jobs}</span>
                <span>{text('轮次', 'Rounds')} {trace.attempts}</span>
                {trace.maxConcurrency > 1 && <span>{text('并发', 'Concurrency')} {trace.maxConcurrency}</span>}
                <span>{text('会话', 'Sessions')} {trace.sessions}</span>
                {hasTokens && (
                    <span title={`${formatTokens(trace.totalTokens)} tokens`}>
                        {formatCompactTokens(trace.totalTokens)} tok
                    </span>
                )}
                {hasCost && <span>{formatUsd(trace.totalCostUsd)}</span>}
            </span>
            {(hasSpeedup || hasCostRate) && hasMeasuredRow && (
                <span class="acp-telemetry-trace-facts is-secondary acp-nums">
                    {hasSpeedup && <span>{text('并行加速', 'Speedup')} {formatRatio(trace.parallelSpeedup)}</span>}
                    {hasCostRate && (
                        <span title={text('子任务花费 ÷ 整链实际耗时（按每秒折算）', 'Child spend ÷ trace wall clock (shown per second)')}>
                            {text('单位耗时成本', 'Cost rate')} {formatCostSpeedup(trace.costSpeedup)}
                        </span>
                    )}
                </span>
            )}
        </button>
    );
}

/** One job node: its attempts, their clock, their authoritative usage. */
function JobNode({ job, selected, onSelect }: { job: AcpTraceTopology['nodes'][number]; selected: boolean; onSelect: () => void }) {
    return (
        <li class={`acp-telemetry-node${selected ? ' is-selected' : ''}`} id={`acp-telemetry-node-${job.jobId}`}>
            <header>
                <button type="button" class="acp-telemetry-node-select" onClick={onSelect} aria-pressed={selected}>
                    <strong>{job.title || job.jobId}</strong>
                </button>
                <Status value={job.executionStatus} />
                {job.parentJobId && <small class="acp-muted">{text('父任务', 'Parent')} {job.parentJobId}</small>}
            </header>
            <dl class="acp-telemetry-node-facts">
                <Metric label="jobId" value={job.jobId} />
                <Metric label={text('发起会话', 'Origin session')} value={job.originSessionId} />
                <Metric label={text('更新', 'Updated')} value={date(job.updatedAt)} />
            </dl>
            <ol class="acp-telemetry-attempts">
                {job.attempts.map(attempt => (
                    <li key={attempt.attemptId} class="acp-telemetry-attempt">
                        <header>
                            <code>{attempt.attemptId}</code>
                            <Status value={attempt.executionStatus} />
                            {attempt.previousAttemptId && <small class="acp-muted">{text('上一轮', 'Previous')} {attempt.previousAttemptId}</small>}
                        </header>
                        <TimingBar segments={timingSegments(attempt.durations)} />
                        <dl class="acp-telemetry-node-facts">
                            <Metric label={text('执行会话', 'Executor session')} value={attempt.sessionId ?? '—'} />
                            <Metric label={text('prompt token', 'Prompt tokens')} value={formatTokens(attempt.metrics?.tokens)} />
                            <Metric label={text('输出 token', 'Output tokens')} value={formatTokens(attempt.metrics?.outputTokens)} />
                            <Metric label={text('成本', 'Cost')} value={formatUsd(attempt.metrics?.costUsd)} />
                        </dl>
                    </li>
                ))}
                {job.attempts.length === 0 && <li class="acp-muted">{text('这个任务还没有执行轮次。', 'This job has no execution round yet.')}</li>}
            </ol>
        </li>
    );
}

function EdgeList({ edges }: { edges: AcpTraceTopology['edges'] }) {
    if (edges.length === 0) {
        return <p class="acp-muted">{text('这条任务链还没有记录任何关联关系。', 'This trace has no recorded relation yet.')}</p>;
    }
    return (
        <ul class="acp-telemetry-edges">
            {edges.map(edge => (
                <li key={edge.edgeId} class={`acp-telemetry-edge is-${edge.confidence}`}>
                    <span class="acp-telemetry-edge-kind">{edgeKindLabel(edge.kind, language)}</span>
                    <span class="acp-telemetry-edge-confidence">{confidenceLabel(edge.confidence, language)}</span>
                    <span class="acp-telemetry-edge-ends">
                        <code title={edge.fromSessionId ?? edge.fromJobId ?? edge.fromAttemptId ?? '—'}>
                            {edge.fromSessionId ?? edge.fromJobId ?? edge.fromAttemptId ?? '—'}
                        </code>
                        <span aria-hidden="true">→</span>
                        <code title={edge.toSessionId ?? edge.toJobId ?? edge.toAttemptId ?? '—'}>
                            {edge.toSessionId ?? edge.toJobId ?? edge.toAttemptId ?? '—'}
                        </code>
                    </span>
                    <span class="acp-telemetry-edge-latency acp-nums">
                        {edge.latencyMs === undefined ? '—' : formatMs(edge.latencyMs, language)}
                    </span>
                    <time class="acp-muted acp-nums">{date(edge.recordedAt)}</time>
                </li>
            ))}
        </ul>
    );
}

/** The per-trace session spectrum: the same `sessionProfiles` the cross-trace panel folds. */
function TraceSessions({ profiles }: { profiles: AcpSessionRoleProfile[] }) {
    if (profiles.length === 0) return <p class="acp-muted">{text('这条任务链没有会话。', 'This trace has no session.')}</p>;
    return (
        <ul class="acp-telemetry-sessions">
            {profiles.map(profile => {
                const sessionTitle = (profile.sessionTitle ?? '').trim();
                const workspace = profile.workspaceLabel;
                return (
                    <li key={profile.sessionId} class={`acp-telemetry-session is-${routerTone(profile.routerRatio)}`}>
                        <header>
                            <strong title={sessionTitle ? `${sessionTitle}\n${profile.sessionId}` : profile.sessionId}>
                                {sessionTitle || shortTraceId(profile.sessionId)}
                                <small class="acp-muted acp-nums" title={profile.sessionId}>{profile.sessionId}</small>
                            </strong>
                            {workspace && <span class="acp-telemetry-workspace-tag" title={profile.workspacePath ?? workspace}>{workspace}</span>}
                            <span class={`acp-telemetry-ratio is-${routerTone(profile.routerRatio)}`} title={routerRatioLabel(profile.routerRatio, language)}>
                                {text('委派占比', 'Delegation share')} {formatRatio(profile.routerRatio)}
                            </span>
                        </header>
                        <RouterSplitBar profile={profile} />
                        <dl class="acp-telemetry-node-facts">
                            <Metric label={text('亲自执行轮次', 'Own rounds')} value={String(profile.executedAttempts)} />
                            <Metric label={text('亲自执行耗时', 'Own time')} value={formatMs(profile.executedMs, language)} />
                            <Metric label={text('亲自执行 token', 'Own tokens')} value={formatTokens(profile.executedTokens)} />
                            <Metric label={text('亲自执行成本', 'Own cost')} value={formatUsd(profile.executedCostUsd)} />
                            <Metric label={text('派发次数', 'Delegated hops')} value={String(profile.routedOutCount)} />
                            <Metric label={text('派发成本', 'Delegated cost')} value={formatUsd(profile.delegatedCostUsd)} />
                        </dl>
                    </li>
                );
            })}
        </ul>
    );
}

/**
 * The read-only 2D DAG of one trace (PR-T4).
 *
 * Every coordinate comes from `buildTraceDagLayout`, so this component only paints. It is a plain
 * `<svg>` with no chart library: the whole point is that the picture is the projection, not a second
 * model of it. Selecting a box highlights it and scrolls its detail card into view.
 *
 * XSS: all user-controllable text (`title`, ids) goes through JSX text nodes or `<title>` children, never
 * through `dangerouslySetInnerHTML` and never into an attribute that a browser would execute. An id that
 * happens to look like markup is simply a string.
 */
function TraceDag({ topology, selected, onSelect, onSelectSession }: {
    topology: AcpTraceTopology;
    selected?: string;
    onSelect: (jobId: string) => void;
    /**
     * PR-T5/T6: the coordinator root and a `peer_session` collaborator are SESSIONS, not jobs.
     * Clicking either opens that session's turn timeline instead of a job card.
     */
    onSelectSession: (sessionId: string) => void;
}) {
    const layout = useMemo(() => buildTraceDagLayout(topology, {
        language,
        sessionTitles: topology.sessionTitles,
        workspaceLabel: topology.workspaceLabel,
    }), [topology]);
    // The task graph is a canvas: it pans in both directions (mouse drag here, native two-axis
    // scrolling on touch) instead of being squeezed into the frame width.
    const canvasRef = useCanvasPan<HTMLDivElement>();
    if (layout.empty) return <p class="acp-muted">{text('这条任务链没有任务节点。', 'This trace has no job node.')}</p>;
    const hasMessageEdge = layout.edges.some(edge => edge.tone === 'message');
    const hasPeerNode = layout.nodes.some(node => node.nodeKind === 'peer_session');
    const openNode = (node: { nodeKind: string; sessionId?: string; jobId: string }) => {
        if (node.sessionId !== undefined && (node.nodeKind === 'coordinator' || node.nodeKind === 'peer_session')) {
            onSelectSession(node.sessionId);
            return;
        }
        onSelect(node.jobId);
    };
    return (
        <section class="acp-telemetry-dag-section">
            <h4>{text('任务关联图', 'Task graph')}</h4>
            <div class="acp-telemetry-dag-scroll" ref={canvasRef} tabindex={0}>
                <svg
                    class="acp-telemetry-dag"
                    viewBox={`0 0 ${layout.width} ${layout.height}`}
                    width={layout.width}
                    height={layout.height}
                    role="img"
                    aria-label={text('任务因果连线图', 'Task causality graph')}
                    preserveAspectRatio="xMidYMin meet"
                >
                    <defs>
                        <marker id="acp-telemetry-dag-arrow" markerWidth="9" markerHeight="9" refX="8" refY="3" orient="auto">
                            <path d="M0,0 L8,3 L0,6 Z" class="acp-telemetry-dag-arrowhead" />
                        </marker>
                    </defs>
                    {layout.bands.map(band => (
                        <g key={band.key}>
                            <rect x={band.x} y={band.y} width={band.width} height={band.height} rx={12} class="acp-telemetry-dag-band" />
                            <text x={band.x + 6} y={band.y + 13} class="acp-telemetry-dag-band-label">
                                {band.scope === 'parent' ? text('同父并发', 'Parallel under one parent') : text('同源并发', 'Parallel from one origin')}
                                {' · '}{band.maxConcurrency}
                            </text>
                        </g>
                    ))}
                    {layout.edges.map(edge => (
                        <g key={edge.edgeId} class={`acp-telemetry-dag-edge is-${edge.tone}${edge.dashed ? ' is-inferred' : ''}`}>
                            <path d={edge.path} class="acp-telemetry-dag-link" marker-end="url(#acp-telemetry-dag-arrow)" />
                            <title>{`${edgeKindLabel(edge.kind, language)} · ${confidenceLabel(edge.confidence, language)}${edge.latencyMs === undefined ? '' : ` · ${formatMs(edge.latencyMs, language)}`}`}</title>
                            {edge.latencyMs !== undefined && (
                                <text x={edge.labelX} y={edge.labelY} class="acp-telemetry-dag-edge-label acp-nums">
                                    {formatMs(edge.latencyMs, language)}
                                </text>
                            )}
                        </g>
                    ))}
                    {layout.nodes.map(node => {
                        const isCoordinator = node.nodeKind === 'coordinator';
                        const isPeer = node.nodeKind === 'peer_session';
                        const isSession = isCoordinator || isPeer;
                        return (
                            <g
                                key={node.jobId}
                                class={`acp-telemetry-dag-node is-${node.status}${isCoordinator ? ' is-coordinator' : ''}${isPeer ? ' is-peer' : ''}${selected === node.jobId ? ' is-selected' : ''}`}
                                onClick={() => openNode(node)}
                                role="button"
                                tabindex={0}
                                aria-pressed={selected === node.jobId}
                                onKeyDown={event => {
                                    if (event.key !== 'Enter' && event.key !== ' ') return;
                                    event.preventDefault();
                                    openNode(node);
                                }}
                            >
                                <title>{`${node.label}${node.subtitle ? ` · ${node.subtitle}` : ''} · ${node.sessionId ?? node.jobId}${isSession ? '' : ` · ${node.status}`}`}</title>
                                <rect x={node.x} y={node.y} width={node.width} height={node.height} rx={9} class="acp-telemetry-dag-box" />
                                {(isCoordinator || isPeer) && (
                                    // The badge is what tells the reader this box is not a task: a task box
                                    // never carries one, so the two are distinguishable without colour.
                                    <>
                                        <rect x={node.x + node.width - 46} y={node.y + 7} width={38} height={15} rx={7} class="acp-telemetry-dag-badge" />
                                        <text x={node.x + node.width - 27} y={node.y + 18} text-anchor="middle" class="acp-telemetry-dag-badge-label">
                                            {isCoordinator ? 'PM' : 'MSG'}
                                        </text>
                                    </>
                                )}
                                <text x={node.x + 10} y={node.y + 20} class="acp-telemetry-dag-node-label">{node.label}</text>
                                <text x={node.x + 10} y={node.y + 37} class="acp-telemetry-dag-node-sub">
                                    {isSession ? node.subtitle ?? (isCoordinator ? coordinatorRoleLabel(language) : '') : `${text('轮次', 'Rounds')} ${node.attempts} · ${node.status}`}
                                </text>
                                <text x={node.x + 10} y={node.y + 52} class="acp-telemetry-dag-node-sub">
                                    {isCoordinator
                                        ? text(`派出 ${layout.coordinatorDispatchIds.length} 个根任务`, `Dispatched ${layout.coordinatorDispatchIds.length} root task(s)`)
                                        : isPeer
                                            ? text('跨会话协作者', 'Cross-session collaborator')
                                            : node.groups.length > 0
                                                ? text(`并发组 ${node.groups.length}`, `In ${node.groups.length} group(s)`)
                                                : text('独立', 'Standalone')}
                                </text>
                            </g>
                        );
                    })}
                </svg>
            </div>
            {/*
              The legend lists only what this graph can actually contain. `cross_session_msg` earns its
              swatch only when at least one message edge was drawn (PR-T6), and the collaborator entry
              only when a `peer_session` box exists — an empty-trace legend must not advertise either.
            */}
            <ul class="acp-dag-legend acp-telemetry-dag-legend">
                <li><span class="acp-telemetry-dag-swatch is-decompose" />{edgeKindLabel('decompose', language)}</li>
                <li><span class="acp-telemetry-dag-swatch is-review" />{edgeKindLabel('review_of', language)}</li>
                <li><span class="acp-telemetry-dag-swatch is-reroute" />{edgeKindLabel('reroute', language)}</li>
                <li><span class="acp-telemetry-dag-swatch is-handoff" />{edgeKindLabel('handoff', language)}</li>
                <li><span class="acp-telemetry-dag-swatch is-return" />{edgeKindLabel('return_to_router', language)}</li>
                {hasMessageEdge && (
                    <li><span class="acp-telemetry-dag-swatch is-message" />{text('消息（cross_session_msg）', 'Message (cross_session_msg)')}</li>
                )}
                <li><span class="acp-telemetry-dag-swatch is-inferred" />{text('虚线：推导', 'Dashed: inferred')}</li>
                {layout.coordinatorSessionId !== undefined && (
                    <li><span class="acp-telemetry-dag-swatch is-coordinator" />{text('总管 PM 根节点（派发扇出）', 'Coordinator PM root (dispatch fan-out)')}</li>
                )}
                {hasPeerNode && (
                    <li><span class="acp-telemetry-dag-swatch is-peer" />{text('协作者会话节点', 'Collaborator session node')}</li>
                )}
            </ul>
            {layout.droppedEdges > 0 && (
                <p class="acp-muted">
                    {text(
                        `${layout.droppedEdges} 条边指向本链之外的任务或会话，未画入图中。`,
                        `${layout.droppedEdges} edge(s) point outside this trace (a session, or a task not in it) and are not drawn.`
                    )}
                </p>
            )}
        </section>
    );
}

const BRANCH_TREE_LANE_GAP = 22;
const BRANCH_TREE_DOT_R = 4.5;
const BRANCH_TREE_GUTTER_PAD = 10;

/**
 * The y of the trunk dot / arc anchors inside a row gutter, in px from the row top.
 *
 * Must equal the vertical CENTRE of the row's title line: `.acp-bt-row-body` gives the head
 * `min-height: 28px` after a `4px` top pad, so its centre is `4 + 14 = 18px`. Keeping the dot on the
 * title's centre line is what makes the graph read as "this dot IS this turn".
 */
const BRANCH_TREE_DOT_Y = 18;

/**
 * One row's SVG gutter.
 *
 * CRITICAL GEOMETRY CONTRACT (why this is per-row and not one big `<svg>`):
 * the gutter is the FIRST grid cell of the row's own `<li>`, so it is exactly as tall as the row. The
 * SVG therefore has NO `viewBox` (a viewBox would scale — and stretch — the dots), only
 * `width={gutterWidth}` and `height="100%"`. Vertical runs use `y1="0%"`/`y2="100%"` so they always
 * span the real row height (42px or 150px alike), and the dots/arcs are anchored at the fixed pixel
 * `dotY` on the title line. Adjacent rows abut with zero gap, so a rail ending at `100%` meets the next
 * row's rail starting at `0%` with no seam.
 */
function BranchTreeRowGutter({ row, isFirst, isLast, gutterWidth }: {
    row: BranchTreeRow;
    isFirst: boolean;
    isLast: boolean;
    gutterWidth: number;
}) {
    const trunkX = BRANCH_TREE_GUTTER_PAD;
    const dotY = BRANCH_TREE_DOT_Y;
    const laneX = (lane: number) => trunkX + lane * BRANCH_TREE_LANE_GAP;
    // A fork+merge on the same turn is a compact loop, not a full-height rail: exclude it from the
    // long-running fork/merge drawing so it never reaches the row top or bottom.
    const sameTurn = new Set(row.sameTurnBranches.map(item => item.branchKey));
    const longForks = row.forks.filter(fork => !sameTurn.has(fork.branchKey));
    const longMerges = row.merges.filter(merge => !sameTurn.has(merge.branchKey));
    const longTerminations = row.terminations.filter(term => !sameTurn.has(term.branchKey));
    // On the LAST row every still-passing lane belongs to a branch that never merged: stop it at the
    // trunk dot and mark it "running" with a hollow circle instead of running it off the bottom.
    const throughPassing = isLast ? [] : row.passingLanes;
    const openPassing = isLast ? row.passingLanes : [];
    const trunkActive = row.forks.length > 0 || row.merges.length > 0 || row.terminations.length > 0 || row.sameTurnBranches.length > 0 || row.messages.length > 0;
    const hasOutMsg = row.messages.some(m => m.direction === 'out');
    const hasInMsg = row.messages.some(m => m.direction === 'in');
    return (
        <svg class="acp-bt-row-gutter" width={gutterWidth} height="100%" aria-hidden="true">
            {/* Continuous trunk: top → dot (except on the first row), dot → bottom (except on the last). */}
            {!isFirst && <line class="acp-bt-trunk" x1={trunkX} y1="0%" x2={trunkX} y2={dotY} />}
            {!isLast && <line class="acp-bt-trunk" x1={trunkX} y1={dotY} x2={trunkX} y2="100%" />}
            {/* Through-rails for branches alive across this whole row: 0% → 100%, never a seam. */}
            {throughPassing.map(pass => (
                <line key={`pr-${pass.lane}`} class={`acp-bt-rail is-${pass.tone}${pass.orphan ? ' is-orphan' : ''}`}
                    x1={laneX(pass.lane)} y1="0%" x2={laneX(pass.lane)} y2="100%" />
            ))}
            {openPassing.map(pass => (
                <line key={`po-${pass.lane}`} class={`acp-bt-rail is-${pass.tone}${pass.orphan ? ' is-orphan' : ''}`}
                    x1={laneX(pass.lane)} y1="0%" x2={laneX(pass.lane)} y2={dotY} />
            ))}
            {openPassing.map(pass => (
                <circle key={`poc-${pass.lane}`} class={`acp-bt-dot is-open is-${pass.tone}`}
                    cx={laneX(pass.lane)} cy={dotY} r={BRANCH_TREE_DOT_R} />
            ))}
            {/* Fork: smooth arc out of the trunk dot, then a rail that meets the next row's 0%. */}
            {longForks.map(fork => (
                <g key={`f-${fork.lane}`}>
                    <path class={`acp-bt-arc is-${fork.tone}${fork.orphan ? ' is-orphan' : ''}`} fill="none"
                        d={`M ${trunkX} ${dotY} C ${trunkX} ${dotY + 10}, ${laneX(fork.lane)} ${dotY + 4}, ${laneX(fork.lane)} ${dotY + 16}`} />
                    {isLast
                        ? <circle class={`acp-bt-dot is-open is-${fork.tone}`} cx={laneX(fork.lane)} cy={dotY + 16} r={BRANCH_TREE_DOT_R} />
                        : <line class={`acp-bt-rail is-${fork.tone}${fork.orphan ? ' is-orphan' : ''}`} x1={laneX(fork.lane)} y1={dotY + 16} x2={laneX(fork.lane)} y2="100%" />}
                    {!isLast && <circle class={`acp-bt-dot is-${fork.tone}`} cx={laneX(fork.lane)} cy={dotY + 16} r={BRANCH_TREE_DOT_R * 0.7} />}
                </g>
            ))}
            {/* Merge: rail down from the row top (seamless with the row above), then an arc into the dot. */}
            {longMerges.map(merge => (
                <g key={`m-${merge.lane}`}>
                    <line class={`acp-bt-rail is-${merge.tone}`}
                        x1={laneX(merge.lane)} y1="0%" x2={laneX(merge.lane)} y2={Math.max(4, dotY - 14)} />
                    <path class={`acp-bt-arc is-${merge.tone}`} fill="none"
                        d={`M ${laneX(merge.lane)} ${dotY - 14} C ${laneX(merge.lane)} ${dotY - 4}, ${trunkX} ${dotY - 10}, ${trunkX} ${dotY}`} />
                </g>
            ))}
            {/* PR-T13 Orphan termination: dashed rail stops at dead-end × on its own lane — NO merge to trunk. */}
            {longTerminations.map(term => {
                const x = laneX(term.lane);
                return (
                    <g key={`t-${term.lane}`}>
                        <line class={`acp-bt-rail is-${term.tone} is-orphan`} x1={x} y1="0%" x2={x} y2={dotY} />
                        <circle class="acp-bt-orphan-halo" cx={x} cy={dotY} r={BRANCH_TREE_DOT_R + 1.5} />
                        <line class="acp-bt-orphan-x" x1={x - 3.2} y1={dotY - 3.2} x2={x + 3.2} y2={dotY + 3.2} />
                        <line class="acp-bt-orphan-x" x1={x + 3.2} y1={dotY - 3.2} x2={x - 3.2} y2={dotY + 3.2} />
                    </g>
                );
            })}
            {/* Same-turn branch: compact loop for completed round-trip; dead-end × stub for failed orphan. */}
            {row.sameTurnBranches.map(fork => fork.orphan ? (
                <g key={`so-${fork.lane}`}>
                    <line class={`acp-bt-rail is-${fork.tone} is-orphan`} x1={trunkX} y1={dotY} x2={laneX(fork.lane)} y2={dotY} />
                    <circle class="acp-bt-orphan-halo" cx={laneX(fork.lane)} cy={dotY} r={BRANCH_TREE_DOT_R + 1.5} />
                    <line class="acp-bt-orphan-x" x1={laneX(fork.lane) - 3.2} y1={dotY - 3.2} x2={laneX(fork.lane) + 3.2} y2={dotY + 3.2} />
                    <line class="acp-bt-orphan-x" x1={laneX(fork.lane) + 3.2} y1={dotY - 3.2} x2={laneX(fork.lane) - 3.2} y2={dotY + 3.2} />
                </g>
            ) : (
                <path key={`s-${fork.lane}`} class={`acp-bt-arc is-${fork.tone}`} fill="none"
                    d={`M ${trunkX} ${dotY - 6} C ${laneX(fork.lane)} ${dotY - 6}, ${laneX(fork.lane)} ${dotY + 6}, ${trunkX} ${dotY + 6}`} />
            ))}
            {/* PR-T16: directional cross-session message flow indicators (outgoing → purple, incoming ← teal). */}
            {hasOutMsg && (
                <path class="acp-bt-msg-arrow-svg is-out" fill="none"
                    d={`M ${trunkX + 4} ${dotY - 4} L ${trunkX + 13} ${dotY - 4} M ${trunkX + 10} ${dotY - 7} L ${trunkX + 13} ${dotY - 4} L ${trunkX + 10} ${dotY - 1}`} />
            )}
            {hasInMsg && (
                <path class="acp-bt-msg-arrow-svg is-in" fill="none"
                    d={`M ${trunkX + 13} ${dotY + 4} L ${trunkX + 4} ${dotY + 4} M ${trunkX + 7} ${dotY + 1} L ${trunkX + 4} ${dotY + 4} L ${trunkX + 7} ${dotY + 7}`} />
            )}
            <circle class={`acp-bt-dot is-trunk${trunkActive ? ' is-active' : ''}`} cx={trunkX} cy={dotY} r={BRANCH_TREE_DOT_R} />
        </svg>
    );
}

/** The vertical Git-branch tree for ONE reference-frame session (PR-T9 / PR-T14 swimlanes). */
function SessionBranchTree({ sessionId, sessionTitle, workspaceLabel, defaultFocusedTraceId, onDrillDown, onOpenTrace, onBackToTodos, isEmbedTrajectory = false }: {
    sessionId: string | undefined;
    sessionTitle?: string;
    workspaceLabel?: string;
    defaultFocusedTraceId?: string;
    onDrillDown: (sessionId: string, title?: string) => void;
    onOpenTrace: (traceId: string) => void;
    onBackToTodos?: () => void;
    isEmbedTrajectory?: boolean;
}) {
    const [timeline, setTimeline] = useState<AcpSessionTimeline | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [reload, setReload] = useState(0);
    const [expandedRuns, setExpandedRuns] = useState<ReadonlySet<string>>(new Set());
    const [focusedTraceId, setFocusedTraceId] = useState<string | undefined>(defaultFocusedTraceId);
    const [gateFilter, setGateFilter] = useState<BranchTreeGateFilter>('all');
    const layout = useMemo(
        () => buildBranchTreeLayout(timeline ?? undefined, {
            expandedRuns,
            ...(focusedTraceId ? { focusedTraceId } : {}),
            ...(gateFilter !== 'all' ? { gateFilter } : {}),
        }),
        [timeline, expandedRuns, focusedTraceId, gateFilter],
    );

    useEffect(() => {
        setFocusedTraceId(defaultFocusedTraceId);
        setGateFilter('all');
    }, [defaultFocusedTraceId, sessionId]);

    useEffect(() => {
        if (!sessionId) { setTimeline(null); setError(''); setExpandedRuns(new Set()); return; }
        let disposed = false;
        setLoading(true);
        setError('');
        // S-8: drop the previous session's tree immediately, so a loading frame never flashes the OLD
        // session's branches under the NEW session's header.
        setTimeline(null);
        // A new reference frame resets the expand set: a collapsed run belongs to that session's rows.
        setExpandedRuns(new Set());
        void (async () => {
            try {
                const next = await acpTelemetryService.sessionTimeline(sessionId);
                if (!disposed) setTimeline(next);
            } catch (failure) {
                if (!disposed) setError(failure instanceof Error ? failure.message : String(failure));
            } finally {
                if (!disposed) setLoading(false);
            }
        })();
        return () => { disposed = true; };
    }, [sessionId, reload]);

    const toggleExpand = (runKey: string) => {
        setExpandedRuns(current => {
            const next = new Set(current);
            if (next.has(runKey)) next.delete(runKey);
            else next.add(runKey);
            return next;
        });
    };

    const toggleFocusSwimlane = (traceId: string) => {
        setFocusedTraceId(current => (current === traceId ? undefined : traceId));
    };

    if (!sessionId) {
        return (
            <section class="acp-telemetry-timeline" id="acp-telemetry-timeline">
                <h4>{text('主管会话轮次时间线', 'Coordinator session timeline')}</h4>
                <p class="acp-muted">{text('这条任务链没有可定位的主协调会话。', 'This trace names no coordinating session.')}</p>
            </section>
        );
    }

    const frameTitle = sessionTitle ?? layout.sessionTitle;
    const unmatched = timeline?.unmatchedJobs ?? [];
    // S-1: un-anchored dispatches are real work, so they keep the panel out of the "empty" state.
    const hasNothing = layout.rows.length === 0 && unmatched.length === 0;
    const hasActiveFilter = Boolean(focusedTraceId) || gateFilter !== 'all';
    const narrowViewport = typeof window !== 'undefined' && window.innerWidth <= 768;

    return (
        <section class="acp-telemetry-timeline" id="acp-telemetry-timeline">
            {defaultFocusedTraceId && onBackToTodos && (
                <div class="acp-bt-back-todos-bar">
                    <button type="button" class="acp-button acp-bt-back-todos-btn" onClick={onBackToTodos}>
                        {text('← 返回待办', '← Back to todos')}
                    </button>
                </div>
            )}
            <header class="acp-bt-head">
                <div class="acp-bt-title">
                    <strong>{frameTitle || text('会话', 'Session')}</strong>
                    <code class="acp-muted acp-nums" title={sessionId}>{shortTraceId(sessionId)}</code>
                    {(workspaceLabel ?? layout.workspaceLabel) && (
                        <span class="acp-telemetry-workspace-tag">{(workspaceLabel ?? layout.workspaceLabel)!}</span>
                    )}
                </div>
            </header>
            <details class={`acp-bt-filter-disclosure${hasActiveFilter ? ' is-filtered' : ''}`} open={!narrowViewport}>
                <summary class="acp-bt-filter-summary">
                    <span class="acp-bt-filter-summary-label">
                        {text('筛选与图例', 'Filters & legend')}
                        {hasActiveFilter && <span class="acp-bt-filter-dot" aria-hidden="true" />}
                    </span>
                    <span class="acp-bt-filter-summary-chips acp-nums">
                        {layout.swimlanes && layout.swimlanes.length > 0 && (
                            <span class="acp-bt-filter-chip">
                                {focusedTraceId
                                    ? text('单链聚焦', 'Focused chain')
                                    : text(`${layout.swimlanes.length} 任务链`, `${layout.swimlanes.length} chains`)}
                            </span>
                        )}
                        {layout.gateSummary && (
                            <span class="acp-bt-filter-chip">
                                {text(`门禁 ${layout.gateSummary.gated}/${layout.gateSummary.total}`, `Gated ${layout.gateSummary.gated}/${layout.gateSummary.total}`)}
                            </span>
                        )}
                    </span>
                </summary>
                <div class="acp-bt-toolbar">
                    {layout.swimlanes && layout.swimlanes.length > 0 && (
                        <label class="acp-bt-select-wrap">
                            <span>{text('任务链', 'Chain')}</span>
                            <select class="acp-bt-select" aria-label={text('按任务链筛选', 'Filter by task chain')}
                                value={focusedTraceId ?? ''}
                                onChange={event => setFocusedTraceId(event.currentTarget.value || undefined)}>
                                <option value="">{text(`全部任务（${layout.swimlanes.length}）`, `All chains (${layout.swimlanes.length})`)}</option>
                                {layout.swimlanes.map(lane => (
                                    <option key={lane.traceId} value={lane.traceId}>
                                        {clipText(lane.title, 32)} ({lane.jobCount} · T{lane.firstTurn}{lane.lastTurn > lane.firstTurn ? `–T${lane.lastTurn}` : ''})
                                    </option>
                                ))}
                            </select>
                        </label>
                    )}
                    {layout.gateSummary && (
                        <label class="acp-bt-select-wrap">
                            <span>{text('门禁/状态', 'Gate')}</span>
                            <select class="acp-bt-select" aria-label={text('按门禁或状态筛选', 'Filter by gate or status')}
                                value={gateFilter}
                                onChange={event => setGateFilter(event.currentTarget.value as BranchTreeGateFilter)}>
                                <option value="all">
                                    {text(`全部 · 门禁覆盖 ${layout.gateSummary.gated}/${layout.gateSummary.total}（已过 ${layout.gateSummary.passed}）`,
                                        `All · Gated ${layout.gateSummary.gated}/${layout.gateSummary.total} (passed ${layout.gateSummary.passed})`)}
                                </option>
                                {layout.gateSummary.ungated > 0 && (
                                    <option value="ungated">{text(`仅无门禁（${layout.gateSummary.ungated}）`, `Ungated only (${layout.gateSummary.ungated})`)}</option>
                                )}
                                {(layout.gateSummary.rejected + layout.gateSummary.pending) > 0 && (
                                    <option value="attention">
                                        {text(`打回 / 待审（${layout.gateSummary.rejected + layout.gateSummary.pending}）`,
                                            `Rejected / Pending (${layout.gateSummary.rejected + layout.gateSummary.pending})`)}
                                    </option>
                                )}
                                {layout.gateSummary.orphans > 0 && (
                                    <option value="orphan">{text(`仅未合入分支（${layout.gateSummary.orphans}）`, `Unmerged only (${layout.gateSummary.orphans})`)}</option>
                                )}
                            </select>
                        </label>
                    )}
                    <details class="acp-bt-legend-details">
                        <summary>{text('图例', 'Legend')}</summary>
                        <ul class="acp-bt-legend">
                            <li><span class="acp-bt-swatch is-merge" />{text('主干（当前会话）', 'Trunk (current session)')}</li>
                            <li>
                                <span class="acp-bt-swatch-group" aria-hidden="true">
                                    <span class="acp-bt-swatch is-p0" />
                                    <span class="acp-bt-swatch is-p1" />
                                    <span class="acp-bt-swatch is-p2" />
                                </span>
                                {text('子会话 / 任务分支（同色对应分叉与合入）', 'Session / task branches (color pairs fork & merge)')}
                            </li>
                            <li><span class="acp-bt-swatch-x" aria-hidden="true">×</span>{text('未合入分支（失败/取消）', 'Unmerged branch (failed/canceled)')}</li>
                            <li><span class="acp-bt-swatch is-msg-out" />{text('↗ 发出跨会话消息', '↗ Outgoing message')}</li>
                            <li><span class="acp-bt-swatch is-msg-in" />{text('↙ 收到跨会话消息', '↙ Incoming message')}</li>
                        </ul>
                    </details>
                </div>
                {!isEmbedTrajectory && (
                    <p class="acp-bt-readonly-note">
                        {text(
                            '只读视图：接口只做 GET，不写账本、不改状态；指标来自网关统计投影，页面不重算。',
                            'Read-only: these routes are GETs that write no ledger and change no state. Every number comes from the gateway projection; the page recomputes nothing.'
                        )}
                    </p>
                )}
            </details>
            {error && <ErrorState title={text('轮次时间线读取失败', 'Could not load the timeline')} message={error} onRetry={() => setReload(value => value + 1)} />}
            {!error && loading && <p class="acp-muted">{text('正在读取主管会话轮次…', 'Loading the coordinator turns…')}</p>}
            {!error && !loading && timeline && !timeline.available && (
                <p class="acp-agent-note is-warning">
                    {text(`这条会话没有可读的轮次记录（${timeline.reason ?? 'unavailable'}）。这只是少了时间线，不影响任务与遥测。`,
                        `No readable turn journal for this session (${timeline.reason ?? 'unavailable'}). Only the timeline is missing; tasks and telemetry are unaffected.`)}
                </p>
            )}
            {!error && !loading && timeline?.available && hasNothing && (
                <p class="acp-muted">{text('这条会话还没有可展示的轮次。', 'This session has no turn to show yet.')}</p>
            )}
            {!error && !loading && timeline?.available && layout.rows.length > 0 && (
                <SessionBranchTreeRows layout={layout} onDrillDown={onDrillDown} onFocusSwimlane={toggleFocusSwimlane} onToggleExpand={toggleExpand} />
            )}
            {!error && !loading && timeline?.available && unmatched.length > 0 && (
                <div class="acp-timeline-unmatched">
                    <h5>{text('未匹配到轮次的派发', 'Dispatches not matched to a turn')}（{unmatched.length}）</h5>
                    <p class="acp-muted">
                        {text('这些派发发生在首轮之前、末轮之后，或没有时间戳，无法诚实地归到某一轮。',
                            'These dispatches happened before the first turn, after the last one, or carry no timestamp, so no turn can honestly own them.')}
                    </p>
                    <ul>
                        {unmatched.map(job => (
                            <li key={job.jobId}>
                                <button type="button" class="acp-timeline-job" title={`${job.jobId} · ${job.executionStatus}`}
                                    onClick={() => onOpenTrace(job.traceId)}>
                                    {clipText((job.title ?? '').trim() || job.jobId, 40)}
                                </button>
                                <small class="acp-muted">{job.executionStatus}</small>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
        </section>
    );
}

function TodoBreakdown({ created, updated, closed }: { created?: number; updated?: number; closed?: number }) {
    const c = created ?? 0, u = updated ?? 0, cl = closed ?? 0;
    if (c === 0 && u === 0 && cl === 0) return <>{'0'}</>;
    return <span class="acp-nums">{text(`新建 ${c} · 更新 ${u} · 关闭 ${cl}`, `Created ${c} · Updated ${u} · Closed ${cl}`)}</span>;
}

/**
 * The tree rows. Each `<li>` is a 2-column CSS grid — `[gutter | body]` — so the per-row SVG is exactly
 * the row's height and the trunk/rails can never drift out of alignment with the business content.
 */
function SessionBranchTreeRows({ layout, onDrillDown, onFocusSwimlane, onToggleExpand }: {
    layout: ReturnType<typeof buildBranchTreeLayout>;
    onDrillDown: (sessionId: string, title?: string) => void;
    onFocusSwimlane: (traceId: string) => void;
    onToggleExpand: (runKey: string) => void;
}) {
    const gutterWidth = BRANCH_TREE_GUTTER_PAD * 2 + layout.maxLane * BRANCH_TREE_LANE_GAP;
    return (
        <ol class="acp-bt-rows">
            {layout.rows.map((row, index) => (
                <li key={`${row.runKey}-${index}`} class={`acp-bt-row is-${row.kind}`}
                    style={{ gridTemplateColumns: `${gutterWidth}px minmax(0, 1fr)` }}>
                    <div class="acp-bt-row-gutter-cell">
                        <BranchTreeRowGutter row={row} isFirst={index === 0} isLast={index === layout.rows.length - 1}
                            gutterWidth={gutterWidth} />
                    </div>
                    <div class="acp-bt-row-body">
                        {row.kind === 'collapsed'
                            ? <CollapsedRowRow row={row} onToggleExpand={onToggleExpand} />
                            : <TurnRow row={row} onDrillDown={onDrillDown} onFocusSwimlane={onFocusSwimlane} />}
                    </div>
                </li>
            ))}
        </ol>
    );
}

/** A collapsed run of pure-local turns: `T1–T7 · 7 轮本地探索 + 汇总 + 展开`. */
function CollapsedRowRow({ row, onToggleExpand }: {
    row: BranchTreeRow & { kind: 'collapsed' };
    onToggleExpand: (runKey: string) => void;
}) {
    const { totalDurationMs, totalSteps, todoCreated, todoUpdated, todoClosed, fromTurn, toTurn, turnCount } = row;
    const hasTodos = (todoCreated ?? 0) + (todoUpdated ?? 0) + (todoClosed ?? 0) > 0;
    return (
        <div class="acp-bt-turn-collapsed">
            <button type="button" class="acp-bt-expand" onClick={() => onToggleExpand(row.runKey)} aria-expanded={false}>
                <span class="acp-bt-expand-toggle" aria-hidden="true">▸</span>
                <span class="acp-bt-turn-title">
                    {text(`T${fromTurn}–T${toTurn} · ${turnCount} 轮本地探索`, `T${fromTurn}–T${toTurn} · ${turnCount} local turns`)}
                </span>
            </button>
            <span class="acp-bt-turn-facts acp-nums">
                {totalDurationMs !== undefined && <span>{formatMs(totalDurationMs, language)}</span>}
                {totalSteps > 0 && <span>{text('步数', 'Steps')} {totalSteps}</span>}
                {hasTodos && <span>{text('待办', 'Todos')} <TodoBreakdown created={todoCreated} updated={todoUpdated} closed={todoClosed} /></span>}
            </span>
            <button type="button" class="acp-bt-unfold"
                onClick={() => onToggleExpand(row.runKey)}>
                {text('展开', 'Expand')}
            </button>
        </div>
    );
}

/** A single-turn row: facts + branch capsules / merge badges / cross-session messages. */
function TurnRow({ row, onDrillDown, onFocusSwimlane }: {
    row: BranchTreeRow & { kind: 'turn' };
    onDrillDown: (sessionId: string, title?: string) => void;
    onFocusSwimlane: (traceId: string) => void;
}) {
    const turn = row.turns[0]!;
    const turnTokens = (turn.inputTokens ?? 0) + (turn.outputTokens ?? 0);
    const hasTurnTodos = (turn.todoCreated ?? 0) + (turn.todoUpdated ?? 0) + (turn.todoClosed ?? 0) > 0;
    return (
        <div class="acp-bt-turn">
            <header class="acp-bt-turn-head">
                <strong class="acp-bt-turn-no">{text('第', 'Turn ')}{turn.turn}{text(' 轮', '')}</strong>
                {turn.durationMs !== undefined && <span class="acp-nums acp-bt-duration">{formatMs(turn.durationMs, language)}</span>}
                {turn.reason && <small class="acp-muted">{turn.reason}</small>}
            </header>
            <div class="acp-bt-turn-facts acp-nums">
                <span>{text('步数', 'Steps')} {turn.steps ?? 0}</span>
                {(turn.toolCalls ?? 0) > 0 && <span>{text('工具', 'Tools')} {turn.toolCalls}</span>}
                {turnTokens > 0 && (
                    <span title={`${formatTokens(turnTokens)} tokens`}>
                        {text('Token', 'Tokens')} {formatCompactTokens(turnTokens)}
                    </span>
                )}
                {hasTurnTodos && <span>{text('待办', 'Todos')} <TodoBreakdown created={turn.todoCreated} updated={turn.todoUpdated} closed={turn.todoClosed} /></span>}
            </div>
            {row.forks.length > 0 && (
                <div class="acp-bt-branch-row">
                    {row.forks.map(fork => {
                        const statusLabel = fork.job.executionStatus === 'failed' ? text('失败', 'Failed')
                            : fork.job.executionStatus === 'canceled' ? text('已取消', 'Canceled')
                            : fork.job.executionStatus === 'rejected' ? text('已拒绝', 'Rejected')
                            : '';
                        const reasonLabel = fork.job.failureReason === 'timeout' ? text('超时', 'Timeout')
                            : fork.job.failureReason === 'cancelled' ? text('取消', 'Canceled')
                            : fork.job.failureReason === 'rejected' ? text('拒绝', 'Rejected')
                            : fork.job.failureReason === 'auth' ? text('鉴权', 'Auth')
                            : fork.job.failureReason === 'quota' ? text('配额', 'Quota')
                            : fork.job.failureReason === 'permission' ? text('权限', 'Permission')
                            : fork.job.failureReason === 'rate_limit' ? text('限流', 'Rate limit')
                            : fork.job.failureReason === 'budget' ? text('预算', 'Budget')
                            : '';
                        const gate = fork.branchKind !== 'review' ? fork.job.gate : undefined;
                        const gateDetail = gate && gate.status !== 'none'
                            ? [
                                gate.reviewRounds ? `CR×${gate.reviewRounds}` : '',
                                gate.kinds.includes('acceptance') ? text('验收', 'Accept') : '',
                                gate.kinds.includes('approval') ? text('审批', 'Approve') : '',
                                gate.kinds.includes('workflow') && !gate.reviewRounds && !gate.kinds.includes('acceptance') ? text('流程', 'Flow') : '',
                                gate.attempts && gate.attempts > 1 ? text(`${gate.attempts}轮`, `${gate.attempts}x`) : '',
                            ].filter(Boolean).join(' · ')
                            : '';
                        return (
                            <button key={fork.branchKey} type="button"
                                class={`acp-bt-branch is-${fork.tone}${fork.orphan ? ' is-orphan' : ''}`}
                                title={fork.title}
                                onClick={() => fork.childSessionId
                                    ? onDrillDown(fork.childSessionId, fork.title)
                                    : onFocusSwimlane(branchTreeSwimlaneKey(fork.job))}>
                                <span class={`acp-bt-branch-dot is-${fork.tone}`} aria-hidden="true" />
                                <span class="acp-bt-branch-title">{clipText(fork.title, 44)}</span>
                                {fork.orphan && statusLabel && (
                                    <span class="acp-bt-fail-tag">
                                        {statusLabel}{reasonLabel && reasonLabel !== statusLabel ? ` · ${reasonLabel}` : ''}
                                    </span>
                                )}
                                {!fork.orphan && (fork.branchKind === 'review' || fork.branchKind === 'rework') && (
                                    <span class="acp-bt-branch-kind">
                                        {fork.branchKind === 'review' ? text('审查', 'Review') : text('返工', 'Rework')}
                                    </span>
                                )}
                                {gate && !fork.orphan && (
                                    <span class={`acp-bt-gate-pill is-${gate.status}`}>
                                        {gate.status === 'passed' ? text('已过门禁', 'Gated ✓')
                                            : gate.status === 'rejected' ? text('门禁打回', 'Gate ✕')
                                            : gate.status === 'pending' ? text('待门禁', 'Gate …')
                                            : text('无门禁', 'No gate')}
                                        {gateDetail && <span class="acp-bt-gate-detail"> · {gateDetail}</span>}
                                    </span>
                                )}
                                <span class="acp-bt-branch-turn acp-nums">
                                    {fork.orphan
                                        ? `T${fork.forkTurn} ×`
                                        : fork.returnTurn !== undefined
                                            ? `${fork.forkTurn} → ${fork.returnTurn}`
                                            : text('进行中', 'Running')}
                                </span>
                                {fork.durationMs !== undefined && <span class="acp-nums acp-bt-branch-dur">{formatMs(fork.durationMs, language)}</span>}
                                {fork.childSessionId && <span class="acp-bt-branch-drill">{text('下钻 →', 'Drill →')}</span>}
                            </button>
                        );
                    })}
                </div>
            )}
            {row.merges.length > 0 && (
                <div class="acp-bt-merge-row">
                    {row.merges.map(merge => (
                        <button key={merge.branchKey} type="button"
                            class={`acp-bt-merge is-${merge.tone}`}
                            title={merge.title}
                            onClick={() => merge.childSessionId
                                ? onDrillDown(merge.childSessionId, merge.title)
                                : onFocusSwimlane(branchTreeSwimlaneKey(merge.job))}>
                            <span class={`acp-bt-branch-dot is-${merge.tone}`} aria-hidden="true" />
                            <span class="acp-bt-merge-arrow" aria-hidden="true">↙</span>
                            <span class="acp-bt-merge-title">{text('合入：', 'Merge: ')}{clipText(merge.title, 32)}</span>
                            <span class="acp-nums acp-bt-merge-turn">（{text('自 T', 'from T')}{merge.forkTurn}）</span>
                        </button>
                    ))}
                </div>
            )}
            {row.messages.length > 0 && (
                <div class="acp-bt-msg-row">
                    {row.messages.map(message => (
                        <button key={message.messageId} type="button"
                            class={`acp-bt-msg is-${message.direction}`}
                            title={message.peerSessionId}
                            onClick={() => onDrillDown(message.peerSessionId, message.peerSessionTitle ?? undefined)}>
                            <span class="acp-bt-msg-arrow" aria-hidden="true">
                                {message.direction === 'out' ? '↗' : '↙'}
                            </span>
                            <span class="acp-bt-msg-dir">
                                {message.direction === 'out' ? text('发出 →', 'Sent →') : text('收到 ←', 'Received ←')}
                            </span>
                            <span class="acp-bt-msg-text">
                                {message.peerSessionTitle ? clipText(message.peerSessionTitle, 32) : shortTraceId(message.peerSessionId)}
                            </span>
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}

function TraceDetail({ traceId, onBack, onOpenTrace, isEmbedTrajectory }: { traceId: string; onBack: () => void; onOpenTrace: (traceId: string) => void; isEmbedTrajectory?: boolean }) {
    const [topology, setTopology] = useState<AcpTraceTopology | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [reload, setReload] = useState(0);
    /** Which task box is highlighted. Selection is view-only: it writes nothing and fetches nothing. */
    const [selectedJob, setSelectedJob] = useState<string | undefined>(undefined);
    /** PR-T9: the reference-frame stack for the vertical branch tree (rooted at the coordinator). */
    const [frameStack, setFrameStack] = useState<Array<{ sessionId: string; title?: string }>>([]);
    /**
     * Which projection of the chain is on screen: the vertical session branch tree, or the causal
     * task graph. Both read the same topology; the graph had no entry point at all (the component
     * existed but nothing rendered it), so the causal view was unreachable and its canvas could not
     * be checked. The branch tree stays the default because it answers "what happened in order".
     */
    const [chainView, setChainView] = useState<'tree' | 'graph'>('tree');

    useEffect(() => {
        let disposed = false;
        setLoading(true);
        // Never keep the previous trace on screen while a different one loads.
        setTopology(null);
        // A selection belongs to the trace it was made in: carrying it across would highlight a task
        // that is not even in the new graph.
        setSelectedJob(undefined);
        setFrameStack([]);
        void (async () => {
            try {
                const next = await acpTelemetryService.trace(traceId);
                if (disposed) return;
                setTopology(next);
                setError('');
            } catch (failure) {
                if (!disposed) setError(failure instanceof Error ? failure.message : String(failure));
            } finally {
                if (!disposed) setLoading(false);
            }
        })();
        return () => {
            disposed = true;
        };
    }, [traceId, reload]);

    // A late answer for another id must never render under this one.
    const active = topology && topology.traceId === traceId ? topology : null;
    /** The trace's main coordinating session: the default the timeline block loads. */
    const defaultTimelineSession = useMemo(() => (active ? primaryCoordinatorSession(active) : undefined), [active]);

    /** PR-T9: prune any drilled frames that no longer have a session default (e.g. trace switch). */
    useEffect(() => {
        if (!active) return;
        if (frameStack.length === 0 && defaultTimelineSession) setFrameStack([{ sessionId: defaultTimelineSession }]);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [active, defaultTimelineSession]);

    /** The painted stack, readable from a handler without re-subscribing it. */
    const frameStackRef = useRef(frameStack);
    frameStackRef.current = frameStack;

    /**
     * Push a session onto the reference-frame stack (drill down), or no-op for the same session.
     *
     * CR R1 (S2): the next stack is computed here, in the handler, from the painted value — never
     * inside a `setFrameStack` updater. A React/Preact updater may be invoked more than once or be
     * discarded, so mutating an outer `changed` flag from inside one makes the scroll reset depend on
     * render timing.
     */
    const drillDown = (sessionId: string, title?: string) => {
        const current = frameStackRef.current;
        const last = current[current.length - 1];
        if (last && last.sessionId === sessionId) return;
        const next = [...current, { sessionId, title }];
        frameStackRef.current = next;
        setFrameStack(next);
        // PR-T18: a drill-down swaps the whole tree, so the reader starts at the new trunk's top
        // instead of landing mid-row in a tree they never scrolled to.
        scrollPageToTop();
    };
    /** Pop back up to a given stack index (breadcrumb click). */
    const popToFrame = (index: number) => {
        const current = frameStackRef.current;
        if (index < 0 || index >= current.length || index === current.length - 1) return;
        const next = current.slice(0, index + 1);
        frameStackRef.current = next;
        setFrameStack(next);
        scrollPageToTop();
    };
    const currentFrame = frameStack[frameStack.length - 1]
        ?? { sessionId: defaultTimelineSession, title: undefined };
    const sessionTitleOf = (sessionId: string | undefined): string | undefined => {
        if (!sessionId) return undefined;
        return active?.sessionTitles?.[sessionId]
            ?? (sessionId === active?.coordinatorSessionId ? active?.coordinatorSessionTitle : undefined);
    };
    const frameTitleOf = (sessionId: string | undefined): string | undefined => {
        if (!sessionId) return undefined;
        const frame = frameStack.find(entry => entry.sessionId === sessionId);
        return frame?.title ?? sessionTitleOf(sessionId);
    };

    return (
        <section class="acp-telemetry-detail">
            <div class="acp-backbar">
                <button type="button" class="acp-button" onClick={() => { scrollPageToTop(); onBack(); }}>
                    {text('← 返回任务链列表', '← Back to task chains')}
                </button>
                {/* PR-T18: the bar carries the chain's short title, so a phone reader knows which chain
                    the sticky bar belongs to without scrolling up to the heading. */}
                <div class="acp-backbar-title">
                    <strong title={active ? traceDisplayTitle(active) : traceId}>
                        {active ? traceShortTitle(active) : shortTraceId(traceId)}
                    </strong>
                </div>
            </div>
            {loading && !active && <p class="acp-muted">{text('正在读取任务链…', 'Loading task chain…')}</p>}
            {error && <ErrorState title={text('任务链读取失败', 'Could not load task chain')} message={error} onRetry={() => setReload(value => value + 1)} />}
            {active && !error && (
                <>
                    <header class="acp-telemetry-detail-head">
                        <div class="acp-telemetry-detail-title-row">
                            <h2 class="acp-telemetry-detail-title" title={traceDisplayTitle(active)}>{traceDisplayTitle(active)}</h2>
                            {active.workspaceLabel !== undefined && active.workspaceLabel !== UNASSIGNED_WORKSPACE && (
                                <span class="acp-telemetry-workspace-tag" title={active.workspacePath ?? active.workspaceLabel}>
                                    {active.workspaceLabel}
                                </span>
                            )}
                            <span class={`acp-telemetry-shape is-${active.shape}`}>{shapeLabel(active.shape, language)}</span>
                        </div>
                        <div class="acp-telemetry-detail-sub">
                            <code class="acp-muted acp-nums" title={active.traceId}>{active.traceId}</code>
                        </div>
                    </header>
                    <nav class="acp-bt-crumbs" aria-label={text('当前会话层级', 'Session hierarchy')}>
                        <span class="acp-bt-crumb is-root" title={active.traceId}>
                            {traceShortTitle(active)}
                        </span>
                        {frameStack.map((frame, index) => (
                            <span key={`${frame.sessionId}-${index}`} class={`acp-bt-crumb is-${index === frameStack.length - 1 ? 'current' : 'ancestor'}`}>
                                <span class="acp-bt-crumb-sep" aria-hidden="true">/</span>
                                <button type="button" class="acp-bt-crumb-btn"
                                    onClick={() => popToFrame(index)}
                                    title={frame.sessionId}>
                                    {frame.title ?? sessionTitleOf(frame.sessionId) ?? shortTraceId(frame.sessionId)}
                                </button>
                            </span>
                        ))}
                    </nav>
                    <div class="acp-telemetry-chain-view" role="group" aria-label={text('任务链视图', 'Task chain view')}>
                        <button
                            type="button"
                            class={`acp-telemetry-chain-btn${chainView === 'tree' ? ' is-active' : ''}`}
                            aria-pressed={chainView === 'tree'}
                            onClick={() => setChainView('tree')}
                        >
                            {text('分支树', 'Branch tree')}
                        </button>
                        <button
                            type="button"
                            class={`acp-telemetry-chain-btn${chainView === 'graph' ? ' is-active' : ''}`}
                            aria-pressed={chainView === 'graph'}
                            onClick={() => setChainView('graph')}
                        >
                            {text('关联图', 'Task graph')}
                        </button>
                    </div>
                    {chainView === 'tree' ? (
                        <SessionBranchTree
                            sessionId={currentFrame.sessionId}
                            sessionTitle={frameTitleOf(currentFrame.sessionId)}
                            defaultFocusedTraceId={frameStack.length <= 1 ? active.traceId : undefined}
                            onDrillDown={drillDown}
                            onOpenTrace={onOpenTrace}
                            isEmbedTrajectory={isEmbedTrajectory}
                        />
                    ) : (
                        <TraceDag
                            topology={active}
                            selected={selectedJob}
                            onSelect={jobId => setSelectedJob(current => current === jobId ? undefined : jobId)}
                            onSelectSession={sessionId => drillDown(sessionId, sessionTitleOf(sessionId))}
                        />
                    )}
                    <details class="acp-telemetry-details">
                        <summary>{text('耗时与成本指标', 'Timing & cost metrics')}（{active.timingSummary.jobs} {text('任务', 'jobs')} · {formatMs(active.timingSummary.traceWallMs, language)} · {formatUsd(active.totalCostUsd)}）</summary>
                        <dl class="acp-telemetry-metrics">
                            <Metric label={text('任务', 'Jobs')} value={String(active.timingSummary.jobs)} />
                            <Metric label={text('轮次', 'Rounds')} value={String(active.timingSummary.attempts)} />
                            <Metric label={text('最大并发', 'Max concurrency')} value={String(active.maxConcurrency)} />
                            <Metric label={text('整链耗时', 'Trace wall clock')} value={formatMs(active.timingSummary.traceWallMs, language)} />
                            <Metric label={text('并行加速比', 'Parallel speedup')} value={formatRatio(active.parallelSpeedup)}
                                hint={text('子任务执行毫秒之和 ÷ 整链实际耗时毫秒', 'Sum of child execution ms ÷ trace wall clock ms')} />
                            <Metric label={text('单位耗时成本', 'Cost rate')} value={formatCostSpeedup(active.costSpeedup)}
                                hint={text('子任务花费 ÷ 整链实际耗时（按每秒折算）', 'Child spend ÷ trace wall clock (shown per second)')} />
                            <Metric label={text('token 合计', 'Total tokens')} value={formatTokens(active.totalTokens)} />
                            <Metric label={text('成本合计', 'Total cost')} value={formatUsd(active.totalCostUsd)} />
                            <Metric label={text('排队', 'Queued')} value={formatMs(active.timingSummary.queueMs, language)} />
                            <Metric label={text('执行', 'Executing')} value={formatMs(active.timingSummary.executionMs, language)} />
                            <Metric label={text('等人', 'Human wait')} value={formatMs(active.timingSummary.humanWaitMs, language)} />
                            <Metric label={text('回执送达', 'Notice delivered')} value={formatMs(active.timingSummary.noticeDeliveryMs, language)} />
                            <Metric label={text('回执确认', 'Notice acked')} value={formatMs(active.timingSummary.noticeAckMs, language)} />
                            <Metric label={text('未结束轮次', 'Open rounds')} value={String(active.timingSummary.openAttempts)} />
                        </dl>
                        {active.concurrencyGroups.length > 0 && (
                            <section class="acp-telemetry-groups">
                                <h4>{text('并发分组', 'Concurrency groups')}</h4>
                                <ul>
                                    {active.concurrencyGroups.map(group => (
                                        <li key={`${group.key}-${group.jobIds.join('-')}`}>
                                            <span class="acp-mode-label">{group.scope === 'parent' ? text('同父任务', 'Same parent') : text('同发起会话', 'Same origin')}</span>
                                            <code>{group.jobIds.join(' · ')}</code>
                                            <span class="acp-nums">{text('并发', 'Concurrency')} {group.maxConcurrency}</span>
                                        </li>
                                    ))}
                                </ul>
                            </section>
                        )}
                    </details>
                    <details class="acp-telemetry-details">
                        <summary>{text('任务明细与执行轮次', 'Jobs and rounds')}（{active.nodes.length}）</summary>
                        <section class="acp-telemetry-nodes">
                            <ul class="acp-telemetry-node-list">
                                {active.nodes.map(job => (
                                    <JobNode key={job.jobId} job={job} selected={selectedJob === job.jobId}
                                        onSelect={() => setSelectedJob(current => current === job.jobId ? undefined : job.jobId)} />
                                ))}
                            </ul>
                            {active.nodes.length === 0 && <p class="acp-muted">{text('这条任务链没有任务节点。', 'This trace has no job node.')}</p>}
                        </section>
                    </details>
                    <details class="acp-telemetry-details">
                        <summary>{text('关联关系与本链会话分工', 'Relations & session breakdown')}（{active.edges.length} / {active.sessionProfiles.length}）</summary>
                        <section class="acp-telemetry-edges-section">
                            <h4>{text('关联关系', 'Relations')}</h4>
                            <EdgeList edges={active.edges} />
                        </section>
                        <section class="acp-telemetry-sessions-section">
                            <h4>{text('本链会话分工', 'Session breakdown (this chain)')}</h4>
                            <TraceSessions profiles={active.sessionProfiles} />
                        </section>
                    </details>
                </>
            )}
        </section>
    );
}

/**
 * The cross-trace spectrum: who executed, who coordinated, and how much of each.
 *
 * PR-T5: a session row is a button that loads that session's turn timeline underneath, so the spectrum
 * answers "how much did it route" and "what did its turns actually do" from one place.
 */
/**
 * PR-T16: Session-first collaboration view. Left pane lists active sessions (coordinators first);
 * right pane renders the selected session's vertical branch tree with task-chain & gate filters and
 * recursive child-session drill-down.
 */
/** The top back bar a standalone phone page shows above a session detail. */
export interface SessionDetailBar {
    sessionId: string;
    title?: string;
    depth: number;
    back: () => void;
}

function logicalKindLabel(kind: AcpLogicalSessionKind): string {
    if (kind === 'resident') return text('常驻', 'Resident');
    if (kind === 'a2a') return text('A2A Worker', 'A2A Worker');
    if (kind === 'human') return text('人类', 'Human');
    return text('普通', 'User');
}

function LogicalSessionsPanel({
    logicalList,
    spectrum,
    focusLogicalId,
    onOpenSessionBranch,
}: {
    logicalList: AcpLogicalSessionList;
    spectrum: AcpSessionSpectrum | null;
    focusLogicalId?: string;
    onOpenSessionBranch: (sessionId: string) => void;
}) {
    const [kind, setKind] = useState<LogicalSessionKindFilter>('all');
    const [rotatedOnly, setRotatedOnly] = useState(false);
    const [query, setQuery] = useState('');
    const [selectedId, setSelectedId] = useState<string | undefined>(focusLogicalId);
    const [mobileDetail, setMobileDetail] = useState(Boolean(focusLogicalId));

    useEffect(() => {
        if (!focusLogicalId) return;
        setSelectedId(focusLogicalId);
        setKind('all');
        setRotatedOnly(false);
        setMobileDetail(true);
    }, [focusLogicalId]);

    const counts = useMemo(() => logicalKindCounts(logicalList.sessions), [logicalList.sessions]);
    const rows = useMemo(
        () => filterLogicalSessions(logicalList.sessions, { kind, rotatedOnly, query }),
        [logicalList.sessions, kind, rotatedOnly, query],
    );

    const active = useMemo(() => {
        if (selectedId) {
            const matched = logicalList.sessions.find(item => item.logicalSessionId === selectedId);
            if (matched) return matched;
        }
        return rows[0];
    }, [logicalList.sessions, rows, selectedId]);

    const spectrumIds = useMemo(
        () => new Set((spectrum?.sessions ?? []).map(item => item.sessionId)),
        [spectrum],
    );
    const chain = useMemo(() => (active ? orderedShellChain(active) : []), [active]);
    const truncated = logicalList.total > logicalList.sessions.length;
    const kindFilters: LogicalSessionKindFilter[] = ['all', 'resident', 'a2a', 'user', 'human'];

    return (
        <div class={`acp-telemetry-layout acp-logical-layout${mobileDetail && active ? ' is-showing-detail' : ''}`}>
            <div class="acp-telemetry-list">
                <label class="acp-workflow-search">
                    <span>{text('搜索', 'Search')}</span>
                    <input
                        value={query}
                        placeholder={text('按逻辑 ID、物理壳、角色、jobId 或 preset 筛选', 'Filter by logical ID, shell, role, jobId or preset')}
                        onInput={event => setQuery(event.currentTarget.value)}
                    />
                </label>
                <nav class="acp-telemetry-shape-filter" aria-label={text('逻辑会话类型', 'Logical session kind')}>
                    {kindFilters.map(value => (
                        <button key={value} type="button" aria-pressed={kind === value} onClick={() => setKind(value)}>
                            {value === 'all' ? text('全部', 'All') : logicalKindLabel(value)}
                            <span class="acp-nums">{counts[value]}</span>
                        </button>
                    ))}
                    <button type="button" aria-pressed={rotatedOnly} onClick={() => setRotatedOnly(value => !value)}>
                        {text('仅换壳链', 'Rotated only')}
                        <span class="acp-nums">{counts.rotated}</span>
                    </button>
                </nav>
                {truncated && (
                    <p class="acp-muted acp-logical-truncated">
                        {text(`共 ${logicalList.total} 条逻辑会话，当前展示最近更新的 ${logicalList.sessions.length} 条。`, `${logicalList.total} logical sessions exist; showing the ${logicalList.sessions.length} most recently updated.`)}
                    </p>
                )}
                {rows.length === 0 ? (
                    <EmptyState
                        title={logicalList.sessions.length === 0 ? text('暂无逻辑会话记录', 'No logical session yet') : text('当前筛选无匹配记录', 'No logical session matches')}
                        description={text('绑定会话、常驻角色或派发 A2A 子任务后，这里会统一展示其逻辑身份与物理壳链。', 'Bound sessions, residents, and dispatched A2A workers appear here with their full shell chains.')}
                    />
                ) : (
                    rows.map(session => {
                        const isSelected = active?.logicalSessionId === session.logicalSessionId;
                        const roleTag = session.capabilities?.roleKind ?? session.a2a?.role ?? session.a2a?.agentPreset;
                        return (
                            <button
                                key={session.logicalSessionId}
                                type="button"
                                class={`acp-telemetry-trace acp-logical-row${isSelected ? ' is-selected' : ''}`}
                                aria-pressed={isSelected}
                                onClick={() => { setSelectedId(session.logicalSessionId); setMobileDetail(true); }}
                            >
                                <div class="acp-telemetry-trace-head">
                                    <span class={`acp-logical-kind is-${session.kind}`}>{logicalKindLabel(session.kind)}</span>
                                    <strong title={session.logicalSessionId}>{session.logicalSessionId}</strong>
                                    <span class={`acp-logical-shell-count acp-nums${session.shells.length > 1 ? ' is-rotated' : ''}`}>
                                        {session.shells.length} {text('壳', session.shells.length === 1 ? 'shell' : 'shells')}
                                    </span>
                                </div>
                                <div class="acp-telemetry-trace-meta acp-nums">
                                    <span>{text('当前壳', 'Current')}: {shortTraceId(session.currentShell.sessionId)}</span>
                                    <span> · {session.currentShell.host}</span>
                                    {roleTag ? <span> · {roleTag}</span> : null}
                                </div>
                            </button>
                        );
                    })
                )}
            </div>
            <div class="acp-telemetry-detail-pane">
                {active ? (
                    <section class="acp-telemetry-detail acp-logical-detail">
                        <div class="acp-logical-mobile-back">
                            <button type="button" class="acp-button" onClick={() => setMobileDetail(false)}>
                                {text('← 返回列表', '← Back to list')}
                            </button>
                        </div>
                        <header class="acp-telemetry-detail-head">
                            <span class={`acp-logical-kind is-${active.kind}`}>{logicalKindLabel(active.kind)}</span>
                            <h3 title={active.logicalSessionId}>{active.logicalSessionId}</h3>
                            <span class={`acp-logical-status is-${active.status}`}>
                                {active.status === 'active' ? text('活跃', 'Active') : text('已退休', 'Retired')}
                            </span>
                        </header>
                        <dl class="acp-logical-meta">
                            <div>
                                <dt>{text('当前物理壳', 'Current shell')}</dt>
                                <dd><code title={active.currentShell.sessionId}>{active.currentShell.sessionId}</code></dd>
                            </div>
                            <div>
                                <dt>{text('当前宿主', 'Host')}</dt>
                                <dd>{active.currentShell.host}</dd>
                            </div>
                            <div>
                                <dt>{text('壳链深度', 'Shell depth')}</dt>
                                <dd class="acp-nums">{active.shells.length}</dd>
                            </div>
                            {active.capabilities?.roleKind && (
                                <div>
                                    <dt>{text('角色类型', 'Role kind')}</dt>
                                    <dd>{active.capabilities.roleKind}{active.capabilities.pm ? ' · PM' : ''}{active.capabilities.resident ? ' · resident' : ''}</dd>
                                </div>
                            )}
                            {active.capabilities?.roleId && (
                                <div>
                                    <dt>{text('角色 ID', 'Role ID')}</dt>
                                    <dd><code>{active.capabilities.roleId}</code></dd>
                                </div>
                            )}
                            {active.capabilities?.homeCwd && (
                                <div>
                                    <dt>{text('工作目录', 'Home cwd')}</dt>
                                    <dd><code>{active.capabilities.homeCwd}</code></dd>
                                </div>
                            )}
                            {active.a2a?.jobId && (
                                <div>
                                    <dt>{text('关联任务', 'A2A job')}</dt>
                                    <dd>
                                        <a class="acp-logical-link" href={`#acp/tasks/${encodeURIComponent(active.a2a.jobId)}`}>
                                            <code>{active.a2a.jobId}</code> →
                                        </a>
                                    </dd>
                                </div>
                            )}
                            {active.a2a?.originSessionId && (
                                <div>
                                    <dt>{text('派单来源', 'Origin session')}</dt>
                                    <dd><code>{active.a2a.originSessionId}</code></dd>
                                </div>
                            )}
                            {active.a2a?.targetId && (
                                <div>
                                    <dt>{text('执行目标', 'Target')}</dt>
                                    <dd><code>{active.a2a.targetId}</code></dd>
                                </div>
                            )}
                            {active.a2a?.agentPreset && (
                                <div>
                                    <dt>{text('Preset', 'Preset')}</dt>
                                    <dd><code>{active.a2a.agentPreset}</code></dd>
                                </div>
                            )}
                        </dl>
                        <div class="acp-logical-chain-section">
                            <h4>{text('物理壳链时间线', 'Physical shell chain')}（{chain.length}）</h4>
                            <ol class="acp-logical-chain">
                                {chain.map(item => (
                                    <li key={`${item.index}-${item.sessionId}`} class={`acp-logical-shell${item.isCurrent ? ' is-current' : item.isRetired ? ' is-retired' : ''}`}>
                                        <div class="acp-logical-shell-head">
                                            <span class="acp-logical-shell-index acp-nums">#{item.index}</span>
                                            <code title={item.sessionId}>{item.sessionId}</code>
                                            <span class={`acp-logical-shell-state${item.isCurrent ? ' is-current' : ' is-retired'}`}>
                                                {item.isCurrent ? text('当前活跃', 'Current') : text('已退休归档', 'Retired')}
                                            </span>
                                            {spectrumIds.has(item.sessionId) && (
                                                <button type="button" class="acp-button acp-logical-branch-btn" onClick={() => onOpenSessionBranch(item.sessionId)}>
                                                    {text('查看分支 →', 'Branches →')}
                                                </button>
                                            )}
                                        </div>
                                        <div class="acp-logical-shell-meta acp-nums">
                                            <span>{text('宿主', 'Host')}: {item.host}</span>
                                            <span> · {text('绑定于', 'Bound')} {date(item.boundAt)}</span>
                                            {item.retiredAt ? <span> · {text('退休于', 'Retired')} {date(item.retiredAt)}</span> : null}
                                            {item.rotatedOutTo ? <span> · {text('切至', '→')} {shortTraceId(item.rotatedOutTo)}</span> : null}
                                            {item.reason ? <span> · {item.reason}</span> : null}
                                        </div>
                                    </li>
                                ))}
                            </ol>
                        </div>
                    </section>
                ) : (
                    <EmptyState
                        title={text('选择一条逻辑会话', 'Pick a logical session')}
                        description={text('左侧展示所有统一登记的常驻角色、A2A Worker、人类席位与用户会话，点击查看完整物理壳链。', 'Select a logical session on the left to inspect its physical shell chain and bindings.')}
                    />
                )}
            </div>
        </div>
    );
}

function SessionSpectrumPanel({ spectrum, logicalSessions, focusSessionId, focusTraceId, onOpenTrace, onOpenLogicalSession, onBackToTodos, isEmbedTrajectory = false, onDetailChange }: {
    spectrum: AcpSessionSpectrum;
    logicalSessions: readonly AcpLogicalSession[];
    focusSessionId?: string;
    focusTraceId?: string;
    onOpenTrace: (traceId: string) => void;
    onOpenLogicalSession?: (logicalSessionId: string) => void;
    onBackToTodos?: () => void;
    isEmbedTrajectory?: boolean;
    onDetailChange?: (detail: SessionDetailBar | null) => void;
}) {
    const [sessionQuery, setSessionQuery] = useState('');
    // PR-T18: one reducer owns the frame stack and the phone master/detail switch (see reduceSessionView).
    const [view, setView] = useState<SessionViewState>(initialSessionView);
    const frameStack = view.frames;
    const mobileListOpen = view.listOpen;
    const appliedFocusRef = useRef<string | undefined>(undefined);

    /** The painted view, readable from a handler without re-subscribing the callback. */
    const viewRef = useRef(view);
    viewRef.current = view;

    /**
     * CR R1 (M1/S1): compute the next state synchronously from the painted one, so the scroll reset
     * is decided by a real screen change rather than by the action's name, and never inside a state
     * updater (an updater may run twice or be discarded).
     */
    const dispatch = useCallback((action: SessionViewAction) => {
        const current = viewRef.current;
        const next = reduceSessionView(current, action);
        if (next === current) return;
        viewRef.current = next;
        setView(next);
        if (sessionViewResetsScroll(current, action)) scrollPageToTop();
    }, []);

    const orderedSessions = useMemo(() => {
        const needle = sessionQuery.trim().toLowerCase();
        return [...spectrum.sessions]
            .filter(entry => {
                if (!needle) return true;
                const hay = `${entry.sessionTitle ?? ''} ${entry.sessionId} ${entry.workspaceLabel ?? ''} ${entry.workspacePath ?? ''}`.toLowerCase();
                return hay.includes(needle);
            })
            .sort((a, b) => {
                const aCoord = a.routedOutCount > 0 ? 1 : 0;
                const bCoord = b.routedOutCount > 0 ? 1 : 0;
                if (aCoord !== bCoord) return bCoord - aCoord;
                return (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? '');
            });
    }, [spectrum.sessions, sessionQuery]);

    // When hosted inside DSH right-sidebar "A2A Trajectory", follow the active DSH conversation
    // session automatically whenever it appears in the spectrum.
    useEffect(() => {
        if (!focusSessionId || appliedFocusRef.current === focusSessionId) return;
        const matched = spectrum.sessions.find(entry => entry.sessionId === focusSessionId);
        if (!matched) return;
        appliedFocusRef.current = focusSessionId;
        const next = reduceSessionView(viewRef.current, {
            kind: 'root',
            frame: { sessionId: matched.sessionId, title: matched.sessionTitle, workspaceLabel: matched.workspaceLabel },
        });
        if (next !== viewRef.current) {
            viewRef.current = next;
            setView(next);
        }
    }, [focusSessionId, spectrum.sessions]);

    // Auto-select the leading session when nothing is selected yet or the root disappeared,
    // unless the user explicitly navigated back to the session list on narrow viewports.
    useEffect(() => {
        if (mobileListOpen || orderedSessions.length === 0) return;
        const root = frameStack[0];
        if (!root || !spectrum.sessions.some(entry => entry.sessionId === root.sessionId)) {
            const preferred = focusSessionId
                ? spectrum.sessions.find(entry => entry.sessionId === focusSessionId)
                : undefined;
            const first = preferred ?? orderedSessions[0]!;
            // Auto-selection is not a reader navigation: it never resets the scroll position.
            const next = reduceSessionView(view, {
                kind: 'root',
                frame: { sessionId: first.sessionId, title: first.sessionTitle, workspaceLabel: first.workspaceLabel },
            });
            if (next !== view) {
                viewRef.current = next;
                setView(next);
            }
        }
    }, [mobileListOpen, orderedSessions, spectrum.sessions, frameStack, view, focusSessionId]);

    // Standalone mobile: a session detail gets a top back bar (`.acp-session-top-backbar`) at the
    // very top of the page. The view state lives here, so hand the parent the current frame and
    // the reset-to-list action whenever the detail state changes.
    useEffect(() => {
        if (isEmbedTrajectory || !onDetailChange) return;
        const activeFrame = view.frames[view.frames.length - 1];
        if (!activeFrame || view.listOpen) {
            onDetailChange(null);
            return;
        }
        onDetailChange({
            sessionId: activeFrame.sessionId,
            title: activeFrame.title,
            depth: view.frames.length,
            back: () => dispatch({ kind: 'list' }),
        });
        return () => onDetailChange(null);
    }, [isEmbedTrajectory, onDetailChange, view, dispatch]);

    if (spectrum.sessions.length === 0) {
        return <EmptyState title={text('近期没有会话协作记录', 'No session activity yet')} description={text('派发任务后，这里会按会话展示分支树与门禁覆盖情况。', 'Once tasks are dispatched, this view shows each session branch tree and gate coverage.')} />;
    }

    const selectRootSession = (entry: AcpSessionSpectrum['sessions'][number]) => {
        dispatch({ kind: 'root', frame: { sessionId: entry.sessionId, title: entry.sessionTitle, workspaceLabel: entry.workspaceLabel } });
    };
    const drillDown = (sessionId: string, title?: string) => {
        dispatch({ kind: 'drill', frame: { sessionId, title } });
    };
    const popToFrame = (index: number) => {
        dispatch({ kind: 'pop', index });
    };
    const rootId = frameStack[0]?.sessionId;
    const currentFrame = frameStack[frameStack.length - 1];
    const totals = spectrum.totals;

    return (
        <section class="acp-telemetry-spectrum">
            <div class={`acp-telemetry-layout${currentFrame && !mobileListOpen ? ' is-showing-detail' : ''}`}>
                <div class="acp-telemetry-list">
                    <label class="acp-workflow-search">
                        <span>{text('搜索', 'Search')}</span>
                        <input value={sessionQuery} placeholder={text('按会话标题、工作空间或 sessionId 筛选', 'Filter by title, workspace or sessionId')} onInput={event => setSessionQuery(event.currentTarget.value)} />
                    </label>
                    <p class="acp-muted acp-nums">
                        {text(`共 ${spectrum.sessions.length} 个活跃会话 · 亲自执行 ${formatMs(totals.executedMs, language)} · 派发协作 ${totals.routedOutCount} 次`,
                            `${spectrum.sessions.length} active sessions · Own ${formatMs(totals.executedMs, language)} · Delegated ${totals.routedOutCount}`)}
                    </p>
                    <ul class="acp-telemetry-sessions">
                        {orderedSessions.map(entry => {
                            const sessionTitle = (entry.sessionTitle ?? '').trim();
                            const workspace = entry.workspaceLabel;
                            const isSelected = rootId === entry.sessionId;
                            return (
                                <li key={entry.sessionId} class={`acp-telemetry-session is-${routerTone(entry.routerRatio)}${isSelected ? ' is-selected' : ''}`}>
                                    <header>
                                        <button type="button" class="acp-telemetry-session-select" aria-pressed={isSelected}
                                            onClick={() => selectRootSession(entry)}>
                                            <strong title={sessionTitle ? `${sessionTitle}\n${entry.sessionId}` : entry.sessionId}>
                                                {sessionTitle || shortTraceId(entry.sessionId)}
                                            </strong>
                                            <small class="acp-muted acp-nums" title={entry.sessionId}>{shortTraceId(entry.sessionId)}</small>
                                        </button>
                                        {workspace && <span class="acp-telemetry-workspace-tag" title={entry.workspacePath ?? workspace}>{workspace}</span>}
                                    </header>
                                    <small class="acp-muted">
                                        {spectrumEntryKind(entry, language)} · {text('出现于', 'In')} {entry.traces} {text('条链', 'chains')}
                                        {entry.lastSeenAt ? ` · ${date(entry.lastSeenAt)}` : ''}
                                    </small>
                                    <RouterSplitBar profile={entry} />
                                </li>
                            );
                        })}
                    </ul>
                </div>
                <div class="acp-telemetry-detail-pane">
                    {currentFrame ? (
                        <section class="acp-telemetry-detail">
                            {/* Merged single-row back button + breadcrumb trail whenever drilled into a child frame. */}
                            {frameStack.length > 1 && (
                                <nav class="acp-bt-crumbs" aria-label={text('当前会话层级', 'Session hierarchy')}>
                                    <button
                                        type="button"
                                        class="acp-bt-crumb-back"
                                        onClick={() => popToFrame(frameStack.length - 2)}
                                        aria-label={text('返回上一层', 'Back one level')}
                                        title={text('返回上一层', 'Back one level')}
                                    >
                                        ←
                                    </button>
                                    {frameStack.map((frame, index) => (
                                        <span key={`${frame.sessionId}-${index}`} class={`acp-bt-crumb is-${index === frameStack.length - 1 ? 'current' : 'ancestor'}`}>
                                            {index > 0 && <span class="acp-bt-crumb-sep" aria-hidden="true">/</span>}
                                            <button type="button" class="acp-bt-crumb-btn" onClick={() => popToFrame(index)} title={frame.sessionId}>
                                                {frame.title || shortTraceId(frame.sessionId)}
                                            </button>
                                        </span>
                                    ))}
                                </nav>
                            )}
                            {!isEmbedTrajectory && (() => {
                                const logical = findLogicalSessionForPhysicalId(logicalSessions, currentFrame.sessionId);
                                if (!logical || (logical.kind === 'user' && logical.shells.length <= 1)) return null;
                                return (
                                    <div class="acp-logical-inline-bar">
                                        <span class={`acp-logical-kind is-${logical.kind}`}>{logicalKindLabel(logical.kind)}</span>
                                        <span class="acp-logical-inline-id">
                                            {text('逻辑会话', 'Logical')}: <code title={logical.logicalSessionId}>{logical.logicalSessionId}</code>
                                        </span>
                                        <span class={`acp-logical-shell-count acp-nums${logical.shells.length > 1 ? ' is-rotated' : ''}`}>
                                            {logical.shells.length} {text('壳', logical.shells.length === 1 ? 'shell' : 'shells')}
                                        </span>
                                        {onOpenLogicalSession && (
                                            <button type="button" class="acp-button acp-logical-branch-btn" onClick={() => onOpenLogicalSession(logical.logicalSessionId)}>
                                                {text('查看壳链 →', 'Shell chain →')}
                                            </button>
                                        )}
                                    </div>
                                );
                            })()}
                            <SessionBranchTree
                                sessionId={currentFrame.sessionId}
                                sessionTitle={currentFrame.title}
                                workspaceLabel={currentFrame.workspaceLabel}
                                defaultFocusedTraceId={frameStack.length <= 1 ? focusTraceId : undefined}
                                onDrillDown={drillDown}
                                onOpenTrace={onOpenTrace}
                                onBackToTodos={onBackToTodos}
                                isEmbedTrajectory={isEmbedTrajectory}
                            />
                        </section>
                    ) : (
                        <EmptyState
                            title={text('选择一个会话', 'Pick a session')}
                            description={text('左侧列出近期活跃会话，选中即可查看该会话的纵向分支树、任务链筛选与门禁覆盖情况。', 'Pick a session on the left to inspect its branch tree, task-chain filters, and gate coverage.')}
                        />
                    )}
                </div>
            </div>
        </section>
    );
}

/**
 * The module shell: a trace list on the left, the selected trace or the spectrum on the right.
 *
 * Selection lives in the module's own state (not the hash) because the telemetry panel is a diagnostic
 * view, not a shareable target; a hash change to another module unmounts it and the gateway reloads
 * the list on the next visit.
 */
export function TelemetryModule({
    refreshKey,
    activeTab,
    onSwitchTab,
    onCountsChange,
    focusSessionId,
    focusTraceId,
    onBackToTodos,
    isEmbedTrajectory = false,
}: {
    refreshKey: number;
    activeTab?: TelemetrySubtab;
    onSwitchTab?: (next: TelemetrySubtab) => void;
    onCountsChange?: (counts: { sessions?: number; traces?: number; logical?: number }) => void;
    focusSessionId?: string;
    focusTraceId?: string;
    onBackToTodos?: () => void;
    isEmbedTrajectory?: boolean;
}) {
    const [list, setList] = useState<AcpTraceList | null>(null);
    const [spectrum, setSpectrum] = useState<AcpSessionSpectrum | null>(null);
    const [logicalList, setLogicalList] = useState<AcpLogicalSessionList | null>(null);
    const [loading, setLoading] = useState(true);
    /** Per-panel failures: a broken spectrum must not hide the trace list, and vice versa. */
    const [listError, setListError] = useState('');
    const [spectrumError, setSpectrumError] = useState('');
    const [logicalError, setLogicalError] = useState('');
    const [reload, setReload] = useState(0);
    const [selected, setSelected] = useState<string | undefined>(undefined);
    const [selectedLogicalId, setSelectedLogicalId] = useState<string | undefined>(undefined);
    const [spectrumFocusOverride, setSpectrumFocusOverride] = useState<string | undefined>(undefined);
    const [shape, setShape] = useState<AcpTraceShape | 'all'>('all');
    const [query, setQuery] = useState('');
    const [openOnly, setOpenOnly] = useState(false);
    /** PR-T7: the selected workspace capsule; `undefined` = 全部工作空间 (grouped). */
    const [workspace, setWorkspace] = useState<string | undefined>(undefined);
    const [internalTab, setInternalTab] = useState<TelemetrySubtab>('spectrum');
    const tab = activeTab ?? internalTab;
    /** Standalone mobile: the session detail currently on screen, for the page-top back bar. */
    const [sessionDetailBar, setSessionDetailBar] = useState<SessionDetailBar | null>(null);
    const narrowViewport = typeof window !== 'undefined' && window.innerWidth <= 768;
    /** The painted sub-view, readable outside a state updater (updaters must stay side-effect free). */
    const tabRef = useRef(tab);
    tabRef.current = tab;
    /** PR-T18: 会话分支 ↔ 任务链列表 ↔ 逻辑会话 swaps the whole pane, so the arriving view starts at its top. */
    const switchTab = useCallback((next: TelemetrySubtab) => {
        if (onSwitchTab) {
            onSwitchTab(next);
            return;
        }
        if (tabRef.current !== next) {
            scrollPageToTop();
            setSessionDetailBar(null);
        }
        setInternalTab(next);
    }, [onSwitchTab]);

    // A Todo's "轨迹 →" deep link carries `?trace=<traceId>`: stay in the unified session branch
    // timeline and focus that trace inline instead of jumping into the legacy TraceDetail pane.
    useEffect(() => {
        if (!focusTraceId) return;
        setSelected(undefined);
        switchTab('spectrum');
    }, [focusTraceId, switchTab]);

    useEffect(() => {
        let disposed = false;
        setLoading(true);
        void (async () => {
            // Three INDEPENDENT reads: one failing must not blank the other panels.
            const [tracesResult, sessionsResult, logicalResult] = await Promise.allSettled([
                acpTelemetryService.traces(),
                acpTelemetryService.sessions(),
                acpTelemetryService.logicalSessions({ limit: 200 }),
            ]);
            if (disposed) return;
            setListError(tracesResult.status === 'rejected' ? failureText(tracesResult.reason) : '');
            setSpectrumError(sessionsResult.status === 'rejected' ? failureText(sessionsResult.reason) : '');
            setLogicalError(logicalResult.status === 'rejected' ? failureText(logicalResult.reason) : '');
            if (tracesResult.status === 'fulfilled') setList(tracesResult.value);
            if (sessionsResult.status === 'fulfilled') setSpectrum(sessionsResult.value);
            if (logicalResult.status === 'fulfilled') setLogicalList(logicalResult.value);
            onCountsChange?.({
                sessions: sessionsResult.status === 'fulfilled' ? sessionsResult.value.sessions.length : undefined,
                traces: tracesResult.status === 'fulfilled' ? tracesResult.value.total : undefined,
                logical: logicalResult.status === 'fulfilled' ? logicalResult.value.total : undefined,
            });
            setLoading(false);
        })();
        return () => {
            disposed = true;
        };
    }, [refreshKey, reload]);

    // The gateway already returns the traces newest-first (its `compareTraceSummaryRecency`), and
    // `filterTraces` is a stable predicate, so filtering preserves that order. Re-sorting here would be a
    // second implementation of the recency口径 that could silently drift from the backend's.
    const rows = useMemo(() => filterTraces(list?.traces ?? [], { shape, query, openOnly, workspace }), [list, shape, query, openOnly, workspace]);
    const counts = useMemo(() => shapeCounts(list?.traces ?? []), [list]);
    // PR-T7: workspace filter capsules (全部 + each distinct workspace, newest active first).
    const workspaceOptions = useMemo(() => traceWorkspaceFilterOptions(list?.traces ?? []), [list]);
    // PR-T7: grouped list for the "全部工作空间" view; a single selected workspace shows its rows flat.
    const groupedRows = useMemo(() => (workspace === undefined ? groupTracesByWorkspace(rows) : []), [rows, workspace]);
    const truncated = list !== null && list.total > list.traces.length;

    return (
    <div class={`acp-telemetry-module${!isEmbedTrajectory && sessionDetailBar ? ' is-session-detail' : ''}`}>
        <InfoHint
            summary={text('只读视图说明', 'Read-only view')}
            detail={text(
                '本页仅用于只读观测，不会写入账本或修改任务状态；所有统计指标均直接来自网关投影。',
                'This view is strictly read-only and never mutates ledger or task state; every metric comes directly from the gateway projection.',
            )}
        />
        {!isEmbedTrajectory && narrowViewport && sessionDetailBar && (
            <div class="acp-session-top-backbar">
                <button type="button" class="acp-button acp-session-top-backbar-back" onClick={sessionDetailBar.back}>
                    {text('← 返回会话列表', '← Back to sessions')}
                </button>
                <div class="acp-session-top-backbar-title">
                    <strong title={sessionDetailBar.sessionId}>
                        {sessionDetailBar.title?.trim() || shortTraceId(sessionDetailBar.sessionId)}
                    </strong>
                    {sessionDetailBar.depth > 1 && (
                        <span class="acp-nums">{text(`第 ${sessionDetailBar.depth} 层`, `Level ${sessionDetailBar.depth}`)}</span>
                    )}
                </div>
            </div>
        )}
        {!onSwitchTab && !isEmbedTrajectory && !(narrowViewport && sessionDetailBar) && (
                <nav class="acp-workbench-views" aria-label={text('协作视图', 'Collaboration views')}>
                    <button type="button" aria-pressed={tab === 'spectrum'} onClick={() => switchTab('spectrum')}>
                        {text('会话分支', 'Sessions')}
                        <span class="acp-nums">{spectrum?.sessions.length ?? 0}</span>
                    </button>
                    <button type="button" aria-pressed={tab === 'topology'} onClick={() => switchTab('topology')}>
                        {text('任务链列表', 'Task chains')}
                        <span class="acp-nums">{list?.total ?? 0}</span>
                    </button>
                    <button type="button" aria-pressed={tab === 'logical'} onClick={() => switchTab('logical')}>
                        {text('逻辑会话', 'Logical sessions')}
                        <span class="acp-nums">{logicalList?.total ?? 0}</span>
                    </button>
                </nav>
            )}
            {loading && !list && !spectrum && !logicalList && <p class="acp-muted">{text('正在读取协作数据…', 'Loading telemetry…')}</p>}
            {tab === 'spectrum' && spectrumError && (
                <ErrorState title={text('会话分支读取失败', 'Could not load sessions')} message={spectrumError} onRetry={() => setReload(value => value + 1)} />
            )}
            {tab === 'spectrum' && !spectrumError && spectrum && (
                <SessionSpectrumPanel
                    spectrum={spectrum}
                    logicalSessions={logicalList?.sessions ?? []}
                    focusSessionId={spectrumFocusOverride ?? focusSessionId}
                    focusTraceId={focusTraceId}
                    onOpenTrace={traceId => { setSelected(traceId); switchTab('topology'); }}
                    onOpenLogicalSession={logicalId => { setSelectedLogicalId(logicalId); switchTab('logical'); }}
                    onBackToTodos={onBackToTodos}
                    isEmbedTrajectory={isEmbedTrajectory}
                    onDetailChange={setSessionDetailBar}
                />
            )}
            {tab === 'logical' && logicalError && (
                <ErrorState title={text('逻辑会话读取失败', 'Could not load logical sessions')} message={logicalError} onRetry={() => setReload(value => value + 1)} />
            )}
            {tab === 'logical' && !logicalError && logicalList && (
                <LogicalSessionsPanel
                    logicalList={logicalList}
                    spectrum={spectrum}
                    focusLogicalId={selectedLogicalId}
                    onOpenSessionBranch={sessionId => { setSpectrumFocusOverride(sessionId); switchTab('spectrum'); }}
                />
            )}
            {tab === 'topology' && listError && (
                <ErrorState title={text('任务链列表读取失败', 'Could not load task chains')} message={listError} onRetry={() => setReload(value => value + 1)} />
            )}
            {tab === 'topology' && !listError && (
                <div class={`acp-telemetry-layout${selected ? ' is-showing-detail' : ''}`}>
                    <div class="acp-telemetry-list">
                        <label class="acp-workflow-search">
                            <span>{text('搜索', 'Search')}</span>
                            <input value={query} placeholder={text('按标题、工作空间或 traceId 筛选', 'Filter by title, workspace or traceId')} onInput={event => setQuery(event.currentTarget.value)} />
                        </label>
                        <nav class="acp-telemetry-workspace-filter" aria-label={text('工作空间', 'Workspace')}>
                            <button type="button" class="acp-telemetry-workspace-capsule" aria-pressed={workspace === undefined}
                                onClick={() => setWorkspace(undefined)}>
                                {text('全部工作空间', 'All workspaces')}
                                <span class="acp-nums">{list?.traces.length ?? 0}</span>
                            </button>
                            {workspaceOptions.map(option => (
                                <button key={option.key} type="button" class="acp-telemetry-workspace-capsule"
                                    aria-pressed={workspace === option.key} onClick={() => setWorkspace(option.key)}>
                                    <span class="acp-telemetry-workspace-capsule-label">{option.label}</span>
                                    <span class="acp-nums">{option.count}</span>
                                </button>
                            ))}
                        </nav>
                        <nav class="acp-telemetry-shape-filter" aria-label={text('执行形态', 'Execution shape')}>
                            {SHAPE_FILTERS.filter(value => value === 'all' || shape === value || counts[value] > 0).map(value => (
                                <button key={value} type="button" aria-pressed={shape === value} onClick={() => setShape(value)}>
                                    {value === 'all' ? text('全部', 'All') : shapeLabel(value, language)}
                                    <span class="acp-nums">{value === 'all' ? (list?.traces.length ?? 0) : counts[value]}</span>
                                </button>
                            ))}
                            <button type="button" aria-pressed={openOnly} onClick={() => setOpenOnly(value => !value)}>
                                {text('仅进行中', 'Open only')}
                            </button>
                        </nav>
                        {list && rows.length === 0 && (
                            <EmptyState
                                title={(list.traces.length ?? 0) === 0 ? text('还没有任务链记录', 'No task chain yet') : text('当前筛选没有匹配的任务链', 'No task chain matches this filter')}
                                description={text('派发任务后，这里会列出它的任务链、并发与成本。', 'Once a task is dispatched, its chain, concurrency and cost appear here.')}
                            />
                        )}
                        {truncated && (
                            <p class="acp-muted">
                                {text(`共 ${list!.total} 条任务链，当前展示最近 ${list!.traces.length} 条。`, `${list!.total} task chains exist; showing the ${list!.traces.length} most recent.`)}
                            </p>
                        )}
                        {workspace === undefined ? (
                                    groupedRows.map(group => (
                                        <div key={group.key} class="acp-telemetry-workspace-group">
                                            <header class="acp-telemetry-workspace-group-head" title={group.workspacePath ?? group.label}>
                                                {text('工作空间', 'Workspace')} <strong>{group.label}</strong>
                                                <span class="acp-nums">{group.traces.length}</span>
                                                {group.workspacePath && <small class="acp-muted acp-nums">{group.workspacePath}</small>}
                                            </header>
                                            {group.traces.map(trace => (
                                                <TraceRow key={trace.traceId} trace={trace} selected={selected === trace.traceId} onOpen={() => setSelected(trace.traceId)} />
                                            ))}
                                        </div>
                                    ))
                                ) : (
                                    rows.map(trace => (
                                        <TraceRow key={trace.traceId} trace={trace} selected={selected === trace.traceId} onOpen={() => setSelected(trace.traceId)} />
                                    ))
                                )}
                    </div>
                    <div class="acp-telemetry-detail-pane">
                        {selected ? (
                            <TraceDetail traceId={selected} onBack={() => setSelected(undefined)} onOpenTrace={traceId => { setSelected(traceId); scrollPageToTop(); }} isEmbedTrajectory={isEmbedTrajectory} />
                        ) : (
                            <EmptyState
                                title={text('选择一条任务链', 'Pick a task chain')}
                                description={text('左侧列出最近的任务链。选中后会显示会话分支树、任务明细、关联关系与耗时成本。', 'The left pane lists recent task chains. Selecting one shows its session branch tree, jobs, relations and cost.')}
                            />
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
