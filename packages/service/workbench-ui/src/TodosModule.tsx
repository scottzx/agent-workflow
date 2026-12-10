/**
 * PR-D: the read-only Async Todo view (`#acp/todos`, §7.5).
 *
 * Three hard rules shape this module:
 *
 * 1. READ-ONLY. There is no edit, dispatch, review or delete control anywhere — not even a disabled
 *    one. A plan is edited through the private Layer B RPC, and a person's release goes through the
 *    task step routes, so a plan edit can never be smuggled in from a browser button.
 * 2. The Todo lifecycle/readiness badges are a PROJECTION of facts. The native Job and Step state is
 *    rendered next to them, and every Job links straight to `#acp/tasks/<jobId>` — the task tab stays
 *    the only place work is inspected or released.
 * 3. Live, not polled: the panel listens to the gateway's read-only SSE stream and reloads on
 *    `todo_updated` (and on `resync_required`, which means the cursor was evicted).
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { acpTodoService } from './api';
import type { AcpTodoJob, AcpTodoLifecycle, AcpTodoList, AcpTodoReadiness, AcpTodoRow } from './types';
import { EmptyState, ErrorState, Status, date, errorText, text } from './ui';

/** The lifecycle filter values. `all` is the absence of a filter, not a lifecycle. */
export type TodoLifecycleFilter = 'all' | AcpTodoLifecycle;
export const TODO_LIFECYCLE_FILTERS: readonly TodoLifecycleFilter[] = ['all', 'active', 'parked_waiting', 'blocked_human', 'terminal'];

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

/**
 * The SSE endpoint of the page. It is the SAME read-only `/workbench/events` route every other client
 * uses, reached through the page's authenticated API prefix so the login cookie (never a bearer token
 * kept in the browser) is what authorizes it.
 */
export const TODO_EVENT_STREAM_PATH = '/workbench/ui/api/events?includeSnapshot=0';

/** The bound Job rows of one todo; no jobs means "planned but never dispatched". */
function TodoJobs({ jobs }: { jobs: AcpTodoJob[] }) {
    if (!jobs.length) return <span class="acp-muted">{text('未派单', 'Not dispatched')}</span>;
    return (
        <div>
            {jobs.map(job => (
                <div key={job.jobId}>
                    <a class="acp-link" href={job.taskHref} title={job.jobId}>
                        {job.jobId.length > 12 ? `${job.jobId.slice(0, 8)}…` : job.jobId}
                    </a>
                    {job.executionStatus && <Status value={job.executionStatus} />}
                    {job.stepIndex !== undefined && job.stepTotal !== undefined && (
                        <small class="acp-muted">
                            {' '}
                            {text('步骤', 'Step')} {job.stepIndex}/{job.stepTotal}
                            {job.currentStepTitle ? ` · ${job.currentStepTitle}` : ''}
                        </small>
                    )}
                    {!job.active && <small class="acp-muted"> · {text('历史任务', 'Past job')}</small>}
                </div>
            ))}
        </div>
    );
}

function TodoRow({ row }: { row: AcpTodoRow }) {
    return (
        <tr>
            <td>
                <div class="acp-title-text">{row.title}</div>
                <small class="acp-muted" title={row.todoId}>
                    {row.todoId} · {row.originSessionId}
                </small>
                {row.caseId && <small class="acp-muted"> · {row.caseId}</small>}
            </td>
            <td class="acp-muted">{row.goalPreview || '—'}</td>
            <td>
                <span class="acp-status acp-todo-lifecycle">{todoLifecycleLabel(row.lifecycle)}</span>
                <span class="acp-mode-label">{todoReadinessLabel(row.readiness)}</span>
            </td>
            <td>
                <TodoJobs jobs={row.jobs} />
            </td>
            <td class="acp-muted">
                {row.dependsOn.length > 0 && <div>{text('依赖', 'Depends on')}: {row.dependsOn.join(' · ')}</div>}
                <div>{text('唤醒', 'Wake')}: {row.wake.scope}</div>
                <div>{date(row.updatedAt)}</div>
            </td>
        </tr>
    );
}

export function TodosModule(props: { refreshKey?: number }) {
    const [originDraft, setOriginDraft] = useState('');
    const [origin, setOrigin] = useState('');
    const [lifecycle, setLifecycle] = useState<TodoLifecycleFilter>('all');
    const [data, setData] = useState<AcpTodoList | null>(null);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    /** Bumped by the SSE listener: a board write anywhere reloads this view without a poll. */
    const [liveTick, setLiveTick] = useState(0);
    const mounted = useRef(true);
    useEffect(() => () => { mounted.current = false; }, []);

    useEffect(() => {
        let dead = false;
        setLoading(true);
        acpTodoService
            .list({
                ...(origin ? { originSessionId: origin } : {}),
                ...(lifecycle === 'all' ? {} : { lifecycle }),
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
    }, [origin, lifecycle, props.refreshKey, liveTick]);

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

    return (
        <div class="acp-workbench-body">
            <div class="acp-agent-form">
                <label>
                    {text('来源会话', 'Origin session')}
                    <input
                        type="text"
                        value={originDraft}
                        placeholder={text('留空查看全部可见来源', 'Blank shows every visible origin')}
                        onInput={event => setOriginDraft(event.currentTarget.value)}
                        onKeyDown={event => { if (event.key === 'Enter') setOrigin(originDraft.trim()); }}
                    />
                </label>
                <label>
                    {text('生命周期', 'Lifecycle')}
                    <select value={lifecycle} onChange={event => setLifecycle(event.currentTarget.value as TodoLifecycleFilter)}>
                        {TODO_LIFECYCLE_FILTERS.map(value => (
                            <option key={value} value={value}>
                                {value === 'all' ? text('全部', 'All') : todoLifecycleLabel(value)}
                            </option>
                        ))}
                    </select>
                </label>
                <button type="button" class="acp-button" onClick={() => setOrigin(originDraft.trim())}>
                    {text('筛选', 'Filter')}
                </button>
                <p class="acp-muted">
                    {text('看板版本', 'Board revision')} r{data?.boardRevision ?? 0} · {text('共', 'Total')} {data?.total ?? 0} ·{' '}
                    {text(
                        '只读视图：待办计划在私有 RPC 中编辑，派单与验收仍在任务详情里完成。',
                        'Read-only: plans are edited through the private RPC; dispatch and acceptance stay on the task detail.'
                    )}
                </p>
                <div aria-live="polite">
                    {(Object.keys(counts) as AcpTodoLifecycle[]).map(key => (
                        <span key={key} class="acp-mode-label">
                            {todoLifecycleLabel(key)} <strong>{counts[key]}</strong>
                        </span>
                    ))}
                </div>
            </div>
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
                        'Once a coordinator plans work with todo_update it appears here (read-only).'
                    )}
                />
            )}
            {!!rows.length && (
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
                            {rows.map(row => <TodoRow key={`${row.originSessionId}:${row.todoId}`} row={row} />)}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}
