/**
 * PR-D + Tree/Summary upgrade: the read-only Async Todo view (`#acp/todos`).
 *
 * Three hard rules shape this module:
 *
 * 1. READ-ONLY. There is no edit, dispatch, review or delete control anywhere — not even a disabled
 *    one. A plan is edited through the private Layer B RPC, and a person's release goes through the
 *    task step routes, so a plan edit can never be smuggled in from a browser button.
 * 2. Every lifecycle badge, progress bucket, tree group and stage headline is a PROJECTION of facts.
 *    Native Job and Step states stay visible right alongside them, and every Job links straight to
 *    `#acp/tasks/<jobId>` — the task tab stays the only place work is inspected or released.
 * 3. Live, not polled: the panel listens to the gateway's read-only SSE stream and reloads on
 *    `todo_updated` (and on `resync_required`, which means the cursor was evicted), preserving the
 *    user's manual expand/collapse choices across refreshes.
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { acpTodoService } from './api';
import { useCanvasPan } from './canvas-pan';
import { blockedReasonLabel, gateStageLabel, stepStatusLabel } from './glossary';
import {
    buildTodoDependencyGraphs,
    buildTodoTree,
    classifyTodoProgressBucket,
    computeProgressSegments,
    defaultExpandedKeys,
    emptyBuckets,
    filterMilestonesByWindow,
    formatMilestoneText,
    formatOriginHeading,
    formatStageHeadline,
    hasTodoTraceStats,
    lifecycleForProgressBucket,
    todoTraceBadges,
    todoTraceHref,
    todoTraceProjectionMetrics,
    type ProgressBarModel,
    type ProgressSegmentBucket,
    type TodoBoardTree,
    type TodoDependencyGraph,
    type TodoDependencyChip,
    type TodoQueueGroupNode,
    type TodoTreeNode,
    type TodoWaveGroup,
} from './todos-model';
import type {
    AcpOriginMeta,
    AcpTodoJob,
    AcpTodoLifecycle,
    AcpTodoList,
    AcpTodoMilestoneWindow,
    AcpTodoProgressBucket,
    AcpTodoReadiness,
    AcpTodoRow,
    AcpTodoStep,
    AcpTodoSummary,
    AcpTodoTraceProjection,
    AcpTodoTraceStats,
} from './types';
import { EmptyState, ErrorState, InfoHint, Status, date, errorText, language, text } from './ui';

/** The lifecycle filter values. `all` is the absence of a filter, not a lifecycle. */
export type TodoLifecycleFilter = 'all' | AcpTodoLifecycle;
export const TODO_LIFECYCLE_FILTERS: readonly TodoLifecycleFilter[] = ['all', 'active', 'parked_waiting', 'blocked_human', 'terminal'];

export type TodoViewMode = 'graph' | 'tree' | 'table';
export const TODO_MILESTONE_WINDOWS: readonly AcpTodoMilestoneWindow[] = ['1h', '24h', 'all'];
const TREE_FETCH_LIMIT = 200;
const MILESTONES_COLLAPSED_LIMIT = 8;
const MILESTONES_EXPANDED_LIMIT = 20;
export function todoLifecycleLabel(lifecycle: AcpTodoLifecycle): string {
    return {
        active: text('进行中', 'Active'),
        parked_waiting: text('等待依赖', 'Waiting on a dependency'),
        blocked_human: text('待人工', 'Needs a person'),
        terminal: text('已结束', 'Finished'),
    }[lifecycle];
}

export function todoReadinessLabel(readiness: AcpTodoReadiness): string {
    return {
        waiting_dependency: text('依赖未满足', 'Dependency open'),
        dispatchable: text('可派单', 'Ready to dispatch'),
        awaiting_acceptance: text('待验收', 'Awaiting acceptance'),
        human: text('需人工放行', 'Person gate'),
        done: text('已完成', 'Done'),
        in_progress: text('执行中', 'Running'),
        waiting_input: text('等待宿主输入', 'Waiting on host input'),
    }[readiness];
}

function progressBucketLabel(bucket: ProgressSegmentBucket): string {
    return {
        completed: text('已验收', 'Accepted'),
        in_progress: text('执行中', 'Running'),
        attention: text('需关注', 'Needs attention'),
        failed: text('异常', 'Failed'),
        pending: text('待推进', 'Pending'),
    }[bucket];
}

function milestoneWindowLabel(window: AcpTodoMilestoneWindow): string {
    return {
        '1h': text('近 1 小时', 'Last 1h'),
        '24h': text('近 24 小时', 'Last 24h'),
        all: text('全部', 'All'),
    }[window];
}

function advancePolicyLabel(policy: string): string {
    if (policy === 'person') return text('人工终验', 'Person gate');
    if (policy === 'auto_advance') return text('自动推进', 'Auto advance');
    return text('主会话验收', 'Coordinator');
}

function ChevronIcon({ open }: { open: boolean }) {
    return (
        <svg class={`acp-todo-chevron${open ? ' is-open' : ''}`} viewBox="0 0 16 16" aria-hidden="true">
            <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
    );
}

/** The read-only trace projection (`summary.traceProjection`) shown at the top of the todo view. */
function TodoTraceProjectionStrip({ projection }: { projection: AcpTodoTraceProjection }) {
    const metrics = todoTraceProjectionMetrics(projection, language);
    if (!metrics.length) return null;
    return (
        <div class="acp-todo-trace-projection" aria-label={text('协作轨迹投影', 'Collaboration trace projection')}>
            {metrics.map(metric => (
                <span key={metric.key} class={`acp-todo-trace-proj is-${metric.key}`} title={`${metric.label} ${metric.value}`}>
                    <span class="acp-todo-trace-proj-label">{metric.label}</span>{' '}
                    <strong class="acp-todo-trace-proj-value acp-todo-num">{metric.value}</strong>
                </span>
            ))}
        </div>
    );
}

/** Compact per-Todo traceStats badges (duration / gates / rounds) plus the read-only "轨迹 →" link. */
function TodoTraceStatsBadges({ stats, originSessionId }: { stats?: AcpTodoTraceStats; originSessionId: string }) {
    const badges = todoTraceBadges(stats, language);
    const href = todoTraceHref(originSessionId, stats);
    if (!badges.length && !href) return null;
    return (
        <span class="acp-todo-trace-stats">
            {badges.map(badge => (
                <span key={badge.key} class={`acp-todo-trace-stat is-${badge.key}`}>
                    <span class="acp-todo-trace-stat-label">{badge.label}</span>{' '}
                    <strong class="acp-todo-trace-stat-value acp-todo-num">{badge.value}</strong>
                </span>
            ))}
            {href && (
                <a class="acp-link acp-todo-trace-jump" href={href} aria-label={text('打开该待办的协作轨迹', 'Open this todo in the trace view')}>
                    {text('轨迹 →', 'Trace →')}
                </a>
            )}
        </span>
    );
}

/**
 * The SSE endpoint of the page. It is the SAME read-only `/workbench/events` route every other client
 * uses, reached through the page's authenticated API prefix so the login cookie (never a bearer token
 * kept in the browser) is what authorizes it.
 */
export const TODO_EVENT_STREAM_PATH = '/workbench/ui/api/events?includeSnapshot=0';

/** Segmented micro-gap progress bar inspired by DSH Timeline. */
function SegmentedProgressBar({
    model,
    size = 'md',
    interactive,
    activeLifecycle,
    onPickBucket,
}: {
    model: ProgressBarModel;
    size?: 'md' | 'sm';
    interactive?: boolean;
    activeLifecycle?: TodoLifecycleFilter;
    onPickBucket?: (bucket: ProgressSegmentBucket) => void;
}) {
    const visibleSegments = model.segments.filter(seg => seg.count > 0);
    return (
        <div class={`acp-todo-progress is-${size}`}>
            <div
                class="acp-todo-progress-track"
                role="progressbar"
                aria-valuenow={model.completionPercent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={text(`完成进度 ${model.completionPercent}%`, `Completion ${model.completionPercent}%`)}
            >
                {visibleSegments.map(seg => (
                    <span
                        key={seg.bucket}
                        class={`acp-todo-progress-seg is-${seg.bucket}`}
                        style={{ width: `${Math.max(seg.percent, 1.5)}%` }}
                        title={`${progressBucketLabel(seg.bucket)}: ${seg.count}`}
                    />
                ))}
            </div>
            {interactive && (
                <div class="acp-todo-legend">
                    {model.segments.map(seg => {
                        const targetLifecycle = lifecycleForProgressBucket(seg.bucket);
                        const active = activeLifecycle !== 'all' && activeLifecycle === targetLifecycle;
                        return (
                            <button
                                key={seg.bucket}
                                type="button"
                                class={`acp-todo-legend-item${active ? ' is-active' : ''}${seg.count === 0 ? ' is-zero' : ''}`}
                                onClick={() => onPickBucket?.(seg.bucket)}
                                title={text('点击按此状态筛选', 'Filter by this state')}
                            >
                                <span class={`acp-todo-dot is-${seg.bucket}`} aria-hidden="true" />
                                <span>{progressBucketLabel(seg.bucket)}</span>
                                <strong class="acp-todo-num">{seg.count}</strong>
                            </button>
                        );
                    })}
                    {model.superseded > 0 && (
                        <span class="acp-todo-superseded-note" title={text('已替代项不计入完成率分母', 'Superseded items are excluded from the completion denominator')}>
                            {text(`已替代 ${model.superseded} 项`, `${model.superseded} superseded`)}
                        </span>
                    )}
                </div>
            )}
        </div>
    );
}

/** Collapsible deterministic Stage Progress Summary card. */
function TodoStageSummary({
    summary,
    boardRevision,
    lifecycle,
    onToggleLifecycle,
}: {
    summary: AcpTodoSummary;
    boardRevision: number;
    lifecycle: TodoLifecycleFilter;
    onToggleLifecycle: (next: TodoLifecycleFilter) => void;
}) {
    const [collapsed, setCollapsed] = useState(false);
    const [milestoneWindow, setMilestoneWindow] = useState<AcpTodoMilestoneWindow>('all');
    const [showAllMilestones, setShowAllMilestones] = useState(false);

    const progress = useMemo(() => computeProgressSegments(summary.buckets), [summary.buckets]);
    const headline = useMemo(() => formatStageHeadline(summary, language), [summary]);
    const filteredMilestones = useMemo(
        () => filterMilestonesByWindow(summary.milestones, milestoneWindow),
        [summary.milestones, milestoneWindow],
    );
    const visibleMilestones = showAllMilestones
        ? filteredMilestones.slice(0, MILESTONES_EXPANDED_LIMIT)
        : filteredMilestones.slice(0, MILESTONES_COLLAPSED_LIMIT);

    const hasFocus = summary.attentionItems.length > 0 || summary.inFlightItems.length > 0 || summary.milestones.length > 0;
    const hasWatchdog = summary.watchdog.nudgedOrigins > 0 || summary.watchdog.circuitOpenOrigins.length > 0;

    return (
        <section class="acp-todo-summary-card" aria-label={text('阶段进展摘要', 'Stage progress summary')}>
            <div class="acp-todo-summary-head">
                <button
                    type="button"
                    class="acp-todo-summary-toggle"
                    aria-expanded={!collapsed}
                    onClick={() => setCollapsed(value => !value)}
                >
                    <ChevronIcon open={!collapsed} />
                    <div class="acp-todo-summary-title-wrap">
                        <div class="acp-todo-summary-eyebrow">
                            <span>{text('阶段进展摘要', 'Stage summary')}</span>
                            <span class="acp-todo-meta-sep">·</span>
                            <span class="acp-todo-num">r{boardRevision}</span>
                            {hasWatchdog && (
                                <span
                                    class={`acp-todo-watchdog-pill${summary.watchdog.circuitOpenOrigins.length > 0 ? ' is-open' : ''}`}
                                    title={summary.watchdog.lastNudgeAt ? `${text('最近静默提醒', 'Last nudge')}: ${date(summary.watchdog.lastNudgeAt)}` : undefined}
                                >
                                    {summary.watchdog.circuitOpenOrigins.length > 0
                                        ? text(`看门狗已熔断 (${summary.watchdog.circuitOpenOrigins.length})`, `Watchdog circuit open (${summary.watchdog.circuitOpenOrigins.length})`)
                                        : text(`看门狗已轻推 ${summary.watchdog.totalNudgesInEpoch} 次`, `Watchdog nudged ${summary.watchdog.totalNudgesInEpoch}x`)}
                                </span>
                            )}
                        </div>
                        <div class="acp-todo-summary-headline">{headline}</div>
                    </div>
                </button>
                <div class="acp-todo-summary-pct">
                    <strong class="acp-todo-num">{progress.completionPercent}%</strong>
                    <span class="acp-todo-num">{summary.buckets.completed}/{summary.effectiveTotal}</span>
                </div>
            </div>

            <SegmentedProgressBar
                model={progress}
                size="md"
                interactive
                activeLifecycle={lifecycle}
                onPickBucket={bucket => {
                    const target = lifecycleForProgressBucket(bucket);
                    onToggleLifecycle(lifecycle === target ? 'all' : target);
                }}
            />

            {summary.traceProjection && <TodoTraceProjectionStrip projection={summary.traceProjection} />}

            {!collapsed && hasFocus && (
                <div class="acp-todo-focus-grid">
                    {summary.attentionItems.length > 0 && (
                        <div class="acp-todo-focus-col is-attention">
                            <header>
                                <span class="acp-todo-dot is-attention" aria-hidden="true" />
                                <strong>{text('需要关注', 'Needs attention')}</strong>
                                <span class="acp-todo-col-count acp-todo-num">{summary.attentionItems.length}</span>
                            </header>
                            <ul class="acp-todo-focus-list">
                                {summary.attentionItems.map(item => {
                                    const bucket = classifyTodoProgressBucket(item);
                                    const reason = item.blockedReason
                                        ? blockedReasonLabel(item.blockedReason, language)
                                        : item.terminalReason === 'failed'
                                            ? text('已失败', 'Failed')
                                            : item.terminalReason === 'canceled'
                                                ? text('已取消', 'Canceled')
                                                : todoReadinessLabel(item.readiness);
                                    return (
                                        <li key={`${item.originSessionId}:${item.todoId}`} class="acp-todo-focus-item">
                                            <span class={`acp-todo-dot is-${bucket}`} aria-hidden="true" />
                                            <span class="acp-todo-focus-text" title={item.title}>{item.title}</span>
                                            <span class={`acp-todo-soft-tag is-${bucket}`}>{reason}</span>
                                            {item.taskHref && (
                                                <a class="acp-link acp-todo-focus-link" href={item.taskHref}>
                                                    {text('处理', 'Open')}
                                                </a>
                                            )}
                                        </li>
                                    );
                                })}
                            </ul>
                        </div>
                    )}

                    {summary.inFlightItems.length > 0 && (
                        <div class="acp-todo-focus-col is-running">
                            <header>
                                <span class="acp-todo-dot is-in_progress" aria-hidden="true" />
                                <strong>{text('正在推进', 'In flight')}</strong>
                                <span class="acp-todo-col-count acp-todo-num">{summary.inFlightItems.length}</span>
                                {summary.readinessCounts.dispatchable > 0 && (
                                    <span class="acp-todo-dispatchable-hint">
                                        {text(`+${summary.readinessCounts.dispatchable} 可派单`, `+${summary.readinessCounts.dispatchable} ready`)}
                                    </span>
                                )}
                            </header>
                            <ul class="acp-todo-focus-list">
                                {summary.inFlightItems.map(item => (
                                    <li key={`${item.originSessionId}:${item.todoId}`} class="acp-todo-focus-item">
                                        <span class="acp-todo-dot is-in_progress" aria-hidden="true" />
                                        <span class="acp-todo-focus-text" title={item.title}>{item.title}</span>
                                        {item.stepIndex !== undefined && item.stepTotal !== undefined && (
                                            <span class="acp-todo-soft-tag is-in_progress acp-todo-num">
                                                {item.stepIndex}/{item.stepTotal}
                                            </span>
                                        )}
                                        {item.taskHref && (
                                            <a class="acp-link acp-todo-focus-link" href={item.taskHref}>
                                                {text('查看', 'View')}
                                            </a>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}

                    {summary.milestones.length > 0 && (
                        <div class="acp-todo-focus-col is-milestones">
                            <header>
                                <strong>{text('最近里程碑', 'Recent milestones')}</strong>
                                <span class="acp-todo-col-count acp-todo-num">{filteredMilestones.length}</span>
                                <div class="acp-todo-win-switch" role="group" aria-label={text('里程碑时间范围', 'Milestone time window')}>
                                    {TODO_MILESTONE_WINDOWS.map(win => (
                                        <button
                                            key={win}
                                            type="button"
                                            class={`acp-todo-win-btn${milestoneWindow === win ? ' is-active' : ''}`}
                                            aria-pressed={milestoneWindow === win}
                                            onClick={() => {
                                                setMilestoneWindow(win);
                                                setShowAllMilestones(false);
                                            }}
                                        >
                                            {milestoneWindowLabel(win)}
                                        </button>
                                    ))}
                                </div>
                            </header>
                            {visibleMilestones.length === 0 ? (
                                <p class="acp-todo-milestone-empty">
                                    {text('该时间窗口内暂无进展动态。', 'No milestones in this time window.')}
                                </p>
                            ) : (
                                <>
                                    <ul class="acp-todo-milestone-list">
                                        {visibleMilestones.map(milestone => {
                                            const tone = milestone.kind === 'todo_failed' || milestone.kind === 'step_blocked' || milestone.kind === 'todo_canceled'
                                                ? 'failed'
                                                : milestone.kind === 'step_awaiting_approval' || milestone.kind === 'review_changes_requested'
                                                    ? 'attention'
                                                    : milestone.kind === 'todo_superseded'
                                                        ? 'pending'
                                                        : 'completed';
                                            return (
                                                <li key={milestone.id} class="acp-todo-milestone-item">
                                                    <span class={`acp-todo-dot is-${tone}`} aria-hidden="true" />
                                                    <span class="acp-todo-milestone-text" title={formatMilestoneText(milestone, language)}>
                                                        {formatMilestoneText(milestone, language)}
                                                    </span>
                                                    <span class="acp-todo-milestone-time acp-todo-num">{date(milestone.at)}</span>
                                                    {milestone.taskHref && (
                                                        <a class="acp-link acp-todo-focus-link" href={milestone.taskHref}>
                                                            {text('详情', 'Task')}
                                                        </a>
                                                    )}
                                                </li>
                                            );
                                        })}
                                    </ul>
                                    {filteredMilestones.length > MILESTONES_COLLAPSED_LIMIT && (
                                        <button
                                            type="button"
                                            class="acp-todo-more-link"
                                            onClick={() => setShowAllMilestones(value => !value)}
                                        >
                                            {showAllMilestones
                                                ? text('收起动态', 'Show fewer')
                                                : text(`展开更多（共 ${Math.min(filteredMilestones.length, MILESTONES_EXPANDED_LIMIT)} 条）`, `Show more (${Math.min(filteredMilestones.length, MILESTONES_EXPANDED_LIMIT)})`)}
                                        </button>
                                    )}
                                </>
                            )}
                        </div>
                    )}
                </div>
            )}
        </section>
    );
}

function StepRow({ step, index, currentStepId }: { step: AcpTodoStep; index: number; currentStepId?: string }) {
    const isCurrent = Boolean(currentStepId && step.stepId === currentStepId);
    return (
        <li class={`acp-todo-step-row is-${step.status}${isCurrent ? ' is-current' : ''}`}>
            <span class="acp-todo-step-idx acp-todo-num">{index + 1}</span>
            <span class={`acp-todo-step-dot is-${step.status}`} aria-hidden="true" />
            <span class="acp-todo-step-title" title={step.title || step.stepId}>
                {step.title || step.stepId}
            </span>
            <span class={`acp-todo-soft-tag is-step-${step.status}`}>{stepStatusLabel(step.status, language)}</span>
            {step.gateStage && (
                <span class="acp-todo-mini-tag">{gateStageLabel(step.gateStage, language)}</span>
            )}
            {step.blockedReason && (
                <span class="acp-todo-soft-tag is-failed">{blockedReasonLabel(step.blockedReason, language)}</span>
            )}
            {step.humanGate === true && (
                <span class="acp-todo-mini-tag">{text('人审关口', 'Human gate')}</span>
            )}
        </li>
    );
}

function DependencyChips({
    deps,
    onJump,
}: {
    deps: readonly TodoDependencyChip[];
    onJump: (targetNodeKey: string) => void;
}) {
    if (!deps.length) return null;
    return (
        <div class="acp-todo-deps" aria-label={text('前置依赖', 'Dependencies')}>
            <span class="acp-todo-deps-label">{text('依赖', 'Depends')}</span>
            {deps.map(dep => {
                const icon = dep.status === 'satisfied' ? '✓'
                    : dep.status === 'in_progress' ? '●'
                        : dep.status === 'attention' || dep.status === 'failed' ? '!'
                            : '○';
                const label = dep.title ? `${dep.todoId} · ${dep.title}` : dep.todoId;
                if (dep.targetNodeKey) {
                    return (
                        <button
                            key={dep.todoId}
                            type="button"
                            class={`acp-todo-dep-chip is-${dep.status}`}
                            title={text(`定位上游：${label}`, `Jump to dependency: ${label}`)}
                            onClick={event => {
                                event.stopPropagation();
                                onJump(dep.targetNodeKey!);
                            }}
                        >
                            <span aria-hidden="true">{icon}</span>
                            <span>{dep.todoId}</span>
                        </button>
                    );
                }
                return (
                    <span key={dep.todoId} class={`acp-todo-dep-chip is-${dep.status}`} title={label}>
                        <span aria-hidden="true">{icon}</span>
                        <span>{dep.todoId}</span>
                    </span>
                );
            })}
        </div>
    );
}

function TodoTreeNodeView({
    node,
    expanded,
    highlighted,
    onToggle,
    onJumpDep,
}: {
    node: TodoTreeNode;
    expanded: boolean;
    highlighted: boolean;
    onToggle: (key: string) => void;
    onJumpDep: (targetNodeKey: string) => void;
}) {
    const { row, bucket, activeJob, pastJobs, steps, dependencies } = node;
    const hasDetails = Boolean(
        row.goalPreview || steps.length > 0 || pastJobs.length > 0 || dependencies.length > 0
        || hasTodoTraceStats(row.traceStats) || todoTraceHref(row.originSessionId, row.traceStats),
    );
    const shortJob = activeJob
        ? (activeJob.jobId.length > 12 ? `${activeJob.jobId.slice(0, 8)}…` : activeJob.jobId)
        : '';

    return (
        <div
            class={`acp-todo-node is-${bucket}${highlighted ? ' is-highlighted' : ''}`}
            data-todo-node-key={node.key}
        >
            <div class="acp-todo-node-main">
                <button
                    type="button"
                    class={`acp-todo-node-toggle${hasDetails ? '' : ' is-leaf'}`}
                    aria-expanded={hasDetails ? expanded : undefined}
                    disabled={!hasDetails}
                    onClick={() => hasDetails && onToggle(node.key)}
                    title={hasDetails ? text('展开/折叠详情', 'Expand or collapse details') : undefined}
                >
                    {hasDetails ? <ChevronIcon open={expanded} /> : <span class="acp-todo-leaf-spacer" aria-hidden="true" />}
                </button>
                <span class={`acp-todo-dot is-${bucket}`} aria-hidden="true" />
                <div
                    class="acp-todo-node-body"
                    onClick={() => hasDetails && onToggle(node.key)}
                >
                    <div class="acp-todo-node-top">
                        <span class={`acp-todo-node-title${bucket === 'completed' || bucket === 'superseded' ? ' is-done' : ''}`}>
                            {row.title}
                        </span>
                        <span class={`acp-todo-soft-tag is-${bucket}`}>{todoReadinessLabel(row.readiness)}</span>
                        {row.advancePolicy === 'person' && (
                            <span class="acp-todo-mini-tag">{advancePolicyLabel(row.advancePolicy)}</span>
                        )}
                        {row.submitMode === 'ticket_submit' && (
                            <span class="acp-todo-mini-tag">{text('工单自查', 'Ticket')}</span>
                        )}
                    </div>
                    <div class="acp-todo-node-meta">
                        <code class="acp-todo-code">{row.todoId}</code>
                        {row.caseId && <span class="acp-todo-meta-chip">{row.caseId}</span>}
                        {activeJob?.stepIndex !== undefined && activeJob.stepTotal !== undefined && (
                            <span class="acp-todo-num">
                                {text('步骤', 'Step')} {activeJob.stepIndex}/{activeJob.stepTotal}
                                {activeJob.currentStepTitle ? ` · ${activeJob.currentStepTitle}` : ''}
                            </span>
                        )}
                        {!activeJob && <span>{text('未派单', 'Not dispatched')}</span>}
                        {row.replacesTodoId && (
                            <span>{text(`替代 ${row.replacesTodoId}`, `Replaces ${row.replacesTodoId}`)}</span>
                        )}
                        <span class="acp-todo-num">{date(row.updatedAt)}</span>
                    </div>
                    <TodoTraceStatsBadges stats={row.traceStats} originSessionId={row.originSessionId} />
                </div>
                <div class="acp-todo-node-aside">
                    {activeJob && (
                        <>
                            {activeJob.executionStatus && <Status value={activeJob.executionStatus} />}
                            <a class="acp-link acp-todo-job-link" href={activeJob.taskHref} title={activeJob.jobId}>
                                {shortJob}
                            </a>
                        </>
                    )}
                </div>
            </div>

            {expanded && hasDetails && (
                <div class="acp-todo-node-detail">
                    {row.goalPreview && <p class="acp-todo-goal-preview">{row.goalPreview}</p>}
                    <TodoTraceStatsBadges stats={row.traceStats} originSessionId={row.originSessionId} />
                    <DependencyChips deps={dependencies} onJump={onJumpDep} />
                    {steps.length > 0 && (
                        <ol class="acp-todo-steps">
                            {steps.map((step, index) => (
                                <StepRow key={step.stepId} step={step} index={index} currentStepId={activeJob?.currentStepId} />
                            ))}
                        </ol>
                    )}
                    {pastJobs.length > 0 && (
                        <div class="acp-todo-past-jobs">
                            <span class="acp-todo-deps-label">{text('历史任务', 'Past jobs')}</span>
                            {pastJobs.map(job => (
                                <a key={job.jobId} class="acp-link acp-todo-job-link" href={job.taskHref} title={job.jobId}>
                                    {job.jobId.length > 12 ? `${job.jobId.slice(0, 8)}…` : job.jobId}
                                    {job.executionStatus ? ` (${job.executionStatus})` : ''}
                                </a>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}

function QueueGroupView({
    queue,
    isExpanded,
    highlightedKey,
    onToggle,
    onJumpDep,
}: {
    queue: TodoQueueGroupNode;
    isExpanded: (key: string) => boolean;
    highlightedKey: string;
    onToggle: (key: string) => void;
    onJumpDep: (targetNodeKey: string) => void;
}) {
    const open = isExpanded(queue.key);
    const shortJob = queue.jobId.length > 12 ? `${queue.jobId.slice(0, 8)}…` : queue.jobId;
    const queueBucket: AcpTodoProgressBucket = queue.buckets.attention > 0
        ? 'attention'
        : queue.buckets.in_progress > 0
            ? 'in_progress'
            : queue.buckets.failed > 0
                ? 'failed'
                : queue.buckets.completed === queue.progress.effectiveTotal && queue.progress.effectiveTotal > 0
                    ? 'completed'
                    : 'pending';

    return (
        <div class={`acp-todo-queue is-${queueBucket}`}>
            <div class="acp-todo-queue-head">
                <button
                    type="button"
                    class="acp-todo-queue-toggle"
                    aria-expanded={open}
                    onClick={() => onToggle(queue.key)}
                >
                    <ChevronIcon open={open} />
                    <span class={`acp-todo-dot is-${queueBucket}`} aria-hidden="true" />
                    <span class="acp-todo-queue-label">
                        {text('纵向队列', 'Sequential queue')} · {queue.members.length} {text('项', 'items')}
                    </span>
                    {queue.stepIndex !== undefined && queue.stepTotal !== undefined && (
                        <span class="acp-todo-mini-tag acp-todo-num">
                            {text('步', 'Step')} {queue.stepIndex}/{queue.stepTotal}
                        </span>
                    )}
                </button>
                <div class="acp-todo-queue-right">
                    <SegmentedProgressBar model={queue.progress} size="sm" />
                    {queue.executionStatus && <Status value={queue.executionStatus} />}
                    <a class="acp-link acp-todo-job-link" href={queue.taskHref} title={queue.jobId}>
                        {shortJob}
                    </a>
                </div>
            </div>

            {open && (
                <div class="acp-todo-queue-body">
                    {queue.members.map((member, index) => {
                        const isCurrent = Boolean(queue.currentStepId && member.step?.stepId === queue.currentStepId);
                        const highlighted = highlightedKey === member.key;
                        return (
                            <div
                                key={member.key}
                                class={`acp-todo-queue-member is-${member.bucket}${isCurrent ? ' is-current' : ''}${highlighted ? ' is-highlighted' : ''}`}
                                data-todo-node-key={member.key}
                            >
                                <span class="acp-todo-step-idx acp-todo-num">{index + 1}</span>
                                <span class={`acp-todo-dot is-${member.bucket}`} aria-hidden="true" />
                                <div class="acp-todo-node-body">
                                    <div class="acp-todo-node-top">
                                        <span class={`acp-todo-node-title${member.bucket === 'completed' || member.bucket === 'superseded' ? ' is-done' : ''}`}>
                                            {member.row.title}
                                        </span>
                                        {member.step && (
                                            <span class={`acp-todo-soft-tag is-step-${member.step.status}`}>
                                                {stepStatusLabel(member.step.status, language)}
                                            </span>
                                        )}
                                        <span class={`acp-todo-soft-tag is-${member.bucket}`}>
                                            {todoReadinessLabel(member.row.readiness)}
                                        </span>
                                        {member.step?.gateStage && (
                                            <span class="acp-todo-mini-tag">{gateStageLabel(member.step.gateStage, language)}</span>
                                        )}
                                        {member.step?.blockedReason && (
                                            <span class="acp-todo-soft-tag is-failed">
                                                {blockedReasonLabel(member.step.blockedReason, language)}
                                            </span>
                                        )}
                                    </div>
                                    <div class="acp-todo-node-meta">
                                        <code class="acp-todo-code">{member.row.todoId}</code>
                                        {member.row.goalPreview && (
                                            <span class="acp-todo-inline-preview">{member.row.goalPreview}</span>
                                        )}
                                    </div>
                                    <TodoTraceStatsBadges stats={member.row.traceStats} originSessionId={member.row.originSessionId} />
                                    <DependencyChips deps={member.dependencies} onJump={onJumpDep} />
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

function WaveGroupView({
    wave,
    isExpanded,
    highlightedKey,
    onToggle,
    onJumpDep,
}: {
    wave: TodoWaveGroup;
    isExpanded: (key: string) => boolean;
    highlightedKey: string;
    onToggle: (key: string) => void;
    onJumpDep: (targetNodeKey: string) => void;
}) {
    const open = isExpanded(wave.key);
    const waveBucket: AcpTodoProgressBucket = wave.status === 'attention'
        ? 'attention'
        : wave.status === 'active'
            ? 'in_progress'
            : wave.status === 'failed'
                ? 'failed'
                : wave.status === 'completed'
                    ? 'completed'
                    : 'pending';
    const title = wave.kind === 'wave'
        ? text(`波次 ${wave.label}`, `Wave ${wave.label}`)
        : text(`第 ${wave.label} 层`, `Layer ${wave.label}`);

    return (
        <section class={`acp-todo-wave is-${wave.status}`}>
            <button
                type="button"
                class="acp-todo-wave-head"
                aria-expanded={open}
                onClick={() => onToggle(wave.key)}
            >
                <ChevronIcon open={open} />
                <span class={`acp-todo-dot is-${waveBucket}`} aria-hidden="true" />
                <strong class="acp-todo-wave-title">{title}</strong>
                <span class="acp-todo-wave-count acp-todo-num">
                    {wave.buckets.completed}/{wave.progress.effectiveTotal}
                </span>
                <div class="acp-todo-wave-bar">
                    <SegmentedProgressBar model={wave.progress} size="sm" />
                </div>
                <span class="acp-todo-wave-pct acp-todo-num">{wave.progress.completionPercent}%</span>
            </button>

            {open && (
                <div class="acp-todo-wave-body">
                    {wave.entries.map(entry => (
                        entry.kind === 'queue'
                            ? (
                                <QueueGroupView
                                    key={entry.key}
                                    queue={entry}
                                    isExpanded={isExpanded}
                                    highlightedKey={highlightedKey}
                                    onToggle={onToggle}
                                    onJumpDep={onJumpDep}
                                />
                            )
                            : (
                                <TodoTreeNodeView
                                    key={entry.key}
                                    node={entry}
                                    expanded={isExpanded(entry.key)}
                                    highlighted={highlightedKey === entry.key}
                                    onToggle={onToggle}
                                    onJumpDep={onJumpDep}
                                />
                            )
                    ))}
                </div>
            )}
        </section>
    );
}

function BoardTreeView({
    board,
    originMeta,
    showBoardHeader,
    isExpanded,
    highlightedKey,
    onToggle,
    onJumpDep,
}: {
    board: TodoBoardTree;
    originMeta?: Record<string, AcpOriginMeta>;
    showBoardHeader: boolean;
    isExpanded: (key: string) => boolean;
    highlightedKey: string;
    onToggle: (key: string) => void;
    onJumpDep: (targetNodeKey: string) => void;
}) {
    const open = !showBoardHeader || isExpanded(board.key);
    const heading = formatOriginHeading(board.originSessionId, originMeta, language);
    return (
        <div class={`acp-todo-board${showBoardHeader ? ' has-header' : ''}`}>
            {showBoardHeader && (
                <button
                    type="button"
                    class="acp-todo-board-head"
                    aria-expanded={open}
                    onClick={() => onToggle(board.key)}
                >
                    <ChevronIcon open={open} />
                    <span class="acp-todo-board-title" title={board.originSessionId}>
                        <strong>{heading.title}</strong>
                        {heading.workspace && <span class="acp-todo-board-workspace">{heading.workspace}</span>}
                        <code class="acp-todo-board-origin" title={board.originSessionId}>{heading.shortCode}</code>
                    </span>
                    <span class="acp-todo-wave-count acp-todo-num">
                        {board.buckets.completed}/{board.progress.effectiveTotal}
                    </span>
                    <div class="acp-todo-wave-bar">
                        <SegmentedProgressBar model={board.progress} size="sm" />
                    </div>
                    <span class="acp-todo-wave-pct acp-todo-num">{board.progress.completionPercent}%</span>
                </button>
            )}
            {open && (
                <div class="acp-todo-board-body">
                    {board.waves.map(wave => (
                        <WaveGroupView
                            key={wave.key}
                            wave={wave}
                            isExpanded={isExpanded}
                            highlightedKey={highlightedKey}
                            onToggle={onToggle}
                            onJumpDep={onJumpDep}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}

function TodoDependencyGraphView({
    graph,
    originMeta,
    arrowId,
}: {
    graph: TodoDependencyGraph;
    originMeta?: Record<string, AcpOriginMeta>;
    arrowId: string;
}) {
    // A canvas is panned, not folded: the graph keeps its real column geometry on every screen and
    // the frame scrolls in both directions (drag with a mouse, native two-axis scroll on touch).
    const canvasRef = useCanvasPan<HTMLDivElement>();
    const hasEdges = graph.edges.length > 0;
    const nodes = graph.nodes;
    const edges = graph.edges;
    const canvasWidth = graph.width;
    const canvasHeight = graph.height;
    const heading = formatOriginHeading(graph.originSessionId, originMeta, language);
    return (
        <section
            class="acp-todo-graph-board"
            aria-label={text(`待办依赖图 ${heading.title}`, `Todo dependency graph ${heading.title}`)}
        >
            <header class="acp-todo-graph-head">
                <span class="acp-todo-board-title" title={graph.originSessionId}>
                    <strong>{heading.title}</strong>
                    {heading.workspace && <span class="acp-todo-board-workspace">{heading.workspace}</span>}
                    <code class="acp-todo-board-origin" title={graph.originSessionId}>{heading.shortCode}</code>
                </span>
                <span class="acp-todo-graph-count acp-todo-num">
                    {text(
                        `${graph.nodes.length} 个待办 · ${graph.edges.length} 条依赖边`,
                        `${graph.nodes.length} todos · ${graph.edges.length} dependency edges`,
                    )}
                </span>
            </header>
            <div class="acp-todo-graph-scroll" ref={canvasRef} tabindex={0}>
                <div
                    class="acp-todo-graph-canvas"
                    style={{ width: `${canvasWidth}px`, height: `${canvasHeight}px` }}
                >
                    <svg
                        class="acp-todo-graph-edges"
                        width={canvasWidth}
                        height={canvasHeight}
                        viewBox={`0 0 ${canvasWidth} ${canvasHeight}`}
                        aria-hidden="true"
                    >
                        <defs>
                            <marker id={arrowId} markerWidth="9" markerHeight="9" refX="8" refY="3" orient="auto">
                                <path d="M0,0 L8,3 L0,6 Z" class="acp-todo-graph-arrowhead" />
                            </marker>
                        </defs>
                        {edges.map(edge => (
                            <g
                                key={edge.edgeId}
                                class={`acp-todo-graph-edge${'skip' in edge && edge.skip ? ' is-skip' : ''}${'backward' in edge && edge.backward ? ' is-backward' : ''}${'kind' in edge && edge.kind === 'back' ? ' is-backward' : ''}${'kind' in edge && edge.kind === 'span' ? ' is-skip' : ''}`}
                            >
                                <path class="acp-todo-graph-link" d={edge.path} marker-end={`url(#${arrowId})`} />
                                <title>{text(
                                    `${edge.toTodoId} 依赖 ${edge.fromTodoId}`,
                                    `${edge.toTodoId} depends on ${edge.fromTodoId}`,
                                )}</title>
                            </g>
                        ))}
                    </svg>
                    {nodes.map(node => (
                        <div
                            key={node.key}
                            class={`acp-todo-graph-node is-${node.bucket}`}
                            style={{
                                left: `${node.x}px`,
                                top: `${node.y}px`,
                                width: `${node.width}px`,
                                height: `${node.height}px`,
                            }}
                            data-todo-node-key={node.key}
                            title={node.row.title}
                        >
                            <span class={`acp-todo-dot is-${node.bucket}`} aria-hidden="true" />
                            <div class="acp-todo-graph-node-body">
                                <span class={`acp-todo-graph-node-title${node.bucket === 'completed' || node.bucket === 'superseded' ? ' is-done' : ''}`}>
                                    {node.row.title}
                                </span>
                                <span class="acp-todo-graph-node-meta">
                                    <code class="acp-todo-code">{node.todoId}</code>
                                    <span class={`acp-todo-soft-tag is-${node.bucket}`}>{todoReadinessLabel(node.row.readiness)}</span>
                                </span>
                            </div>
                        </div>
                    ))}
                </div>
            </div>
            {graph.externalDependencies.length > 0 && (
                <p class="acp-todo-graph-external">
                    {text('板外依赖（未画边）：', 'External dependencies (not drawn): ')}
                    {graph.externalDependencies.map(item => `${item.todoId} → ${item.depId}`).join(' · ')}
                </p>
            )}
            {graph.cycleTodoIds.length > 0 && (
                <p class="acp-todo-graph-cycle">
                    {text(
                        `存在依赖环（兜底显示）：${graph.cycleTodoIds.join('、')}`,
                        `Dependency cycle (shown at a fallback column): ${graph.cycleTodoIds.join(', ')}`,
                    )}
                </p>
            )}
            {!hasEdges && (
                <p class="acp-todo-graph-empty">
                    {text(
                        '本来源板没有 dependsOn 依赖边，所有待办互不依赖。',
                        'No dependsOn edges in this origin board; all todos are independent.',
                    )}
                </p>
            )}
        </section>
    );
}

/** Clean up raw markdown/path noise and collapse whitespace for compact table goal previews. */
function formatGoalSnippet(raw?: string): string {
    if (!raw) return '—';
    const cleaned = raw
        .replace(/<\/?path>/g, '')
        .replace(/[`*_#>-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned || '—';
}

function compactOriginLabel(originSessionId: string): string {
    return originSessionId.length > 18 ? `${originSessionId.slice(0, 14)}…` : originSessionId;
}

/** The bound Job rows of one todo; no jobs means "planned but never dispatched". */
function TodoJobs({ jobs, todoTitle }: { jobs: AcpTodoJob[]; todoTitle?: string }) {
    if (!jobs.length) return <span class="acp-muted">{text('未派单', 'Not dispatched')}</span>;
    return (
        <div class="acp-todo-table-jobs">
            {jobs.map(job => {
                const stepTitle = job.currentStepTitle && job.currentStepTitle !== todoTitle
                    ? job.currentStepTitle
                    : undefined;
                return (
                    <div key={job.jobId} class="acp-todo-table-job-row">
                        <a class="acp-link" href={job.taskHref} title={job.jobId}>
                            {job.jobId.length > 12 ? `${job.jobId.slice(0, 8)}…` : job.jobId}
                        </a>
                        {job.executionStatus && <Status value={job.executionStatus} />}
                        {job.stepIndex !== undefined && job.stepTotal !== undefined && (
                            <small class="acp-muted acp-todo-num acp-todo-table-step" title={stepTitle}>
                                {text('步骤', 'Step')} {job.stepIndex}/{job.stepTotal}
                                {stepTitle ? ` · ${stepTitle}` : ''}
                            </small>
                        )}
                        {!job.active && <small class="acp-muted"> · {text('历史任务', 'Past job')}</small>}
                    </div>
                );
            })}
        </div>
    );
}

function TodoRow({ row, showOrigin }: { row: AcpTodoRow; showOrigin: boolean }) {
    const bucket = classifyTodoProgressBucket(row);
    const goalText = formatGoalSnippet(row.goalPreview);
    return (
        <tr>
            <td class="acp-todo-table-title-cell">
                <div class="acp-title-text">
                    <span class={`acp-todo-dot is-${bucket}`} aria-hidden="true" />{' '}
                    {row.title}
                </div>
                <small class="acp-muted acp-todo-table-id" title={`${row.todoId} · ${row.originSessionId}`}>
                    {row.todoId}
                    {showOrigin ? ` · ${compactOriginLabel(row.originSessionId)}` : ''}
                    {row.caseId ? ` · ${row.caseId}` : ''}
                </small>
                <TodoTraceStatsBadges stats={row.traceStats} originSessionId={row.originSessionId} />
            </td>
            <td class="acp-muted acp-todo-table-goal-cell">
                <div class="acp-todo-table-goal" title={row.goalPreview || undefined}>{goalText}</div>
            </td>
            <td class="acp-todo-table-state-cell">
                <span class="acp-status acp-todo-lifecycle">{todoLifecycleLabel(row.lifecycle)}</span>
                <span class={`acp-todo-soft-tag is-${bucket}`}>{todoReadinessLabel(row.readiness)}</span>
            </td>
            <td class="acp-todo-table-jobs-cell">
                <TodoJobs jobs={row.jobs} todoTitle={row.title} />
            </td>
            <td class="acp-muted acp-todo-table-deps-cell">
                {row.dependsOn.length > 0 && (
                    <div class="acp-todo-table-deps" title={row.dependsOn.join(', ')}>
                        {text('依赖', 'Depends')}: {row.dependsOn.join(' · ')}
                    </div>
                )}
                <div>{text('唤醒', 'Wake')}: {row.wake.scope}</div>
                <div class="acp-todo-num">{date(row.updatedAt)}</div>
            </td>
        </tr>
    );
}

export function TodosModule(props: { refreshKey?: number; focusSessionId?: string; isEmbedTrajectory?: boolean }) {
    const [originDraft, setOriginDraft] = useState(props.focusSessionId ?? '');
    const [origin, setOrigin] = useState(props.focusSessionId ?? '');
    const prevFocusRef = useRef<string | undefined>(props.focusSessionId);
    useEffect(() => {
        if (props.focusSessionId === prevFocusRef.current) return;
        prevFocusRef.current = props.focusSessionId;
        const next = props.focusSessionId ?? '';
        setOriginDraft(next);
        setOrigin(next);
    }, [props.focusSessionId]);
    const [lifecycle, setLifecycle] = useState<TodoLifecycleFilter>('all');
    const [viewMode, setViewModeState] = useState<TodoViewMode>(() => {
        try {
            const saved = sessionStorage.getItem('1acp:todos:viewMode');
            if (saved === 'graph' || saved === 'tree' || saved === 'table') return saved;
        } catch { /* ignore */ }
        return 'graph';
    });
    const setViewMode = (next: TodoViewMode) => {
        setViewModeState(next);
        try { sessionStorage.setItem('1acp:todos:viewMode', next); } catch { /* ignore */ }
    };
    const [data, setData] = useState<AcpTodoList | null>(null);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    const [highlightedKey, setHighlightedKey] = useState('');
    /** User manual expand/collapse overrides preserved across SSE refreshes. */
    const [expandOverrides, setExpandOverrides] = useState<Record<string, boolean>>({});
    /** Bumped by the SSE listener: a board write anywhere reloads this view without a poll. */
    const [liveTick, setLiveTick] = useState(0);
    const mounted = useRef(true);
    const highlightTimer = useRef<number | undefined>(undefined);
    useEffect(() => () => {
        mounted.current = false;
        if (highlightTimer.current !== undefined) clearTimeout(highlightTimer.current);
    }, []);

    useEffect(() => {
        if (props.isEmbedTrajectory && !origin) {
            setData(null);
            setError('');
            setLoading(false);
            return;
        }
        let dead = false;
        setLoading(true);
        acpTodoService
            .list({
                ...(origin ? { originSessionId: origin } : {}),
                ...(lifecycle === 'all' ? {} : { lifecycle }),
                ...(viewMode === 'tree' || viewMode === 'graph' ? { limit: TREE_FETCH_LIMIT } : {}),
            })
            .then(next => {
                if (dead) return;
                setData(next);
                setError('');
            })
            .catch((failure: unknown) => {
                if (dead) return;
                setError(errorText(failure));
            })
            .finally(() => { if (!dead) setLoading(false); });
        return () => { dead = true; };
    }, [origin, lifecycle, viewMode, props.refreshKey, liveTick]);

    // A read-only SSE subscription. `EventSource` is absent in a non-browser test runner, so the panel
    // simply stays on its initial snapshot there instead of throwing.
    useEffect(() => {
        if (typeof EventSource === 'undefined') return;
        const source = new EventSource(TODO_EVENT_STREAM_PATH);
        const reload = () => { if (mounted.current) setLiveTick(tick => tick + 1); };
        source.addEventListener('todo_updated', reload);
        // An evicted cursor means "you missed frames": reload instead of pretending nothing happened.
        source.addEventListener('resync_required', reload);
        return () => source.close();
    }, []);

    const rows = data?.items ?? [];
    const counts = useMemo(() => data?.counts ?? { active: 0, parked_waiting: 0, blocked_human: 0, terminal: 0 }, [data]);
    const boards = useMemo(() => buildTodoTree(rows), [rows]);
    const graphs = useMemo(() => buildTodoDependencyGraphs(rows), [rows]);
    const defaults = useMemo(() => defaultExpandedKeys(boards), [boards]);

    // Fallback summary when talking to an older gateway that does not emit `summary`.
    const effectiveSummary = useMemo<AcpTodoSummary>(() => {
        if (data?.summary) {
            if (!origin) return data.summary;
            return {
                ...data.summary,
                milestones: data.summary.milestones.filter(m => m.originSessionId === origin),
            };
        }
        const buckets = emptyBuckets();
        const readinessCounts: Record<AcpTodoReadiness, number> = {
            waiting_dependency: 0, dispatchable: 0, awaiting_acceptance: 0, human: 0, done: 0, in_progress: 0, waiting_input: 0,
        };
        for (const row of rows) {
            buckets[classifyTodoProgressBucket(row)] += 1;
            readinessCounts[row.readiness] += 1;
        }
        const progress = computeProgressSegments(buckets);
        return {
            total: rows.length,
            effectiveTotal: progress.effectiveTotal,
            completionPercent: progress.completionPercent,
            buckets,
            readinessCounts,
            waves: [],
            attentionItems: [],
            inFlightItems: [],
            milestones: [],
            watchdog: { nudgedOrigins: 0, totalNudgesInEpoch: 0, circuitOpenOrigins: [] },
            visibleOrigins: [...new Set(rows.map(row => row.originSessionId))].sort(),
        };
    }, [data, rows]);

    const isExpanded = (key: string) => (Object.hasOwn(expandOverrides, key) ? Boolean(expandOverrides[key]) : defaults.has(key));

    const toggleKey = (key: string) => {
        setExpandOverrides(prev => ({
            ...prev,
            [key]: !(Object.hasOwn(prev, key) ? Boolean(prev[key]) : defaults.has(key)),
        }));
    };

    const setAllExpanded = (expanded: boolean) => {
        const next: Record<string, boolean> = {};
        for (const board of boards) {
            next[board.key] = expanded;
            for (const wave of board.waves) {
                next[wave.key] = expanded;
                for (const entry of wave.entries) {
                    if (entry.kind === 'queue' || entry.steps.length > 0 || entry.pastJobs.length > 0 || entry.row.goalPreview) {
                        next[entry.key] = expanded;
                    }
                }
            }
        }
        setExpandOverrides(next);
    };

    const jumpToNode = (targetNodeKey: string) => {
        // Ensure parent board / wave / queue containing the target are expanded before scrolling.
        const expandPatch: Record<string, boolean> = {};
        for (const board of boards) {
            for (const wave of board.waves) {
                for (const entry of wave.entries) {
                    if (entry.kind === 'todo' && entry.key === targetNodeKey) {
                        expandPatch[board.key] = true;
                        expandPatch[wave.key] = true;
                    } else if (entry.kind === 'queue' && entry.members.some(m => m.key === targetNodeKey)) {
                        expandPatch[board.key] = true;
                        expandPatch[wave.key] = true;
                        expandPatch[entry.key] = true;
                    }
                }
            }
        }
        if (Object.keys(expandPatch).length) {
            setExpandOverrides(prev => ({ ...prev, ...expandPatch }));
        }
        setHighlightedKey(targetNodeKey);
        if (highlightTimer.current !== undefined) clearTimeout(highlightTimer.current);
        highlightTimer.current = window.setTimeout(() => {
            if (mounted.current) setHighlightedKey('');
        }, 2000);
        requestAnimationFrame(() => {
            const el = document.querySelector(`[data-todo-node-key="${CSS.escape(targetNodeKey)}"]`);
            el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
    };

    const truncatedCrossOrigin = viewMode !== 'table' && (data?.total ?? 0) > rows.length;

    return (
        <div class="acp-workbench-body acp-todo-view">
            {!error && (effectiveSummary.total > 0 || !loading) && (
                <TodoStageSummary
                    summary={effectiveSummary}
                    boardRevision={data?.boardRevision ?? 0}
                    lifecycle={lifecycle}
                    onToggleLifecycle={setLifecycle}
                />
            )}

            <div class="acp-todo-toolbar">
                <div class="acp-todo-filters">
                    <label class="acp-todo-field">
                        <span>{text('来源会话', 'Origin session')}</span>
                        <input
                            type="text"
                            list="acp-todo-origins"
                            value={originDraft}
                            placeholder={text('留空查看全部可见来源', 'All visible origins')}
                            onInput={event => setOriginDraft(event.currentTarget.value)}
                            onKeyDown={event => { if (event.key === 'Enter') setOrigin(originDraft.trim()); }}
                        />
                        <datalist id="acp-todo-origins">
                            {effectiveSummary.visibleOrigins.map(item => {
                                const heading = formatOriginHeading(item, data?.originMeta, language);
                                return <option key={item} value={item} label={`${heading.title} (${heading.shortCode})`} />;
                            })}
                        </datalist>
                    </label>
                    <label class="acp-todo-field">
                        <span>{text('生命周期', 'Lifecycle')}</span>
                        <select value={lifecycle} onChange={event => setLifecycle(event.currentTarget.value as TodoLifecycleFilter)}>
                            {TODO_LIFECYCLE_FILTERS.map(value => (
                                <option key={value} value={value}>
                                    {value === 'all'
                                        ? `${text('全部', 'All')} (${effectiveSummary.total})`
                                        : `${todoLifecycleLabel(value)} (${counts[value]})`}
                                </option>
                            ))}
                        </select>
                    </label>
                    <button type="button" class="acp-button" onClick={() => setOrigin(originDraft.trim())}>
                        {text('筛选', 'Filter')}
                    </button>
                    {origin && (
                        <button
                            type="button"
                            class="acp-button"
                            onClick={() => { setOriginDraft(''); setOrigin(''); }}
                        >
                            {text('重置', 'Reset')}
                        </button>
                    )}
                </div>

                <div class="acp-todo-view-controls">
                    {viewMode === 'tree' && rows.length > 0 && (
                        <>
                            <button type="button" class="acp-todo-ghost-btn" onClick={() => setAllExpanded(true)}>
                                {text('全部展开', 'Expand all')}
                            </button>
                            <button type="button" class="acp-todo-ghost-btn" onClick={() => setAllExpanded(false)}>
                                {text('全部折叠', 'Collapse all')}
                            </button>
                        </>
                    )}
                    <div class="acp-todo-mode-switch" role="group" aria-label={text('视图模式', 'View mode')}>
                        <button
                            type="button"
                            class={`acp-todo-mode-btn${viewMode === 'graph' ? ' is-active' : ''}`}
                            aria-pressed={viewMode === 'graph'}
                            onClick={() => setViewMode('graph')}
                        >
                            {text('依赖图', 'Dependency graph')}
                        </button>
                        <button
                            type="button"
                            class={`acp-todo-mode-btn${viewMode === 'tree' ? ' is-active' : ''}`}
                            aria-pressed={viewMode === 'tree'}
                            onClick={() => setViewMode('tree')}
                        >
                            {text('树形视图', 'Tree')}
                        </button>
                        <button
                            type="button"
                            class={`acp-todo-mode-btn${viewMode === 'table' ? ' is-active' : ''}`}
                            aria-pressed={viewMode === 'table'}
                            onClick={() => setViewMode('table')}
                        >
                            {text('表格视图', 'Table')}
                        </button>
                    </div>
                </div>
            </div>

            <InfoHint
                summary={text('只读视图说明', 'Read-only view')}
                detail={text(
                    '待办计划由主会话维护，此页面仅只读展示；任务派单与人工放行请在「任务台账」与「待审批」中完成。',
                    'Todo plans are maintained by the coordinator session and shown read-only here; dispatch and human release stay on Tasks and Approvals.',
                )}
            />

            {truncatedCrossOrigin && (
                <div class="acp-todo-truncation-banner" role="status">
                    {text(
                        `跨多会话共 ${data?.total ?? 0} 条匹配待办，当前视图展示前 ${rows.length} 条（顶部摘要与进度条已统计全量）；建议在上方选择具体来源会话查看完整依赖图。`,
                        `Showing the first ${rows.length} of ${data?.total ?? 0} matching todos across origins (summary & progress cover the full scope). Select a specific origin session to inspect its full dependency graph.`,
                    )}
                </div>
            )}

            {error && (
                <ErrorState
                    title={text('待办读取失败', 'Could not load todos')}
                    message={error}
                    onRetry={() => setLiveTick(tick => tick + 1)}
                />
            )}
            {!error && loading && !rows.length && <p class="acp-muted">{text('正在加载…', 'Loading…')}</p>}
            {!error && !loading && !rows.length && (
                <EmptyState
                    title={text('当前没有匹配的待办', 'No todos match this view')}
                    description={text(
                        '主会话通过 todo_update 规划任务后，会在这里出现（只读展示）。',
                        'Once a coordinator plans work with todo_update it appears here (read-only).',
                    )}
                />
            )}

            {!!rows.length && viewMode === 'graph' && (
                <>
                    <p class="acp-todo-graph-note">
                        {text(
                            '每条箭头都是真实的 dependsOn 依赖：前置依赖 → 依赖它的待办（A → B 表示 B 的 dependsOn 含 A）。列位只用于排版，不代表优先级；同波次但无 dependsOn 的待办不连线。',
                            'Every arrow is a real dependsOn relation: prerequisite → the todo that depends on it (A → B means B.dependsOn contains A). Columns are layout only, not priority; same-wave todos without dependsOn are not linked.',
                        )}
                    </p>
                    <div class="acp-todo-graph-list">
                        {graphs.map((graph, index) => (
                            <TodoDependencyGraphView
                                key={graph.key}
                                graph={graph}
                                originMeta={data?.originMeta}
                                arrowId={`acp-todo-graph-arrow-${index}`}
                            />
                        ))}
                    </div>
                </>
            )}

            {!!rows.length && viewMode === 'tree' && (
                <div class="acp-todo-tree">
                    {boards.map(board => (
                        <BoardTreeView
                            key={board.key}
                            board={board}
                            originMeta={data?.originMeta}
                            showBoardHeader={boards.length > 1}
                            isExpanded={isExpanded}
                            highlightedKey={highlightedKey}
                            onToggle={toggleKey}
                            onJumpDep={jumpToNode}
                        />
                    ))}
                </div>
            )}

            {!!rows.length && viewMode === 'table' && (
                <div class="acp-workbench-table">
                    <table>
                        <thead>
                            <tr>
                                <th>{text('待办', 'Todo')}</th>
                                <th>{text('目标摘要', 'Goal preview')}</th>
                                <th>{text('状态', 'State')}</th>
                                <th>{text('绑定任务', 'Bound jobs')}</th>
                                <th>{text('依赖与唤醒', 'Dependencies and wake policy')}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map(row => <TodoRow key={`${row.originSessionId}:${row.todoId}`} row={row} showOrigin={!origin} />)}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}
